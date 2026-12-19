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

import { createDatasetKey, type DatasetRow } from "@/lib/analytics/dataset";

import {
  CHART_GRID,
  CHART_MAX_BAR_SIZE,
  CHART_MIN_TICK_GAP,
  CHART_STROKE_WIDTH,
  CHART_TICK,
  chartActiveDot,
  chartPlotMargin,
  chartShowsAxes,
  ChartTooltipBox,
  useChartAnimation,
} from "./canvas-chart-chrome";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import {
  canvasCategoryAppearance,
  canvasComparisonColor,
  resolveCanvasColor,
} from "./canvas-palette";
import {
  dataCap,
  drawMode,
  label,
  number,
  range,
  referenceByRow,
  type ReferenceCell,
  referenceTipRows,
  role,
  selectCategory,
  tickLabel,
  tickText,
  unit,
} from "./canvas-plot-fields";
import {
  plotAxisWidth,
  plotCategoryTick,
  PlotEmpty,
  PlotFrame,
  plotLegend,
  plotPick as pick,
  type PlotSelection as Selection,
  type PlotTip,
  PlotTipBox,
  plotValueAxis,
} from "./canvas-plot-recharts-kit";
import { SVG_MARK_GAP } from "./canvas-plot-svg-kit";
import type { CanvasPlotProps } from "./canvas-render";
import {
  type CanvasBoundField,
  canvasFieldOverride,
  canvasFieldValue,
  sameCanvasDataset,
} from "./canvas-view-model";

const PRIMARY = resolveCanvasColor();
// Gold stays reserved for the header's period comparison, so a card's own
// "before" end starts grey.
const NEUTRAL = resolveCanvasColor({ kind: "semanticRole", role: "neutral" });
/** The header comparison's previous period: the middle gold. */
const COMPARISON = canvasComparisonColor(0, 1);
const DOT = 3;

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
   * [value, value], or a range bar's [lower, upper].
   */
  readonly reference?: readonly [number, number];
  readonly color: string;
  readonly tip: PlotTip;
  readonly select: Selection;
}

export interface CanvasPairsScene {
  readonly mode: "slope" | "dumbbell" | "lollipop" | "range-bar";
  /** The measure's colour: its field colour override, else the primary. */
  readonly primary: string;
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
  readonly shown: readonly [number, number];
}

function tipOf(
  props: CanvasPlotProps,
  title: string,
  row: DatasetRow,
  fields: readonly (CanvasBoundField | undefined)[],
  color: string,
): PlotTip {
  return {
    title,
    rows: fields.flatMap((field) =>
      field
        ? [
            {
              label: field.column.label,
              value: label(props, field, row),
              color,
            },
          ]
        : [],
    ),
  };
}

/**
 * Rows for the paired presets: slope, dumbbell, lollipop and range bar. Pure,
 * so tests can check the marks without rendering a chart.
 */
export function canvasPairsScene(
  props: CanvasPlotProps,
): CanvasPairsScene | null {
  const mode = drawMode(props);
  if (
    mode !== "slope" &&
    mode !== "dumbbell" &&
    mode !== "lollipop" &&
    mode !== "range-bar"
  )
    return null;
  const cat = role(props, "category");
  const before =
    role(props, "before") ?? role(props, "lower") ?? role(props, "value");
  const after = role(props, "after") ?? role(props, "upper");
  const dat = sameCanvasDataset([cat, before, after]);
  if (
    !before ||
    !cat ||
    !dat ||
    (after && before.column.unit !== after.column.unit)
  )
    return null;
  const all = dat.rows.flatMap((row) => {
    const a = number(before, row),
      b = after ? number(after, row) : 0;
    return a == null || b == null ? [] : [{ row, a, b }];
  });
  if (mode === "range-bar" && all.some(({ a, b }) => a > b)) return null;
  // A colour the user gave the measure (the "after" end of a pair) wins.
  const primary = resolveCanvasColor(
    canvasFieldOverride(after ?? before, props.model.visual)?.color,
  );
  const shown = all.slice(0, dataCap(props, 16));
  // Lollipop and range bar take the header comparison; slope and dumbbell
  // already compare two sides of their own.
  const compared = mode === "lollipop" || mode === "range-bar";
  const previousA = compared ? referenceByRow(props, before) : null;
  const previousB = compared && after ? referenceByRow(props, after) : null;
  const previousOf = (row: DatasetRow) => {
    const key = createDatasetKey(row.key);
    const a = previousA?.get(key);
    const b = after ? previousB?.get(key) : a;
    return { a, b };
  };
  const referenceOf = (row: DatasetRow) => {
    const { a, b } = previousOf(row);
    return a && b
      ? ([Math.min(a.value, b.value), Math.max(a.value, b.value)] as const)
      : undefined;
  };
  const domain = range(
    all.flatMap(({ row, a, b }) => [a, b, ...(referenceOf(row) ?? [])]),
    mode === "lollipop",
  );
  /** The previous-period rows under each measure's own tooltip row. */
  const tipRows = (
    row: DatasetRow,
    a: number,
    b: number,
  ): readonly PlotTip["rows"][] => {
    if (!previousA) return [];
    const previous = previousOf(row);
    const rowsOf = (
      field: CanvasBoundField,
      current: number,
      cell: ReferenceCell | undefined,
    ) =>
      referenceTipRows(
        props,
        field.ref.fieldId,
        current,
        cell,
        COMPARISON,
        canvasMetricPolarity(field, props.model.visual, props.model.legacy),
      );
    return [
      rowsOf(before, a, previous.a),
      after ? rowsOf(after, b, previous.b) : [],
    ];
  };
  return {
    mode,
    primary,
    // Nice-rounded only, as before: latency ranges should not dip below 0.
    // Four steps fit beside the category labels without thinning.
    axis: plotValueAxis(domain, 4, false),
    format: (value) => tickText(props, before, value),
    // A name the user gave a field in the editor wins over the column's own.
    sides: [before, after].map((field) =>
      field
        ? (canvasFieldOverride(field, props.model.visual)?.label ??
          field.column.label)
        : "",
    ) as [string, string],
    paired: Boolean(after),
    unitName: unit(before),
    shown: [shown.length, all.length],
    rows: shown.map(({ row, a, b }, index) => {
      // Slope draws one line per category, so each takes a category colour;
      // the bar modes already name the category on the axis and stay green.
      const color =
        mode === "slope"
          ? canvasCategoryAppearance(
              cat.column.dimensionIdentity ?? cat.column.id,
              [canvasFieldValue(cat, row)],
              { index, count: shown.length },
            ).color
          : primary;
      const title = label(props, cat, row);
      const tip = tipOf(props, title, row, [before, after], color);
      const extra = tipRows(row, a, b);
      return {
        key: createDatasetKey(row.key),
        label: mode === "slope" ? title : tickLabel(props, cat, row),
        a,
        b,
        range: a <= b ? [a, b] : [b, a],
        reference: referenceOf(row),
        color,
        tip: {
          title,
          rows: tip.rows.flatMap((entry, index) => [
            entry,
            ...(extra[index] ?? []),
          ]),
        },
        select: selectCategory(cat, row),
      };
    }),
  };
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
 * comparison a range bar gains a thin gold bar beneath for the previous
 * period, and a lollipop a hollow gold dot at its previous value.
 */
function pairShape(
  mode: CanvasPairsScene["mode"],
  paired: boolean,
  domain: readonly [number, number],
) {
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
      // The current bar keeps two thirds of its band; the gold one sits under.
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
              fill={COMPARISON}
            />
          ) : null}
        </g>
      );
    }
    const at = (value: number) => (value === payload.range[0] ? x : x + width);
    const cy = y + height / 2;
    const ax = at(payload.a),
      bx = payload.a === payload.b ? ax : at(payload.b);
    const stem = paired ? NEUTRAL : payload.color;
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
        {previous && mode === "lollipop" ? (
          <circle
            cx={previous[0]}
            cy={cy}
            r={DOT}
            fill={SVG_MARK_GAP}
            stroke={COMPARISON}
            strokeWidth={CHART_STROKE_WIDTH}
          />
        ) : null}
        <circle cx={ax} cy={cy} r={DOT} fill={stem} />
        {paired ? (
          <circle cx={bx} cy={cy} r={DOT} fill={payload.color} />
        ) : null}
      </g>
    );
  };
}

function SlopeChart({
  props,
  scene,
}: {
  readonly props: CanvasPlotProps;
  readonly scene: CanvasPairsScene;
}) {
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
        ]),
      ),
    [scene],
  );
  const width = plotAxisWidth(scene.axis.ticks.map(scene.format));
  // The value axis and grid only on big cards; the two side names always.
  const showAxes = chartShowsAxes(props.size, props.focus);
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
                  .map((row) => ({
                    key: row.key,
                    label: row.label,
                    color: row.color,
                    sort: Number(side) ? row.b : row.a,
                    value:
                      row.tip.rows[Number(side) ? 1 : 0]?.value ??
                      scene.format(Number(side) ? row.b : row.a),
                  }))
                  .sort((x, y) => y.sort - x.sort)}
              />
            ) : null
          }
        />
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
            onClick={pick(props, row.select)}
            className={row.select && props.onSelect ? "cursor-pointer" : ""}
            {...animation}
          />
        ))}
      </ComposedChart>
    </ChartContainer>
  );
}

function BandChart({
  props,
  scene,
}: {
  readonly props: CanvasPlotProps;
  readonly scene: CanvasPairsScene;
}) {
  const animation = useChartAnimation();
  const labels = useMemo(
    () => new Map(scene.rows.map((row) => [row.key, row.label])),
    [scene],
  );
  const categoryWidth = plotAxisWidth(
    scene.rows.map((row) => row.label),
    120,
  );
  const tick = useMemo(
    () =>
      plotCategoryTick(categoryWidth, (key) => labels.get(String(key)) ?? ""),
    [categoryWidth, labels],
  );
  const shape = useMemo(
    () => pairShape(scene.mode, scene.paired, scene.axis.domain),
    [scene.mode, scene.paired, scene.axis.domain],
  );
  const bar = scene.mode === "range-bar";
  // The value axis and grid only on big cards; row names always show.
  const showAxes = chartShowsAxes(props.size, props.focus);
  return (
    <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
      <ComposedChart
        layout="vertical"
        data={scene.rows as CanvasPairsRow[]}
        margin={chartPlotMargin(showAxes, 8)}
        // The gap applies to both sides, so 25% leaves the range bar half
        // of its band, as on the hand-drawn plot before.
        barCategoryGap={bar ? "25%" : "20%"}
        onClick={(state) => {
          const row = state?.activePayload?.[0]?.payload as
            CanvasPairsRow | undefined;
          if (row) pick(props, row.select)?.();
        }}
        className={props.onSelect ? "cursor-pointer" : undefined}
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
          // Thin labels on short cards instead of stacking them.
          interval="preserveStart"
          minTickGap={2}
        />
        <ChartTooltip
          cursor={false}
          content={({ active, payload }) =>
            active ? (
              <PlotTipBox
                tip={(payload?.[0]?.payload as CanvasPairsRow | undefined)?.tip}
              />
            ) : null
          }
        />
        <Bar
          dataKey="range"
          fill={PRIMARY}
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
 * What each colour means: one entry per slope line, the two dumbbell ends,
 * or the current and previous period once a bar mode shows the comparison.
 * A single-colour plot needs none.
 */
function pairsLegend(props: CanvasPlotProps, scene: CanvasPairsScene) {
  if (scene.mode === "slope")
    return scene.rows.map(({ key, label, color }) => ({ key, label, color }));
  if (scene.mode === "dumbbell" && scene.paired)
    return [
      { key: "before", label: scene.sides[0], color: NEUTRAL },
      { key: "after", label: scene.sides[1], color: scene.primary },
    ];
  const previous = props.messages.dashboardHeader?.previousPeriod;
  if (!previous || !scene.rows.some((row) => row.reference)) return [];
  return [
    {
      key: "current",
      label: scene.sides.filter(Boolean).join(" – "),
      color: scene.primary,
    },
    { key: "previous", label: previous, color: COMPARISON },
  ];
}

/** Slope, dumbbell, lollipop and range bar on the shared Recharts chrome. */
export function CanvasPairsPlot(props: CanvasPlotProps) {
  const scene = useMemo(() => canvasPairsScene(props), [props]);
  if (!scene || !scene.rows.length) return <PlotEmpty props={props} />;
  const { legend, more } = plotLegend(props, pairsLegend(props, scene));
  return scene.mode === "slope" ? (
    <PlotFrame
      yName={scene.unitName}
      legend={legend}
      more={more}
      shown={scene.shown}
    >
      <SlopeChart props={props} scene={scene} />
    </PlotFrame>
  ) : (
    <PlotFrame
      xName={scene.unitName}
      legend={legend}
      more={more}
      shown={scene.shown}
    >
      <BandChart props={props} scene={scene} />
    </PlotFrame>
  );
}
