import type { Interval, QueryWindow } from "@/lib/edge/analytics/contract";
import {
  buildTimeBuckets,
  type TimeBucket,
} from "@/lib/edge/analytics/providers/d1/internal/core-time";
import type { TrendAggregateRow } from "@/lib/edge/analytics/providers/d1/internal/core-types";
import type { RuleMetric } from "@/lib/notifications/metric-condition";

/** Events are not part of the counted hours. */
export type TrendMetric = Exclude<RuleMetric, "events">;

/** The times and values of a chart. */
export interface TrendCourse {
  readonly times: number[];
  readonly values: (number | null)[];
}

export const secondsOf = (ms: number) => Math.floor(ms / 1000);

function valueOf(row: TrendAggregateRow | undefined, metric: TrendMetric) {
  if (metric === "bounceRate" || metric === "avgDuration") {
    if (!row || row.sessions === 0) return null;
    return metric === "bounceRate"
      ? (row.bounces / row.sessions) * 100
      : row.totalDuration / row.sessions / 1000;
  }
  return row?.[metric] ?? 0;
}

/** One value for each bucket, also for those without any visits. */
export function trendValues(
  rows: readonly TrendAggregateRow[],
  buckets: readonly TimeBucket[],
  metric: TrendMetric,
): (number | null)[] {
  const known = new Map(rows.map((row) => [row.bucket, row]));
  return buckets.map(({ index }) => valueOf(known.get(index), metric));
}

/** The course over a window whose rows were read by hour, day, week or month. */
export function calendarCourse(
  rows: readonly TrendAggregateRow[],
  window: QueryWindow,
  interval: Interval,
  metric: TrendMetric,
): TrendCourse {
  const buckets = buildTimeBuckets(window, interval);
  return {
    times: buckets.map(({ startMs }) => secondsOf(startMs)),
    values: trendValues(rows, buckets, metric),
  };
}

/** Months, and days on which clocks change, differ in length. */
export const alignedTo = (
  values: readonly (number | null)[],
  previous: readonly (number | null)[],
): (number | null)[] => values.map((_, at) => previous[at] ?? null);
