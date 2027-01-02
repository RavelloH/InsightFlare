import {
  type AnalyticsDomainError,
  buildCalendarBucketPlan,
  type CalendarGranularity,
  type QueryTime,
} from "@/lib/edge/analytics/contract";

const GRANULARITIES = new Set<string>([
  "minute",
  "hour",
  "day",
  "week",
  "month",
]);
// Nominal widths only decide whether an exact zoned plan is worth building.
const NOMINAL_BUCKET_MS: Record<CalendarGranularity, number> = {
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 28 * 86_400_000,
};
// Matches the default limit of buildCalendarBucketPlan used by D1 readers.
const MAX_BUCKETS = 2000;
const EXACT_CHECK_THRESHOLD = MAX_BUCKETS - 64;

function granularityOf(query: object): CalendarGranularity | null {
  const record = query as {
    interval?: unknown;
    detailInterval?: unknown;
    granularity?: unknown;
  };
  const value = record.interval ?? record.detailInterval ?? record.granularity;
  return typeof value === "string" && GRANULARITIES.has(value)
    ? (value as CalendarGranularity)
    : null;
}

/**
 * Time-series readers interpolate the calendar plan into a SQL CASE. A plan
 * capped at MAX_BUCKETS silently drops the tail of the window (rows read back
 * with a NULL bucket), so reject such requests before any provider runs.
 */
export function bucketPlanDomainError(
  query: unknown,
): AnalyticsDomainError | null {
  if (!query || typeof query !== "object") return null;
  const time = (query as { time?: QueryTime }).time;
  const granularity = granularityOf(query);
  if (!time?.range || !granularity) return null;
  const widthMs = time.range.endExclusiveMs - time.range.startMs;
  if (widthMs / NOMINAL_BUCKET_MS[granularity] < EXACT_CHECK_THRESHOLD)
    return null;
  const plan = buildCalendarBucketPlan({
    range: time.range,
    granularity,
    reportingTimeZone: time.reportingTimeZone,
    maxBuckets: MAX_BUCKETS,
  });
  return plan.truncated
    ? { kind: "range-not-supported", reason: "too-many-buckets" }
    : null;
}
