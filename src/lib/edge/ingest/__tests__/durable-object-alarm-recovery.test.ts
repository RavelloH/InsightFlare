import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IngestDurableObject } from "@/lib/edge/ingest/durable-object";
import type { Env } from "@/lib/edge/types";

import { DurableSqlHarness } from "./v2-harness";

const NOW = Date.UTC(2026, 4, 25, 12, 0, 0);
const RETRY_DELAY_MS = 60 * 1000;

interface TestAlarmContext {
  object: IngestDurableObject;
  state: DurableObjectState;
  getAlarmAt: () => number | null;
}

const openHarnesses: DurableSqlHarness[] = [];

function createTestDo(options: {
  alarmAt: number | null;
  setAlarm?: (scheduledAt: number) => Promise<void>;
}): TestAlarmContext {
  const harness = new DurableSqlHarness();
  openHarnesses.push(harness);
  harness.alarmAt = options.alarmAt;

  const setAlarmSpy = vi.spyOn(harness, "setAlarm");
  if (options.setAlarm) {
    setAlarmSpy.mockImplementation(options.setAlarm);
  }

  const state = {
    storage: harness,
    blockConcurrencyWhile: vi.fn((callback: () => void | Promise<void>) =>
      Promise.resolve(callback()),
    ),
  } as unknown as DurableObjectState;
  const env = {
    DB: {} as D1Database,
    INGEST_DO: {} as DurableObjectNamespace,
    DAILY_SALT_SECRET: "test-secret-with-enough-entropy",
  } as Env;

  const object = new IngestDurableObject(state, env);
  harness.sql
    .exec(
      `
        INSERT INTO buffered_visits (
          visit_id,
          site_id,
          visitor_id,
          session_id,
          status,
          started_at,
          last_activity_at,
          hidden_at,
          pathname,
          hostname,
          dirty,
          next_due_at,
          flush_due_at,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      "visit-1",
      "site-1",
      "visitor-1",
      "session-1",
      "complete",
      NOW - 10_000,
      NOW - 1,
      null,
      "/",
      "example.com",
      1,
      NOW - 1,
      NOW - 1,
      NOW - 10_000,
      NOW - 1,
    )
    .toArray();

  return {
    object,
    state,
    getAlarmAt: () => harness.alarmAt,
  };
}

function rejectMaintenance(object: IngestDurableObject, error: Error): void {
  vi.spyOn(
    object as unknown as { runMaintenance: () => Promise<void> },
    "runMaintenance",
  ).mockRejectedValue(error);
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  while (openHarnesses.length > 0) {
    openHarnesses.pop()?.close();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("IngestDurableObject alarm recovery", () => {
  it("schedules a bounded retry and rethrows the maintenance error", async () => {
    const maintenanceError = new Error("maintenance unavailable");
    const ctx = createTestDo({ alarmAt: null });
    rejectMaintenance(ctx.object, maintenanceError);

    await expect(ctx.object.alarm()).rejects.toBe(maintenanceError);

    expect(ctx.state.storage.setAlarm).toHaveBeenCalledWith(
      NOW + RETRY_DELAY_MS,
    );
    expect(ctx.getAlarmAt()).toBe(NOW + RETRY_DELAY_MS);
  });

  it("moves an already-consumed alarm to the retry time after failure", async () => {
    const maintenanceError = new Error("maintenance unavailable");
    const ctx = createTestDo({ alarmAt: NOW });
    rejectMaintenance(ctx.object, maintenanceError);

    await expect(
      ctx.object.alarm({ isRetry: true, retryCount: 1 }),
    ).rejects.toBe(maintenanceError);

    expect(ctx.state.storage.setAlarm).toHaveBeenCalledWith(
      NOW + RETRY_DELAY_MS,
    );
    expect(ctx.getAlarmAt()).toBe(NOW + RETRY_DELAY_MS);
  });

  it("does not replace the maintenance error when retry scheduling fails", async () => {
    const maintenanceError = new Error("maintenance unavailable");
    const scheduleError = new Error("alarm storage unavailable");
    const ctx = createTestDo({
      alarmAt: null,
      setAlarm: async () => {
        throw scheduleError;
      },
    });
    rejectMaintenance(ctx.object, maintenanceError);

    await expect(ctx.object.alarm()).rejects.toBe(maintenanceError);
    expect(ctx.state.storage.setAlarm).toHaveBeenCalledWith(
      NOW + RETRY_DELAY_MS,
    );
  });

  it("repairs a stranded overdue alarm during internal reconciliation", async () => {
    const ctx = createTestDo({ alarmAt: NOW - RETRY_DELAY_MS - 1 });

    const response = await ctx.object.fetch(
      new Request("https://ingest.internal/reconcile", { method: "POST" }),
    );

    expect(response.status).toBe(200);
    expect(ctx.state.storage.setAlarm).toHaveBeenCalledWith(NOW);
    expect(ctx.getAlarmAt()).toBe(NOW);

    // The grace period prevents subsequent requests from repeatedly writing
    // the same recovery Alarm before the platform dispatches it.
    await ctx.object.fetch(
      new Request("https://ingest.internal/reconcile", { method: "POST" }),
    );
    expect(ctx.state.storage.setAlarm).toHaveBeenCalledTimes(1);
  });

  it("persists a bounded recovery alarm when initialization fails inside alarm", async () => {
    const initError = new Error("D1 unavailable during migration prep");
    const sync = vi.fn(async () => {});
    const ctx = createTestDo({ alarmAt: null });
    (ctx.state.storage as unknown as { sync?: () => Promise<void> }).sync =
      sync;
    vi.spyOn(
      ctx.object as unknown as { initializeEngine(): Promise<void> },
      "initializeEngine",
    ).mockRejectedValueOnce(initError);

    await expect(ctx.object.alarm()).rejects.toBe(initError);

    expect(ctx.state.storage.setAlarm).toHaveBeenCalledWith(
      NOW + RETRY_DELAY_MS,
    );
    expect(sync).toHaveBeenCalledTimes(1);
    expect(ctx.getAlarmAt()).toBe(NOW + RETRY_DELAY_MS);
  });

  it("bounds init recovery alarm backoff on repeated alarm retries and does not mask init error on storage failure", async () => {
    const initError = new Error("D1 still unavailable");
    const ctx = createTestDo({ alarmAt: NOW });
    vi.spyOn(
      ctx.object as unknown as { initializeEngine(): Promise<void> },
      "initializeEngine",
    ).mockRejectedValue(initError);

    await expect(
      ctx.object.alarm({ isRetry: true, retryCount: 10 }),
    ).rejects.toBe(initError);
    expect(ctx.getAlarmAt()).toBe(NOW + 15 * 60_000);

    const failingCtx = createTestDo({
      alarmAt: null,
      setAlarm: async () => {
        throw new Error("alarm storage unavailable");
      },
    });
    vi.spyOn(
      failingCtx.object as unknown as { initializeEngine(): Promise<void> },
      "initializeEngine",
    ).mockRejectedValueOnce(initError);
    await expect(failingCtx.object.alarm()).rejects.toBe(initError);
  });
});
