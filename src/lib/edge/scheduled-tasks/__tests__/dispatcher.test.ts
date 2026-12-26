import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FakeD1Database, FakeTaskRunners } from "./task-harness";

const runScheduledTask = vi.hoisted(() => vi.fn());
const runHourlyAggregation = vi.hoisted(() => vi.fn());
const runNotificationTick = vi.hoisted(() => vi.fn());
const runDatabaseMaintenance = vi.hoisted(() => vi.fn());

const failInterruptedRun = vi.hoisted(() => vi.fn());
vi.mock("@/lib/edge/scheduled-tasks/runner", () => ({
  failInterruptedRun,
  runScheduledTask,
}));
vi.mock("@/lib/edge/scheduled-tasks/hourly-rollup", () => ({
  runHourlyAggregation,
}));
vi.mock("@/lib/notifications/edge/notification-task", () => ({
  runNotificationTick,
}));
vi.mock("@/lib/edge/scheduled-tasks/database-maintenance", () => ({
  runDatabaseMaintenance,
}));

const { dispatchInternalScheduledTasks } =
  await import("@/lib/edge/scheduled-tasks/dispatcher");
const { TaskRunner } = await import("@/lib/edge/scheduled-tasks/task-runner");
const { SCHEDULED_TASKS } = await import("@/lib/edge/scheduled-tasks/registry");

function observability() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as never;
}

function seed(d1: FakeD1Database, key: string, nextRunAt: number, enabled = 1) {
  d1.seed(key, nextRunAt, enabled);
}

const runnersByDatabase = new WeakMap<FakeD1Database, FakeTaskRunners>();
function createEnv(d1: FakeD1Database) {
  let runners = runnersByDatabase.get(d1);
  if (!runners) {
    runners = new FakeTaskRunners(TaskRunner);
    runnersByDatabase.set(d1, runners);
  }
  return runners.attach(d1);
}

/** One Cron tick, followed by the alarms of the task runners it started. */
async function tick(d1: FakeD1Database, now: number) {
  vi.setSystemTime(now);
  await dispatchInternalScheduledTasks(createEnv(d1), now, observability());
  await runnersByDatabase.get(d1)!.settle();
}

describe("internal scheduled task dispatcher", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runScheduledTask.mockResolvedValue({});
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("starts sweep and releases its diagnostic decision even when the schedule read stalls", async () => {
    const d1 = new FakeD1Database();
    const original = d1.prepare.bind(d1);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    d1.prepare = (sql: string) => {
      const statement = original(sql);
      return {
        ...statement,
        all: async <T>() => {
          await blocked;
          return statement.all<T>();
        },
      };
    };
    const { sweepIngestAlarms } = await import("@/lib/edge/ingest/alarm-sweep");
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    const sweepEnv = {
      DB: {
        prepare: vi.fn(() => ({
          all: vi.fn(async () => ({
            results: [{ id: "site-a" }, { id: "site-b" }],
          })),
        })),
      },
      INGEST_DO: {
        idFromName: vi.fn((id: string) => id),
        get: vi.fn(() => ({ fetch })),
      },
    } as never;
    const sweep = vi.fn((decision?: Parameters<typeof sweepIngestAlarms>[2]) =>
      sweepIngestAlarms(sweepEnv, observability(), decision),
    );
    const run = dispatchInternalScheduledTasks(
      createEnv(d1),
      Date.UTC(2026, 11, 4, 10, 30),
      observability(),
      sweep,
    );
    try {
      expect(sweep).toHaveBeenCalledOnce();
      await sweep.mock.results[0]!.value;
      expect(fetch).toHaveBeenCalledTimes(2);
      for (const call of fetch.mock.calls) {
        expect(call).toEqual([
          "https://ingest.internal/reconcile",
          { method: "POST" },
        ]);
      }
      expect(d1.calls).toHaveLength(0);
    } finally {
      release();
      await run;
      d1.close();
    }
  });

  it("runs only notification dispatch on a 30-minute tick", async () => {
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 30);
    const nowSeconds = now / 1000;
    seed(d1, "notification_tick", nowSeconds - 1);
    seed(d1, "visit_hourly_rollup", nowSeconds + 1);
    seed(d1, "database_maintenance", nowSeconds + 1);

    await tick(d1, now);

    expect(runScheduledTask).toHaveBeenCalledTimes(1);
    expect(runScheduledTask.mock.calls[0]?.[1].key).toBe("notification_tick");
    d1.close();
  });

  it("runs hourly and daily tasks when their schedules are due", async () => {
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 0);
    const nowSeconds = now / 1000;
    seed(d1, "notification_tick", 0);
    seed(d1, "visit_hourly_rollup", 0);
    seed(d1, "database_maintenance", 0);

    await tick(d1, now);

    expect(runScheduledTask.mock.calls.map((call) => call[1].key)).toEqual([
      "notification_tick",
      "visit_hourly_rollup",
      "database_maintenance",
    ]);
    expect(
      d1.db
        .prepare(
          "SELECT task_key, next_run_at AS nextRunAt FROM scheduled_task_schedule_state WHERE last_run_at IS NOT NULL ORDER BY task_key",
        )
        .all(),
    ).toEqual([
      {
        task_key: "database_maintenance",
        nextRunAt: Date.UTC(2026, 8, 1) / 1000,
      },
      { task_key: "notification_tick", nextRunAt: nowSeconds + 1800 },
      { task_key: "visit_hourly_rollup", nextRunAt: nowSeconds + 3600 },
    ]);
    expect(d1.updates()).toHaveLength(6);
    expect(
      d1.calls.filter(({ method }) => method === "all")[0]?.sql,
    ).not.toMatch(/ORDER BY/i);
    d1.close();
  });

  it("runs background upgrades like other tasks and honours disable", async () => {
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 30);
    seed(d1, "background_upgrade", 0, 0);
    seed(d1, "event_hourly_rollup", 0);
    await tick(d1, now);
    expect(runScheduledTask.mock.calls.map((call) => call[1].key)).toEqual([
      "event_hourly_rollup",
    ]);
    expect(d1.calls.some((call) => call.sql.includes("sqlite_schema"))).toBe(
      false,
    );
    runScheduledTask.mockClear();
    d1.db.exec(
      "UPDATE scheduled_task_schedule_state SET enabled=1, next_run_at=0 WHERE task_key IN ('background_upgrade', 'event_hourly_rollup')",
    );
    await tick(d1, now + 1800000);
    expect(runScheduledTask.mock.calls.map((call) => call[1].key)).toEqual(
      expect.arrayContaining(["background_upgrade", "event_hourly_rollup"]),
    );
    d1.close();
  });

  it("records a skipped background upgrade on a database without legacy tables", async () => {
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 30);
    seed(d1, "background_upgrade", 0);
    d1.db.exec(`
      CREATE TABLE configs (config_key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      INSERT INTO configs VALUES ('upgrade.outbound_click_rename', '{"done":true}');
    `);
    const logger = { info: vi.fn(), warn: vi.fn() };
    runScheduledTask.mockImplementationOnce(
      async (env, _definition, scheduledTime, handler) => {
        expect(
          await handler({ env, scheduledTime, startedAt: now, logger }),
        ).toEqual({
          status: "skipped",
          summary: { status: "absent" },
        });
        return {};
      },
    );
    await tick(d1, now);
    expect(logger.info).toHaveBeenCalledWith(
      "background_upgrade_checked",
      "Background upgrade checked",
      { status: "absent" },
    );
    expect(logger.warn).not.toHaveBeenCalled();
    expect(
      d1.calls.filter((call) => call.sql.includes("sqlite_schema")),
    ).toHaveLength(1);
    d1.close();
  });

  it("allows only one concurrent tick to claim the same task", async () => {
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 30);
    seed(d1, "notification_tick", 0);

    vi.setSystemTime(now);
    // Two separate sets of runners, as with two live Worker versions.
    const sets = [1, 2].map(() => new FakeTaskRunners(TaskRunner));
    await Promise.all(
      sets.map(async (runners) => {
        await dispatchInternalScheduledTasks(
          runners.attach(d1),
          now,
          observability(),
        );
        await runners.settle();
      }),
    );

    expect(runScheduledTask).toHaveBeenCalledTimes(1);
    const attemptedClaims = d1.calls.filter(
      ({ method, sql }) =>
        method === "run" && sql.includes('SET "claim_token" = ?'),
    );
    expect(attemptedClaims).toHaveLength(2);
    expect(
      d1.calls.filter(
        ({ method, sql }) => method === "run" && sql.includes("UPDATE"),
      ),
    ).toHaveLength(3);
    d1.close();
  });

  it("replaces an expired claim with one conditional update", async () => {
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 30);
    const nowSeconds = now / 1000;
    seed(d1, "notification_tick", 0);
    d1.db
      .prepare(
        "UPDATE scheduled_task_schedule_state SET claim_token = ?, claim_expires_at = ? WHERE task_key = ?",
      )
      .run("expired-token", nowSeconds - 1, "notification_tick");
    runScheduledTask.mockImplementationOnce(async () => {
      const row = d1.db
        .prepare(
          "SELECT claim_token, claim_expires_at FROM scheduled_task_schedule_state WHERE task_key = ?",
        )
        .get("notification_tick") as {
        claim_token: string;
        claim_expires_at: number;
      };
      expect(row.claim_token).not.toBe("expired-token");
      expect(row.claim_expires_at).toBe(nowSeconds + 10 * 60);
      return {};
    });

    await tick(d1, now);

    const claimUpdates = d1.calls.filter(
      ({ method, sql }) =>
        method === "run" &&
        sql.includes("UPDATE") &&
        sql.includes("claim_expires_at") &&
        sql.includes("claim_token"),
    );
    expect(claimUpdates).toHaveLength(2);
    expect(runScheduledTask).toHaveBeenCalledTimes(1);
    d1.close();
  });

  it("fails closed when the atomic claim update errors", async () => {
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 30);
    seed(d1, "notification_tick", 0);
    d1.failNextUpdate = true;

    await tick(d1, now);

    expect(runScheduledTask).not.toHaveBeenCalled();
    expect(
      d1.calls.filter(
        ({ method, sql }) => method === "run" && sql.includes("UPDATE"),
      ),
    ).toHaveLength(1);
    d1.close();
  });

  it("does not release a claim after ownership changes", async () => {
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 30);
    seed(d1, "notification_tick", 0);
    runScheduledTask.mockImplementationOnce(async () => {
      d1.db
        .prepare(
          "UPDATE scheduled_task_schedule_state SET claim_token = ? WHERE task_key = ?",
        )
        .run("replacement-owner", "notification_tick");
      return {};
    });

    await tick(d1, now);

    expect(
      d1.db
        .prepare(
          "SELECT claim_token, last_run_at, next_run_at FROM scheduled_task_schedule_state WHERE task_key = ?",
        )
        .get("notification_tick"),
    ).toEqual({
      claim_token: "replacement-owner",
      last_run_at: null,
      next_run_at: 0,
    });
    d1.close();
  });

  it("preserves the configured daily phase when a cron tick arrives late", async () => {
    const d1 = new FakeD1Database();
    const due = Date.UTC(2026, 7, 31, 14, 30) / 1000;
    seed(d1, "database_maintenance", due);
    d1.db
      .prepare(
        "UPDATE scheduled_task_schedule_state SET schedule_json = ? WHERE task_key = ?",
      )
      .run(
        JSON.stringify({ kind: "daily", timezone: "UTC", time: "14:30" }),
        "database_maintenance",
      );
    const maintenanceRuns = () =>
      runScheduledTask.mock.calls.filter(
        (call) => call[1].key === "database_maintenance",
      );
    await tick(d1, Date.UTC(2026, 7, 31, 17, 0));
    expect(maintenanceRuns()).toHaveLength(1);
    expect(
      d1.db
        .prepare(
          "SELECT next_run_at FROM scheduled_task_schedule_state WHERE task_key = 'database_maintenance'",
        )
        .get()?.next_run_at,
    ).toBe(Date.UTC(2026, 8, 1, 14, 30) / 1000);
    await tick(d1, Date.UTC(2026, 8, 1, 0, 0));
    expect(maintenanceRuns()).toHaveLength(1);
    await tick(d1, Date.UTC(2026, 8, 1, 14, 30));
    expect(maintenanceRuns()).toHaveLength(2);
    expect(
      d1.db
        .prepare(
          "SELECT next_run_at FROM scheduled_task_schedule_state WHERE task_key = 'database_maintenance'",
        )
        .get()?.next_run_at,
    ).toBe(Date.UTC(2026, 8, 2, 14, 30) / 1000);
    d1.close();
  });

  it("does not claim a stale due-state snapshot after another task changes the schedule", async () => {
    const d1 = new FakeD1Database();
    seed(d1, "notification_tick", 0);
    seed(d1, "database_maintenance", 0);
    runScheduledTask.mockImplementationOnce(async () => {
      d1.db
        .prepare(
          "UPDATE scheduled_task_schedule_state SET schedule_json=?, next_run_at=? WHERE task_key=?",
        )
        .run(
          JSON.stringify({ kind: "daily", timezone: "UTC", time: "15:30" }),
          Date.UTC(2026, 7, 31, 15, 30) / 1000,
          "database_maintenance",
        );
      return {};
    });
    await tick(d1, Date.UTC(2026, 7, 31, 14, 30));
    expect(runScheduledTask).toHaveBeenCalledTimes(1);
    expect(
      d1.db
        .prepare(
          "SELECT next_run_at FROM scheduled_task_schedule_state WHERE task_key='database_maintenance'",
        )
        .get()?.next_run_at,
    ).toBe(Date.UTC(2026, 7, 31, 15, 30) / 1000);
    d1.close();
  });

  it("does not claim disabled tasks", async () => {
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 30);
    seed(d1, "notification_tick", 0, 0);

    await tick(d1, now);

    expect(runScheduledTask).not.toHaveBeenCalled();
    expect(d1.updates()).toHaveLength(0);
    d1.close();
  });

  it("does not issue a claim update for a task that is not due", async () => {
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 30);
    seed(d1, "notification_tick", now / 1000 + 1);

    await tick(d1, now);

    expect(runScheduledTask).not.toHaveBeenCalled();
    expect(d1.updates()).toHaveLength(0);
    d1.close();
  });

  it("adds tasks that a release introduced at their next regular time", async () => {
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 30);
    seed(d1, "notification_tick", now / 1000 + 1800, 0);
    await tick(d1, now);
    expect(runScheduledTask).not.toHaveBeenCalled();
    const rows = d1.db
      .prepare(
        "SELECT task_key, enabled, next_run_at FROM scheduled_task_schedule_state",
      )
      .all();
    expect(rows).toHaveLength(SCHEDULED_TASKS.length);
    expect(d1.state("notification_tick").enabled).toBe(0);
    expect(d1.state("visit_hourly_rollup")).toMatchObject({
      enabled: 1,
      next_run_at: Date.UTC(2026, 7, 31, 11) / 1000,
    });
    expect(d1.state("database_maintenance")).toMatchObject({
      next_run_at: Date.UTC(2026, 8, 1) / 1000,
    });
    const inserts = () =>
      d1.calls.filter(({ sql }) => sql.includes("INSERT")).length;
    const before = inserts();
    await tick(d1, now + 60_000);
    expect(inserts()).toBe(before);
    d1.close();
  });

  it("starts the other tasks when one runner is unavailable", async () => {
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 0);
    seed(d1, "notification_tick", 0);
    seed(d1, "visit_hourly_rollup", 0);
    const env = createEnv(d1);
    const namespace = env.TASK_RUNNER_DO!;
    env.TASK_RUNNER_DO = {
      ...namespace,
      get: (id: DurableObjectId) => {
        if (String(id) === "notification_tick") throw new Error("overloaded");
        return namespace.get(id);
      },
    } as typeof namespace;
    const logger = observability() as { error: ReturnType<typeof vi.fn> };
    vi.setSystemTime(now);
    await dispatchInternalScheduledTasks(env, now, logger as never);
    await runnersByDatabase.get(d1)!.settle();
    expect(logger.error).toHaveBeenCalledWith("scheduled_task.start_failed", {
      taskKey: "notification_tick",
      reason: "start_failed",
      errorName: "Error",
    });
    expect(runScheduledTask.mock.calls.map((call) => call[1].key)).toEqual([
      "visit_hourly_rollup",
    ]);
    expect(d1.state("notification_tick").next_run_at).toBe(0);
    d1.close();
  });

  it("logs structured taskKey diagnostics and a typed safe error signal when TASK_RUNNER_DO is missing", async () => {
    const { createInvocationLogger } =
      await import("@/lib/edge/observability/logger");
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 0);
    seed(d1, "notification_tick", 0);
    seed(d1, "visit_hourly_rollup", 0);
    seed(d1, "performance_report", 0);
    const env = createEnv(d1);
    delete env.TASK_RUNNER_DO;

    const logger = createInvocationLogger({
      source: "worker",
      trigger: "scheduled",
      now: () => now,
    });
    vi.setSystemTime(now);
    await dispatchInternalScheduledTasks(env, now, logger);

    const record = logger.build();
    expect(record.failure).toEqual({
      category: "infrastructure",
      code: "scheduled_failed",
      operation: "scheduled.tasks",
      severity: "error",
    });
    const startFailures = record.logs.filter(
      (entry) =>
        entry.level === "error" &&
        entry.message === "scheduled_task.start_failed",
    );
    expect(startFailures.map((entry) => entry.data)).toEqual([
      {
        taskKey: "notification_tick",
        reason: "missing_task_runner_binding",
        binding: "TASK_RUNNER_DO",
      },
      {
        taskKey: "visit_hourly_rollup",
        reason: "missing_task_runner_binding",
        binding: "TASK_RUNNER_DO",
      },
    ]);
    expect(runScheduledTask.mock.calls.map((call) => call[1].key)).toEqual([
      "performance_report",
    ]);
    d1.close();
  });

  it("runs the issue feedback inside the Cron invocation", async () => {
    const d1 = new FakeD1Database();
    const now = Date.UTC(2026, 7, 31, 10, 0);
    seed(d1, "performance_report", 0);
    const env = createEnv(d1);
    vi.setSystemTime(now);
    await dispatchInternalScheduledTasks(env, now, observability());
    expect(runScheduledTask.mock.calls.map((call) => call[1].key)).toEqual([
      "performance_report",
    ]);
    expect(d1.state("performance_report")).toMatchObject({
      last_run_at: now / 1000,
      claim_token: null,
    });
    d1.close();
  });
});
