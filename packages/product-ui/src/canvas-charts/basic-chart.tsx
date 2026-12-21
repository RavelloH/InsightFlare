import { type ReactNode, useEffect, useRef, useState } from "react";
import { ChartContainer } from "@insightflare/ui/chart";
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
import { PolarAngleAxis, PolarGrid, Radar, RadarChart } from "recharts";

import {
  CHART_COMPARISON_DASH,
  CHART_STROKE_WIDTH,
} from "../charts/chart-chrome";
import { DonutChart, type DonutChartDataPoint } from "../charts/donut-chart";
import { HoverHint } from "../charts/hover-hint";
import type { ChartLocale } from "../charts/types";
import { cn } from "../utils/cn";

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
  /** CSS colour of the threshold mark. */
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
  /** Accessible and hover description of the whole meter. */
  readonly valueLabel: string;
  /** Change against the previous period, drawn beside the figure. */
  readonly badge?: ReactNode;
  readonly min: number;
  readonly max: number;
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
}: {
  readonly exactActual?: string;
  readonly actualText: string;
  readonly aria?: boolean;
  readonly after?: ReactNode;
  readonly badge?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end gap-x-1.5 gap-y-1">
      <HoverHint content={exactActual}>
        <strong
          data-canvas-scalar
          className="min-w-0 break-all font-mono text-2xl font-semibold tracking-tight tabular-nums"
          aria-label={aria ? exactActual : undefined}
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

/** Gauge arc, bullet bar or progress bar with its figure. */
export function CanvasMeterChart({
  kind,
  actualText,
  exactActual,
  targetText,
  valueLabel,
  badge,
  min,
  max,
  clamped,
  outOfRange,
  targetRatio,
  priorMark,
  priorColor,
  color,
  thresholds,
}: CanvasMeterChartProps) {
  if (kind === "gauge")
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2 px-4 pb-3">
        <MeterFigure
          exactActual={exactActual}
          actualText={actualText}
          aria
          badge={badge}
        />
        <span className="-mt-1 text-xs text-muted-foreground">
          {min} – {max}
          {targetText != null ? ` · ${targetText}` : ""}
        </span>
        <HoverHint content={valueLabel}>
          <svg
            viewBox="0 0 120 65"
            role="img"
            aria-label={valueLabel}
            // The figure sits at the top like every tile; the arc fills the
            // rest and rests on the bottom edge.
            preserveAspectRatio="xMidYMax meet"
            className="min-h-0 w-full flex-1"
          >
            <path
              d="M 12 58 A 48 48 0 0 1 108 58"
              pathLength={100}
              fill="none"
              stroke="var(--border)"
              strokeWidth={8}
            />
            <path
              d="M 12 58 A 48 48 0 0 1 108 58"
              pathLength={100}
              fill="none"
              stroke={color}
              strokeWidth={8}
              strokeDasharray={`${clamped * 100} 100`}
            />
            {thresholds.flatMap(({ value, color: markColor }, i) => {
              const t = (value - min) / (max - min);
              if (!(t >= 0 && t <= 1)) return [];
              const cos = Math.cos(t * Math.PI);
              const sin = Math.sin(t * Math.PI);
              return [
                <line
                  key={i}
                  data-canvas-threshold
                  x1={60 - 41 * cos}
                  y1={58 - 41 * sin}
                  x2={60 - 55 * cos}
                  y2={58 - 55 * sin}
                  stroke={markColor}
                  strokeWidth={1.5}
                />,
              ];
            })}
            {targetRatio != null && targetRatio >= 0 && targetRatio <= 1 ? (
              <circle
                cx={60 - 48 * Math.cos(targetRatio * Math.PI)}
                cy={58 - 48 * Math.sin(targetRatio * Math.PI)}
                r={3}
                // A target is the card's own goal, drawn like the bullet and
                // progress target lines; gold means period comparison only.
                fill="var(--foreground)"
              />
            ) : null}
            {priorMark !== null
              ? (() => {
                  // A small gold pointer outside the arc, tip inward.
                  const cos = Math.cos(priorMark * Math.PI);
                  const sin = Math.sin(priorMark * Math.PI);
                  const at = (r: number, side: number) =>
                    `${60 - r * cos + side * 2.75 * sin},${58 - r * sin - side * 2.75 * cos}`;
                  return (
                    <polygon
                      data-canvas-reference
                      points={`${at(52.5, 0)} ${at(58, 1)} ${at(58, -1)}`}
                      fill={priorColor}
                    />
                  );
                })()
              : null}
          </svg>
        </HoverHint>
      </div>
    );
  return (
    // The figure stays at the top like every tile; the bar rests on the
    // bottom edge.
    <div className="flex min-h-0 flex-1 flex-col gap-2 px-4 pb-3">
      <MeterFigure
        exactActual={exactActual}
        actualText={actualText}
        badge={badge}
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
        <svg
          role="img"
          aria-label={valueLabel}
          viewBox="0 0 100 12"
          preserveAspectRatio="none"
          className={
            kind === "bullet"
              ? "mt-auto h-3 w-full shrink-0"
              : "mt-auto h-2 w-full shrink-0"
          }
        >
          <rect width={100} height={12} fill="var(--muted)" />
          <rect
            y={kind === "bullet" ? 3 : 0}
            width={clamped * 100}
            height={kind === "bullet" ? 6 : 12}
            fill={color}
            className="transition-[width] duration-300 ease-out motion-reduce:transition-none"
          />
          {/* Thresholds sit above the fill so they stay visible once passed. */}
          {thresholds.flatMap(({ value, color: markColor }, i) => {
            const x = (value - min) / (max - min);
            return x < 0 || x > 1
              ? []
              : [
                  <line
                    key={i}
                    data-canvas-threshold
                    x1={x * 100}
                    x2={x * 100}
                    y1={0}
                    y2={12}
                    stroke={markColor}
                    strokeWidth={2}
                    vectorEffect="non-scaling-stroke"
                  />,
                ];
          })}
          {targetRatio != null && targetRatio >= 0 && targetRatio <= 1 ? (
            <line
              x1={targetRatio * 100}
              x2={targetRatio * 100}
              y1={0}
              y2={12}
              stroke="var(--foreground)"
              strokeWidth={2}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
          {priorMark !== null ? (
            <line
              data-canvas-reference
              x1={priorMark * 100}
              x2={priorMark * 100}
              y1={0}
              y2={12}
              stroke={priorColor}
              strokeWidth={CHART_STROKE_WIDTH}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </svg>
      </HoverHint>
      {outOfRange && (
        <span className="text-xs text-muted-foreground">
          {min} – {max}
        </span>
      )}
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
        <p className="flex flex-wrap items-end gap-x-1.5 gap-y-1">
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
}

export interface CanvasShareRingChartProps {
  readonly slices: readonly CanvasShareSlice[];
  readonly comparisonData: readonly DonutChartDataPoint[];
  readonly pie: boolean;
  /** "cube" without focus puts the list under the ring; "tall" stacks. */
  readonly size?: string;
  readonly focus?: boolean;
  readonly locale: ChartLocale;
  readonly valueLabel: string;
  readonly currentLabel?: string;
  readonly comparisonLabel?: string;
}

/**
 * Pie and donut in the V1 share anatomy: the ring beside (or above, when
 * tall) a legend of swatch, label and share; a bare ring with the hovered
 * slice in its centre on a small tile.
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
}: CanvasShareRingChartProps) {
  const [highlight, setHighlight] = useState<string | null>(null);
  const ring = (
    <DonutChart
      data={slices}
      comparisonData={comparisonData}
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
  // Every slice is listed; a list longer than its room scrolls under the
  // fading masks instead of folding the rest into "+N".
  const list = (compact: boolean) => (
    <VerticalScrollMask
      className={cn(
        "min-w-0 text-xs",
        compact ? "max-h-[4.5rem] shrink-0" : "max-h-full min-h-0",
      )}
      // Keep enough room for the ring even when the full legend wants
      // three rows. Its remaining rows are still available by scrolling.
      style={
        compact
          ? { maxHeight: "min(4.5rem, max(1.5rem, calc(100cqh - 4rem)))" }
          : undefined
      }
      maskClassName="from-card via-card/80 to-transparent"
      syncKey={slices.length}
    >
      <ul>
        {slices.map((slice) => (
          <li
            key={slice.key}
            onMouseEnter={() => setHighlight(slice.key)}
            onMouseLeave={() => setHighlight(null)}
            className={cn(
              "flex w-full items-center gap-2 px-1 transition-opacity",
              compact ? "h-6" : "h-7",
              highlight && highlight !== slice.key && "opacity-50",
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
                <span className="min-w-0 flex-1 truncate">{slice.label}</span>
              </HoverHint>
            )}
            <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
              {slice.shareText}
            </span>
            {comparisonData.length && !compact ? slice.change : null}
          </li>
        ))}
      </ul>
    </VerticalScrollMask>
  );
  if (size === "cube" && !focus) {
    const centered = pie
      ? undefined
      : (slices.find(({ key }) => key === highlight) ?? slices[0]);
    // No room beside the ring: the full list scrolls under it, using only
    // the height left by the plot and the card's bottom inset.
    return (
      <div
        className="flex h-full min-h-0 w-full flex-1 flex-col px-2 pb-3"
        style={{ containerType: "size" }}
      >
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
        {list(true)}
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
        {list(false)}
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
  /** One row per axis: `label`, plus a number per line key (and `<key>Reference`). */
  readonly rows: readonly Record<string, number | string>[];
  readonly lines: readonly CanvasRadarLine[];
}

/**
 * The V1 radar anatomy: hairline grid, 10px muted ticks, a 1.5px line over a
 * light fill; several series add a legend underneath.
 */
export function CanvasRadarChart({ rows, lines }: CanvasRadarChartProps) {
  return (
    <div className="flex min-h-0 w-full flex-1 flex-col">
      <ChartContainer
        config={{}}
        className="aspect-auto min-h-0 w-full flex-1 px-2 pb-3"
      >
        <RadarChart data={[...rows]} outerRadius="68%">
          <PolarGrid stroke="var(--color-border)" />
          <PolarAngleAxis
            dataKey="label"
            tick={{ fontSize: 10, fill: "var(--color-muted-foreground)" }}
          />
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
              isAnimationActive={false}
            />
          ))}
        </RadarChart>
      </ChartContainer>
      {lines.length > 1 ? (
        <div className="flex shrink-0 flex-wrap gap-x-3 gap-y-1 px-4 pb-3 text-xs text-muted-foreground">
          {lines.map(({ key, color, label }) => (
            <span
              key={key}
              className="inline-flex min-w-0 items-center gap-1.5"
            >
              <span className="size-2 shrink-0" style={{ background: color }} />
              <span className="truncate">{label}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

// ----------------------------------------------------------------- pivot

/** Pivot headers share the data table's 32px header height. */
const PIVOT_HEAD = "h-8";

export interface CanvasPivotCell {
  readonly key: string;
  readonly text: string;
  /** The value state of the source cell (value, missing, ...). */
  readonly state: string;
  /** Tooltip with the previous period's value, when compared. */
  readonly hint?: ReactNode;
}

export interface CanvasPivotRow {
  readonly key: string;
  readonly label: string;
  readonly cells: readonly CanvasPivotCell[];
  /** Per-value subtotals, present only when the table shows totals. */
  readonly subtotals: readonly { key: string; text: string }[];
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
    readonly cells: readonly { key: string; text: string }[];
    readonly grand: readonly { key: string; text: string }[];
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
    <div className="flex min-h-0 flex-1 flex-col pb-3">
      <VerticalScrollMask
        className="min-h-0 flex-1"
        maskClassName="from-card via-card/80 to-transparent"
        syncKey={rows.length}
      >
        <Table
          className="tabular-nums [&_tr>*:first-child]:pl-4 [&_tr>*:last-child]:pr-4"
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
                      {cell.text}
                    </TableCell>
                  </HoverHint>
                ))}
                {row.subtotals.map((sub) => (
                  <TableCell
                    key={sub.key}
                    adjustCheckboxPadding={false}
                    className="border-l border-border text-right leading-5"
                  >
                    {sub.text}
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
                    {cell.text}
                  </TableCell>
                ))}
                {footer.grand.map((cell) => (
                  <TableCell
                    key={cell.key}
                    adjustCheckboxPadding={false}
                    className="border-l border-border text-right leading-5"
                  >
                    {cell.text}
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
    <p className="h-full overflow-auto whitespace-pre-wrap break-words px-3 pb-3 text-sm text-foreground/90">
      {text}
    </p>
  );
}
