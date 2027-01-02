import { createDatabaseRuntime } from "@/lib/db";
import { aiLedger } from "@/lib/edge/ai/workers-ai";
import { reconcilePayloadIndexOwnership } from "@/lib/edge/events/payload-index-lifecycle";
import { managePayloadIndexes } from "@/lib/edge/events/payload-index-maintenance";
import {
  expireSmartIndexCandidates,
  readSmartIndexEnabled,
} from "@/lib/edge/events/smart-index-diagnostics";
import { cleanupOAuth } from "@/lib/oauth/maintenance";

import { loadRetentionConfig } from "./retention-config";
import type {
  ScheduledTaskContext,
  ScheduledTaskOutcome,
  ScheduledTaskStopReason,
} from "./runner";

const DELETE_BATCH_SIZE = 100;
const MAX_DELETE_BATCHES_PER_TABLE = 1000;
const STALE_RUNNING_MS = 6 * 60 * 60 * 1000;

async function deleteExpiredInBatches(
  context: ScheduledTaskContext,
  table:
    | "scheduled_task_run_logs"
    | "scheduled_task_runs"
    | "notification_messages"
    | "notification_deliveries"
    | "notification_account_emails"
    | "account_action_tokens",
): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < MAX_DELETE_BATCHES_PER_TABLE; batch += 1) {
    if (context.shouldStop?.()) break;
    const result = await createDatabaseRuntime(context.env.DB).run({
      sql: `
        DELETE FROM ${table}
        WHERE id IN (
          SELECT id
          FROM ${table}
          WHERE expires_at < unixepoch()
          ORDER BY expires_at ASC
          LIMIT ?
        )
      `,
      bindings: [DELETE_BATCH_SIZE],
      tag: "scheduled_tasks.maintenance.delete_expired_batch",
    });
    const changes = Number(result.meta?.changes ?? 0);
    deleted += changes;
    if (changes < DELETE_BATCH_SIZE) break;
  }
  return deleted;
}

/** Null when there is no ledger or it could not be reached. */
async function deleteOldAiUsage({
  env,
  logger,
}: ScheduledTaskContext): Promise<number | null> {
  if (!env.AI_LEDGER_DO) return null;
  try {
    // Not the retention of the context: it holds defaults after a failed read.
    const { aiUsageDays } = await loadRetentionConfig(env);
    return await aiLedger({ AI_LEDGER_DO: env.AI_LEDGER_DO }).prune(
      aiUsageDays,
    );
  } catch {
    // The next daily run deletes the same days.
    await logger.warn("ai_usage_cleanup_failed", "AI usage cleanup failed");
    return null;
  }
}

/**
 * The analysis looks back at insights of the last 63 days, from up to 30 days
 * ago. Without them it would count days as usual that were marked as normal.
 */
const LEAST_INSIGHT_DAYS = 100;

/** Null when the settings could not be read. */
async function deleteOldInsights({
  env,
  logger,
  shouldStop,
}: ScheduledTaskContext): Promise<number | null> {
  try {
    const { insightDays } = await loadRetentionConfig(env);
    const firstKept =
      Math.floor(Date.now() / 86_400_000) -
      Math.max(insightDays, LEAST_INSIGHT_DAYS);
    let deleted = 0;
    for (let batch = 0; batch < MAX_DELETE_BATCHES_PER_TABLE; batch += 1) {
      if (shouldStop?.()) break;
      // What happened to them goes with them.
      const { meta } = await createDatabaseRuntime(env.DB).run({
        sql: `DELETE FROM site_insights WHERE id IN (
            SELECT id FROM site_insights
            WHERE status <> 'open' AND last_day < ? LIMIT ?
          )`,
        bindings: [firstKept, DELETE_BATCH_SIZE],
        tag: "scheduled_tasks.maintenance.delete_insights",
      });
      // Deleted rows of other tables may be counted as well.
      const changes = Number(meta?.changes ?? 0);
      deleted += changes;
      if (changes === 0) break;
    }
    return deleted;
  } catch {
    await logger.warn("insight_cleanup_failed", "Insight cleanup failed");
    return null;
  }
}

async function stoppedOutcome(
  { logger }: ScheduledTaskContext,
  summary: Record<string, number>,
  stopped: ScheduledTaskStopReason,
): Promise<ScheduledTaskOutcome> {
  await logger.info(
    "database_maintenance_stopped",
    "Database maintenance stopped before it was complete",
    { ...summary, reason: stopped },
  );
  return { status: "success", summary, stopped };
}

export async function runDatabaseMaintenance(
  context: ScheduledTaskContext,
): Promise<ScheduledTaskOutcome> {
  const { env, logger } = context;
  await logger.info(
    "database_maintenance_start",
    "Database maintenance started",
  );

  const logsDeleted = await deleteExpiredInBatches(
    context,
    "scheduled_task_run_logs",
  );
  const runsDeleted = await deleteExpiredInBatches(
    context,
    "scheduled_task_runs",
  );
  const notificationsDeleted = await deleteExpiredInBatches(
    context,
    "notification_messages",
  );
  const deliveriesDeleted = await deleteExpiredInBatches(
    context,
    "notification_deliveries",
  );
  const accountEmailsDeleted = await deleteExpiredInBatches(
    context,
    "notification_account_emails",
  );
  const accountActionTokensDeleted = await deleteExpiredInBatches(
    context,
    "account_action_tokens",
  );

  const deleted = {
    logsDeleted,
    runsDeleted,
    notificationsDeleted,
    deliveriesDeleted,
    accountEmailsDeleted,
    accountActionTokensDeleted,
  };
  let stopped = context.shouldStop?.();
  if (stopped) return stoppedOutcome(context, deleted, stopped);

  const now = Date.now();
  const staleResult = await createDatabaseRuntime(env.DB).run({
    sql: `
      UPDATE scheduled_task_runs
      SET
        status = 'failed',
        finished_at_ms = ?,
        duration_ms = ? - started_at_ms,
        error_name = COALESCE(error_name, 'StaleRun'),
        error_message = COALESCE(
          error_message,
          'Task run did not finish before the stale threshold'
        )
      WHERE status = 'running'
        AND started_at_ms < ?
    `,
    bindings: [now, now, now - STALE_RUNNING_MS],
    tag: "scheduled_tasks.maintenance.fail_stale_runs",
  });
  const staleRunsMarkedFailed = Number(staleResult.meta?.changes ?? 0);

  // D1 supports PRAGMA optimize and uses it to refresh query-planner
  // statistics after the maintenance deletes.
  await createDatabaseRuntime(env.DB).run({
    sql: "PRAGMA optimize",
    tag: "scheduled_tasks.maintenance.optimize",
  });
  const oauthDeleted = await cleanupOAuth(
    createDatabaseRuntime(env.DB),
    undefined,
    context.shouldStop,
  );
  stopped = context.shouldStop?.();
  if (stopped)
    return stoppedOutcome(
      context,
      { ...deleted, staleRunsMarkedFailed, oauthDeleted },
      stopped,
    );
  const aiUsageDaysDeleted = await deleteOldAiUsage(context);
  const insightsDeleted = await deleteOldInsights(context);
  const smartIndexCandidatesDeleted = context.shouldStop?.()
    ? null
    : await expireSmartIndexCandidates(
        createDatabaseRuntime(env.DB),
        now,
      ).catch(async () => {
        await logger.warn(
          "smart_index_cleanup_failed",
          "Smart Index candidate cleanup failed",
        );
        return null;
      });
  const smartIndexOwnership = context.shouldStop?.()
    ? null
    : await reconcilePayloadIndexOwnership(
        createDatabaseRuntime(env.DB),
        now,
        context.shouldStop,
      ).catch(async () => {
        await logger.warn(
          "smart_index_reconcile_failed",
          "Smart Index ownership reconciliation failed",
        );
        return null;
      });
  const smartIndexAction =
    env.DEMO_MODE !== "1" && !context.shouldStop?.()
      ? await readSmartIndexEnabled(createDatabaseRuntime(env.DB))
          .then((enabled) =>
            managePayloadIndexes(
              createDatabaseRuntime(env.DB),
              now,
              context.shouldStop,
              enabled,
            ),
          )
          .catch(async () => {
            await logger.warn(
              "smart_index_maintenance_failed",
              "Smart Index maintenance failed",
            );
            return null;
          })
      : null;
  const summary = {
    oauthDeleted,
    ...(aiUsageDaysDeleted === null ? {} : { aiUsageDaysDeleted }),
    ...(insightsDeleted === null ? {} : { insightsDeleted }),
    ...(smartIndexCandidatesDeleted === null
      ? {}
      : { smartIndexCandidatesDeleted }),
    ...(smartIndexOwnership === null
      ? {}
      : {
          smartIndexRepairs: smartIndexOwnership.repaired,
          smartIndexOrphans: smartIndexOwnership.orphaned,
          smartIndexOwnershipConflicts: smartIndexOwnership.conflicts,
        }),
    ...(smartIndexAction
      ? {
          smartIndexCreated: Number(smartIndexAction === "created"),
          smartIndexPromoted: Number(smartIndexAction === "effective"),
          smartIndexDropped: Number(smartIndexAction === "dropped"),
        }
      : {}),
    ...deleted,
    staleRunsMarkedFailed,
  };
  stopped = context.shouldStop?.();
  if (stopped) return stoppedOutcome(context, summary, stopped);
  await logger.info(
    "database_maintenance_finish",
    "Database maintenance finished",
    summary,
  );
  return { status: "success", summary };
}
