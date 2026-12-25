import {
  addCalendarDays,
  addCalendarMonths,
  addZonedInterval,
  startOfZonedDay,
  startOfZonedMonth,
  startOfZonedWeek,
  type ZonedInterval,
  zonedParts,
  zonedTimeToUtcMs,
} from "@/lib/analytics/time-zone";
import type {
  AbsoluteTimeRangeDto,
  AnalyticsTimeRangeInputDto,
  ComparisonDatasetTimeRangeDto,
} from "@/lib/api-v1/contract/dto/analytics";
import { isReportingTimeZone } from "@/lib/edge/analytics/contract/helpers";
export interface ResolvedApiV1TimeRange extends AbsoluteTimeRangeDto {
  readonly timeZone: string;
}
export interface ResolvedApiV1ComparisonTimeRanges {
  readonly a: ResolvedApiV1TimeRange;
  readonly b: ResolvedApiV1TimeRange;
}
function calendarShift(timestampMs: number, timeZone: string, months: number) {
  const parts = zonedParts(timestampMs, timeZone);
  const shifted = addCalendarMonths(parts, months);
  return zonedTimeToUtcMs(timeZone, {
    ...parts,
    ...shifted,
  });
}
function dayShift(timestampMs: number, timeZone: string, days: number): number {
  const parts = addCalendarDays(zonedParts(timestampMs, timeZone), days);
  return zonedTimeToUtcMs(timeZone, {
    ...parts,
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: 0,
  });
}
/** Resolve a typed absolute/preset input using one captured clock value. */
export function resolveApiV1TimeRange(
  input: AnalyticsTimeRangeInputDto,
  capturedAtMs: number,
): ResolvedApiV1TimeRange | null {
  const timeZone = input.timeZone ?? "UTC";
  if (!isReportingTimeZone(timeZone)) return null;
  if (input.kind === "absolute") {
    const fromMs = Date.parse(input.from);
    const toMs = Date.parse(input.to);
    if (
      !Number.isSafeInteger(fromMs) ||
      !Number.isSafeInteger(toMs) ||
      toMs <= fromMs
    )
      return null;
    return {
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      timeZone,
    };
  }

  const today = startOfZonedDay(capturedAtMs, timeZone);
  let from = today;
  let to = capturedAtMs;
  switch (input.preset) {
    case "today":
      break;
    case "yesterday":
      from = startOfZonedDay(today - 1, timeZone);
      to = today;
      break;
    case "last_7_days":
      from = dayShift(today, timeZone, -6);
      break;
    case "last_30_days":
      from = dayShift(today, timeZone, -29);
      break;
    case "this_week":
      from = startOfZonedWeek(capturedAtMs, timeZone);
      break;
    case "last_week":
      from = startOfZonedWeek(capturedAtMs, timeZone);
      to = from;
      from = startOfZonedWeek(dayShift(from, timeZone, -1), timeZone);
      break;
    case "this_month":
      from = startOfZonedMonth(capturedAtMs, timeZone);
      break;
    case "last_month":
      from = startOfZonedMonth(capturedAtMs, timeZone);
      to = from;
      from = startOfZonedMonth(calendarShift(from, timeZone, -1), timeZone);
      break;
  }
  if (to <= from) return null;
  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    timeZone,
  };
}
/**
 * Resolve an explicit comparison under one top-level reporting timezone.
 * Dataset ranges omit timezone by contract, preventing mismatched calendar
 * boundaries for preset inputs.
 */
export function resolveApiV1ComparisonDatasetTimeRange(
  input: ComparisonDatasetTimeRangeDto,
  timeZone: string,
  capturedAtMs: number,
): ResolvedApiV1TimeRange | null {
  if (input.kind === "absolute") {
    return resolveApiV1TimeRange(
      { kind: "absolute", from: input.from, to: input.to, timeZone },
      capturedAtMs,
    );
  }
  return resolveApiV1TimeRange(
    { kind: "preset", preset: input.preset, timeZone },
    capturedAtMs,
  );
}
function calendarDayDifference(
  start: {
    readonly year: number;
    readonly month: number;
    readonly day: number;
  },
  end: { readonly year: number; readonly month: number; readonly day: number },
): number {
  return Math.round(
    (Date.UTC(end.year, end.month - 1, end.day) -
      Date.UTC(start.year, start.month - 1, start.day)) /
      86_400_000,
  );
}
function hasSameWallClockTime(
  start: ReturnType<typeof zonedParts>,
  end: ReturnType<typeof zonedParts>,
): boolean {
  return (
    start.hour === end.hour &&
    start.minute === end.minute &&
    start.second === end.second &&
    start.millisecond === end.millisecond
  );
}
/**
 * Derive the immediately preceding comparison interval.
 *
 * By default (summary-only, breakdown, or sub-day `minute`/`hour` trends),
 * preserves the released API v1 contract of an equal-length immediately
 * preceding period (`startMs - durationMs`). When a calendar trend
 * `granularity` (`day`, `week`, `month`) is requested, aligns boundary-anchored
 * ranges on local calendar boundaries in `current.timeZone` so bucket counts
 * stay aligned across DST transitions and calendar months.
 */
export function resolveApiV1PreviousPeriod(
  current: ResolvedApiV1TimeRange,
  granularity?: ZonedInterval,
): ResolvedApiV1ComparisonTimeRanges | null {
  if (!isReportingTimeZone(current.timeZone)) return null;
  const startMs = Date.parse(current.from);
  const endMs = Date.parse(current.to);
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs))
    return null;
  const durationMs = endMs - startMs;
  if (durationMs <= 0) return null;

  const { timeZone } = current;
  let previousStartMs = startMs - durationMs;

  if (
    granularity === "day" ||
    granularity === "week" ||
    granularity === "month"
  ) {
    const startParts = zonedParts(startMs, timeZone);
    const endParts = zonedParts(endMs, timeZone);
    const startDayStart = startOfZonedDay(startMs, timeZone);
    const endDayStart = startOfZonedDay(endMs, timeZone);
    const isStartDayBoundary = startMs === startDayStart;
    const isEndDayBoundary = endMs === endDayStart;
    const dayDiff = calendarDayDifference(startParts, endParts);

    if (granularity === "month") {
      const startMonthStart = startOfZonedMonth(startMs, timeZone);
      const endMonthStart = startOfZonedMonth(endMs, timeZone);
      const isStartMonthBoundary = startMs === startMonthStart;
      const isEndMonthBoundary = endMs === endMonthStart;
      const startMonthParts = zonedParts(startMonthStart, timeZone);
      const endMonthParts = zonedParts(endMonthStart, timeZone);
      const monthDiff =
        (endMonthParts.year - startMonthParts.year) * 12 +
        (endMonthParts.month - startMonthParts.month);
      if (isStartMonthBoundary && isEndMonthBoundary && monthDiff >= 1) {
        previousStartMs = addZonedInterval(
          startMs,
          "month",
          timeZone,
          -monthDiff,
        );
      } else if (
        isStartMonthBoundary &&
        !isEndMonthBoundary &&
        monthDiff >= 0
      ) {
        const prevFullStart =
          monthDiff === 0
            ? startMs
            : addZonedInterval(startMs, "month", timeZone, -monthDiff);
        const prevLeadingMonthStart = addZonedInterval(
          startMs,
          "month",
          timeZone,
          -(monthDiff + 1),
        );
        const elapsedInEndMonth = endMs - endMonthStart;
        previousStartMs = Math.max(
          prevLeadingMonthStart,
          prevFullStart - elapsedInEndMonth,
        );
      }
    } else if (granularity === "week") {
      const startWeekStart = startOfZonedWeek(startMs, timeZone);
      const endWeekStart = startOfZonedWeek(endMs, timeZone);
      const isStartWeekBoundary = startMs === startWeekStart;
      const isEndWeekBoundary = endMs === endWeekStart;
      const weekDiff = Math.round(
        calendarDayDifference(
          zonedParts(startWeekStart, timeZone),
          zonedParts(endWeekStart, timeZone),
        ) / 7,
      );
      if (isStartWeekBoundary && isEndWeekBoundary && weekDiff >= 1) {
        previousStartMs = addZonedInterval(
          startMs,
          "week",
          timeZone,
          -weekDiff,
        );
      } else if (isStartWeekBoundary && !isEndWeekBoundary && weekDiff >= 0) {
        const prevFullStart =
          weekDiff === 0
            ? startMs
            : addZonedInterval(startMs, "week", timeZone, -weekDiff);
        const prevLeadingWeekStart = addZonedInterval(
          startMs,
          "week",
          timeZone,
          -(weekDiff + 1),
        );
        const elapsedInEndWeek = endMs - endWeekStart;
        previousStartMs = Math.max(
          prevLeadingWeekStart,
          prevFullStart - elapsedInEndWeek,
        );
      } else if (
        isStartDayBoundary &&
        isEndDayBoundary &&
        dayDiff >= 1 &&
        dayDiff % 7 === 0
      ) {
        previousStartMs = addZonedInterval(startMs, "day", timeZone, -dayDiff);
      }
    } else {
      // granularity === "day"
      if (isStartDayBoundary && isEndDayBoundary && dayDiff >= 1) {
        previousStartMs = addZonedInterval(startMs, "day", timeZone, -dayDiff);
      } else if (isStartDayBoundary && !isEndDayBoundary && dayDiff >= 0) {
        const prevFullStart =
          dayDiff === 0
            ? startMs
            : addZonedInterval(startMs, "day", timeZone, -dayDiff);
        const prevLeadingDayStart = addZonedInterval(
          startMs,
          "day",
          timeZone,
          -(dayDiff + 1),
        );
        const elapsedInEndDay = endMs - endDayStart;
        previousStartMs = Math.max(
          prevLeadingDayStart,
          prevFullStart - elapsedInEndDay,
        );
      } else if (
        !isStartDayBoundary &&
        dayDiff >= 1 &&
        hasSameWallClockTime(startParts, endParts)
      ) {
        previousStartMs = addZonedInterval(startMs, "day", timeZone, -dayDiff);
      }
    }
  }

  if (
    !Number.isSafeInteger(previousStartMs) ||
    previousStartMs < 0 ||
    previousStartMs >= startMs
  ) {
    return null;
  }
  return {
    a: current,
    b: {
      from: new Date(previousStartMs).toISOString(),
      to: new Date(startMs).toISOString(),
      timeZone,
    },
  };
}
