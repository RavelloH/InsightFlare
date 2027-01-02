import { memo, useMemo } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import {
  type ChartConfig,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
} from "@insightflare/ui/chart";
import { Spinner } from "@insightflare/ui/spinner";
import { Tabs, TabsList, TabsTrigger } from "@insightflare/ui/tabs";
import { RiLineChartLine } from "@remixicon/react";
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";

import {
  CHART_GRID,
  CHART_LEGEND_CONTENT_CLASS,
  CHART_MIN_TICK_GAP,
  CHART_TICK,
  chartPlotMargin,
} from "../charts/chart-chrome";
import { numberFormat, percentFormat } from "../charts/chart-format";
import {
  buildRetentionCurve,
  buildRetentionTrend,
  type RetentionChartData,
  type RetentionChartRow,
  type RetentionChartView,
  retentionLastObservedPeriod,
  type RetentionSeries,
  retentionTrendPeriods,
  type RetentionValueMode,
} from "./retention-chart-model";
import {
  type RetentionComparisonViewModel,
  type RetentionLabels,
  retentionPeriodLabel,
  type RetentionViewModel,
} from "./retention-model";

const COHORT_COLORS = [
  "var(--color-chart-1)",
  "var(--color-chart-2)",
  "var(--color-chart-5)",
];
const PERIOD_COLORS = [
  "var(--color-chart-4)",
  "var(--color-chart-1)",
  "var(--color-chart-5)",
  "var(--color-chart-2)",
];
const PERIOD_COMPARISON_COLORS = [
  "var(--color-chart-secondary-4)",
  "var(--color-chart-secondary-1)",
  "var(--color-chart-secondary-5)",
  "var(--color-chart-secondary-2)",
];

function seriesColor(series: RetentionSeries): string {
  if (series.kind === "cohort")
    return COHORT_COLORS[series.slot % COHORT_COLORS.length]!;
  const colors = series.comparison ? PERIOD_COMPARISON_COLORS : PERIOD_COLORS;
  return colors[series.slot % colors.length]!;
}

function seriesName(
  series: RetentionSeries,
  labels: RetentionLabels,
  comparisonLabel: string,
): string {
  const name =
    series.kind === "overall"
      ? labels.overallRetention
      : series.kind === "cohort"
        ? (series.label ?? "")
        : retentionPeriodLabel(labels, series.period ?? 0);
  return series.comparison ? `${comparisonLabel} · ${name}` : name;
}

export interface RetentionChartProps {
  readonly locale: string;
  readonly labels: RetentionLabels;
  readonly viewModel: RetentionViewModel;
  readonly comparisonViewModel?: RetentionComparisonViewModel | null;
  readonly comparisonLabel?: string;
  readonly granularity: string;
  readonly view: RetentionChartView;
  readonly onViewChange: (view: RetentionChartView) => void;
  readonly valueMode: RetentionValueMode;
  readonly onValueModeChange: (mode: RetentionValueMode) => void;
  readonly selectedPeriod: number | null;
  readonly selectedCohorts: readonly number[];
  readonly onClearCohorts: () => void;
  readonly loading?: boolean;
  /** For rows that are not dates, which have no trend over time. */
  readonly curveOnly?: boolean;
}

export const RetentionChart = memo(function RetentionChart({
  locale,
  labels,
  viewModel,
  comparisonViewModel,
  comparisonLabel = "Comparison",
  granularity,
  view,
  onViewChange,
  valueMode,
  onValueModeChange,
  selectedPeriod,
  selectedCohorts,
  onClearCohorts,
  loading = false,
  curveOnly = false,
}: RetentionChartProps) {
  const data = useMemo<RetentionChartData>(
    () =>
      view === "curve"
        ? buildRetentionCurve(viewModel, comparisonViewModel, selectedCohorts)
        : buildRetentionTrend(
            viewModel,
            comparisonViewModel,
            retentionTrendPeriods(
              granularity,
              selectedPeriod,
              retentionLastObservedPeriod(viewModel),
            ),
          ),
    [
      view,
      viewModel,
      comparisonViewModel,
      selectedCohorts,
      granularity,
      selectedPeriod,
    ],
  );
  const chartData = useMemo(
    () =>
      data.rows.map((row) => {
        const values: Record<string, number | null> = {};
        for (const series of data.series) {
          const point = row.points[series.key];
          values[series.key] = point
            ? valueMode === "rate"
              ? point.rate
              : point.visitors
            : null;
        }
        return { x: row.x, row, ...values };
      }),
    [data, valueMode],
  );
  const chartConfig = useMemo<ChartConfig>(
    () =>
      Object.fromEntries(
        data.series.map((series) => [
          series.key,
          {
            label: seriesName(series, labels, comparisonLabel),
            color: seriesColor(series),
          },
        ]),
      ),
    [data.series, labels, comparisonLabel],
  );
  const formatValue = (value: number) =>
    valueMode === "rate"
      ? percentFormat(locale, value)
      : numberFormat(locale, value);
  const tickLabel = (value: number) =>
    view === "curve"
      ? retentionPeriodLabel(labels, value)
      : (data.rows[value]?.label ?? "");

  return (
    <Card>
      <CardHeader className="gap-3 md:grid-cols-[1fr_auto]">
        <div className="space-y-1">
          <CardTitle className="inline-flex items-center gap-2">
            <RiLineChartLine className="size-4" />
            {view === "curve" ? labels.curveTitle : labels.trendTitle}
          </CardTitle>
          <CardDescription>
            {view === "curve" ? labels.curveSubtitle : labels.trendSubtitle}
          </CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-2 md:justify-self-end">
          {view === "curve" && selectedCohorts.length > 0 ? (
            <Button variant="outline" size="sm" onClick={onClearCohorts}>
              {labels.clearSelection}
            </Button>
          ) : null}
          {curveOnly ? null : (
            <Tabs
              value={view}
              onValueChange={(next) => onViewChange(next as RetentionChartView)}
            >
              <TabsList>
                <TabsTrigger value="curve">{labels.viewCurve}</TabsTrigger>
                <TabsTrigger value="trend">{labels.viewTrend}</TabsTrigger>
              </TabsList>
            </Tabs>
          )}
          <Tabs
            value={valueMode}
            onValueChange={(next) =>
              onValueModeChange(next as RetentionValueMode)
            }
          >
            <TabsList>
              <TabsTrigger value="rate">{labels.valueRate}</TabsTrigger>
              <TabsTrigger value="count">{labels.valueCount}</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
      </CardHeader>
      <CardContent>
        <div className="relative">
          <ChartContainer
            className="aspect-auto h-[300px] w-full"
            config={chartConfig}
          >
            <LineChart
              accessibilityLayer
              data={chartData}
              margin={chartPlotMargin(true, 12)}
            >
              <CartesianGrid {...CHART_GRID} />
              <XAxis
                dataKey="x"
                tickFormatter={(value) => tickLabel(Number(value))}
                tickLine={false}
                axisLine={false}
                tick={CHART_TICK}
                tickMargin={8}
                minTickGap={CHART_MIN_TICK_GAP}
              />
              <YAxis
                tickFormatter={(value) => formatValue(Number(value))}
                tickLine={false}
                axisLine={false}
                tick={CHART_TICK}
                width={64}
              />
              <ChartTooltip
                cursor={false}
                content={
                  <ChartTooltipContent
                    className="min-w-[16rem]"
                    indicator="line"
                    labelFormatter={(_, payload) => {
                      const row = payload?.[0]?.payload?.row as
                        RetentionChartRow | undefined;
                      if (!row) return "";
                      const title = tickLabel(row.x);
                      return row.comparisonLabel
                        ? `${title} · ${comparisonLabel}: ${row.comparisonLabel}`
                        : title;
                    }}
                    formatter={(_, name, item) => {
                      const { points } = item.payload.row as RetentionChartRow;
                      const key = String(item.dataKey);
                      const point = points[key];
                      const other = points[`${key}Comparison`];
                      const delta =
                        point && other ? (point.rate - other.rate) * 100 : null;
                      return (
                        <div className="flex w-full items-center justify-between gap-3">
                          <span className="text-muted-foreground">
                            {String(name ?? "")}
                          </span>
                          <span className="font-mono text-foreground tabular-nums">
                            {point
                              ? `${percentFormat(locale, point.rate)} · ${numberFormat(locale, point.visitors)}/${numberFormat(locale, point.base)}`
                              : "--"}
                            {delta === null
                              ? ""
                              : ` · ${delta >= 0 ? "+" : ""}${delta.toFixed(1)} ${labels.percentagePoints}`}
                          </span>
                        </div>
                      );
                    }}
                  />
                }
              />
              <ChartLegend
                content={
                  <ChartLegendContent
                    className={`pt-4 ${CHART_LEGEND_CONTENT_CLASS}`}
                  />
                }
              />
              {data.series.map((series) => (
                <Line
                  key={series.key}
                  type="linear"
                  dataKey={series.key}
                  name={seriesName(series, labels, comparisonLabel)}
                  legendType="rect"
                  stroke={seriesColor(series)}
                  strokeWidth={series.key === "overall" ? 2.4 : 1.8}
                  strokeDasharray={series.comparison ? "6 4" : undefined}
                  dot={{ r: 2, fill: seriesColor(series) }}
                  activeDot={{ r: 4 }}
                  connectNulls={false}
                />
              ))}
            </LineChart>
          </ChartContainer>
          <AutoTransition
            initial={false}
            aria-hidden={!loading}
            className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-muted-foreground"
            transitionKey={loading ? "loading" : "ready"}
            duration={0.2}
            presenceMode="sync"
          >
            {loading ? (
              <Spinner key="retention-loading-indicator" className="size-5" />
            ) : null}
          </AutoTransition>
        </div>
      </CardContent>
    </Card>
  );
});
