import {
  type ComponentType,
  memo,
  useCallback,
  useMemo,
  useState,
} from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@insightflare/ui/chart";
import { Skeleton } from "@insightflare/ui/skeleton";
import { Spinner } from "@insightflare/ui/spinner";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Customized,
  XAxis,
  YAxis,
} from "recharts";

import { ChartAnnotationLayer } from "../annotations/chart-annotation-layer";
import {
  type ChartAnnotationOptions,
  useCategoricalAnnotationProps,
} from "../annotations/use-annotation-layer";
import { cn } from "../utils/cn";
import {
  CHART_GRID,
  CHART_MIN_TICK_GAP,
  CHART_TICK,
  ChartLegend,
  type ChartLegendItem,
  chartPlotMargin,
} from "./chart-chrome";
import { intlLocale, numberFormat } from "./chart-format";
import {
  type ChartAxisDateFormat,
  createChartAxisDateFormatter,
  createChartTooltipDateFormatter,
} from "./chart-time";
import type { ChartLocale as Locale, DashboardInterval } from "./types";
import {
  useAnimationOnChartSwitch,
  useChartVisibility,
} from "./use-chart-animation";

export interface ShareTrendAreaSeries {
  key: string;
  label: string;
  color: string;
  icon?: ComponentType<{ className?: string }>;
  isOther?: boolean;
}

export interface ShareTrendAreaPoint {
  timestampMs: number;
  totalVisitors: number;
  values: Readonly<Record<string, number>>;
}

export interface ShareTrendAreaChartProps extends ChartAnnotationOptions {
  data: ReadonlyArray<ShareTrendAreaPoint>;
  series: ReadonlyArray<ShareTrendAreaSeries>;
  locale: Locale;
  timeZone: string;
  interval: DashboardInterval;
  axisDateFormat?: ChartAxisDateFormat;
  syncId?: string;
  showLegend?: boolean;
  loading?: boolean;
  className?: string;
}

const SHARE_TREND_AREA_ANIMATION_DURATION = 280;
const LOADING_SERIES_KEY = "__share-trend-loading__";

const LOADING_SERIES: ShareTrendAreaSeries = {
  key: LOADING_SERIES_KEY,
  label: "",
  color: "var(--muted-foreground)",
};

const SHARE_TREND_LEGEND_SKELETON_COUNT = 6;

function ShareTrendLegendSkeleton() {
  return (
    <div
      aria-hidden="true"
      className="flex w-full flex-wrap justify-center gap-x-4 gap-y-2 px-2 pt-2"
    >
      {Array.from({ length: SHARE_TREND_LEGEND_SKELETON_COUNT }, (_, index) => (
        <Skeleton
          key={`share-trend-legend-skeleton-${index}`}
          className="h-4 w-20"
        />
      ))}
    </div>
  );
}

export const ShareTrendAreaChart = memo(function ShareTrendAreaChart({
  data,
  series,
  locale,
  timeZone,
  interval,
  axisDateFormat = "regular",
  syncId,
  showLegend = true,
  loading = false,
  className,
  annotations,
  annotationRange,
}: ShareTrendAreaChartProps) {
  const { containerRef, isVisible, hasMeasuredVisibility } =
    useChartVisibility("80px 0px");
  const [hasChartSize, setHasChartSize] = useState(false);
  const handleChartResize = useCallback((width: number, height: number) => {
    if (width <= 0 || height <= 0) return;
    setHasChartSize(true);
  }, []);
  const annotationLayer = useCategoricalAnnotationProps(
    data,
    { annotations, annotationRange },
    locale,
    timeZone,
    interval,
  );
  const renderSeries = useMemo(
    () => (series.length > 0 ? series : loading ? [LOADING_SERIES] : []),
    [loading, series],
  );
  const seriesByKey = useMemo(
    () => new Map(series.map((item) => [item.key, item] as const)),
    [series],
  );
  const chartData = useMemo(() => {
    const rows = data.map((point) => {
      const row: Record<string, number> = {
        timestampMs: Number.isFinite(point.timestampMs) ? point.timestampMs : 0,
        totalVisitors: Number.isFinite(point.totalVisitors)
          ? Math.max(0, point.totalVisitors)
          : 0,
      };

      for (const item of renderSeries) {
        const value = Number(point.values[item.key] ?? 0);
        row[item.key] = Number.isFinite(value) ? Math.max(0, value) : 0;
      }

      return row;
    });

    if (rows.length >= 2) return rows;

    if (rows.length === 1) {
      const first = rows[0] ?? {
        timestampMs: 0,
        totalVisitors: 0,
      };
      return [
        first,
        {
          ...first,
          timestampMs: first.timestampMs + 1,
        },
      ];
    }

    return [
      {
        timestampMs: 0,
        totalVisitors: 0,
        ...Object.fromEntries(renderSeries.map((item) => [item.key, 0])),
      },
      {
        timestampMs: 1,
        totalVisitors: 0,
        ...Object.fromEntries(renderSeries.map((item) => [item.key, 0])),
      },
    ];
  }, [data, renderSeries]);
  const chartConfig = useMemo(
    () =>
      renderSeries.reduce((config, item) => {
        config[item.key] = {
          label: item.label,
          color: item.color,
          icon: item.icon,
        };
        return config;
      }, {} as ChartConfig),
    [renderSeries],
  );
  const axisFormatter = useMemo(
    () =>
      createChartAxisDateFormatter(locale, interval, timeZone, axisDateFormat),
    [axisDateFormat, interval, locale, timeZone],
  );
  const tooltipFormatter = useMemo(
    () => createChartTooltipDateFormatter(locale, interval, timeZone),
    [interval, locale, timeZone],
  );
  const sharePercentFormatter = useMemo(
    () =>
      new Intl.NumberFormat(intlLocale(locale), {
        style: "percent",
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }),
    [locale],
  );
  const axisPercentFormatter = useMemo(
    () =>
      new Intl.NumberFormat(intlLocale(locale), {
        style: "percent",
        maximumFractionDigits: 0,
      }),
    [locale],
  );
  const shareChartSwitchKey = useMemo(() => {
    const firstTimestamp = chartData[0]?.timestampMs ?? 0;
    const lastTimestamp = chartData[chartData.length - 1]?.timestampMs ?? 0;
    return `${interval}:${renderSeries.map((item) => item.key).join(",")}:${chartData.length}:${firstTimestamp}:${lastTimestamp}`;
  }, [chartData, interval, renderSeries]);
  const isAnimationActive = useAnimationOnChartSwitch({
    switchKey: shareChartSwitchKey,
    hasData: series.length > 0 && data.length > 0,
    isVisible,
    hasMeasuredVisibility,
  });

  const legendItems = useMemo<ChartLegendItem[]>(
    () =>
      series.map((item) => {
        const SeriesIcon = item.icon;
        return {
          key: item.key,
          label: item.label,
          color: item.color,
          content: SeriesIcon ? (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <SeriesIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{item.label}</span>
            </span>
          ) : undefined,
        };
      }),
    [series],
  );
  const showLegendSkeleton = loading && series.length === 0;
  const legendTransitionKey = showLegendSkeleton
    ? "loading"
    : legendItems.length > 0
      ? "content"
      : "empty";

  return (
    <div ref={containerRef} className="w-full min-w-0">
      <div className="relative w-full">
        <ChartContainer
          config={chartConfig}
          className={cn(
            showLegend ? "h-[312px]" : "h-[360px]",
            "w-full aspect-auto transition-opacity duration-200",
            hasChartSize ? "opacity-100" : "opacity-0",
            loading
              ? "[&_.recharts-area-area]:brightness-50"
              : "[&_.recharts-area-area]:brightness-100",
            className,
          )}
          onChartResize={handleChartResize}
        >
          <AreaChart
            accessibilityLayer
            data={chartData}
            margin={chartPlotMargin(true, 12)}
            syncId={syncId}
            syncMethod="index"
            stackOffset="expand"
          >
            <CartesianGrid {...CHART_GRID} />
            <XAxis
              dataKey="timestampMs"
              tickFormatter={(value) =>
                axisFormatter.format(new Date(Number(value ?? 0)))
              }
              tickLine={false}
              axisLine={false}
              tick={CHART_TICK}
              tickMargin={8}
              minTickGap={CHART_MIN_TICK_GAP}
            />
            <YAxis
              domain={[0, 1]}
              tickFormatter={(value) =>
                axisPercentFormatter.format(Number(value ?? 0))
              }
              tickLine={false}
              axisLine={false}
              tick={CHART_TICK}
              width={44}
            />
            <ChartTooltip
              cursor={{
                stroke: "var(--muted-foreground)",
                strokeOpacity: 0.5,
                strokeWidth: 1,
              }}
              content={
                <ChartTooltipContent
                  className="min-w-[16rem]"
                  indicator="line"
                  labelFormatter={(value, payload) => {
                    const timestamp = Number(
                      payload?.[0]?.payload?.timestampMs ?? value ?? 0,
                    );
                    return tooltipFormatter.format(new Date(timestamp));
                  }}
                  formatter={(value, name, _item, _index, payload) => {
                    const row = payload as unknown as Record<string, number>;
                    const seriesKey = String(name ?? "");
                    const numeric = Math.max(
                      0,
                      Number(row[seriesKey] ?? value ?? 0),
                    );
                    const totalVisitors = Math.max(
                      0,
                      Number(row.totalVisitors ?? 0),
                    );
                    const share =
                      totalVisitors > 0 ? numeric / totalVisitors : 0;
                    const currentSeries = seriesByKey.get(seriesKey);
                    const SeriesIcon = currentSeries?.icon;

                    return (
                      <div className="flex w-full items-center gap-3">
                        <span className="inline-flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
                          {SeriesIcon ? (
                            <SeriesIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          ) : (
                            <span
                              className="h-2.5 w-2.5 shrink-0 rounded-none"
                              style={{
                                backgroundColor: currentSeries?.color,
                              }}
                            />
                          )}
                          <span className="truncate text-muted-foreground">
                            {currentSeries?.label ?? seriesKey}
                          </span>
                        </span>
                        <span className="ml-auto min-w-[7.5rem] shrink-0 whitespace-nowrap text-right font-mono text-foreground tabular-nums">
                          {numberFormat(locale, numeric)} ·{" "}
                          {share < 0.1 ? "\u00a0" : ""}
                          {sharePercentFormatter.format(share)}
                        </span>
                      </div>
                    );
                  }}
                />
              }
            />
            {renderSeries.map((item) => (
              <Area
                key={item.key}
                dataKey={item.key}
                type="monotone"
                fill={item.color}
                fillOpacity={
                  item.key === LOADING_SERIES_KEY
                    ? 0
                    : item.isOther
                      ? 0.18
                      : 0.42
                }
                stroke={item.color}
                strokeOpacity={item.key === LOADING_SERIES_KEY ? 0.3 : 1}
                strokeWidth={1.6}
                dot={false}
                activeDot={false}
                stackId="share"
                isAnimationActive={isAnimationActive}
                animationDuration={
                  isAnimationActive ? SHARE_TREND_AREA_ANIMATION_DURATION : 0
                }
              />
            ))}
            {hasChartSize && annotationLayer ? (
              <Customized
                component={<ChartAnnotationLayer {...annotationLayer} />}
              />
            ) : null}
          </AreaChart>
        </ChartContainer>
        <AutoTransition
          initial={false}
          aria-hidden={!loading && hasChartSize}
          className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-muted-foreground"
          transitionKey={loading || !hasChartSize ? "loading" : "ready"}
          duration={0.2}
          presenceMode="sync"
        >
          {loading || !hasChartSize ? (
            <Spinner key="share-trend-loading-indicator" className="size-5" />
          ) : null}
        </AutoTransition>
      </div>
      {showLegend ? (
        <AutoTransition
          className="w-full min-w-0"
          initial={false}
          transitionKey={legendTransitionKey}
          duration={0.2}
          type="crossFade"
        >
          {showLegendSkeleton ? (
            <ShareTrendLegendSkeleton key="loading" />
          ) : legendItems.length > 0 ? (
            <ChartLegend key="content" items={legendItems} />
          ) : null}
        </AutoTransition>
      ) : null}
    </div>
  );
});
