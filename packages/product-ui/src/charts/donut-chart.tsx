import { memo, useCallback, useMemo } from "react";
import {
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
} from "@insightflare/ui/chart";
import { Cell, Pie, PieChart } from "recharts";

import { cn } from "../utils/cn";
import { CHART_COMPARISON_DASH, useHeldHighlight } from "./chart-chrome";
import { numberFormat, percentFormatWithOneDecimal } from "./chart-format";
import type { ChartLocale as Locale } from "./types";

export interface DonutChartDataPoint {
  key: string;
  label: string;
  value: number;
  share: number;
  color: string;
  /** A comparison slice told apart by a dashed outline, not by its colour. */
  dashed?: boolean;
  /** Draws a pointer cursor; a click reports the slice. */
  selectable?: boolean;
}

export interface DonutChartProps {
  onSegmentClick?: (key: string) => void;
  data: ReadonlyArray<DonutChartDataPoint>;
  comparisonData?: ReadonlyArray<DonutChartDataPoint> | null;
  currentLabel?: string;
  comparisonLabel?: string;
  locale: Locale;
  valueLabel: string;
  innerRadius?: number | string;
  outerRadius?: number | string;
  className?: string;
  highlightedKey?: string | null;
  onHighlightChange?: (key: string | null) => void;
}

function DonutTooltipPeriodRow({
  color,
  label,
  locale,
  value,
  valueLabel,
  share,
  dashed = false,
}: {
  color: string;
  dashed?: boolean;
  label: string;
  locale: Locale;
  value: number;
  valueLabel: string;
  share: number;
}) {
  return (
    <div className="flex w-full items-center gap-3">
      <span className="inline-flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        <span
          className="h-2.5 w-2.5 shrink-0 rounded-none"
          style={
            dashed
              ? { border: `1px dashed ${color}` }
              : { backgroundColor: color }
          }
        />
        <span className="truncate text-muted-foreground">{label}</span>
      </span>
      <span className="ml-auto min-w-[7.5rem] shrink-0 whitespace-nowrap text-right font-mono text-foreground tabular-nums">
        {numberFormat(locale, value)} {valueLabel} ·{" "}
        {share < 0.1 ? "\u00a0" : ""}
        {percentFormatWithOneDecimal(locale, share)}
      </span>
    </div>
  );
}

/**
 * Radii for the current ring inside the comparison ring. Percentage radii
 * stay percentages so the rings scale with the tile; a pie (inner 0) keeps
 * a solid centre.
 */
export function donutRingGeometry(
  innerRadius: number | string,
  outerRadius: number | string,
) {
  const percent = typeof outerRadius === "string" && outerRadius.endsWith("%");
  const read = (radius: number | string, fallback: number) => {
    if (typeof radius === "number") return radius;
    const value = Number.parseFloat(radius);
    return percent && radius.endsWith("%") && Number.isFinite(value)
      ? value
      : fallback;
  };
  const requestedOuterRadius = read(outerRadius, 90);
  const requestedInnerRadius = read(innerRadius, percent ? 0 : 54);
  const originalThickness = Math.max(
    8,
    requestedOuterRadius - requestedInnerRadius,
  );
  const ringThickness = Math.max(
    8,
    Math.min(12, Math.round(originalThickness * 0.45)),
  );
  const ringGap = Math.max(3, Math.min(5, Math.round(ringThickness * 0.4)));
  const comparisonInnerRadius = requestedOuterRadius - ringThickness;
  const currentOuterRadius = comparisonInnerRadius - ringGap;
  const currentInnerRadius =
    requestedInnerRadius === 0
      ? 0
      : Math.max(0, currentOuterRadius - ringThickness);
  const out = (radius: number) => (percent ? `${radius}%` : radius);
  return {
    comparisonInnerRadius: out(comparisonInnerRadius),
    comparisonOuterRadius: out(requestedOuterRadius),
    currentInnerRadius: out(currentInnerRadius),
    currentOuterRadius: out(currentOuterRadius),
  };
}

export const DonutChart = memo(function DonutChart({
  data,
  comparisonData,
  currentLabel,
  comparisonLabel,
  locale,
  valueLabel,
  innerRadius = 54,
  outerRadius = 90,
  className,
  highlightedKey,
  onHighlightChange,
  onSegmentClick,
}: DonutChartProps) {
  const chartData = useMemo(() => Array.from(data), [data]);
  const comparisonChartData = useMemo(
    () =>
      comparisonData == null || comparisonData.length === 0
        ? undefined
        : Array.from(comparisonData),
    [comparisonData],
  );
  const [internalHighlightedKey, setInternalHighlightedKey] =
    useHeldHighlight();
  const activeHighlightedKey =
    highlightedKey === undefined ? internalHighlightedKey : highlightedKey;
  const handleHighlightChange = useCallback(
    (key: string | null) => {
      if (highlightedKey === undefined) setInternalHighlightedKey(key);
      onHighlightChange?.(key);
    },
    [highlightedKey, onHighlightChange, setInternalHighlightedKey],
  );
  const currentByKey = useMemo(
    () => new Map(chartData.map((item) => [item.key, item])),
    [chartData],
  );
  const comparisonByKey = useMemo(
    () => new Map((comparisonChartData ?? []).map((item) => [item.key, item])),
    [comparisonChartData],
  );
  const chartConfig = useMemo(
    () =>
      chartData.reduce((config, item) => {
        config[item.key] = {
          label: item.label,
          color: item.color,
        };
        return config;
      }, {} as ChartConfig),
    [chartData],
  );
  const ringGeometry = useMemo(() => {
    if (!comparisonChartData) return null;
    return donutRingGeometry(innerRadius, outerRadius);
  }, [comparisonChartData, innerRadius, outerRadius]);
  const segmentOpacity = useCallback(
    (key: string) =>
      activeHighlightedKey === null || activeHighlightedKey === key ? 1 : 0.28,
    [activeHighlightedKey],
  );

  return (
    <div className={cn("relative aspect-square w-full", className)}>
      <ChartContainer
        className="h-full w-full aspect-auto [&_.recharts-tooltip-wrapper]:z-20"
        config={chartConfig}
      >
        <PieChart accessibilityLayer>
          <ChartTooltip
            cursor={false}
            content={({ active, payload }) => {
              const payloadItem = payload?.[0]?.payload as
                DonutChartDataPoint | undefined;
              const itemKey = activeHighlightedKey ?? payloadItem?.key;
              const currentItem = itemKey
                ? currentByKey.get(itemKey)
                : undefined;
              const comparisonItem = itemKey
                ? comparisonByKey.get(itemKey)
                : undefined;
              const item = currentItem ?? comparisonItem ?? payloadItem;
              if (!active || !item) return null;

              if (comparisonChartData) {
                return (
                  <div className="grid min-w-[16rem] gap-1.5 rounded-none border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl">
                    <span className="truncate text-muted-foreground">
                      {item.label}
                    </span>
                    <div className="grid gap-1">
                      <DonutTooltipPeriodRow
                        color={currentItem?.color ?? "var(--color-chart-1)"}
                        label={currentLabel ?? ""}
                        locale={locale}
                        value={currentItem?.value ?? 0}
                        valueLabel={valueLabel}
                        share={currentItem?.share ?? 0}
                      />
                      <DonutTooltipPeriodRow
                        color={
                          comparisonItem?.color ??
                          "var(--color-chart-secondary-1)"
                        }
                        label={comparisonLabel ?? ""}
                        locale={locale}
                        value={comparisonItem?.value ?? 0}
                        valueLabel={valueLabel}
                        share={comparisonItem?.share ?? 0}
                        dashed={comparisonItem?.dashed}
                      />
                    </div>
                  </div>
                );
              }

              return (
                <div className="grid min-w-[16rem] gap-1.5 rounded-none border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl">
                  <div className="flex w-full items-center gap-3">
                    <span className="inline-flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-none"
                        style={{ backgroundColor: item.color }}
                      />
                      <span className="truncate text-muted-foreground">
                        {item.label}
                      </span>
                    </span>
                    <span className="ml-auto min-w-[7.5rem] shrink-0 whitespace-nowrap text-right font-mono text-foreground tabular-nums">
                      {numberFormat(locale, item.value)} {valueLabel} ·{" "}
                      {item.share < 0.1 ? "\u00a0" : ""}
                      {percentFormatWithOneDecimal(locale, item.share)}
                    </span>
                  </div>
                </div>
              );
            }}
          />
          {ringGeometry ? (
            <Pie
              data={comparisonChartData}
              dataKey="value"
              nameKey="label"
              innerRadius={ringGeometry.comparisonInnerRadius}
              outerRadius={ringGeometry.comparisonOuterRadius}
              paddingAngle={2}
              stroke="var(--background)"
              strokeWidth={1}
              startAngle={90}
              endAngle={-270}
              onClick={(_, index) => {
                const item = comparisonChartData?.[index];
                if (item) onSegmentClick?.(item.key);
              }}
              onMouseEnter={(_, index) =>
                handleHighlightChange(comparisonChartData?.[index]?.key ?? null)
              }
              onMouseLeave={() => handleHighlightChange(null)}
            >
              {comparisonChartData?.map((item) => (
                <Cell
                  key={"comparison-" + item.key}
                  fill={item.color}
                  opacity={segmentOpacity(item.key)}
                  className={cn(
                    "transition-opacity",
                    item.selectable && "cursor-pointer",
                  )}
                  {...(item.dashed
                    ? {
                        fillOpacity: 0.25,
                        stroke: item.color,
                        strokeDasharray: CHART_COMPARISON_DASH,
                      }
                    : {})}
                />
              ))}
            </Pie>
          ) : null}
          <Pie
            data={chartData}
            dataKey="value"
            nameKey="label"
            innerRadius={ringGeometry?.currentInnerRadius ?? innerRadius}
            outerRadius={ringGeometry?.currentOuterRadius ?? outerRadius}
            paddingAngle={2}
            stroke="var(--background)"
            strokeWidth={1}
            startAngle={90}
            endAngle={-270}
            onClick={(_, index) => {
              const item = chartData[index];
              if (item) onSegmentClick?.(item.key);
            }}
            onMouseEnter={(_, index) =>
              handleHighlightChange(chartData[index]?.key ?? null)
            }
            onMouseLeave={() => handleHighlightChange(null)}
          >
            {chartData.map((item) => (
              <Cell
                key={item.key}
                fill={item.color}
                opacity={segmentOpacity(item.key)}
                className={cn(
                  "transition-opacity",
                  item.selectable && "cursor-pointer",
                )}
              />
            ))}
          </Pie>
        </PieChart>
      </ChartContainer>
    </div>
  );
});
