import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import {
  calculateChartYAxisWidth,
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipIndicator,
  createChartNumberFormatter,
} from "@insightflare/ui/chart";
import { Spinner } from "@insightflare/ui/spinner";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Customized,
  ReferenceLine,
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
  chartPlotMargin,
} from "./chart-chrome";
import { buildDisplayCategoryPalette } from "./chart-colors";
import { intlLocale, numberFormat } from "./chart-format";
import {
  createChartAxisDateFormatter,
  createChartTooltipDateFormatter,
} from "./chart-time";
import { addZonedInterval, startOfZonedInterval } from "./time-zone";
import { TrendLegend } from "./trend-legend";
import type {
  ChartLocale as Locale,
  DashboardInterval,
  EventsTrendData,
  EventTrendSeries,
} from "./types";
export const EVENT_TREND_MAX_SERIES = 18;
const MAX_INITIAL_CHART_POINTS = 2_000;
const COMPARISON_DATA_PREFIX = "comparison:";
const COMPARISON_PATTERN_PREFIX = "event-comparison-pattern-";
export interface EventTrendChartSeries extends EventTrendSeries {
  displayLabel: string;
  color: string;
}
export interface EventTrendChartDataPoint {
  timestampMs: number;
  totalEvents: number;
  [seriesKey: string]: number;
}
interface EventTrendComparisonChartDataPoint extends EventTrendChartDataPoint {
  comparisonTimestampMs: number;
  comparisonTotalEvents: number;
}
export interface EventTrendLegendProps {
  data: ReadonlyArray<EventTrendChartDataPoint>;
  series: ReadonlyArray<EventTrendChartSeries>;
  hoveredPoint: EventTrendChartDataPoint | null;
  comparisonData?: ReadonlyArray<EventTrendChartDataPoint>;
  comparisonSeries?: ReadonlyArray<EventTrendChartSeries>;
  hoveredComparisonPoint?: EventTrendChartDataPoint | null;
  loading?: boolean;
  cumulativeLabel: string;
  totalLabel: string;
  locale: Locale;
  dateFormatter: Intl.DateTimeFormat;
  comparisonLabel?: string;
  formatValue?: (value: number) => string;
  onSelectEvent?: (eventName: string) => void;
  /** Keep values below zero. */
  signed?: boolean;
}
export interface EventTrendBarChartProps extends ChartAnnotationOptions {
  data: ReadonlyArray<EventTrendChartDataPoint>;
  series: ReadonlyArray<EventTrendChartSeries>;
  locale: Locale;
  from: number;
  to: number;
  interval: DashboardInterval;
  timeZone: string;
  loading?: boolean;
  emptyLabel: string;
  cumulativeLabel: string;
  totalLabel: string;
  currentPeriodLabel?: string;
  comparisonData?: ReadonlyArray<EventTrendChartDataPoint>;
  comparisonSeries?: ReadonlyArray<EventTrendChartSeries>;
  comparisonFrom?: number;
  comparisonTo?: number;
  comparisonLabel?: string;
  /** For values that are not counts, such as amounts in minor units. */
  formatValue?: (value: number) => string;
  formatAxisValue?: (value: number) => string;
  onSelectEvent?: (eventName: string) => void;
  /** Keeps values below zero and stacks them under the zero line. */
  signed?: boolean;
  className?: string;
}
export function createEventTrendChartSeries(
  series: ReadonlyArray<EventTrendSeries>,
  otherLabel: string,
  colors?: ReadonlyArray<string>,
): EventTrendChartSeries[] {
  const palette =
    colors ??
    buildDisplayCategoryPalette(series.filter((item) => !item.isOther).length);
  let paletteIndex = 0;

  return series.map((item) => {
    if (item.isOther) {
      return {
        ...item,
        displayLabel: otherLabel,
        color: "var(--muted-foreground)",
      };
    }

    const color =
      palette[paletteIndex] ??
      palette[palette.length - 1] ??
      "var(--color-chart-3)";
    paletteIndex += 1;

    return {
      ...item,
      displayLabel: item.label || item.eventName,
      color,
    };
  });
}
export function createEventTrendComparisonChartSeries(
  currentSeries: ReadonlyArray<EventTrendSeries>,
  comparisonSeries: ReadonlyArray<EventTrendSeries>,
  otherLabel: string,
  colors?: ReadonlyArray<string>,
): { current: EventTrendChartSeries[]; comparison: EventTrendChartSeries[] } {
  const currentByKey = new Map(currentSeries.map((item) => [item.key, item]));
  const comparisonByKey = new Map(
    comparisonSeries.map((item) => [item.key, item]),
  );
  const keys = [
    ...currentSeries.map((item) => item.key),
    ...comparisonSeries
      .map((item) => item.key)
      .filter((key) => !currentByKey.has(key)),
  ];
  const entries = keys.map((key) => {
    const current = currentByKey.get(key);
    const comparison = comparisonByKey.get(key);
    const source = current ?? comparison;
    return {
      key,
      eventName: current?.eventName ?? comparison?.eventName ?? key,
      label: current?.label || comparison?.label || source?.eventName || key,
      isOther: Boolean(current?.isOther || comparison?.isOther),
    };
  });
  const currentPalette =
    colors ??
    buildDisplayCategoryPalette(entries.filter((item) => !item.isOther).length);
  let currentPaletteIndex = 0;

  const current = entries.map((item) => {
    const color = item.isOther
      ? "var(--muted-foreground)"
      : (currentPalette[currentPaletteIndex++] ?? "var(--color-chart-1)");
    const source = currentByKey.get(item.key);
    return {
      ...item,
      displayLabel: item.isOther ? otherLabel : item.label,
      color,
      events: source?.events ?? 0,
      sessions: source?.sessions ?? 0,
      visitors: source?.visitors ?? 0,
    };
  });
  const currentColorByKey = new Map(
    current.map((item) => [item.key, item.color]),
  );
  const comparison = entries.map((item) => {
    const source = comparisonByKey.get(item.key);
    const color = item.isOther
      ? "var(--muted-foreground)"
      : (currentColorByKey.get(item.key) ?? "var(--color-chart-1)");
    return {
      ...item,
      displayLabel: item.isOther ? otherLabel : item.label,
      color,
      events: source?.events ?? 0,
      sessions: source?.sessions ?? 0,
      visitors: source?.visitors ?? 0,
    };
  });

  return { current, comparison };
}
export function createEventTrendChartData(
  data: ReadonlyArray<EventsTrendData["data"][number]>,
  series: ReadonlyArray<EventTrendChartSeries>,
): EventTrendChartDataPoint[] {
  return data.map((point) => {
    const chartPoint: EventTrendChartDataPoint = {
      timestampMs: point.timestampMs,
      totalEvents: point.totalEvents,
    };
    for (const item of series) {
      chartPoint[item.key] = Number(point.eventsBySeries[item.key] ?? 0);
    }
    return chartPoint;
  });
}
export function createEventTrendRenderData(
  data: ReadonlyArray<EventTrendChartDataPoint>,
  series: ReadonlyArray<EventTrendChartSeries>,
  from: number,
  to: number,
  interval: DashboardInterval,
  timeZone: string,
): EventTrendChartDataPoint[] {
  if (data.length >= 2) return [...data];

  if (data.length === 1) {
    return [
      data[0],
      {
        ...data[0],
        timestampMs: data[0].timestampMs + 1,
      },
    ];
  }

  const start = startOfZonedInterval(from, interval, timeZone);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(to) ||
    from >= to ||
    start >= to
  ) {
    return [];
  }

  const rows: EventTrendChartDataPoint[] = [];
  let timestampMs = start;
  for (
    let index = 0;
    index < MAX_INITIAL_CHART_POINTS && timestampMs < to;
    index += 1
  ) {
    const row: EventTrendChartDataPoint = {
      timestampMs,
      totalEvents: 0,
    };
    for (const item of series) {
      row[item.key] = 0;
    }
    rows.push(row);

    const nextTimestampMs = addZonedInterval(timestampMs, interval, timeZone);
    if (!Number.isFinite(nextTimestampMs) || nextTimestampMs <= timestampMs) {
      break;
    }
    timestampMs = nextTimestampMs;
  }

  return rows;
}
/** Amounts below zero are kept only where a chart asks for them. */
function chartValue(value: unknown, signed: boolean): number {
  const number = Number(value ?? 0);
  return signed ? number : Math.max(0, number);
}

/** What the parts of a stack reach above and below zero. */
function stackExtents(
  row: EventTrendChartDataPoint,
  keys: readonly string[],
): [number, number] {
  let above = 0;
  let below = 0;
  for (const key of keys) {
    const value = Number(row[key] ?? 0);
    if (value > 0) above += value;
    else below += value;
  }
  return [above, below];
}

function comparisonDataKey(key: string): string {
  return `${COMPARISON_DATA_PREFIX}${key}`;
}
function createEventTrendComparisonRenderData(
  data: ReadonlyArray<EventTrendChartDataPoint>,
  comparisonData: ReadonlyArray<EventTrendChartDataPoint>,
  series: ReadonlyArray<EventTrendChartSeries>,
  comparisonSeries: ReadonlyArray<EventTrendChartSeries>,
  from: number,
  to: number,
  comparisonFrom: number,
  comparisonTo: number,
  interval: DashboardInterval,
  timeZone: string,
  signed: boolean,
): EventTrendComparisonChartDataPoint[] {
  const currentRenderData = createEventTrendRenderData(
    data,
    series,
    from,
    to,
    interval,
    timeZone,
  );
  const comparisonRenderData = createEventTrendRenderData(
    comparisonData,
    comparisonSeries,
    comparisonFrom,
    comparisonTo,
    interval,
    timeZone,
  );
  const length = Math.max(
    currentRenderData.length,
    comparisonRenderData.length,
  );

  return Array.from({ length }, (_, index) => {
    const currentPoint = currentRenderData[index];
    const comparisonPoint = comparisonRenderData[index];
    const point: EventTrendComparisonChartDataPoint = {
      timestampMs:
        currentPoint?.timestampMs ?? comparisonPoint?.timestampMs ?? 0,
      totalEvents: chartValue(currentPoint?.totalEvents, signed),
      comparisonTimestampMs:
        comparisonPoint?.timestampMs ?? currentPoint?.timestampMs ?? 0,
      comparisonTotalEvents: chartValue(comparisonPoint?.totalEvents, signed),
    };

    for (const item of series) {
      point[item.key] = chartValue(currentPoint?.[item.key], signed);
    }
    for (const item of comparisonSeries) {
      point[comparisonDataKey(item.key)] = chartValue(
        comparisonPoint?.[item.key],
        signed,
      );
    }

    return point;
  });
}
function EventTrendTooltip({
  active,
  payload,
  dateFormatter,
  locale,
  series,
  activeSeriesKey,
  totalLabel,
  currentPeriodLabel,
  comparisonSeries,
  comparisonLabel,
  formatValue = (value) => numberFormat(locale, value),
  signed = false,
}: {
  signed?: boolean;
  active?: boolean;
  payload?: Array<{
    dataKey?: string | number;
    name?: string | number;
    value?: number | string;
    payload?: EventTrendChartDataPoint | EventTrendComparisonChartDataPoint;
  }>;
  dateFormatter: Intl.DateTimeFormat;
  locale: Locale;
  series: ReadonlyArray<EventTrendChartSeries>;
  activeSeriesKey: string | null;
  totalLabel: string;
  currentPeriodLabel?: string;
  comparisonSeries?: ReadonlyArray<EventTrendChartSeries>;
  comparisonLabel?: string;
  formatValue?: (value: number) => string;
}) {
  if (!active || !payload?.length) return null;

  const row = payload[0]?.payload;
  if (!row) return null;

  const activeSeries = activeSeriesKey
    ? series.find((item) => item.key === activeSeriesKey)
    : undefined;
  const activeValue = activeSeries
    ? chartValue(row[activeSeries.key], signed)
    : null;
  const hasComparison = Boolean(comparisonSeries?.length);
  const comparisonRow = row as EventTrendComparisonChartDataPoint;
  const comparisonItem = hasComparison
    ? comparisonSeries?.find((item) => item.key === activeSeriesKey)
    : undefined;
  const comparisonValue = comparisonItem
    ? chartValue(comparisonRow[comparisonDataKey(comparisonItem.key)], signed)
    : null;
  const currentLabel = currentPeriodLabel ?? "Current period";
  const resolvedComparisonLabel = comparisonLabel ?? "Comparison";

  if (hasComparison) {
    const comparisonTotal = chartValue(
      comparisonRow.comparisonTotalEvents,
      signed,
    );
    const totalRows = [
      {
        label: `${currentLabel} · ${totalLabel}`,
        color: "var(--color-chart-1)",
        value: chartValue(row.totalEvents, signed),
      },
      {
        label: `${resolvedComparisonLabel} · ${totalLabel}`,
        color: "var(--color-chart-secondary-1)",
        value: comparisonTotal,
      },
    ];

    return (
      <div className="grid min-w-[220px] items-start gap-1.5 rounded-none border border-border/50 bg-background px-2.5 py-2 text-xs shadow-xl">
        <div className="font-medium text-foreground">
          {dateFormatter.format(new Date(Number(row.timestampMs ?? 0)))}
        </div>
        <div className="grid gap-1.5">
          {totalRows.map((item) => (
            <div key={item.label} className="flex items-center gap-2">
              <ChartTooltipIndicator color={item.color} />
              <div className="flex flex-1 items-center justify-between gap-3 leading-none">
                <span className="text-muted-foreground">{item.label}</span>
                <span className="font-mono font-semibold tabular-nums text-foreground">
                  {formatValue(item.value)}
                </span>
              </div>
            </div>
          ))}
        </div>
        {activeSeries && activeValue !== null ? (
          <div className="mt-0.5 grid gap-1.5 border-t border-border/40 pt-1.5">
            <div className="flex items-center gap-2">
              <ChartTooltipIndicator color={activeSeries.color} />
              <div className="flex flex-1 items-center justify-between gap-3 leading-none">
                <span className="truncate text-muted-foreground">
                  {currentLabel} · {activeSeries.displayLabel}
                </span>
                <span className="font-mono font-semibold tabular-nums text-foreground">
                  {formatValue(activeValue)}
                </span>
              </div>
            </div>
            {comparisonItem && comparisonValue !== null ? (
              <div className="flex items-center gap-2">
                <ChartTooltipIndicator color={comparisonItem.color} />
                <div className="flex flex-1 items-center justify-between gap-3 leading-none">
                  <span className="truncate text-muted-foreground">
                    {resolvedComparisonLabel} · {comparisonItem.displayLabel}
                  </span>
                  <span className="font-mono font-semibold tabular-nums text-foreground">
                    {formatValue(comparisonValue)}
                  </span>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="grid min-w-[200px] items-start gap-1.5 rounded-none border border-border/50 bg-background px-2.5 py-2 text-xs shadow-xl">
      <div className="font-medium text-foreground">
        {dateFormatter.format(new Date(Number(row.timestampMs ?? 0)))}
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <ChartTooltipIndicator color="var(--color-primary)" />
          <span className="text-muted-foreground">{totalLabel}</span>
        </div>
        <span className="font-mono font-semibold tabular-nums text-foreground">
          {formatValue(chartValue(row.totalEvents, signed))}
        </span>
      </div>
      {activeSeries && activeValue !== null ? (
        <div className="mt-0.5 border-t border-border/40 pt-1.5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-1.5">
              <ChartTooltipIndicator color={activeSeries.color} />
              <span className="truncate text-muted-foreground">
                {activeSeries.displayLabel}
              </span>
            </div>
            <span className="font-mono font-semibold tabular-nums text-foreground">
              {formatValue(activeValue)}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
export const EventTrendLegend = memo(function EventTrendLegend({
  data,
  series,
  hoveredPoint,
  comparisonData,
  comparisonSeries,
  loading = false,
  cumulativeLabel,
  totalLabel,
  locale,
  dateFormatter,
  comparisonLabel,
  formatValue = (value) => numberFormat(locale, value),
  onSelectEvent,
  signed = false,
}: EventTrendLegendProps) {
  const totals = useMemo(() => {
    const nextTotals: Record<string, number> = {};
    for (const item of series) {
      nextTotals[item.key] = 0;
    }
    for (const point of data) {
      for (const item of series) {
        nextTotals[item.key] =
          (nextTotals[item.key] ?? 0) + chartValue(point[item.key], signed);
      }
    }
    return nextTotals;
  }, [data, series, signed]);
  const hasComparison = Boolean(comparisonData && comparisonSeries?.length);

  return (
    <TrendLegend
      items={series.map((item) => ({
        key: item.key,
        label: item.displayLabel,
        color: item.color,
        value: formatValue(
          chartValue((hoveredPoint ?? totals)[item.key], signed),
        ),
        onSelect:
          !item.isOther && onSelectEvent
            ? () => onSelectEvent(item.eventName)
            : undefined,
      }))}
      hoveredTimestampMs={hoveredPoint ? hoveredPoint.timestampMs : null}
      cumulativeLabel={cumulativeLabel}
      dateFormatter={dateFormatter}
      loading={loading}
      aside={
        hasComparison ? (
          <span className="flex items-center gap-3 font-medium text-[11px] text-muted-foreground">
            <span>{totalLabel}</span>
            <span className="text-chart-secondary-3">
              {comparisonLabel ?? "Comparison"}
            </span>
          </span>
        ) : (
          <span className="font-medium text-[11px] text-muted-foreground">
            {totalLabel}
          </span>
        )
      }
    />
  );
});
export const EventTrendBarChart = memo(function EventTrendBarChart({
  data,
  series,
  locale,
  from,
  to,
  interval,
  timeZone,
  loading = false,
  emptyLabel,
  cumulativeLabel,
  totalLabel,
  currentPeriodLabel,
  comparisonData,
  comparisonSeries,
  comparisonFrom = from,
  comparisonTo = to,
  comparisonLabel,
  formatValue,
  formatAxisValue,
  onSelectEvent,
  signed = false,
  className,
  annotations,
  annotationRange,
}: EventTrendBarChartProps) {
  const axisFormatter = useMemo(
    () => createChartAxisDateFormatter(locale, interval, timeZone, "regular"),
    [interval, locale, timeZone],
  );
  const tooltipFormatter = useMemo(
    () => createChartTooltipDateFormatter(locale, interval, timeZone),
    [interval, locale, timeZone],
  );
  const hasComparison = Boolean(comparisonData && comparisonSeries?.length);
  const chartData = useMemo(
    () =>
      hasComparison
        ? createEventTrendComparisonRenderData(
            data,
            comparisonData ?? [],
            series,
            comparisonSeries ?? [],
            from,
            to,
            comparisonFrom,
            comparisonTo,
            interval,
            timeZone,
            signed,
          )
        : createEventTrendRenderData(
            data,
            series,
            from,
            to,
            interval,
            timeZone,
          ),
    [
      comparisonData,
      comparisonFrom,
      comparisonSeries,
      comparisonTo,
      data,
      from,
      hasComparison,
      interval,
      series,
      signed,
      timeZone,
      to,
    ],
  );
  const annotationLayer = useCategoricalAnnotationProps(
    data,
    { annotations, annotationRange },
    locale,
    timeZone,
    interval,
  );
  const formatAxis = useMemo(() => {
    if (formatAxisValue) return formatAxisValue;
    const formatter = createChartNumberFormatter(intlLocale(locale));
    return (value: number) => formatter.format(value);
  }, [formatAxisValue, locale]);
  const yAxisWidth = useMemo(() => {
    const keys = series.map((item) => item.key);
    const comparisonKeys = (comparisonSeries ?? []).map((item) =>
      comparisonDataKey(item.key),
    );
    const labels = chartData.flatMap((row) => {
      if (signed)
        return [
          ...stackExtents(row, keys),
          ...stackExtents(row, comparisonKeys),
        ].map(formatAxis);
      const currentTotal = Math.max(0, Number(row.totalEvents ?? 0));
      const comparisonTotal = hasComparison
        ? Math.max(
            0,
            Number(
              (row as EventTrendComparisonChartDataPoint)
                .comparisonTotalEvents ?? 0,
            ),
          )
        : 0;
      return [formatAxis(Math.max(currentTotal, comparisonTotal))];
    });
    return calculateChartYAxisWidth(labels, 4);
  }, [chartData, comparisonSeries, formatAxis, hasComparison, series, signed]);
  const chartConfig = useMemo(() => {
    const config = series.reduce((result, item) => {
      result[item.key] = {
        label: item.displayLabel,
        color: item.color,
      };
      return result;
    }, {} as ChartConfig);
    if (hasComparison) {
      for (const item of comparisonSeries ?? []) {
        config[comparisonDataKey(item.key)] = {
          label: item.displayLabel,
          color: item.color,
        };
      }
    }
    return config;
  }, [comparisonSeries, hasComparison, series]);
  const hasContent =
    series.length > 0 && (data.length > 0 || (comparisonData?.length ?? 0) > 0);
  const hoveredTimestampRef = useRef<number | null>(null);
  const hoveredSeriesKeyRef = useRef<string | null>(null);
  const [hoveredPoint, setHoveredPoint] =
    useState<EventTrendChartDataPoint | null>(null);
  const [hoveredSeriesKey, setHoveredSeriesKey] = useState<string | null>(null);

  useEffect(() => {
    hoveredTimestampRef.current = null;
    hoveredSeriesKeyRef.current = null;
    setHoveredPoint((current) => (current === null ? current : null));
    setHoveredSeriesKey((current) => (current === null ? current : null));
  }, [comparisonData, comparisonSeries, data, series]);

  const handleHoverPoint = useCallback(
    (point: EventTrendChartDataPoint | null) => {
      const nextTimestamp =
        point && Number.isFinite(point.timestampMs) ? point.timestampMs : null;
      if (hoveredTimestampRef.current === nextTimestamp) return;
      hoveredTimestampRef.current = nextTimestamp;
      setHoveredPoint(point);
    },
    [],
  );
  const handleHoverSeries = useCallback((seriesKey: string | null) => {
    if (hoveredSeriesKeyRef.current === seriesKey) return;
    hoveredSeriesKeyRef.current = seriesKey;
    setHoveredSeriesKey(seriesKey);
  }, []);
  const selectEvent = useCallback(
    (item: EventTrendChartSeries) => {
      if (item.isOther || !onSelectEvent) return;
      onSelectEvent(item.eventName);
    },
    [onSelectEvent],
  );
  const hoveredComparisonPoint = useMemo(() => {
    if (!hasComparison || !hoveredPoint) return null;

    const comparisonPoint = hoveredPoint as EventTrendComparisonChartDataPoint;
    const point: EventTrendChartDataPoint = {
      timestampMs:
        comparisonPoint.comparisonTimestampMs ?? comparisonPoint.timestampMs,
      totalEvents: comparisonPoint.comparisonTotalEvents ?? 0,
    };
    for (const item of comparisonSeries ?? []) {
      point[item.key] = Math.max(
        0,
        Number(comparisonPoint[comparisonDataKey(item.key)] ?? 0),
      );
    }
    return point;
  }, [comparisonSeries, hasComparison, hoveredPoint]);

  return (
    <div className={cn("space-y-4", className)}>
      <div className="relative h-[320px]">
        {loading || hasContent ? (
          <ChartContainer
            className="h-[320px] w-full aspect-auto"
            config={chartConfig}
          >
            <BarChart
              stackOffset={signed ? "sign" : "none"}
              accessibilityLayer
              data={chartData}
              margin={chartPlotMargin(true, 12)}
              barCategoryGap={hasComparison ? "16%" : undefined}
              barGap={hasComparison ? 2 : 0}
              onMouseMove={(state) => {
                if (
                  state &&
                  state.activePayload &&
                  state.activePayload.length > 0
                ) {
                  const activePoint = state.activePayload[0]?.payload as
                    EventTrendChartDataPoint | undefined;
                  handleHoverPoint(activePoint ?? null);
                } else {
                  handleHoverPoint(null);
                  handleHoverSeries(null);
                }
              }}
              onMouseLeave={() => {
                handleHoverPoint(null);
                handleHoverSeries(null);
              }}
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
                width={yAxisWidth}
                tickFormatter={(value) => formatAxis(Number(value ?? 0))}
                allowDecimals={false}
                tickLine={false}
                axisLine={false}
                tick={CHART_TICK}
                tickMargin={4}
              />
              {hasComparison ? (
                <defs>
                  {(comparisonSeries ?? []).map((item, index) => (
                    <pattern
                      key={`${COMPARISON_PATTERN_PREFIX}${index}`}
                      id={`${COMPARISON_PATTERN_PREFIX}${index}`}
                      patternUnits="userSpaceOnUse"
                      width="8"
                      height="8"
                    >
                      <rect
                        width="8"
                        height="8"
                        fill={item.color}
                        fillOpacity={0.28}
                      />
                      <path
                        d="M-2 2L2 -2M0 8L8 0M6 10L10 6"
                        fill="none"
                        stroke={item.color}
                        strokeOpacity={0.76}
                        strokeWidth={1.25}
                      />
                    </pattern>
                  ))}
                </defs>
              ) : null}
              {signed ? (
                <ReferenceLine y={0} stroke="var(--color-border)" />
              ) : null}
              <ChartTooltip
                allowEscapeViewBox={{ x: false, y: true }}
                wrapperStyle={{ zIndex: 20 }}
                content={
                  <EventTrendTooltip
                    signed={signed}
                    activeSeriesKey={hoveredSeriesKey}
                    comparisonLabel={comparisonLabel}
                    comparisonSeries={
                      hasComparison ? comparisonSeries : undefined
                    }
                    currentPeriodLabel={currentPeriodLabel}
                    dateFormatter={tooltipFormatter}
                    formatValue={formatValue}
                    locale={locale}
                    series={series}
                    totalLabel={totalLabel}
                  />
                }
              />
              {hasComparison
                ? [
                    ...(comparisonSeries ?? []).map((item, index) => (
                      <Bar
                        key={`comparison-${item.key}`}
                        dataKey={comparisonDataKey(item.key)}
                        stackId="comparison-events"
                        fill={`url(#${COMPARISON_PATTERN_PREFIX}${index})`}
                        stroke={item.color}
                        strokeWidth={1}
                        radius={0}
                        isAnimationActive
                        onMouseEnter={() => handleHoverSeries(item.key)}
                      />
                    )),
                    ...series.map((item) => (
                      <Bar
                        key={`current-${item.key}`}
                        dataKey={item.key}
                        stackId="current-events"
                        fill={item.color}
                        radius={0}
                        isAnimationActive
                        onClick={() => selectEvent(item)}
                        onMouseEnter={() => handleHoverSeries(item.key)}
                        className={cn(
                          !item.isOther && onSelectEvent && "cursor-pointer",
                        )}
                      />
                    )),
                  ]
                : series.map((item) => (
                    <Bar
                      key={item.key}
                      dataKey={item.key}
                      stackId="events"
                      fill={item.color}
                      radius={0}
                      isAnimationActive
                      onClick={() => selectEvent(item)}
                      onMouseEnter={() => handleHoverSeries(item.key)}
                      className={cn(
                        !item.isOther && onSelectEvent && "cursor-pointer",
                      )}
                    />
                  ))}
              {annotationLayer ? (
                <Customized
                  component={<ChartAnnotationLayer {...annotationLayer} />}
                />
              ) : null}
            </BarChart>
          </ChartContainer>
        ) : (
          <div className="flex h-full items-center justify-center text-muted-foreground">
            {emptyLabel}
          </div>
        )}

        <AutoTransition
          initial={false}
          aria-hidden={!loading}
          className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-muted-foreground"
          transitionKey={loading ? "loading" : "ready"}
          duration={0.2}
          presenceMode="sync"
        >
          {loading ? (
            <Spinner key="event-trend-loading-indicator" className="size-5" />
          ) : null}
        </AutoTransition>
      </div>

      <EventTrendLegend
        signed={signed}
        data={data}
        series={series}
        hoveredPoint={hoveredPoint}
        comparisonData={hasComparison ? comparisonData : undefined}
        comparisonSeries={hasComparison ? comparisonSeries : undefined}
        hoveredComparisonPoint={hoveredComparisonPoint}
        loading={loading}
        cumulativeLabel={cumulativeLabel}
        totalLabel={totalLabel}
        locale={locale}
        dateFormatter={tooltipFormatter}
        comparisonLabel={comparisonLabel}
        formatValue={formatValue}
        onSelectEvent={onSelectEvent}
      />
    </div>
  );
});
