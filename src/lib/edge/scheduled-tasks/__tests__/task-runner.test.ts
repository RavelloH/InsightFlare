import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";

import { FakeD1Database, FakeTaskRunners } from "./task-harness";

const runScheduledTask = vi.hoisted(() => vi.fn());
vi.mock("@/lib/edge/scheduled-tasks/runner", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runScheduledTask,
}));

const {
  CLAIM_RETRY_MS,
  CONTINUATION_DELAY_MS,
  MAX_CLAIM_ATTEMPTS,
  MAX_CONTINUATIONS,
  MAX_DELAYED_CONTINUATIONS,
  RETRY_DELAY_MS,
  RUN_TIME_LIMIT_MS,
  TaskRunner,
} = await import("@/lib/edge/scheduled-tasks/task-runner");
const {
  DEFAULT_SUBREQUEST_LIMIT,
  MIN_SUBREQUEST_LIMIT,
  resolveSubrequestLimit,
} = await import("@/lib/edge/scheduled-tasks/subrequest-budget");
const { CLAIM_LEASE_SECONDS, CLAIM_RENEW_MS } =
  await import("@/lib/edge/scheduled-tasks/execution");

const NOW = Date.UTC(2026, 7, 31, 10, 0);
const SECONDS = NOW / 1000;
const HOURLY = "visit_hourly_rollup";
const cron = { trigger: "cron", scheduledTime: NOW } as const;

type RunArguments = [
  env: unknown,
  definition: { key: string; triggerType: string; runId: string },
  scheduledTime: number | undefined,
  handler: unknown,
  observability: unknown,
  shouldStop: NonNullable<ScheduledTaskContext["shouldStop"]>,
];
const runs = () => runScheduledTask.mock.calls as RunArguments[];
const triggers = () => runs().map((call) => call[1].triggerType);

describe("TaskRunner", () => {
  let d1: FakeD1Database;
  let runners: FakeTaskRunners;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    for (const level of ["log", "warn", "error"] as const)
      vi.spyOn(console, level).mockImplementation(() => {});
    runScheduledTask.mockReset().mockResolvedValue({});
    d1 = new FakeD1Database();
    runners = new FakeTaskRunners(TaskRunner);
    runners.attach(d1);
  });
  afterEach(() => {
    d1.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const start = (
    taskKey:
      | "visit_hourly_rollup"
      | "notification_tick"
      | "site_insights"
      | "database_maintenance",
  ) => runners.instance(taskKey).runner.start({ taskKey, ...cron });

  it("runs a due task once and moves its schedule", async () => {
    d1.seed(HOURLY, SECONDS);
    expect(await start(HOURLY)).toBe(true);
    // The alarm has not fired yet, so a second request is the same run.
    expect(await start(HOURLY)).toBe(false);
    await runners.settle();
    expect(triggers()).toEqual(["cron"]);
    expect(d1.state(HOURLY)).toMatchObject({
      last_run_at: SECONDS,
      next_run_at: SECONDS + 3600,
      claim_token: null,
      claim_expires_at: null,
      last_error: null,
    });
  });

  it("does nothing when the task is unknown, disabled or no longer due", async () => {
    await start(HOURLY);
    await runners.settle();
    d1.seed(HOURLY, SECONDS, 0);
    await start(HOURLY);
    await runners.settle();
    d1.seed("notification_tick", SECONDS + 1);
    await start("notification_tick");
    await runners.settle();
    expect(runScheduledTask).not.toHaveBeenCalled();
    expect(runners.instance(HOURLY).storage.values.get("state")).toEqual({});
  });

  it("runs a disabled task by hand without touching its schedule", async () => {
    d1.seed(HOURLY, SECONDS + 900, 0);
    const { runner } = runners.instance(HOURLY);
    await runner.start({
      taskKey: HOURLY,
      trigger: "manual",
      requestedBy: "admin-1",
    });
    await runners.settle();
    expect(runs()[0]![1]).toMatchObject({
      triggerType: "manual",
      requestedBy: "admin-1",
    });
    expect(runs()[0]![2]).toBeUndefined();
    expect(d1.state(HOURLY)).toMatchObject({
      enabled: 0,
      next_run_at: SECONDS + 900,
      claim_token: null,
    });
  });

  it("leaves a task alone that another Worker version is running", async () => {
    d1.seed(HOURLY, SECONDS);
    d1.db.exec(
      `UPDATE scheduled_task_schedule_state SET claim_token = 'other', claim_expires_at = ${SECONDS + 60}`,
    );
    await start(HOURLY);
    await runners.settle();
    expect(runScheduledTask).not.toHaveBeenCalled();
    expect(d1.state(HOURLY)).toMatchObject({
      claim_token: "other",
      next_run_at: SECONDS,
    });
  });

  it("renews its claim during a long run and refuses a second one", async () => {
    d1.seed(HOURLY, SECONDS);
    let finish!: () => void;
    runScheduledTask.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve({}))),
    );
    await start(HOURLY);
    const settled = runners.settle();
    await vi.waitFor(() => expect(runScheduledTask).toHaveBeenCalled());
    expect(await start(HOURLY)).toBe(false);
    await vi.advanceTimersByTimeAsync(CLAIM_RENEW_MS);
    expect(d1.state(HOURLY).claim_expires_at).toBe(
      SECONDS + CLAIM_RENEW_MS / 1000 + CLAIM_LEASE_SECONDS,
    );
    finish();
    await settled;
    expect(d1.state(HOURLY).claim_expires_at).toBeNull();
  });

  it("retries a repeatable task twice and then waits for its schedule", async () => {
    d1.seed(HOURLY, SECONDS);
    runScheduledTask.mockRejectedValue(new Error("boom"));
    await start(HOURLY);
    await runners.settle();
    expect(d1.state(HOURLY)).toMatchObject({
      next_run_at: SECONDS + 3600,
      last_error: "Error: boom",
    });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      vi.setSystemTime(Date.now() + RETRY_DELAY_MS);
      await runners.settle();
    }
    expect(triggers()).toEqual(["cron", "retry", "retry"]);
    expect(d1.state(HOURLY).next_run_at).toBe(SECONDS + 3600);
  });

  it("does not retry notifications, manual runs or a task disabled meanwhile", async () => {
    d1.seed(HOURLY, SECONDS);
    d1.seed("notification_tick", SECONDS);
    runScheduledTask.mockRejectedValue(new Error("boom"));
    await start("notification_tick");
    await runners.instance(HOURLY).runner.start({
      taskKey: HOURLY,
      trigger: "manual",
    });
    await runners.settle();
    vi.setSystemTime(Date.now() + RETRY_DELAY_MS);
    await runners.settle();
    expect(runScheduledTask).toHaveBeenCalledTimes(2);

    await start(HOURLY);
    await runners.settle();
    d1.db.exec("UPDATE scheduled_task_schedule_state SET enabled = 0");
    vi.setSystemTime(Date.now() + RETRY_DELAY_MS);
    await runners.settle();
    expect(runScheduledTask).toHaveBeenCalledTimes(3);
  });

  it("lets a manual run take the place of a waiting retry", async () => {
    d1.seed(HOURLY, SECONDS);
    runScheduledTask.mockRejectedValueOnce(new Error("boom"));
    await start(HOURLY);
    await runners.settle();
    expect(
      await runners.instance(HOURLY).runner.start({
        taskKey: HOURLY,
        trigger: "manual",
      }),
    ).toBe(true);
    await runners.settle();
    vi.setSystemTime(Date.now() + RETRY_DELAY_MS);
    await runners.settle();
    expect(triggers()).toEqual(["cron", "manual"]);
  });

  it("continues at once after the time limit, but not forever", async () => {
    d1.seed(HOURLY, SECONDS);
    runScheduledTask.mockResolvedValue({ stopped: "time_limit" });
    await start(HOURLY);
    await runners.settle();
    expect(runScheduledTask).toHaveBeenCalledTimes(MAX_CONTINUATIONS + 1);
    expect(d1.state(HOURLY).next_run_at).toBe(SECONDS + 3600);
  });

  it("continues at once after the subrequest limit without retry backoff", async () => {
    d1.seed(HOURLY, SECONDS);
    runScheduledTask
      .mockResolvedValueOnce({ stopped: "subrequest_limit" })
      .mockResolvedValueOnce({ status: "success" });
    await start(HOURLY);
    await runners.settle();
    // Both runs happen immediately with no retry trigger or retry delay.
    expect(triggers()).toEqual(["cron", "cron"]);
    expect(d1.state(HOURLY)).toMatchObject({
      next_run_at: SECONDS + 3600,
      claim_token: null,
      last_error: null,
    });

    // Respects MAX_CONTINUATIONS when every run stops for subrequest budget.
    runScheduledTask.mockReset().mockResolvedValue({
      stopped: "subrequest_limit",
    });
    vi.setSystemTime(NOW + 3_600_000);
    await runners.instance(HOURLY).runner.start({
      taskKey: HOURLY,
      trigger: "cron",
      scheduledTime: NOW + 3_600_000,
    });
    await runners.settle();
    expect(runScheduledTask).toHaveBeenCalledTimes(MAX_CONTINUATIONS + 1);
    expect(triggers().every((trigger) => trigger === "cron")).toBe(true);
  });

  it("reports subrequest_limit once the per-invocation budget is exhausted for site_insights", async () => {
    d1.seed("site_insights", SECONDS);
    runScheduledTask.mockImplementationOnce(async (...args) => {
      const [trackedEnv, , , , , shouldStop, budget] = args as [
        { DB: D1Database },
        unknown,
        unknown,
        unknown,
        unknown,
        NonNullable<ScheduledTaskContext["shouldStop"]>,
        NonNullable<ScheduledTaskContext["subrequestBudget"]>,
      ];
      expect(budget.limit).toBe(50);
      expect(budget.reserve).toBe(14);
      expect(shouldStop()).toBeNull();
      while (budget.remaining() > 0) {
        await trackedEnv.DB.prepare(
          "SELECT task_key FROM scheduled_task_schedule_state",
        ).all();
      }
      expect(shouldStop()).toBe("subrequest_limit");
      return { stopped: "subrequest_limit" };
    });
    await start("site_insights");
    await runners.settle();
    expect(triggers()).toEqual(["cron", "cron"]);
  });

  it("respects TASK_SUBREQUEST_LIMIT when raising the per-invocation ceiling for site_insights", async () => {
    d1.seed("site_insights", SECONDS);
    const attached = runners.attach(d1);
    attached.TASK_SUBREQUEST_LIMIT = "1000";
    runScheduledTask.mockImplementationOnce(async (...args) => {
      const budget = args[6] as NonNullable<
        ScheduledTaskContext["subrequestBudget"]
      >;
      expect(budget.limit).toBe(1000);
      expect(budget.reserve).toBe(14);
      expect(budget.remaining()).toBeGreaterThan(950);
      return { status: "success" };
    });
    await start("site_insights");
    await runners.settle();
    expect(triggers()).toEqual(["cron"]);
  });

  it("scopes the subrequest soft guard to site_insights without throttling sibling workloads", async () => {
    const siblingKeys = [
      "visit_hourly_rollup",
      "database_maintenance",
      "notification_tick",
    ] as const;
    for (const taskKey of siblingKeys) {
      d1.seed(taskKey, SECONDS);
      runScheduledTask.mockImplementationOnce(async (...args) => {
        const [taskEnv, , , , , shouldStop, budget] = args as [
          { DB: D1Database },
          unknown,
          unknown,
          unknown,
          unknown,
          NonNullable<ScheduledTaskContext["shouldStop"]>,
          ScheduledTaskContext["subrequestBudget"],
        ];
        expect(budget).toBeUndefined();
        for (let index = 0; index < 60; index += 1) {
          await taskEnv.DB.prepare(
            "SELECT task_key FROM scheduled_task_schedule_state",
          ).all();
        }
        expect(shouldStop()).toBeNull();
        return { status: "success" };
      });
      await start(taskKey);
    }
    await runners.settle();
    expect(runScheduledTask).toHaveBeenCalledTimes(siblingKeys.length);
  });

  it("persists checkpoints across continuations, DO cold restarts, and retries, and clears on completion", async () => {
    d1.seed(HOURLY, SECONDS);
    const seenCheckpoints: Array<Record<string, unknown> | undefined> = [];
    runScheduledTask
      .mockImplementationOnce(async (...args) => {
        seenCheckpoints.push(args[7] as Record<string, unknown> | undefined);
        return {
          stopped: "subrequest_limit",
          checkpoint: { phase: "live", liveAfterSiteId: "site-16" },
        };
      })
      .mockImplementationOnce(async (...args) => {
        seenCheckpoints.push(args[7] as Record<string, unknown> | undefined);
        throw new Error("transient D1 error");
      })
      .mockImplementationOnce(async (...args) => {
        seenCheckpoints.push(args[7] as Record<string, unknown> | undefined);
        return {
          stopped: "subrequest_limit",
          checkpoint: { phase: "daily" },
        };
      })
      .mockImplementationOnce(async (...args) => {
        seenCheckpoints.push(args[7] as Record<string, unknown> | undefined);
        return { status: "success" };
      });

    await start(HOURLY);
    // Run invocation 1 manually so we can simulate a DO cold restart before continuation.
    const first = runners.instance(HOURLY);
    first.storage.alarmAt = null;
    await first.runner.alarm();
    expect(seenCheckpoints).toEqual([undefined]);
    expect(first.storage.alarmAt).not.toBeNull();

    // Cold-restart the Durable Object on the same storage; continuation must keep checkpoint.
    const restarted = runners.restart(HOURLY);
    restarted.storage.alarmAt = null;
    await restarted.runner.alarm();
    // Invocation 2 threw a transient error, so a retry is scheduled with the same checkpoint.
    expect(seenCheckpoints).toEqual([
      undefined,
      { phase: "live", liveAfterSiteId: "site-16" },
    ]);
    expect(d1.state(HOURLY).last_error).toBe("Error: transient D1 error");

    // Advance past retry backoff and settle the remaining continuation + completion.
    vi.setSystemTime(Date.now() + RETRY_DELAY_MS);
    await runners.settle();
    expect(seenCheckpoints).toEqual([
      undefined,
      { phase: "live", liveAfterSiteId: "site-16" },
      { phase: "live", liveAfterSiteId: "site-16" },
      { phase: "daily" },
    ]);
    expect(triggers()).toEqual(["cron", "cron", "retry", "retry"]);
    expect(restarted.storage.values.get("state")).toEqual({});
  });

  it("tells the task to stop on request or when its time is up", async () => {
    d1.seed(HOURLY, SECONDS);
    const { runner } = runners.instance(HOURLY);
    expect(await runner.stop()).toBe(false);
    runScheduledTask.mockImplementationOnce(async (...args) => {
      const shouldStop = (args as RunArguments)[5];
      expect(shouldStop()).toBeNull();
      vi.setSystemTime(NOW + RUN_TIME_LIMIT_MS);
      expect(shouldStop()).toBe("time_limit");
      expect(await runner.stop()).toBe(true);
      expect(shouldStop()).toBe("requested");
      return { stopped: "time_limit" };
    });
    await start(HOURLY);
    await runners.settle();
    // A stopped run is neither continued nor remembered by the next one.
    expect(runScheduledTask).toHaveBeenCalledTimes(1);
    await runner.start({ taskKey: HOURLY, trigger: "manual" });
    runScheduledTask.mockImplementationOnce(async (...args) => {
      expect((args as RunArguments)[5]()).toBeNull();
      return {};
    });
    await runners.settle();
    expect(runScheduledTask).toHaveBeenCalledTimes(2);
  });

  it("reports an interrupted run, frees the task and retries it later", async () => {
    d1.seed(HOURLY, SECONDS);
    let runId = "";
    runScheduledTask.mockImplementationOnce((...args) => {
      runId = (args as RunArguments)[1].runId;
      d1.db
        .prepare(
          "INSERT INTO scheduled_task_runs (id, status, started_at_ms) VALUES (?, 'running', ?)",
        )
        .run(runId, NOW);
      return new Promise(() => {});
    });
    await start(HOURLY);
    void runners.settle();
    await vi.waitFor(() => expect(runId).not.toBe(""));

    // The Worker is replaced; Cloudflare fires the unfinished alarm again.
    const { runner } = runners.restart(HOURLY);
    vi.setSystemTime(NOW + 30_000);
    await runner.alarm();
    expect(runScheduledTask).toHaveBeenCalledTimes(1);
    expect({
      ...d1.db.prepare("SELECT * FROM scheduled_task_runs").get(),
    }).toMatchObject({
      status: "failed",
      duration_ms: 30_000,
      error_name: "InterruptedRun",
    });
    expect(d1.state(HOURLY)).toMatchObject({
      claim_token: null,
      next_run_at: SECONDS + 3600,
      last_error: "The task run was interrupted",
    });
    vi.setSystemTime(NOW + 30_000 + RETRY_DELAY_MS);
    await runners.settle();
    expect(triggers()).toEqual(["cron", "retry"]);
  });

  it("keeps the request when the database cannot be read", async () => {
    d1.seed(HOURLY, SECONDS);
    await start(HOURLY);
    const { runner, storage } = runners.instance(HOURLY);
    const prepare = d1.prepare;
    d1.prepare = () => {
      throw new Error("database unavailable");
    };
    await expect(runner.alarm()).rejects.toThrow();
    d1.prepare = prepare;
    storage.alarmAt = Date.now();
    await runners.settle();
    expect(triggers()).toEqual(["cron"]);
  });

  it("keeps a manual run until another holder gives the task back", async () => {
    d1.seed(HOURLY, SECONDS + 900);
    d1.db.exec(
      `UPDATE scheduled_task_schedule_state SET claim_token = 'other', claim_expires_at = ${SECONDS + 90}`,
    );
    const { runner } = runners.instance(HOURLY);
    await runner.start({ taskKey: HOURLY, trigger: "manual" });
    for (const calls of [0, 0, 1]) {
      await runners.settle();
      expect(runScheduledTask).toHaveBeenCalledTimes(calls);
      vi.setSystemTime(Date.now() + CLAIM_RETRY_MS);
    }
    await runners.settle();
    expect(runScheduledTask).toHaveBeenCalledTimes(1);
  });

  it("gives up when the task is never given back", async () => {
    d1.seed(HOURLY, SECONDS + 900);
    d1.db.exec(
      `UPDATE scheduled_task_schedule_state SET claim_token = 'other', claim_expires_at = ${SECONDS + 86400}`,
    );
    const { runner, storage } = runners.instance(HOURLY);
    await runner.start({ taskKey: HOURLY, trigger: "manual" });
    for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
      expect(storage.alarmAt).not.toBeNull();
      await runners.settle();
      vi.setSystemTime(Date.now() + CLAIM_RETRY_MS);
    }
    expect(storage.alarmAt).toBeNull();
    expect(storage.values.get("state")).toEqual({});
    expect(runScheduledTask).not.toHaveBeenCalled();
  });

  it("preserves checkpoint via bounded delayed continuation across MAX_CONTINUATIONS and DO cold restart", async () => {
    d1.seed("site_insights", SECONDS);
    const totalSteps = MAX_CONTINUATIONS + 10;
    const seenSteps: number[] = [];
    runScheduledTask.mockImplementation(async (...args) => {
      const checkpoint = args[7] as { step?: number } | undefined;
      const step = (checkpoint?.step ?? 0) + 1;
      seenSteps.push(step);
      if (step < totalSteps) {
        return {
          status: "success",
          stopped: "subrequest_limit",
          checkpoint: { phase: "live", step },
        };
      }
      return { status: "success" };
    });

    await start("site_insights");
    // Immediate burst stops at MAX_CONTINUATIONS + 1 (51 invocations).
    await runners.settle();
    expect(seenSteps).toHaveLength(MAX_CONTINUATIONS + 1);
    expect(seenSteps.at(-1)).toBe(MAX_CONTINUATIONS + 1);

    const { storage } = runners.instance("site_insights");
    expect(storage.alarmAt).toBe(NOW + CONTINUATION_DELAY_MS);
    expect(storage.values.get("state")).toMatchObject({
      pending: {
        taskKey: "site_insights",
        continuations: 0,
        delayedContinuations: 1,
        checkpoint: { phase: "live", step: MAX_CONTINUATIONS + 1 },
      },
    });

    // Simulate a DO cold restart before the delayed alarm fires.
    runners.restart("site_insights");
    vi.setSystemTime(NOW + CONTINUATION_DELAY_MS);
    await runners.settle();

    expect(seenSteps).toHaveLength(totalSteps);
    expect(seenSteps[0]).toBe(1);
    expect(seenSteps[MAX_CONTINUATIONS + 1]).toBe(MAX_CONTINUATIONS + 2);
    expect(seenSteps.at(-1)).toBe(totalSteps);
    expect(storage.values.get("state")).toEqual({});
    expect(storage.alarmAt).toBeNull();
  });

  it("bounds delayed continuations at MAX_DELAYED_CONTINUATIONS and preserves resumable checkpoint for the next start", async () => {
    d1.seed("site_insights", SECONDS);
    let step = 0;
    const totalCapRuns =
      (MAX_DELAYED_CONTINUATIONS + 1) * (MAX_CONTINUATIONS + 1);
    runScheduledTask.mockImplementation(async () => {
      step += 1;
      if (step <= totalCapRuns) {
        return {
          status: "success",
          stopped: "subrequest_limit",
          checkpoint: {
            phase: "live",
            liveAfterSiteId: `site-${String(step).padStart(4, "0")}`,
          },
        };
      }
      return { status: "success" };
    });

    await start("site_insights");
    for (let burst = 0; burst <= MAX_DELAYED_CONTINUATIONS; burst += 1) {
      await runners.settle();
      if (burst < MAX_DELAYED_CONTINUATIONS) {
        expect(
          runners.instance("site_insights").storage.alarmAt,
        ).not.toBeNull();
        vi.setSystemTime(Date.now() + CONTINUATION_DELAY_MS);
      }
    }
    expect(runners.instance("site_insights").storage.alarmAt).toBeNull();
    expect(runScheduledTask).toHaveBeenCalledTimes(totalCapRuns);
    expect(
      runners.instance("site_insights").storage.values.get("state"),
    ).toEqual({
      resumableCheckpoint: {
        phase: "live",
        liveAfterSiteId: `site-${String(totalCapRuns).padStart(4, "0")}`,
      },
    });

    // Next scheduled start resumes from the preserved durable checkpoint and clears state on completion.
    vi.setSystemTime(Date.now() + 30 * 60_000);
    const startedAgain = await runners.instance("site_insights").runner.start({
      taskKey: "site_insights",
      trigger: "cron",
      scheduledTime: Date.now(),
    });
    expect(startedAgain).toBe(true);
    await runners.settle();
    expect(runScheduledTask).toHaveBeenCalledTimes(totalCapRuns + 1);
    const resumedCall = runScheduledTask.mock.calls.at(-1)!;
    expect(resumedCall[7]).toEqual({
      phase: "live",
      liveAfterSiteId: `site-${String(totalCapRuns).padStart(4, "0")}`,
    });
    expect(
      runners.instance("site_insights").storage.values.get("state"),
    ).toEqual({});
  });

  it("rejects unsupported low TASK_SUBREQUEST_LIMIT values below MIN_SUBREQUEST_LIMIT", () => {
    expect(resolveSubrequestLimit({ TASK_SUBREQUEST_LIMIT: "15" })).toBe(
      DEFAULT_SUBREQUEST_LIMIT,
    );
    expect(resolveSubrequestLimit({ TASK_SUBREQUEST_LIMIT: "20" })).toBe(
      DEFAULT_SUBREQUEST_LIMIT,
    );
    expect(resolveSubrequestLimit({ TASK_SUBREQUEST_LIMIT: "34" })).toBe(
      DEFAULT_SUBREQUEST_LIMIT,
    );
    expect(
      resolveSubrequestLimit({
        TASK_SUBREQUEST_LIMIT: String(MIN_SUBREQUEST_LIMIT - 1),
      }),
    ).toBe(DEFAULT_SUBREQUEST_LIMIT);
    expect(
      resolveSubrequestLimit({
        TASK_SUBREQUEST_LIMIT: String(MIN_SUBREQUEST_LIMIT),
      }),
    ).toBe(MIN_SUBREQUEST_LIMIT);
    expect(resolveSubrequestLimit({ TASK_SUBREQUEST_LIMIT: "100" })).toBe(100);
  });

  it("lazily registers and executes a manual run for an unseeded known task", async () => {
    const { runner } = runners.instance("site_insights");
    await runner.start({
      taskKey: "site_insights",
      trigger: "manual",
      requestedBy: "admin-1",
    });
    await runners.settle();
    expect(runs()).toHaveLength(1);
    expect(runs()[0]![1]).toMatchObject({
      key: "site_insights",
      triggerType: "manual",
      requestedBy: "admin-1",
    });
    expect(d1.state("site_insights")).toMatchObject({
      task_key: "site_insights",
      enabled: 1,
      last_run_at: SECONDS,
      claim_token: null,
      claim_expires_at: null,
    });
  });

  it("carries forward pending retry checkpoint when manual start replaces a pending retry (matching resumableCheckpoint control)", async () => {
    d1.seed("site_insights", SECONDS);
    const checkpoint = { phase: "daily", site: "A" };

    // Control: top-level resumableCheckpoint is preserved on manual start.
    const controlInstance = runners.instance("site_insights");
    controlInstance.storage.values.set("state", {
      resumableCheckpoint: checkpoint,
    });
    const controlStarted = await controlInstance.runner.start({
      taskKey: "site_insights",
      trigger: "manual",
      requestedBy: "admin-1",
    });
    expect(controlStarted).toBe(true);
    expect(
      (
        controlInstance.storage.values.get("state") as {
          pending?: { checkpoint?: Record<string, unknown> };
        }
      ).pending?.checkpoint,
    ).toEqual(checkpoint);
    await runners.settle();
    expect(runScheduledTask.mock.calls.at(-1)![7]).toEqual(checkpoint);

    // Regression: pending retry with a valid checkpoint must also carry forward
    // its checkpoint when replaced by manual start().
    runScheduledTask.mockClear();
    const retryState = {
      pending: {
        taskKey: "site_insights",
        trigger: "retry",
        followUp: true,
        runAt: Date.now() + RETRY_DELAY_MS,
        retries: 1,
        continuations: 0,
        checkpoint,
      },
    };
    controlInstance.storage.values.set("state", retryState);
    controlInstance.storage.alarmAt = Date.now() + RETRY_DELAY_MS;

    const replaced = await controlInstance.runner.start({
      taskKey: "site_insights",
      trigger: "manual",
      requestedBy: "admin-2",
    });
    expect(replaced).toBe(true);
    expect(
      (
        controlInstance.storage.values.get("state") as {
          pending?: { checkpoint?: Record<string, unknown> };
        }
      ).pending?.checkpoint,
    ).toEqual(checkpoint);

    await runners.settle();
    expect(runScheduledTask).toHaveBeenCalledTimes(1);
    expect(runScheduledTask.mock.calls[0]![7]).toEqual(checkpoint);
  });
});
