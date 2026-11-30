import {
  resolveReportingTimeZone,
  timeZoneOffsetMinutes,
  zonedParts,
} from "@/lib/analytics/time-zone";

const HOUR_MS = 3_600_000;
const pad = (n: number, width = 2) => String(n).padStart(width, "0");

export function annotationLocalInput(
  timestamp: number,
  timeZone: string,
): string {
  const p = zonedParts(timestamp, resolveReportingTimeZone(timeZone));
  return (
    pad(p.year, 4) +
    "-" +
    pad(p.month) +
    "-" +
    pad(p.day) +
    "T" +
    pad(p.hour) +
    ":" +
    pad(p.minute)
  );
}

/** Enumerate valid instants for a wall-clock minute. DST gaps have no
 * candidate; repeated minutes expose both offsets rather than guessing. */
export function annotationTimeCandidates(
  value: string,
  timeZone: string,
): number[] {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return [];
  const guess = Date.parse(value + ":00Z");
  if (
    !Number.isFinite(guess) ||
    new Date(guess).toISOString().slice(0, 16) !== value
  )
    return [];
  const zone = resolveReportingTimeZone(timeZone);
  const offsets = new Set(
    [-36, -12, 0, 12, 36].map((hours) =>
      timeZoneOffsetMinutes(zone, guess + hours * HOUR_MS),
    ),
  );
  return [...new Set([...offsets].map((offset) => guess - offset * 60_000))]
    .filter((ms) => ms >= 0 && annotationLocalInput(ms, zone) === value)
    .sort((a, b) => a - b);
}

export function annotationUtcOffset(
  timestamp: number,
  timeZone: string,
): string {
  const offset = timeZoneOffsetMinutes(timeZone, timestamp);
  return (
    "UTC" +
    (offset < 0 ? "-" : "+") +
    pad(Math.floor(Math.abs(offset) / 60)) +
    ":" +
    pad(Math.abs(offset) % 60)
  );
}

export function parseAnnotationDateTime(
  value: string,
  timeZone: string,
): number | null {
  const candidates = annotationTimeCandidates(value, timeZone);
  return candidates.length === 1 ? candidates[0] : null;
}
