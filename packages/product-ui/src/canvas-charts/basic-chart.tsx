import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@insightflare/ui/chart";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@insightflare/ui/table";
import { VerticalScrollMask } from "@insightflare/ui/vertical-scroll-mask";
import {
  Bar,
  BarChart,
  PolarAngleAxis,
  PolarGrid,
  PolarRadiusAxis,
  Radar,
  RadarChart,
  RadialBar,
  RadialBarChart,
  ReferenceLine,
  XAxis,
  YAxis,
} from "recharts";

import {
  CHART_COMPARISON_DASH,
  CHART_STROKE_WIDTH,
  ChartLegend,
  ChartTooltipBox,
  type ChartTooltipRow,
  useHeldHighlight,
} from "../charts/chart-chrome";
import { SvgTooltipLayer } from "../charts/chart-svg-kit";
import { DonutChart, type DonutChartDataPoint } from "../charts/donut-chart";
import { HoverHint } from "../charts/hover-hint";
import type { ChartLocale } from "../charts/types";
import { cn } from "../utils/cn";
import type { CanvasChartSelect } from "./plot-kit";
import type { CanvasChartTip } from "./plot-kit";

/**
 * Canvas basic cards: metric tiles and lists, gauge / bullet / progress
 * meters, the share ring, the radar and the pivot table. Props only: the
 * app resolves data, formats text and colours, and passes pieces that stay
 * app-only (change badges, trend areas) as nodes.
 *
 * Unstable: part of the canvas-charts entry point, which is not covered by
 * semver yet.
 */

// ---------------------------------------------------------------- meters

export interface CanvasMeterThreshold {
  readonly value: number;
  /** CSS colour for values at and above this threshold. */
  readonly color: string;
}

export interface CanvasMeterChartProps {
  readonly kind: "gauge" | "bullet" | "progress";
  /** The formatted actual value. */
  readonly actualText: string;
  /** The exact number, shown on hover when the text is rounded. */
  readonly exactActual?: string;
  /** The formatted target, or the raw target number. */
  readonly targetText?: string | number | null;
  /** Localized label and value for the gauge target. */
  readonly targetDescription?: string;
  /** How much of the target a progress bar has reached, formatted. */
  readonly completionText?: string;
  /** Localized legend text for the previous-period marker. */
  readonly priorLegendLabel?: string;
  /** Accessible and hover description of the whole meter. */
  readonly valueLabel: string;
  /** The field name and unit, shown in the gauge footer. */
  readonly fieldDescription?: string;
  /** Use a larger central figure for the 2×2 gauge tile. */
  readonly large?: boolean;
  /** Use the compact metric figure size in narrow tiles. */
  readonly compact?: boolean;
  /** Change against the previous period, drawn beside the figure. */
  readonly badge?: ReactNode;
  /** The actual value itself, which thresholds are compared with. */
  readonly actual: number;
  readonly min: number;
  readonly max: number;
  /** The formatted range ends; the raw numbers when absent. */
  readonly minText?: string;
  readonly maxText?: string;
  /** No scale to draw on: a bar or progress shows its figure and labels only. */
  readonly unscaled?: boolean;
  /** The actual value's position in the domain, clamped to 0..1. */
  readonly clamped: number;
  /** True when the actual value lies outside the domain. */
  readonly outOfRange: boolean;
  readonly targetRatio: number | null;
  /** The previous period's position, null when outside the domain. */
  readonly priorMark: number | null;
  readonly priorColor: string;
  readonly color: string;
  readonly thresholds: readonly CanvasMeterThreshold[];
}

function MeterFigure({
  exactActual,
  actualText,
  aria,
  after,
  badge,
  className,
  actualClassName,
  actualColor,
}: {
  readonly exactActual?: string;
  readonly actualText: string;
  readonly aria?: boolean;
  readonly after?: ReactNode;
  readonly badge?: ReactNode;
  readonly className?: string;
  readonly actualClassName?: string;
  readonly actualColor?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-baseline gap-x-1.5 gap-y-1",
        className,
      )}
    >
      <HoverHint content={exactActual}>
        <strong
          data-canvas-scalar
          className={cn(
            "min-w-0 break-all font-mono text-2xl font-semibold tracking-tight tabular-nums",
            actualClassName,
          )}
          aria-label={aria ? exactActual : undefined}
          style={actualColor ? { color: actualColor } : undefined}
        >
          <span
            data-canvas-scalar-display
            aria-hidden={exactActual ? true : undefined}
          >
            {actualText}
          </span>
          {exactActual ? <span className="sr-only">{exactActual}</span> : null}
          {after}
        </strong>
      </HoverHint>
      {badge}
    </div>
  );
}

interface GaugeArcMarker {
  readonly ratio: number;
  target: boolean;
  previous: boolean;
}

interface GaugeAxisTickProps {
  readonly cx?: number;
  readonly cy?: number;
  readonly x?: number;
  readonly y?: number;
  readonly radius?: number;
  readonly payload?: {
    readonly value?: unknown;
    readonly coordinate?: number;
  };
}

function GaugeMarkerTick({
  cx = 0,
  cy = 0,
  x,
  y,
  radius = 0,
  payload,
  marker,
  priorColor,
}: GaugeAxisTickProps & {
  readonly marker: GaugeArcMarker;
  readonly priorColor: string;
}) {
  const coordinate = payload?.coordinate;
  const tickRadius =
    radius > 0
      ? radius
      : x !== undefined && y !== undefined
        ? Math.hypot(x - cx, y - cy)
        : 0;
  if (!Number.isFinite(coordinate) || tickRadius <= 0) return <g />;
  const angle = (coordinate! * Math.PI) / 180;
  const point = (r: number, side = 0) => ({
    x: cx + r * Math.cos(angle) - side * Math.sin(angle),
    y: cy - r * Math.sin(angle) - side * Math.cos(angle),
  });
  const markerRadius = tickRadius + 2;
  const targetStart = point(markerRadius - 11);
  const targetEnd = point(markerRadius);
  const targetPath = `M ${targetStart.x} ${targetStart.y} L ${targetEnd.x} ${targetEnd.y}`;
  const previous = point(markerRadius + 2);
  const previousSideA = point(markerRadius + 8, 3);
  const previousSideB = point(markerRadius + 8, -3);
  return (
    <g aria-hidden="true">
      {marker.target ? (
        <g data-canvas-target>
          <path d={targetPath} stroke="var(--card)" strokeWidth={4} />
          <path d={targetPath} stroke="var(--foreground)" strokeWidth={2} />
        </g>
      ) : null}
      {marker.previous ? (
        <polygon
          data-canvas-reference
          points={`${previous.x},${previous.y} ${previousSideA.x},${previousSideA.y} ${previousSideB.x},${previousSideB.y}`}
          fill={priorColor}
        />
      ) : null}
    </g>
  );
}

/** Gauge arc, bullet bar or progress bar with its figure. */
export function CanvasMeterChart({
  kind,
  actualText,
  exactActual,
  targetText,
  targetDescription,
  completionText,
  priorLegendLabel,
  valueLabel,
  fieldDescription,
  large = false,
  compact = false,
  badge,
  actual,
  min,
  max,
  minText = String(min),
  maxText = String(max),
  unscaled = false,
  clamped,
  outOfRange,
  targetRatio,
  priorMark,
  priorColor,
  color,
  thresholds,
}: CanvasMeterChartProps) {
  if (kind === "gauge") {
    const bandStarts = new Map([[0, color]]);
    let actualColor: string | undefined;
    for (const threshold of [...thresholds].sort((a, b) => a.value - b.value)) {
      const ratio = (threshold.value - min) / (max - min);
      if (ratio < 1) bandStarts.set(Math.max(0, ratio), threshold.color);
      if (threshold.value <= actual) actualColor = threshold.color;
    }
    const bands = [...bandStarts];
    const segments = bands.flatMap(([start, bandColor], index) => {
      const end = bands[index + 1]?.[0] ?? 1;
      const filledEnd = Math.min(end, Math.max(start, clamped));
      return [
        { key: `filled-${index}`, length: filledEnd - start, fill: bandColor },
        {
          key: `track-${index}`,
          length: end - filledEnd,
          fill: thresholds.length
            ? `color-mix(in srgb, ${bandColor} 24%, var(--muted))`
            : "var(--muted)",
        },
      ].filter(({ length }) => length > 0);
    });
    const markerByRatio = new Map<number, GaugeArcMarker>();
    const markerAt = (ratio: number) => {
      const existing = markerByRatio.get(ratio);
      if (existing) return existing;
      const marker = {
        ratio,
        target: false,
        previous: false,
      };
      markerByRatio.set(ratio, marker);
      return marker;
    };
    if (targetRatio !== null && targetRatio >= 0 && targetRatio <= 1)
      markerAt(targetRatio).target = true;
    if (priorMark !== null) markerAt(priorMark).previous = true;
    const markers = [...markerByRatio.values()].sort(
      (a, b) => a.ratio - b.ratio,
    );
    const renderMarker = (tick: GaugeAxisTickProps) => {
      const value = tick.payload?.value;
      const ratio = typeof value === "number" ? value : Number(value);
      const marker = markerByRatio.get(ratio);
      return marker ? (
        <GaugeMarkerTick marker={marker} priorColor={priorColor} {...tick} />
      ) : (
        <g />
      );
    };
    const targetCaption = targetDescription ?? targetText;
    const hasTargetMarker =
      targetRatio !== null && targetRatio >= 0 && targetRatio <= 1;
    // Radial series contain normalized arc lengths. Display the meter values instead.
    const tooltipRows = [
      {
        dataKey: "actual",
        name: fieldDescription,
        value: actualText,
        payload: { fill: actualColor ?? color },
      },
      ...(hasTargetMarker && targetCaption != null
        ? [
            {
              dataKey: "target",
              name: String(targetCaption),
              payload: { fill: "var(--foreground)" },
            },
          ]
        : []),
      ...(priorLegendLabel
        ? [
            {
              dataKey: "previous",
              name: priorLegendLabel,
              payload: { fill: priorColor },
            },
          ]
        : []),
    ];
    const compactPriorLabel = large ? undefined : priorLegendLabel;
    const rangeDescription = `${minText} – ${maxText}${(!large || !hasTargetMarker) && targetCaption != null ? ` · ${targetCaption}` : ""}`;
    return (
      <div className="relative min-h-0 flex-1">
        <div
          className={cn(
            "absolute inset-0 min-h-0",
            compactPriorLabel && "-top-3 bottom-3",
          )}
        >
          <div className="absolute inset-0" role="img" aria-label={valueLabel}>
            <ChartContainer className="aspect-auto h-full min-h-0 w-full min-w-0">
              <RadialBarChart
                data={[
                  Object.fromEntries(
                    segments.map(({ key, length }) => [key, length]),
                  ),
                ]}
                startAngle={180}
                endAngle={0}
                cx="50%"
                cy="66%"
                innerRadius={large ? "64.5%" : "70%"}
                outerRadius={large ? "85.5%" : "90%"}
                barCategoryGap={0}
                margin={{
                  top: 0,
                  right: large ? 8 : 2,
                  bottom: 0,
                  left: large ? 8 : 2,
                }}
              >
                {/* The gauge is one radial band. A categorical radius axis
                    aligns the rendered band with the polar hover bounds. */}
                <PolarRadiusAxis
                  type="category"
                  scale="band"
                  tick={false}
                  axisLine={false}
                />
                {segments.map(({ key, fill }) => (
                  <RadialBar
                    key={key}
                    stackId="gauge"
                    dataKey={key}
                    fill={fill}
                    isAnimationActive={false}
                  />
                ))}
                <ChartTooltip
                  cursor={false}
                  content={({ active }) => (
                    <ChartTooltipContent
                      active={active}
                      payload={tooltipRows}
                      hideLabel
                      className="[&_.justify-between]:gap-3"
                    />
                  )}
                />
                <PolarAngleAxis
                  type="number"
                  domain={[0, 1]}
                  allowDataOverflow
                  ticks={markers.map(({ ratio }) => ratio) as never}
                  tick={renderMarker}
                  tickLine={false}
                  axisLine={false}
                  tickSize={0}
                />
              </RadialBarChart>
            </ChartContainer>
          </div>
          <div className="pointer-events-none absolute inset-0 z-10">
            <div className="absolute inset-x-0 top-[58%] -translate-y-1/2">
              <MeterFigure
                exactActual={exactActual}
                actualText={actualText}
                aria
                actualColor={actualColor}
                actualClassName={large ? "text-3xl" : "text-base"}
                className="justify-center text-center [&>strong]:pointer-events-auto"
              />
            </div>
            {badge && large ? (
              <div className="pointer-events-auto absolute left-1/2 top-[70%] -translate-x-1/2">
                {badge}
              </div>
            ) : null}
          </div>
        </div>
        <div
          className={cn(
            "pointer-events-auto absolute z-20 flex flex-col items-center gap-0.5 text-center",
            large ? "inset-x-4 bottom-3" : "inset-x-2 bottom-2",
          )}
        >
          <div className="flex max-w-full items-center justify-center gap-1.5">
            {fieldDescription ? (
              <HoverHint content={fieldDescription} whenTruncated>
                <span className="min-w-0 truncate text-xs text-muted-foreground">
                  {fieldDescription}
                </span>
              </HoverHint>
            ) : null}
            {badge && !large ? <span className="shrink-0">{badge}</span> : null}
          </div>
          <div className="flex max-w-full flex-col items-center text-[0.6875rem] leading-4 text-muted-foreground">
            <HoverHint content={rangeDescription} whenTruncated>
              <span className="max-w-full truncate">{rangeDescription}</span>
            </HoverHint>
            {compactPriorLabel ? (
              <HoverHint content={compactPriorLabel} whenTruncated>
                <span className="max-w-full truncate">{compactPriorLabel}</span>
              </HoverHint>
            ) : null}
          </div>
        </div>
      </div>
    );
  }
  const bullet = kind === "bullet";
  const meterThickness = 24;
  const sorted = [...thresholds].sort((a, b) => a.value - b.value);
  // A bullet bar is graded along its length: each threshold band is solid as
  // far as the actual reaches and tinted beyond. Progress is one fill toward
  // its target, coloured by the threshold reached.
  const bandStarts = new Map([[0, color]]);
  for (const threshold of sorted) {
    const ratio = (threshold.value - min) / (max - min);
    if (ratio < 1) bandStarts.set(Math.max(0, ratio), threshold.color);
  }
  const bands = bullet
    ? [...bandStarts]
    : ([
        [
          0,
          sorted.filter((item) => item.value <= actual).at(-1)?.color ?? color,
        ],
      ] as const);
  const meterSegments = bands.flatMap(([start, fill], index) => {
    const end = bands[index + 1]?.[0] ?? 1;
    const filledEnd = Math.min(end, Math.max(start, clamped));
    return [
      { key: `filled-${index}`, length: (filledEnd - start) * 100, fill },
      {
        key: `track-${index}`,
        length: (end - filledEnd) * 100,
        fill:
          bullet && thresholds.length
            ? `color-mix(in srgb, ${fill} 24%, var(--muted))`
            : "var(--muted)",
      },
    ].filter(({ length }) => length > 0);
  });
  // A progress bar ends at its target unless a range says otherwise, so only a
  // target short of the end is marked.
  const markedTarget =
    targetRatio != null &&
    targetRatio >= 0 &&
    (bullet ? targetRatio <= 1 : targetRatio < 1)
      ? targetRatio * 100
      : null;
  return (
    // The figure stays at the top like every tile; the bar rests on the
    // bottom edge.
    <div className="flex min-h-0 flex-1 flex-col gap-2 px-4 pb-3">
      <MeterFigure
        exactActual={exactActual}
        actualText={actualText}
        actualClassName={
          compact
            ? "text-lg leading-none"
            : large
              ? "text-3xl leading-none"
              : "text-2xl leading-none"
        }
        // Progress keeps its figure row for the percentage; the change sits
        // with the previous period below.
        badge={
          bullet ? (
            badge
          ) : completionText ? (
            <span className="ml-auto font-mono text-xs font-medium tabular-nums">
              {completionText}
            </span>
          ) : null
        }
        after={
          targetText != null ? (
            <span className="text-sm font-normal tracking-normal text-muted-foreground">
              {" "}
              / {targetText}
            </span>
          ) : null
        }
      />
      <HoverHint content={valueLabel}>
        <div
          role="img"
          aria-label={valueLabel}
          className="mt-auto flex w-full shrink-0 flex-col gap-1.5"
        >
          {priorLegendLabel || outOfRange ? (
            // The range takes its own line before the previous value truncates.
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-[0.6875rem] leading-4 text-muted-foreground">
              {priorLegendLabel ? (
                <span className="flex min-w-0 items-center gap-1.5">
                  <HoverHint content={priorLegendLabel} whenTruncated>
                    <span className="min-w-0 truncate">{priorLegendLabel}</span>
                  </HoverHint>
                  {bullet ? null : badge}
                </span>
              ) : null}
              {/* The percentage already says how far past its target. */}
              {outOfRange && !(completionText && targetRatio === 1) ? (
                <span className="ml-auto shrink-0">
                  {minText} – {maxText}
                </span>
              ) : null}
            </div>
          ) : null}
          {priorMark !== null && !unscaled ? (
            <ChartContainer className="aspect-auto h-1 min-h-0 w-full min-w-0">
              <BarChart
                data={[{ key: "previous", actual: priorMark * 100 }]}
                layout="vertical"
                margin={{ top: 0, right: 0, bottom: 0, left: 0 }}
                barCategoryGap={0}
              >
                <XAxis type="number" domain={[0, 100]} hide />
                <YAxis type="category" dataKey="key" hide />
                <Bar
                  data-canvas-reference
                  dataKey="actual"
                  fill={priorColor}
                  fillOpacity={0.8}
                  barSize={4}
                  background={{
                    fill: "var(--muted)",
                    y: 0,
                    height: 4,
                    stroke: "var(--border)",
                    strokeOpacity: 0.5,
                  }}
                  isAnimationActive={false}
                />
              </BarChart>
            </ChartContainer>
          ) : null}
          {unscaled ? null : (
            // A bullet's target mark stands proud of its bar.
            <ChartContainer
              className={cn(
                "aspect-auto min-h-0 w-full min-w-0",
                bullet ? "h-8" : "h-6",
              )}
            >
              <BarChart
                data={[
                  {
                    key: "meter",
                    ...Object.fromEntries(
                      meterSegments.map(({ key, length }) => [key, length]),
                    ),
                  },
                ]}
                layout="vertical"
                margin={{ top: 0, right: 0, bottom: 0, left: 0 }}
                barCategoryGap={0}
              >
                <XAxis type="number" domain={[0, 100]} hide />
                <YAxis type="category" dataKey="key" hide />
                {meterSegments.map(({ key, fill }) => (
                  <Bar
                    key={key}
                    dataKey={key}
                    fill={fill}
                    stackId="meter"
                    barSize={meterThickness}
                    isAnimationActive={false}
                  />
                ))}
                {markedTarget !== null ? (
                  <ReferenceLine
                    x={markedTarget}
                    stroke="var(--foreground)"
                    strokeWidth={2}
                    isFront
                  />
                ) : null}
              </BarChart>
            </ChartContainer>
          )}
        </div>
      </HoverHint>
    </div>
  );
}

// --------------------------------------------------------------- metrics

export interface CanvasSparklinePoint {
  readonly timestampMs: number;
  readonly value: number | null;
}

/** A tile's trend without axes: a filled line over its own value range. */
export function CanvasSparkline({
  points,
  color,
}: {
  readonly points: readonly CanvasSparklinePoint[];
  readonly color: string;
}) {
  const first = points[0],
    last = points.at(-1);
  if (!first || !last || last.timestampMs <= first.timestampMs) return null;
  let hi = -Infinity,
    lo = Infinity;
  for (const point of points)
    if (point.value !== null) {
      hi = Math.max(hi, point.value);
      lo = Math.min(lo, point.value);
    }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
  const segments: [number, number][][] = [];
  let current: [number, number][] = [];
  for (const point of points) {
    if (point.value === null) {
      if (current.length) segments.push(current);
      current = [];
      continue;
    }
    const x =
      ((point.timestampMs - first.timestampMs) /
        (last.timestampMs - first.timestampMs)) *
      100;
    const y = 24 - ((point.value - lo) / (hi - lo || 1)) * 24;
    current.push([x, y]);
  }
  if (current.length) segments.push(current);
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 100 24"
      preserveAspectRatio="none"
      className="h-full min-h-9 w-full"
    >
      {segments.map((segment, i) => {
        const start = segment[0]!,
          end = segment.at(-1)!;
        const stroke = segment.map(([x, y]) => x + "," + y).join(" ");
        return (
          <g key={i} data-canvas-mark="history-segment">
            {segment.length > 1 ? (
              <polygon
                points={start[0] + ",24 " + stroke + " " + end[0] + ",24"}
                fill={color}
                fillOpacity={0.18}
              />
            ) : null}
            {segment.length > 1 ? (
              <polyline
                points={stroke}
                fill="none"
                stroke={color}
                strokeWidth={1.2}
                vectorEffect="non-scaling-stroke"
              />
            ) : (
              <circle cx={start[0]} cy={start[1]} r={1} fill={color} />
            )}
          </g>
        );
      })}
    </svg>
  );
}

export interface CanvasMetricRowScene {
  readonly key: string;
  readonly label: string;
  /** The formatted figure. */
  readonly text: string;
  /** The exact number, shown on hover when the text is rounded. */
  readonly exact?: string;
  /** The change against the previous period (badge or muted base). */
  readonly delta?: ReactNode;
}

export interface CanvasMetricTileChartProps {
  /** "list" shows one row per value; "tile" shows the first row large. */
  readonly layout: "list" | "tile";
  readonly rows: readonly CanvasMetricRowScene[];
  readonly compact: boolean;
  /** List rows stack label over value (every size but the fat card). */
  readonly stacked?: boolean;
  /** The big square card sets its figure larger. */
  readonly bigCube?: boolean;
  /** The card's title already names the figure; the name is for readers only. */
  readonly hideLabel?: boolean;
  /** A rated icon beside the figure (Web Vitals tiles). */
  readonly rating?: ReactNode;
  /** The trend as an area chart, in the tile's trend slot. */
  readonly trendArea?: ReactNode;
  /** The trend as a sparkline, when no area chart can be drawn. */
  readonly sparkline?: {
    readonly points: readonly CanvasSparklinePoint[];
    readonly color: string;
  };
  /** Current and previous bars, when there is no trend. */
  readonly referenceBars?: ReactNode;
  /** One muted line at the foot when there is neither trend nor bars. */
  readonly footnote?: string | null;
}

function MetricScalar({
  row,
  className,
}: {
  readonly row: CanvasMetricRowScene;
  readonly className: string;
}) {
  return (
    <HoverHint content={row.exact}>
      <strong
        data-canvas-scalar
        className={cn(
          "min-w-0 break-all font-mono font-semibold leading-none tracking-tight tabular-nums",
          className,
        )}
      >
        <span
          data-canvas-scalar-display
          aria-hidden={row.exact ? true : undefined}
        >
          {row.text}
        </span>
        {row.exact ? <span className="sr-only">{row.exact}</span> : null}
      </strong>
    </HoverHint>
  );
}

/** The metric tile (value, change, trend) and the metric list. */
export function CanvasMetricTileChart({
  layout,
  rows,
  compact,
  stacked = false,
  bigCube = false,
  hideLabel = false,
  rating,
  trendArea,
  sparkline,
  referenceBars,
  footnote,
}: CanvasMetricTileChartProps) {
  const trendPlot = trendArea ? (
    <div className="mt-3 min-h-12 flex-1">{trendArea}</div>
  ) : sparkline ? (
    <div className="mt-3 flex min-h-10 flex-1 flex-col justify-end">
      <CanvasSparkline points={sparkline.points} color={sparkline.color} />
    </div>
  ) : null;
  if (layout === "list")
    // The V1 metric list: one row per value, label then value and change.
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <ul className="flex min-h-0 flex-1 flex-col px-4 pb-1">
          {rows.map((row) => (
            <li
              key={row.key}
              className={cn(
                "flex min-h-0 flex-1 border-b border-border/60 last:border-0",
                stacked
                  ? "flex-col justify-center gap-0.5"
                  : "items-center justify-between gap-2",
              )}
            >
              <HoverHint content={row.label} whenTruncated>
                <span className="min-w-0 truncate text-xs text-muted-foreground">
                  {row.label}
                </span>
              </HoverHint>
              <span className="flex shrink-0 items-baseline gap-1.5">
                <MetricScalar
                  row={row}
                  className={stacked && !compact ? "text-lg" : "text-base"}
                />
                {row.delta}
              </span>
            </li>
          ))}
        </ul>
        {trendPlot}
      </div>
    );
  const row = rows[0];
  if (!row) return null;
  // The V1 tile: value and change top-left at the same height on every
  // tile, the trend flush below it.
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="px-4">
        <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1">
          <MetricScalar
            row={row}
            className={compact ? "text-lg" : bigCube ? "text-3xl" : "text-2xl"}
          />
          {row.delta}
          {rating}
        </p>
        {/* The field name follows the figure, so the figure sits where the
            preset tiles put theirs. */}
        <HoverHint content={hideLabel ? null : row.label} whenTruncated>
          <span
            className={
              hideLabel
                ? "sr-only"
                : "mt-1.5 block min-w-0 truncate text-xs text-muted-foreground"
            }
          >
            {row.label}
          </span>
        </HoverHint>
      </div>
      {trendPlot}
      {referenceBars}
      {footnote ? (
        <p className="mt-auto truncate px-4 pb-3 text-xs text-muted-foreground">
          {footnote}
        </p>
      ) : null}
    </div>
  );
}

// ----------------------------------------------------------------- share

export interface CanvasShareSlice extends DonutChartDataPoint {
  /** The formatted share, e.g. "12.3%". */
  readonly shareText: string;
  /** Drawn in the list in place of the label, such as an icon before it. */
  readonly content?: ReactNode;
  /** Change against the previous period, shown in the full list. */
  readonly change?: ReactNode;
  /** Handed back on click, to filter by this part. */
  readonly select?: unknown;
}

export interface CanvasShareRingChartProps {
  readonly slices: readonly CanvasShareSlice[];
  readonly comparisonData: readonly DonutChartDataPoint[];
  readonly pie: boolean;
  /** "cube" without focus draws the ring alone; "tall" stacks. */
  readonly size?: string;
  readonly focus?: boolean;
  readonly locale: ChartLocale;
  readonly valueLabel: string;
  readonly currentLabel?: string;
  readonly comparisonLabel?: string;
  readonly onSelect?: CanvasChartSelect;
}

/**
 * Every part's swatch, name and share, with its change when compared. A list
 * longer than its room scrolls under the fading masks instead of folding the
 * rest into "+N".
 */
function ShareList({
  slices,
  held,
  onHold,
  compared,
  onSelect,
  tiled = false,
}: {
  /** Short rows in as many columns as fit, for a list under a chart. */
  readonly tiled?: boolean;
  readonly slices: readonly CanvasShareSlice[];
  readonly held: string | null;
  readonly onHold: (key: string | null) => void;
  readonly compared: boolean;
  readonly onSelect?: CanvasChartSelect;
}) {
  return (
    <VerticalScrollMask
      className="max-h-full min-h-0 min-w-0 text-xs"
      maskClassName="from-card via-card/80 to-transparent"
      syncKey={slices.length}
    >
      <ul
        className={cn(
          tiled &&
            "grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-x-4",
        )}
      >
        {slices.map((slice) => {
          const pick =
            slice.select !== undefined && onSelect
              ? () => onSelect(slice.select)
              : undefined;
          const Row = pick ? "button" : "div";
          return (
            <li
              key={slice.key}
              onMouseEnter={() => onHold(slice.key)}
              onMouseLeave={() => onHold(null)}
              className={cn(
                "transition-opacity",
                held && held !== slice.key && "opacity-50",
              )}
            >
              <Row
                {...(pick ? { type: "button" as const, onClick: pick } : {})}
                className={cn(
                  "flex w-full items-center gap-2 px-1 text-left",
                  tiled ? "h-6" : "h-7",
                  pick && "cursor-pointer",
                )}
              >
                <span
                  className="size-2 shrink-0"
                  style={{ background: slice.color }}
                />
                {slice.content ? (
                  <span className="min-w-0 flex-1">{slice.content}</span>
                ) : (
                  <HoverHint content={slice.label} whenTruncated>
                    <span className="min-w-0 flex-1 truncate">
                      {slice.label}
                    </span>
                  </HoverHint>
                )}
                <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                  {slice.shareText}
                </span>
                {compared ? (
                  <span
                    className={cn(
                      "flex shrink-0 justify-end",
                      tiled ? "w-14" : "w-16",
                    )}
                  >
                    {slice.change}
                  </span>
                ) : null}
              </Row>
            </li>
          );
        })}
      </ul>
    </VerticalScrollMask>
  );
}

export interface CanvasWaffleChartProps {
  readonly slices: readonly (CanvasShareSlice & {
    readonly tip: CanvasChartTip;
  })[];
  /** The slice each square stands for, row by row. */
  readonly cells: readonly number[];
  readonly columns: number;
  readonly lines: number;
  readonly compared: boolean;
  /** A small tile is the squares alone. */
  readonly compact: boolean;
  readonly label: string;
  readonly onSelect?: CanvasChartSelect;
}

/** Waffle in the share anatomy: the squares over the list of their parts. */
export function CanvasWaffleChart({
  slices,
  cells,
  columns,
  lines,
  compared,
  compact,
  label,
  onSelect,
}: CanvasWaffleChartProps) {
  const [held, onHold] = useHeldHighlight();
  return (
    <SvgTooltipLayer
      tips={slices.map((slice) => slice.tip)}
      className="flex min-h-0 w-full min-w-0 flex-1 flex-col gap-3 px-4 pb-4"
    >
      <div
        className="flex min-h-0 w-full flex-1 items-center justify-center"
        style={{ containerType: "size" }}
      >
        <div
          role="img"
          aria-label={`${label}: ${slices
            // The tip's first row is the value with its share.
            .map((slice) => `${slice.label} ${slice.tip.rows[0]!.value}`)
            .join(", ")}`}
          className="grid gap-0.5"
          style={{
            // A tile read by counting stays square; the list lets a larger one
            // take the room it is given, short of flat strips.
            width: compact ? "min(100cqw, 100cqh)" : "min(100cqw, 160cqh)",
            height: "min(100cqh, 100cqw)",
            gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
            gridTemplateRows: `repeat(${lines}, minmax(0, 1fr))`,
          }}
        >
          {cells.map((at, cell) => {
            const slice = slices[at]!;
            const pick =
              slice.select !== undefined && onSelect
                ? () => onSelect(slice.select)
                : undefined;
            return (
              <span
                key={cell}
                data-canvas-tip={at}
                onPointerEnter={() => onHold(slice.key)}
                onPointerLeave={() => onHold(null)}
                onClick={pick}
                className={cn(
                  "transition-opacity",
                  pick && "cursor-pointer",
                  held && held !== slice.key && "opacity-30",
                )}
                style={{ backgroundColor: slice.color }}
              />
            );
          })}
        </div>
      </div>
      {compact ? null : (
        <div className="flex max-h-[40%] min-h-0 shrink-0 flex-col">
          <ShareList
            tiled
            slices={slices}
            held={held}
            onHold={onHold}
            compared={compared}
            onSelect={onSelect}
          />
        </div>
      )}
    </SvgTooltipLayer>
  );
}

/**
 * Pie and donut in the V1 share anatomy: the ring beside (or above, when
 * tall) a legend of swatch, label and share; a small tile is the bare ring,
 * read by hovering, a donut naming the hovered slice in its centre.
 */
export function CanvasShareRingChart({
  slices,
  comparisonData,
  pie,
  size,
  focus,
  locale,
  valueLabel,
  currentLabel,
  comparisonLabel,
  onSelect,
}: CanvasShareRingChartProps) {
  const [highlight, setHighlight] = useHeldHighlight();
  const picks = new Map(
    onSelect
      ? slices.flatMap(({ key, select }) =>
          select === undefined ? [] : [[key, select] as const],
        )
      : [],
  );
  const pickable = <T extends DonutChartDataPoint>(item: T) => ({
    ...item,
    selectable: picks.has(item.key),
  });
  const ring = (
    <DonutChart
      data={slices.map(pickable)}
      comparisonData={comparisonData.map(pickable)}
      onSegmentClick={(key) => {
        if (picks.has(key)) onSelect?.(picks.get(key));
      }}
      currentLabel={currentLabel}
      comparisonLabel={comparisonLabel}
      innerRadius={pie ? 0 : "68%"}
      outerRadius="96%"
      locale={locale}
      valueLabel={valueLabel}
      highlightedKey={highlight}
      onHighlightChange={setHighlight}
      className="aspect-square h-full w-full"
    />
  );
  if (size === "cube" && !focus) {
    const centered = pie
      ? undefined
      : (slices.find(({ key }) => key === highlight) ?? slices[0]);
    return (
      <div className="flex h-full min-h-0 w-full flex-1 flex-col px-2 pb-3">
        <div
          className="flex min-h-0 flex-1 items-center justify-center px-2"
          style={{ containerType: "size" }}
        >
          <div
            className="relative aspect-square"
            style={{ width: "min(100cqw, 100cqh)" }}
          >
            {ring}
            {centered ? (
              <div className="pointer-events-none absolute inset-[22%] flex flex-col items-center justify-center gap-0.5 text-center">
                <span className="line-clamp-2 max-w-full break-words text-[11px] leading-tight text-muted-foreground">
                  {centered.label}
                </span>
                <span className="font-mono text-sm font-semibold tabular-nums">
                  {centered.shareText}
                </span>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "flex h-full min-h-0 w-full flex-1 gap-4 px-4 pb-4",
        size === "tall" ? "flex-col" : "items-center",
      )}
      style={{ containerType: "size" }}
    >
      <div
        className="aspect-square shrink-0 self-center"
        style={{
          width: size === "tall" ? "min(100cqw, 55cqh)" : "min(48cqw, 100cqh)",
        }}
      >
        {ring}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col justify-center self-stretch">
        <ShareList
          slices={slices}
          held={highlight}
          onHold={setHighlight}
          compared={comparisonData.length > 0}
          onSelect={onSelect}
        />
      </div>
    </div>
  );
}

// ----------------------------------------------------------------- radar

export interface CanvasRadarLine {
  /** The row key holding this line's values. */
  readonly key: string;
  readonly color: string;
  readonly label: string;
  /** Set when the line has a previous-period outline (key + "Reference"). */
  readonly referenceColor?: string;
}

export interface CanvasRadarChartProps {
  /** One row per axis: `label`, `index` into `tips`, plus a number per line
   * key (and `<key>Reference`). */
  readonly rows: readonly Record<string, number | string>[];
  readonly lines: readonly CanvasRadarLine[];
  /** The tooltip of each axis. */
  readonly tips?: readonly {
    readonly title: string;
    readonly rows: readonly ChartTooltipRow[];
  }[];
  /** Series left out, counted at the end of the legend. */
  readonly more?: number;
  /** A short line under the chart, such as the count of axes left out. */
  readonly note?: string;
  /** A one-cell card: a wider web and shorter axis names. */
  readonly compact?: boolean;
}

/**
 * The V1 radar anatomy: hairline grid, 10px muted ticks, a 1.5px line over a
 * light fill; several series add a legend underneath.
 */
/** Longest axis name a one-cell radar draws; the tooltip has it whole. */
const RADAR_COMPACT_LABEL = 8;
const radarTick = (label: string) =>
  label.length > RADAR_COMPACT_LABEL
    ? `${label.slice(0, RADAR_COMPACT_LABEL - 1)}…`
    : label;

export function CanvasRadarChart({
  compact = false,
  rows,
  lines,
  tips,
  more,
  note,
}: CanvasRadarChartProps) {
  return (
    <div
      className={`flex min-h-0 w-full flex-1 flex-col ${compact ? "pb-1" : "pb-3"}`}
    >
      <ChartContainer
        config={{}}
        className={`aspect-auto min-h-0 w-full flex-1 ${compact ? "px-1" : "px-2"}`}
      >
        {/* An odd web reaches less far down than up, so it sits lower. */}
        <RadarChart
          data={[...rows]}
          outerRadius={compact ? "78%" : "68%"}
          cy={compact && rows.length % 2 ? "54%" : "50%"}
          margin={
            compact ? { top: 0, right: 0, bottom: 0, left: 0 } : undefined
          }
        >
          <PolarGrid stroke="var(--color-border)" />
          <PolarAngleAxis
            dataKey="label"
            tickFormatter={compact ? radarTick : undefined}
            tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }}
          />
          {tips ? (
            <ChartTooltip
              cursor={false}
              content={({ active, payload }) => {
                const tip = tips[Number(payload?.[0]?.payload?.index)];
                return active && tip ? (
                  <ChartTooltipBox title={tip.title} rows={tip.rows} />
                ) : null;
              }}
            />
          ) : null}
          {lines.flatMap(({ key, referenceColor }) =>
            referenceColor
              ? [
                  <Radar
                    key={`${key}Reference`}
                    data-canvas-reference
                    dataKey={`${key}Reference`}
                    fill="none"
                    stroke={referenceColor}
                    strokeWidth={CHART_STROKE_WIDTH}
                    strokeDasharray={CHART_COMPARISON_DASH}
                    connectNulls
                    isAnimationActive={false}
                  />,
                ]
              : [],
          )}
          {lines.map(({ key, color }) => (
            <Radar
              key={key}
              dataKey={key}
              fill={color}
              stroke={color}
              strokeWidth={1.5}
              fillOpacity={lines.length > 1 ? 0.12 : 0.2}
              connectNulls
              isAnimationActive={false}
            />
          ))}
        </RadarChart>
      </ChartContainer>
      {lines.length > 1 ? (
        <div className="px-2">
          <ChartLegend
            items={lines.map(({ key, color, label }) => ({
              key,
              color,
              label,
            }))}
            more={more}
          />
        </div>
      ) : null}
      {note ? (
        <div className="px-4 text-right text-xs text-muted-foreground">
          {note}
        </div>
      ) : null}
    </div>
  );
}

// ----------------------------------------------------------------- pivot

/** Pivot headers share the data table's 32px header height. */
const PIVOT_HEAD = "h-8";
/** The first column stays put while the others scroll sideways under it. */
const PIVOT_PINNED =
  "[&_tr>*:first-child]:sticky [&_tr>*:first-child]:left-0 [&_tr>*:first-child]:z-[1] [&_tr>*:first-child]:bg-card [&_thead_th]:sticky [&_thead_th]:top-0 [&_thead_th]:z-[2] [&_thead_th]:bg-card [&_thead_th:first-child]:z-[3]";

/** A figure with its change on a second line, when there is one. */
function PivotFigure({
  text,
  change,
}: {
  readonly text: string;
  readonly change?: ReactNode;
}) {
  if (!change) return text;
  return (
    <span className="flex flex-col items-end">
      <span>{text}</span>
      {change}
    </span>
  );
}

export interface CanvasPivotCell {
  readonly key: string;
  readonly text: string;
  /** The value state of the source cell (value, missing, ...). */
  readonly state: string;
  /** Tooltip with the previous period's value, when compared. */
  readonly hint?: ReactNode;
  /** The change against the previous period, shown under the value. */
  readonly change?: ReactNode;
}

export interface CanvasPivotTotal {
  readonly key: string;
  readonly text: string;
  readonly change?: ReactNode;
}

export interface CanvasPivotRow {
  readonly key: string;
  readonly label: string;
  readonly cells: readonly CanvasPivotCell[];
  /** Per-value subtotals, present only when the table shows totals. */
  readonly subtotals: readonly CanvasPivotTotal[];
}

export interface CanvasPivotTableChartProps {
  readonly rowHeader: string;
  /** One header per column x value pair, already combined. */
  readonly columnHeaders: readonly { key: string; label: string }[];
  /** Headers of the subtotal columns; empty without totals. */
  readonly subtotalHeaders: readonly { key: string; label: string }[];
  /** The rows shown so far. */
  readonly rows: readonly CanvasPivotRow[];
  /** Footer totals; absent without totals. */
  readonly footer?: {
    readonly label: string;
    readonly cells: readonly CanvasPivotTotal[];
    readonly grand: readonly CanvasPivotTotal[];
  };
  readonly ariaRowCount: number;
  readonly ariaColCount: number;
  /** More rows exist than are shown; reaching the end asks for the next batch. */
  readonly more: boolean;
  /** Changes with every batch so a sentinel still in view asks again. */
  readonly step: number;
  readonly onLoadMore: () => void;
}

/** Calls `onReach` when the returned ref's element is in view while
 * `enabled`, so a long table can add its next batch of rows. A new `step`
 * observes again, so a sentinel still in view after a batch asks again. */
function useRevealSentinel(
  enabled: boolean,
  step: number,
  onReach: () => void,
) {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const latest = useRef(onReach);
  useEffect(() => {
    latest.current = onReach;
  });
  useEffect(() => {
    if (!enabled || !node || typeof IntersectionObserver === "undefined")
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) latest.current();
      },
      { rootMargin: "0px 0px 120px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, node, step]);
  return setNode;
}

/** The pivot table: row x column cells, subtotals and footer totals. */
export function CanvasPivotTableChart({
  rowHeader,
  columnHeaders,
  subtotalHeaders,
  rows,
  footer,
  ariaRowCount,
  ariaColCount,
  more,
  step,
  onLoadMore,
}: CanvasPivotTableChartProps) {
  const sentinel = useRevealSentinel(more, step, onLoadMore);
  const totals = subtotalHeaders.length > 0;
  return (
    // The table's own sideways scroller and the top fade would unpin the header.
    <div className="flex min-h-0 flex-1 flex-col pb-3 [&_[data-slot=table-container]]:overflow-visible! [&_[data-slot=table-container]_.os-scrollbar-viewport]:overflow-visible! [&_[data-slot=table-container]_.os-scrollbar]:hidden [&_[data-slot=table-container]>[aria-hidden]]:hidden [&_.bg-gradient-to-b]:hidden">
      <VerticalScrollMask
        axis="both"
        className="min-h-0 flex-1"
        maskClassName="from-card via-card/80 to-transparent"
        syncKey={rows.length}
      >
        <Table
          className={cn(
            "tabular-nums [&_tr>*:first-child]:pl-4 [&_tr>*:last-child]:pr-4",
            PIVOT_PINNED,
          )}
          aria-rowcount={ariaRowCount}
          aria-colcount={ariaColCount}
        >
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col" className={PIVOT_HEAD}>
                {rowHeader}
              </TableHead>
              {columnHeaders.map(({ key, label }) => (
                <TableHead
                  key={key}
                  scope="col"
                  className={cn(PIVOT_HEAD, "text-right text-muted-foreground")}
                >
                  {label}
                </TableHead>
              ))}
              {subtotalHeaders.map(({ key, label }) => (
                <TableHead
                  key={key}
                  scope="col"
                  className={cn(PIVOT_HEAD, "text-right text-muted-foreground")}
                >
                  {label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.key}>
                <TableHead
                  scope="row"
                  className="h-auto py-2 font-normal leading-5"
                >
                  {row.label}
                </TableHead>
                {row.cells.map((cell) => (
                  <HoverHint key={cell.key} content={cell.hint ?? null}>
                    <TableCell
                      adjustCheckboxPadding={false}
                      data-value-state={cell.state}
                      className="text-right leading-5"
                    >
                      <PivotFigure text={cell.text} change={cell.change} />
                    </TableCell>
                  </HoverHint>
                ))}
                {row.subtotals.map((sub) => (
                  <TableCell
                    key={sub.key}
                    adjustCheckboxPadding={false}
                    className="border-l border-border text-right leading-5"
                  >
                    <PivotFigure text={sub.text} change={sub.change} />
                  </TableCell>
                ))}
              </TableRow>
            ))}
            {more ? (
              <TableRow aria-hidden className="border-0 hover:bg-transparent">
                <TableCell
                  ref={sentinel}
                  adjustCheckboxPadding={false}
                  colSpan={1 + columnHeaders.length + subtotalHeaders.length}
                  className="h-px p-0"
                />
              </TableRow>
            ) : null}
          </TableBody>
          {totals && footer ? (
            <TableFooter className="bg-transparent">
              <TableRow className="hover:bg-transparent">
                <TableHead scope="row" className="h-auto py-2">
                  {footer.label}
                </TableHead>
                {footer.cells.map((cell) => (
                  <TableCell
                    key={cell.key}
                    adjustCheckboxPadding={false}
                    className="text-right leading-5"
                  >
                    <PivotFigure text={cell.text} change={cell.change} />
                  </TableCell>
                ))}
                {footer.grand.map((cell) => (
                  <TableCell
                    key={cell.key}
                    adjustCheckboxPadding={false}
                    className="border-l border-border text-right leading-5"
                  >
                    <PivotFigure text={cell.text} change={cell.change} />
                  </TableCell>
                ))}
              </TableRow>
            </TableFooter>
          ) : null}
        </Table>
      </VerticalScrollMask>
    </div>
  );
}

/** The text card: the author's text, wrapped and scrollable. */
export function CanvasTextBlock({ text }: { readonly text?: string }) {
  return (
    <VerticalScrollMask
      className="h-full min-h-0"
      maskClassName="from-card via-card/80 to-transparent"
      syncKey={text}
    >
      <p className="whitespace-pre-wrap break-words px-3 pb-3 text-sm text-foreground/90">
        {text}
      </p>
    </VerticalScrollMask>
  );
}
