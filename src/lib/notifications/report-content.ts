import { intlLocale } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";

type Data = Record<string, unknown>;
export type ReportNumbers = Record<"views" | "visitors" | "sessions", number>;

const PERIODS = ["daily", "weekly", "monthly", "quarterly", "yearly"] as const;
export type ReportPeriod = (typeof PERIODS)[number];

export const reportPeriod = ({ reportType }: Data): ReportPeriod =>
  PERIODS.find((period) => period === reportType) ?? "daily";

function numbersOf(value: unknown): ReportNumbers | null {
  if (!value || typeof value !== "object") return null;
  const numbers = value as Data;
  const number = (key: keyof ReportNumbers) => Number(numbers[key]) || 0;
  return {
    views: number("views"),
    visitors: number("visitors"),
    sessions: number("sessions"),
  };
}

/** The totals of a report, and those of the period before if it has them. */
export const reportNumbers = ({ metrics, previous }: Data) => ({
  metrics: numbersOf(metrics) ?? { views: 0, visitors: 0, sessions: 0 },
  previous: numbersOf(previous),
});

/** Null where a percentage would say nothing. */
export function reportChange(
  locale: Locale,
  value: number,
  before: number | undefined,
): string | null {
  return before
    ? new Intl.NumberFormat(intlLocale(locale), {
        style: "percent",
        maximumFractionDigits: 0,
        signDisplay: "exceptZero",
      }).format(value / before - 1)
    : null;
}

/** What a model wrote about a report, if its rule asks for that. */
export const reportOverview = ({ overview }: Data): string[] =>
  Array.isArray(overview)
    ? overview.filter(
        (line): line is string => typeof line === "string" && line !== "",
      )
    : [];

/** The days of a report; older messages only have their label. */
export function notificationReportDate(locale: Locale, data: Data): string {
  const { from, to, label } = (data.range ?? {}) as Data;
  const zone = (data.chart as Data | undefined)?.timeZone;
  if (typeof from === "number" && typeof to === "number" && to > from && zone) {
    try {
      return new Intl.DateTimeFormat(intlLocale(locale), {
        year: "numeric",
        month: "short",
        day: "numeric",
        timeZone: String(zone),
      }).formatRange(from * 1000, to * 1000 - 1);
    } catch {
      // An unknown time zone; the label will do.
    }
  }
  return typeof label === "string" ? label.trim() : "";
}
