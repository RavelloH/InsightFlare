import {
  compileD1Mutation,
  createD1DatabaseClient,
  createDatabaseRuntime,
  eq,
  insert,
  param,
  update,
} from "@/lib/db";
import { schema } from "@/lib/db/schema";
import { measureExternalFetch } from "@/lib/edge/observability/bindings";
import {
  currentInvocationLogger,
  type InvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";
import {
  type ScheduledTaskLogLevel,
  type ScheduledTaskRetentionConfig,
  type ScheduledTaskStatus,
} from "@/lib/scheduled-tasks";

import { readRetentionConfig } from "./retention-config";
import type { SubrequestBudget } from "./subrequest-budget";
type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type LogData = Record<string, JsonValue>;
export interface ScheduledTaskLogger {
  /** Critical logs are immediately committed or reject. */
  persistAudit?(
    event: string,
    message: string,
    data: LogData,
  ): Promise<{ logId: string }>;
  debug(event: string, message: string, data?: LogData): Promise<void>;
  info(event: string, message: string, data?: LogData): Promise<void>;
  warn(event: string, message: string, data?: LogData): Promise<void>;
  error(event: string, message: string, data?: LogData): Promise<void>;
}
export interface ScheduledTaskContext {
  env: Env;
  runId: string;
  invocationId: string;
  scheduledTime: number | null;
  startedAt: number;
  logger: ScheduledTaskLogger;
  externalFetch: typeof fetch;
  retention?: ScheduledTaskRetentionConfig;
  /** Tasks that work in batches ask before each one and report the reason. */
  shouldStop?: () => ScheduledTaskStopReason | null;
  /** Tracks subrequests consumed during this invocation and the remaining active budget. */
  subrequestBudget?: SubrequestBudget;
  /** Durable continuation state returned by an earlier stopped invocation. */
  checkpoint?: Record<string, unknown>;
}
export type ScheduledTaskStopReason =
  "requested" | "time_limit" | "subrequest_limit";
export interface ScheduledTaskDefinition {
  key: string;
  name: string;
  triggerType?: "cron" | "manual" | "retry";
  scopeType?: string;
  scopeId?: string | null;
  runId?: string;
  /** User ID of the administrator who asked for the run. */
  requestedBy?: string;
}
export interface ScheduledTaskOutcome {
  status?: Exclude<ScheduledTaskStatus, "running">;
  summary?: Record<string, unknown>;
  /** Set when work was left for a later run. */
  stopped?: ScheduledTaskStopReason;
  /** Durable continuation state to pass into the next follow-up invocation. */
  checkpoint?: Record<string, unknown>;
}
export const STALE_RUNNING_MS = 6 * 60 * 60 * 1000;
const MAX_BUFFERED_LOG_ENTRIES = 500;
const MAX_BUFFERED_LOG_BYTES = 512 * 1024;
const LOG_BATCH_SIZE = 50;
function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return "{}";
  }
}
function normalizeError(error: unknown): {
  name: string;
  message: string;
  stack: string | null;
} {
  if (error instanceof Error) {
    return {
      name: error.name || "Error",
      message: error.message || "Scheduled task failed",
      stack: error.stack ?? null,
    };
  }
  return {
    name: "Error",
    message: String(error || "Scheduled task failed"),
    stack: null,
  };
}
function normalizeScheduledAtMs(
  scheduledTime: number | undefined,
): number | null {
  if (typeof scheduledTime !== "number" || !Number.isFinite(scheduledTime)) {
    return null;
  }
  return scheduledTime;
}
async function bestEffortRun(
  label: string,
  action: () => Promise<void>,
  observability?: Pick<InvocationLogger, "warn">,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    void label;
    void error;
    observability?.warn("scheduled_task.persistence_write_failed");
  }
}
function database(env: Pick<Env, "DB">) {
  return createD1DatabaseClient(env.DB);
}
interface BufferedTaskLogger {
  logger: ScheduledTaskLogger;
  flush(): Promise<void>;
}
function createLogger(
  env: Env,
  runId: string,
  taskKey: string,
  expiresAtSec: number,
  runPersisted: boolean,
  observability?: InvocationLogger,
): BufferedTaskLogger {
  let sequence = 0;
  let bufferedBytes = 0;
  const entries: Array<{
    id: string;
    sequence: number;
    level: ScheduledTaskLogLevel;
    event: string;
    message: string;
    dataJson: string;
    createdAtMs: number;
  }> = [];
  const write = async (
    level: ScheduledTaskLogLevel,
    event: string,
    message: string,
    data: LogData = {},
  ) => {
    sequence += 1;
    const createdAtMs = Date.now();
    const dataJson = safeJsonStringify(data);
    const encodedBytes = event.length + message.length + dataJson.length + 160;
    if (
      entries.length < MAX_BUFFERED_LOG_ENTRIES &&
      bufferedBytes + encodedBytes <= MAX_BUFFERED_LOG_BYTES
    ) {
      entries.push({
        id: crypto.randomUUID(),
        sequence,
        level,
        event: event.slice(0, 120),
        message: message.slice(0, 500),
        dataJson,
        createdAtMs,
      });
      bufferedBytes += encodedBytes;
    }
    // Persisted task logs can contain operator-facing identifiers. The Worker
    // record mirrors only the stable event and level, never its message/data.
    const eventCode = `scheduled_task.${event.slice(0, 120)}`;
    if (level === "error") observability?.error(eventCode);
    else if (level === "warn") observability?.warn(eventCode);
    else observability?.info(eventCode);
  };
  return {
    logger: {
      async persistAudit(event, message, data) {
        if (!runPersisted) throw new Error("scheduled_task_audit_run_missing");
        const dataJson = JSON.stringify(data);
        if (new TextEncoder().encode(dataJson).length > MAX_BUFFERED_LOG_BYTES)
          throw new Error("scheduled_task_audit_too_large");
        const logId = crypto.randomUUID();
        const result = await database(env).run(
          compileD1Mutation(
            insert(schema.scheduled_task_run_logs, {
              id: logId,
              run_id: runId,
              task_key: taskKey,
              sequence: ++sequence,
              level: "info",
              event: event.slice(0, 120),
              message: message.slice(0, 500),
              data_json: dataJson,
              created_at_ms: Date.now(),
              expires_at: expiresAtSec,
            }),
            { tag: "scheduled_tasks.run_logs.audit" },
          ),
        );
        if (Number(result.meta?.changes ?? 0) !== 1)
          throw new Error("scheduled_task_audit_write_failed");
        return { logId };
      },
      debug: (event, message, data) => write("debug", event, message, data),
      info: (event, message, data) => write("info", event, message, data),
      warn: (event, message, data) => write("warn", event, message, data),
      error: (event, message, data) => write("error", event, message, data),
    },
    async flush() {
      if (entries.length === 0) return;
      await bestEffortRun(
        "logs-flush",
        async () => {
          const mutations = entries.map((entry) =>
            compileD1Mutation(
              insert(schema.scheduled_task_run_logs, {
                id: entry.id,
                run_id: runId,
                task_key: taskKey,
                sequence: entry.sequence,
                level: entry.level,
                event: entry.event,
                message: entry.message,
                data_json: entry.dataJson,
                created_at_ms: entry.createdAtMs,
                expires_at: expiresAtSec,
              }),
              { tag: "scheduled_tasks.run_logs.insert" },
            ),
          );
          for (
            let offset = 0;
            offset < mutations.length;
            offset += LOG_BATCH_SIZE
          ) {
            await database(env).batch(
              mutations.slice(offset, offset + LOG_BATCH_SIZE),
            );
          }
        },
        observability,
      );
      entries.length = 0;
    },
  };
}
export async function runScheduledTask(
  env: Env,
  definition: ScheduledTaskDefinition,
  scheduledTime: number | undefined,
  handler: (
    context: ScheduledTaskContext,
  ) => Promise<ScheduledTaskOutcome | undefined>,
  observability?: InvocationLogger,
  shouldStop?: ScheduledTaskContext["shouldStop"],
  subrequestBudget?: SubrequestBudget,
  checkpoint?: Record<string, unknown>,
): Promise<ScheduledTaskOutcome> {
  // Manual tasks run beneath the Hono request scope; Cron supplies its logger
  // explicitly. Either path must keep task work in the outer invocation record.
  const activeObservability = observability ?? currentInvocationLogger();
  const startedAt = Date.now();
  const triggerType = definition.triggerType ?? "cron";
  const scheduledAt = normalizeScheduledAtMs(scheduledTime);
  const runId = definition.runId ?? crypto.randomUUID();
  const requested: LogData = definition.requestedBy
    ? { requestedBy: definition.requestedBy }
    : {};
  const invocationId = crypto.randomUUID();
  const retention = await readRetentionConfig(env);
  const expiresAtSec =
    Math.floor(startedAt / 1000) +
    retention.scheduledTaskLogsDays * 24 * 60 * 60;

  let runPersisted = false;
  await bestEffortRun(
    "run-start",
    async () => {
      const result = await database(env).run(
        compileD1Mutation(
          insert(schema.scheduled_task_runs, {
            id: runId,
            invocation_id: invocationId,
            task_key: definition.key,
            task_name: definition.name,
            trigger_type: triggerType,
            status: "running",
            scheduled_at_ms: scheduledAt,
            started_at_ms: startedAt,
            scope_type: definition.scopeType ?? "system",
            scope_id: definition.scopeId ?? null,
            summary_json: safeJsonStringify(requested),
            worker_version: null,
            expires_at: expiresAtSec,
          }),
          { tag: "scheduled_tasks.runs.insert" },
        ),
      );
      runPersisted = Number(result?.meta?.changes ?? 0) === 1;
    },
    activeObservability,
  );

  const buffered = createLogger(
    env,
    runId,
    definition.key,
    expiresAtSec,
    runPersisted,
    activeObservability,
  );
  const logger = buffered.logger;
  await logger.info("start", "Task run started", {
    triggerType,
    scheduledAt,
    ...requested,
  });

  try {
    const outcome = (await handler({
      env,
      runId,
      invocationId,
      scheduledTime: scheduledAt,
      startedAt,
      logger,
      retention,
      shouldStop,
      subrequestBudget,
      ...(checkpoint ? { checkpoint } : {}),
      externalFetch: (...args) => {
        subrequestBudget?.consume(1);
        return measureExternalFetch(
          activeObservability,
          "external_fetch.scheduled_task",
          () => fetch(...args),
        );
      },
    })) ?? { status: "success" as const };
    const finishedAt = Date.now();
    // An administrator who stops a run should see that it did not finish.
    const status =
      outcome.stopped === "requested"
        ? "partial"
        : (outcome.status ?? "success");
    const summary = {
      ...outcome.summary,
      ...requested,
      ...(outcome.stopped ? { stopped: outcome.stopped } : {}),
    };
    await logger.info("finish", "Task run finished", {
      status,
      durationMs: finishedAt - startedAt,
    });
    if (status !== "skipped") await buffered.flush();
    await bestEffortRun(
      "run-finish",
      async () => {
        await database(env).run(
          compileD1Mutation(
            update(schema.scheduled_task_runs, (columns) => ({
              set: {
                status,
                finished_at_ms: finishedAt,
                duration_ms: finishedAt - startedAt,
                summary_json: safeJsonStringify(summary),
                error_name: null,
                error_message: null,
                error_stack: null,
              },
              where: eq(columns.id, param(runId)),
            })),
            { tag: "scheduled_tasks.runs.finish" },
          ),
        );
      },
      activeObservability,
    );
    return outcome;
  } catch (error) {
    const finishedAt = Date.now();
    const normalized = normalizeError(error);
    await logger.error("error", normalized.message, {
      name: normalized.name,
    });
    await buffered.flush();
    await bestEffortRun(
      "run-error",
      async () => {
        await database(env).run(
          compileD1Mutation(
            update(schema.scheduled_task_runs, (columns) => ({
              set: {
                status: "failed",
                finished_at_ms: finishedAt,
                duration_ms: finishedAt - startedAt,
                summary_json: safeJsonStringify(requested),
                error_name: normalized.name.slice(0, 120),
                error_message: normalized.message.slice(0, 1000),
                error_stack: normalized.stack?.slice(0, 4000) ?? null,
              },
              where: eq(columns.id, param(runId)),
            })),
            { tag: "scheduled_tasks.runs.fail" },
          ),
        );
      },
      activeObservability,
    );
    throw error;
  }
}

/** Closes the record of a run whose Worker instance ended before it could. */
export async function failInterruptedRun(
  env: Pick<Env, "DB">,
  runId: string,
): Promise<void> {
  const now = Date.now();
  await createDatabaseRuntime(env.DB).run({
    sql: `UPDATE scheduled_task_runs
      SET status = 'failed', finished_at_ms = ?, duration_ms = ? - started_at_ms,
        error_name = 'InterruptedRun',
        error_message = 'The Worker instance ended before the task run finished'
      WHERE id = ? AND status = 'running'`,
    bindings: [now, now, runId],
    tag: "scheduled_tasks.runs.interrupt",
  });
}
