import { useMemo } from "react";
import { ChartContainer, ChartTooltip } from "@insightflare/ui/chart";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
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
  type ChartLegendItem,
  chartPlotMargin,
  ChartTooltipBox,
  useChartAnimation,
} from "../charts/chart-chrome";
import { SVG_MARK_GAP, useSvgBox } from "../charts/chart-svg-kit";
import {
  canvasAxisWidth,
  canvasCategoryRows,
  canvasCategoryTick,
  CanvasChartFrame,
  type CanvasChartSelect,
  type CanvasChartTip,
  CanvasChartTipBox,
} from "./plot-kit";

const DOT = 3;
/** How far a mark and its previous period sit off the row centre, at most. */
const PAIR_OFFSET = 4;

export interface CanvasPairsRow {
  readonly key: string;
  readonly label: string;
  /** First measure: the value, the lower end or the "before" side. */
  readonly a: number;
  /** Second measure: the upper end or the "after" side; 0 for a lollipop. */
  readonly b: number;
  /** [a, b] sorted, for the range bar that carries each row. */
  readonly range: readonly [number, number];
  /**
   * The previous period under the header comparison: a lollipop's value as
   * [value, value], a range bar's [lower, upper], a dumbbell's two ends, or a
   * slope line's [before, after].
   */
  readonly reference?: readonly [number, number];
  /** A slope's previous line: gold, or its own colour within a gradient. */
  readonly referenceColor?: string;
  readonly color: string;
  readonly tip: CanvasChartTip;
  /** Picking the row filters by this token; undefined filters nothing. */
  readonly select?: unknown;
}

export interface CanvasPairsScene {
  readonly mode: "slope" | "dumbbell" | "lollipop" | "range-bar";
  /** The measure's colour: its field colour override, else the primary. */
  readonly primary: string;
  /** The "before" end of a pair (kept off the comparison gold). */
  readonly neutral: string;
  /** The header comparison's previous period. */
  readonly comparison: string;
  readonly rows: readonly CanvasPairsRow[];
  readonly axis: {
    readonly domain: [number, number];
    readonly ticks: number[];
  };
  readonly format: (value: number) => string;
  /** Slope's two sides: the before and after column names. */
  readonly sides: readonly [string, string];
  /** Whether a second measure is bound (dumbbell and slope). */
  readonly paired: boolean;
  readonly unitName?: string;
  /** Names the previous period in a slope's tooltip. */
  readonly previousLabel?: string;
  readonly shown: readonly [number, number];
}

export interface CanvasPairsChartProps {
  readonly scene: CanvasPairsScene;
  /** Value axis and grid (large cards and focus). */
  readonly showAxes: boolean;
  readonly legend: readonly ChartLegendItem[];
  readonly more: number;
  readonly onSelect?: CanvasChartSelect;
}

interface BarShapeProps {
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
  readonly payload?: CanvasPairsRow;
  readonly background?: { readonly x?: number; readonly width?: number };
}

/**
 * Marks drawn over each row's bar slot: a plain bar for the range bar, a
 * stem with end dots for the lollipop and dumbbell. Under the header
 * comparison each row gains the previous period beneath: a thin gold bar,
 * lollipop or dumbbell with hollow dots.
 */
function pairShape(scene: CanvasPairsScene) {
  const { mode, paired, neutral, comparison } = scene;
  const domain = scene.axis.domain;
  return function PairMark(raw: unknown) {
    const {
      x = 0,
      y = 0,
      width = 0,
      height = 0,
      payload,
      background,
    } = raw as BarShapeProps;
    if (!payload) return <g />;
    const span = domain[1] - domain[0] || 1;
    const previous =
      payload.reference &&
      background?.x !== undefined &&
      background.width !== undefined
        ? payload.reference.map(
            (value) =>
              (background.x ?? 0) +
              ((value - domain[0]) / span) * (background.width ?? 0),
          )
        : null;
    if (mode === "range-bar") {
      // The current bar keeps two thirds of its band; the previous one sits under.
      const current = previous
        ? Math.max(2, Math.round(height * 0.64))
        : height;
      return (
        <g>
          <rect
            x={x}
            y={y}
            width={Math.max(1, width)}
            height={current}
            fill={payload.color}
          />
          {previous ? (
            <rect
              x={previous[0]}
              y={y + current + 1}
              width={Math.max(1, (previous[1] ?? 0) - (previous[0] ?? 0))}
              height={Math.max(2, height - current - 1)}
              fill={comparison}
            />
          ) : null}
        </g>
      );
    }
    const at = (value: number) => (value === payload.range[0] ? x : x + width);
    // Short rows draw the two closer, so they keep clear of their neighbours.
    const offset = previous ? Math.min(PAIR_OFFSET, height / 4) : 0;
    const cy = y + height / 2 - offset;
    const previousY = cy + 2 * offset;
    // A lollipop's previous stem starts at zero, like its current one.
    const zero =
      (background?.x ?? 0) - (domain[0] / span) * (background?.width ?? 0);
    const ends = previous && (paired ? previous : [zero, previous[0]]);
    const dots = previous && (paired ? previous : [previous[0]]);
    const ax = at(payload.a),
      bx = payload.a === payload.b ? ax : at(payload.b);
    const stem = paired ? neutral : payload.color;
    return (
      <g>
        <line
          x1={x}
          x2={x + width}
          y1={cy}
          y2={cy}
          stroke={stem}
          strokeWidth={CHART_STROKE_WIDTH}
        />
        {ends && dots ? (
          <g>
            <line
              x1={ends[0]}
              x2={ends[1]}
              y1={previousY}
              y2={previousY}
              stroke={comparison}
              strokeWidth={1}
            />
            {dots.map((px, index) => (
              <circle
                key={index}
                cx={px}
                cy={previousY}
                r={DOT - 0.5}
                fill={SVG_MARK_GAP}
                stroke={comparison}
                strokeWidth={1}
              />
            ))}
          </g>
        ) : null}
        <circle cx={ax} cy={cy} r={DOT} fill={stem} />
        {paired ? (
          <circle cx={bx} cy={cy} r={DOT} fill={payload.color} />
        ) : null}
      </g>
    );
  };
}

function SlopeChart({ scene, showAxes, onSelect }: CanvasPairsChartProps) {
  const animation = useChartAnimation();
  const data = useMemo(
    () =>
      [0, 1].map((side) =>
        Object.fromEntries([
          ["side", side],
          ...scene.rows.map((row, index) => [
            `v${index}`,
            side ? row.b : row.a,
          ]),
          ...scene.rows.map((row, index) => [
            `p${index}`,
            row.reference?.[side],
          ]),
        ]),
      ),
    [scene],
  );
  const width = canvasAxisWidth(scene.axis.ticks.map(scene.format));
  return (
    <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
      <ComposedChart data={data} margin={chartPlotMargin(showAxes, 8)}>
        {showAxes ? <CartesianGrid {...CHART_GRID} /> : null}
        <XAxis
          type="number"
          dataKey="side"
          domain={[0, 1]}
          ticks={[0, 1]}
          tickFormatter={(side: number) => scene.sides[side] ?? ""}
          padding={{ left: 24, right: 24 }}
          tick={CHART_TICK}
          tickLine={false}
          axisLine={false}
        />
        <YAxis
          type="number"
          hide={!showAxes}
          domain={scene.axis.domain}
          ticks={scene.axis.ticks}
          tickFormatter={scene.format}
          tick={CHART_TICK}
          tickLine={false}
          axisLine={false}
          width={width}
        />
        <ChartTooltip
          cursor={false}
          content={({ active, payload, label: side }) =>
            active && payload?.length ? (
              <ChartTooltipBox
                title={scene.sides[Number(side)] ?? ""}
                rows={scene.rows
                  .map((row) => {
                    const value =
                      row.tip.rows[Number(side) ? 1 : 0]?.value ??
                      scene.format(Number(side) ? row.b : row.a);
                    const previous = row.reference?.[Number(side) ? 1 : 0];
                    return {
                      key: row.key,
                      label: row.label,
                      color: row.color,
                      sort: Number(side) ? row.b : row.a,
                      value:
                        previous === undefined
                          ? value
                          : `${value} · ${scene.previousLabel ?? ""} ${scene.format(previous)}`,
                    };
                  })
                  .sort((x, y) => y.sort - x.sort)}
              />
            ) : null
          }
        />
        {/* Previous lines first, so the current ones are drawn over them. */}
        {scene.rows.map((row, index) =>
          row.reference ? (
            <Line
              key={`previous-${row.key}`}
              dataKey={`p${index}`}
              type="linear"
              stroke={row.referenceColor ?? scene.comparison}
              strokeWidth={CHART_STROKE_WIDTH}
              strokeDasharray={CHART_COMPARISON_DASH}
              dot={{
                r: DOT - 0.5,
                fill: SVG_MARK_GAP,
                stroke: row.referenceColor ?? scene.comparison,
                strokeWidth: 1,
                strokeDasharray: "0",
              }}
              activeDot={false}
              {...animation}
            />
          ) : null,
        )}
        {scene.rows.map((row, index) => (
          <Line
            key={row.key}
            dataKey={`v${index}`}
            name={row.label}
            type="linear"
            stroke={row.color}
            strokeWidth={CHART_STROKE_WIDTH}
            dot={{ r: DOT, fill: row.color, stroke: row.color }}
            activeDot={chartActiveDot(row.color)}
            onClick={
              row.select !== undefined && onSelect
                ? () => onSelect(row.select)
                : undefined
            }
            className={
              row.select !== undefined && onSelect ? "cursor-pointer" : ""
            }
            {...animation}
          />
        ))}
      </ComposedChart>
    </ChartContainer>
  );
}

function BandChart({ scene, showAxes, onSelect }: CanvasPairsChartProps) {
  const animation = useChartAnimation();
  const labels = useMemo(
    () => new Map(scene.rows.map((row) => [row.key, row.label])),
    [scene],
  );
  const categoryWidth = canvasAxisWidth(
    scene.rows.map((row) => row.label),
    120,
  );
  const tick = useMemo(
    () =>
      canvasCategoryTick(categoryWidth, (key) => labels.get(String(key)) ?? ""),
    [categoryWidth, labels],
  );
  const shape = useMemo(() => pairShape(scene), [scene]);
  const bar = scene.mode === "range-bar";
  return (
    <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
      <ComposedChart
        layout="vertical"
        data={scene.rows as CanvasPairsRow[]}
        margin={chartPlotMargin(showAxes, 8)}
        // The gap applies to both sides, so 25% leaves the range bar half
        // of its band.
        barCategoryGap={bar ? "25%" : "20%"}
        onClick={(state) => {
          const row = state?.activePayload?.[0]?.payload as
            CanvasPairsRow | undefined;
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
          // Keep every n-th tick so the kept ones stay evenly spaced.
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
          interval={0}
        />
        <ChartTooltip
          cursor={false}
          content={({ active, payload }) =>
            active ? (
              <CanvasChartTipBox
                tip={(payload?.[0]?.payload as CanvasPairsRow | undefined)?.tip}
              />
            ) : null
          }
        />
        <Bar
          dataKey="range"
          fill={scene.primary}
          maxBarSize={CHART_MAX_BAR_SIZE}
          shape={shape}
          activeBar={false}
          {...animation}
        />
      </ComposedChart>
    </ChartContainer>
  );
}

/**
 * Slope, dumbbell, lollipop and range bar: one row per category with a
 * value, a pair or a range, on the shared Recharts chrome.
 */
export function CanvasPairsChart(props: CanvasPairsChartProps) {
  const { scene, legend, more, showAxes } = props;
  const { ref, box } = useSvgBox({ width: 400, height: 300 });
  if (scene.mode === "slope")
    return (
      <CanvasChartFrame
        yName={scene.unitName}
        legend={legend}
        more={more}
        shown={scene.shown}
        flush={!showAxes}
      >
        <SlopeChart {...props} />
      </CanvasChartFrame>
    );
  const rows = scene.rows.slice(0, canvasCategoryRows(box.height));
  return (
    <div ref={ref} className="flex min-h-0 flex-1 flex-col">
      <CanvasChartFrame
        xName={
          scene.mode === "dumbbell" && scene.paired ? undefined : scene.unitName
        }
        legend={legend}
        more={more}
        shown={[rows.length, scene.shown[1]]}
        flush={!showAxes}
      >
        <BandChart {...props} scene={{ ...scene, rows }} />
      </CanvasChartFrame>
    </div>
  );
}
