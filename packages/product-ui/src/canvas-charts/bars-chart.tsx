import { type ReactNode, useMemo, useState } from "react";
import { ChartContainer, ChartTooltip } from "@insightflare/ui/chart";
import { VerticalScrollMask } from "@insightflare/ui/vertical-scroll-mask";
import {
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  LabelList,
  Line,
  Rectangle,
  type RectangleProps,
  ReferenceLine,
  XAxis,
  YAxis,
} from "recharts";

import {
  CHART_COMPARISON_DASH,
  CHART_GRID,
  CHART_MAX_BAR_SIZE,
  CHART_MIN_TICK_GAP,
  CHART_STROKE_WIDTH,
  CHART_TICK,
  chartActiveDot,
  chartFlushBarTop,
  type ChartLegendItem,
  chartPlotMargin,
  useChartAnimation,
  useHeldHighlight,
} from "../charts/chart-chrome";
import { SvgTooltipLayer, useSvgBox } from "../charts/chart-svg-kit";
import { HoverHint } from "../charts/hover-hint";
import { cn } from "../utils/cn";
import {
  canvasAxisWidth,
  canvasCategoryRows,
  canvasCategoryTick,
  CanvasChartFrame,
  type CanvasChartSelect,
  type CanvasChartTip,
  CanvasChartTipBox,
  canvasColumnTick,
} from "./plot-kit";

/**
 * Category bars (either way up), diverging bars, waterfalls, Pareto charts
 * and ratio bars, drawn from a resolved scene. Props only: the app resolves
 * data, formats, colours and copy before rendering.
 *
 * Unstable: part of the canvas-charts entry point, not covered by semver yet.
 */

const DOT = 3;
/** How much of a card the words beside its bars may take, and what is left of
 * the names at least. */
const WORDS = 0.7;
const MIN_NAME = 32;
const SHARE_TICKS = [0, 0.25, 0.5, 0.75, 1];

interface Axis {
  readonly domain: [number, number];
  readonly ticks: number[];
}

/** One bar within a category row: a series, a measure, or both. */
export interface CanvasBarsPart {
  readonly key: string;
  readonly name: string;
  readonly color: string;
  /** The gold paired with this part's colour, for its previous period. */
  readonly refColor: string;
}

export interface CanvasBarsRow {
  readonly key: string;
  readonly label: string;
  /** Tooltip with the rows already formatted, previous period included. */
  readonly tip: CanvasChartTip;
  /** Plotted value per part key; a 0-1 share on a 100% chart. */
  readonly values: Readonly<Record<string, number>>;
  /** Per-row colour override, such as a diverging bar's sign. */
  readonly colors: Readonly<Record<string, string>>;
  /** Where the previous period ends on the value axis, per part key. */
  readonly marks: Readonly<Record<string, number>>;
  /**
   * The previous period's plotted value per part key (a 0-1 share of its own
   * total on a 100% chart), drawn as its own bar beside the current one.
   */
  readonly previous?: Readonly<Record<string, number>>;
  /** Picking the row filters by this token; undefined filters nothing. */
  readonly select?: unknown;
}

export interface CanvasBarsColumn {
  readonly key: string;
  readonly label: string;
  readonly from: number;
  readonly to: number;
  /** [from, to] sorted, for the floating bar. */
  readonly range: readonly [number, number];
  readonly color: string;
  /** Pareto's cumulative share, 0-1. */
  readonly share?: number;
  /** The same columns' share of the previous period, a dashed gold line. */
  readonly referenceShare?: number;
  /**
   * Several changes sharing this column, side by side as one running total;
   * the column's from, to and range then span them all.
   */
  readonly steps?: readonly {
    readonly from: number;
    readonly to: number;
    readonly color: string;
  }[];
  /** The previous period's [from, to], a thin gold bar beside it. */
  readonly reference?: readonly [number, number];
  readonly tip: CanvasChartTip;
  readonly select?: unknown;
}

/** One part of a ratio bar, in both periods. */
export interface CanvasBarsSegment {
  readonly key: string;
  readonly label: string;
  /** Drawn in place of the label text, such as an icon before the name. */
  readonly content?: ReactNode;
  readonly color: string;
  /** 0-1; a part with no share draws no segment. */
  readonly share: number;
  readonly shareText: string;
  readonly valueText: string;
  /** Its share of the previous period, when one is compared. */
  readonly previousShare?: number;
  readonly previousColor: string;
  /** The previous segment keeps its own colour and is dashed. */
  readonly dashed?: boolean;
  /** How the share moved, in the list. */
  readonly change?: ReactNode;
  readonly tip: CanvasChartTip;
  /** Handed back on click, to filter by this part. */
  readonly select?: unknown;
}

export type CanvasBarsScene =
  | {
      readonly kind: "rows";
      readonly mode: "category-bar" | "diverging-bar";
      readonly parts: readonly CanvasBarsPart[];
      /** Side-by-side parts past the limit, not drawn. */
      readonly omitted?: number;
      readonly rows: readonly CanvasBarsRow[];
      readonly stack?: "stacked" | "percent";
      readonly axis: Axis;
      readonly format: (value: number) => string;
      readonly unitName?: string;
      readonly shown: readonly [number, number];
      /** Bars grow right (rows, the default) or up (columns). */
      /** "auto" stands the bars up only while each category has room. */
      readonly orientation?: "horizontal" | "vertical" | "auto";
      /** Each current bar names its value. */
      readonly valueLabels?: boolean;
      /**
       * How the previous period shows: its own gold bar or stack beside the
       * current one (pair), or a gold tick across each bar when too many
       * parts would crowd the band (tick). Absent without comparison.
       */
      readonly compare?: "pair" | "tick";
    }
  | {
      readonly kind: "columns";
      readonly mode: "waterfall" | "pareto";
      readonly columns: readonly CanvasBarsColumn[];
      readonly axis: Axis;
      readonly format: (value: number) => string;
      readonly shareFormat: (value: number) => string;
      readonly unitName?: string;
      /** The columns' bar colour: the measure's primary. */
      readonly primary: string;
      /** Pareto's cumulative share line. */
      readonly shareColor: string;
      /** The header comparison's previous period. */
      readonly comparison: string;
      /** Names the bar and share line; empty when no share line is drawn. */
      readonly legend: readonly ChartLegendItem[];
      readonly shown: readonly [number, number];
    }
  | {
      readonly kind: "ratio";
      readonly segments: readonly CanvasBarsSegment[];
      /** The bars alone; with names and shares; or with totals and values. */
      readonly detail: "bar" | "legend" | "full";
      /** False when the card hides its legend. */
      readonly legend: boolean;
      /** The measure's name, beside the total. */
      readonly unit: string;
      readonly total: string;
      /** Set when there is a previous period, which draws a second bar. */
      readonly previousTotal?: string;
      readonly previousLabel: string;
    };

export interface CanvasBarsChartProps {
  readonly scene: CanvasBarsScene;
  /** Value axis and grid (large cards and focus). */
  readonly showAxes: boolean;
  readonly legend: readonly ChartLegendItem[];
  readonly more: number;
  readonly onSelect?: CanvasChartSelect;
}

type RowsScene = Extract<CanvasBarsScene, { kind: "rows" }>;
type ColumnsScene = Extract<CanvasBarsScene, { kind: "columns" }>;
type RatioScene = Extract<CanvasBarsScene, { kind: "ratio" }>;

interface MarkShapeProps extends RectangleProps {
  readonly payload?: { readonly key?: string };
  readonly background?: {
    readonly x?: number;
    readonly y?: number;
    readonly width?: number;
    readonly height?: number;
  };
}

/** Maps a value to a pixel along the full extent of the value axis. */
function axisPixel(
  domain: readonly [number, number],
  start: number,
  length: number,
) {
  const span = domain[1] - domain[0] || 1;
  return (value: number) => start + ((value - domain[0]) / span) * length;
}

/** A gold tick across each bar where its previous period ends. */
function tickShape(
  scene: RowsScene,
  part: CanvasBarsPart,
  byKey: ReadonlyMap<string, CanvasBarsRow>,
  domain: readonly [number, number],
) {
  const vertical = scene.orientation === "vertical";
  return function TickedMark(raw: unknown) {
    const shape = raw as MarkShapeProps;
    const { x = 0, y = 0, width = 0, height = 0, background } = shape;
    const row = byKey.get(String(shape.payload?.key));
    const mark = row?.marks[part.key];
    const along = vertical
      ? background?.y !== undefined && background.height !== undefined
        ? axisPixel(
            domain,
            background.y + background.height,
            -background.height,
          )
        : null
      : background?.x !== undefined && background.width !== undefined
        ? axisPixel(domain, background.x, background.width)
        : null;
    if (mark === undefined || !along) return <Rectangle {...shape} />;
    const at = along(mark);
    return (
      <g>
        <Rectangle {...shape} />
        <line
          x1={vertical ? x - 2 : at}
          x2={vertical ? x + width + 2 : at}
          y1={vertical ? at : y - 2}
          y2={vertical ? at : y + height + 2}
          stroke={part.refColor}
          strokeWidth={CHART_STROKE_WIDTH}
          strokeLinecap="round"
        />
      </g>
    );
  };
}

const previousKey = (key: string) => `previous-${key}`;

function RowsChart({
  scene,
  showAxes,
  everyRow,
  onSelect,
}: {
  readonly scene: RowsScene;
  readonly showAxes: boolean;
  /** The rows were cut to the height, so each has room for its label. */
  readonly everyRow: boolean;
  readonly onSelect?: CanvasChartSelect;
}) {
  const animation = useChartAnimation();
  const vertical = scene.orientation === "vertical";
  const byKey = useMemo(
    () => new Map(scene.rows.map((row) => [row.key, row])),
    [scene],
  );
  const data = useMemo(
    () =>
      scene.rows.map((row) => ({
        key: row.key,
        ...row.values,
        ...Object.fromEntries(
          Object.entries(row.previous ?? {}).map(([key, value]) => [
            previousKey(key),
            value,
          ]),
        ),
      })),
    [scene],
  );
  // Without axes the tallest column stops short of the card's top.
  const domain = useMemo((): [number, number] => {
    const [low, high] = scene.axis.domain;
    if (showAxes || !vertical || scene.stack === "percent") return [low, high];
    const sum = (values: Readonly<Record<string, number>>) =>
      Object.values(values).reduce((total, value) => total + value, 0);
    // Never below zero, so bars that all hang down keep their baseline.
    const tallest = Math.max(
      0,
      ...scene.rows.flatMap((row) =>
        scene.stack
          ? [sum(row.values), sum(row.previous ?? {})]
          : [
              ...Object.values(row.values),
              ...Object.values(row.previous ?? {}),
            ],
      ),
    );
    return [low, tallest > 0 ? chartFlushBarTop(low, tallest) : high];
  }, [scene, showAxes, vertical]);
  const [width, setWidth] = useState(0);
  const room = width ? Math.round(width * WORDS) : Infinity;
  // The longest bar reaches the edge, so its value needs room beyond it.
  const valueWidth =
    scene.valueLabels && !vertical && !scene.stack
      ? canvasAxisWidth(
          scene.rows.flatMap((row) =>
            Object.values(row.values).map((value) => scene.format(value)),
          ),
          Infinity,
        )
      : 0;
  // Half a number is worse than none: the tooltip still has all of it.
  const valueLabels = scene.valueLabels && valueWidth <= room - MIN_NAME;
  const labelRoom = valueLabels ? valueWidth : 0;
  const categoryWidth = Math.min(
    canvasAxisWidth(
      scene.rows.map((row) => row.label),
      120,
    ),
    Math.max(MIN_NAME, room - labelRoom),
  );
  const rowTick = useMemo(
    () =>
      canvasCategoryTick(
        categoryWidth,
        (key) => byKey.get(String(key))?.label ?? "",
      ),
    [categoryWidth, byKey],
  );
  const columnTick = useMemo(
    () => canvasColumnTick((key) => byKey.get(String(key))?.label ?? ""),
    [byKey],
  );
  const ticked = scene.compare === "tick";
  const paired = scene.compare === "pair";
  const shapes = useMemo(
    () =>
      new Map(
        ticked
          ? scene.parts.map((part) => [
              part.key,
              tickShape(scene, part, byKey, domain),
            ])
          : [],
      ),
    [scene, byKey, domain, ticked],
  );
  const valueAxis = {
    type: "number" as const,
    hide: !showAxes,
    domain,
    ticks: showAxes ? scene.axis.ticks : undefined,
    tickFormatter: scene.format,
    tick: CHART_TICK,
    tickLine: false,
    axisLine: false,
  };
  const current = (part: CanvasBarsPart) => (
    <Bar
      key={part.key}
      dataKey={part.key}
      name={part.name}
      fill={part.color}
      stackId={scene.stack ? "current" : undefined}
      maxBarSize={CHART_MAX_BAR_SIZE}
      shape={shapes.get(part.key)}
      {...animation}
    >
      {scene.mode === "diverging-bar"
        ? scene.rows.map((row) => (
            <Cell key={row.key} fill={row.colors[part.key] ?? part.color} />
          ))
        : null}
      {valueLabels ? (
        <LabelList
          dataKey={part.key}
          position={scene.stack ? "center" : vertical ? "top" : "right"}
          fill={scene.stack ? "var(--background)" : CHART_TICK.fill}
          fontSize={CHART_TICK.fontSize}
          formatter={(value: unknown) =>
            // An empty segment has no room for its "0".
            typeof value === "number" && (value !== 0 || !scene.stack)
              ? scene.format(value)
              : ""
          }
        />
      ) : null}
    </Bar>
  );
  const previous = (part: CanvasBarsPart) => (
    <Bar
      key={previousKey(part.key)}
      dataKey={previousKey(part.key)}
      name={part.name}
      fill={part.refColor}
      stackId={scene.stack ? "previous" : undefined}
      maxBarSize={CHART_MAX_BAR_SIZE}
      {...animation}
    />
  );
  // The previous period stands left of the current one, as on the overview's
  // trend, or beneath it on horizontal bars, as on the paired marks: a stack
  // beside a stack, or each part's pair side by side.
  const pair = vertical ? [previous, current] : [current, previous];
  const bars = !paired
    ? scene.parts.map(current)
    : scene.stack
      ? pair.flatMap((bar) => scene.parts.map(bar))
      : scene.parts.flatMap((part) => pair.map((bar) => bar(part)));
  // The value axis and its grid only on big cards; category names always show.
  return (
    <ChartContainer
      className="aspect-auto min-h-0 w-full min-w-0 flex-1"
      onChartResize={setWidth}
    >
      <ComposedChart
        layout={vertical ? "horizontal" : "vertical"}
        data={data}
        margin={{
          ...chartPlotMargin(showAxes, 8),
          ...(labelRoom ? { right: labelRoom } : {}),
        }}
        barCategoryGap="12%"
        barGap={2}
        onClick={(state) => {
          const row = byKey.get(
            String(state?.activePayload?.[0]?.payload?.key),
          );
          if (row && row.select !== undefined) onSelect?.(row.select);
        }}
        className={onSelect ? "cursor-pointer" : undefined}
      >
        {showAxes ? (
          <CartesianGrid
            {...CHART_GRID}
            vertical={!vertical}
            horizontal={vertical}
          />
        ) : null}
        {vertical ? (
          <XAxis
            type="category"
            dataKey="key"
            tick={scene.mode === "diverging-bar" ? CHART_TICK : columnTick}
            tickLine={false}
            axisLine={false}
            tickFormatter={(key) => byKey.get(String(key))?.label ?? ""}
            interval={scene.mode === "diverging-bar" ? "preserveStartEnd" : 0}
            minTickGap={CHART_MIN_TICK_GAP}
          />
        ) : (
          <XAxis
            {...valueAxis}
            interval="equidistantPreserveStart"
            minTickGap={CHART_MIN_TICK_GAP}
          />
        )}
        {vertical ? (
          <YAxis
            {...valueAxis}
            width={canvasAxisWidth(scene.axis.ticks.map(scene.format))}
          />
        ) : (
          <YAxis
            type="category"
            dataKey="key"
            tick={rowTick}
            tickLine={false}
            axisLine={false}
            width={categoryWidth}
            interval={everyRow ? 0 : "preserveStart"}
            minTickGap={2}
          />
        )}
        <ChartTooltip
          cursor={false}
          content={({ active, payload }) => {
            const row = byKey.get(String(payload?.[0]?.payload?.key));
            return active && row ? <CanvasChartTipBox tip={row.tip} /> : null;
          }}
        />
        {bars}
        {/* Signed bars need their baseline, with or without the axis. */}
        {scene.mode === "diverging-bar" ? (
          <ReferenceLine
            {...(vertical ? { y: 0 } : { x: 0 })}
            stroke="var(--muted-foreground)"
            strokeOpacity={0.5}
          />
        ) : null}
      </ComposedChart>
    </ChartContainer>
  );
}

interface ColumnShapeProps {
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
  readonly index?: number;
  readonly payload?: CanvasBarsColumn;
  readonly background?: { readonly y?: number; readonly height?: number };
}

interface DrawnBar {
  readonly x: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** A level line from start to end that passes behind the bars it crosses. */
function behindPath(
  start: number,
  end: number,
  y: number,
  bars: readonly DrawnBar[],
) {
  let at = start,
    path = "";
  for (const bar of bars) {
    if (y <= bar.top || y >= bar.bottom) continue;
    if (bar.x > at) path += `M${at},${y}H${bar.x}`;
    at = bar.right;
  }
  return end > at ? `${path}M${at},${y}H${end}` : path;
}

/**
 * A floating bar per column, or one per step when changes share a column. On a
 * waterfall each column also draws the dashed step from the previous one's
 * end, read from the column drawn just before it. Under comparison, a thin
 * gold bar left of each column shows its previous period, with its own steps
 * so its direction reads without up/down colours.
 */
function columnShape(
  connect: boolean,
  domain: readonly [number, number],
  comparison: string,
) {
  const drawn = new Map<
    number,
    {
      readonly bars: readonly DrawnBar[];
      readonly right: number;
      readonly end: number;
      readonly goldRight?: number;
    }
  >();
  return function ColumnMark(raw: unknown) {
    const {
      x = 0,
      y = 0,
      width = 0,
      height = 0,
      index = 0,
      payload,
    } = raw as ColumnShapeProps;
    if (!payload) return <g />;
    const top = Math.min(y, y + height),
      bottom = Math.max(y, y + height);
    const bg = (raw as ColumnShapeProps).background;
    const axis =
      bg?.y !== undefined && bg.height !== undefined
        ? axisPixel(domain, bg.y + bg.height, -bg.height)
        : null;
    const pixel = (value: number) =>
      axis ? axis(value) : value === payload.range[1] ? top : bottom;
    // [from, to] of the previous period, in pixels.
    const reference =
      axis && payload.reference
        ? ([axis(payload.reference[0]), axis(payload.reference[1])] as const)
        : null;
    // The current column keeps two thirds of its slot; the gold one sits left.
    const current = reference ? Math.max(2, Math.round(width * 0.64)) : width;
    const gold = Math.max(2, width - current - 1);
    const left = reference ? x + width - current : x;
    const steps = payload.steps ?? [payload];
    const slot = Math.max(1, (current - (steps.length - 1)) / steps.length);
    const bars = steps.map((part, at) => {
      const from = pixel(part.from),
        to = pixel(part.to),
        barX = left + at * (slot + 1);
      return {
        x: barX,
        right: barX + slot,
        top: Math.min(from, to),
        bottom: Math.max(from, to),
        from,
        to,
        color: part.color,
      };
    });
    const prior = drawn.get(index - 1);
    const last = bars[bars.length - 1]!;
    drawn.set(index, {
      bars,
      right: last.right,
      end: last.to,
      goldRight: reference ? x + gold : undefined,
    });
    const step = {
      strokeWidth: 1,
      strokeDasharray: CHART_GRID.strokeDasharray,
    };
    return (
      <g>
        {connect && prior ? (
          <line
            x1={prior.right}
            x2={left}
            y1={prior.end}
            y2={bars[0]!.from}
            stroke={CHART_TICK.fill}
            {...step}
          />
        ) : null}
        {connect && reference && prior?.goldRight !== undefined ? (
          <path
            d={behindPath(prior.goldRight, x, reference[0], prior.bars)}
            fill="none"
            stroke={comparison}
            {...step}
          />
        ) : null}
        {reference ? (
          <rect
            data-canvas-reference
            x={x}
            y={Math.min(...reference)}
            width={gold}
            height={Math.max(1, Math.abs(reference[1] - reference[0]))}
            fill={comparison}
          />
        ) : null}
        {bars.map((bar) => (
          <rect
            key={bar.x}
            x={bar.x}
            y={bar.top}
            width={slot}
            height={Math.max(1, bar.bottom - bar.top)}
            fill={bar.color}
          />
        ))}
      </g>
    );
  };
}

function ColumnsChart({
  scene,
  showAxes,
  onSelect,
}: {
  readonly scene: ColumnsScene;
  readonly showAxes: boolean;
  readonly onSelect?: CanvasChartSelect;
}) {
  const animation = useChartAnimation();
  const labels = useMemo(
    () => new Map(scene.columns.map((column) => [column.key, column.label])),
    [scene],
  );
  // Without axes the tallest column stops short of the card's top.
  const domain = useMemo((): [number, number] => {
    const [low, high] = scene.axis.domain;
    if (showAxes) return [low, high];
    const tallest = Math.max(
      low,
      ...scene.columns.flatMap((column) => [
        ...column.range,
        ...(column.reference ?? []),
      ]),
    );
    return [low, chartFlushBarTop(low, tallest)];
  }, [scene, showAxes]);
  const shape = useMemo(
    () => columnShape(scene.mode === "waterfall", domain, scene.comparison),
    [scene.mode, domain, scene.comparison],
  );
  const share = scene.columns.some((column) => column.share !== undefined);
  const stepCount = Math.max(
    1,
    ...scene.columns.map((column) => column.steps?.length ?? 1),
  );
  const shareWidth = canvasAxisWidth(SHARE_TICKS.map(scene.shareFormat));
  // Value axes and grid only on big cards; column names always show.
  return (
    <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
      <ComposedChart
        data={scene.columns as CanvasBarsColumn[]}
        // The share axis on the right brings its own width.
        margin={{
          ...chartPlotMargin(showAxes, 8),
          ...(showAxes && share ? { right: 0 } : {}),
        }}
        barCategoryGap="16%"
        onClick={(state) => {
          const column = state?.activePayload?.[0]?.payload as
            CanvasBarsColumn | undefined;
          if (column && column.select !== undefined) onSelect?.(column.select);
        }}
        className={onSelect ? "cursor-pointer" : undefined}
      >
        {showAxes ? <CartesianGrid {...CHART_GRID} /> : null}
        <XAxis
          dataKey="key"
          tickFormatter={(key: string) => labels.get(key) ?? ""}
          tick={CHART_TICK}
          tickLine={false}
          axisLine={false}
          interval="preserveStart"
          minTickGap={4}
        />
        <YAxis
          yAxisId="value"
          type="number"
          hide={!showAxes}
          domain={domain}
          ticks={showAxes ? scene.axis.ticks : undefined}
          tickFormatter={scene.format}
          tick={CHART_TICK}
          tickLine={false}
          axisLine={false}
          width={canvasAxisWidth(scene.axis.ticks.map(scene.format))}
        />
        {share ? (
          <YAxis
            yAxisId="share"
            orientation="right"
            type="number"
            hide={!showAxes}
            domain={[0, showAxes ? 1 : chartFlushBarTop(0, 1)]}
            ticks={showAxes ? SHARE_TICKS : undefined}
            tickFormatter={scene.shareFormat}
            tick={CHART_TICK}
            tickLine={false}
            axisLine={false}
            width={shareWidth}
          />
        ) : null}
        <ChartTooltip
          cursor={false}
          content={({ active, payload }) =>
            active ? (
              <CanvasChartTipBox
                tip={
                  (payload?.[0]?.payload as CanvasBarsColumn | undefined)?.tip
                }
              />
            ) : null
          }
        />
        <Bar
          yAxisId="value"
          dataKey="range"
          fill={scene.primary}
          maxBarSize={CHART_MAX_BAR_SIZE * stepCount}
          shape={shape}
          activeBar={false}
          {...animation}
        />
        {share ? (
          <Line
            yAxisId="share"
            dataKey="referenceShare"
            type="linear"
            stroke={scene.comparison}
            strokeWidth={CHART_STROKE_WIDTH}
            strokeDasharray={CHART_COMPARISON_DASH}
            dot={{
              r: DOT,
              fill: scene.comparison,
              stroke: scene.comparison,
              strokeDasharray: "0",
            }}
            activeDot={chartActiveDot(scene.comparison)}
            {...animation}
          />
        ) : null}
        {share ? (
          <Line
            yAxisId="share"
            dataKey="share"
            type="linear"
            stroke={scene.shareColor}
            strokeWidth={CHART_STROKE_WIDTH}
            dot={{ r: DOT, fill: scene.shareColor, stroke: scene.shareColor }}
            activeDot={chartActiveDot(scene.shareColor)}
            {...animation}
          />
        ) : null}
      </ComposedChart>
    </ChartContainer>
  );
}

interface RatioParts {
  readonly scene: RatioScene;
  readonly held: string | null;
  readonly onHold: (key: string | null) => void;
  readonly onSelect?: CanvasChartSelect;
}

/** One period's bar: a segment per part, as wide as its share. */
function RatioBar({
  scene,
  held,
  onHold,
  onSelect,
  previous = false,
}: RatioParts & { readonly previous?: boolean }) {
  return (
    <div
      role="group"
      aria-label={previous ? scene.previousLabel : scene.unit}
      className={cn(
        "flex w-full overflow-hidden bg-muted",
        scene.detail === "legend" ? "h-6" : "h-8",
      )}
    >
      {scene.segments.map((segment, index) => {
        const share = previous ? (segment.previousShare ?? 0) : segment.share;
        if (!(share > 0)) return null;
        const color = previous ? segment.previousColor : segment.color;
        const pick =
          segment.select !== undefined && onSelect
            ? () => onSelect(segment.select)
            : undefined;
        return (
          <button
            key={segment.key}
            type="button"
            data-canvas-tip={index}
            aria-label={`${segment.label}: ${segment.shareText}`}
            onClick={pick}
            onPointerEnter={() => onHold(segment.key)}
            onPointerLeave={() => onHold(null)}
            onFocus={() => onHold(segment.key)}
            onBlur={() => onHold(null)}
            className={cn(
              "h-full min-w-0 shrink-0 border-r border-background p-0 transition-opacity last:border-r-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              pick ? "cursor-pointer" : "cursor-default",
              held !== null && held !== segment.key && "opacity-30",
            )}
            style={{
              width: `${share * 100}%`,
              ...(previous && segment.dashed
                ? {
                    background: `color-mix(in srgb, ${color} 25%, transparent)`,
                    border: `1px dashed ${color}`,
                  }
                : { backgroundColor: color }),
            }}
          />
        );
      })}
    </div>
  );
}

/** Every part's name and share, and with room its value and change. */
function RatioList({ scene, held, onHold }: RatioParts) {
  const full = scene.detail === "full";
  return (
    <VerticalScrollMask
      className="min-h-0 min-w-0 text-xs"
      maskClassName="from-card via-card/80 to-transparent"
      syncKey={scene.segments.length}
    >
      <ul
        className={cn(
          "@container grid gap-x-6",
          full
            ? "grid-cols-[repeat(auto-fill,minmax(min(16rem,100%),1fr))]"
            : "grid-cols-[repeat(auto-fill,minmax(min(7.5rem,100%),1fr))]",
        )}
      >
        {scene.segments.map((segment) => (
          <li
            key={segment.key}
            onPointerEnter={() => onHold(segment.key)}
            onPointerLeave={() => onHold(null)}
            className={cn(
              "flex min-w-0 items-center gap-2 transition-opacity",
              full ? "h-7" : "h-5",
              held !== null && held !== segment.key && "opacity-50",
            )}
          >
            <span
              aria-hidden="true"
              className="size-2.5 shrink-0"
              style={{ backgroundColor: segment.color }}
            />
            <HoverHint content={segment.label} whenTruncated>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {segment.content ?? segment.label}
              </span>
            </HoverHint>
            {full ? (
              <span className="hidden shrink-0 font-mono text-muted-foreground tabular-nums @[18rem]:inline">
                {segment.valueText}
              </span>
            ) : null}
            <span className="shrink-0 font-mono font-medium tabular-nums">
              {segment.shareText}
            </span>
            {full && segment.change ? (
              <span className="flex w-16 shrink-0 justify-end">
                {segment.change}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </VerticalScrollMask>
  );
}

/** The V1 share anatomy: total, a bar per period, then the parts by name. */
function RatioView({
  scene,
  onSelect,
}: {
  readonly scene: RatioScene;
  readonly onSelect?: CanvasChartSelect;
}) {
  const [held, onHold] = useHeldHighlight();
  const tips = useMemo(
    () => scene.segments.map((segment) => segment.tip),
    [scene],
  );
  const parts = { scene, held, onHold, onSelect };
  return (
    <SvgTooltipLayer
      tips={tips}
      className={cn(
        "flex min-h-0 w-full min-w-0 flex-1 flex-col gap-3 px-4 pb-3",
        scene.detail === "bar" && "justify-center",
      )}
    >
      {scene.detail === "full" ? (
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <p className="max-w-full truncate text-xs text-muted-foreground">
            <span className="mr-2 font-mono text-2xl font-semibold text-foreground tabular-nums">
              {scene.total}
            </span>
            {scene.unit}
          </p>
          {scene.previousTotal ? (
            <p className="shrink-0 text-xs text-muted-foreground">
              {scene.previousLabel}
              <span className="ml-2 font-mono text-foreground tabular-nums">
                {scene.previousTotal}
              </span>
            </p>
          ) : null}
        </div>
      ) : null}
      <div className="grid shrink-0 gap-1.5">
        <RatioBar {...parts} />
        {scene.previousTotal ? <RatioBar {...parts} previous /> : null}
      </div>
      {scene.legend && scene.detail !== "bar" ? <RatioList {...parts} /> : null}
    </SvgTooltipLayer>
  );
}

/**
 * The bar presets that have no time axis, on the shared Recharts chrome:
 * category and diverging bars, waterfall, Pareto and ratio bar.
 */
/** The least width of an upright category. */
const CATEGORY_WIDTH = 28;

type RowsSceneOf = Extract<CanvasBarsChartProps["scene"], { kind: "rows" }>;

/** Fit one label per horizontal category, including explicit horizontal
 * rankings. Time-ordered signed bars can still thin their date ticks. */
function orient(
  scene: RowsSceneOf,
  box: { readonly width: number; readonly height: number },
): RowsSceneOf {
  if (scene.mode !== "category-bar" || scene.orientation === "vertical")
    return scene;
  if (
    scene.orientation === "auto" &&
    box.width / Math.max(1, scene.rows.length) >= CATEGORY_WIDTH
  )
    return { ...scene, orientation: "vertical" };
  const rows = scene.rows.slice(0, canvasCategoryRows(box.height));
  return {
    ...scene,
    orientation: "horizontal",
    rows,
    shown: [rows.length, scene.shown?.[1] ?? scene.rows.length],
  };
}

export function CanvasBarsChart({
  scene,
  showAxes,
  legend,
  more,
  onSelect,
}: CanvasBarsChartProps) {
  const { ref, box } = useSvgBox({ width: 400, height: 300 });
  if (scene.kind === "ratio")
    return <RatioView scene={scene} onSelect={onSelect} />;
  if (scene.kind === "columns")
    return (
      <CanvasChartFrame
        yName={scene.unitName}
        legend={legend}
        more={more}
        shown={scene.shown}
        flush={!showAxes}
      >
        <ColumnsChart scene={scene} showAxes={showAxes} onSelect={onSelect} />
      </CanvasChartFrame>
    );
  const rows = orient(scene, box);
  const vertical = rows.orientation === "vertical";
  return (
    <div ref={ref} className="flex min-h-0 flex-1 flex-col">
      <CanvasChartFrame
        xName={vertical ? undefined : rows.unitName}
        yName={vertical ? rows.unitName : undefined}
        legend={legend}
        more={more}
        shown={rows.shown}
        flush={!showAxes}
      >
        <RowsChart
          scene={rows}
          showAxes={showAxes}
          everyRow={!vertical && scene.mode === "category-bar"}
          onSelect={onSelect}
        />
      </CanvasChartFrame>
    </div>
  );
}
