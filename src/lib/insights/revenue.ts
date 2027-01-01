import type { InsightDay } from "./day-summary";
import {
  type InsightDirection,
  type InsightSignal,
  MIN_INSIGHT_DAYS,
  testCounts,
  weekdayOf,
} from "./detect";
import type { InsightChangeKind, InsightRecord } from "./lifecycle";
import { fitBaseline } from "./statistics";

const WEEK = 7;
const LONG_BASELINE_DAYS = 56;
const SHORT_BASELINE_DAYS = 28;
/** Fewer orders than this, had or usual, say too little. */
const LEAST_ORDERS = 5;
/** Days without being found after which it is looked at whether it is over. */
const QUIET_DAYS = 7;
/** Found again this soon is still the same matter. */
const RETURN_DAYS = 14;

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

/** The amount of one day in minor units; null when it was not counted. */
export function revenueOfDay(day: InsightDay, currency: string): number | null {
  return day.revenue ? (day.revenue[currency]?.[1] ?? 0) : null;
}

/** The last days in a row that revenue was counted for. */
function countedDays(days: readonly InsightDay[]): readonly InsightDay[] {
  let start = days.length;
  while (start > 0 && days[start - 1]!.revenue) start -= 1;
  return days.slice(start);
}

/** What the last `size` days usually count, as testCounts expects it. */
function usualOf(
  values: readonly number[],
  weekdays: readonly number[],
  baselineDays: number,
  size: number,
): number {
  const { level, weekday } = fitBaseline(
    values.slice(-baselineDays - size, -size),
    weekdays.slice(-baselineDays - size, -size),
  );
  return sum(weekdays.slice(-size).map((day) => level * weekday[day]!));
}

export interface RevenueChange {
  readonly direction: InsightDirection;
  readonly signal: InsightSignal;
  /** Only sums of 7 days were unusual. */
  readonly weekly: boolean;
}

/**
 * Unusual revenue of one currency on the last day or in the last week. Amounts
 * are counted in orders of the usual value, so that they can be tested like
 * other counts.
 */
export function findRevenueChange(
  days: readonly InsightDay[],
  currency: string,
): RevenueChange | null {
  const counted = countedDays(days);
  // The weeks before a shop opened are not what is usual for it.
  const first = counted.findIndex((day) => day.revenue![currency]);
  const recorded = first < 0 ? [] : counted.slice(first);
  if (recorded.length < MIN_INSIGHT_DAYS) return null;
  const baselineDays =
    recorded.length >= LONG_BASELINE_DAYS + WEEK
      ? LONG_BASELINE_DAYS
      : SHORT_BASELINE_DAYS;
  const window = recorded.slice(-baselineDays - WEEK);
  const orders = window.map((day) => day.revenue![currency]?.[0] ?? 0);
  const amounts = window.map((day) => revenueOfDay(day, currency)!);
  const usualOrders = sum(orders.slice(0, -WEEK));
  const usualAmount = sum(amounts.slice(0, -WEEK));
  if (usualOrders === 0 || usualAmount <= 0) return null;
  const orderValue = usualAmount / usualOrders;

  const weekdays = window.map(({ day }) => weekdayOf(day));
  const hits = testCounts(
    amounts.map((amount) => Math.round(amount / orderValue)),
    weekdays,
    baselineDays,
    0,
  );
  for (const length of ["day", "week"] as const) {
    const hit = hits.find((each) => each.window === length);
    // After a long pause nothing is usual, so there is nothing to compare with.
    if (!hit || hit.expected <= 0) continue;
    const size = length === "day" ? 1 : WEEK;
    const value = sum(amounts.slice(-size));
    const had = sum(orders.slice(-size));
    if (Math.max(had, hit.expected) < LEAST_ORDERS) continue;
    const expected = hit.expected * orderValue;
    return {
      direction: value > expected ? "up" : "down",
      weekly: length === "week",
      signal: {
        metric: "revenue",
        name: currency,
        window: length,
        value,
        expected,
        change: (value - expected) / Math.max(expected, 1),
        strong: hit.score < 0.0002,
        orders: {
          value: had,
          expected: hit.expected,
          usual: usualOf(orders, weekdays, baselineDays, size),
        },
      },
    };
  }
  return null;
}

/** Whether more of the change comes from the number of orders than their value. */
export function isMostlyOrders({
  value,
  expected,
  orders,
}: InsightSignal): boolean {
  if (!orders?.usual || orders.value === 0) return true;
  const count = orders.value / orders.usual;
  const each = value / orders.value / (expected / orders.expected);
  return Math.abs(Math.log(count)) >= Math.abs(Math.log(each));
}

const dailyMean = (days: readonly InsightDay[], currency: string) =>
  sum(days.map((day) => revenueOfDay(day, currency) ?? 0)) /
  Math.max(days.length, 1);

/** Whether the last week is still at least half as far off as the change was. */
function isStillThere(
  days: readonly InsightDay[],
  record: InsightRecord,
): boolean {
  const { name, value, expected, window } = record.signals[0]!;
  const before = countedDays(days).filter(
    ({ day }) =>
      day >= record.startDay - SHORT_BASELINE_DAYS && day < record.startDay,
  );
  if (before.length < WEEK) return true;
  const change = dailyMean(days.slice(-WEEK), name) - dailyMean(before, name);
  const size = (value - expected) / (window === "week" ? WEEK : 1);
  return change / size >= 0.5;
}

/**
 * Follows the revenue up to the last day of `days`, one card for each currency
 * and direction.
 */
export function followRevenue(input: {
  readonly days: readonly InsightDay[];
  readonly insights: InsightRecord[];
  readonly createId: () => string;
  readonly log: (
    record: InsightRecord,
    kind: InsightChangeKind,
    lead?: InsightSignal,
  ) => void;
}): void {
  const { days, insights, createId, log } = input;
  const today = days.at(-1)!.day;
  const records = insights.filter(({ family }) => family === "revenue");
  const currencies = new Set(
    days.flatMap((day) => Object.keys(day.revenue ?? {})),
  );

  for (const currency of [...currencies].sort()) {
    const found = findRevenueChange(days, currency);
    if (!found) continue;
    const { direction, signal, weekly } = found;
    const same = records.filter(({ signals }) => signals[0]!.name === currency);
    // Coming back from a rise is not a loss.
    if (
      weekly &&
      direction === "down" &&
      same.some(
        (record) => record.direction === "up" && record.lastDay > today - 35,
      )
    )
      continue;
    const alike = same.filter((record) => record.direction === direction);
    const known =
      alike.find(({ status }) => status === "open") ??
      alike.find(
        ({ status, lastDay }) =>
          status === "recovered" && today - lastDay <= RETURN_DAYS,
      );
    const size = Math.abs(signal.change);
    const important =
      signal.strong && (signal.change >= 1 || signal.change <= -0.5);
    if (!known) {
      const record: InsightRecord = {
        id: createId(),
        family: "revenue",
        direction,
        status: "open",
        important,
        startDay: today,
        lastDay: today,
        signals: [{ ...signal, day: today }],
        peak: size,
        automated: false,
        weekly,
        rebased: false,
        handling: null,
        handledPeak: null,
      };
      insights.push(record);
      records.push(record);
      log(record, "new", signal);
      continue;
    }
    if (known.handling && size >= 2 * (known.handledPeak ?? known.peak)) {
      known.handling = null;
      known.handledPeak = null;
      log(known, "bigger", signal);
    } else if (known.status !== "open") log(known, "returned", signal);
    if (size > known.peak) known.signals = [{ ...signal, day: today }];
    known.status = "open";
    known.important ||= important;
    known.weekly &&= weekly;
    known.lastDay = Math.max(known.lastDay, today);
    known.peak = Math.max(known.peak, size);
  }

  for (const record of records) {
    if (record.status !== "open" || today - record.lastDay < QUIET_DAYS)
      continue;
    record.status = isStillThere(days, record) ? "level" : "recovered";
    log(record, record.status);
  }
}
