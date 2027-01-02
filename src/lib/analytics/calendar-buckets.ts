import {
  addZonedInterval,
  createSubDayBucketClock,
  createUtcOffsetReader,
  startOfZonedInterval,
  type ZonedInterval,
} from "./time-zone";

export { createUtcOffsetReader };

export interface ZonedBucket {
  readonly startMs: number;
  readonly endExclusiveMs: number;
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
      ? createSubDayBucketClock(
          interval === "minute" ? 60_000 : 3_600_000,
          timeZone,
        )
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
