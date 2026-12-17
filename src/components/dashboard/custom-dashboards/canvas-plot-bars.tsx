import { useMemo, useState } from "react";
import { ChartContainer, ChartTooltip } from "@insightflare/ui/chart";
import {
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  Line,
  XAxis,
  YAxis,
} from "recharts";

import { createDatasetKey, type DatasetRow } from "@/lib/analytics/dataset";

import {
  CHART_GRID,
  CHART_MARGIN,
  CHART_MAX_BAR_SIZE,
  CHART_MIN_TICK_GAP,
  CHART_STROKE_WIDTH,
  CHART_TICK,
  chartActiveDot,
  type ChartLegendItem,
  ChartTooltipBox,
  useChartAnimation,
} from "./canvas-chart-chrome";
import {
  canvasCategoryAppearance,
  canvasCategoryPalette,
  canvasLegacySeriesColor,
  resolveCanvasColor,
} from "./canvas-palette";
import {
  dataCap,
  label,
  number,
  options,
  range,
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
  plotPick,
  type PlotSelection,
  type PlotTip,
  PlotTipBox,
  plotValueAxis,
} from "./canvas-plot-recharts-kit";
import { SVG_MARK_GAP } from "./canvas-plot-svg-kit";
import type { CanvasPlotProps } from "./canvas-render";
import {
  type CanvasBoundField,
  canvasFieldValue,
  hasCanvasCompletePartition,
  sameCanvasDataset,
} from "./canvas-view-model";

const PRIMARY = resolveCanvasColor();
const POSITIVE = resolveCanvasColor({ kind: "semanticRole", role: "positive" });
const NEGATIVE = resolveCanvasColor({ kind: "semanticRole", role: "negative" });
/** Pareto's cumulative share: a second green chart colour beside the bars. */
const SHARE = resolveCanvasColor({ kind: "seriesSlot", slot: 1 });
const SHARE_TICKS = [0, 0.25, 0.5, 0.75, 1];
const DOT = 3;

interface Axis {
  readonly domain: [number, number];
  readonly ticks: number[];
}

/** One bar within a category row: a series, a measure, or both. */
export interface CanvasBarsPart {
  readonly key: string;
  readonly name: string;
  readonly color: string;
}

export interface CanvasBarsRow {
  readonly key: string;
  readonly label: string;
  readonly title: string;
  /** Plotted value per part key; a 0-1 share on a 100% chart. */
  readonly values: Readonly<Record<string, number>>;
  /** Formatted source value per part key, for the tooltip. */
  readonly exact: Readonly<Record<string, string>>;
  /** Per-row colour override, such as a diverging bar's sign. */
  readonly colors: Readonly<Record<string, string>>;
  readonly select: PlotSelection;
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
  readonly tip: PlotTip;
  readonly select: PlotSelection;
}

export interface CanvasBarsSegment {
  readonly key: string;
  readonly share: number;
  readonly color: string;
  readonly tip: PlotTip;
  readonly select: PlotSelection;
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
    }
  | {
      readonly kind: "columns";
      readonly mode: "waterfall" | "pareto";
      readonly columns: readonly CanvasBarsColumn[];
      readonly axis: Axis;
      readonly format: (value: number) => string;
      readonly shareFormat: (value: number) => string;
      readonly unitName?: string;
      readonly legend: readonly ChartLegendItem[];
      readonly shown: readonly [number, number];
    }
  | {
      readonly kind: "ratio";
      readonly segments: readonly CanvasBarsSegment[];
      /** "100%", or "100%*" when a legacy source is incomplete. */
      readonly end: string;
    };

function tipOf(
  props: CanvasPlotProps,
  title: string,
  row: DatasetRow,
  field: CanvasBoundField,
  color: string,
  extra: PlotTip["rows"] = [],
): PlotTip {
  return {
    title,
    rows: [
      { label: field.column.label, value: label(props, field, row), color },
      ...extra,
    ],
  };
}

function percent(props: CanvasPlotProps, share: number) {
  return new Intl.NumberFormat(props.locale, {
    style: "percent",
    maximumFractionDigits: 1,
  }).format(share);
}

/** Horizontal category bars: grouped, stacked or 100% stacked. */
function categoryRows(props: CanvasPlotProps): CanvasBarsScene | null {
  const cat = role(props, "category"),
    series = role(props, "series");
  const fields = props.model.roles.value ?? [];
  const dataset = sameCanvasDataset([cat, series, ...fields]);
  if (
    !dataset ||
    !cat ||
    !fields[0] ||
    fields.some((f) => f.column.unit !== fields[0]?.column.unit)
  )
    return null;
  const option = options(props).stack;
  const stack =
    option === "stacked" || option === "percent" ? option : undefined;
  if (
    stack &&
    (!series || fields.length !== 1 || !hasCanvasCompletePartition(fields[0]))
  )
    return null;
  const partColor = canvasCategoryPalette(
    series?.column.dimensionIdentity ??
      cat.column.dimensionIdentity ??
      cat.column.id,
    dataset.rows.flatMap((row) => {
      if (canvasFieldValue(cat, row).kind !== "value") return [];
      const seriesCell = series ? canvasFieldValue(series, row) : null;
      return fields.flatMap((field) =>
        number(field, row) === null
          ? []
          : [
              seriesCell
                ? [seriesCell]
                : [{ kind: "value" as const, value: field.ref.fieldId }],
            ],
      );
    }),
  );
  const parts = new Map<string, CanvasBarsPart>();
  const groups = new Map<
    string,
    {
      row: DatasetRow;
      values: Record<string, number>;
      exact: Record<string, string>;
    }
  >();
  for (const row of dataset.rows) {
    const catCell = canvasFieldValue(cat, row);
    if (catCell.kind !== "value") continue;
    const groupKey = createDatasetKey([catCell]);
    const group = groups.get(groupKey) ?? { row, values: {}, exact: {} };
    const seriesCell = series ? canvasFieldValue(series, row) : null;
    for (const field of fields) {
      const value = number(field, row);
      if (value === null) continue;
      if (stack && value < 0) return null;
      const id = JSON.stringify([
        field.ref.fieldId,
        seriesCell ? createDatasetKey([seriesCell]) : null,
      ]);
      let part = parts.get(id);
      if (!part) {
        if (parts.size >= 8) return null;
        const typedKey = seriesCell
          ? [seriesCell]
          : [{ kind: "value" as const, value: field.ref.fieldId }];
        part = {
          key: `p${parts.size}`,
          name: series
            ? fields.length > 1
              ? `${label(props, series, row)} / ${field.column.label}`
              : label(props, series, row)
            : field.column.label,
          color:
            fields.length === 1 && !series
              ? PRIMARY
              : partColor(typedKey).color,
        };
        parts.set(id, part);
      }
      if (part.key in group.values) return null;
      group.values[part.key] = value;
      group.exact[part.key] = label(props, field, row);
    }
    groups.set(groupKey, group);
  }
  const all = [...groups.entries()];
  let min = 0,
    max = 0;
  for (const [, { values }] of all) {
    const list = Object.values(values);
    if (stack)
      max = Math.max(
        max,
        list.reduce((sum, v) => sum + v, 0),
      );
    else
      for (const v of list) {
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  const shown = all.slice(0, dataCap(props, 16));
  return {
    kind: "rows",
    mode: "category-bar",
    parts: [...parts.values()],
    stack,
    axis: plotValueAxis(
      stack === "percent" ? [0, 1] : range([min, max], true),
      4,
      false,
    ),
    format: (value) => tickText(props, fields[0], value, stack === "percent"),
    unitName: stack === "percent" ? "%" : unit(fields[0]),
    shown: [shown.length, all.length],
    rows: shown.map(([key, { row, values, exact }]) => {
      const total = Object.values(values).reduce((sum, v) => sum + v, 0);
      return {
        key,
        label: tickLabel(props, cat, row),
        title: label(props, cat, row),
        values:
          stack === "percent"
            ? Object.fromEntries(
                Object.entries(values).map(([k, v]) => [
                  k,
                  total > 0 ? v / total : 0,
                ]),
              )
            : values,
        exact,
        colors: {},
        select: selectCategory(cat, row),
      };
    }),
  };
}

/** Category, value and the rows that carry a number, for the other modes. */
function measured(props: CanvasPlotProps) {
  const mode = props.model.presetId;
  const cat = role(props, mode === "waterfall" ? "order" : "category");
  const value = role(
    props,
    mode === "waterfall"
      ? "delta"
      : mode === "pareto" || mode === "ratio-bar"
        ? "weight"
        : "signedValue",
  );
  const baseField = role(props, "base"),
    totalField = role(props, "total");
  const dat = sameCanvasDataset([cat, value, baseField, totalField]);
  if (
    !cat ||
    !value ||
    !dat ||
    (baseField && baseField.column.unit !== value.column.unit) ||
    (totalField && totalField.column.unit !== value.column.unit)
  )
    return null;
  const rows = dat.rows.flatMap((row) => {
    const count = number(value, row);
    return count != null
      ? [
          {
            row,
            key: canvasFieldValue(cat, row),
            count,
            start: number(baseField, row),
            end: number(totalField, row),
          },
        ]
      : [];
  });
  return { cat, value, dat, rows };
}

function divergingRows(props: CanvasPlotProps): CanvasBarsScene | null {
  const base = measured(props);
  if (!base) return null;
  const { cat, value, rows } = base;
  const shown = rows.slice(0, dataCap(props, 18));
  return {
    kind: "rows",
    mode: "diverging-bar",
    parts: [{ key: "v", name: value.column.label, color: POSITIVE }],
    axis: plotValueAxis(
      range(
        rows.map(({ count }) => count),
        true,
      ),
      4,
      false,
    ),
    format: (v) => tickText(props, value, v),
    unitName: unit(value),
    shown: [shown.length, rows.length],
    rows: shown.map(({ row, count }) => ({
      key: createDatasetKey(row.key),
      label: tickLabel(props, cat, row),
      title: label(props, cat, row),
      values: { v: count },
      exact: { v: label(props, value, row) },
      colors: { v: count >= 0 ? POSITIVE : NEGATIVE },
      select: selectCategory(cat, row),
    })),
  };
}

function columns(props: CanvasPlotProps): CanvasBarsScene | null {
  const mode = props.model.presetId;
  if (mode !== "waterfall" && mode !== "pareto") return null;
  const base = measured(props);
  if (!base) return null;
  const { cat, value, dat, rows } = base;
  if (mode === "pareto") {
    if (!props.model.legacy && !hasCanvasCompletePartition(value)) return null;
    if (rows.length !== dat.rows.length || rows.some(({ count }) => count < 0))
      return null;
    rows.sort(
      (a, b) =>
        b.count - a.count ||
        createDatasetKey([a.key]).localeCompare(createDatasetKey([b.key])),
    );
  } else
    rows.sort((a, b) => {
      const ca = a.key,
        cb = b.key;
      if (
        ca.kind === "value" &&
        cb.kind === "value" &&
        typeof ca.value === "number" &&
        typeof cb.value === "number"
      )
        return ca.value - cb.value;
      return createDatasetKey([ca]).localeCompare(createDatasetKey([cb]));
    });
  const total =
    mode === "pareto" ? rows.reduce((sum, { count }) => sum + count, 0) : 0;
  const share = mode === "pareto" && total > 0;
  let running = 0,
    cumulative = 0;
  const bounded = rows.map((entry) => {
    const from = mode === "waterfall" ? (entry.start ?? running) : 0;
    const to =
      mode === "waterfall" ? (entry.end ?? from + entry.count) : entry.count;
    running = to;
    cumulative += entry.count;
    return { ...entry, from, to, cumulative };
  });
  if (bounded.some(({ from, to }) => !Number.isFinite(from + to))) return null;
  const shown = bounded.slice(0, dataCap(props, 18));
  return {
    kind: "columns",
    mode,
    axis: plotValueAxis(
      range(
        bounded.flatMap(({ from, to }) => [from, to]),
        true,
      ),
      5,
      false,
    ),
    format: (v) => tickText(props, value, v),
    shareFormat: (v) =>
      new Intl.NumberFormat(props.locale, { style: "percent" }).format(v),
    unitName: unit(value),
    legend: share
      ? [
          { key: "value", label: value.column.label, color: PRIMARY },
          { key: "share", label: "Σ %", color: SHARE },
        ]
      : [],
    shown: [shown.length, rows.length],
    columns: shown.map(({ row, count, from, to, cumulative: sum }) => {
      const color =
        mode === "waterfall" ? (count < 0 ? NEGATIVE : POSITIVE) : PRIMARY;
      return {
        key: createDatasetKey(row.key),
        label: tickLabel(props, cat, row),
        from,
        to,
        range: from <= to ? [from, to] : [to, from],
        color,
        share: share ? sum / total : undefined,
        tip: tipOf(
          props,
          label(props, cat, row),
          row,
          value,
          color,
          share
            ? [
                {
                  label: "Σ %",
                  value: percent(props, sum / total),
                  color: SHARE,
                },
              ]
            : [],
        ),
        select: selectCategory(cat, row),
      };
    }),
  };
}

function ratio(props: CanvasPlotProps): CanvasBarsScene | null {
  const base = measured(props);
  if (!base) return null;
  const { cat, value, dat, rows } = base;
  if (!props.model.legacy && !hasCanvasCompletePartition(value)) return null;
  if (rows.length !== dat.rows.length || rows.some(({ count }) => count < 0))
    return null;
  const total = rows.reduce((sum, { count }) => sum + count, 0);
  if (!(total > 0 && Number.isFinite(total))) return null;
  return {
    kind: "ratio",
    end:
      props.model.legacy && dat.metadata.completeness !== "complete"
        ? "100%*"
        : "100%",
    segments: rows.map(({ row, key, count }, index) => {
      const color = props.model.legacy
        ? canvasLegacySeriesColor(index, rows.length, true, false)
        : canvasCategoryAppearance(
            cat.column.dimensionIdentity ?? cat.column.id,
            [key],
            { index, count: rows.length },
          ).color;
      return {
        key: `s${index}`,
        share: count / total,
        color,
        tip: tipOf(props, label(props, cat, row), row, value, color, [
          { label: "%", value: percent(props, count / total), color },
        ]),
        select: selectCategory(cat, row),
      };
    }),
  };
}

/**
 * Marks for horizontal category bars, diverging bars, waterfalls, Pareto
 * charts and ratio bars. Pure, so tests can check them without rendering.
 */
export function canvasBarsScene(
  props: CanvasPlotProps,
): CanvasBarsScene | null {
  switch (props.model.presetId) {
    case "category-bar":
      return categoryRows(props);
    case "diverging-bar":
      return divergingRows(props);
    case "waterfall":
    case "pareto":
      return columns(props);
    case "ratio-bar":
      return ratio(props);
    default:
      return null;
  }
}

function RowsChart({
  props,
  scene,
}: {
  readonly props: CanvasPlotProps;
  readonly scene: Extract<CanvasBarsScene, { kind: "rows" }>;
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
  const categoryWidth = plotAxisWidth(
    scene.rows.map((row) => row.label),
    120,
  );
  const tick = useMemo(
    () =>
      plotCategoryTick(
        categoryWidth,
        (key) => byKey.get(String(key))?.label ?? "",
      ),
    [categoryWidth, byKey],
  );
  return (
    <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
      <ComposedChart
        layout="vertical"
        data={data}
        // Room for half of the last value tick, so it is not thinned out.
        margin={{ ...CHART_MARGIN, top: 8, right: 24, left: 0 }}
        barCategoryGap="20%"
        barGap={1}
        onClick={(state) => {
          const row = byKey.get(
            String(state?.activePayload?.[0]?.payload?.key),
          );
          if (row) plotPick(props, row.select)?.();
        }}
        className={props.onSelect ? "cursor-pointer" : undefined}
      >
        <CartesianGrid {...CHART_GRID} vertical horizontal={false} />
        <XAxis
          type="number"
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
            return active && row ? (
              <ChartTooltipBox
                title={row.title}
                rows={scene.parts.flatMap((part) =>
                  part.key in row.exact
                    ? [
                        {
                          key: part.key,
                          label: part.name,
                          color: row.colors[part.key] ?? part.color,
                          value: row.exact[part.key] ?? "",
                        },
                      ]
                    : [],
                )}
              />
            ) : null;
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
}

/**
 * A floating bar per column. On a waterfall each bar also draws the dashed
 * step from the previous bar's end, read from the bar drawn just before it.
 */
function columnShape(connect: boolean) {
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
    return (
      <g>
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
          width={width}
          height={Math.max(1, bottom - top)}
          fill={payload.color}
        />
      </g>
    );
  };
}

function ColumnsChart({
  props,
  scene,
}: {
  readonly props: CanvasPlotProps;
  readonly scene: Extract<CanvasBarsScene, { kind: "columns" }>;
}) {
  const animation = useChartAnimation();
  const labels = useMemo(
    () => new Map(scene.columns.map((column) => [column.key, column.label])),
    [scene],
  );
  const shape = useMemo(
    () => columnShape(scene.mode === "waterfall"),
    [scene.mode],
  );
  const share = scene.legend.length > 0;
  const shareWidth = plotAxisWidth(SHARE_TICKS.map(scene.shareFormat));
  return (
    <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
      <ComposedChart
        data={scene.columns as CanvasBarsColumn[]}
        margin={{ ...CHART_MARGIN, top: 8, left: 0, right: share ? 0 : 12 }}
        barCategoryGap="16%"
        onClick={(state) => {
          const column = state?.activePayload?.[0]?.payload as
            CanvasBarsColumn | undefined;
          if (column) plotPick(props, column.select)?.();
        }}
        className={props.onSelect ? "cursor-pointer" : undefined}
      >
        <CartesianGrid {...CHART_GRID} />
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
          domain={scene.axis.domain}
          ticks={scene.axis.ticks}
          tickFormatter={scene.format}
          tick={CHART_TICK}
          tickLine={false}
          axisLine={false}
          width={plotAxisWidth(scene.axis.ticks.map(scene.format))}
        />
        {share ? (
          <YAxis
            yAxisId="share"
            orientation="right"
            type="number"
            domain={[0, 1]}
            ticks={SHARE_TICKS}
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
              <PlotTipBox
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
          fill={PRIMARY}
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
            stroke={SHARE}
            strokeWidth={CHART_STROKE_WIDTH}
            dot={{ r: DOT, fill: SHARE, stroke: SHARE }}
            activeDot={chartActiveDot(SHARE)}
            {...animation}
          />
        ) : null}
      </ComposedChart>
    </ChartContainer>
  );
}

function RatioChart({
  props,
  scene,
}: {
  readonly props: CanvasPlotProps;
  readonly scene: Extract<CanvasBarsScene, { kind: "ratio" }>;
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
  return (
    <ChartContainer className="aspect-auto min-h-0 w-full min-w-0 flex-1">
      <ComposedChart
        layout="vertical"
        data={data}
        margin={{ ...CHART_MARGIN, top: 8, right: 24, left: 12 }}
        // One band: a 25% gap on each side leaves the bar half the height.
        barCategoryGap="25%"
        onMouseLeave={() => setHover(null)}
      >
        <XAxis
          type="number"
          domain={[0, 1]}
          ticks={[0, 1]}
          tickFormatter={(value: number) => (value ? scene.end : "0%")}
          tick={CHART_TICK}
          tickLine={false}
          axisLine={false}
        />
        <YAxis type="category" dataKey="key" hide />
        <ChartTooltip
          cursor={false}
          content={({ active }) => (active ? <PlotTipBox tip={tip} /> : null)}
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
            onMouseEnter={() => setHover(segment.key)}
            onClick={plotPick(props, segment.select)}
            className={
              segment.select && props.onSelect ? "cursor-pointer" : undefined
            }
            {...animation}
          />
        ))}
      </ComposedChart>
    </ChartContainer>
  );
}

/** The bar presets that have no time axis, on the shared Recharts chrome. */
export function CanvasBarsPlot(props: CanvasPlotProps) {
  const scene = useMemo(() => canvasBarsScene(props), [props]);
  if (!scene) return <PlotEmpty props={props} />;
  if (scene.kind === "ratio")
    return scene.segments.length ? (
      <PlotFrame>
        <RatioChart props={props} scene={scene} />
      </PlotFrame>
    ) : (
      <PlotEmpty props={props} />
    );
  if (scene.kind === "columns")
    return scene.columns.length ? (
      <PlotFrame
        yName={scene.unitName}
        legend={scene.legend}
        shown={scene.shown}
      >
        <ColumnsChart props={props} scene={scene} />
      </PlotFrame>
    ) : (
      <PlotEmpty props={props} />
    );
  return scene.rows.length ? (
    <PlotFrame
      xName={scene.unitName}
      legend={
        scene.parts.length > 1
          ? scene.parts.map(({ key, name, color }) => ({
              key,
              label: name,
              color,
            }))
          : []
      }
      shown={scene.shown}
    >
      <RowsChart props={props} scene={scene} />
    </PlotFrame>
  ) : (
    <PlotEmpty props={props} />
  );
}
