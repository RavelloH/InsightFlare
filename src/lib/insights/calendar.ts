import {
  addCalendarDays,
  zonedParts,
  zonedTimeToUtcMs,
} from "@/lib/analytics/time-zone";

const DAY_MS = 86_400_000;
/** Half hours of a day at which a site can be analyzed. */
export const INSIGHT_RUN_SLOTS = 48;

/** The number of a calendar day: days since 1970-01-01. */
export function insightDayAt(timestampMs: number, timeZone: string): number {
  const { year, month, day } = zonedParts(timestampMs, timeZone);
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

/** A time that a clock change skips becomes the first one after it. */
function insightSlotMs(day: number, slot: number, timeZone: string): number {
  return zonedTimeToUtcMs(timeZone, {
    ...addCalendarDays({ year: 1970, month: 1, day: 1 }, day),
    hour: Math.floor(slot / 2),
    minute: (slot % 2) * 30,
    second: 0,
    millisecond: 0,
  });
}

export const insightDayStartMs = (day: number, timeZone: string) =>
  insightSlotMs(day, 0, timeZone);

/** The last day that a site should have analyzed by now. */
export function dueInsightDay(
  now: number,
  timeZone: string,
  slot: number,
): number {
  const today = insightDayAt(now, timeZone);
  return now >= insightSlotMs(today, slot, timeZone) ? today - 1 : today - 2;
}

export function nextInsightRunMs(
  now: number,
  timeZone: string,
  slot: number,
): number {
  const today = insightDayAt(now, timeZone);
  const next = insightSlotMs(today, slot, timeZone);
  return next > now ? next : insightSlotMs(today + 1, slot, timeZone);
}

/** Between 02:00 and 07:30, so sites do not all start at the same time. */
export function randomInsightSlot(): number {
  for (;;) {
    const value = crypto.getRandomValues(new Uint8Array(1))[0]! & 15;
    if (value < 12) return 4 + value;
  }
}
