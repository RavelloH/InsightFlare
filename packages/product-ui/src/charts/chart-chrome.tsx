import { type ReactNode, useEffect, useRef, useState } from "react";
import { useReducedMotion } from "motion/react";

import {
  durationFormat,
  intlLocale,
  numberFormat,
  percentFormatWithOneDecimal,
} from "./chart-format";
import { HoverHint } from "./hover-hint";

/** Whether a higher value of a measure reads as good, bad or neither. */
export type ChartPolarity = "higher-better" | "lower-better" | "neutral";

/** Changes shown as 0.0% are flat: no direction and no colour. */
function isFlatChange(change: number): boolean {
  return Math.abs(change) < 0.0005;
}

function changeTone(change: number, polarity: ChartPolarity): ChartValueTone {
  if (isFlatChange(change) || polarity === "neutral") return "neutral";
  return change > 0 === (polarity === "higher-better")
    ? "positive"
    : "negative";
}

/**
 * The shared chart chrome: tick text, grid, margins, marks, tooltip box,
 * legend and value formats that every dashboard chart follows, so cartesian
 * presets, SVG scenes and product charts render as one family.
 */

/** Axis tick text: 11px muted, as on the V1 dashboards. */
export const CHART_TICK = {
  fill: "var(--color-muted-foreground)",
  fontSize: 11,
} as const;
/** Horizontal-only dashed grid. */
export const CHART_GRID = {
  vertical: false,
  strokeDasharray: "3 3",
  stroke: "var(--color-border)",
} as const;
export const CHART_Y_AXIS_WIDTH = 56;
export const CHART_STROKE_WIDTH = 1.5;
export const CHART_ANIMATION_MS = 280;
export const CHART_COMPARISON_DASH = "4 3";
export const CHART_MAX_BAR_SIZE = 48;
export const CHART_MIN_TICK_GAP = 32;
export const CHART_MARGIN = { top: 4, right: 12, bottom: 0 } as const;

/**
 * Plot margin inside the `px-2` chart frame. With axes, the left side is the
 * axis's own width and the sides keep 8px and 12px for tick labels (`top`
 * leaves room for the top one). Without them, the plot runs to the card's
 * left, right and bottom edges (its frame drops the padding too); the top
 * keeps its room.
 */
export function chartPlotMargin(
  showAxes: boolean,
  top: number = CHART_MARGIN.top,
) {
  return showAxes
    ? { ...CHART_MARGIN, top, left: 8 }
    : { ...CHART_FLUSH_MARGIN, top };
}

/**
 * A chart without axes runs to the card's left, right and bottom edges; the
 * top keeps 4px so the peak's stroke is not cut.
 */
/**
 * The share of a flush plot's height its tallest bar reaches, so bars without
 * axes do not fill the card up to its title.
 */
export const CHART_FLUSH_BAR_REACH = 0.8;

/** A value axis top that leaves the tallest bar at {@link CHART_FLUSH_BAR_REACH}. */
export function chartFlushBarTop(low: number, high: number): number {
  return high > low ? low + (high - low) / CHART_FLUSH_BAR_REACH : high;
}

export const CHART_FLUSH_MARGIN = {
  top: 4,
  right: 0,
  bottom: 0,
  left: 0,
} as const;

/**
 * How a line or area time trend is drawn, decided by the axes rather than the
 * preset: without axes one or two series fill as areas, and three or more
 * stay unfilled lines so they do not cover each other; with axes, lines.
 * The previous period is always a dashed line and is not counted.
 */
export function chartTrendMark(
  showAxes: boolean,
  series: number,
): "area" | "line" {
  return !showAxes && series <= 2 ? "area" : "line";
}

/** The small V1 hover dot in the series colour. */
export function chartActiveDot(color: string) {
  return { r: 2, stroke: color, fill: color } as const;
}

export function chartAnimation(reducedMotion: boolean) {
  return {
    isAnimationActive: !reducedMotion,
    animationDuration: CHART_ANIMATION_MS,
  } as const;
}

/** 280 ms series animation, off for prefers-reduced-motion. */
export function useChartAnimation() {
  return chartAnimation(useReducedMotion() ?? false);
}

/** Top/bottom stop opacities of an area's vertical gradient. */
export function chartGradientOpacity(
  seriesCount: number,
  stacked = false,
): readonly [number, number] {
  if (stacked) return [0.72, 0.42];
  return [seriesCount > 1 ? 0.2 : 0.36, 0.02];
}

/** SVG-safe gradient id for one series (React ids contain colons). */
export function chartGradientId(scope: string, key: string): string {
  return `${scope}-${key}`.replace(/[^A-Za-z0-9_-]/g, "");
}

export interface ChartGradient {
  readonly id: string;
  readonly color: string;
}

/**
 * Vertical linear gradients for area fills. Call it as a function inside the
 * chart: Recharts keeps plain SVG children such as `<defs>` but drops
 * unknown components.
 */
export function chartGradientDefs(
  gradients: readonly ChartGradient[],
  seriesCount: number,
  stacked = false,
) {
  const [top, bottom] = chartGradientOpacity(seriesCount, stacked);
  return (
    <defs>
      {gradients.map(({ id, color }) => (
        <linearGradient key={id} id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity={top} />
          <stop offset="100%" stopColor={color} stopOpacity={bottom} />
        </linearGradient>
      ))}
    </defs>
  );
}

export interface ChartTooltipRow {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly value: string;
  /** A change value takes the up/down colours of the change badges. */
  readonly tone?: ChartValueTone;
}

export type ChartValueTone = "positive" | "negative" | "neutral";

/** Value class for a tooltip row: foreground, or the change badge colours. */
export function chartTooltipValueClass(tone?: ChartValueTone): string {
  const color =
    tone === "positive"
      ? "text-metric-positive"
      : tone === "negative"
        ? "text-metric-negative"
        : tone === "neutral"
          ? "text-muted-foreground"
          : "text-foreground";
  return `font-mono font-medium ${color} tabular-nums`;
}

export interface ChartReferenceLabels {
  /** Name of the reference period, as the header and legends call it. */
  readonly previous: string;
  readonly change: string;
  /** Mark for a category that has no value in the reference period. */
  readonly fresh: string;
}

/**
 * The rows a compared mark adds under its own: the reference value on the
 * gold swatch, then the signed change (or the "new" mark) in the change
 * badge colours. The change row keeps an invisible swatch so labels align.
 */
export function chartReferenceRows(
  key: string,
  current: number,
  reference: number | null | undefined,
  format: (value: number) => string,
  labels: ChartReferenceLabels,
  color: string,
  polarity: ChartPolarity = "neutral",
): ChartTooltipRow[] {
  const known = reference !== null && reference !== undefined;
  const rows: ChartTooltipRow[] = known
    ? [
        {
          key: `${key}:reference`,
          label: labels.previous,
          color,
          value: format(reference),
        },
      ]
    : [];
  if (known && reference !== 0) {
    const change = (current - reference) / Math.abs(reference);
    rows.push({
      key: `${key}:change`,
      label: labels.change,
      color: "transparent",
      value: formatChartSignedChange(change),
      tone: changeTone(change, polarity),
    });
  } else if (current !== 0) {
    rows.push({
      key: `${key}:change`,
      label: labels.change,
      color: "transparent",
      value: labels.fresh,
      tone: "neutral",
    });
  }
  return rows;
}

/** "+3.2%" / "-1.4%" / "0.0%", as the change badges print it. */
function formatChartSignedChange(change: number): string {
  if (isFlatChange(change)) return "0.0%";
  const percent = change * 100;
  return `${percent > 0 ? "+" : ""}${percent.toFixed(1)}%`;
}

/**
 * The chart tooltip box: title, then a swatch, label and mono value per row.
 * Same frame, spacing, swatch and value type as the design system's
 * ChartTooltipContent, so canvas plots and Recharts plots hover alike.
 */
export function ChartTooltipBox({
  title,
  rows,
}: {
  readonly title: string;
  readonly rows: readonly ChartTooltipRow[];
}) {
  return (
    <div className={CHART_TOOLTIP_BOX_CLASS}>
      {title ? <div className="font-medium">{title}</div> : null}
      {rows.length ? (
        <div className="grid gap-1.5">
          {rows.map((row) => (
            <ChartTooltipBoxRow key={row.key} row={row} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The frame every chart tooltip shares (design-system ChartTooltipContent). */
export const CHART_TOOLTIP_BOX_CLASS =
  "grid min-w-32 items-start gap-1.5 rounded-none border border-border/50 bg-background px-2.5 py-1.5 text-xs shadow-xl";

/** One tooltip row: square swatch, muted label, mono value. */
export function ChartTooltipBoxRow({ row }: { readonly row: ChartTooltipRow }) {
  return (
    <div className="flex w-full items-center gap-2">
      <span
        aria-hidden="true"
        className="inline-block size-[0.833em] shrink-0 rounded-none"
        style={{ background: row.color }}
      />
      <div className="flex min-w-0 flex-1 items-center justify-between gap-3 leading-none">
        <span className="truncate text-muted-foreground">{row.label}</span>
        <span className={chartTooltipValueClass(row.tone)}>{row.value}</span>
      </div>
    </div>
  );
}

export interface ChartLegendItem {
  readonly key: string;
  readonly label: string;
  /** Drawn in place of the label text, such as an icon before the name. */
  readonly content?: ReactNode;
  readonly color: string;
  /** Comparison or user-dashed series: a short dashed line, not a square. */
  readonly dashed?: boolean;
  /** A solid line or comparison tick: a short line, not a square. */
  readonly line?: boolean;
  /** With onToggle the item is a toggle button reporting this state. */
  readonly pressed?: boolean;
}

const CHART_LEGEND_COLUMN_GAP = 16;
const CHART_LEGEND_ITEM_GAP = 6;
const CHART_LEGEND_SWATCH_WIDTH = 10;
const CHART_LEGEND_MAX_LABEL_WIDTH = 192;

interface ChartLegendLayout {
  readonly signature: string;
  readonly itemWidths: readonly number[];
  readonly rowSizes: readonly number[];
}

/**
 * Pack the measured legend entries with the smallest horizontal gap, then
 * divide that minimum row count as evenly as the entry widths allow.
 */
function balancedLegendRows(
  itemWidths: readonly number[],
  availableWidth: number,
) {
  if (!itemWidths.length) return [];

  let minimumRows = 1;
  let packedWidth = 0;
  let packedCount = 0;
  for (const width of itemWidths) {
    const nextWidth = packedCount
      ? packedWidth + CHART_LEGEND_COLUMN_GAP + width
      : width;
    if (packedCount && nextWidth > availableWidth) {
      minimumRows += 1;
      packedWidth = width;
      packedCount = 1;
    } else {
      packedWidth = nextWidth;
      packedCount += 1;
    }
  }

  const prefixWidths = [0];
  for (const width of itemWidths) {
    prefixWidths.push(prefixWidths[prefixWidths.length - 1]! + width);
  }

  for (
    let rowCount = minimumRows;
    rowCount <= itemWidths.length;
    rowCount += 1
  ) {
    const memo = new Map<string, { score: number; sizes: number[] } | null>();
    const idealSize = itemWidths.length / rowCount;
    const findRows = (
      start: number,
      remainingRows: number,
    ): { score: number; sizes: number[] } | null => {
      if (remainingRows === 0) {
        return start === itemWidths.length ? { score: 0, sizes: [] } : null;
      }
      const memoKey = `${start}:${remainingRows}`;
      if (memo.has(memoKey)) return memo.get(memoKey)!;

      const maxSize = itemWidths.length - start - remainingRows + 1;
      let best: { score: number; sizes: number[] } | null = null;
      for (let size = maxSize; size >= 1; size -= 1) {
        const textWidth = prefixWidths[start + size]! - prefixWidths[start]!;
        const rowWidth = textWidth + CHART_LEGEND_COLUMN_GAP * (size - 1);
        if (rowWidth > availableWidth) continue;
        const tail = findRows(start + size, remainingRows - 1);
        if (!tail) continue;
        const score = (size - idealSize) ** 2 + tail.score;
        if (!best || score < best.score - 1e-9) {
          best = { score, sizes: [size, ...tail.sizes] };
        }
      }
      memo.set(memoKey, best);
      return best;
    };

    const rows = findRows(0, rowCount);
    if (rows) return rows.sizes;
  }

  return itemWidths.map(() => 1);
}

function legendEntryWidths(
  labels: readonly string[],
  swatchCount: number,
  list: HTMLElement,
) {
  const style = window.getComputedStyle(list);
  const fontSize = Number.parseFloat(style.fontSize) || 12;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (context) {
    context.font =
      style.font || `${fontSize}px ${style.fontFamily || "sans-serif"}`;
  }

  return labels.map((label, index) => {
    const measuredTextWidth = context
      ? context.measureText(label).width
      : label.length * fontSize * 0.6;
    const textWidth = Math.min(CHART_LEGEND_MAX_LABEL_WIDTH, measuredTextWidth);
    const swatchWidth =
      index < swatchCount
        ? CHART_LEGEND_SWATCH_WIDTH + CHART_LEGEND_ITEM_GAP
        : 0;
    return textWidth + swatchWidth;
  });
}

/** The legend swatch alone: an 8x8 square or a 10px solid/dashed line. */
export function ChartLegendSwatch({
  color,
  dashed = false,
  line = false,
}: {
  readonly color: string;
  readonly dashed?: boolean;
  readonly line?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className="relative inline-block h-2 w-[10px] shrink-0 align-middle"
    >
      {dashed || line ? (
        <span
          className="absolute inset-x-0 top-1/2 block -translate-y-1/2"
          style={{ borderTop: `2px ${dashed ? "dashed" : "solid"} ${color}` }}
        />
      ) : (
        <span
          className="absolute left-1/2 top-1/2 size-2 -translate-x-1/2 -translate-y-1/2"
          style={{ background: color }}
        />
      )}
    </span>
  );
}

/**
 * The same legend look for charts that use the ui `ChartLegendContent`:
 * 8px square swatch, 6px to a muted, normal-weight label. Each chart keeps
 * its own top padding, which its layout depends on.
 */
export const CHART_LEGEND_CONTENT_CLASS =
  "flex-wrap justify-center gap-x-4 gap-y-1 text-muted-foreground [&>div]:gap-1.5 [&>div]:font-normal [&>div>div]:size-2 [&>div>div]:shrink-0 [&>div>div]:rounded-none";

/** The V1 legend under the chart: centred, muted text-xs. */
export function ChartLegend({
  items,
  more = 0,
  onToggle,
}: {
  readonly items: readonly ChartLegendItem[];
  /** Count of items left out, shown as "+N". */
  readonly more?: number;
  readonly onToggle?: (key: string) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const entryCount = items.length + Number(more > 0);
  const signature =
    JSON.stringify([
      ...items.map((item) => [item.key, item.label]),
      more > 0 ? `+${more}` : null,
    ]) ?? "";
  const [layout, setLayout] = useState<ChartLegendLayout | null>(null);
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const update = () => {
      const availableWidth = Math.max(0, list.clientWidth - 16);
      const labels = [
        ...items.map((item) => item.label),
        ...(more > 0 ? [`+${more}`] : []),
      ];
      const widths = legendEntryWidths(labels, items.length, list);
      const next = {
        signature,
        itemWidths: widths,
        rowSizes: balancedLegendRows(widths, availableWidth),
      };
      setLayout((current) => {
        if (
          current?.signature === next.signature &&
          current.itemWidths.length === next.itemWidths.length &&
          current.rowSizes.length === next.rowSizes.length &&
          current.itemWidths.every(
            (width, index) => width === next.itemWidths[index],
          ) &&
          current.rowSizes.every((size, index) => size === next.rowSizes[index])
        ) {
          return current;
        }
        return next;
      });
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(list);
    return () => observer.disconnect();
  }, [items, more, signature]);
  if (!items.length) return null;
  const layoutIsCurrent =
    layout?.signature === signature &&
    layout.itemWidths.length === entryCount &&
    layout.rowSizes.reduce((sum, size) => sum + size, 0) === entryCount;
  const rowSizes = layoutIsCurrent ? layout.rowSizes : [entryCount];
  const itemWidths = layoutIsCurrent ? layout.itemWidths : null;
  const entries = [
    ...items.map((item) => ({ type: "item" as const, item })),
    ...(more > 0 ? [{ type: "more" as const, count: more }] : []),
  ];
  let rowStart = 0;
  const rows = rowSizes.map((size) => {
    const row = {
      start: rowStart,
      entries: entries.slice(rowStart, rowStart + size),
    };
    rowStart += size;
    return row;
  });
  return (
    <div
      ref={listRef}
      role="list"
      className="flex w-full shrink-0 flex-col gap-y-1 px-2 pt-2 text-xs text-muted-foreground"
    >
      {rows.map((row, rowIndex) => (
        <div
          key={rowIndex}
          role="presentation"
          className={
            layoutIsCurrent
              ? "flex w-full gap-x-4"
              : "flex w-full flex-wrap justify-center gap-x-4 gap-y-1"
          }
        >
          {row.entries.map((entry, indexInRow) => {
            const index = row.start + indexInRow;
            const measuredWidth = itemWidths?.[index];
            const itemStyle =
              measuredWidth === undefined
                ? undefined
                : {
                    flexBasis: `${measuredWidth}px`,
                    flexGrow: 1,
                    flexShrink: 1,
                  };
            if (entry.type === "more") {
              return (
                <div
                  key="more"
                  role="listitem"
                  className="flex min-w-0 justify-center"
                  style={itemStyle}
                >
                  +{entry.count}
                </div>
              );
            }

            const { item } = entry;
            const content = (
              <>
                <ChartLegendSwatch
                  color={item.color}
                  dashed={item.dashed}
                  line={item.line}
                />
                {item.content ? (
                  <span className="max-w-48 min-w-0">{item.content}</span>
                ) : (
                  <HoverHint content={item.label} whenTruncated>
                    <span className="max-w-48 min-w-0 truncate">
                      {item.label}
                    </span>
                  </HoverHint>
                )}
              </>
            );
            return (
              <div
                key={item.key}
                role="listitem"
                className="flex min-w-0 justify-center"
                style={itemStyle}
              >
                {onToggle ? (
                  <button
                    type="button"
                    className={
                      "inline-flex w-full max-w-full min-w-0 items-center justify-center gap-1.5" +
                      (item.pressed === false ? " opacity-50" : "")
                    }
                    aria-pressed={item.pressed ?? true}
                    onClick={() => onToggle(item.key)}
                  >
                    {content}
                  </button>
                ) : (
                  <span className="inline-flex max-w-full min-w-0 items-center justify-center gap-1.5">
                    {content}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** How an axis formats its values; derived from a column's unit. */
export type ChartValueUnit =
  "count" | "ratio" | "percent" | "duration" | "latency" | "decimal" | "number";

const DURATION_MS: Readonly<Record<string, number>> = {
  ns: 1e-6,
  us: 1e-3,
  ms: 1,
  s: 1000,
  min: 60_000,
  h: 3_600_000,
};

/** A column unit that holds a time span (ns to h). */
export function isChartDurationUnit(unit: string | null): boolean {
  return unit !== null && Object.hasOwn(DURATION_MS, unit);
}

/** Milliseconds per unit for duration columns, 1 for anything else. */
export function chartDurationScale(unit: string | null): number {
  return unit !== null ? (DURATION_MS[unit] ?? 1) : 1;
}

function compact(locale: string, value: number, digits: number) {
  return new Intl.NumberFormat(intlLocale(locale), {
    // V1 grouped digits ("120,000"); only very large values get compact.
    notation: Math.abs(value) >= 10_000_000 ? "compact" : "standard",
    maximumFractionDigits: digits,
  }).format(value);
}

/**
 * Format one axis value in its unit, as the V1 cards did. Durations take the
 * value in milliseconds; spaces become no-break spaces because Recharts wraps
 * tick text at spaces ("2.80 s").
 */
export function formatChartTick(
  locale: string,
  unit: ChartValueUnit,
  value: number,
): string {
  if (!Number.isFinite(value)) return String(value);
  let text: string;
  switch (unit) {
    case "ratio":
      text = percentFormatWithOneDecimal(locale, value);
      break;
    case "percent":
      text = percentFormatWithOneDecimal(locale, value / 100);
      break;
    case "duration":
      text = durationFormat(locale, value);
      break;
    case "latency":
      text =
        Math.abs(value) < 1000
          ? `${numberFormat(locale, Math.round(value))} ms`
          : `${new Intl.NumberFormat(intlLocale(locale), {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            }).format(value / 1000)} s`;
      break;
    case "count":
      text = compact(locale, Math.round(value), 1);
      break;
    case "decimal":
    case "number":
      text = compact(locale, value, 2);
      break;
  }
  return text.replace(/ /g, "\u00a0");
}

/**
 * The V1 y-domain: counts read from zero; rates, durations and latencies fit
 * their range so movement stays visible, with at least a quarter of the peak
 * as range. Negative data keeps its real minimum.
 */
export function chartFitDomain(
  values: readonly number[],
  unit: ChartValueUnit,
): [number | "dataMin", number | "auto"] {
  const finite = values.filter((value) => Number.isFinite(value));
  if (!finite.length) return [0, "auto"];
  const min = Math.min(...finite);
  const max = Math.max(...finite);
  if (unit === "count") return [min < 0 ? "dataMin" : 0, "auto"];
  const span = Math.max(max - min, Math.abs(max) * 0.25) || 1;
  const slack = (span - (max - min)) / 2;
  const low = min - slack - span * 0.2;
  return [min >= 0 ? Math.max(0, low) : low, max + slack + span * 0.1];
}
/** Widens a fitted domain so zero is always on the axis. */
export function chartZeroBaseline(
  domain: readonly [number | "dataMin", number | "auto"],
): [number | "dataMin", number | "auto"] {
  const [low, high] = domain;
  return [
    typeof low === "number" ? Math.min(0, low) : low,
    typeof high === "number" ? Math.max(0, high) : high,
  ];
}
