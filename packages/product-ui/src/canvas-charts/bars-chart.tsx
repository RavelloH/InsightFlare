import { useMemo, useState } from "react";
import { ChartContainer, ChartTooltip } from "@insightflare/ui/chart";
import {
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  Line,
  Rectangle,
  type RectangleProps,
  XAxis,
  YAxis,
} from "recharts";

import {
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
} from "../charts/chart-chrome";
import { SVG_MARK_GAP } from "../charts/chart-svg-kit";
import {
  canvasAxisWidth,
  canvasCategoryTick,
  CanvasChartFrame,
  type CanvasChartSelect,
  type CanvasChartTip,
  CanvasChartTipBox,
} from "./plot-kit";

/**
 * Horizontal category bars, diverging bars, waterfalls, Pareto charts and
 * ratio bars, drawn from a resolved scene. Props only: the app resolves
 * data, formats, colours and copy before rendering.
 *
 * Unstable: part of the canvas-charts entry point, not covered by semver yet.
 */

const DOT = 3;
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
  /** Pareto's previous-period value, drawn as a thin gold bar beside it. */
  readonly reference?: number;
  readonly tip: CanvasChartTip;
  readonly select?: unknown;
}

export interface CanvasBarsSegment {
  readonly key: string;
  readonly share: number;
  readonly color: string;
  /** The previous period's share as [start, end] on the 0-1 strip. */
  readonly reference?: readonly [number, number];
  readonly refColor: string;
  readonly tip: CanvasChartTip;
  readonly select?: unknown;
}

export type CanvasBarsScene =
  | {
      readonly kind: "rows";
      readonly mode: "category-bar" | "diverging-bar";
      readonly parts: readonly CanvasBarsPart[];
      readonly rows: readonly CanvasBarsRow[];
      readonly stack?: "stacked" | "percent";
      readonly axis: Axis;
      readonly format: (value: number) => string;
      readonly unitName?: string;
      readonly shown: readonly [number, number];
      /**
       * How the previous period shows: a thin gold bar under a lone bar, or a
       * gold tick on each bar of a group or stack. Absent without comparison.
       */
      readonly compare?: "bar" | "tick";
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
      /** The label at the strip's end. */
      readonly end: string;
    };

export interface CanvasBarsChartProps {
  readonly scene: CanvasBarsScene;
  /** Value axis and grid (large cards and focus). */
  readonly showAxes: boolean;
  readonly compactRatio?: boolean;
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

/**
 * A category bar that also shows its previous period: a thin gold bar under
 * a lone bar, or a gold tick across each bar of a group or stack.
 */
function rowShape(
  scene: RowsScene,
  part: CanvasBarsPart,
  byKey: ReadonlyMap<string, CanvasBarsRow>,
) {
  return function RowMark(raw: unknown) {
    const shape = raw as MarkShapeProps;
    const { y = 0, height = 0, background } = shape;
    const row = byKey.get(String(shape.payload?.key));
    const mark = row?.marks[part.key];
    if (
      mark === undefined ||
      background?.x === undefined ||
      background.width === undefined
    )
      return <Rectangle {...shape} />;
    const px = axisPixel(scene.axis.domain, background.x, background.width);
    if (scene.compare === "tick") {
      const at = px(mark);
      return (
        <g>
          <Rectangle {...shape} />
          <line
            x1={at}
            x2={at}
            y1={y - 2}
            y2={y + height + 2}
            stroke={part.refColor}
            strokeWidth={CHART_STROKE_WIDTH}
            strokeLinecap="round"
          />
        </g>
      );
    }
    // The current bar keeps two thirds of its band; the gold one sits under it.
    const current = Math.max(2, Math.round(height * 0.64));
    const start = px(0),
      end = px(mark);
    return (
      <g>
        <Rectangle {...shape} height={current} />
        <rect
          x={Math.min(start, end)}
          y={y + current + 1}
          width={Math.abs(end - start)}
          height={Math.max(2, height - current - 1)}
          fill={part.refColor}
        />
      </g>
    );
  };
}

function RowsChart({
  scene,
  showAxes,
  onSelect,
}: {
  readonly scene: RowsScene;
  readonly showAxes: boolean;
  readonly onSelect?: CanvasChartSelect;
}) {
  const animation = useChartAnimation();
  const byKey = useMemo(
    () => new Map(scene.rows.map((row) => [row.key, row])),
    [scene],
  );
  const data = useMemo(
    () => scene.rows.map((row) => ({ key: row.key, ...row.values })),
    [scene],
  );
  const categoryWidth = canvasAxisWidth(
    scene.rows.map((row) => row.label),
    120,
  );
  const tick = useMemo(
    () =>
      canvasCategoryTick(
        categoryWidth,
        (key) => byKey.get(String(key))?.label ?? "",
      ),
    [categoryWidth, byKey],
  );
  const shapes = useMemo(
    () =>
      new Map(
        scene.compare
          ? scene.parts.map((part) => [part.key, rowShape(scene, part, byKey)])
          : [],
      ),
    [scene, byKey],
  );
  // The value axis and its grid only on big cards; row names always show.
  return (
    <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
      <ComposedChart
        layout="vertical"
        data={data}
        margin={chartPlotMargin(showAxes, 8)}
        barCategoryGap="20%"
        barGap={1}
        onClick={(state) => {
          const row = byKey.get(
            String(state?.activePayload?.[0]?.payload?.key),
          );
          if (row && row.select !== undefined) onSelect?.(row.select);
        }}
        className={onSelect ? "cursor-pointer" : undefined}
      >
        {showAxes ? (
          <CartesianGrid {...CHART_GRID} vertical horizontal={false} />
        ) : null}
        <XAxis
          type="number"
          hide={!showAxes}
          domain={scene.axis.domain}
          ticks={scene.axis.ticks}
          tickFormatter={scene.format}
          tick={CHART_TICK}
          tickLine={false}
          axisLine={false}
          interval="equidistantPreserveStart"
          minTickGap={CHART_MIN_TICK_GAP}
        />
        <YAxis
          type="category"
          dataKey="key"
          tick={tick}
          tickLine={false}
          axisLine={false}
          width={categoryWidth}
          interval="preserveStart"
          minTickGap={2}
        />
        <ChartTooltip
          cursor={false}
          content={({ active, payload }) => {
            const row = byKey.get(String(payload?.[0]?.payload?.key));
            return active && row ? <CanvasChartTipBox tip={row.tip} /> : null;
          }}
        />
        {scene.parts.map((part) => (
          <Bar
            key={part.key}
            dataKey={part.key}
            name={part.name}
            fill={part.color}
            stackId={scene.stack ? "stack" : undefined}
            maxBarSize={CHART_MAX_BAR_SIZE}
            shape={shapes.get(part.key)}
            {...animation}
          >
            {scene.mode === "diverging-bar"
              ? scene.rows.map((row) => (
                  <Cell
                    key={row.key}
                    fill={row.colors[part.key] ?? part.color}
                  />
                ))
              : null}
          </Bar>
        ))}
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

/**
 * A floating bar per column. On a waterfall each bar also draws the dashed
 * step from the previous bar's end, read from the bar drawn just before it.
 * On a Pareto chart under comparison, a thin gold bar beside each column
 * shows its previous period.
 */
function columnShape(
  connect: boolean,
  domain: readonly [number, number],
  comparison: string,
) {
  const ends = new Map<number, { right: number; y: number }>();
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
    const level = (value: number) =>
      value === payload.range[1] ? top : bottom;
    const prior = ends.get(index - 1);
    ends.set(index, { right: x + width, y: level(payload.to) });
    const bg = (raw as ColumnShapeProps).background;
    const reference =
      payload.reference !== undefined &&
      bg?.y !== undefined &&
      bg.height !== undefined
        ? axisPixel(domain, bg.y + bg.height, -bg.height)
        : null;
    // The current column keeps two thirds of its slot; the gold one sits beside.
    const current = reference ? Math.max(2, Math.round(width * 0.64)) : width;
    return (
      <g>
        {reference && payload.reference !== undefined ? (
          <rect
            x={x + current + 1}
            y={Math.min(reference(0), reference(payload.reference))}
            width={Math.max(2, width - current - 1)}
            height={Math.abs(reference(payload.reference) - reference(0))}
            fill={comparison}
          />
        ) : null}
        {connect && prior ? (
          <line
            x1={prior.right}
            x2={x}
            y1={prior.y}
            y2={level(payload.from)}
            stroke={CHART_TICK.fill}
            strokeWidth={1}
            strokeDasharray={CHART_GRID.strokeDasharray}
          />
        ) : null}
        <rect
          x={x}
          y={top}
          width={current}
          height={Math.max(1, bottom - top)}
          fill={payload.color}
        />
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
        column.reference ?? low,
      ]),
    );
    return [low, chartFlushBarTop(low, tallest)];
  }, [scene, showAxes]);
  const shape = useMemo(
    () => columnShape(scene.mode === "waterfall", domain, scene.comparison),
    [scene.mode, domain, scene.comparison],
  );
  const share = scene.legend.length > 0;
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
          maxBarSize={CHART_MAX_BAR_SIZE}
          shape={shape}
          activeBar={false}
          {...animation}
        />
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

/** The previous period's shares: a thin segmented gold strip under the bar. */
const RATIO_STRIP = 4;

function ratioShape(segment: CanvasBarsSegment) {
  return function RatioMark(raw: unknown) {
    const shape = raw as MarkShapeProps;
    const { y = 0, height = 0, background } = shape;
    if (
      !segment.reference ||
      background?.x === undefined ||
      background.width === undefined
    )
      return <Rectangle {...shape} />;
    const px = axisPixel([0, 1], background.x, background.width);
    const start = px(segment.reference[0]),
      end = px(segment.reference[1]);
    return (
      <g>
        <Rectangle {...shape} />
        <rect
          x={start}
          y={y + height + RATIO_STRIP}
          width={Math.max(0, end - start)}
          height={RATIO_STRIP}
          fill={segment.refColor}
          stroke={SVG_MARK_GAP}
          strokeWidth={1}
        />
      </g>
    );
  };
}

function RatioChart({
  scene,
  compact,
  onSelect,
}: {
  readonly scene: RatioScene;
  readonly compact: boolean;
  readonly onSelect?: CanvasChartSelect;
}) {
  const animation = useChartAnimation();
  const [hover, setHover] = useState<string | null>(null);
  const data = useMemo(
    () => [
      Object.fromEntries([
        ["key", "ratio"],
        ...scene.segments.map((segment) => [segment.key, segment.share]),
      ]),
    ],
    [scene],
  );
  const tip = scene.segments.find((segment) => segment.key === hover)?.tip;
  const shapes = useMemo(
    () =>
      new Map(
        scene.segments.some((segment) => segment.reference)
          ? scene.segments.map((segment) => [segment.key, ratioShape(segment)])
          : [],
      ),
    [scene],
  );
  return (
    <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
      <ComposedChart
        layout="vertical"
        data={data}
        // Only the two end labels: the bar keeps the title's 16px sides.
        margin={{ top: compact ? 4 : 8, right: 8, bottom: 0, left: 8 }}
        // One band: a 25% gap on each side leaves the bar half the height.
        barCategoryGap="25%"
        onMouseLeave={() => setHover(null)}
      >
        <XAxis
          type="number"
          domain={[0, 1]}
          ticks={[0, 1]}
          {...(compact ? { height: 18 } : {})}
          tickFormatter={(value: number) => (value ? scene.end : "0%")}
          tick={CHART_TICK}
          tickLine={false}
          axisLine={false}
        />
        <YAxis type="category" dataKey="key" hide />
        <ChartTooltip
          cursor={false}
          content={({ active }) =>
            active ? <CanvasChartTipBox tip={tip} /> : null
          }
        />
        {scene.segments.map((segment) => (
          <Bar
            key={segment.key}
            dataKey={segment.key}
            stackId="ratio"
            fill={segment.color}
            // A thin card-coloured seam keeps neighbouring segments apart.
            stroke={SVG_MARK_GAP}
            strokeWidth={1}
            shape={shapes.get(segment.key)}
            onMouseEnter={() => setHover(segment.key)}
            onClick={
              segment.select !== undefined && onSelect
                ? () => onSelect(segment.select)
                : undefined
            }
            className={
              segment.select !== undefined && onSelect
                ? "cursor-pointer"
                : undefined
            }
            {...animation}
          />
        ))}
      </ComposedChart>
    </ChartContainer>
  );
}

/**
 * The bar presets that have no time axis, on the shared Recharts chrome:
 * category and diverging bars, waterfall, Pareto and ratio bar.
 */
export function CanvasBarsChart({
  scene,
  showAxes,
  compactRatio = false,
  legend,
  more,
  onSelect,
}: CanvasBarsChartProps) {
  if (scene.kind === "ratio")
    return (
      // The bar has no labels of its own, so the legend names each colour.
      <CanvasChartFrame
        legend={legend}
        more={more}
        singleRowLegend={compactRatio}
      >
        <RatioChart scene={scene} compact={compactRatio} onSelect={onSelect} />
      </CanvasChartFrame>
    );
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
  return (
    <CanvasChartFrame
      xName={scene.unitName}
      legend={legend}
      more={more}
      shown={scene.shown}
      flush={!showAxes}
    >
      <RowsChart scene={scene} showAxes={showAxes} onSelect={onSelect} />
    </CanvasChartFrame>
  );
}
