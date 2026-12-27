import { AsyncLocalStorage } from "node:async_hooks";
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
import {
  HOUR_MS,
  INITIAL_BACKOFF_MS,
  MAX_BACKOFF_MS,
  recordAggregationFailure,
} from "@/lib/edge/events/aggregation/pipeline";
import { EventAggregationStep } from "@/lib/edge/events/aggregation/step-entrypoint";
import {
  runEventAggregation,
  runEventAggregationTask,
} from "@/lib/edge/events/aggregation/task";
import {
  createInvocationLogger,
  currentInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";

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
    expect(last!.calls).toBe(0); // Already covered sites are not dispatched.
  });

  it("filters caught-up, leased and backing-off sites before the eight-site limit", async () => {
    const { db, runtime } = setup(Array.from({ length: 12 }, (_, i) => i + 1));
    for (let site = 1; site <= 12; site++)
      db.prepare(
        "INSERT INTO event_hourly_aggregation_state(site_pk,aggregated_until_hour,last_served_at) VALUES(?,?,?)",
      ).run(site, site <= 8 ? 17 : 9, site <= 8 ? NOW - 2000 : NOW - 1000);
    // A dirty covered hour remains eligible.
    db.prepare(
      "INSERT INTO event_dirty_hours(site_pk,hour_bucket) VALUES(2,10)",
    ).run();
    // An unexpired foreign claim and a future backoff cannot take a slot.
    const claim = db.prepare(
      "UPDATE event_hourly_aggregation_state SET claim_hour=10,claim_mode='advance',claim_token=?,lease_expires_at=?,phase='compute' WHERE site_pk=?",
    );
    claim.run("active", NOW + 1000, 9);
    claim.run("expired", NOW - 1, 10);
    db.prepare(
      "UPDATE event_hourly_aggregation_state SET backoff_until=? WHERE site_pk=?",
    ).run(NOW + 1000, 11);
    db.prepare(
      "UPDATE event_hourly_aggregation_state SET backoff_until=? WHERE site_pk=?",
    ).run(NOW - 1, 12);
    const calls: number[] = [];
    const runner = {
      mode: "loopback" as const,
      run(request: AggregationStepRequest) {
        calls.push(request.sitePk);
        return executeAggregationSteps(runtime, request);
      },
    };
    const result = await runEventAggregation({
      db: runtime,
      now: NOW,
      runner,
      limits: { steps: 3 },
    });
    expect(result.sites).toBe(3);
    expect(calls).toEqual([2, 10, 12]);
    expect(state(db, 9)?.claim_token).toBe("active");
    expect(state(db, 10)?.claim_token).not.toBe("expired");
    expect(state(db, 11)?.claim_token).toBeNull();
  });

  it("does not starve a ninth site behind eight caught-up sites", async () => {
    const { db, runtime } = setup(Array.from({ length: 9 }, (_, i) => i + 1));
    for (let site = 1; site <= 9; site++)
      db.prepare(
        "INSERT INTO event_hourly_aggregation_state(site_pk,aggregated_until_hour,last_served_at) VALUES(?,?,?)",
      ).run(site, site === 9 ? 9 : 17, site === 9 ? NOW - 1000 : NOW - 2000);
    const result = await runEventAggregation({
      db: runtime,
      now: NOW,
      limits: { steps: 8 },
    });
    expect(result).toMatchObject({ sites: 1, published: 1, failed: 0 });
    expect(
      db.prepare("SELECT site_pk,event_count FROM event_hourly_rollups").all(),
    ).toEqual([{ site_pk: 9, event_count: 1 }]);
    expect(state(db, 9)?.aggregated_until_hour).toBe(17);
    expect((await runEventAggregation({ db: runtime, now: NOW })).calls).toBe(
      0,
    );
  });

  it("rotates service past empty hours and gives both fresh and known sites a turn", async () => {
    const { db, runtime } = setup(Array.from({ length: 18 }, (_, i) => i + 1));
    for (let site = 1; site <= 9; site++)
      db.prepare(
        "INSERT INTO event_hourly_aggregation_state(site_pk,aggregated_until_hour,last_served_at) VALUES(?,?,?)",
      ).run(site, 10, 0);
    // There are nine fresh sites and nine known sites with empty hours to skip.
    const calls: number[] = [];
    const runner = {
      mode: "loopback" as const,
      run(request: AggregationStepRequest) {
        calls.push(request.sitePk);
        return executeAggregationSteps(runtime, request);
      },
    };
    await runEventAggregation({
      db: runtime,
      now: NOW,
      runner,
      limits: { steps: 8 },
    });
    expect(calls.filter((site) => site <= 9)).toHaveLength(4);
    expect(calls.filter((site) => site > 9)).toHaveLength(4);
    expect(state(db, 1)?.last_served_at).toBe(NOW);
    calls.length = 0;
    await runEventAggregation({
      db: runtime,
      now: NOW + H / 2,
      runner,
      limits: { steps: 8 },
    });
    expect(calls[0]).toBe(5);
    expect(calls).toContain(14);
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
    expect(summary.unmeteredCalls).toBe(1);
    expect(summary.coordinatorStatements).toBe(3);
    expect(state(db, 2)).toMatchObject({ last_error: null });
    expect(Number(state(db, 2)?.aggregated_until_hour)).toBeGreaterThan(17);
    expect(state(db, 1)).toMatchObject({ last_error: "rpc exceeded cpu" });
    expect(Number(state(db, 1)?.backoff_until)).toBeGreaterThan(40 * H);
  });

  it("returns step errors in the response without throwing", async () => {
    const { runtime } = setup([1]);
    const broken = {
      ...runtime,
      all: async () => {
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
    expect(response.metrics.unmeteredStatements).toBe(1);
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
      unmeteredStatements: 2,
    });
  });

  it("marks failed writes and missing batch metadata as unmetered", async () => {
    const { runtime } = setup([1]);
    const failure = new Error("D1 unavailable");
    const metered = meterDatabase({
      ...runtime,
      all: async () => ({ meta: { rows_read: 2 } }) as never,
      run: async () => {
        throw failure;
      },
      batch: async (statements) => {
        if (statements[0]?.sql === "fail") throw failure;
        return [{ meta: { rows_read: 1, rows_written: 2 } }] as never;
      },
    });
    await metered.db.all({ sql: "partial" });
    await expect(metered.db.run({ sql: "fail" })).rejects.toBe(failure);
    await expect(
      metered.db.batch([{ sql: "fail" }, { sql: "other" }]),
    ).rejects.toBe(failure);
    await metered.db.batch([{ sql: "available" }, { sql: "missing" }]);
    expect(metered.read()).toEqual({
      statements: 6,
      rowsRead: 3,
      rowsWritten: 2,
      unmeteredStatements: 5,
    });
  });

  it("includes coordinator reads and metered one-row queries exactly once", async () => {
    const { runtime } = setup([1]);
    const tags: string[] = [];
    const measured = {
      ...runtime,
      first: async () => {
        throw new Error("aggregation must not discard row metadata");
      },
      all: async <T extends object>(
        statement: Parameters<typeof runtime.all>[0],
      ) => {
        tags.push(statement.tag ?? "");
        const result = await runtime.all<T>(statement);
        return {
          ...result,
          meta: { ...result.meta, rows_read: 3, rows_written: 0 },
        };
      },
      run: async (statement: Parameters<typeof runtime.run>[0]) => {
        tags.push(statement.tag ?? "");
        const result = await runtime.run(statement);
        return {
          ...result,
          meta: { ...result.meta, rows_read: 1, rows_written: 2 },
        };
      },
    };
    const result = await runEventAggregation({ db: measured, now: NOW });
    expect(tags).toEqual([
      "events.aggregation.sites",
      "events.aggregation.new_sites",
      "events.aggregation.state",
      "events.aggregation.init",
    ]);
    expect(result).toMatchObject({
      statements: 4,
      rowsRead: 10,
      rowsWritten: 2,
      coordinatorStatements: 2,
      coordinatorRowsRead: 6,
      coordinatorRowsWritten: 0,
      unmeteredStatements: 0,
      unmeteredCalls: 0,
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

  it("returns failed status and emits error logs when all attempted steps fail", async () => {
    const { d1 } = setup([1, 2]);
    const infoLogs: unknown[] = [];
    const errorLogs: Array<{ event: string; message: string; data: unknown }> =
      [];
    const longError = `boom-${"x".repeat(500)}`;
    const context = {
      env: {
        DB: d1,
        EVENT_AGGREGATION_STEPS: {
          runSteps: async () => {
            throw new Error(longError);
          },
        },
      },
      scheduledTime: NOW,
      startedAt: NOW,
      logger: {
        info: async (_event: string, _message: string, data: unknown) => {
          infoLogs.push(data);
        },
        warn: async () => {},
        error: async (event: string, message: string, data: unknown) => {
          errorLogs.push({ event, message, data });
        },
      },
    } as unknown as Parameters<typeof runEventAggregationTask>[0];

    const outcome = await runEventAggregationTask(context);

    expect(outcome.status).toBe("failed");
    expect(outcome.status).not.toBe("success");
    expect(outcome.summary).toMatchObject({ steps: 0, failed: 2 });
    expect(errorLogs).toHaveLength(2);
    for (const entry of errorLogs) {
      const payload = entry.data as { sitePk: number; error: string };
      expect([1, 2]).toContain(payload.sitePk);
      expect(payload.error.length).toBeLessThanOrEqual(400);
      expect(payload.error.startsWith("boom-")).toBe(true);
    }
    expect(infoLogs).toHaveLength(1);
  });

  it("returns partial status when one site fails and another site advances in the same tick", async () => {
    const { db, d1 } = setup([1, 2]);
    const entry = new EventAggregationStep({} as never, { DB: d1 } as never);
    const errorLogs: Array<{ sitePk: number; error: string }> = [];
    const context = {
      env: {
        DB: d1,
        EVENT_AGGREGATION_STEPS: {
          runSteps: async (request: AggregationStepRequest) => {
            if (request.sitePk === 1) {
              throw new Error("site 1 failed");
            }
            return entry.runSteps(request);
          },
        },
      },
      scheduledTime: NOW,
      startedAt: NOW,
      logger: {
        info: async () => {},
        warn: async () => {},
        error: async (_event: string, _message: string, data: unknown) => {
          errorLogs.push(data as { sitePk: number; error: string });
        },
      },
    } as unknown as Parameters<typeof runEventAggregationTask>[0];

    const outcome = await runEventAggregationTask(context);

    expect(outcome.status).toBe("partial");
    expect(outcome.summary).toMatchObject({ failed: 1 });
    expect(Number(outcome.summary?.steps)).toBeGreaterThan(0);
    expect(errorLogs).toEqual([{ sitePk: 1, error: "site 1 failed" }]);
    expect(state(db, 1)).toMatchObject({
      last_error: "site 1 failed",
      backoff_until: NOW + INITIAL_BACKOFF_MS,
    });
    expect(state(db, 2)).toMatchObject({
      aggregated_until_hour: 17,
      last_error: null,
    });
  });

  it("persists cross-tick backoff across 30m ticks and doubles delay up to 24h", async () => {
    const { db, d1, runtime } = setup([1]);
    const M = 60_000;
    const T0 = NOW;
    const failingContext = (scheduledTime: number) =>
      ({
        env: {
          DB: d1,
          EVENT_AGGREGATION_STEPS: {
            runSteps: async () => {
              throw new Error("persistent failure");
            },
          },
        },
        scheduledTime,
        startedAt: scheduledTime,
        logger: {
          info: async () => {},
          warn: async () => {},
          error: async () => {},
        },
      }) as unknown as Parameters<typeof runEventAggregationTask>[0];

    // Tick at T0: first failure sets backoff_until to T0 + 60m.
    const tick0 = await runEventAggregationTask(failingContext(T0));
    expect(tick0.status).toBe("failed");
    expect(state(db, 1)).toMatchObject({
      last_run_at: T0,
      last_error: "persistent failure",
      backoff_until: T0 + 60 * M,
    });

    // Tick at T0 + 30m: site is in backoff and skipped.
    const tick30 = await runEventAggregationTask(failingContext(T0 + 30 * M));
    expect(tick30.status).toBe("skipped");
    expect(tick30.summary).toMatchObject({ sites: 0, calls: 0, failed: 0 });
    expect(state(db, 1)?.backoff_until).toBe(T0 + 60 * M);

    // Tick at T0 + 60m: backoff expired, fails again -> 120m delay (T0 + 180m).
    const tick60 = await runEventAggregationTask(failingContext(T0 + 60 * M));
    expect(tick60.status).toBe("failed");
    expect(state(db, 1)).toMatchObject({
      last_run_at: T0 + 60 * M,
      backoff_until: T0 + 180 * M,
    });

    // Tick at T0 + 180m: fails again -> 240m delay (T0 + 420m).
    const tick180 = await runEventAggregationTask(failingContext(T0 + 180 * M));
    expect(tick180.status).toBe("failed");
    expect(state(db, 1)).toMatchObject({
      last_run_at: T0 + 180 * M,
      backoff_until: T0 + 420 * M,
    });

    // Verify 24-hour cap on repeated consecutive failures.
    let now = T0 + 420 * M;
    for (let i = 0; i < 6; i += 1) {
      await recordAggregationFailure(runtime, 1, now, new Error("still down"));
      const row = state(db, 1)!;
      const delay = Number(row.backoff_until) - now;
      expect(delay).toBeLessThanOrEqual(MAX_BACKOFF_MS);
      now = Number(row.backoff_until);
    }
    const capped = state(db, 1)!;
    expect(Number(capped.backoff_until) - Number(capped.last_run_at)).toBe(
      MAX_BACKOFF_MS,
    );
  });

  it("upserts aggregation state with backoff when initialize() fails before any state row exists", async () => {
    const { db, runtime } = setup([1]);
    expect(state(db, 1)).toBeUndefined();

    const failingRunner = {
      mode: "in_process" as const,
      run: async (request: AggregationStepRequest) =>
        executeAggregationSteps(
          {
            ...runtime,
            run: async (statement) => {
              if (statement.tag === "events.aggregation.init") {
                throw new Error("init failed");
              }
              return runtime.run(statement);
            },
          },
          request,
        ),
    };

    const summary = await runEventAggregation({
      db: runtime,
      now: NOW,
      runner: failingRunner,
    });

    expect(summary.failed).toBe(1);
    expect(summary.steps).toBe(0);
    expect(state(db, 1)).toMatchObject({
      site_pk: 1,
      last_run_at: NOW,
      last_error: "init failed",
      backoff_until: NOW + INITIAL_BACKOFF_MS,
    });
  });

  it("returns failed status for idle + failure when another site is already caught up", async () => {
    const { db, d1 } = setup([1, 2]);
    // Both sites are eligible when candidateSites() runs.
    db.prepare(
      "INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour) VALUES (1, 9), (2, 9)",
    ).run();
    const entry = new EventAggregationStep({} as never, { DB: d1 } as never);
    const context = {
      env: {
        DB: d1,
        EVENT_AGGREGATION_STEPS: {
          runSteps: async (request: AggregationStepRequest) => {
            if (request.sitePk === 1) {
              // Concurrent worker catches site 1 up before this step runs -> real "idle".
              db.prepare(
                "UPDATE event_hourly_aggregation_state SET aggregated_until_hour = 17 WHERE site_pk = 1",
              ).run();
              return entry.runSteps(request);
            }
            throw new Error("site 2 failed");
          },
        },
      },
      scheduledTime: NOW,
      startedAt: NOW,
      logger: {
        info: async () => {},
        warn: async () => {},
        error: async () => {},
      },
    } as unknown as Parameters<typeof runEventAggregationTask>[0];

    const outcome = await runEventAggregationTask(context);

    expect(outcome.status).toBe("failed");
    expect(outcome.summary).toMatchObject({
      steps: 0,
      attemptedSteps: 2,
      idle: 1,
      failed: 1,
    });
  });

  it("returns failed status for stale + failure when another site loses its lease", async () => {
    const { db, d1 } = setup([1, 2]);
    db.prepare(
      "INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour) VALUES (1, 9), (2, 9)",
    ).run();
    const context = {
      env: {
        DB: d1,
        EVENT_AGGREGATION_STEPS: {
          runSteps: async (request: AggregationStepRequest) => {
            if (request.sitePk === 1) {
              return {
                results: ["stale" as const],
                token: null,
                metrics: {
                  statements: 2,
                  rowsRead: 1,
                  rowsWritten: 0,
                  unmeteredStatements: 0,
                  durationMs: 1,
                },
              };
            }
            throw new Error("site 2 failed");
          },
        },
      },
      scheduledTime: NOW,
      startedAt: NOW,
      logger: {
        info: async () => {},
        warn: async () => {},
        error: async () => {},
      },
    } as unknown as Parameters<typeof runEventAggregationTask>[0];

    const outcome = await runEventAggregationTask(context);

    expect(outcome.status).toBe("failed");
    expect(outcome.summary).toMatchObject({
      steps: 0,
      attemptedSteps: 8,
      stale: 7,
      failed: 1,
      budgetExhausted: 1,
    });
  });

  it("returns partial status for skipped watermark advancement + failure", async () => {
    const { db, d1 } = setup([1, 2]);
    // Site 1 already processed hour 10 and has empty hours 11..17 to skip; site 2 fails.
    db.prepare(
      "INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour) VALUES (1, 10), (2, 9)",
    ).run();
    const entry = new EventAggregationStep({} as never, { DB: d1 } as never);
    const context = {
      env: {
        DB: d1,
        EVENT_AGGREGATION_STEPS: {
          runSteps: async (request: AggregationStepRequest) => {
            if (request.sitePk === 2) {
              throw new Error("site 2 failed");
            }
            return entry.runSteps(request);
          },
        },
      },
      scheduledTime: NOW,
      startedAt: NOW,
      logger: {
        info: async () => {},
        warn: async () => {},
        error: async () => {},
      },
    } as unknown as Parameters<typeof runEventAggregationTask>[0];

    const outcome = await runEventAggregationTask(context);

    expect(outcome.status).toBe("partial");
    expect(outcome.summary).toMatchObject({
      steps: 1,
      skipped: 1,
      failed: 1,
    });
    expect(Number(outcome.summary?.attemptedSteps)).toBeGreaterThanOrEqual(2);
    expect(state(db, 1)).toMatchObject({ aggregated_until_hour: 17 });
    expect(state(db, 2)).toMatchObject({ last_error: "site 2 failed" });
  });

  it("counts corrupt properties_json via addCountOnly across isolated RPC, logs at coordinator, and advances watermark", async () => {
    const { db, d1 } = setup([1]);
    const nameId = Number(
      (
        db
          .prepare("SELECT id FROM event_names WHERE site_pk = 1 LIMIT 1")
          .get() as { id: number }
      ).id,
    );
    db.exec("PRAGMA ignore_check_constraints = ON");
    db.prepare(
      `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
        properties_json, node_count, payload_bytes) VALUES (?,?,?,?,?,'server',?,1,12)`,
    ).run(1, "corrupt-1", nameId, 10 * H + 1000, 10 * H + 1000, "{not-json");
    db.prepare(
      `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
        properties_json, node_count, payload_bytes) VALUES (?,?,?,?,?,'server',?,1,12)`,
    ).run(1, "corrupt-2", nameId, 10 * H + 2000, 10 * H + 2000, "[broken");
    db.exec("PRAGMA ignore_check_constraints = OFF");

    // Capture an async context outside the coordinator's invocation logger so
    // each EventAggregationStep RPC runs without currentInvocationLogger(), matching production.
    const runIsolatedRpc = AsyncLocalStorage.snapshot();
    const rpcResponses: Array<
      Awaited<ReturnType<EventAggregationStep["runSteps"]>>
    > = [];
    const taskWarnings: Array<{
      event: string;
      message: string;
      data: unknown;
    }> = [];
    const context = {
      env: {
        DB: d1,
        EVENT_AGGREGATION_STEPS: {
          runSteps: (request: AggregationStepRequest) =>
            runIsolatedRpc(async () => {
              expect(currentInvocationLogger()).toBeUndefined();
              const response = await new EventAggregationStep(
                {} as never,
                { DB: d1 } as never,
              ).runSteps(request);
              rpcResponses.push(response);
              return response;
            }),
        },
      },
      scheduledTime: NOW,
      startedAt: NOW,
      logger: {
        info: async () => {},
        warn: async (event: string, message: string, data: unknown) => {
          taskWarnings.push({ event, message, data });
        },
        error: async () => {},
      },
    } as unknown as Parameters<typeof runEventAggregationTask>[0];

    const observability = createInvocationLogger({
      source: "worker",
      trigger: "scheduled",
    });

    const outcome = await runWithInvocationLogger(observability, () =>
      runEventAggregationTask(context),
    );

    expect(outcome.status).toBe("success");
    expect(outcome.summary).toMatchObject({
      failed: 0,
      published: 1,
      malformedPayloads: 2,
      loopback: 1,
    });
    expect(
      rpcResponses.some(
        (response) =>
          response.malformedPayloads === 2 &&
          response.malformedPayloadHours?.length === 1 &&
          response.malformedPayloadHours[0]?.hour === 10 &&
          response.malformedPayloadHours[0]?.count === 2,
      ),
    ).toBe(true);
    expect(state(db, 1)).toMatchObject({
      aggregated_until_hour: 17,
      last_error: null,
    });

    const rollup = db
      .prepare(
        `SELECT event_count, count_complete, field_stats_complete
         FROM event_hourly_rollups WHERE site_pk = 1 AND hour_bucket = 10`,
      )
      .get() as {
      event_count: number;
      count_complete: number;
      field_stats_complete: number;
    };
    expect(rollup).toEqual({
      event_count: 3,
      count_complete: 1,
      field_stats_complete: 0,
    });

    const warnings = observability
      .build()
      .logs.filter(
        (entry) =>
          entry.level === "warn" &&
          entry.message === "event_aggregation.malformed_payload",
      );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.data).toEqual({
      sitePk: 1,
      hour: 10,
      malformedPayloads: 2,
    });
    expect(taskWarnings).toEqual([
      {
        event: "event_aggregation_malformed_payload",
        message:
          "Event hourly aggregation encountered malformed properties_json",
        data: {
          sitePk: 1,
          hour: 10,
          malformedPayloads: 2,
        },
      },
    ]);
  });

  it("logs event_aggregation.run within the 12-key cap without truncating trailing metrics", async () => {
    const { d1 } = setup([1]);
    const entry = new EventAggregationStep({} as never, { DB: d1 } as never);
    const observability = createInvocationLogger({
      source: "worker",
      trigger: "scheduled",
    });
    const context = {
      env: {
        DB: d1,
        EVENT_AGGREGATION_STEPS: {
          runSteps: (request: AggregationStepRequest) =>
            entry.runSteps(request),
        },
      },
      scheduledTime: NOW,
      startedAt: NOW,
      logger: {
        info: async () => {},
        warn: async () => {},
        error: async () => {},
      },
    } as unknown as Parameters<typeof runEventAggregationTask>[0];

    await runWithInvocationLogger(observability, () =>
      runEventAggregationTask(context),
    );

    const runLog = observability
      .build()
      .logs.find((log) => log.message === "event_aggregation.run");
    expect(runLog).toBeDefined();
    const keys = Object.keys(runLog?.data ?? {});
    expect(keys.length).toBeLessThanOrEqual(12);
    expect(runLog?.data).toMatchObject({
      sites: expect.any(Number),
      steps: expect.any(Number),
      published: expect.any(Number),
      failed: expect.any(Number),
      calls: expect.any(Number),
      statements: expect.any(Number),
      rowsRead: expect.any(Number),
      rowsWritten: expect.any(Number),
      unmeteredCalls: expect.any(Number),
      durationMs: expect.any(Number),
      maxCallMs: expect.any(Number),
      budgetExhausted: expect.any(Number),
    });
  });

  it("logs a warning when recordAggregationFailure itself throws", async () => {
    const { runtime } = setup([1]);
    const observability = createInvocationLogger({
      source: "worker",
      trigger: "scheduled",
    });
    const brokenRuntime = {
      ...runtime,
      run: async (statement: Parameters<typeof runtime.run>[0]) => {
        if (statement.tag === "events.aggregation.failure") {
          throw new Error("d1 write unavailable");
        }
        return runtime.run(statement);
      },
    };
    const recordErrors: Array<{ sitePk: number; error: string }> = [];

    const summary = await runWithInvocationLogger(observability, () =>
      runEventAggregation({
        db: brokenRuntime,
        now: NOW,
        runner: {
          mode: "loopback",
          run: async () => {
            throw new Error("step crashed");
          },
        },
        onFailureRecordError: (failure) => {
          recordErrors.push(failure);
        },
      }),
    );

    expect(summary.failed).toBe(1);
    expect(recordErrors).toEqual([
      { sitePk: 1, error: "d1 write unavailable" },
    ]);
    const warnings = observability
      .build()
      .logs.filter(
        (entry) =>
          entry.level === "warn" &&
          entry.message === "event_aggregation.failure_record_failed",
      );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.data).toEqual({
      sitePk: 1,
      error: "d1 write unavailable",
    });
  });
});
