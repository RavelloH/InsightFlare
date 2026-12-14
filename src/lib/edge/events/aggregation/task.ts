import { createDatabaseRuntime, type DatabaseRuntime } from "@/lib/db";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";
import type {
  ScheduledTaskContext,
  ScheduledTaskOutcome,
} from "@/lib/edge/scheduled-tasks/runner";

import {
  type AggregationStepRunner,
  createInProcessStepRunner,
  resolveStepRunner,
} from "./loopback";
import { recordAggregationFailure } from "./pipeline";

/**
 * Scheduled Event aggregation: a bounded number of steps per run, served
 * round-robin across the least recently served sites, with early exit when
 * no site has work. Steps are executed by a step runner: a same-Worker
 * loopback RPC (own CPU accounting per call) or, as fallback, in-process.
 * The step count and a wall-clock budget are the per-tick hard limits; one
 * site's failure is recorded with backoff and never stops other sites.
 */

export const AGGREGATION_RUN_LIMITS = {
  sites: 8,
  /** In-process fallback; every step shares this invocation's CPU budget. */
  steps: 48,
  /** Loopback RPC: contract range 4-8 bounded sub-calls per tick. */
  loopbackSteps: 8,
  newSites: 8,
  /** Steps executed back to back inside one RPC (capped by the runner). */
  stepsPerCall: 1,
  /** Wall-clock guard between calls; not a CPU measurement. */
  timeBudgetMs: 25_000,
} as const;

export interface AggregationRunSummary {
  sites: number;
  steps: number;
  published: number;
  skipped: number;
  stale: number;
  failed: number;
  /** 1 when steps ran through loopback RPC, 0 when in-process. */
  loopback: number;
  /** Runner calls (RPC invocations in loopback mode). */
  calls: number;
  statements: number;
  rowsRead: number;
  rowsWritten: number;
  /** Total wall time of the run, and the slowest single call. */
  durationMs: number;
  maxCallMs: number;
  /** 1 when the run stopped because a step or time budget was exhausted. */
  budgetExhausted: number;
}

async function candidateSites(db: DatabaseRuntime): Promise<number[]> {
  const known = await db.all<{ site_pk: number }>({
    sql: `SELECT site_pk FROM event_hourly_aggregation_state
      ORDER BY coalesce(last_served_at, 0), site_pk LIMIT ?`,
    bindings: [AGGREGATION_RUN_LIMITS.sites],
    tag: "events.aggregation.sites",
  });
  // Sites with facts but no state yet; EXISTS seeks the (site, time) index.
  const fresh = await db.all<{ site_pk: number }>({
    sql: `SELECT s.site_pk FROM site_identities s
      WHERE NOT EXISTS (SELECT 1 FROM event_hourly_aggregation_state a WHERE a.site_pk = s.site_pk)
        AND EXISTS (SELECT 1 FROM events e WHERE e.site_pk = s.site_pk)
      ORDER BY s.site_pk LIMIT ?`,
    bindings: [AGGREGATION_RUN_LIMITS.newSites],
    tag: "events.aggregation.new_sites",
  });
  return [
    ...new Set([
      ...(fresh.results ?? []).map((row) => row.site_pk),
      ...(known.results ?? []).map((row) => row.site_pk),
    ]),
  ];
}

export async function runEventAggregation(input: {
  db: DatabaseRuntime;
  now: number;
  limits?: Partial<Record<keyof typeof AGGREGATION_RUN_LIMITS, number>>;
  newToken?: () => string;
  runner?: AggregationStepRunner;
  /** Wall clock, injectable for tests. */
  clock?: () => number;
}): Promise<AggregationRunSummary> {
  const clock = input.clock ?? Date.now;
  const runner =
    input.runner ??
    createInProcessStepRunner(input.db, { newToken: input.newToken });
  const loopback = runner.mode === "loopback";
  const steps =
    input.limits?.steps ??
    (loopback
      ? AGGREGATION_RUN_LIMITS.loopbackSteps
      : AGGREGATION_RUN_LIMITS.steps);
  const perCall =
    input.limits?.stepsPerCall ?? AGGREGATION_RUN_LIMITS.stepsPerCall;
  const timeBudget =
    input.limits?.timeBudgetMs ?? AGGREGATION_RUN_LIMITS.timeBudgetMs;
  const startedAt = clock();
  const summary: AggregationRunSummary = {
    sites: 0,
    steps: 0,
    published: 0,
    skipped: 0,
    stale: 0,
    failed: 0,
    loopback: loopback ? 1 : 0,
    calls: 0,
    statements: 0,
    rowsRead: 0,
    rowsWritten: 0,
    durationMs: 0,
    maxCallMs: 0,
    budgetExhausted: 0,
  };
  let active = await candidateSites(input.db);
  summary.sites = active.length;
  const tokens = new Map<number, string>();
  const failures = new Map<number, number>();
  const outOfBudget = () =>
    summary.steps >= steps || clock() - startedAt >= timeBudget;
  while (active.length) {
    if (outOfBudget()) {
      summary.budgetExhausted = 1;
      break;
    }
    const next: number[] = [];
    for (const sitePk of active) {
      if (outOfBudget()) {
        summary.budgetExhausted = 1;
        next.push(sitePk);
        continue;
      }
      summary.calls += 1;
      let failure: unknown;
      let last: string | undefined;
      try {
        const response = await runner.run({
          sitePk,
          now: input.now,
          token: tokens.get(sitePk) ?? null,
          steps: Math.max(1, Math.min(perCall, steps - summary.steps)),
        });
        if (response.token) tokens.set(sitePk, response.token);
        else tokens.delete(sitePk);
        summary.statements += response.metrics.statements;
        summary.rowsRead += response.metrics.rowsRead;
        summary.rowsWritten += response.metrics.rowsWritten;
        summary.maxCallMs = Math.max(
          summary.maxCallMs,
          response.metrics.durationMs,
        );
        summary.steps += response.results.length;
        for (const result of response.results) {
          if (result === "published") summary.published += 1;
          if (result === "skipped") summary.skipped += 1;
          if (result === "stale") summary.stale += 1;
          last = result;
        }
        if (response.error !== undefined) {
          summary.steps += 1;
          failure = new Error(response.error);
        }
      } catch (error) {
        // A rejected RPC (platform limit, crash) is isolated like a step error.
        summary.steps += 1;
        failure = error;
      }
      if (failure !== undefined) {
        summary.failed += 1;
        const attempt = (failures.get(sitePk) ?? 0) + 1;
        failures.set(sitePk, attempt);
        try {
          await recordAggregationFailure(
            input.db,
            sitePk,
            input.now,
            failure,
            attempt,
          );
        } catch {
          // Backoff is best effort; the claim lease still bounds retries.
        }
        continue;
      }
      if (last !== undefined && last !== "idle") next.push(sitePk);
    }
    active = next;
  }
  summary.durationMs = clock() - startedAt;
  return summary;
}

/** Scheduled task handler for `event_hourly_rollup`. */
export async function runEventAggregationTask(
  context: Pick<
    ScheduledTaskContext,
    "env" | "scheduledTime" | "startedAt" | "logger"
  >,
): Promise<ScheduledTaskOutcome> {
  const db = createDatabaseRuntime(context.env.DB);
  const summary = await runEventAggregation({
    db,
    now: context.scheduledTime ?? context.startedAt,
    runner: resolveStepRunner(context.env, db),
  });
  currentInvocationLogger()?.info("event_aggregation.run", { ...summary });
  await context.logger.info(
    "event_aggregation_completed",
    "Event hourly aggregation completed",
    { ...summary },
  );
  return {
    status: summary.steps === 0 ? "skipped" : "success",
    summary: { ...summary },
  };
}
