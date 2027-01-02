export const FALLBACK_TIME_ZONE = "UTC";

export const COMMON_TIME_ZONES = [
  "UTC",
  "Asia/Shanghai",
  "Asia/Hong_Kong",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Asia/Seoul",
  "Asia/Kolkata",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Toronto",
  "America/Sao_Paulo",
  "Australia/Sydney",
] as const;

const partsFormatterCache = new Map<string, Intl.DateTimeFormat>();
const offsetFormatterCache = new Map<string, Intl.DateTimeFormat>();
const subDayBucketClockCache = new Map<string, SubDayBucketClock>();
const timeZoneNameFormatterCache = new Map<string, Intl.DateTimeFormat>();
const timeZoneValidityCache = new Map<string, boolean>();
const MAX_TIME_ZONE_VALIDITY_CACHE_ENTRIES = 128;
const MAX_SUB_DAY_BUCKET_CLOCK_CACHE_ENTRIES = 256;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_OFFSET_PROBE_SPAN_MS = 14 * DAY_MS;

export interface SubDayBucketClock {
  start(ms: number): number;
  next(ms: number): number;
  add(ms: number, amount: number): number;
}

const canonicalUtcMillis = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const lastAnalyticsUtcMs = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

/** Exact modern analytics instants, not local times or reporting buckets. */
export function formatCanonicalAnalyticsUtcMs(
  timestampMs: number,
): string | null {
  if (
    !Number.isSafeInteger(timestampMs) ||
    Object.is(timestampMs, -0) ||
    timestampMs < 0 ||
    timestampMs > lastAnalyticsUtcMs
  )
    return null;
  return new Date(timestampMs).toISOString();
}

export function parseCanonicalAnalyticsUtcMs(text: string): number | null {
  if (text.length !== 24 || !canonicalUtcMillis.test(text)) return null;
  const timestampMs = Date.parse(text);
  // The engine's potentially permissive calendar parser is not the contract.
  return formatCanonicalAnalyticsUtcMs(timestampMs) === text
    ? timestampMs
    : null;
}

export interface ZonedDateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}

export type ZonedInterval = "minute" | "hour" | "day" | "week" | "month";

function getPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = partsFormatterCache.get(timeZone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  partsFormatterCache.set(timeZone, formatter);
  return formatter;
}

export function isValidTimeZone(value: string): boolean {
  const timeZone = value.trim();
  if (!timeZone) return false;
  if (timeZone.length > 128) return false;
  const cached = timeZoneValidityCache.get(timeZone);
  if (cached !== undefined) return cached;

  let valid = false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
    valid = true;
  } catch {
    valid = false;
  }
  if (timeZoneValidityCache.size >= MAX_TIME_ZONE_VALIDITY_CACHE_ENTRIES) {
    timeZoneValidityCache.clear();
  }
  timeZoneValidityCache.set(timeZone, valid);
  return valid;
}

export function normalizeTimeZone(value: string | null | undefined): string {
  const timeZone = String(value ?? "").trim();
  return isValidTimeZone(timeZone) ? timeZone : "";
}

export function resolveReportingTimeZone(
  preferredTimeZone: string | null | undefined,
  browserTimeZone?: string | null,
): string {
  return (
    normalizeTimeZone(preferredTimeZone) ||
    normalizeTimeZone(browserTimeZone) ||
    FALLBACK_TIME_ZONE
  );
}

export function supportedTimeZones(): string[] {
  const intlWithSupportedValues = Intl as typeof Intl & {
    supportedValuesOf?: (key: "timeZone") => string[];
  };
  const supported =
    typeof intlWithSupportedValues.supportedValuesOf === "function"
      ? intlWithSupportedValues.supportedValuesOf("timeZone")
      : [];
  return Array.from(new Set([...COMMON_TIME_ZONES, ...supported])).sort(
    (left, right) => left.localeCompare(right),
  );
}

export function formatUtcOffset(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absolute = Math.abs(offsetMinutes);
  const hours = Math.floor(absolute / 60)
    .toString()
    .padStart(2, "0");
  const minutes = (absolute % 60).toString().padStart(2, "0");
  return `UTC${sign}${hours}:${minutes}`;
}

function getTimeZoneNameFormatter(
  locale: string,
  timeZone: string,
): Intl.DateTimeFormat | null {
  const cacheKey = `${locale}::${timeZone}`;
  const cached = timeZoneNameFormatterCache.get(cacheKey);
  if (cached) return cached;

  try {
    const formatter = new Intl.DateTimeFormat(locale, {
      timeZone,
      timeZoneName: "long",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    timeZoneNameFormatterCache.set(cacheKey, formatter);
    return formatter;
  } catch {
    return null;
  }
}

export function formatTimeZoneOptionLabel(input: {
  locale: string;
  timeZone: string;
  timestampMs: number;
}): string {
  const date = new Date(input.timestampMs);
  const name =
    getTimeZoneNameFormatter(input.locale, input.timeZone)
      ?.formatToParts(date)
      .find((part) => part.type === "timeZoneName")
      ?.value.trim() || "";
  const offset = formatUtcOffset(
    timeZoneOffsetMinutes(input.timeZone, input.timestampMs),
  );
  return name && name !== input.timeZone
    ? `${name} (${offset}) - ${input.timeZone}`
    : `${input.timeZone} (${offset})`;
}

export function buildTimeZoneOptions(input: {
  locale: string;
  supported?: string[];
  selected?: string;
  active?: string;
  browser?: string;
  timestampMs: number;
}): Array<{ value: string; label: string }> {
  const values = new Set<string>();
  for (const value of [
    input.selected,
    input.active,
    input.browser,
    ...(input.supported ?? supportedTimeZones()),
  ]) {
    const normalized = normalizeTimeZone(value);
    if (normalized) values.add(normalized);
  }

  return Array.from(values).map((value) => ({
    value,
    label: formatTimeZoneOptionLabel({
      locale: input.locale,
      timeZone: value,
      timestampMs: input.timestampMs,
    }),
  }));
}

export function zonedParts(
  timestampMs: number,
  timeZone: string,
): ZonedDateTimeParts {
  const date = new Date(timestampMs);
  const resolved = resolveReportingTimeZone(timeZone);
  // Analytics timestamps are modern dates. UTC needs no ICU formatting or
  // offset search; leave historical/invalid dates on the existing path.
  if (resolved === "UTC" && timestampMs >= 0 && date.getUTCFullYear() <= 9999) {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
      millisecond: date.getUTCMilliseconds(),
    };
  }
  const parts = getPartsFormatter(resolved).formatToParts(date);
  const result: ZonedDateTimeParts = {
    year: 1970,
    month: 1,
    day: 1,
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: Math.max(0, Math.floor(timestampMs) % 1000),
  };

  for (const part of parts) {
    const value = Number(part.value);
    if (!Number.isFinite(value)) continue;
    if (part.type === "year") result.year = value;
    else if (part.type === "month") result.month = value;
    else if (part.type === "day") result.day = value;
    else if (part.type === "hour") result.hour = value;
    else if (part.type === "minute") result.minute = value;
    else if (part.type === "second") result.second = value;
  }

  return result;
}

export function timeZoneOffsetMinutes(
  timeZone: string,
  timestampMs: number,
): number {
  const resolved = resolveReportingTimeZone(timeZone);
  const parts = zonedParts(timestampMs, resolved);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.millisecond,
  );
  return Math.round((asUtc - timestampMs) / 60000);
}

export function zonedTimeToUtcMs(
  timeZone: string,
  parts: ZonedDateTimeParts,
): number {
  const resolved = resolveReportingTimeZone(timeZone);
  const utcGuess = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.millisecond,
  );
  if (
    resolved === "UTC" &&
    utcGuess >= 0 &&
    new Date(utcGuess).getUTCFullYear() <= 9999
  ) {
    return utcGuess;
  }
  const offset = timeZoneOffsetMinutes(resolved, utcGuess);
  const result = utcGuess - offset * 60_000;
  const nextOffset = timeZoneOffsetMinutes(resolved, result);
  if (nextOffset !== offset) {
    const candidate = utcGuess - nextOffset * 60_000;
    if (timeZoneOffsetMinutes(resolved, candidate) === nextOffset) {
      return candidate;
    }
    return Math.max(result, candidate);
  }
  return result;
}

export function addCalendarDays(
  parts: Pick<ZonedDateTimeParts, "year" | "month" | "day">,
  days: number,
): Pick<ZonedDateTimeParts, "year" | "month" | "day"> {
  const date = new Date(
    Date.UTC(parts.year, parts.month - 1, parts.day + days),
  );
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

export function addCalendarMonths(
  parts: Pick<ZonedDateTimeParts, "year" | "month" | "day">,
  months: number,
): Pick<ZonedDateTimeParts, "year" | "month" | "day"> {
  const date = new Date(Date.UTC(parts.year, parts.month - 1 + months, 1));
  const targetYear = date.getUTCFullYear();
  const targetMonth = date.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return {
    year: targetYear,
    month: targetMonth,
    day: Math.min(parts.day, lastDay),
  };
}

export function startOfZonedDay(timestampMs: number, timeZone: string): number {
  const parts = zonedParts(timestampMs, timeZone);
  return zonedTimeToUtcMs(timeZone, {
    ...parts,
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: 0,
  });
}

function getOffsetFormatter(timeZone: string): Intl.DateTimeFormat | null {
  if (timeZone === "UTC") return null;
  const cached = offsetFormatterCache.get(timeZone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "longOffset",
  });
  offsetFormatterCache.set(timeZone, formatter);
  return formatter;
}

/** Read the exact historical offset, in seconds, at a real instant. The same
 * offset defines reporting-hour boundaries and describes the two sides of a
 * fold. */
export function createUtcOffsetReader(
  timeZone: string,
): (ms: number) => number {
  // Use the offset at a real instant, not the inverse of a wall-clock time.
  // The inverse is ambiguous in a fold and may not exist in a gap.
  const formatter = getOffsetFormatter(timeZone);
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

function firstOffsetChange(
  lo: number,
  hi: number,
  previousOffset: number,
  offsetAt: (ms: number) => number,
): number {
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (offsetAt(mid) === previousOffset) lo = mid;
    else hi = mid;
  }
  return hi;
}

function findLatestOffsetChange(
  lo: number,
  hi: number,
  hiOffset: number,
  offsetAt: (ms: number) => number,
): number | null {
  let cursor = hi;
  while (cursor > lo) {
    const probe = Math.max(lo, cursor - MAX_OFFSET_PROBE_SPAN_MS);
    const probeOffset = offsetAt(probe);
    if (probeOffset !== hiOffset) {
      return firstOffsetChange(probe, cursor, probeOffset, offsetAt);
    }
    cursor = probe;
  }
  return null;
}

function findEarliestOffsetChange(
  lo: number,
  hi: number,
  loOffset: number,
  offsetAt: (ms: number) => number,
): number | null {
  let cursor = lo;
  while (cursor < hi) {
    const probe = Math.min(hi, cursor + MAX_OFFSET_PROBE_SPAN_MS);
    if (offsetAt(probe) !== loOffset) {
      return firstOffsetChange(cursor, probe, loOffset, offsetAt);
    }
    cursor = probe;
  }
  return null;
}

function localDayBlockBounds(
  localMs: number,
  widthMs: number,
): { blockStart: number; blockEnd: number } {
  const localDayStart = Math.floor(localMs / DAY_MS) * DAY_MS;
  const blockStart =
    localDayStart + Math.floor((localMs - localDayStart) / widthMs) * widthMs;
  const blockEnd = Math.min(blockStart + widthMs, localDayStart + DAY_MS);
  return { blockStart, blockEnd };
}

function stepBucketClock(
  start: (ms: number) => number,
  next: (ms: number) => number,
  ms: number,
  amount: number,
): number {
  if (!Number.isFinite(ms) || !Number.isFinite(amount)) return Number.NaN;
  const steps = Math.trunc(amount);
  if (steps === 0) return ms;
  const originStart = start(ms);
  const remainder = ms - originStart;
  let cursor = originStart;
  if (steps > 0) {
    for (let index = 0; index < steps; index += 1) {
      cursor = next(cursor);
    }
  } else {
    for (let index = 0; index < -steps; index += 1) {
      cursor = start(cursor - 1);
    }
  }
  return cursor + remainder;
}

export function createSubDayBucketClock(
  widthMs: number,
  timeZone: string,
): SubDayBucketClock {
  if (timeZone === "UTC") {
    if (DAY_MS % widthMs === 0) {
      return {
        start(ms: number) {
          if (!Number.isFinite(ms)) return Number.NaN;
          return Math.floor(ms / widthMs) * widthMs;
        },
        next(ms: number) {
          if (!Number.isFinite(ms)) return Number.NaN;
          return Math.floor(ms / widthMs) * widthMs + widthMs;
        },
        add(ms: number, amount: number) {
          if (!Number.isFinite(ms) || !Number.isFinite(amount)) {
            return Number.NaN;
          }
          const steps = Math.trunc(amount);
          return steps === 0 ? ms : ms + steps * widthMs;
        },
      };
    }

    const start = (ms: number): number => {
      if (!Number.isFinite(ms)) return Number.NaN;
      return localDayBlockBounds(Math.floor(ms), widthMs).blockStart;
    };
    const next = (ms: number): number => {
      if (!Number.isFinite(ms)) return Number.NaN;
      return localDayBlockBounds(Math.floor(ms), widthMs).blockEnd;
    };
    return {
      start,
      next,
      add: (ms: number, amount: number) =>
        stepBucketClock(start, next, ms, amount),
    };
  }

  const offsetAtSeconds = createUtcOffsetReader(timeZone);
  const offsetAt = (ms: number) => offsetAtSeconds(ms) * 1000;

  const start = (ms: number): number => {
    if (!Number.isFinite(ms)) return Number.NaN;
    const instant = Math.floor(ms);
    const offset = offsetAt(instant);
    const floor =
      localDayBlockBounds(instant + offset, widthMs).blockStart - offset;
    const change = findLatestOffsetChange(floor, instant, offset, offsetAt);
    return change ?? floor;
  };

  const next = (ms: number): number => {
    if (!Number.isFinite(ms)) return Number.NaN;
    const instant = Math.floor(ms);
    const offset = offsetAt(instant);
    const nextMs =
      localDayBlockBounds(instant + offset, widthMs).blockEnd - offset;
    const change = findEarliestOffsetChange(instant, nextMs, offset, offsetAt);
    return change ?? nextMs;
  };

  return {
    start,
    next,
    add: (ms: number, amount: number) =>
      stepBucketClock(start, next, ms, amount),
  };
}

function getResolvedSubDayBucketClock(
  widthMs: number,
  timeZone: string,
): SubDayBucketClock {
  const resolved = resolveReportingTimeZone(timeZone);
  const cacheKey = `${widthMs}::${resolved}`;
  const cached = subDayBucketClockCache.get(cacheKey);
  if (cached) return cached;
  const clock = createSubDayBucketClock(widthMs, resolved);
  if (subDayBucketClockCache.size >= MAX_SUB_DAY_BUCKET_CLOCK_CACHE_ENTRIES) {
    const oldestKey = subDayBucketClockCache.keys().next().value;
    if (oldestKey !== undefined) {
      subDayBucketClockCache.delete(oldestKey);
    }
  }
  subDayBucketClockCache.set(cacheKey, clock);
  return clock;
}

export function startOfZonedMinute(
  timestampMs: number,
  timeZone: string,
): number {
  return getResolvedSubDayBucketClock(MINUTE_MS, timeZone).start(timestampMs);
}

export function startOfZonedHour(
  timestampMs: number,
  timeZone: string,
): number {
  return getResolvedSubDayBucketClock(HOUR_MS, timeZone).start(timestampMs);
}

function resolveHourBlockWidthMs(hours: number): number {
  if (!Number.isFinite(hours)) return Number.NaN;
  const widthHours = Math.trunc(hours);
  return widthHours <= 1 ? HOUR_MS : widthHours * HOUR_MS;
}

export function startOfZonedHourBlock(
  timestampMs: number,
  hours: number,
  timeZone: string,
): number {
  if (!Number.isFinite(timestampMs)) return Number.NaN;
  const widthMs = resolveHourBlockWidthMs(hours);
  if (!Number.isFinite(widthMs)) return Number.NaN;
  return getResolvedSubDayBucketClock(widthMs, timeZone).start(timestampMs);
}

export function nextZonedHourBlock(
  timestampMs: number,
  hours: number,
  timeZone: string,
): number {
  if (!Number.isFinite(timestampMs)) return Number.NaN;
  const widthMs = resolveHourBlockWidthMs(hours);
  if (!Number.isFinite(widthMs)) return Number.NaN;
  return getResolvedSubDayBucketClock(widthMs, timeZone).next(timestampMs);
}

export function endOfZonedDay(timestampMs: number, timeZone: string): number {
  const parts = zonedParts(timestampMs, timeZone);
  const nextDay = addCalendarDays(parts, 1);
  return (
    zonedTimeToUtcMs(timeZone, {
      year: nextDay.year,
      month: nextDay.month,
      day: nextDay.day,
      hour: 0,
      minute: 0,
      second: 0,
      millisecond: 0,
    }) - 1
  );
}

export function startOfZonedWeek(
  timestampMs: number,
  timeZone: string,
): number {
  const parts = zonedParts(timestampMs, timeZone);
  const dayOfWeek = new Date(
    Date.UTC(parts.year, parts.month - 1, parts.day),
  ).getUTCDay();
  const mondayOffset = (dayOfWeek + 6) % 7;
  const weekStart = addCalendarDays(parts, -mondayOffset);
  return zonedTimeToUtcMs(timeZone, {
    year: weekStart.year,
    month: weekStart.month,
    day: weekStart.day,
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: 0,
  });
}

export function startOfZonedMonth(
  timestampMs: number,
  timeZone: string,
): number {
  const parts = zonedParts(timestampMs, timeZone);
  return zonedTimeToUtcMs(timeZone, {
    year: parts.year,
    month: parts.month,
    day: 1,
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: 0,
  });
}

export function startOfZonedInterval(
  timestampMs: number,
  interval: ZonedInterval,
  timeZone: string,
): number {
  if (interval === "minute") return startOfZonedMinute(timestampMs, timeZone);
  if (interval === "hour") return startOfZonedHour(timestampMs, timeZone);
  if (interval === "day") return startOfZonedDay(timestampMs, timeZone);
  if (interval === "week") return startOfZonedWeek(timestampMs, timeZone);
  return startOfZonedMonth(timestampMs, timeZone);
}

export function addZonedInterval(
  timestampMs: number,
  interval: ZonedInterval,
  timeZone: string,
  amount = 1,
): number {
  if (interval === "minute") {
    return getResolvedSubDayBucketClock(MINUTE_MS, timeZone).add(
      timestampMs,
      amount,
    );
  }
  if (interval === "hour") {
    return getResolvedSubDayBucketClock(HOUR_MS, timeZone).add(
      timestampMs,
      amount,
    );
  }
  const parts = zonedParts(timestampMs, timeZone);
  const atDayStart = timestampMs === startOfZonedDay(timestampMs, timeZone);
  const timeParts = atDayStart
    ? { hour: 0, minute: 0, second: 0, millisecond: 0 }
    : parts;
  if (interval === "day") {
    const next = addCalendarDays(parts, amount);
    return zonedTimeToUtcMs(timeZone, {
      ...timeParts,
      year: next.year,
      month: next.month,
      day: next.day,
    });
  }
  if (interval === "week") {
    const next = addCalendarDays(parts, amount * 7);
    return zonedTimeToUtcMs(timeZone, {
      ...timeParts,
      year: next.year,
      month: next.month,
      day: next.day,
    });
  }
  const next = addCalendarMonths(parts, amount);
  return zonedTimeToUtcMs(timeZone, {
    ...timeParts,
    year: next.year,
    month: next.month,
    day: next.day,
  });
}

export function startOfZonedYear(
  timestampMs: number,
  timeZone: string,
): number {
  const parts = zonedParts(timestampMs, timeZone);
  return zonedTimeToUtcMs(timeZone, {
    year: parts.year,
    month: 1,
    day: 1,
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: 0,
  });
}
