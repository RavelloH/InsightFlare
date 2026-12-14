import {
  and,
  compileD1Mutation,
  compileD1Query,
  createD1DatabaseClient,
  eq,
  filter,
  isNull,
  lt,
  lte,
  or,
  param,
  project,
  scan,
  unixepoch,
  update,
} from "@/lib/db";
import { createDatabaseRuntime } from "@/lib/db";
import { schema } from "@/lib/db/schema";
import { runEventAggregationTask } from "@/lib/edge/events/aggregation/task";
import { runLegacyEventCleanup } from "@/lib/edge/events/legacy-cleanup";
import type { InvocationLogger } from "@/lib/edge/observability/logger";
import { readAutomaticIssueFeedbackConfig } from "@/lib/edge/performance-report/config";
import {
  type DoReport,
  DoReportCollector,
} from "@/lib/edge/performance-report/do";
import { runAutomaticIssueFeedback } from "@/lib/edge/performance-report/sender";
import type { Env } from "@/lib/edge/types";
import { runNotificationTick } from "@/lib/notifications/edge/notification-task";
import {
  nextTaskRunAt,
  resolveTaskSchedule,
} from "@/lib/scheduled-task-schedule";
import { rootSecret } from "@/lib/secrets";

import { runDatabaseMaintenance } from "./database-maintenance";
import { runHourlyAggregation } from "./hourly-rollup";
import { SCHEDULED_TASKS, type ScheduledTaskKey } from "./registry";
import {
  runScheduledTask,
  type ScheduledTaskContext,
  type ScheduledTaskOutcome,
  STALE_RUNNING_MS,
} from "./runner";

const TASK_HANDLERS = {
  notification_tick: runNotificationTick,
  visit_hourly_rollup: ({ env, scheduledTime, startedAt, logger }) =>
    runHourlyAggregation(env, scheduledTime ?? startedAt, { logger }),
  database_maintenance: runDatabaseMaintenance,
  event_hourly_rollup: runEventAggregationTask,
  performance_report: runAutomaticIssueFeedback,
} satisfies Record<
  ScheduledTaskKey,
  (context: ScheduledTaskContext) => Promise<ScheduledTaskOutcome | undefined>
>;

interface ScheduleStateRow {
  taskKey: ScheduledTaskKey;
  enabled: number;
  nextRunAt: number;
  scheduleJson: string;
  scheduleAnchorAt: number;
}

function nowSeconds(scheduledTime: number): number {
  return Math.max(0, Math.trunc(scheduledTime / 1000));
}

async function loadDueStates(
  env: Env,
  now: number,
): Promise<ScheduleStateRow[]> {
  const scheduleState = schema.scheduled_task_schedule_state;
  const states = scan(scheduleState);
  const dueStates = filter(
    states,
    and(
      eq(states.columns.enabled, param(1)),
      lte(states.columns.next_run_at, param(now)),
    ),
  );
  const query = project(dueStates, {
    taskKey: dueStates.columns.task_key,
    enabled: dueStates.columns.enabled,
    nextRunAt: dueStates.columns.next_run_at,
    scheduleJson: dueStates.columns.schedule_json,
    scheduleAnchorAt: dueStates.columns.schedule_anchor_at,
  });
  const result = await createD1DatabaseClient(env.DB).all(
    compileD1Query(query, {
      tag: "scheduled-tasks.scheduled_task_schedule_state.all",
    }),
  );
  const due = new Map<string, (typeof result.results)[number]>();
  for (const row of result.results) {
    if (typeof row.taskKey !== "string") continue;
    due.set(row.taskKey, row);
  }
  return (Object.keys(TASK_HANDLERS) as ScheduledTaskKey[]).flatMap((key) => {
    const row = due.get(key);
    // Only known scheduled tasks survive this allowlisted key lookup, so the
    // nullable PK reported by generated schema metadata is refined here.
    return row ? [{ ...row, taskKey: key }] : [];
  });
}

async function claimTask(
  env: Env,
  state: ScheduleStateRow,
  now: number,
  claimToken: string,
): Promise<boolean> {
  try {
    const scheduleState = schema.scheduled_task_schedule_state;
    const result = await createD1DatabaseClient(env.DB).run(
      compileD1Mutation(
        update(scheduleState, (columns) => ({
          set: {
            claim_token: claimToken,
            claim_expires_at: now + Math.trunc(STALE_RUNNING_MS / 1000),
            updated_at: unixepoch(),
          },
          where: and(
            eq(columns.task_key, param(state.taskKey)),
            eq(columns.schedule_json, param(state.scheduleJson)),
            eq(columns.next_run_at, param(state.nextRunAt)),
            eq(columns.enabled, param(1)),
            lte(columns.next_run_at, param(now)),
            or(
              isNull(columns.claim_token),
              isNull(columns.claim_expires_at),
              lt(columns.claim_expires_at, param(now)),
            ),
          ),
        })),
        { tag: "scheduled_tasks.dispatcher.claim" },
      ),
    );
    return Number(result.meta?.changes ?? 0) === 1;
  } catch {
    // Claiming is fail-closed: a database error must not turn into duplicate
    // work by allowing the task handler to run without ownership.
    return false;
  }
}

async function releaseTask(
  env: Env,
  taskKey: string,
  claimToken: string,
  scheduledTime: number,
  error: unknown,
  next: number,
): Promise<void> {
  const now = nowSeconds(scheduledTime);
  const lastError = error ? String(error).slice(0, 1000) : null;
  const scheduleState = schema.scheduled_task_schedule_state;
  await createD1DatabaseClient(env.DB).run(
    compileD1Mutation(
      update(scheduleState, (columns) => ({
        set: {
          last_run_at: now,
          next_run_at: next,
          claim_token: null,
          claim_expires_at: null,
          last_error: lastError,
          updated_at: unixepoch(),
        },
        where: and(
          eq(columns.task_key, param(taskKey)),
          eq(columns.claim_token, param(claimToken)),
        ),
      })),
      { tag: "scheduled_tasks.dispatcher.complete" },
    ),
  );
}

async function executeTask(
  env: Env,
  state: ScheduleStateRow,
  scheduledTime: number,
  observability: InvocationLogger,
  prepared?: { claimToken: string; diagnostics?: Promise<DoReport> },
): Promise<void> {
  const { taskKey } = state;
  const definition = SCHEDULED_TASKS.find((task) => task.key === taskKey);
  const handler = TASK_HANDLERS[taskKey];
  if (!definition || !handler) return;
  const claimToken = prepared?.claimToken ?? crypto.randomUUID();
  const now = nowSeconds(scheduledTime);
  if (!prepared && !(await claimTask(env, state, now, claimToken))) return;
  const schedule = resolveTaskSchedule(
    definition.internalSchedule,
    state.scheduleJson,
    state.scheduleAnchorAt,
  );
  const next = nextTaskRunAt(schedule, now);

  try {
    const taskDefinition = {
      key: definition.key,
      name: definition.name,
      triggerType: "cron" as const,
    };
    await runScheduledTask(
      env,
      taskDefinition,
      scheduledTime,
      taskKey === "performance_report"
        ? (context) => runAutomaticIssueFeedback(context, prepared?.diagnostics)
        : handler,
      observability,
    );
    await releaseTask(env, taskKey, claimToken, scheduledTime, null, next);
  } catch (error) {
    try {
      await releaseTask(env, taskKey, claimToken, scheduledTime, error, next);
    } catch {
      observability.warn("scheduled_task.claim_release_failed");
    }
    observability.error("scheduled_task.handler_failed");
  }
}

/**
 * Post-deploy schema cleanups run by the live Worker itself, so every install
 * channel converges without an extra upgrade step. Failures never block tasks.
 */
async function runPostDeployCleanups(
  env: Env,
  scheduledTime: number,
  observability: InvocationLogger,
): Promise<void> {
  try {
    const outcome = await runLegacyEventCleanup(
      createDatabaseRuntime(env.DB),
      scheduledTime,
    );
    if (outcome.status === "dropped") {
      observability.info("scheduled.event_legacy_cleanup_dropped", {
        tables: outcome.tables,
      });
    } else if (outcome.status === "recovered") {
      observability.info("scheduled.event_legacy_recovery_caught_up", {
        copied: outcome.copied,
      });
    } else if (outcome.status === "blocked") {
      observability.warn("scheduled.event_legacy_cleanup_blocked", {
        reason: outcome.reason,
        ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
      });
    }
  } catch {
    observability.warn("scheduled.event_legacy_cleanup_failed");
  }
}

export async function dispatchInternalScheduledTasks(
  env: Env,
  scheduledTime: number,
  observability: InvocationLogger,
  sweep?: (collector?: Promise<DoReportCollector | undefined>) => Promise<void>,
): Promise<void> {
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
    await runPostDeployCleanups(env, scheduledTime, observability);
    const dueStates = await loadDueStates(env, nowSeconds(scheduledTime));
    const reportState = dueStates.find(
      (state) => state.taskKey === "performance_report",
    );
    let prepared:
      { claimToken: string; diagnostics?: Promise<DoReport> } | undefined;
    if (sweep && reportState) {
      const claimToken = crypto.randomUUID();
      if (
        await claimTask(env, reportState, nowSeconds(scheduledTime), claimToken)
      ) {
        prepared = { claimToken };
        const config = await readAutomaticIssueFeedbackConfig(env);
        if (decisionOpen && config.effective && rootSecret(env)) {
          collector = new DoReportCollector(scheduledTime);
          prepared.diagnostics = collector.result();
        }
      }
    }
    decide(collector);
    for (const state of dueStates) {
      if (sweep && state.taskKey === "performance_report" && !prepared)
        continue;
      await executeTask(
        env,
        state,
        scheduledTime,
        observability,
        state.taskKey === "performance_report" ? prepared : undefined,
      );
    }
  } finally {
    decide();
    await sweepWork;
  }
}
