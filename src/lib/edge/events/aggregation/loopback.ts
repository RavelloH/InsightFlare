import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";

import {
  type MalformedPayloadReport,
  runAggregationStep,
  type StepResult,
} from "./pipeline";

/**
 * Step execution seam for Event aggregation. A "step runner" executes one or a
 * few bounded aggregation steps for a single site. The production runner calls
 * a same-Worker WorkerEntrypoint through `ctx.exports` (loopback RPC), so every
 * call is its own invocation with its own CPU accounting; the fallback runs the
 * same code in-process (tests, local dev, manual runs, `ctx.exports` missing).
 *
 * Only small descriptors cross the boundary: site, time, claim token and
 * counters. Facts, checkpoints and catalogs are read and written by the callee
 * directly through D1.
 */

export interface AggregationStepRequest {
  sitePk: number;
  now: number;
  /** Claim token this run already owns for the site, if any. */
  token: string | null;
  /** Upper bound of consecutive steps executed by this call. */
  steps: number;
}

export interface AggregationStepMetrics {
  statements: number;
  rowsRead: number;
  rowsWritten: number;
  /** Attempts for which complete D1 row metadata was unavailable. */
  unmeteredStatements: number;
  durationMs: number;
}

export interface AggregationStepResponse {
  results: StepResult[];
  token: string | null;
  /** Set when a step threw; earlier results of the call are still valid. */
  error?: string;
  /** Total malformed properties_json rows encountered during this call. */
  malformedPayloads?: number;
  /** Bounded per-hour breakdown (at most MAX_STEPS_PER_CALL entries). */
  malformedPayloadHours?: MalformedPayloadReport[];
  metrics: AggregationStepMetrics;
}

export interface AggregationStepBinding {
  runSteps(request: AggregationStepRequest): Promise<AggregationStepResponse>;
}

export interface AggregationStepRunner {
  mode: "loopback" | "in_process";
  run(request: AggregationStepRequest): Promise<AggregationStepResponse>;
}

/** Hard cap on steps per RPC regardless of what a caller asks for. */
export const MAX_STEPS_PER_CALL = 1;

function metaNumber(meta: unknown, key: string): number {
  const value = (meta as Record<string, unknown> | undefined)?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Wraps a runtime so D1 statement/row counts can be reported per call. */
export function meterDatabase(db: DatabaseRuntime): {
  db: DatabaseRuntime;
  read(): Omit<AggregationStepMetrics, "durationMs">;
} {
  const totals = {
    statements: 0,
    rowsRead: 0,
    rowsWritten: 0,
    unmeteredStatements: 0,
  };
  const add = (result: { meta?: unknown } | undefined) => {
    const meta = result?.meta as Record<string, unknown> | undefined;
    if (
      !["rows_read", "rows_written"].every(
        (key) => typeof meta?.[key] === "number" && Number.isFinite(meta[key]),
      )
    )
      totals.unmeteredStatements += 1;
    totals.rowsRead += metaNumber(meta, "rows_read");
    totals.rowsWritten += metaNumber(meta, "rows_written");
  };
  const metered: DatabaseRuntime = {
    async all<T extends object>(statement: DatabaseStatement) {
      totals.statements += 1;
      try {
        const result = await db.all<T>(statement);
        add(result);
        return result;
      } catch (error) {
        totals.unmeteredStatements += 1;
        throw error;
      }
    },
    first(statement, columnName) {
      // D1 `first()` exposes no meta; the statement is counted, rows are not.
      totals.statements += 1;
      totals.unmeteredStatements += 1;
      return db.first(statement, columnName as never);
    },
    async run(statement) {
      totals.statements += 1;
      try {
        const result = await db.run(statement);
        add(result);
        return result;
      } catch (error) {
        totals.unmeteredStatements += 1;
        throw error;
      }
    },
    async batch(statements) {
      totals.statements += statements.length;
      try {
        const results = await db.batch(statements);
        for (let i = 0; i < statements.length; i++) add(results[i]);
        return results;
      } catch (error) {
        totals.unmeteredStatements += statements.length;
        throw error;
      }
    },
    exec: (sql) => db.exec(sql),
  };
  return { db: metered, read: () => ({ ...totals }) };
}

/** Executes bounded steps for one site; shared by loopback and in-process. */
export async function executeAggregationSteps(
  db: DatabaseRuntime,
  request: AggregationStepRequest,
  options: { newToken?: () => string; clock?: () => number } = {},
): Promise<AggregationStepResponse> {
  const clock = options.clock ?? Date.now;
  const startedAt = clock();
  const metered = meterDatabase(db);
  const tokens = new Map<number, string>();
  if (request.token) tokens.set(request.sitePk, request.token);
  const results: StepResult[] = [];
  let error: string | undefined;
  let malformedPayloads = 0;
  const malformedByHour = new Map<number, number>();
  const budget = Math.max(
    1,
    Math.min(MAX_STEPS_PER_CALL, Math.trunc(request.steps) || 1),
  );
  for (let index = 0; index < budget; index += 1) {
    try {
      const result = await runAggregationStep({
        db: metered.db,
        sitePk: request.sitePk,
        now: request.now,
        tokens,
        newToken: options.newToken,
        onMalformedPayloads: ({ hour, count }) => {
          malformedPayloads += count;
          malformedByHour.set(hour, (malformedByHour.get(hour) ?? 0) + count);
        },
      });
      results.push(result);
      if (result === "idle" || result === "stale") break;
    } catch (cause) {
      error = String(cause instanceof Error ? cause.message : cause);
      break;
    }
  }
  return {
    results,
    token: tokens.get(request.sitePk) ?? null,
    ...(error === undefined ? {} : { error }),
    ...(malformedPayloads > 0
      ? {
          malformedPayloads,
          malformedPayloadHours: Array.from(
            malformedByHour,
            ([hour, count]) => ({ hour, count }),
          ),
        }
      : {}),
    metrics: { ...metered.read(), durationMs: clock() - startedAt },
  };
}

export function createInProcessStepRunner(
  db: DatabaseRuntime,
  options: { newToken?: () => string; clock?: () => number } = {},
): AggregationStepRunner {
  return {
    mode: "in_process",
    run: (request) => executeAggregationSteps(db, request, options),
  };
}

export function createLoopbackStepRunner(
  binding: AggregationStepBinding,
): AggregationStepRunner {
  return { mode: "loopback", run: (request) => binding.runSteps(request) };
}

/** Loopback when the Worker provided a usable binding, otherwise in-process. */
export function resolveStepRunner(
  env: {
    EVENT_AGGREGATION_STEPS?: AggregationStepBinding;
    EVENT_AGGREGATION_LOOPBACK?: string;
  },
  db: DatabaseRuntime,
): AggregationStepRunner {
  const binding = env.EVENT_AGGREGATION_STEPS;
  if (
    env.EVENT_AGGREGATION_LOOPBACK !== "0" &&
    binding &&
    typeof binding.runSteps === "function"
  ) {
    return createLoopbackStepRunner(binding);
  }
  return createInProcessStepRunner(db);
}
