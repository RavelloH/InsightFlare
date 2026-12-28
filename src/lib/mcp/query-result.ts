import { AgentValidationError } from "@/lib/agent/validation/issues";
import {
  buildCalendarBucketPlan,
  type ComparisonBreakdownResult,
  type ComparisonTrendResult,
  type QueryResultMeta,
  type QueryTime,
  type RetentionResult,
} from "@/lib/edge/analytics/contract";

interface ComparisonRange {
  readonly startMs: number;
  readonly endExclusiveMs: number;
}

/** Keep calendar buckets intact and expose their actual query coverage separately. */
export function projectComparisonTrendBounds<
  T extends { readonly trend?: ComparisonTrendResult },
>(data: T, current: ComparisonRange, reference: ComparisonRange) {
  if (!data.trend) return data;
  const bound = (
    point: ComparisonTrendResult["points"][number]["current"],
    range: ComparisonRange,
  ) => {
    const effectiveFromMs = Math.max(point.fromMs, range.startMs);
    const effectiveToMs = Math.min(point.toMs, range.endExclusiveMs);
    return {
      ...point,
      effectiveFromMs,
      effectiveToMs,
      partial: effectiveFromMs !== point.fromMs || effectiveToMs !== point.toMs,
    };
  };
  return {
    ...data,
    trend: {
      ...data.trend,
      points: data.trend.points.map((point) => ({
        ...point,
        current: bound(point.current, current),
        reference: bound(point.reference, reference),
      })),
    },
  };
}

type BreakdownMetric = "views" | "sessions" | "visitors";

/** The provider needs all three counts to sort and encode cursor keys. Project
 * only after it returns the authorized, paginated result. */
export function projectComparisonBreakdown(
  data: ComparisonBreakdownResult,
  metrics: readonly BreakdownMetric[],
): ComparisonBreakdownResult {
  return {
    ...data,
    items: data.items.map((item) => {
      const select = <T>(
        source: Readonly<Partial<Record<BreakdownMetric, T>>>,
      ) =>
        Object.fromEntries(metrics.map((metric) => [metric, source[metric]]));
      return {
        ...item,
        current: select(item.current),
        reference: select(item.reference),
        change: select(item.change),
      };
    }),
  };
}

/** The provider emits only periods with recorded visits. Keep that sparse shape
 * while distinguishing absent complete periods from partial or future ones. */
export function projectRetentionObservation(
  data: RetentionResult,
  time: QueryTime,
) {
  const plan = buildCalendarBucketPlan({
    range: time.range,
    reportingTimeZone: time.reportingTimeZone,
    granularity: data.granularity,
  });
  const observedToExclusiveMs = Math.min(
    time.range.endExclusiveMs,
    time.capturedAtMs,
  );
  const start = time.range.startMs;
  const firstIndex = new Map(
    plan.buckets.map((bucket) => [Number(bucket.startMs), bucket.index]),
  );
  const complete = plan.buckets.filter(
    (bucket) =>
      bucket.startMs >= start && bucket.endExclusiveMs <= observedToExclusiveMs,
  );
  const firstComplete = complete[0]?.index;
  const lastComplete = complete.at(-1)?.index;
  const partial = plan.buckets.filter(
    (bucket) =>
      bucket.startMs < observedToExclusiveMs &&
      bucket.endExclusiveMs > start &&
      (bucket.startMs < start || bucket.endExclusiveMs > observedToExclusiveMs),
  );
  return {
    ...data,
    observation: { observedToExclusiveMs, truncated: plan.truncated },
    cohorts: data.cohorts.map((cohort) => {
      const origin = firstIndex.get(cohort.bucket);
      if (origin === undefined) return cohort;
      const completePeriods =
        firstComplete !== undefined &&
        lastComplete !== undefined &&
        lastComplete >= origin
          ? {
              from: Math.max(0, firstComplete - origin),
              through: lastComplete - origin,
            }
          : null;
      return {
        ...cohort,
        observation: {
          completePeriods,
          partialPeriods: partial
            .filter((bucket) => bucket.index >= origin)
            .map((bucket) => bucket.index - origin),
          missingCompletePeriodMeans: "zero_observed_returns" as const,
        },
      };
    }),
  };
}

/** A query result states its range as resolvedRange and its scope as
 * requestedScope and plannedScope. Leave out the provider's own copy of those
 * and keep what only it knows: the read time, and the narrower range of a time
 * condition or the longer one that a filter had to read. */
export function projectQueryMeta<T extends QueryResultMeta>({
  time,
  filterScope: _filterScope,
  ...meta
}: T) {
  const {
    range: _range,
    reportingTimeZone: _timeZone,
    paginationBinding: _binding,
    ...coverage
  } = time;
  return { ...coverage, ...meta };
}

/** Project only a previously authorized and audience-filtered response.
 * Pagination is retained even when the caller selects no result fields. */
export function projectQueryResult(
  data: unknown,
  fields: readonly string[] | undefined,
) {
  if (fields === undefined) return data;
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw Error("invalid_input");
  const record = data as Record<string, unknown>;
  const issues = fields.flatMap((field, index) =>
    Object.hasOwn(record, field)
      ? []
      : [{ path: ["resultFields", index], reason: "unknown_result_field" }],
  );
  if (issues.length) throw new AgentValidationError(issues, { topic: "query" });
  const projected = Object.fromEntries(
    fields.map((field) => [field, record[field]]),
  );
  if (Object.hasOwn(record, "pagination"))
    projected.pagination = record.pagination;
  const nested = record.data;
  if (
    !fields.includes("data") &&
    nested &&
    typeof nested === "object" &&
    !Array.isArray(nested) &&
    Object.hasOwn(nested, "pagination")
  )
    projected.data = {
      pagination: (nested as Record<string, unknown>).pagination,
    };
  return projected;
}
