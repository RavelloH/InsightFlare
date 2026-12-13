import { createDatabaseRuntime, type DatabaseRuntime } from "@/lib/db";
import type {
  ScheduledTaskContext,
  ScheduledTaskOutcome,
} from "@/lib/edge/scheduled-tasks/runner";

import {
  recordAggregationFailure,
  runAggregationStep,
  type StepResult,
} from "./pipeline";

/**
 * Scheduled Event aggregation: a bounded number of steps per run, served
 * round-robin across the least recently served sites, with early exit when
 * no site has work. Steps run sequentially in this invocation (no loopback
 * RPC fan-out yet); the step budget is the CPU guard, not wall-clock time.
 */

export const AGGREGATION_RUN_LIMITS = {
  sites: 8,
  steps: 48,
  newSites: 8,
} as const;

export interface AggregationRunSummary {
  sites: number;
  steps: number;
  published: number;
  skipped: number;
  stale: number;
  failed: number;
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
}): Promise<AggregationRunSummary> {
  const steps = input.limits?.steps ?? AGGREGATION_RUN_LIMITS.steps;
  const summary: AggregationRunSummary = {
    sites: 0,
    steps: 0,
    published: 0,
    skipped: 0,
    stale: 0,
    failed: 0,
  };
  let active = await candidateSites(input.db);
  summary.sites = active.length;
  const tokens = new Map<number, string>();
  const failures = new Map<number, number>();
  while (active.length && summary.steps < steps) {
    const next: number[] = [];
    for (const sitePk of active) {
      if (summary.steps >= steps) {
        next.push(sitePk);
        continue;
      }
      summary.steps += 1;
      let result: StepResult;
      try {
        result = await runAggregationStep({
          db: input.db,
          sitePk,
          now: input.now,
          tokens,
          newToken: input.newToken,
        });
      } catch (error) {
        summary.failed += 1;
        const attempt = (failures.get(sitePk) ?? 0) + 1;
        failures.set(sitePk, attempt);
        await recordAggregationFailure(
          input.db,
          sitePk,
          input.now,
          error,
          attempt,
        );
        continue;
      }
      if (result === "published") summary.published += 1;
      if (result === "skipped") summary.skipped += 1;
      if (result === "stale") summary.stale += 1;
      if (result !== "idle") next.push(sitePk);
    }
    active = next;
  }
  return summary;
}

/** Scheduled task handler for `event_hourly_rollup`. */
export async function runEventAggregationTask(
  context: Pick<
    ScheduledTaskContext,
    "env" | "scheduledTime" | "startedAt" | "logger"
  >,
): Promise<ScheduledTaskOutcome> {
  const summary = await runEventAggregation({
    db: createDatabaseRuntime(context.env.DB),
    now: context.scheduledTime ?? context.startedAt,
  });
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
