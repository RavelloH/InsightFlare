import {
  addZonedInterval,
  isValidTimeZone,
  normalizeTimeZone,
  startOfZonedInterval,
} from "@/lib/analytics/time-zone";
import {
  FILTER_DOCUMENT_VERSION,
  type FilterDocument,
} from "@/lib/filter-contract/filters";

import type {
  CalendarBucket,
  CalendarBucketPlan,
  CalendarGranularity,
  EpochMs,
  QueryTime,
  QueryWindow,
  ReportingTimeZone,
  TimeRange,
} from "./types";
const UTC = "UTC" as ReportingTimeZone;
function epoch(value: number): EpochMs {
  return value as EpochMs;
}
export function createTimeRange(
  startMs: number,
  endExclusiveMs: number,
): TimeRange {
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endExclusiveMs)) {
    throw new RangeError(
      "Time range boundaries must be safe integer epoch milliseconds",
    );
  }
  if (endExclusiveMs <= startMs) {
    throw new RangeError("Time range must be non-empty and half-open");
  }
  return { startMs: epoch(startMs), endExclusiveMs: epoch(endExclusiveMs) };
}
export function createQueryTime(
  startMs: number,
  endExclusiveMs: number,
  reportingTimeZone: string | null | undefined,
  capturedAtMs: number,
): QueryTime {
  if (!Number.isSafeInteger(capturedAtMs)) {
    throw new RangeError(
      "Query capture time must be a safe integer epoch millisecond",
    );
  }
  return {
    range: createTimeRange(startMs, endExclusiveMs),
    reportingTimeZone: normalizeReportingTimeZone(reportingTimeZone),
    capturedAtMs: epoch(capturedAtMs),
  };
}
export function queryWindowToTime(window: QueryWindow): QueryTime {
  return {
    range: {
      startMs: window.startMs as QueryTime["range"]["startMs"],
      endExclusiveMs:
        window.endExclusiveMs as QueryTime["range"]["endExclusiveMs"],
    },
    reportingTimeZone: window.timeZone as QueryTime["reportingTimeZone"],
    capturedAtMs: window.nowMs as QueryTime["capturedAtMs"],
    ...(window.paginationBinding
      ? { paginationBinding: window.paginationBinding }
      : {}),
  };
}
export function inclusiveRangeToExclusive(
  startMs: number,
  endMs: number,
): TimeRange {
  if (!Number.isSafeInteger(endMs) || endMs === Number.MAX_SAFE_INTEGER) {
    throw new RangeError("Inclusive range end cannot be incremented safely");
  }
  return createTimeRange(startMs, endMs + 1);
}
export function exclusiveRangeToInclusive(range: TimeRange): {
  readonly startMs: number;
  readonly endMs: number;
} {
  return { startMs: range.startMs, endMs: range.endExclusiveMs - 1 };
}
export function normalizeReportingTimeZone(
  value: string | null | undefined,
  fallback = "UTC",
): ReportingTimeZone {
  const normalized = normalizeTimeZone(value);
  if (normalized) return normalized as ReportingTimeZone;
  const fallbackNormalized = normalizeTimeZone(fallback);
  return (fallbackNormalized || UTC) as ReportingTimeZone;
}
export function isReportingTimeZone(value: string): value is ReportingTimeZone {
  return isValidTimeZone(value);
}
export function previousComparableRange(range: TimeRange): TimeRange {
  const duration = range.endExclusiveMs - range.startMs;
  return createTimeRange(range.startMs - duration, range.startMs);
}
export function previousComparableWindow(window: QueryWindow): QueryWindow {
  const range = previousComparableRange(
    createTimeRange(window.startMs, window.endExclusiveMs),
  );
  return {
    startMs: range.startMs,
    endExclusiveMs: range.endExclusiveMs,
    nowMs: window.nowMs,
    timeZone: window.timeZone,
    ...(window.paginationBinding
      ? { paginationBinding: window.paginationBinding }
      : {}),
  };
}
export function percentChange(
  current: number,
  previous: number,
): number | null {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0)
    return null;
  return ((current - previous) / previous) * 100;
}
export const EMPTY_FILTER_DOCUMENT: FilterDocument = Object.freeze({
  version: FILTER_DOCUMENT_VERSION,
  root: null,
});
export function hasFilters(
  filters: FilterDocument | null | undefined,
): boolean {
  return Boolean(filters?.root);
}
/** Read the exact historical offset at a real instant. The same offset
 * defines reporting-hour boundaries and describes the two sides of a fold. */
export function createCalendarUtcOffsetReader(zone: ReportingTimeZone) {
  // Use the offset at a real instant, not the inverse of a wall-clock time.
  // The inverse is ambiguous in a fold and may not exist in a gap.
  const formatter =
    zone === UTC
      ? null
      : new Intl.DateTimeFormat("en-US", {
          timeZone: zone,
          timeZoneName: "longOffset",
        });
  return (ms: number): number => {
    if (!formatter) return 0;
    const name = formatter
      .formatToParts(ms)
      .find(({ type }) => type === "timeZoneName")?.value;
    if (name === "GMT") return 0;
    // ICU includes seconds for historical offsets when they are not whole
    // minutes. Rounding them would move sub-day boundaries on the UTC axis.
    const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(name ?? "");
    if (!match) throw new RangeError("Unable to read calendar bucket offset");
    const [, sign, hours, minutes, seconds] = match;
    return (
      (sign === "-" ? -1 : 1) *
      (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds ?? 0))
    );
  };
}
function subDayBucketClock(widthMs: number, zone: ReportingTimeZone) {
  const offsetAtSeconds = createCalendarUtcOffsetReader(zone);
  const offsetAt = (ms: number) => offsetAtSeconds(ms) * 1000;
  const floorAtOffset = (ms: number, offset: number) =>
    Math.floor((ms + offset) / widthMs) * widthMs - offset;

  // Each bracket is at most an hour, shorter than the separation between
  // IANA offset transitions. Find the real boundary even for non-hour shifts.
  const firstChange = (lo: number, hi: number, previousOffset: number) => {
    while (hi - lo > 1) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (offsetAt(mid) === previousOffset) lo = mid;
      else hi = mid;
    }
    return hi;
  };
  return {
    start(ms: number) {
      const offset = offsetAt(ms);
      const floor = floorAtOffset(ms, offset);
      const prior = offsetAt(floor);
      return prior === offset ? floor : firstChange(floor, ms, prior);
    },
    next(ms: number) {
      const offset = offsetAt(ms);
      const next = floorAtOffset(ms, offset) + widthMs;
      return offsetAt(next) === offset ? next : firstChange(ms, next, offset);
    },
  };
}

export function buildCalendarBucketPlan(input: {
  readonly range: TimeRange;
  readonly granularity: CalendarGranularity;
  readonly reportingTimeZone: ReportingTimeZone;
  readonly maxBuckets?: number;
}): CalendarBucketPlan {
  const maxBuckets = input.maxBuckets ?? 2000;
  if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1) {
    throw new RangeError("maxBuckets must be a positive integer");
  }
  const buckets: CalendarBucket[] = [];
  const subDay =
    input.granularity === "minute" || input.granularity === "hour"
      ? subDayBucketClock(
          input.granularity === "minute" ? 60_000 : 3_600_000,
          input.reportingTimeZone,
        )
      : null;
  let cursor = subDay
    ? subDay.start(input.range.startMs)
    : startOfZonedInterval(
        input.range.startMs,
        input.granularity,
        input.reportingTimeZone,
      );
  let truncated = false;
  while (cursor < input.range.endExclusiveMs) {
    if (buckets.length >= maxBuckets) {
      truncated = true;
      break;
    }
    const next = subDay
      ? subDay.next(cursor)
      : addZonedInterval(cursor, input.granularity, input.reportingTimeZone);
    if (!Number.isFinite(next) || next <= cursor) {
      throw new RangeError("Unable to advance calendar bucket");
    }
    buckets.push({
      index: buckets.length,
      startMs: epoch(cursor),
      endExclusiveMs: epoch(next),
    });
    cursor = next;
  }
  const hourAligned = buckets.every(
    (bucket) =>
      bucket.startMs % 3_600_000 === 0 &&
      bucket.endExclusiveMs % 3_600_000 === 0,
  );
  return {
    granularity: input.granularity,
    reportingTimeZone: input.reportingTimeZone,
    buckets,
    hourAligned,
    truncated,
  };
}
