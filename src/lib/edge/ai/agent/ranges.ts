import {
  startOfZonedDay,
  startOfZonedMonth,
  startOfZonedWeek,
  zonedParts,
  zonedTimeToUtcMs,
} from "@/lib/analytics/time-zone";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_DAYS = 366;

/** A mistake in a command that the model can correct from the message. */
export class CliUsageError extends Error {}

export interface CliRange {
  from: number;
  to: number;
  /** Calendar days that the range touches. */
  days: number;
  label: string;
}

export const RANGE_HELP =
  "today, yesterday, last_7_days, last_30_days, this_week, last_week, this_month, last_month, 14d, 2026-12-01..2026-12-07 (both days included)";

const two = (value: number) => String(value).padStart(2, "0");

/** Reads ranges as days of the reporting time zone of the user. */
export class Ranges {
  constructor(
    readonly now: number,
    readonly timeZone: string,
  ) {}

  dayOf(at: number): string {
    const { year, month, day } = zonedParts(at, this.timeZone);
    return `${year}-${two(month)}-${two(day)}`;
  }

  timeOf(at: number): string {
    const { hour, minute } = zonedParts(at, this.timeZone);
    return `${this.dayOf(at)} ${two(hour)}:${two(minute)}`;
  }

  /** Tells the hour that a clock change repeats from the one before it. */
  hourOf(at: number): string {
    const text = this.timeOf(at);
    return this.timeOf(at - HOUR_MS) === text ? `${text} (again)` : text;
  }

  /** The reverse of these three, also for a month. Null for any other text. */
  at(text: string): number | null {
    const match =
      /^(\d{4})-(\d\d)(?:-(\d\d)(?:[ T](\d\d):(\d\d)(?::00(?:\.000)?)?( \(again\))?)?)?$/.exec(
        text,
      );
    if (!match) return null;
    const [year, month, day = 1, hour = 0, minute = 0] = match
      .slice(1, 6)
      .map((part) => (part === undefined ? undefined : Number(part)));
    const at = zonedTimeToUtcMs(this.timeZone, {
      year: year!,
      month: month!,
      day,
      hour,
      minute,
      second: 0,
      millisecond: 0,
    });
    if (Number.isNaN(at) || !this.dayOf(at).startsWith(text.slice(0, 10)))
      return null;
    // The hour that a clock change repeats has one text for both, and which of
    // them was found depends on the time zone.
    const same = [at - HOUR_MS, at, at + HOUR_MS].filter(
      (other) => this.timeOf(other) === this.timeOf(at),
    );
    return match[6] ? Math.max(...same) : Math.min(...same);
  }

  /** The same time of day, some calendar days away. */
  shift(at: number, days: number): number {
    const parts = zonedParts(at, this.timeZone);
    return zonedTimeToUtcMs(this.timeZone, { ...parts, day: parts.day + days });
  }

  /** The same day and time some months before, or the last day of a shorter one. */
  private monthsBefore(at: number, months: number): number {
    const parts = zonedParts(at, this.timeZone);
    const month = parts.month - months;
    const last = new Date(Date.UTC(parts.year, month, 0)).getUTCDate();
    return zonedTimeToUtcMs(this.timeZone, {
      ...parts,
      month,
      day: Math.min(parts.day, last),
    });
  }

  /** The same dates in the month or the year before. */
  datesBefore(range: CliRange, unit: "month" | "year"): CliRange {
    const months = unit === "month" ? 1 : 12;
    const from = this.monthsBefore(range.from, months);
    const midnight = (at: number) => startOfZonedDay(at, this.timeZone) === at;
    const first = (at: number) => startOfZonedMonth(at, this.timeZone) === at;
    // The end is the midnight after the last day, whose date counts, except
    // for whole months.
    const to =
      range.to !== this.now &&
      midnight(range.to) &&
      !(first(range.from) && first(range.to))
        ? this.shift(this.monthsBefore(this.shift(range.to, -1), months), 1)
        : this.monthsBefore(range.to, months);
    if (from >= to)
      throw new CliUsageError(
        `The ${unit} before has no such dates. Give the dates to compare with, e.g. --compare 2026-02-27..2026-02-28.`,
      );
    if (to > range.from)
      throw new CliUsageError(
        `The range is longer than a ${unit}. Give the dates to compare with, e.g. --compare 2026-10-01..2026-11-30.`,
      );
    const { label, days } = this.make(from, to);
    return {
      from,
      to,
      days,
      label: `${label}${range.to === this.now ? ", up to the same hour" : ""}`,
    };
  }

  /** Whether it is a month of the calendar, or what there is of the present one. */
  isMonth({ from, to }: CliRange): boolean {
    const start = startOfZonedMonth(to - 1, this.timeZone);
    return (
      from === start &&
      (to === this.now || startOfZonedMonth(to, this.timeZone) === to)
    );
  }

  private dayStart(text: string): number {
    const match = /^(\d{4})-(\d\d)-(\d\d)$/.exec(text);
    const at = match
      ? zonedTimeToUtcMs(this.timeZone, {
          year: Number(match[1]),
          month: Number(match[2]),
          day: Number(match[3]),
          hour: 0,
          minute: 0,
          second: 0,
          millisecond: 0,
        })
      : Number.NaN;
    if (Number.isNaN(at) || this.dayOf(at) !== text)
      throw new CliUsageError(`"${text}" is not a date. Write 2026-12-01.`);
    return at;
  }

  /** Ends now when the range is not over yet. */
  make(from: number, end: number): CliRange {
    const { now, timeZone } = this;
    const to = Math.min(end, now);
    const open = end > now;
    const days = Math.max(
      1,
      Math.round(
        (startOfZonedDay(to - 1, timeZone) - startOfZonedDay(from, timeZone)) /
          DAY_MS,
      ) + 1,
    );
    if (days > MAX_DAYS)
      throw new CliUsageError(
        `A range has at most ${MAX_DAYS} days. Split it into several commands.`,
      );
    const midnight = (at: number) => startOfZonedDay(at, timeZone) === at;
    const name =
      midnight(from) && (midnight(end) || open)
        ? `${this.dayOf(from)}..${this.dayOf(to - 1)}`
        : `${this.timeOf(from)}..${this.timeOf(to)}`;
    return {
      from,
      to,
      days,
      label: `${name} (${days} day${days > 1 ? "s" : ""}${open ? ", today is not over" : ""})`,
    };
  }

  /** What the user looks at, or the end of it when that is too long. */
  ofPage(from: number, end: number): CliRange {
    const to = Math.min(end, this.now);
    if (from >= to)
      throw new CliUsageError(
        `The page shows a range in the future. Give a --range. Today is ${this.dayOf(this.now)}.`,
      );
    const first = this.shift(
      startOfZonedDay(to - 1, this.timeZone),
      1 - MAX_DAYS,
    );
    return this.make(Math.max(from, first), end);
  }

  read(text: string): CliRange {
    const { now, timeZone } = this;
    const today = startOfZonedDay(now, timeZone);
    const tomorrow = this.shift(today, 1);
    const week = startOfZonedWeek(now, timeZone);
    const month = startOfZonedMonth(now, timeZone);
    const named = new Map<string, readonly [number, number]>([
      ["today", [today, tomorrow]],
      ["yesterday", [this.shift(today, -1), today]],
      ["this_week", [week, tomorrow]],
      ["last_week", [this.shift(week, -7), week]],
      ["this_month", [month, tomorrow]],
      ["last_month", [startOfZonedMonth(month - 1, timeZone), month]],
    ]).get(text);
    if (named) return this.make(...named);
    const last = /^(?:last_)?([1-9]\d{0,3})(?:d|_days?)$/.exec(text);
    if (last)
      return this.make(this.shift(tomorrow, -Number(last[1])), tomorrow);
    const [first = "", second, ...rest] = text.split("..");
    if (rest.length > 0 || !/^\d{4}-/.test(first))
      throw new CliUsageError(`"${text}" is not a range. Use ${RANGE_HELP}.`);
    const from = this.dayStart(first);
    const to = this.shift(this.dayStart(second ?? first), 1);
    if (from >= to)
      throw new CliUsageError(`The range ${text} ends before it starts.`);
    if (from >= now)
      throw new CliUsageError(
        `The range ${text} is in the future. Today is ${this.dayOf(now)}.`,
      );
    return this.make(from, to);
  }

  /** As many days just before. A day that is not over is compared up to the same hour. */
  previous(range: CliRange): CliRange {
    const midnight = startOfZonedDay(range.from, this.timeZone) === range.from;
    const length = range.to - range.from;
    // The last 24 hours follow the 24 hours before, also when a clock changes.
    const rolling = !midnight && length > DAY_MS - HOUR_MS && length <= DAY_MS;
    // Hours around midnight touch two days, but the same hours came a day before.
    const away =
      range.days > 1 && this.shift(range.to, 1 - range.days) <= range.from
        ? range.days - 1
        : range.days;
    const from = rolling ? range.from - length : this.shift(range.from, -away);
    const to = rolling ? range.from : this.shift(range.to, -away);
    const open = range.to === this.now;
    return {
      from,
      to,
      days: range.days,
      label: midnight
        ? `${this.dayOf(from)}..${this.dayOf(to - 1)}${open ? ", up to the same hour" : ""}`
        : `${this.timeOf(from)}..${this.timeOf(to)}`,
    };
  }
}
