import { memo, useMemo, useState } from "react";
import {
  createEventTrendChartData,
  createEventTrendChartSeries,
  EventTrendBarChart,
} from "@insightflare/product-ui/charts";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@insightflare/ui/tabs";
import { RiBarChartLine } from "@remixicon/react";

import type { AiUsageReport } from "@/lib/ai/config";
import { numberFormat } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import type { UsageDimension } from "./ai-usage-breakdown";

const DAY_MS = 86_400_000;
type Measure = "amount" | "requests";

/** One bar for each UTC day, as the limits start again at 00:00 UTC. */
export const AiUsageTrendCard = memo(function AiUsageTrendCard({
  report,
  loading,
  unitName,
  nameOf,
  locale,
  messages,
}: {
  report: AiUsageReport | undefined;
  loading: boolean;
  unitName: string;
  nameOf: (dimension: UsageDimension, id: string) => string;
  locale: Locale;
  messages: AppMessages;
}) {
  const t = messages.aiUsage;
  const [measure, setMeasure] = useState<Measure>("amount");
  const to = report ? Date.parse(report.lastDay) + DAY_MS : 0;
  const from = report ? to - report.days * DAY_MS : 0;
  const { data, series } = useMemo(() => {
    const totals = new Map<string, number>();
    const byDay = new Map<number, Record<string, number>>();
    for (const point of report?.points ?? []) {
      const value = point[measure];
      const day = Date.parse(point.day);
      byDay.set(day, { ...byDay.get(day), [point.feature]: value });
      totals.set(point.feature, (totals.get(point.feature) ?? 0) + value);
    }
    const chartSeries = createEventTrendChartSeries(
      [...totals]
        .sort(([, a], [, b]) => b - a)
        .map(([feature, events]) => ({
          key: feature,
          eventName: feature,
          label: nameOf("feature", feature),
          events,
          sessions: 0,
          visitors: 0,
        })),
      "",
    );
    // Days without a request are part of the chart.
    const days = totals.size > 0 ? (report?.days ?? 0) : 0;
    const chartData = createEventTrendChartData(
      Array.from({ length: days }, (_, index) => {
        const timestampMs = from + index * DAY_MS;
        const eventsBySeries = byDay.get(timestampMs) ?? {};
        return {
          bucket: index,
          timestampMs,
          totalEvents: Object.values(eventsBySeries).reduce(
            (sum, value) => sum + value,
            0,
          ),
          eventsBySeries,
        };
      }),
      chartSeries,
    );
    return { data: chartData, series: chartSeries };
  }, [from, measure, nameOf, report]);
  return (
    <Card className="overflow-visible">
      <CardHeader className="flex flex-wrap items-center justify-between gap-3">
        <CardTitle className="inline-flex items-center gap-2">
          <RiBarChartLine className="size-4" />
          {t.trend}
        </CardTitle>
        <Tabs
          value={measure}
          onValueChange={(value) => setMeasure(value as Measure)}
        >
          <TabsList aria-label={t.trend}>
            <TabsTrigger value="amount">{t.usage}</TabsTrigger>
            <TabsTrigger value="requests">{t.requests}</TabsTrigger>
          </TabsList>
        </Tabs>
      </CardHeader>
      <CardContent>
        <EventTrendBarChart
          data={data}
          series={series}
          locale={locale}
          from={from}
          to={to}
          interval="day"
          timeZone="UTC"
          loading={loading}
          emptyLabel={t.empty}
          cumulativeLabel={measure === "amount" ? t.total : t.totalRequests}
          totalLabel={measure === "amount" ? unitName : t.requests}
          formatValue={(value) => numberFormat(locale, Math.round(value))}
        />
      </CardContent>
    </Card>
  );
});
