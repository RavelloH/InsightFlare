import {
  and,
  compileD1Mutation,
  createD1DatabaseClient,
  createDatabaseRuntime,
  eq,
  isNull,
  lt,
  lte,
  or,
  param,
  unixepoch,
  update,
} from "@/lib/db";
import { schema } from "@/lib/db/schema";
import { runEventAggregationTask } from "@/lib/edge/events/aggregation/task";
import { runLegacyEventCleanup } from "@/lib/edge/events/legacy-cleanup";
import { runOutboundRename } from "@/lib/edge/events/outbound-rename";
import { runInsightTask } from "@/lib/edge/insights/task";
import type { InvocationLogger } from "@/lib/edge/observability/logger";
import { runAutomaticIssueFeedback } from "@/lib/edge/performance-report/sender";
import type { Env } from "@/lib/edge/types";
import { runNotificationTick } from "@/lib/notifications/edge/notification-task";
import {
  nextTaskRunAt,
  resolveTaskSchedule,
} from "@/lib/scheduled-task-schedule";

import { runDatabaseMaintenance } from "./database-maintenance";
import { runHourlyAggregation } from "./hourly-rollup";
import { SCHEDULED_TASKS, type ScheduledTaskKey } from "./registry";
import {
  runScheduledTask,
  type ScheduledTaskContext,
  type ScheduledTaskOutcome,
} from "./runner";
import type { SubrequestBudget } from "./subrequest-budget";

export type ScheduledTaskHandler = (
  context: ScheduledTaskContext,
) => Promise<ScheduledTaskOutcome | undefined>;

/** Due tasks are started in this order. */
export const TASK_HANDLERS = {
  notification_tick: runNotificationTick,
  background_upgrade: runBackgroundUpgrade,
  visit_hourly_rollup: ({
    env,
    scheduledTime,
    startedAt,
    logger,
    shouldStop,
  }) =>
    runHourlyAggregation(env, scheduledTime ?? startedAt, {
      logger,
      shouldStop,
    }),
  database_maintenance: runDatabaseMaintenance,
  event_hourly_rollup: runEventAggregationTask,
  site_insights: runInsightTask,
  performance_report: runAutomaticIssueFeedback,
} satisfies Record<ScheduledTaskKey, ScheduledTaskHandler>;

export interface ScheduleStateRow {
  taskKey: ScheduledTaskKey;
  enabled: number;
  nextRunAt: number;
  scheduleJson: string;
  scheduleAnchorAt: number;
}

/**
 * A run holds its claim for this long and renews it while it works, so a
 * killed Worker blocks the task for minutes at most.
 */
export const CLAIM_LEASE_SECONDS = 10 * 60;
export const CLAIM_RENEW_MS = 3 * 60_000;

const epochSeconds = () => Math.trunc(Date.now() / 1000);

export async function loadScheduleStates(
  env: Pick<Env, "DB">,
): Promise<ScheduleStateRow[]> {
  const { results } = await createDatabaseRuntime(env.DB).all<ScheduleStateRow>(
    {
      sql: `SELECT task_key AS taskKey, enabled, next_run_at AS nextRunAt,
          schedule_json AS scheduleJson, schedule_anchor_at AS scheduleAnchorAt
        FROM scheduled_task_schedule_state`,
      tag: "scheduled-tasks.scheduled_task_schedule_state.all",
    },
  );
  return results;
}

/** Tasks added by a release start at their next regular time. */
export async function registerMissingTasks(
  env: Pick<Env, "DB">,
  states: readonly ScheduleStateRow[],
  now = epochSeconds(),
  taskKeys?: readonly ScheduledTaskKey[],
): Promise<void> {
  const known = new Set<string>(states.map((state) => state.taskKey));
  const targetKeys = taskKeys ? new Set<string>(taskKeys) : null;
  for (const task of SCHEDULED_TASKS) {
    if (targetKeys && !targetKeys.has(task.key)) continue;
    if (known.has(task.key)) continue;
    const nextRunAt = task.internalSchedule
      ? nextTaskRunAt(resolveTaskSchedule(task.internalSchedule, {}, now), now)
      : 0;
    await createDatabaseRuntime(env.DB).run({
      sql: `INSERT OR IGNORE INTO scheduled_task_schedule_state
          (task_key, enabled, next_run_at, schedule_anchor_at)
        VALUES (?, ?, ?, ?)`,
      bindings: [task.key, task.enabled ? 1 : 0, nextRunAt, now],
      tag: "scheduled_tasks.dispatcher.register",
    });
  }
}

/**
 * `dueAt` limits the claim to an enabled task that is still due with the
 * schedule that was read. Manual runs and follow-ups leave it out.
 */
export async function claimTask(
  env: Pick<Env, "DB">,
  state: ScheduleStateRow,
  claimToken: string,
  dueAt?: number,
): Promise<boolean> {
  const now = epochSeconds();
  try {
    const result = await createD1DatabaseClient(env.DB).run(
      compileD1Mutation(
        update(schema.scheduled_task_schedule_state, (columns) => ({
          set: {
            claim_token: claimToken,
            claim_expires_at: now + CLAIM_LEASE_SECONDS,
            updated_at: unixepoch(),
          },
          where: and(
            eq(columns.task_key, param(state.taskKey)),
            ...(dueAt === undefined
              ? []
              : [
                  eq(columns.schedule_json, param(state.scheduleJson)),
                  eq(columns.next_run_at, param(state.nextRunAt)),
                  eq(columns.enabled, param(1)),
                  lte(columns.next_run_at, param(dueAt)),
                ]),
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

async function renewClaim(
  env: Pick<Env, "DB">,
  taskKey: string,
  claimToken: string,
): Promise<void> {
  await createD1DatabaseClient(env.DB).run(
    compileD1Mutation(
      update(schema.scheduled_task_schedule_state, (columns) => ({
        set: { claim_expires_at: epochSeconds() + CLAIM_LEASE_SECONDS },
        where: and(
          eq(columns.task_key, param(taskKey)),
          eq(columns.claim_token, param(claimToken)),
        ),
      })),
      { tag: "scheduled_tasks.dispatcher.renew" },
    ),
  );
}

export interface ClaimRelease {
  taskKey: string;
  claimToken: string;
  /** Epoch milliseconds. */
  ranAt: number;
  error: unknown;
  /** Left out by runs outside the schedule, which must not move it. */
  nextRunAt?: number;
}

export async function releaseTask(
  env: Pick<Env, "DB">,
  release: ClaimRelease,
): Promise<void> {
  await createD1DatabaseClient(env.DB).run(
    compileD1Mutation(
      update(schema.scheduled_task_schedule_state, (columns) => ({
        set: {
          last_run_at: Math.trunc(release.ranAt / 1000),
          ...(release.nextRunAt === undefined
            ? {}
            : { next_run_at: release.nextRunAt }),
          claim_token: null,
          claim_expires_at: null,
          last_error: release.error
            ? String(release.error).slice(0, 1000)
            : null,
          updated_at: unixepoch(),
        },
        where: and(
          eq(columns.task_key, param(release.taskKey)),
          eq(columns.claim_token, param(release.claimToken)),
        ),
      })),
      { tag: "scheduled_tasks.dispatcher.complete" },
    ),
  );
}

export function nextRegularRunAt(
  state: ScheduleStateRow,
  scheduledTime: number,
): number {
  const definition = SCHEDULED_TASKS.find(
    (task) => task.key === state.taskKey,
  )!;
  return nextTaskRunAt(
    resolveTaskSchedule(
      definition.internalSchedule,
      state.scheduleJson,
      state.scheduleAnchorAt,
    ),
    Math.trunc(scheduledTime / 1000),
  );
}

export interface ClaimedTaskRun {
  taskKey: ScheduledTaskKey;
  claimToken: string;
  triggerType: "cron" | "manual" | "retry";
  runId?: string;
  /** Missing for manual runs, which have no planned time. */
  scheduledTime?: number;
  nextRunAt?: number;
  /** User ID of the administrator who asked for the run. */
  requestedBy?: string;
  shouldStop?: ScheduledTaskContext["shouldStop"];
  subrequestBudget?: SubrequestBudget;
  checkpoint?: Record<string, unknown>;
  handler?: ScheduledTaskHandler;
}

export type ClaimedTaskResult =
  { ok: true; outcome: ScheduledTaskOutcome } | { ok: false };

/** Runs a claimed task, keeps the claim alive and gives it back. */
export async function runClaimedTask(
  env: Env,
  run: ClaimedTaskRun,
  observability: InvocationLogger,
): Promise<ClaimedTaskResult> {
  const { taskKey, claimToken } = run;
  const definition = SCHEDULED_TASKS.find((task) => task.key === taskKey)!;
  const startedAt = Date.now();
  const renewal = setInterval(() => {
    renewClaim(env, taskKey, claimToken).catch(() => {
      observability.warn("scheduled_task.claim_renewal_failed");
    });
  }, CLAIM_RENEW_MS);
  let result: ClaimedTaskResult;
  let error: unknown = null;
  try {
    const outcome = await runScheduledTask(
      env,
      {
        key: definition.key,
        name: definition.name,
        triggerType: run.triggerType,
        runId: run.runId,
        requestedBy: run.requestedBy,
      },
      run.scheduledTime,
      run.handler ?? TASK_HANDLERS[taskKey],
      observability,
      run.shouldStop,
      run.subrequestBudget,
      run.checkpoint,
    );
    result = { ok: true, outcome };
  } catch (cause) {
    error = cause || "Unknown error";
    result = { ok: false };
    observability.error("scheduled_task.handler_failed");
  } finally {
    clearInterval(renewal);
  }
  try {
    await releaseTask(env, {
      taskKey,
      claimToken,
      ranAt: run.scheduledTime ?? startedAt,
      error,
      nextRunAt: run.nextRunAt,
    });
  } catch {
    observability.warn("scheduled_task.claim_release_failed");
  }
  return result;
}

/** Background upgrades use the same schedule, claim and run log as other tasks. */
async function runBackgroundUpgrade(
  context: ScheduledTaskContext,
): Promise<ScheduledTaskOutcome> {
  const db = createDatabaseRuntime(context.env.DB);
  const outcome = await runLegacyEventCleanup(
    db,
    context.scheduledTime ?? context.startedAt,
  );
  // The legacy copies must be gone first: they are compared with the events.
  const rename =
    outcome.status === "absent" && !context.shouldStop?.()
      ? await runOutboundRename(db)
      : null;
  const renaming = rename !== null && (rename.renamed > 0 || !rename.done);
  const summary = {
    ...outcome,
    ...(renaming ? { outboundRename: rename } : {}),
  };
  if (outcome.status === "blocked") {
    await context.logger.warn(
      "background_upgrade_blocked",
      "Background upgrade blocked",
      summary,
    );
    return { status: "partial", summary };
  }
  await context.logger.info(
    "background_upgrade_checked",
    "Background upgrade checked",
    summary,
  );
  return {
    status:
      !renaming && (outcome.status === "absent" || outcome.status === "waiting")
        ? "skipped"
        : "success",
    summary,
  };
}
