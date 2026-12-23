import { sessionBounceRatio } from "@/lib/analytics/calculation";
import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  buildCalendarBucketPlan,
  createTimeRange,
  normalizeReportingTimeZone,
} from "@/lib/edge/analytics/contract";
import { SCOPED_VISIT_HOURLY_MAX_BUCKETS } from "@/lib/edge/analytics/contract/operations/explore";
import type { QueryTime } from "@/lib/edge/analytics/contract/types";
import { ONE_DAY_MS, ONE_HOUR_MS } from "@/lib/edge/utils";

import { type Interval, type QueryWindow } from "./core-types";
export {
  percentChange,
  previousComparableWindow,
} from "@/lib/edge/analytics/contract";
export function appendSqlConditions(
  baseClause: string,
  conditions: string[],
): string {
  const normalizedConditions = conditions
    .map((condition) => condition.trim())
    .filter((condition) => condition.length > 0);
  if (normalizedConditions.length === 0) return baseClause;
  if (baseClause.trim().length > 0) {
    return `${baseClause} AND ${normalizedConditions.join(" AND ")}`;
  }
  return `WHERE ${normalizedConditions.join(" AND ")}`;
}
export function sourceLabel(_window: QueryWindow): "detail" {
  return "detail";
}
export function avgDuration(totalDuration: number, sessions: number): number {
  if (sessions <= 0) return 0;
  return Math.round(totalDuration / sessions);
}
export function bounceRate(bounces: number, sessions: number): number {
  const ratio = sessionBounceRatio(bounces, sessions);
  return ratio === null ? 0 : Number(ratio.toFixed(6));
}
export function intervalBucketMs(interval: Interval): number {
  if (interval === "minute") return 60_000;
  if (interval === "hour") return ONE_HOUR_MS;
  if (interval === "day") return ONE_DAY_MS;
  if (interval === "week") return 7 * ONE_DAY_MS;
  return 30 * ONE_DAY_MS;
}
export interface TimeBucket {
  index: number;
  timestampMs: number;
  startMs: number;
  endExclusiveMs: number;
}
export function completeScopedHourlyGrid({
  range,
  reportingTimeZone,
}: Pick<QueryTime, "range" | "reportingTimeZone">): TimeBucket[] {
  const rejectWindow = () => {
    throw new AnalyticsProviderDomainError({
      kind: "invalid-input",
      issues: [
        {
          path: "query.timeRange",
          code: "unsupported_hourly_window",
          message:
            "Use a half-open window aligned to complete local-hour boundaries in the reporting time zone.",
        },
      ],
    });
  };
  if (/^[+-]/.test(reportingTimeZone)) rejectWindow();
  let calendar: ReturnType<typeof buildCalendarBucketPlan>;
  try {
    calendar = buildCalendarBucketPlan({
      range,
      granularity: "hour",
      reportingTimeZone,
      maxBuckets: SCOPED_VISIT_HOURLY_MAX_BUCKETS,
    });
  } catch (error) {
    if (error instanceof RangeError) return rejectWindow();
    throw error;
  }
  if (calendar.truncated)
    throw new AnalyticsProviderDomainError({
      kind: "query-cost-exceeded",
      cost: 10_000,
    });
  if (
    calendar.buckets[0]?.startMs !== range.startMs ||
    calendar.buckets.at(-1)?.endExclusiveMs !== range.endExclusiveMs
  )
    rejectWindow();
  return calendar.buckets.map((bucket) => ({
    ...bucket,
    timestampMs: bucket.startMs,
  }));
}

export interface TimeBucketCase {
  sql: string;
  bindings: number[];
}
export function sqlIntegerLiteral(value: number): string {
  if (!Number.isFinite(value)) {
    throw new Error("Invalid time bucket boundary");
  }
  return String(Math.trunc(value));
}
export function buildTimeBuckets(
  window: QueryWindow,
  interval: Interval,
): TimeBucket[] {
  const plan = buildCalendarBucketPlan({
    range: createTimeRange(window.startMs, window.endExclusiveMs),
    granularity: interval,
    reportingTimeZone: normalizeReportingTimeZone(window.timeZone),
  });
  return plan.buckets.map((bucket) => ({
    index: bucket.index,
    timestampMs: bucket.startMs,
    startMs: bucket.startMs,
    endExclusiveMs: bucket.endExclusiveMs,
  }));
}
export function timeBucketCase(
  buckets: TimeBucket[],
  columnExpression: string,
  options?: { compactUniform?: boolean },
): TimeBucketCase {
  // The calendar plan remains authoritative. Only compact a sufficiently long,
  // contiguous, zero-indexed, equal-width plan with safe nonnegative boundaries.
  // Integer arithmetic on the nonnegative timestamp preserves the half-open
  // boundaries (including fractional millisecond values).
  if (options?.compactUniform && buckets.length >= 16) {
    const start = buckets[0]!.startMs;
    const end = buckets.at(-1)!.endExclusiveMs;
    const width = buckets[0]!.endExclusiveMs - start;
    if (
      Number.isSafeInteger(start) &&
      start >= 0 &&
      Number.isSafeInteger(end) &&
      Number.isSafeInteger(width) &&
      width > 0 &&
      buckets.every(
        (bucket, index) =>
          bucket.index === index &&
          Number.isSafeInteger(bucket.startMs) &&
          Number.isSafeInteger(bucket.endExclusiveMs) &&
          bucket.startMs === start + index * width &&
          bucket.endExclusiveMs - bucket.startMs === width,
      )
    ) {
      return {
        sql: `CASE WHEN ${columnExpression} >= ${start} AND ${columnExpression} < ${end} THEN (CAST(${columnExpression} AS INTEGER) - ${start}) / ${width} ELSE NULL END`,
        bindings: [],
      };
    }
  }
  const clauses = buckets.map((bucket) => {
    return `WHEN ${columnExpression} >= ${sqlIntegerLiteral(bucket.startMs)} AND ${columnExpression} < ${sqlIntegerLiteral(bucket.endExclusiveMs)} THEN ${bucket.index}`;
  });
  return {
    sql: `CASE ${clauses.join(" ")} ELSE NULL END`,
    bindings: [],
  };
}
export function timeBucketTimestamp(
  buckets: TimeBucket[],
  bucketIndex: number,
): number {
  return buckets[bucketIndex]?.timestampMs ?? 0;
}
