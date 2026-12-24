import { memo, useCallback, useMemo, useState } from "react";
import {
  EventTrendBarChart,
  type EventTrendBarChartProps,
} from "@insightflare/product-ui/charts";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { RiBarChartBoxLine } from "@remixicon/react";

import { useRevenueValuePresentation } from "@/components/dashboard/site-pages/revenue/revenue-labels";
import {
  type CompositionTrend,
  createComposition,
} from "@/components/dashboard/site-pages/revenue/revenue-trend";
import {
  ATTRIBUTION_MODELS,
  type AttributionModel,
  type AttributionReport,
  type AttributionRow,
} from "@/lib/attribution/report";
import { intlLocale } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { formatMinorAmount } from "@/lib/dashboard-api/client/revenue-format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { formatCredit } from "./attribution-metrics";
import { SectionSelect } from "./section-select";

type Measure = "conversions" | "grossMinor";

/** What each value is credited with over time, under one model. */
function creditTrend(
  report: AttributionReport | undefined,
  currency: string | null,
  model: AttributionModel,
  measure: Measure,
): CompositionTrend | undefined {
  if (!report?.trend) return undefined;
  const group = report.groups.find((item) => item.currency === currency);
  const points = (row: AttributionRow) =>
    (row.points ?? []).map(({ bucket, models }) => ({
      bucket,
      amount: Number(models[model]?.[measure] ?? 0),
    }));
  return {
    timestamps: report.trend.timestamps,
    items: (group?.items ?? []).map((row) => ({
      value: row.value,
      points: points(row),
    })),
    other: group?.other ? points(group.other) : null,
  };
}

/** Conversions or their amounts over time, by the channel they came from. */
export const AttributionTrendCard = memo(function AttributionTrendCard({
  locale,
  messages,
  window,
  comparison,
  comparisonLabel,
  report,
  previousReport,
  currency,
  exponent,
  loading,
  model,
  onModelChange,
  annotations,
}: Pick<EventTrendBarChartProps, "annotations"> & {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly window: TimeWindow;
  readonly comparison: TimeWindow | null;
  readonly comparisonLabel: string;
  /** By channel, with a trend. */
  readonly report: AttributionReport | undefined;
  readonly previousReport: AttributionReport | undefined;
  /** Null for conversions without an amount. */
  readonly currency: string | null;
  readonly exponent: number;
  readonly loading: boolean;
  readonly model: AttributionModel;
  readonly onModelChange: (model: AttributionModel) => void;
}) {
  const labels = messages.attribution;
  const revenue = messages.revenue;
  const purchases = currency !== null;
  const [chosen, setMeasure] = useState<Measure>("grossMinor");
  const measure = purchases ? chosen : "conversions";
  const amounts = measure === "grossMinor";
  const present = useRevenueValuePresentation("channel", locale, messages);

  const composed = useMemo(
    () =>
      createComposition(
        creditTrend(report, currency, model, measure),
        creditTrend(previousReport, currency, model, measure),
        {
          value: (value) =>
            value === null ? labels.unattributed : present(value).label,
          other: revenue.otherSeries,
        },
      ),
    [
      currency,
      labels,
      measure,
      model,
      present,
      previousReport,
      report,
      revenue.otherSeries,
    ],
  );

  const formatValue = useCallback(
    (value: number) =>
      amounts
        ? formatMinorAmount(String(value), exponent, locale)
        : formatCredit(locale, value),
    [amounts, exponent, locale],
  );
  const formatAxisValue = useMemo(() => {
    const formatter = new Intl.NumberFormat(intlLocale(locale), {
      notation: "compact",
      maximumFractionDigits: 1,
    });
    return (value: number) =>
      formatter.format(amounts ? value / 10 ** exponent : value);
  }, [amounts, exponent, locale]);

  const conversionsLabel = purchases ? revenue.orders : labels.conversions;
  return (
    <Card className="overflow-visible">
      <CardHeader className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <CardTitle className="inline-flex items-center gap-2">
            <RiBarChartBoxLine className="size-4" />
            {labels.trendTitle}
          </CardTitle>
          <AutoResizer initial={false} duration={0.2}>
            <AutoTransition
              initial={false}
              duration={0.15}
              transitionKey={model}
            >
              <p className="text-xs text-muted-foreground">
                {labels.modelDescriptions[model]}
              </p>
            </AutoTransition>
          </AutoResizer>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <AutoTransition
            initial={false}
            duration={0.15}
            transitionKey={purchases ? "measure" : "none"}
          >
            {purchases ? (
              <SectionSelect<Measure>
                label={labels.trendBy}
                value={measure}
                options={[
                  ["grossMinor", revenue.gross],
                  ["conversions", revenue.orders],
                ]}
                onChange={setMeasure}
              />
            ) : null}
          </AutoTransition>
          <SectionSelect
            label={labels.model}
            value={model}
            options={ATTRIBUTION_MODELS.map(
              (key) => [key, labels.models[key]] as const,
            )}
            onChange={onModelChange}
          />
        </div>
      </CardHeader>
      <CardContent>
        <EventTrendBarChart
          locale={locale}
          interval={window.interval}
          timeZone={window.timeZone}
          from={window.from}
          to={window.to}
          comparisonFrom={comparison?.from}
          comparisonTo={comparison?.to}
          currentPeriodLabel={messages.dashboardHeader.compareCurrentPeriod}
          comparisonLabel={comparisonLabel}
          annotations={annotations}
          annotationRange={window}
          data={composed.data}
          series={composed.series}
          comparisonData={composed.comparisonData}
          comparisonSeries={composed.comparisonData && composed.series}
          loading={loading}
          emptyLabel={messages.common.noData}
          cumulativeLabel={
            amounts
              ? revenue.cumulativeGross
              : purchases
                ? revenue.cumulativeOrders
                : labels.cumulativeConversions
          }
          totalLabel={amounts ? revenue.gross : conversionsLabel}
          formatValue={formatValue}
          formatAxisValue={formatAxisValue}
        />
      </CardContent>
    </Card>
  );
});
