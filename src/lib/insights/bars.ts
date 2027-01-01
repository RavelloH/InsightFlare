import type { InsightItem } from "./api";
import type { InsightSignal } from "./detect";
import type { InsightHours, InsightSeries } from "./lifecycle";
import { isPerfMetric } from "./performance";
import { isInsightShare } from "./text";

const WINDOW_DAYS = { day: 1, week: 7, month: 28, hours: 1 } as const;
const HOUR_MS = 3_600_000;

export interface InsightBars {
  /** What a single day usually has. */
  readonly expected: number;
  /** The first day of the change; a sum of days is named after its last one. */
  readonly firstDay: number;
  readonly bars: readonly {
    readonly day: number;
    /** Null when nothing is known, which is not zero. */
    readonly value: number | null;
    /** Part of the change; the others are what it stands out from. */
    readonly changed: boolean;
  }[];
}

/** The days around a change, and which of them belong to it. */
export function insightBars(
  { metric, window, value, expected }: InsightSignal,
  { first, values }: InsightSeries,
  { startDay, lastDay }: Pick<InsightItem, "startDay" | "lastDay">,
): InsightBars {
  const length = WINDOW_DAYS[window];
  // Rates, times and their p75 are not sums of the days.
  const days =
    isInsightShare(metric) || metric === "duration" || isPerfMetric(metric)
      ? 1
      : length;
  const usual = expected / days;
  const change = value / days - usual;
  const firstDay = startDay - length + 1;
  return {
    expected: usual,
    firstDay,
    bars: values.map((found, index) => {
      const day = first + index;
      return {
        day,
        value: found,
        // Usual days between two unusual ones are not part of the change.
        changed:
          day >= firstDay &&
          day <= lastDay &&
          found !== null &&
          (found - usual) / change >= 0.25,
      };
    }),
  };
}

/** The hours before a change was seen, which are drawn like days. */
export function insightHourBars(
  { hours = 1, expected }: InsightSignal,
  { from, values }: InsightHours,
): {
  /** What a single hour usually has. */
  readonly expected: number;
  readonly bars: readonly {
    readonly at: number;
    readonly value: number;
    readonly changed: boolean;
  }[];
  /** The first and last hour of the change. */
  readonly range: readonly [first: number, last: number];
} {
  const last = values.length - 1;
  const length = Math.max(1, hours);
  const first = Math.max(0, last - length + 1);
  return {
    expected: expected / length,
    bars: values.map((value, index) => ({
      at: from + index * HOUR_MS,
      value,
      changed: index >= first,
    })),
    range: [first, last],
  };
}
