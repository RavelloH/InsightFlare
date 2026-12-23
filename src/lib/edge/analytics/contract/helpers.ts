import {
  createUtcOffsetReader,
  zonedIntervalBuckets,
} from "@/lib/analytics/calendar-buckets";
import { isValidTimeZone, normalizeTimeZone } from "@/lib/analytics/time-zone";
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
export const createCalendarUtcOffsetReader: (
  zone: ReportingTimeZone,
) => (ms: number) => number = createUtcOffsetReader;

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
  const { buckets: periods, truncated } = zonedIntervalBuckets({
    fromMs: input.range.startMs,
    toMs: input.range.endExclusiveMs,
    interval: input.granularity,
    timeZone: input.reportingTimeZone,
    maxBuckets,
  });
  const buckets = periods.map(
    ({ startMs, endExclusiveMs }, index): CalendarBucket => ({
      index,
      startMs: epoch(startMs),
      endExclusiveMs: epoch(endExclusiveMs),
    }),
  );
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
