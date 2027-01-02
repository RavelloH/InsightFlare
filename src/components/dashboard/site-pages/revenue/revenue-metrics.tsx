import type {
  MetricSummaryChange,
  MetricSummaryItem,
} from "@insightflare/ui/metric-summary-grid";
import {
  RiArrowGoBackLine,
  RiLinksLine,
  RiMoneyDollarCircleLine,
  RiPercentLine,
  RiPriceTag3Line,
  RiShoppingCartLine,
  RiUserLine,
  RiWalletLine,
} from "@remixicon/react";

import { numberFormat } from "@/lib/dashboard/format";
import {
  formatMinorAmount,
  formatMinorAverage,
  formatRatio,
} from "@/lib/dashboard-api/client/revenue-format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { RevenueCurrencyReport } from "@/lib/revenue/report";

export function metricChange(
  current: number,
  previous: number,
  lowerIsBetter = false,
): MetricSummaryChange | undefined {
  if (!previous) return undefined;
  const percent = ((current - previous) / Math.abs(previous)) * 100;
  const rounded = Number(percent.toFixed(1));
  return {
    value: `${rounded > 0 ? "+" : ""}${percent.toFixed(1)}%`,
    direction: rounded > 0 ? "up" : rounded < 0 ? "down" : "flat",
    tone:
      rounded === 0
        ? "neutral"
        : rounded > 0 === lowerIsBetter
          ? "negative"
          : "positive",
  };
}

export function createRevenueMetricItems({
  locale,
  labels,
  report,
  previous,
  exponent,
  visitors,
  previousVisitors,
  comparisonLabel,
}: {
  readonly locale: Locale;
  readonly labels: AppMessages["revenue"];
  readonly report: RevenueCurrencyReport | undefined;
  /** Null without a comparison; undefined if it has no such currency. */
  readonly previous: RevenueCurrencyReport | null | undefined;
  readonly exponent: number;
  /** Null if the filter does not leave comparable visitors. */
  readonly visitors: number | null;
  readonly previousVisitors: number | null;
  readonly comparisonLabel: string;
}): MetricSummaryItem[] {
  const amount = (minor: string | null | undefined) =>
    minor === null ? "—" : formatMinorAmount(minor ?? "0", exponent, locale);
  const metric = (
    id: string,
    label: string,
    icon: MetricSummaryItem["icon"],
    read: (from: RevenueCurrencyReport) => string | number | null,
    options: { lowerIsBetter?: boolean; count?: boolean; detail?: string } = {},
  ): MetricSummaryItem => {
    const show = (value: string | number | null) =>
      options.count
        ? numberFormat(locale, Number(value))
        : amount(value === null ? null : String(value));
    const empty = id === "averageOrderValue" ? null : 0;
    const current = report ? read(report) : empty;
    if (previous === null)
      return { id, label, icon, value: show(current), detail: options.detail };
    const before = previous ? read(previous) : empty;
    return {
      id,
      label,
      icon,
      value: show(current),
      detail: `${comparisonLabel}: ${show(before)}`,
      change:
        current === null || before === null
          ? undefined
          : metricChange(
              Number(current),
              Number(before),
              options.lowerIsBetter,
            ),
    };
  };
  /** Orders in relation to the traffic of the same period. */
  const perVisitor = (
    id: string,
    label: string,
    icon: MetricSummaryItem["icon"],
    detail: string,
    ratio: (from: RevenueCurrencyReport | undefined, count: number) => number,
    show: (
      from: RevenueCurrencyReport | undefined,
      count: number | null,
    ) => string,
  ): MetricSummaryItem => {
    const value = show(report, visitors);
    if (visitors === null)
      return { id, label, icon, value, detail: labels.visitorsUnavailable };
    if (previous === null) return { id, label, icon, value, detail };
    return {
      id,
      label,
      icon,
      value,
      detail: `${comparisonLabel}: ${show(previous, previousVisitors)}`,
      change:
        visitors && previousVisitors
          ? metricChange(
              ratio(report, visitors),
              ratio(previous, previousVisitors),
            )
          : undefined,
    };
  };
  const identity = report?.identity;
  const orders = report?.orders ?? 0;
  const missing = identity?.missing ?? 0;
  const none = identity?.none ?? 0;
  return [
    metric(
      "gross",
      labels.gross,
      <RiMoneyDollarCircleLine />,
      (row) => row.grossMinor,
      { detail: labels.grossDetail },
    ),
    metric(
      "refunds",
      labels.refunds,
      <RiArrowGoBackLine />,
      (row) => row.refundsMinor,
      {
        lowerIsBetter: true,
        detail: formatI18nTemplate(labels.refundsDetail, {
          share: formatRatio(
            report && report.grossMinor !== "0"
              ? Number(report.refundsMinor) / Number(report.grossMinor)
              : null,
            locale,
          ),
        }),
      },
    ),
    metric("net", labels.net, <RiWalletLine />, (row) => row.netMinor, {
      detail: labels.netDetail,
    }),
    metric(
      "orders",
      labels.orders,
      <RiShoppingCartLine />,
      (row) => row.orders,
      {
        count: true,
        detail: formatI18nTemplate(labels.ordersDetail, {
          count: numberFormat(locale, report?.refunds ?? 0),
        }),
      },
    ),
    metric(
      "averageOrderValue",
      labels.averageOrderValue,
      <RiPriceTag3Line />,
      (row) => row.averageOrderValueMinor,
      { detail: labels.averageDetail },
    ),
    perVisitor(
      "conversionRate",
      labels.conversionRate,
      <RiPercentLine />,
      [
        formatI18nTemplate(labels.conversionDetail, {
          buyers: numberFormat(locale, report?.conversionBuyers ?? 0),
          visitors: numberFormat(locale, visitors ?? 0),
        }),
        ...(report?.ordersWithoutVisitor
          ? [
              formatI18nTemplate(labels.ordersWithoutVisitor, {
                count: numberFormat(locale, report.ordersWithoutVisitor),
              }),
            ]
          : []),
      ].join(" · "),
      (from, count) => (from?.conversionBuyers ?? 0) / count,
      (from, count) =>
        formatRatio(
          count ? (from?.conversionBuyers ?? 0) / count : null,
          locale,
        ),
    ),
    perVisitor(
      "revenuePerVisitor",
      labels.revenuePerVisitor,
      <RiUserLine />,
      labels.revenuePerVisitorDetail,
      (from, count) => Number(from?.grossMinor ?? 0) / count,
      (from, count) =>
        formatMinorAverage(from?.grossMinor ?? "0", count, exponent, locale),
    ),
    {
      id: "linkedOrders",
      label: labels.linkedOrders,
      icon: <RiLinksLine />,
      value: formatRatio(
        orders ? (orders - missing - none) / orders : null,
        locale,
      ),
      detail:
        missing || none
          ? formatI18nTemplate(labels.notLinked, {
              none: numberFormat(locale, none),
              missing: numberFormat(locale, missing),
            })
          : orders
            ? labels.allLinked
            : undefined,
    },
  ];
}
