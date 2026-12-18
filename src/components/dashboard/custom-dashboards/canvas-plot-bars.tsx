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

import { createDatasetKey, type DatasetRow } from "@/lib/analytics/dataset";
import type { DataPolarity } from "@/lib/custom-dashboards/contract/definitions";

import {
  CHART_GRID,
  CHART_MAX_BAR_SIZE,
  CHART_MIN_TICK_GAP,
  CHART_STROKE_WIDTH,
  CHART_TICK,
  chartActiveDot,
  type ChartLegendItem,
  chartPlotMargin,
  chartShowsAxes,
  ChartTooltipBox,
  useChartAnimation,
} from "./canvas-chart-chrome";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import {
  canvasCategoryAppearance,
  canvasCategoryPalette,
  canvasComparisonColor,
  canvasLegacySeriesColor,
  resolveCanvasColor,
} from "./canvas-palette";
import {
  dataCap,
  label,
  number,
  options,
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
  canvasFieldOverride,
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
/** The previous period of a single series: the middle gold. */
const COMPARISON = canvasComparisonColor(0, 1);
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
  /** The gold paired with this part's colour, for its previous period. */
  readonly refColor: string;
  readonly polarity: DataPolarity;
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
  /** Source value per part key, before any 100% share. */
  readonly raw: Readonly<Record<string, number>>;
  /** Previous-period value per part key, under the header comparison. */
  readonly reference: Readonly<Record<string, ReferenceCell>>;
  /** Where the previous period ends on the value axis, per part key. */
  readonly marks: Readonly<Record<string, number>>;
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
  /** Pareto's previous-period value, drawn as a thin gold bar beside it. */
  readonly reference?: number;
  readonly tip: PlotTip;
  readonly select: PlotSelection;
}

export interface CanvasBarsSegment {
  readonly key: string;
  readonly share: number;
  readonly color: string;
  /** The previous period's share as [start, end] on the 0-1 strip. */
  readonly reference?: readonly [number, number];
  readonly refColor: string;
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

function polarityOf(
  props: CanvasPlotProps,
  field: CanvasBoundField,
): DataPolarity {
  return canvasMetricPolarity(field, props.model.visual, props.model.legacy);
}

/** Where each part's previous period ends: stacked, shared or on its own. */
function referenceMarks(
  order: readonly string[],
  reference: Readonly<Record<string, ReferenceCell>>,
  stack: "stacked" | "percent" | undefined,
): Record<string, number> {
  if (!stack)
    return Object.fromEntries(
      Object.entries(reference).map(([key, cell]) => [key, cell.value]),
    );
  const total = order.reduce(
    (sum, key) => sum + (reference[key]?.value ?? 0),
    0,
  );
  if (stack === "percent" && !(total > 0)) return {};
  const marks: Record<string, number> = {};
  let running = 0;
  for (const key of order) {
    const cell = reference[key];
    if (!cell) continue;
    running += cell.value;
    marks[key] = stack === "percent" ? running / total : running;
  }
  return marks;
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
  const refMaps = fields.map((field) => referenceByRow(props, field));
  const compared = refMaps.some(Boolean);
  const parts = new Map<string, Omit<CanvasBarsPart, "refColor">>();
  const groups = new Map<
    string,
    {
      row: DatasetRow;
      values: Record<string, number>;
      exact: Record<string, string>;
      reference: Record<string, ReferenceCell>;
    }
  >();
  for (const row of dataset.rows) {
    const catCell = canvasFieldValue(cat, row);
    if (catCell.kind !== "value") continue;
    const groupKey = createDatasetKey([catCell]);
    const group = groups.get(groupKey) ?? {
      row,
      values: {},
      exact: {},
      reference: {},
    };
    const seriesCell = series ? canvasFieldValue(series, row) : null;
    for (const [index, field] of fields.entries()) {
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
          polarity: polarityOf(props, field),
        };
        parts.set(id, part);
      }
      if (part.key in group.values) return null;
      group.values[part.key] = value;
      group.exact[part.key] = label(props, field, row);
      const previous = refMaps[index]?.get(createDatasetKey(row.key));
      if (previous) group.reference[part.key] = previous;
    }
    groups.set(groupKey, group);
  }
  const all = [...groups.entries()];
  let min = 0,
    max = 0;
  for (const [, { values, reference }] of all) {
    const lists = [
      Object.values(values),
      Object.values(reference).map((cell) => cell.value),
    ];
    for (const list of lists)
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
  const partList = [...parts.values()];
  const order = partList.map((part) => part.key);
  return {
    kind: "rows",
    mode: "category-bar",
    parts: partList.map((part, index) => ({
      ...part,
      refColor: canvasComparisonColor(index, partList.length),
    })),
    stack,
    compare: compared
      ? stack || partList.length > 1
        ? "tick"
        : "bar"
      : undefined,
    axis: plotValueAxis(
      stack === "percent" ? [0, 1] : range([min, max], true),
      4,
      false,
    ),
    format: (value) => tickText(props, fields[0], value, stack === "percent"),
    unitName: stack === "percent" ? "%" : unit(fields[0]),
    shown: [shown.length, all.length],
    rows: shown.map(([key, { row, values, exact, reference }]) => {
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
        raw: values,
        reference,
        marks: referenceMarks(order, reference, stack),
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
  const previous = referenceByRow(props, value);
  const referenceOf = (row: DatasetRow): Record<string, ReferenceCell> => {
    const cell = previous?.get(createDatasetKey(row.key));
    return cell ? { v: cell } : {};
  };
  return {
    kind: "rows",
    mode: "diverging-bar",
    parts: [
      {
        key: "v",
        name: value.column.label,
        color: POSITIVE,
        refColor: COMPARISON,
        polarity: polarityOf(props, value),
      },
    ],
    compare: previous ? "bar" : undefined,
    axis: plotValueAxis(
      range(
        [
          ...rows.map(({ count }) => count),
          ...rows.flatMap(({ row }) => {
            const cell = previous?.get(createDatasetKey(row.key));
            return cell ? [cell.value] : [];
          }),
        ],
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
      raw: { v: count },
      reference: referenceOf(row),
      marks: referenceMarks(["v"], referenceOf(row), undefined),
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
  const previous = referenceByRow(props, value);
  const previousOf = (row: DatasetRow) =>
    previous ? previous.get(createDatasetKey(row.key)) : undefined;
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
        bounded.flatMap(({ row, from, to }) => {
          const cell = mode === "pareto" ? previousOf(row) : undefined;
          return cell ? [from, to, cell.value] : [from, to];
        }),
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
          {
            key: "value",
            // A name the user gave the field in the editor wins.
            label:
              canvasFieldOverride(value, props.model.visual)?.label ??
              value.column.label,
            color: PRIMARY,
          },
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
        reference: mode === "pareto" ? previousOf(row)?.value : undefined,
        tip: tipOf(props, label(props, cat, row), row, value, color, [
          ...(previous
            ? referenceTipRows(
                props,
                "value",
                count,
                previousOf(row),
                COMPARISON,
                polarityOf(props, value),
              )
            : []),
          ...(share
            ? [
                {
                  label: "Σ %",
                  value: percent(props, sum / total),
                  color: SHARE,
                },
              ]
            : []),
        ]),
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
  const previous = referenceByRow(props, value);
  const previousTotal = previous
    ? [...previous.values()].reduce((sum, cell) => sum + cell.value, 0)
    : 0;
  const polarity = polarityOf(props, value);
  let previousRunning = 0;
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
      const refColor = canvasComparisonColor(index, rows.length);
      const cell = previous?.get(createDatasetKey(row.key));
      let reference: readonly [number, number] | undefined;
      if (cell && previousTotal > 0) {
        const from = previousRunning / previousTotal;
        previousRunning += cell.value;
        reference = [from, previousRunning / previousTotal];
      }
      return {
        key: `s${index}`,
        share: count / total,
        color,
        reference,
        refColor,
        tip: tipOf(props, label(props, cat, row), row, value, color, [
          { label: "%", value: percent(props, count / total), color },
          ...(previous
            ? referenceTipRows(props, "value", count, cell, refColor, polarity)
            : []),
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
  scene: Extract<CanvasBarsScene, { kind: "rows" }>,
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
  const showAxes = chartShowsAxes(props.size, props.focus);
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
          if (row) plotPick(props, row.select)?.();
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
                        ...(scene.compare
                          ? referenceTipRows(
                              props,
                              part.key,
                              row.raw[part.key] ?? 0,
                              row.reference[part.key],
                              part.refColor,
                              part.polarity,
                            )
                          : []),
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
function columnShape(connect: boolean, domain: readonly [number, number]) {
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
            fill={COMPARISON}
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
    () => columnShape(scene.mode === "waterfall", scene.axis.domain),
    [scene.mode, scene.axis.domain],
  );
  const share = scene.legend.length > 0;
  const shareWidth = plotAxisWidth(SHARE_TICKS.map(scene.shareFormat));
  // Value axes and grid only on big cards; column names always show.
  const showAxes = chartShowsAxes(props.size, props.focus);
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
          if (column) plotPick(props, column.select)?.();
        }}
        className={props.onSelect ? "cursor-pointer" : undefined}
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
            hide={!showAxes}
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
        margin={{ ...chartPlotMargin(false), top: 8 }}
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
            shape={shapes.get(segment.key)}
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
      // The bar has no labels of its own, so the legend names each colour.
      <PlotFrame
        {...plotLegend(
          props,
          scene.segments.map(({ key, color, tip }) => ({
            key,
            label: tip.title,
            color,
          })),
        )}
      >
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
