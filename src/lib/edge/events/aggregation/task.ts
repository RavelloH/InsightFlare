import { createDatabaseRuntime, type DatabaseRuntime } from "@/lib/db";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";
import type {
  ScheduledTaskContext,
  ScheduledTaskOutcome,
} from "@/lib/edge/scheduled-tasks/runner";

import {
  type AggregationStepRunner,
  createInProcessStepRunner,
  meterDatabase,
  resolveStepRunner,
} from "./loopback";
import { HOUR_MS, recordAggregationFailure, type StepResult } from "./pipeline";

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
  /** Without RPC all work shares one CPU budget: execute only one slice. */
  steps: 1,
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
  /** Steps that made actual protected progress (excludes idle, stale, and failed). */
  steps: number;
  /** Total steps attempted against the per-tick step budget (including idle, stale, and failed). */
  attemptedSteps: number;
  published: number;
  skipped: number;
  idle: number;
  stale: number;
  failed: number;
  /** Malformed properties_json rows counted via addCountOnly during compute steps. */
  malformedPayloads: number;
  /** 1 when steps ran through loopback RPC, 0 when in-process. */
  loopback: number;
  /** Runner calls (RPC invocations in loopback mode). */
  calls: number;
  statements: number;
  rowsRead: number;
  rowsWritten: number;
  /** Coordinator usage is included in the totals above. */
  coordinatorStatements: number;
  coordinatorRowsRead: number;
  coordinatorRowsWritten: number;
  unmeteredStatements: number;
  /** Rejected calls with no returned usage metadata. */
  unmeteredCalls: number;
  /** Total wall time of the run, and the slowest single call. */
  durationMs: number;
  maxCallMs: number;
  /** 1 when the run stopped because a step or time budget was exhausted. */
  budgetExhausted: number;
}

async function candidateSites(
  db: DatabaseRuntime,
  now: number,
): Promise<number[]> {
  const known = await db.all<{ site_pk: number }>({
    // No lease is owned by the coordinator at the start of a tick.
    // Exclude ineligible rows before LIMIT so idle sites cannot starve work.
    sql: `SELECT a.site_pk FROM event_hourly_aggregation_state a
      WHERE (a.backoff_until IS NULL OR a.backoff_until <= ?)
        AND (a.claim_token IS NULL OR a.lease_expires_at <= ?)
        AND (a.claim_token IS NOT NULL OR a.aggregated_until_hour IS NULL
          OR a.aggregated_until_hour < ? - a.lag_hours - 1
          OR EXISTS (SELECT 1 FROM event_dirty_hours d WHERE d.site_pk = a.site_pk))
      ORDER BY max(coalesce(a.last_served_at, 0), coalesce(a.last_run_at, 0),
        coalesce(a.last_success_at, 0)), a.site_pk LIMIT ?`,
    bindings: [
      now,
      now,
      Math.floor(now / HOUR_MS),
      AGGREGATION_RUN_LIMITS.sites,
    ],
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
  // Reserve opportunities for both classes even when eight fresh sites
  // arrive at once. Alternate the leading class on half-hour ticks, including
  // the one-step in-process fallback.
  const existing = (known.results ?? []).map((row) => row.site_pk);
  const incoming = (fresh.results ?? []).map((row) => row.site_pk);
  const freshFirst = Math.floor(now / (HOUR_MS / 2)) % 2 === 0;
  const [first, second] = freshFirst
    ? [incoming, existing]
    : [existing, incoming];
  const candidates: number[] = [];
  for (let i = 0; i < Math.max(first.length, second.length); i++) {
    if (i < first.length) candidates.push(first[i]!);
    if (i < second.length) candidates.push(second[i]!);
  }
  return candidates;
}

export interface AggregationSiteFailure {
  sitePk: number;
  error: string;
}

export interface AggregationMalformedPayloadSummary {
  sitePk: number;
  hour?: number;
  malformedPayloads: number;
}

function isProgressStepResult(result: StepResult): boolean {
  return result !== "idle" && result !== "stale";
}

function truncateErrorMessage(error: unknown): string {
  return String(error instanceof Error ? error.message : error).slice(0, 400);
}

export async function runEventAggregation(input: {
  db: DatabaseRuntime;
  now: number;
  limits?: Partial<Record<keyof typeof AGGREGATION_RUN_LIMITS, number>>;
  newToken?: () => string;
  runner?: AggregationStepRunner;
  /** Wall clock, injectable for tests. */
  clock?: () => number;
  onSiteFailure?: (failure: AggregationSiteFailure) => void | Promise<void>;
  onFailureRecordError?: (
    failure: AggregationSiteFailure,
  ) => void | Promise<void>;
  onMalformedPayloads?: (
    report: AggregationMalformedPayloadSummary,
  ) => void | Promise<void>;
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
    attemptedSteps: 0,
    published: 0,
    skipped: 0,
    idle: 0,
    stale: 0,
    failed: 0,
    malformedPayloads: 0,
    loopback: loopback ? 1 : 0,
    calls: 0,
    statements: 0,
    rowsRead: 0,
    rowsWritten: 0,
    coordinatorStatements: 0,
    coordinatorRowsRead: 0,
    coordinatorRowsWritten: 0,
    unmeteredStatements: 0,
    unmeteredCalls: 0,
    durationMs: 0,
    maxCallMs: 0,
    budgetExhausted: 0,
  };
  // Only wrap coordinator SQL here: each step runner meters its own SQL.
  const coordinator = meterDatabase(input.db);
  let active = await candidateSites(coordinator.db, input.now);
  summary.sites = active.length;
  const tokens = new Map<number, string>();
  const malformedReports = new Map<
    string,
    AggregationMalformedPayloadSummary
  >();
  let budgetSteps = 0;
  const outOfBudget = () =>
    budgetSteps >= steps || clock() - startedAt >= timeBudget;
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
          steps: Math.max(1, Math.min(perCall, steps - budgetSteps)),
        });
        if (response.token) tokens.set(sitePk, response.token);
        else tokens.delete(sitePk);
        summary.statements += response.metrics.statements;
        summary.rowsRead += response.metrics.rowsRead;
        summary.rowsWritten += response.metrics.rowsWritten;
        summary.unmeteredStatements += response.metrics.unmeteredStatements;
        summary.maxCallMs = Math.max(
          summary.maxCallMs,
          response.metrics.durationMs,
        );
        budgetSteps += response.results.length;
        for (const result of response.results) {
          if (isProgressStepResult(result)) summary.steps += 1;
          if (result === "published") summary.published += 1;
          if (result === "skipped") summary.skipped += 1;
          if (result === "idle") summary.idle += 1;
          if (result === "stale") summary.stale += 1;
          last = result;
        }
        const reportedMalformedHours = (
          response.malformedPayloadHours ?? []
        ).filter((entry) => entry.count > 0);
        const reportedMalformedFromHours = reportedMalformedHours.reduce(
          (total, entry) => total + entry.count,
          0,
        );
        const reportedMalformedTotal = Math.max(
          response.malformedPayloads ?? 0,
          reportedMalformedFromHours,
        );
        if (reportedMalformedTotal > 0) {
          summary.malformedPayloads += reportedMalformedTotal;
          if (reportedMalformedHours.length > 0) {
            for (const entry of reportedMalformedHours) {
              const key = `${sitePk}:${entry.hour}`;
              const existing = malformedReports.get(key);
              if (existing) {
                existing.malformedPayloads += entry.count;
              } else if (malformedReports.size < AGGREGATION_RUN_LIMITS.sites) {
                malformedReports.set(key, {
                  sitePk,
                  hour: entry.hour,
                  malformedPayloads: entry.count,
                });
              }
            }
          } else {
            const key = `${sitePk}:`;
            const existing = malformedReports.get(key);
            if (existing) {
              existing.malformedPayloads += reportedMalformedTotal;
            } else if (malformedReports.size < AGGREGATION_RUN_LIMITS.sites) {
              malformedReports.set(key, {
                sitePk,
                malformedPayloads: reportedMalformedTotal,
              });
            }
          }
        }
        if (response.error !== undefined) {
          budgetSteps += 1;
          failure = new Error(response.error);
        }
      } catch (error) {
        // A rejected RPC (platform limit, crash) is isolated like a step error.
        summary.unmeteredCalls += 1;
        budgetSteps += 1;
        failure = error;
      }
      if (failure !== undefined) {
        summary.failed += 1;
        const message = truncateErrorMessage(failure);
        await input.onSiteFailure?.({ sitePk, error: message });
        try {
          await recordAggregationFailure(
            coordinator.db,
            sitePk,
            input.now,
            failure,
          );
        } catch (recordError) {
          // Backoff is best effort; the claim lease still bounds retries.
          const recordMessage = truncateErrorMessage(recordError);
          currentInvocationLogger()?.warn(
            "event_aggregation.failure_record_failed",
            { sitePk, error: recordMessage },
          );
          await input.onFailureRecordError?.({
            sitePk,
            error: recordMessage,
          });
        }
        continue;
      }
      if (last !== undefined && last !== "idle") next.push(sitePk);
    }
    active = next;
  }
  for (const report of malformedReports.values()) {
    currentInvocationLogger()?.warn("event_aggregation.malformed_payload", {
      sitePk: report.sitePk,
      ...(report.hour === undefined ? {} : { hour: report.hour }),
      malformedPayloads: report.malformedPayloads,
    });
    await input.onMalformedPayloads?.(report);
  }
  const usage = coordinator.read();
  summary.attemptedSteps = budgetSteps;
  summary.coordinatorStatements = usage.statements;
  summary.coordinatorRowsRead = usage.rowsRead;
  summary.coordinatorRowsWritten = usage.rowsWritten;
  summary.statements += usage.statements;
  summary.rowsRead += usage.rowsRead;
  summary.rowsWritten += usage.rowsWritten;
  summary.unmeteredStatements += usage.unmeteredStatements;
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
  const siteFailures = new Map<number, string>();
  const failureRecordErrors = new Map<number, string>();
  const malformedPayloadReports: AggregationMalformedPayloadSummary[] = [];
  const summary = await runEventAggregation({
    db,
    now: context.scheduledTime ?? context.startedAt,
    runner: resolveStepRunner(context.env, db),
    onSiteFailure: ({ sitePk, error }) => {
      if (
        !siteFailures.has(sitePk) &&
        siteFailures.size < AGGREGATION_RUN_LIMITS.sites
      ) {
        siteFailures.set(sitePk, error);
      }
    },
    onFailureRecordError: ({ sitePk, error }) => {
      if (
        !failureRecordErrors.has(sitePk) &&
        failureRecordErrors.size < AGGREGATION_RUN_LIMITS.sites
      ) {
        failureRecordErrors.set(sitePk, error);
      }
    },
    onMalformedPayloads: (report) => {
      if (malformedPayloadReports.length < AGGREGATION_RUN_LIMITS.sites) {
        malformedPayloadReports.push(report);
      }
    },
  });
  for (const [sitePk, error] of siteFailures) {
    await context.logger.error?.(
      "event_aggregation_site_failed",
      "Event hourly aggregation site failed",
      { sitePk, error },
    );
  }
  for (const [sitePk, error] of failureRecordErrors) {
    await context.logger.warn?.(
      "event_aggregation_failure_record_failed",
      "Failed to record event hourly aggregation failure",
      { sitePk, error },
    );
  }
  for (const report of malformedPayloadReports) {
    await context.logger.warn?.(
      "event_aggregation_malformed_payload",
      "Event hourly aggregation encountered malformed properties_json",
      {
        sitePk: report.sitePk,
        ...(report.hour === undefined ? {} : { hour: report.hour }),
        malformedPayloads: report.malformedPayloads,
      },
    );
  }
  currentInvocationLogger()?.info("event_aggregation.run", {
    sites: summary.sites,
    steps: summary.steps,
    published: summary.published,
    failed: summary.failed,
    calls: summary.calls,
    statements: summary.statements,
    rowsRead: summary.rowsRead,
    rowsWritten: summary.rowsWritten,
    unmeteredCalls: summary.unmeteredCalls,
    durationMs: summary.durationMs,
    maxCallMs: summary.maxCallMs,
    budgetExhausted: summary.budgetExhausted,
  });
  await context.logger.info(
    "event_aggregation_completed",
    "Event hourly aggregation completed",
    { ...summary },
  );
  const status: ScheduledTaskOutcome["status"] =
    summary.failed > 0
      ? summary.steps > 0
        ? "partial"
        : "failed"
      : summary.steps === 0
        ? "skipped"
        : "success";
  return {
    status,
    summary: { ...summary },
  };
}
