import {
  addZonedInterval,
  startOfZonedInterval,
  type ZonedInterval,
} from "./time-zone";

export interface ZonedBucket {
  readonly startMs: number;
  readonly endExclusiveMs: number;
}

/** Read the exact historical offset, in seconds, at a real instant. The same
 * offset defines reporting-hour boundaries and describes the two sides of a
 * fold. */
export function createUtcOffsetReader(timeZone: string) {
  // Use the offset at a real instant, not the inverse of a wall-clock time.
  // The inverse is ambiguous in a fold and may not exist in a gap.
  const formatter =
    timeZone === "UTC"
      ? null
      : new Intl.DateTimeFormat("en-US", {
          timeZone,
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

function subDayBucketClock(widthMs: number, timeZone: string) {
  const offsetAtSeconds = createUtcOffsetReader(timeZone);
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

/** Every calendar bucket that a half-open range touches, in order. The first
 * can start before the range and the last can end after it. */
export function zonedIntervalBuckets(input: {
  readonly fromMs: number;
  readonly toMs: number;
  readonly interval: ZonedInterval;
  readonly timeZone: string;
  readonly maxBuckets: number;
}): { readonly buckets: readonly ZonedBucket[]; readonly truncated: boolean } {
  const { interval, timeZone } = input;
  const buckets: ZonedBucket[] = [];
  const subDay =
    interval === "minute" || interval === "hour"
      ? subDayBucketClock(interval === "minute" ? 60_000 : 3_600_000, timeZone)
      : null;
  let cursor = subDay
    ? subDay.start(input.fromMs)
    : startOfZonedInterval(input.fromMs, interval, timeZone);
  while (cursor < input.toMs) {
    if (buckets.length >= input.maxBuckets) return { buckets, truncated: true };
    const next = subDay
      ? subDay.next(cursor)
      : startOfZonedInterval(
          addZonedInterval(cursor, interval, timeZone),
          interval,
          timeZone,
        );
    if (!Number.isFinite(next) || next <= cursor)
      throw new RangeError("Unable to advance calendar bucket");
    buckets.push({ startMs: cursor, endExclusiveMs: next });
    cursor = next;
  }
  return { buckets, truncated: false };
}
