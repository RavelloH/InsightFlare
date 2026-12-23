import { memo, useCallback, useMemo, useState } from "react";
import {
  EventTrendBarChart,
  RevenueTrendChart,
  type RevenueTrendChartProps,
} from "@insightflare/product-ui/charts";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@insightflare/ui/tabs";
import { RiMoneyDollarCircleLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { fetchRevenueBreakdownTrend } from "@/lib/dashboard/client/data/revenue";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { intlLocale } from "@/lib/dashboard/format";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { formatMinorAmount } from "@/lib/dashboard-api/client/revenue-format";
import type { FilterDocument } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { revenueRowActive } from "@/lib/revenue/filters";
import {
  REVENUE_DIMENSIONS,
  type RevenueCurrencyReport,
  type RevenueDimension,
  type RevenueReport,
} from "@/lib/revenue/report";

import {
  revenueDimensionLabels,
  useRevenueValuePresentation,
} from "./revenue-labels";
import {
  createOrderSeries,
  createOrderTrend,
  createRevenueComposition,
  createRevenueTrend,
} from "./revenue-trend";

const VIEWS = ["revenue", "composition", "orders"] as const;
type View = (typeof VIEWS)[number];

interface Period {
  readonly window: TimeWindow;
  readonly filters: FilterDocument;
}

export interface RevenueTrendCardProps extends Pick<
  RevenueTrendChartProps,
  "annotations" | "annotationRange"
> {
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly window: TimeWindow;
  readonly filters: FilterDocument;
  readonly comparison: Period | null;
  readonly comparisonLabel: string;
  readonly currency: string;
  readonly converted: boolean;
  readonly exponent: number;
  readonly report: RevenueReport | undefined;
  readonly previousReport: RevenueReport | null;
  readonly current: RevenueCurrencyReport | undefined;
  readonly previous: RevenueCurrencyReport | undefined;
  readonly enabled: boolean;
  readonly loading: boolean;
  /** Filter by the value, or no longer with `null`. */
  readonly onSelect: (
    dimension: RevenueDimension,
    value: string | null,
  ) => void;
}

/** The same orders over time: amounts, what they consist of, or their count. */
export const RevenueTrendCard = memo(function RevenueTrendCard({
  locale,
  messages,
  siteId,
  window,
  filters,
  comparison,
  comparisonLabel,
  currency,
  converted,
  exponent,
  report,
  previousReport,
  current,
  previous,
  enabled,
  loading,
  onSelect,
  annotations,
  annotationRange,
}: RevenueTrendCardProps) {
  const labels = messages.revenue;
  const [view, setView] = useState<View>("revenue");
  const [dimension, setDimension] = useState<RevenueDimension>("channel");
  const present = useRevenueValuePresentation(dimension, locale, messages);
  const dimensionLabels = revenueDimensionLabels(messages);
  const viewLabels: Record<View, string> = {
    revenue: labels.viewRevenue,
    composition: labels.viewComposition,
    orders: labels.orders,
  };

  const periodKey = ({ window: range, filters: selected }: Period) => [
    range.from,
    range.to,
    range.interval,
    range.timeZone,
    filterQueryKey(selected),
  ];
  const composition = useQuery({
    queryKey: [
      "dashboard",
      "revenue-composition",
      siteId,
      currency,
      converted,
      dimension,
      ...periodKey({ window, filters }),
      ...(comparison ? periodKey(comparison) : []),
    ],
    queryFn: async ({ signal }) => {
      const read = (period: Period) =>
        fetchRevenueBreakdownTrend(siteId, period.window, period.filters, {
          currency,
          converted,
          dimension,
          signal,
        });
      const [now, before] = await Promise.all([
        read({ window, filters }),
        comparison ? read(comparison) : undefined,
      ]);
      return { now, before };
    },
    enabled: enabled && view === "composition",
  });

  const formatAmount = useCallback(
    (minor: string) => formatMinorAmount(minor, exponent, locale),
    [exponent, locale],
  );
  const formatValue = useCallback(
    (minor: number) => formatAmount(String(minor)),
    [formatAmount],
  );
  const formatAxisValue = useMemo(() => {
    const formatter = new Intl.NumberFormat(intlLocale(locale), {
      notation: "compact",
      maximumFractionDigits: 1,
    });
    return (minor: number) => formatter.format(minor / 10 ** exponent);
  }, [exponent, locale]);

  const timestamps = report?.timestamps;
  const previousTimestamps = previousReport?.timestamps;
  const revenue = useMemo(
    () => ({
      data: createRevenueTrend(timestamps ?? [], current),
      comparisonData:
        previousTimestamps && createRevenueTrend(previousTimestamps, previous),
    }),
    [current, previous, previousTimestamps, timestamps],
  );
  const orders = useMemo(
    () => ({
      series: createOrderSeries(labels.orders),
      data: createOrderTrend(timestamps ?? [], current),
      comparisonData:
        previousTimestamps && createOrderTrend(previousTimestamps, previous),
    }),
    [current, labels.orders, previous, previousTimestamps, timestamps],
  );
  const composed = useMemo(
    () =>
      createRevenueComposition(
        composition.data?.now,
        composition.data?.before,
        {
          value: (value) => present(value).label,
          other: labels.otherSeries,
        },
      ),
    [composition.data, labels.otherSeries, present],
  );

  const shared = {
    locale,
    interval: window.interval,
    timeZone: window.timeZone,
    annotations,
    annotationRange,
  };
  const bars = {
    ...shared,
    from: window.from,
    to: window.to,
    comparisonFrom: comparison?.window.from,
    comparisonTo: comparison?.window.to,
    currentPeriodLabel: messages.dashboardHeader.compareCurrentPeriod,
    comparisonLabel,
  };
  return (
    <Card className="overflow-visible">
      <CardHeader className="flex flex-wrap items-center justify-between gap-3">
        <CardTitle className="inline-flex items-center gap-2">
          <RiMoneyDollarCircleLine className="size-4" />
          {labels.trendTitle}
        </CardTitle>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {view === "composition" ? (
            <Select
              value={dimension}
              onValueChange={(value) => setDimension(value as RevenueDimension)}
            >
              <SelectTrigger aria-label={labels.compositionBy}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {REVENUE_DIMENSIONS.map((item) => (
                  <SelectItem key={item} value={item}>
                    {dimensionLabels[item]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <Tabs value={view} onValueChange={(value) => setView(value as View)}>
            <TabsList aria-label={labels.trendTitle}>
              {VIEWS.map((item) => (
                <TabsTrigger key={item} value={item}>
                  {viewLabels[item]}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
      </CardHeader>
      <CardContent>
        {view === "revenue" ? (
          <RevenueTrendChart
            {...shared}
            {...revenue}
            exponent={exponent}
            formatAmount={formatAmount}
            labels={{
              gross: labels.gross,
              refunds: labels.refunds,
              net: labels.net,
              cumulative: labels.cumulative,
              empty: messages.common.noData,
              currentPeriod: messages.dashboardHeader.compareCurrentPeriod,
              comparison: comparisonLabel,
            }}
            loading={loading}
          />
        ) : view === "orders" ? (
          <EventTrendBarChart
            {...bars}
            data={orders.data}
            series={orders.series}
            comparisonData={orders.comparisonData}
            comparisonSeries={orders.comparisonData && orders.series}
            loading={loading}
            emptyLabel={messages.common.noData}
            cumulativeLabel={labels.cumulativeOrders}
            totalLabel={labels.orders}
          />
        ) : (
          <EventTrendBarChart
            {...bars}
            data={composed.data}
            series={composed.series}
            comparisonData={composed.comparisonData}
            comparisonSeries={composed.comparisonData && composed.series}
            loading={composition.isPending || composition.isFetching}
            emptyLabel={
              composition.isError ? labels.loadFailed : messages.common.noData
            }
            cumulativeLabel={labels.cumulativeGross}
            totalLabel={labels.gross}
            formatValue={formatValue}
            formatAxisValue={formatAxisValue}
            onSelectEvent={(value) =>
              onSelect(
                dimension,
                revenueRowActive(filters, dimension, value) ? null : value,
              )
            }
          />
        )}
      </CardContent>
    </Card>
  );
});
