/** The course of a metric that a message was sent with. */
export interface NotificationChart {
  readonly kind: "bars" | "lines";
  readonly metric: string;
  readonly interval: "hour" | "day" | "week" | "month";
  /** That of whoever reads it, unless the rule has one. */
  readonly timeZone?: string;
  /** When each value starts, in seconds. */
  readonly times: readonly number[];
  /** Null when nothing is known, which is not zero. */
  readonly values: readonly (number | null)[];
  /** The period it is compared with, value for value. */
  readonly previous?: readonly (number | null)[];
  /** A height that the values are measured against. */
  readonly level?: number;
  /** Places of the values that the message is about. */
  readonly marks?: readonly number[];
  /** First and last place of a time that stands out, even without values. */
  readonly range?: readonly [number, number];
  /** Totals only grow, so they start at their first value instead of zero. */
  readonly total?: true;
}

/** Longer ones are neither stored nor drawn. */
export const MAX_CHART_VALUES = 100;

const INTERVALS: readonly unknown[] = ["hour", "day", "week", "month"];

const isValues = (value: unknown, length: number): boolean =>
  Array.isArray(value) &&
  value.length === length &&
  value.every((item) => item === null || Number.isFinite(item));

const isPlaces = (value: unknown, length: number): boolean =>
  Array.isArray(value) &&
  value.every((at) => Number.isInteger(at) && at >= 0 && at < length);

/** The chart of a stored message, which older messages do not have. */
export function notificationChartOf(value: unknown): NotificationChart | null {
  if (!value || typeof value !== "object") return null;
  const chart = value as NotificationChart;
  const length = Array.isArray(chart.values) ? chart.values.length : 0;
  const { kind, timeZone, previous, level, marks, range } = chart;
  return length > 1 &&
    length <= MAX_CHART_VALUES &&
    (kind === "bars" || kind === "lines") &&
    INTERVALS.includes(chart.interval) &&
    (timeZone === undefined || typeof timeZone === "string") &&
    isValues(chart.values, length) &&
    isValues(chart.times, length) &&
    (previous === undefined || isValues(previous, length)) &&
    (level === undefined || Number.isFinite(level)) &&
    (marks === undefined || isPlaces(marks, length)) &&
    (range === undefined || (isPlaces(range, length) && range.length === 2))
    ? chart
    : null;
}
