import { zonedTimeToUtcMs } from "@/lib/analytics/time-zone";
import { intlLocale, numberFormat } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";

export const hourLabel = (hour: number) =>
  `${String(hour % 24).padStart(2, "0")}:00`;

export function patternFormats(locale: Locale) {
  const intl = intlLocale(locale);
  const weekday = new Intl.DateTimeFormat(intl, {
    weekday: "short",
    timeZone: "UTC",
  });
  const date = new Intl.DateTimeFormat(intl, {
    dateStyle: "medium",
    timeZone: "UTC",
  });
  const month = new Intl.DateTimeFormat(intl, {
    month: "short",
    timeZone: "UTC",
  });
  const compact = new Intl.NumberFormat(intl, {
    notation: "compact",
    maximumFractionDigits: 1,
  });
  const average = new Intl.NumberFormat(intl, { maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(intl, {
    style: "percent",
    maximumFractionDigits: 0,
  });
  return {
    // Day 4 was a Monday.
    weekday: (index: number) => weekday.format((4 + index) * 86_400_000),
    day: (day: number) => date.format(day * 86_400_000),
    month: (day: number) => month.format(day * 86_400_000),
    compact: (value: number) => compact.format(value),
    count: (value: number) => numberFormat(locale, value),
    average: (value: number) => average.format(value),
    percent: (value: number) => percent.format(value),
  };
}

export type PatternFormats = ReturnType<typeof patternFormats>;

/** The instants of one local day. */
export function dayWindow(day: number, timeZone: string) {
  const start = (index: number) => {
    const date = new Date(index * 86_400_000);
    return zonedTimeToUtcMs(timeZone, {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: 0,
      minute: 0,
      second: 0,
      millisecond: 0,
    });
  };
  return { from: start(day), to: start(day + 1) - 1, timeZone };
}
