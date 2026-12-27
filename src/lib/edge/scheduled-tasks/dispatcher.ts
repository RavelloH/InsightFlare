import { createDatabaseRuntime } from "@/lib/db";
import type { InvocationLogger } from "@/lib/edge/observability/logger";
import { readAutomaticIssueFeedbackConfig } from "@/lib/edge/performance-report/config";
import {
  type DoReport,
  DoReportCollector,
} from "@/lib/edge/performance-report/do";
import { runAutomaticIssueFeedback } from "@/lib/edge/performance-report/sender";
import type { Env } from "@/lib/edge/types";
import {
  nextTaskRunAt,
  resolveTaskSchedule,
} from "@/lib/scheduled-task-schedule";
import { rootSecret } from "@/lib/secrets";

import {
  claimTask,
  loadScheduleStates,
  nextRegularRunAt,
  runClaimedTask,
  type ScheduleStateRow,
  TASK_HANDLERS,
} from "./execution";
import { SCHEDULED_TASKS, type ScheduledTaskKey } from "./registry";
import { hasTaskRunnerBinding, taskRunner } from "./task-runner";

/** Tasks added by a release start at their next regular time. */
async function registerMissingTasks(
  env: Env,
  states: readonly ScheduleStateRow[],
  now: number,
): Promise<void> {
  const known = new Set<string>(states.map((state) => state.taskKey));
  for (const task of SCHEDULED_TASKS) {
    if (known.has(task.key)) continue;
    const schedule = resolveTaskSchedule(task.internalSchedule, {}, now);
    await createDatabaseRuntime(env.DB).run({
      sql: `INSERT OR IGNORE INTO scheduled_task_schedule_state
          (task_key, enabled, next_run_at, schedule_anchor_at)
        VALUES (?, ?, ?, ?)`,
      bindings: [
        task.key,
        task.enabled ? 1 : 0,
        nextTaskRunAt(schedule, now),
        now,
      ],
      tag: "scheduled_tasks.dispatcher.register",
    });
  }
}

/** Known tasks only, in the order of TASK_HANDLERS. */
function dueTasks(
  states: readonly ScheduleStateRow[],
  now: number,
): ScheduleStateRow[] {
  const due = new Map(
    states
      .filter((state) => state.enabled === 1 && state.nextRunAt <= now)
      .map((state) => [state.taskKey, state]),
  );
  return (Object.keys(TASK_HANDLERS) as ScheduledTaskKey[]).flatMap(
    (key) => due.get(key) ?? [],
  );
}

/**
 * Cron only decides what is due and hands each task to its own TaskRunner. The
 * exception is the issue feedback: it needs the diagnostics that the sweep of
 * this same invocation collects.
 */
export async function dispatchInternalScheduledTasks(
  env: Env,
  scheduledTime: number,
  observability: InvocationLogger,
  sweep?: (collector?: Promise<DoReportCollector | undefined>) => Promise<void>,
): Promise<void> {
  const now = Math.max(0, Math.trunc(scheduledTime / 1000));
  // Start the ordinary sweep immediately; only its optional diagnostic selection
  // waits for the reporting decision, and that wait has a small hard deadline.
  let decisionOpen = true;
  let resolveDecision!: (value?: DoReportCollector) => void;
  const decision = new Promise<DoReportCollector | undefined>((resolve) => {
    resolveDecision = resolve;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  function decide(collector?: DoReportCollector) {
    if (!decisionOpen) return;
    decisionOpen = false;
    if (timer !== undefined) clearTimeout(timer);
    resolveDecision(collector);
  }
  if (sweep) timer = setTimeout(() => decide(), 500);
  let collector: DoReportCollector | undefined;
  const sweepWork = sweep?.(decision).catch(() => {
    observability.warn("scheduled.ingest_alarm_sweep_failed");
    collector?.finish();
  });
  try {
    const states = await loadScheduleStates(env);
    const due = dueTasks(states, now);
    const report = due.find((state) => state.taskKey === "performance_report");
    const claimToken = crypto.randomUUID();
    const reportClaimed =
      report !== undefined && (await claimTask(env, report, claimToken, now));
    let diagnostics: Promise<DoReport> | undefined;
    if (sweep && reportClaimed) {
      const config = await readAutomaticIssueFeedbackConfig(env);
      if (decisionOpen && config.effective && rootSecret(env)) {
        collector = new DoReportCollector(scheduledTime);
        diagnostics = collector.result();
      }
    }
    decide(collector);

    for (const { taskKey } of due) {
      if (taskKey === "performance_report") continue;
      if (!hasTaskRunnerBinding(env)) {
        observability.error("scheduled_task.start_failed", {
          taskKey,
          reason: "missing_task_runner_binding",
          binding: "TASK_RUNNER_DO",
        });
        continue;
      }
      try {
        // A task that could not be started stays due for the next tick.
        await taskRunner(env, taskKey).start({
          taskKey,
          trigger: "cron",
          scheduledTime,
        });
      } catch (error) {
        observability.error("scheduled_task.start_failed", {
          taskKey,
          reason: "start_failed",
          errorName: error instanceof Error ? error.name : "NonError",
        });
      }
    }
    try {
      await registerMissingTasks(env, states, now);
    } catch {
      observability.warn("scheduled_task.registration_failed");
    }

    if (!report || !reportClaimed) return;
    await runClaimedTask(
      env,
      {
        taskKey: "performance_report",
        claimToken,
        triggerType: "cron",
        scheduledTime,
        nextRunAt: nextRegularRunAt(report, scheduledTime),
        handler: (context) => runAutomaticIssueFeedback(context, diagnostics),
      },
      observability,
    );
  } finally {
    decide();
    await sweepWork;
  }
}
