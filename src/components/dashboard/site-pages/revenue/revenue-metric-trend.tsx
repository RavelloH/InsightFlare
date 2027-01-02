import { useMemo } from "react";
import { MetricAreaChart } from "@insightflare/product-ui/charts";
import { Spinner } from "@insightflare/ui/spinner";

import { numberFormat } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  formatMinorAverage,
  formatRatio,
} from "@/lib/dashboard-api/client/revenue-format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import type {
  RevenueCurrencyReport,
  RevenueReport,
} from "@/lib/revenue/report";

import { createMetricTrend, type TrendMetric } from "./revenue-trend";

export const trendMetricLabels = (
  labels: AppMessages["revenue"],
): Record<TrendMetric, string> => ({
  aov: labels.averageOrderValue,
  buyers: labels.buyers,
  conversion: labels.conversionRate,
  rpv: labels.revenuePerVisitor,
  netRpv: labels.netRevenuePerVisitor,
  refundRate: labels.refundRate,
});

export function RevenueMetricTrend({
  locale,
  messages,
  metric,
  window,
  exponent,
  report,
  previousReport,
  current,
  previous,
  comparisonLabel,
  loading,
}: {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly metric: TrendMetric;
  readonly window: TimeWindow;
  readonly exponent: number;
  readonly report: RevenueReport | undefined;
  readonly previousReport: RevenueReport | null;
  readonly current: RevenueCurrencyReport | undefined;
  readonly previous: RevenueCurrencyReport | undefined;
  readonly comparisonLabel: string;
  readonly loading: boolean;
}) {
  const labels = messages.revenue;
  const points = useMemo(
    () =>
      createMetricTrend(
        metric,
        report?.timestamps ?? [],
        current,
        report?.bucketVisitors ?? null,
      ),
    [current, metric, report],
  );
  const comparisonPoints = useMemo(
    () =>
      previousReport
        ? createMetricTrend(
            metric,
            previousReport.timestamps,
            previous,
            previousReport.bucketVisitors,
          )
        : undefined,
    [metric, previous, previousReport],
  );
  const format = (value: number) =>
    metric === "buyers"
      ? numberFormat(locale, value)
      : metric === "conversion" || metric === "refundRate"
        ? formatRatio(value, locale)
        : // Hundredths of a minor unit keep small averages apart from zero.
          formatMinorAverage(
            String(Math.round(value * 100)),
            100,
            exponent,
            locale,
          );
  const perVisitor = ["conversion", "rpv", "netRpv"].includes(metric);
  const label = trendMetricLabels(labels)[metric];
  return (
    <div className="relative h-[320px]">
      {loading ? (
        <div className="flex h-full items-center justify-center">
          <Spinner className="size-6" />
        </div>
      ) : points.some((point) => point.value !== null) ? (
        <MetricAreaChart
          locale={locale}
          timeZone={window.timeZone}
          interval={window.interval}
          points={points}
          comparisonPoints={comparisonPoints}
          comparisonLabel={comparisonLabel}
          comparisonColor="var(--color-muted-foreground)"
          color="var(--color-chart-1)"
          label={label}
          formatValue={format}
          animationKey={metric}
          edgeFade={false}
          showAxes
        />
      ) : (
        <p className="flex h-full items-center justify-center text-sm text-muted-foreground">
          {perVisitor && report?.bucketVisitors === null
            ? labels.visitorsUnavailable
            : messages.common.noData}
        </p>
      )}
    </div>
  );
}
