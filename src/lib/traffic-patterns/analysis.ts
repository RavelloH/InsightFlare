import { zonedParts } from "@/lib/analytics/time-zone";

import type { TrafficPatternsCell } from "./report";

export type TrafficMetric = "views" | "sessions";

/** Below this two halves of a period do not agree well enough to conclude. */
const REPEATS = 0.7;
const MIN_DAYS = 14;
const MIN_TOTAL = 100;
const BUSY_HOURS = 4;
/** The recent days that say what is usual. */
export const BASELINE_DAYS = 56;

export interface DayValues {
  /** Local days since 1970-01-01. */
  readonly day: number;
  readonly hours: readonly number[];
  readonly total: number;
}

/** The local day of an instant, as counted by the report cells. */
export function localDay(timestampMs: number, timeZone: string): number {
  const parts = zonedParts(timestampMs, timeZone);
  return Math.floor(
    Date.UTC(parts.year, parts.month - 1, parts.day) / 86_400_000,
  );
}

/** Monday is 0. Day 0 was a Thursday. */
export const weekdayOf = (day: number) => (day + 3) % 7;
const weekOf = (day: number) => Math.floor((day + 3) / 7);
export const isWeekend = (day: number) => weekdayOf(day) >= 5;

/** The days of `[from, to]` that have fully passed. */
export function completeDays(
  fromMs: number,
  toMs: number,
  nowMs: number,
  timeZone: string,
): { first: number; end: number } {
  return {
    first: localDay(fromMs - 1, timeZone) + 1,
    end: localDay(Math.min(toMs + 1, nowMs), timeZone),
  };
}

/** As `completeDays`, for days that run by any zone from UTC-12 to UTC+14. */
export function completeVisitorDays(
  fromMs: number,
  toMs: number,
  nowMs: number,
): { first: number; end: number } {
  return {
    first: Math.ceil((fromMs + 14 * 3_600_000) / 86_400_000),
    end: Math.floor((Math.min(toMs + 1, nowMs) - 12 * 3_600_000) / 86_400_000),
  };
}

/**
 * Every day of `[first, end)`, with zeros where nothing was recorded. Days
 * before the first recorded one are left out: a new site was not yet quiet.
 */
export function daySeries(
  cells: readonly TrafficPatternsCell[],
  metric: TrafficMetric,
  first: number,
  end: number,
): DayValues[] {
  const column = metric === "views" ? 1 : 2;
  const byDay = new Map<number, number[]>();
  let earliest = Number.POSITIVE_INFINITY;
  for (const cell of cells) {
    const day = Math.floor(cell[0] / 24);
    earliest = Math.min(earliest, day);
    let hours = byDay.get(day);
    if (!hours) byDay.set(day, (hours = new Array<number>(24).fill(0)));
    hours[cell[0] % 24]! += cell[column];
  }
  const series: DayValues[] = [];
  for (let day = Math.max(first, earliest); day < end; day += 1) {
    const hours = byDay.get(day) ?? new Array<number>(24).fill(0);
    series.push({ day, hours, total: sum(hours) });
  }
  return series;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

const mean = (values: readonly number[]) =>
  values.length ? sum(values) / values.length : 0;

export function quantile(values: readonly number[], q: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (at - low);
}

function correlation(a: readonly number[], b: readonly number[]): number {
  const meanA = mean(a);
  const meanB = mean(b);
  let product = 0;
  let squareA = 0;
  let squareB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const x = a[index]! - meanA;
    const y = b[index]! - meanB;
    product += x * y;
    squareA += x * x;
    squareB += y * y;
  }
  return squareA && squareB ? product / Math.sqrt(squareA * squareB) : 0;
}

function hourMeans(days: readonly DayValues[]): number[] {
  return Array.from({ length: 24 }, (_, hour) =>
    mean(days.map((day) => day.hours[hour]!)),
  );
}

/** Mean per weekday and hour, Monday first, as 168 slots. */
function weekMeans(days: readonly DayValues[]): number[] {
  return Array.from({ length: 7 }, (_, weekday) =>
    hourMeans(days.filter((day) => weekdayOf(day.day) === weekday)),
  ).flat();
}

export interface HourWindow {
  readonly start: number;
  readonly hours: number;
  /** Of all traffic; an even spread would give `hours / 24`. */
  readonly share: number;
}

function extremeWindows(profile: readonly number[]): {
  busiest: HourWindow;
  quietest: HourWindow;
} {
  const total = sum(profile);
  const windows = profile.map((_, start) => ({
    start,
    hours: BUSY_HOURS,
    share: total
      ? sum(
          Array.from(
            { length: BUSY_HOURS },
            (_, offset) => profile[(start + offset) % 24]!,
          ),
        ) / total
      : 0,
  }));
  return {
    busiest: windows.reduce((a, b) => (b.share > a.share ? b : a)),
    quietest: windows.reduce((a, b) => (b.share < a.share ? b : a)),
  };
}

/** How much can be concluded from the period. */
export type PatternTier = "weekly" | "daily" | "none" | "insufficient";

export interface WeekendComparison {
  readonly weekday: number;
  readonly weekend: number;
  /** Null when the difference is small or does not hold in both halves. */
  readonly higher: "weekday" | "weekend" | null;
}

export interface TrafficProfile {
  readonly tier: PatternTier;
  readonly days: number;
  readonly total: number;
  /** Mean per slot, `[weekday * 24 + hour]`. */
  readonly grid: readonly number[];
  readonly hours: readonly number[];
  readonly busiest: HourWindow;
  readonly quietest: HourWindow;
  readonly busiestSlot: number;
  readonly weekend: WeekendComparison;
  readonly burst: {
    readonly days: number;
    readonly share: number;
    readonly top: DayValues | null;
  };
}

function compareWeekend(days: readonly DayValues[]) {
  const totals = (weekend: boolean) =>
    mean(
      days.filter((day) => isWeekend(day.day) === weekend).map((d) => d.total),
    );
  return { weekday: totals(false), weekend: totals(true) };
}

export function trafficProfile(series: readonly DayValues[]): TrafficProfile {
  const total = sum(series.map((day) => day.total));
  const halves = [0, 1].map((parity) =>
    series.filter((day) => weekOf(day.day) % 2 === parity),
  );
  const [even, odd] = halves as [DayValues[], DayValues[]];
  const grid = weekMeans(series);
  const hours = hourMeans(series);
  const tier: PatternTier =
    series.length < MIN_DAYS || total < MIN_TOTAL
      ? "insufficient"
      : correlation(weekMeans(even), weekMeans(odd)) >= REPEATS
        ? "weekly"
        : correlation(hourMeans(even), hourMeans(odd)) >= REPEATS
          ? "daily"
          : "none";

  const weekend = compareWeekend(series);
  const direction = Math.sign(weekend.weekend - weekend.weekday);
  const holds =
    tier !== "insufficient" &&
    Math.abs(weekend.weekend - weekend.weekday) >=
      0.1 * Math.max(weekend.weekend, weekend.weekday) &&
    halves.every((half) => {
      const part = compareWeekend(half);
      return Math.sign(part.weekend - part.weekday) === direction;
    });

  const ranked = [...series].sort((a, b) => b.total - a.total);
  const burstDays = Math.max(1, Math.round(series.length * 0.05));
  return {
    tier,
    days: series.length,
    total,
    grid,
    hours,
    ...extremeWindows(hours),
    busiestSlot: grid.indexOf(Math.max(...grid)),
    weekend: {
      ...weekend,
      higher: holds ? (direction > 0 ? "weekend" : "weekday") : null,
    },
    burst: {
      days: burstDays,
      share: total
        ? sum(ranked.slice(0, burstDays).map((d) => d.total)) / total
        : 0,
      top: total ? ranked[0]! : null,
    },
  };
}

export interface TypicalHour {
  readonly middle: number;
  /** Null where the site is too quiet for a range to mean anything. */
  readonly low: number | null;
  readonly high: number | null;
}

/** What a weekday, or a weekend day, usually looks like. */
export function typicalDay(
  baseline: readonly DayValues[],
  weekend: boolean,
): TypicalHour[] | null {
  const days = baseline.filter((day) => isWeekend(day.day) === weekend);
  if (days.length < 4) return null;
  const values = Array.from({ length: 24 }, (_, hour) =>
    days.map((day) => day.hours[hour]!),
  );
  const medians = values.map((hour) => quantile(hour, 0.5));
  // With mostly empty hours the median is flat zero; show the mean alone.
  const sparse = medians.filter((value) => value === 0).length > 12;
  return values.map((hour, index) =>
    sparse
      ? { middle: mean(hour), low: null, high: null }
      : {
          middle: medians[index]!,
          low: quantile(hour, 0.25),
          high: quantile(hour, 0.75),
        },
  );
}

export interface TodayComparison {
  readonly value: number;
  /** The middle half of recent days of this kind. */
  readonly low: number;
  readonly high: number;
  readonly level: "higher" | "usual" | "lower";
}

/** Today up to the last full hour, against the same hours of recent days. */
export function compareToday(
  baseline: readonly DayValues[],
  today: DayValues,
  fullHours: number,
): TodayComparison | null {
  const days = baseline.filter(
    (day) => isWeekend(day.day) === isWeekend(today.day),
  );
  if (days.length < 4 || fullHours < 1) return null;
  const upTo = (day: DayValues) => sum(day.hours.slice(0, fullHours));
  const earlier = days.map(upTo);
  if (quantile(earlier, 0.5) === 0) return null;
  const value = upTo(today);
  const low = quantile(earlier, 0.25);
  const high = quantile(earlier, 0.75);
  return {
    value,
    low,
    high,
    level: value > high ? "higher" : value < low ? "lower" : "usual",
  };
}
