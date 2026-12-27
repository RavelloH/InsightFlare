import { zonedParts } from "@/lib/analytics/time-zone";

/** `[timeZone, fromMs, toMs, offsetMs]`, half-open. */
export type OffsetSegment = readonly [string, number, number, number];

// Shorter than the time between two clock changes of any zone.
const STEP_MS = 14 * 86_400_000;
const PRECISION_MS = 900_000;

function offsetMs(timeZone: string, timestampMs: number): number {
  const second = Math.floor(timestampMs / 1000) * 1000;
  const parts = zonedParts(second, timeZone);
  return (
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    ) - second
  );
}

/** The offsets of a zone from UTC over `[fromMs, toMs)`. */
export function offsetSegments(
  timeZone: string,
  label: string,
  fromMs: number,
  toMs: number,
): OffsetSegment[] {
  const segments: OffsetSegment[] = [];
  let start = fromMs;
  let current = offsetMs(timeZone, fromMs);
  for (let at = fromMs; at < toMs;) {
    const next = Math.min(at + STEP_MS, toMs);
    const after = offsetMs(timeZone, next);
    if (after !== current) {
      let low = at;
      let high = next;
      for (;;) {
        let middle =
          Math.floor((low + high) / (2 * PRECISION_MS)) * PRECISION_MS;
        if (middle <= low) middle += PRECISION_MS;
        if (middle >= high) break;
        if (offsetMs(timeZone, middle) === current) low = middle;
        else high = middle;
      }
      segments.push([label, start, high, current]);
      start = high;
      current = after;
    }
    at = next;
  }
  segments.push([label, start, toMs, current]);
  return segments;
}
