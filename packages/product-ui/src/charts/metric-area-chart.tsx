import { memo, useId, useMemo } from "react";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipIndicator,
} from "@insightflare/ui/chart";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  type TooltipProps,
  XAxis,
  YAxis,
} from "recharts";

import {
  CHART_FLUSH_MARGIN,
  CHART_GRID,
  CHART_MIN_TICK_GAP,
  CHART_TICK,
  CHART_Y_AXIS_WIDTH,
} from "./chart-chrome";
import { intlLocale } from "./chart-format";
import { createChartTooltipDateFormatter } from "./chart-time";
import type { ChartLocale as Locale, DashboardInterval } from "./types";
import {
  useAnimationOnChartSwitch,
  useChartVisibility,
} from "./use-chart-animation";

export interface MetricAreaPoint {
  timestampMs: number;
  value: number;
}

export interface MetricAreaChartProps {
  /** Null leaves a gap: nothing is known, which is not zero. */
  points: ReadonlyArray<{ timestampMs: number; value: number | null }>;
  color: string;
  locale: Locale;
  timeZone: string;
  interval: DashboardInterval;
  label: string;
  formatValue: (value: number) => string;
  animationKey: string;
  comparisonPoints?: MetricAreaChartProps["points"];
  comparisonColor?: string;
  comparisonLabel?: string;
  /**
   * "zero" (default) anchors the area at zero, right for counts. "data"
   * fits the observed range so rates and latencies show their movement.
   */
  valueDomain?: "zero" | "data";
  /** Masks the left edge into the card background. Default on. */
  edgeFade?: boolean;
  /** "step" draws the realtime page's square, per-bucket steps. */
  curve?: "linear" | "step";
  /** Bars are used for the compact live-online history in metric tiles. */
  mark?: "area" | "bar";
  /** Time and value axes with a grid, for an enlarged tile. Default off. */
  showAxes?: boolean;
}

function MetricAreaTooltip({
  active,
  payload,
  label,
  labelText,
  comparisonLabel,
  dateFormatter,
  formatValue,
  color,
  comparisonColor,
}: TooltipProps<number, string> & {
  labelText: string;
  comparisonLabel: string;
  dateFormatter: Intl.DateTimeFormat;
  formatValue: (value: number) => string;
  color: string;
  comparisonColor: string;
}) {
  if (!active || !payload?.length) return null;

  const point = payload[0]?.payload as {
    timestampMs?: number;
    value?: number | null;
    comparisonValue?: number | null;
  } | null;
  const timestamp = Number(point?.timestampMs ?? label ?? 0);
  if (point?.value === null) return null;
  const value = Number(point?.value ?? 0);
  const comparisonValue = point?.comparisonValue;

  return (
    <div className="grid min-w-32 items-start gap-1.5 rounded-none border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl">
      <div className="font-medium">
        {dateFormatter.format(new Date(timestamp))}
      </div>
      <div className="grid gap-1.5">
        <div className="flex w-full items-center gap-2">
          <ChartTooltipIndicator color={color} />
          <div className="flex flex-1 items-center justify-between gap-3 leading-none">
            <span className="text-muted-foreground">{labelText}</span>
            <span className="font-mono font-medium tabular-nums text-foreground">
              {formatValue(value)}
            </span>
          </div>
        </div>
        {typeof comparisonValue === "number" ? (
          <div className="flex w-full items-center gap-2">
            <ChartTooltipIndicator color={comparisonColor} />
            <div className="flex flex-1 items-center justify-between gap-3 leading-none">
              <span className="text-muted-foreground">{comparisonLabel}</span>
              <span className="font-mono font-medium tabular-nums text-foreground">
                {formatValue(comparisonValue)}
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export const MetricAreaChart = memo(function MetricAreaChart({
  points,
  color,
  locale,
  timeZone,
  interval,
  label,
  formatValue,
  animationKey,
  comparisonPoints,
  comparisonColor = color,
  comparisonLabel = "Comparison",
  valueDomain = "zero",
  edgeFade = true,
  curve = "linear",
  mark = "area",
  showAxes = false,
}: MetricAreaChartProps) {
  const gradientId = useId().replace(/:/g, "");
  const { containerRef, isVisible, hasMeasuredVisibility } =
    useChartVisibility("80px 0px");
  const dateFormatter = useMemo(
    () => createChartTooltipDateFormatter(locale, interval, timeZone),
    [locale, interval, timeZone],
  );
  const chartConfig = useMemo(
    () => ({
      value: { label, color },
      comparisonValue: { label: comparisonLabel, color: comparisonColor },
    }),
    [label, color, comparisonLabel, comparisonColor],
  );
  const chartData = useMemo(() => {
    const normalized = points.map((point, index) => ({
      index,
      timestampMs: Number.isFinite(point.timestampMs) ? point.timestampMs : 0,
      value:
        point.value === null || Number.isFinite(point.value) ? point.value : 0,
    }));

    // A line needs two points. A second bar would be a second value.
    if (normalized.length >= 2 || (mark === "bar" && normalized.length === 1))
      return normalized;
    if (normalized.length === 1) {
      const first = normalized[0] ?? { index: 0, value: 0, timestampMs: 0 };
      return [
        first,
        {
          index: 1,
          value: first.value,
          timestampMs: first.timestampMs + 1,
        },
      ];
    }
    return [
      { index: 0, value: 0, timestampMs: 0 },
      { index: 1, value: 0, timestampMs: 1 },
    ];
  }, [mark, points]);
  const chartDataWithComparison = useMemo(() => {
    if (!comparisonPoints) return chartData;

    return chartData.map((point, index) => ({
      ...point,
      comparisonValue: Number.isFinite(comparisonPoints[index]?.value)
        ? (comparisonPoints[index]?.value ?? 0)
        : null,
    }));
  }, [chartData, comparisonPoints]);
  const { min, max } = useMemo(() => {
    const values = chartDataWithComparison.flatMap((point) => {
      const comparison = (point as { comparisonValue?: number | null })
        .comparisonValue;
      return [point.value, comparison].filter(
        (value) => typeof value === "number",
      );
    });
    if (values.length === 0) return { min: 0, max: 0 };
    return { min: Math.min(...values), max: Math.max(...values) };
  }, [chartDataWithComparison]);
  const fittedDomain = useMemo((): [number, number] => {
    // At least a quarter of the peak as range: small wobbles stay small,
    // and flat series sit mid-chart instead of on an edge.
    const span =
      Math.max(max - min, Math.max(Math.abs(min), Math.abs(max)) * 0.25) || 1;
    // Any range added beyond the data is split evenly above and below, so a
    // near-flat line runs through the middle of the tile, not along its foot.
    const slack = (span - (max - min)) / 2;
    const floor = min - slack - span * 0.25;
    // Room below a series that never goes negative stops at zero.
    return [min < 0 ? floor : Math.max(0, floor), max + slack + span * 0.15];
  }, [min, max]);
  // A "zero" area with values below zero keeps zero inside its range, so the
  // fill still runs from the zero line.
  const signedZeroAxis =
    valueDomain === "zero" && min < 0 ? (
      <YAxis hide domain={[min, Math.max(0, max)]} />
    ) : null;
  // A fitted series wholly below zero fills from the bottom, not from the top.
  const baseValue =
    valueDomain === "data" && chartData.every((point) => (point.value ?? 0) < 0)
      ? ("dataMin" as const)
      : undefined;
  const tickDate = useMemo(
    () =>
      new Intl.DateTimeFormat(
        intlLocale(locale),
        interval === "minute" || interval === "hour"
          ? { hour: "2-digit", minute: "2-digit", timeZone }
          : { month: "short", day: "numeric", timeZone },
      ),
    [locale, interval, timeZone],
  );
  // An array, not a fragment: Recharts 2 does not look inside one.
  const axes = showAxes
    ? [
        <CartesianGrid key="grid" {...CHART_GRID} />,
        <XAxis
          key="x"
          dataKey="timestampMs"
          tick={CHART_TICK}
          tickLine={false}
          axisLine={false}
          minTickGap={CHART_MIN_TICK_GAP}
          tickFormatter={(value: number) => tickDate.format(value)}
        />,
        <YAxis
          key="y"
          width={CHART_Y_AXIS_WIDTH}
          tick={CHART_TICK}
          tickLine={false}
          axisLine={false}
          tickFormatter={formatValue}
          domain={[Math.min(0, min), "auto"]}
        />,
      ]
    : null;
  const margin = showAxes
    ? { top: 8, right: 24, bottom: 0, left: 8 }
    : CHART_FLUSH_MARGIN;
  // Between two gaps there is no line to see, only a point.
  /** Between two gaps there is no line to see, so such values are points. */
  const pointsAlone = (
    data: readonly { value?: number | null; comparisonValue?: number | null }[],
    key: "value" | "comparisonValue",
    fill: string,
  ) => {
    const isAlone = (index: number) =>
      typeof data[index]?.[key] === "number" &&
      typeof data[index - 1]?.[key] !== "number" &&
      typeof data[index + 1]?.[key] !== "number";
    return data.some((_, index) => isAlone(index))
      ? ({
          cx,
          cy,
          index = 0,
        }: {
          cx?: number;
          cy?: number;
          index?: number;
        }) =>
          isAlone(index) ? (
            <circle key={index} cx={cx} cy={cy} r={2} fill={fill} />
          ) : (
            <g key={index} />
          )
      : false;
  };
  const areaChartSwitchKey = useMemo(() => {
    const firstTimestamp = chartData[0]?.timestampMs ?? 0;
    const lastTimestamp = chartData[chartData.length - 1]?.timestampMs ?? 0;
    const comparisonFirstValue = comparisonPoints?.[0]?.value ?? 0;
    const comparisonLastValue =
      comparisonPoints?.[comparisonPoints.length - 1]?.value ?? 0;
    return `${label}:${animationKey}:${chartData.length}:${firstTimestamp}:${lastTimestamp}:${comparisonPoints?.length ?? 0}:${comparisonFirstValue}:${comparisonLastValue}`;
  }, [animationKey, chartData, comparisonPoints, label]);
  const isAreaAnimationActive = useAnimationOnChartSwitch({
    switchKey: areaChartSwitchKey,
    hasData: chartData.length > 0,
    isVisible,
    hasMeasuredVisibility,
  });

  return (
    <div ref={containerRef} className="h-full w-full">
      <div className="relative h-full w-full">
        <ChartContainer
          className="h-full w-full aspect-auto"
          config={chartConfig}
        >
          {mark === "bar" ? (
            <BarChart
              data={chartDataWithComparison}
              margin={showAxes ? margin : { ...margin, left: 6, right: 6 }}
              barCategoryGap="18%"
            >
              {axes ?? signedZeroAxis}
              <ChartTooltip
                cursor={false}
                allowEscapeViewBox={{ x: false, y: true }}
                wrapperStyle={{ zIndex: 20 }}
                content={
                  <MetricAreaTooltip
                    labelText={label}
                    comparisonLabel={comparisonLabel}
                    dateFormatter={dateFormatter}
                    formatValue={formatValue}
                    color={color}
                    comparisonColor={comparisonColor}
                  />
                }
              />
              <Bar
                dataKey="value"
                name={label}
                fill={color}
                maxBarSize={16}
                radius={[1, 1, 0, 0]}
                isAnimationActive={isAreaAnimationActive}
                animationDuration={isAreaAnimationActive ? 280 : 0}
              />
            </BarChart>
          ) : (
            <AreaChart data={chartDataWithComparison} margin={margin}>
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={color} stopOpacity={0.36} />
                  <stop offset="100%" stopColor={color} stopOpacity={0.04} />
                </linearGradient>
              </defs>
              {axes ??
                (valueDomain === "data" ? (
                  <YAxis hide domain={fittedDomain} />
                ) : (
                  signedZeroAxis
                ))}
              <ChartTooltip
                cursor={false}
                allowEscapeViewBox={{ x: false, y: true }}
                wrapperStyle={{ zIndex: 20 }}
                content={
                  <MetricAreaTooltip
                    labelText={label}
                    comparisonLabel={comparisonLabel}
                    dateFormatter={dateFormatter}
                    formatValue={formatValue}
                    color={color}
                    comparisonColor={comparisonColor}
                  />
                }
              />
              <Area
                type={curve}
                dataKey="value"
                name={label}
                stroke={color}
                fill={`url(#${gradientId})`}
                baseValue={baseValue}
                strokeWidth={1.5}
                dot={pointsAlone(chartData, "value", color)}
                activeDot={{ r: 2, stroke: color, fill: color }}
                isAnimationActive={isAreaAnimationActive}
                animationDuration={isAreaAnimationActive ? 280 : 0}
              />
              {comparisonPoints ? (
                <Area
                  type={curve}
                  dataKey="comparisonValue"
                  name={comparisonLabel}
                  stroke={comparisonColor}
                  fill="none"
                  strokeWidth={1.5}
                  dot={pointsAlone(
                    chartDataWithComparison,
                    "comparisonValue",
                    comparisonColor,
                  )}
                  activeDot={{
                    r: 2,
                    stroke: comparisonColor,
                    fill: comparisonColor,
                  }}
                  isAnimationActive={isAreaAnimationActive}
                  animationDuration={isAreaAnimationActive ? 280 : 0}
                />
              ) : null}
            </AreaChart>
          )}
        </ChartContainer>
        {edgeFade ? (
          <div className="pointer-events-none absolute inset-y-0 left-0 z-10 w-5 bg-gradient-to-r from-card via-card/80 to-transparent" />
        ) : null}
      </div>
    </div>
  );
});
