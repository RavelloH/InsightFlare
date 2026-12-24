import type { MetricSummaryItem } from "@insightflare/ui/metric-summary-grid";
import {
  RiArrowGoBackLine,
  RiFootprintLine,
  RiLinkUnlinkM,
  RiMoneyDollarCircleLine,
  RiShoppingCartLine,
  RiTargetLine,
  RiTimeLine,
  RiUserLine,
  RiWalletLine,
} from "@remixicon/react";

import { metricChange } from "@/components/dashboard/site-pages/revenue/revenue-metrics";
import type { AttributionGroup } from "@/lib/attribution/report";
import {
  durationFormat,
  intlLocale,
  numberFormat,
} from "@/lib/dashboard/format";
import {
  formatMinorAmount,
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

export function createAttributionMetricItems({
  locale,
  messages,
  purchases,
  renewals,
  group,
  previous,
  exponent,
  comparisonLabel,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly purchases: boolean;
  readonly renewals: boolean;
  readonly group: AttributionGroup | undefined;
  /** Null without a comparison; undefined if it has no conversions. */
  readonly previous: AttributionGroup | null | undefined;
  readonly exponent: number;
  readonly comparisonLabel: string;
}): MetricSummaryItem[] {
  const labels = messages.attribution;
  const revenue = messages.revenue;
  const metric = (
    id: string,
    label: string,
    icon: MetricSummaryItem["icon"],
    read: (from: AttributionGroup) => number | null,
    show: (value: number | null, from: AttributionGroup | undefined) => string,
    detail: string,
    /** Null if a change is neither good nor bad. */
    lowerIsBetter: boolean | null = false,
  ): MetricSummaryItem => {
    const current = group ? read(group) : null;
    const item = { id, label, icon, value: show(current, group) };
    if (previous === null) return { ...item, detail };
    const before = previous ? read(previous) : null;
    const change =
      current === null || before === null
        ? undefined
        : metricChange(current, before, lowerIsBetter ?? false);
    return {
      ...item,
      detail: `${comparisonLabel}: ${show(before, previous)}`,
      change:
        change && lowerIsBetter === null
          ? { ...change, tone: "neutral" }
          : change,
    };
  };
  const count = (value: number | null) => numberFormat(locale, value ?? 0);
  // The amount itself is exact; the number only serves the comparison.
  const amount = (
    key: "grossMinor" | "refundsMinor" | "netMinor",
    label: string,
    icon: MetricSummaryItem["icon"],
    detail: string,
    lowerIsBetter = false,
  ) =>
    metric(
      key,
      label,
      icon,
      (from) => Number(from[key]),
      (_value, from) => formatMinorAmount(from?.[key] ?? "0", exponent, locale),
      detail,
      lowerIsBetter,
    );
  const unattributed = (from: AttributionGroup) =>
    from.conversions - from.attributed;

  return [
    ...(purchases
      ? [
          metric(
            "orders",
            revenue.orders,
            <RiShoppingCartLine />,
            (from) => from.conversions,
            count,
            renewals ? labels.withRenewals : labels.withoutRenewals,
          ),
          metric(
            "buyers",
            labels.buyers,
            <RiUserLine />,
            (from) => from.visitors,
            count,
            labels.buyersDetail,
          ),
          amount(
            "grossMinor",
            revenue.gross,
            <RiMoneyDollarCircleLine />,
            revenue.grossDetail,
          ),
          amount(
            "refundsMinor",
            revenue.refunds,
            <RiArrowGoBackLine />,
            formatI18nTemplate(revenue.refundsDetail, {
              share: formatRatio(
                group && group.grossMinor !== "0"
                  ? Number(group.refundsMinor) / Number(group.grossMinor)
                  : null,
                locale,
              ),
            }),
            true,
          ),
          amount("netMinor", revenue.net, <RiWalletLine />, revenue.netDetail),
        ]
      : [
          metric(
            "conversions",
            labels.conversions,
            <RiTargetLine />,
            (from) => from.conversions,
            count,
            labels.conversionsDetail,
          ),
        ]),
    metric(
      "averageTouches",
      labels.averageTouches,
      <RiFootprintLine />,
      (from) => from.averageTouches,
      (value) => (value === null ? "—" : formatCredit(locale, value)),
      labels.averageTouchesDetail,
      null,
    ),
    metric(
      "averageDelay",
      labels.averageDelay,
      <RiTimeLine />,
      (from) => from.averageDelayMs,
      (value) => formatDelay(locale, value),
      labels.averageDelayDetail,
      null,
    ),
    metric(
      "unattributed",
      labels.unattributed,
      <RiLinkUnlinkM />,
      (from) =>
        from.conversions ? unattributed(from) / from.conversions : null,
      (value) => formatRatio(value, locale),
      formatI18nTemplate(labels.unattributedDetail, {
        count: count(group ? unattributed(group) : 0),
      }),
      true,
    ),
  ];
}
