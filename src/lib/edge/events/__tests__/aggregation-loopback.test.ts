import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  type AggregationStepBinding,
  type AggregationStepRequest,
  createLoopbackStepRunner,
  executeAggregationSteps,
  MAX_STEPS_PER_CALL,
  meterDatabase,
  resolveStepRunner,
} from "@/lib/edge/events/aggregation/loopback";
import { HOUR_MS } from "@/lib/edge/events/aggregation/pipeline";
import { EventAggregationStep } from "@/lib/edge/events/aggregation/step-entrypoint";
import {
  runEventAggregation,
  runEventAggregationTask,
} from "@/lib/edge/events/aggregation/task";

const H = HOUR_MS;
const NOW = 30 * H + 1;
const dbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function setup(sites: number[]) {
  const db = createMigratedDatabase();
  dbs.push(db);
  db.exec("PRAGMA foreign_keys = ON");
  let seq = 0;
  for (const site of sites) {
    db.prepare(
      "INSERT INTO site_identities(site_pk, site_id) VALUES (?, ?)",
    ).run(site, `site-${site}`);
    const nameId = Number(
      db
        .prepare("INSERT INTO event_names(site_pk, name) VALUES (?, 'x')")
        .run(site).lastInsertRowid,
    );
    seq += 1;
    db.prepare(
      `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
        properties_json, node_count, payload_bytes) VALUES (?,?,?,?,?,'server','{}',1,2)`,
    ).run(site, `e${seq}`, nameId, 10 * H, 10 * H);
  }
  const d1 = createSqliteD1Database(db);
  return { db, d1, runtime: createDatabaseRuntime(d1) };
}

function state(db: DatabaseSync, site: number) {
  return db
    .prepare("SELECT * FROM event_hourly_aggregation_state WHERE site_pk = ?")
    .get(site) as Record<string, unknown> | undefined;
}

describe("Event aggregation loopback runner", () => {
  it("runs each step as its own RPC call and publishes like in-process", async () => {
    const { db, d1, runtime } = setup([1, 2]);
    const calls: AggregationStepRequest[] = [];
    const binding: AggregationStepBinding = {
      // Each RPC gets a fresh entrypoint (own invocation, env only).
      runSteps: (request) => {
        calls.push(request);
        return new EventAggregationStep(
          {} as never,
          { DB: d1 } as never,
        ).runSteps(request);
      },
    };
    const runner = createLoopbackStepRunner(binding);
    let published = 0;
    let last;
    for (let i = 0; i < 6; i += 1) {
      last = await runEventAggregation({
        db: runtime,
        now: NOW + i * 3 * 60_000,
        runner,
        limits: { steps: 8 },
      });
      published += last.published;
    }
    expect(published).toBe(2);
    expect(state(db, 1)).toMatchObject({ aggregated_until_hour: 17 });
    expect(state(db, 2)).toMatchObject({ aggregated_until_hour: 17 });
    // The claim token crossed the boundary so later calls kept ownership.
    expect(calls.some((call) => call.token !== null)).toBe(true);
    expect(calls.every((call) => call.steps === 1)).toBe(true);
    expect(last).toMatchObject({ loopback: 1 });
    expect(last!.calls).toBeGreaterThan(0);
  });

  it("enforces the per-tick step budget and the wall-clock budget", async () => {
    const { runtime } = setup([1, 2, 3]);
    const runner = {
      mode: "loopback" as const,
      run: (request: AggregationStepRequest) =>
        executeAggregationSteps(runtime, request),
    };
    const limited = await runEventAggregation({
      db: runtime,
      now: NOW,
      runner,
    });
    // Loopback default is 8 steps even with work left.
    expect(limited).toMatchObject({
      steps: 8,
      loopback: 1,
      budgetExhausted: 1,
    });
    let tick = 0;
    const timed = await runEventAggregation({
      db: runtime,
      now: NOW + 10 * H,
      runner,
      clock: () => (tick += 100),
      limits: { timeBudgetMs: 350 },
    });
    expect(timed.budgetExhausted).toBe(1);
    expect(timed.steps).toBeLessThan(8);
  });

  it("isolates a failing call from other sites and records backoff", async () => {
    const { db, d1, runtime } = setup([1, 2]);
    const entry = new EventAggregationStep({} as never, { DB: d1 } as never);
    const runner = createLoopbackStepRunner({
      runSteps: async (request) => {
        if (request.sitePk === 1) throw new Error("rpc exceeded cpu");
        return entry.runSteps(request);
      },
    });
    // Seed a state row for site 1 so the failure can be recorded.
    await runEventAggregation({ db: runtime, now: NOW, limits: { steps: 48 } });
    db.prepare(
      `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
        properties_json, node_count, payload_bytes)
        SELECT 2, 'late', id, ?, ?, 'server', '{}', 1, 2 FROM event_names WHERE site_pk = 2`,
    ).run(20 * H, 20 * H);
    const summary = await runEventAggregation({
      db: runtime,
      now: 40 * H,
      runner,
    });
    expect(summary.failed).toBe(1);
    expect(state(db, 2)).toMatchObject({ last_error: null });
    expect(Number(state(db, 2)?.aggregated_until_hour)).toBeGreaterThan(17);
    expect(state(db, 1)).toMatchObject({ last_error: "rpc exceeded cpu" });
    expect(Number(state(db, 1)?.backoff_until)).toBeGreaterThan(40 * H);
  });

  it("returns step errors in the response without throwing", async () => {
    const { runtime } = setup([1]);
    const broken = {
      ...runtime,
      first: async () => {
        throw new Error("boom");
      },
    };
    const response = await executeAggregationSteps(broken, {
      sitePk: 1,
      now: NOW,
      token: null,
      steps: 3,
    });
    expect(response.error).toBe("boom");
    expect(response.results).toEqual([]);
  });

  it("caps steps per call and meters D1 usage", async () => {
    const { runtime } = setup([1]);
    const response = await executeAggregationSteps(runtime, {
      sitePk: 1,
      now: NOW,
      token: null,
      steps: 99,
    });
    expect(MAX_STEPS_PER_CALL).toBe(1);
    expect(response.results.length).toBe(1);
    expect(response.metrics.statements).toBeGreaterThan(0);
    const metered = meterDatabase({
      all: async () => ({ meta: { rows_read: 3, rows_written: 1 } }) as never,
      first: async () => null,
      run: async () => ({ meta: { rows_read: 2, rows_written: 5 } }) as never,
      batch: async () =>
        [{ meta: { rows_read: 1, rows_written: 1 } }, {}] as never,
      exec: async () => ({}) as never,
    });
    await metered.db.all({ sql: "a" });
    await metered.db.first({ sql: "b" });
    await metered.db.run({ sql: "c" });
    await metered.db.batch([{ sql: "d" }, { sql: "e" }]);
    await metered.db.exec("f");
    expect(metered.read()).toEqual({
      statements: 5,
      rowsRead: 6,
      rowsWritten: 7,
    });
  });

  it("falls back in-process without a binding and honours the kill switch", async () => {
    const { runtime } = setup([1]);
    expect(resolveStepRunner({}, runtime).mode).toBe("in_process");
    const binding = { runSteps: vi.fn() };
    expect(
      resolveStepRunner({ EVENT_AGGREGATION_STEPS: binding }, runtime).mode,
    ).toBe("loopback");
    expect(
      resolveStepRunner(
        { EVENT_AGGREGATION_STEPS: binding, EVENT_AGGREGATION_LOOPBACK: "0" },
        runtime,
      ).mode,
    ).toBe("in_process");
    const summary = await runEventAggregation({ db: runtime, now: NOW });
    expect(summary).toMatchObject({
      loopback: 0,
      steps: 1,
      calls: 1,
      budgetExhausted: 1,
    });
  });

  it("the scheduled task uses the loopback binding and reports metrics", async () => {
    const { d1 } = setup([1]);
    const entry = new EventAggregationStep({} as never, { DB: d1 } as never);
    const runSteps = vi.fn((request: AggregationStepRequest) =>
      entry.runSteps(request),
    );
    const logs: unknown[] = [];
    const context = {
      env: { DB: d1, EVENT_AGGREGATION_STEPS: { runSteps } },
      scheduledTime: NOW,
      startedAt: NOW,
      logger: {
        info: async (_event: string, _message: string, data: unknown) => {
          logs.push(data);
        },
      },
    } as unknown as Parameters<typeof runEventAggregationTask>[0];
    const outcome = await runEventAggregationTask(context);
    expect(outcome.status).toBe("success");
    expect(runSteps).toHaveBeenCalled();
    expect(outcome.summary).toMatchObject({
      loopback: 1,
      calls: runSteps.mock.calls.length,
    });
    expect(logs[0]).toHaveProperty("rowsRead");
    expect(logs[0]).toHaveProperty("durationMs");
  });
});
