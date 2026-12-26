import type { InsightItem } from "./api";
import type { InsightSignal } from "./detect";
import type { InsightSeries } from "./lifecycle";
import { isInsightShare } from "./text";

const WINDOW_DAYS = { day: 1, week: 7, month: 28 } as const;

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
  const days = isInsightShare(metric) || metric === "duration" ? 1 : length;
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
