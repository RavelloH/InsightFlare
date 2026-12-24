import type { MetricSummaryItem } from "@insightflare/ui/metric-summary-grid";
import {
  RiFootprintLine,
  RiLinksLine,
  RiMoneyDollarCircleLine,
  RiPercentLine,
  RiPriceTag3Line,
  RiShoppingCartLine,
  RiTargetLine,
  RiTimeLine,
  RiUserLine,
  RiWalletLine,
} from "@remixicon/react";

import { metricChange } from "@/components/dashboard/site-pages/revenue/revenue-metrics";
import type {
  AttributionCounting,
  AttributionGroup,
} from "@/lib/attribution/report";
import {
  durationFormat,
  intlLocale,
  numberFormat,
} from "@/lib/dashboard/format";
import {
  formatMinorAmount,
  formatMinorAverage,
  formatRatio,
} from "@/lib/dashboard-api/client/revenue-format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

const DAY_MS = 86_400_000;

/** Journeys take days, which are hard to read as hours. */
export function formatDelay(locale: Locale, ms: number | null): string {
  if (ms === null) return "—";
  if (ms < 2 * DAY_MS) return durationFormat(locale, ms);
  return new Intl.NumberFormat(intlLocale(locale), {
    style: "unit",
    unit: "day",
    unitDisplay: "long",
    maximumFractionDigits: 1,
  }).format(ms / DAY_MS);
}

/** Conversions, which are not whole numbers if a model shares them. */
export const formatCredit = (locale: Locale, value: number) =>
  new Intl.NumberFormat(intlLocale(locale), {
    maximumFractionDigits: 2,
  }).format(value);

/** One period: its conversions, and the visitors who could convert. */
interface Period {
  /** Undefined without conversions. */
  readonly group: AttributionGroup | undefined;
  /** Null if the filter leaves no comparable visitors. */
  readonly visitors: number | null | undefined;
}

export function createAttributionMetricItems({
  locale,
  messages,
  purchases,
  counting,
  renewals,
  current,
  previous,
  exponent,
  comparisonLabel,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly purchases: boolean;
  /** For everything but purchases. */
  readonly counting: AttributionCounting;
  readonly renewals: boolean;
  readonly current: Period;
  /** Null without a comparison. */
  readonly previous: Period | null;
  readonly exponent: number;
  readonly comparisonLabel: string;
}): MetricSummaryItem[] {
  const labels = messages.attribution;
  const revenue = messages.revenue;
  const { group, visitors } = current;
  const metric = (
    id: string,
    label: string,
    icon: MetricSummaryItem["icon"],
    read: (from: Period) => number | null,
    show: (value: number | null, from: AttributionGroup | undefined) => string,
    detail: string,
    /** Null if a change is neither good nor bad. */
    lowerIsBetter: boolean | null = false,
  ): MetricSummaryItem => {
    const now = read(current);
    const item = { id, label, icon, value: show(now, group) };
    if (previous === null) return { ...item, detail };
    const before = read(previous);
    const change =
      now === null || before === null
        ? undefined
        : metricChange(now, before, lowerIsBetter ?? false);
    return {
      ...item,
      detail: `${comparisonLabel}: ${show(before, previous.group)}`,
      change:
        change && lowerIsBetter === null
          ? { ...change, tone: "neutral" }
          : change,
    };
  };
  const count = (value: number | null) => numberFormat(locale, value ?? 0);
  const ratio = (value: number | null) => formatRatio(value, locale);
  const minor = (value: string | undefined) =>
    formatMinorAmount(value ?? "0", exponent, locale);
  // The amount itself is exact; the number only serves the comparison.
  const amount = (
    key: "grossMinor" | "netMinor",
    label: string,
    icon: MetricSummaryItem["icon"],
    detail: string,
  ) =>
    metric(
      key,
      label,
      icon,
      (from) => Number(from.group?.[key] ?? 0),
      (_value, from) => minor(from?.[key]),
      detail,
    );

  const conversionRate = metric(
    "conversionRate",
    revenue.conversionRate,
    <RiPercentLine />,
    (from) =>
      from.visitors ? (from.group?.visitors ?? 0) / from.visitors : null,
    ratio,
    formatI18nTemplate(labels.conversionRateDetail, {
      converted: count(group?.visitors ?? 0),
      visitors: count(visitors ?? 0),
    }),
  );
  return [
    ...(purchases
      ? [
          metric(
            "orders",
            revenue.orders,
            <RiShoppingCartLine />,
            (from) => from.group?.conversions ?? 0,
            count,
            renewals ? labels.withRenewals : labels.withoutRenewals,
          ),
        ]
      : [
          metric(
            "conversions",
            labels.conversions,
            <RiTargetLine />,
            (from) => from.group?.conversions ?? 0,
            count,
            labels.countingDetails[counting],
          ),
          metric(
            "converted",
            labels.converted,
            <RiUserLine />,
            (from) => from.group?.visitors ?? 0,
            count,
            labels.convertedDetail,
          ),
        ]),
    visitors === null
      ? { ...conversionRate, detail: revenue.visitorsUnavailable }
      : conversionRate,
    ...(purchases
      ? [
          amount(
            "grossMinor",
            revenue.gross,
            <RiMoneyDollarCircleLine />,
            revenue.grossDetail,
          ),
          amount(
            "netMinor",
            revenue.net,
            <RiWalletLine />,
            formatI18nTemplate(labels.netDetail, {
              refunds: minor(group?.refundsMinor),
            }),
          ),
          metric(
            "averageValue",
            labels.averageValue,
            <RiPriceTag3Line />,
            ({ group: from }) =>
              from?.conversions
                ? Number(from.grossMinor) / from.conversions
                : null,
            (_value, from) =>
              formatMinorAverage(
                from?.grossMinor ?? "0",
                from?.conversions,
                exponent,
                locale,
              ),
            revenue.averageDetail,
          ),
        ]
      : []),
    metric(
      "averageTouches",
      labels.averageTouches,
      <RiFootprintLine />,
      (from) => from.group?.averageTouches ?? null,
      (value) => (value === null ? "—" : formatCredit(locale, value)),
      labels.averageTouchesDetail,
      null,
    ),
    metric(
      "averageDelay",
      labels.averageDelay,
      <RiTimeLine />,
      (from) => from.group?.averageDelayMs ?? null,
      (value) => formatDelay(locale, value),
      labels.averageDelayDetail,
      null,
    ),
    metric(
      "coverage",
      labels.coverage,
      <RiLinksLine />,
      ({ group: from }) =>
        from?.conversions ? from.attributed / from.conversions : null,
      ratio,
      formatI18nTemplate(labels.coverageDetail, {
        count: count(group ? group.conversions - group.attributed : 0),
      }),
    ),
  ];
}
