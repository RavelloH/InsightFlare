import { durationFormat } from "@/lib/dashboard/format";
import { DEFAULT_LOCALE, type Locale } from "@/lib/i18n/config";

const NUMBER_LOCALES = {
  en: "en-US",
  zh: "zh-CN",
  "zh-tw": "zh-TW",
  ja: "ja-JP",
} satisfies Record<Locale, string>;

function normalizedLocale(locale: Locale | undefined): Locale {
  return locale ?? DEFAULT_LOCALE;
}

function normalizedTimeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date(0));
    return timeZone;
  } catch {
    return "UTC";
  }
}

export function formatNotificationDecimal(
  value: number,
  locale: Locale,
): string {
  return value.toLocaleString(NUMBER_LOCALES[locale], {
    maximumFractionDigits: 1,
  });
}

export function formatNotificationNumber(
  value: unknown,
  locale: Locale = DEFAULT_LOCALE,
): string {
  const number = Number(value);
  if (!Number.isFinite(number)) return "0";
  return Math.trunc(number).toLocaleString(NUMBER_LOCALES[locale]);
}

/** A metric value with its unit: a percentage, a duration or a count. */
export function formatNotificationMetricValue(
  metric: unknown,
  value: unknown,
  locale: Locale = DEFAULT_LOCALE,
): string {
  const number = Number(value);
  if (!Number.isFinite(number)) return "0";
  if (metric === "bounceRate")
    return `${formatNotificationDecimal(number, locale)}%`;
  if (metric === "avgDuration") return durationFormat(locale, number * 1000);
  return formatNotificationNumber(number, locale);
}

/** When a value of a chart was counted. */
export function notificationTimeLabel(
  seconds: number,
  interval: "hour" | "day" | "week" | "month",
  locale: Locale,
  timeZone?: string | null,
): string {
  return new Intl.DateTimeFormat(NUMBER_LOCALES[locale], {
    timeZone: normalizedTimeZone(timeZone),
    month: "short",
    ...(interval === "month" ? { year: "numeric" } : { day: "numeric" }),
    ...(interval === "hour"
      ? { hour: "2-digit", minute: "2-digit", hour12: false }
      : {}),
  }).format(seconds * 1000);
}

export function formatNotificationDateTime(
  seconds: unknown,
  locale: Locale = DEFAULT_LOCALE,
  timeZone?: string | null,
): string {
  const timestamp = Number(seconds);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  const date = new Date(Math.trunc(timestamp) * 1000);
  const formatter = new Intl.DateTimeFormat(
    NUMBER_LOCALES[normalizedLocale(locale)],
    {
      timeZone: normalizedTimeZone(timeZone),
      year: "numeric",
      month:
        locale === "zh" || locale === "zh-tw" || locale === "ja"
          ? "numeric"
          : "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    },
  );
  return formatter
    .format(date)
    .replace(
      ",",
      locale === "zh" || locale === "zh-tw" || locale === "ja" ? "" : ",",
    );
}
