import { useId, useMemo, useState } from "react";
import { ChartContainer, ChartTooltip } from "@insightflare/ui/chart";
import {
  Area,
  Bar,
  Brush,
  CartesianGrid,
  Cell,
  ComposedChart,
  LabelList,
  Line,
  Rectangle,
  ReferenceLine,
  Scatter,
  XAxis,
  YAxis,
} from "recharts";

import {
  createDatasetKey,
  type DatasetValue,
  datasetValue,
} from "@/lib/analytics/dataset";
import { isCanvasCartesianMark } from "@/lib/custom-dashboards/contract/visualization-v2";
import { shortDate, shortDateTime } from "@/lib/dashboard/format";

import {
  CHART_COMPARISON_DASH,
  CHART_FLUSH_MARGIN,
  CHART_GRID,
  CHART_MARGIN,
  CHART_MAX_BAR_SIZE,
  CHART_MIN_TICK_GAP,
  CHART_STROKE_WIDTH,
  CHART_TICK,
  CHART_Y_AXIS_WIDTH,
  chartActiveDot,
  chartDurationScale,
  chartFitDomain,
  chartGradientDefs,
  chartGradientId,
  ChartLegend,
  chartReferenceLabels,
  chartReferenceRows,
  chartShowsAxes,
  ChartTooltipBox,
  chartTrendMark,
  type ChartValueUnit,
  chartValueUnit,
  chartZeroBaseline,
  formatChartTick,
  useChartAnimation,
} from "./canvas-chart-chrome";
import { canvasCopy } from "./canvas-editor-copy";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import {
  canvasCategoryPalette,
  canvasComparisonColor,
  canvasContinuousColor,
  canvasLegacySeriesColor,
  canvasSlotColor,
  resolveCanvasColor,
} from "./canvas-palette";
import { referenceByRow, type ReferenceCell } from "./canvas-plot-fields";
import {
  canvasEncodingScale,
  type CanvasScaleKind,
  projectCanvasCoordinate,
  unprojectCanvasCoordinate,
} from "./canvas-plot-scales";
import type { CanvasPlotProps } from "./canvas-render";
import {
  boundCanvasField,
  type CanvasBoundField,
  canvasFieldExtent,
  canvasFieldOverride,
  canvasFieldValue,
  canvasNumber,
  formatCanvasCell,
  formatCanvasFieldCell,
  hasCanvasCompletePartition,
  sameCanvasDataset,
} from "./canvas-view-model";

type Mark =
  | "bar"
  | "line"
  | "area"
  | "point"
  | "band"
  | "rect"
  | "rule"
  | "tick"
  | "text"
  | "symbol";
/** Time trends whose line or area follows the axes (spec rule 1). */
const TREND_PRESETS: ReadonlySet<string> = new Set(["line", "area", "step"]);
type Scalar = number | string;
type Point = number | [number, number];
type ChartRow = Record<string, Scalar | Point | null>;
interface Layer {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly axis: "left" | "right";
  readonly unit: string | null;
  /** How the layer's axis formats ticks (V1 unit-aware ticks). */
  readonly valueUnit?: ChartValueUnit;
  readonly mark: Mark;
  readonly dash?: string;
  readonly step?: boolean;
  /** Monotone curve through the points (interpolation "monotone"). */
  readonly smooth?: boolean;
  readonly overlay?: boolean;
  /** A category bar's previous period, read through its own layer's tooltip. */
  readonly referenceOf?: string;
  readonly dynamic?: ReadonlyMap<
    Scalar,
    {
      readonly color: string;
      readonly size: number;
      readonly opacity: number;
      readonly shape?: string;
    }
  >;
}
interface Plane {
  readonly layers: Layer[];
  readonly rows: ChartRow[];
  readonly labels: Map<Scalar, string>;
  readonly exact: Map<string, string>;
  readonly xField?: CanvasBoundField;
  readonly temporal?: boolean;
  readonly referenceLines?: readonly {
    value: number;
    axis: "left" | "right";
    color: string;
    label?: string;
  }[];
  readonly xTicks?: readonly Scalar[];
  readonly sharedDomain?: Readonly<
    Partial<Record<"x" | "left" | "right", [number, number]>>
  >;
  readonly reverse?: boolean;
  readonly stack?: "expand" | "wiggle" | "none";
  /**
   * Previous-period values of category bars by [x, layer]. `tick` bars carry
   * a gold tick at `mark`, measured like the bar: `below` and `mark` in the
   * bar's own units, `scale` turning its raw value into them.
   */
  readonly referenceMarks?: ReadonlyMap<string, ReferenceMark>;
  readonly axisOptions?: Readonly<
    Partial<
      Record<
        "x" | "left" | "right",
        {
          type: CanvasScaleKind;
          domain?: { min: number; max: number };
        }
      >
    >
  >;
}

interface ComparedBar {
  readonly id: Scalar;
  readonly layer: string;
  readonly value: number;
  readonly cell?: ReferenceCell;
}

interface ReferenceMark {
  readonly cell?: ReferenceCell;
  readonly color: string;
  readonly tick: boolean;
  readonly below: number;
  readonly mark: number;
  readonly scale: number;
}

const COMPARISON = resolveCanvasColor({
  kind: "semanticRole",
  role: "comparison",
});
/** Targets, medians and other reference lines: thin foreground, no series colour. */
const REFERENCE_LINE_COLOR = "var(--foreground)";
const DASHES = {
  solid: undefined,
  dash: CHART_COMPARISON_DASH,
  dot: "1 3",
  "dash-dot": "4 2 1 2",
};
function dataRole(props: CanvasPlotProps, role: string, index = 0) {
  return props.model.roles[role]?.[index];
}
function plotValue(
  field: CanvasBoundField | undefined,
  row: Parameters<typeof canvasFieldValue>[1],
) {
  return field
    ? (canvasNumber(canvasFieldValue(field, row), field.column)?.value ?? null)
    : null;
}
function xFieldFor(
  x: CanvasBoundField,
  value: CanvasBoundField,
  legacy: boolean,
) {
  if (value.dataset === x.dataset) return x;
  if (!legacy) return undefined;
  const alternate = value.dataset.columns.find(
    (column) =>
      column.type === x.column.type &&
      column.dimensionIdentity === x.column.dimensionIdentity &&
      column.role === "dimension",
  );
  return alternate
    ? {
        column: alternate,
        dataset: value.dataset,
        ref: { datasetId: value.dataset.id, fieldId: alternate.id },
      }
    : undefined;
}
function makeLayers(
  props: CanvasPlotProps,
  values: readonly CanvasBoundField[],
  mark: Mark,
): Layer[] | null {
  const roles = props.model.visual.overrides;
  const units = new Map<"left" | "right", string | null>();
  const layers: Layer[] = [];
  for (const [i, f] of values.entries()) {
    const override = roles.find(
      (item) =>
        item.ref.datasetId === f.ref.datasetId &&
        item.ref.fieldId === f.ref.fieldId,
    )?.style;
    const unit = f.column.unit;
    const axis =
      override?.axis ??
      (units.has("left") && units.get("left") !== unit ? "right" : "left");
    if (units.has(axis) && units.get(axis) !== unit) return null;
    units.set(axis, unit);
    const typed = datasetValue(f.ref.fieldId);
    const legacyPalette =
      props.model.legacy ||
      (props.model.visual.mode === "preset" &&
        props.model.visual.options.legacyPalette === true);
    const color = override?.color
      ? resolveCanvasColor(override.color)
      : legacyPalette
        ? canvasLegacySeriesColor(i, values.length, false, false)
        : values.length === 1
          ? resolveCanvasColor()
          : resolveCanvasColor(undefined, {
              scope: f.column.dimensionIdentity ?? f.dataset.id,
              key: [typed],
              order: { index: i, count: values.length },
            });
    layers.push({
      key: `series${i}`,
      // Migrated V1 cards name each series by its source, as V1 did.
      label:
        override?.label ??
        (props.model.legacy
          ? props.legacySourceLabels?.[f.ref.datasetId]
          : undefined) ??
        f.column.label,
      color,
      axis,
      unit,
      valueUnit: chartValueUnit(f.column),
      mark,
      dash: override?.lineStyle ? DASHES[override.lineStyle] : undefined,
    });
  }
  return layers;
}

/** One cell per distinct category, in first-seen order, for quick filters. */
export function uniqueCategoryCells(
  field: CanvasBoundField,
  limit = 8,
): DatasetValue[] {
  const cells = new Map<string, DatasetValue>();
  for (const row of field.dataset.rows) {
    if (cells.size >= limit) break;
    const cell = canvasFieldValue(field, row);
    const key = createDatasetKey([cell]);
    if (!cells.has(key)) cells.set(key, cell);
  }
  return [...cells.values()];
}

/** Maps a previous-period bucket onto the current period's bucket axis.
 * The window ends at "now", so its length is rarely a whole number of
 * buckets: shifting by the exact window offset would land between buckets
 * and drop every point. Shift by the nearest whole number of buckets, then
 * snap to the closest current bucket within half a bucket (calendar months
 * differ in length). */
function previousBucketAligner(
  keys: readonly Scalar[],
  offsetMs: number,
  referenceRows: number,
): (time: number) => number | null {
  const times = keys
    .filter((key): key is number => typeof key === "number")
    .sort((a, b) => a - b);
  let step = Infinity;
  for (let i = 1; i < times.length; i++)
    step = Math.min(step, times[i]! - times[i - 1]!);
  if (!Number.isFinite(step) || step <= 0)
    return () => (times.length === 1 && referenceRows === 1 ? times[0]! : null);
  const shift = Math.round(offsetMs / step) * step;
  const known = new Set(times);
  return (time) => {
    const target = time + shift;
    if (known.has(target)) return target;
    let best: number | null = null;
    let distance = step / 2;
    for (const candidate of times) {
      const gap = Math.abs(candidate - target);
      if (gap < distance) {
        best = candidate;
        distance = gap;
      }
    }
    return best;
  };
}

function xKey(cell: DatasetValue, isTime: boolean) {
  if (cell.kind !== "value") return null;
  return isTime
    ? typeof cell.value === "number" && Number.isFinite(cell.value)
      ? cell.value
      : null
    : createDatasetKey([cell]);
}

/**
 * Where each category bar's previous period lands. A lone bar reads it from
 * the gold bar beside it; grouped and stacked bars get a gold tick at the
 * previous value, or at the previous running total when stacked (as a share
 * of the previous total when the stack is a percent one).
 */
function categoryReferenceMarks(
  compared: readonly ComparedBar[],
  layers: readonly Layer[],
  mode: unknown,
): ReadonlyMap<string, ReferenceMark> | undefined {
  if (!compared.length) return undefined;
  const order = layers.filter((layer) => !layer.overlay).map(({ key }) => key);
  const stacked = mode === "stacked" || mode === "percent";
  const percent = mode === "percent";
  const byX = new Map<Scalar, ComparedBar[]>();
  for (const entry of compared)
    byX.set(entry.id, [...(byX.get(entry.id) ?? []), entry]);
  const out = new Map<string, ReferenceMark>();
  for (const [id, entries] of byX) {
    entries.sort((a, b) => order.indexOf(a.layer) - order.indexOf(b.layer));
    const total = entries.reduce((sum, { value }) => sum + value, 0);
    const priorTotal = entries.reduce(
      (sum, { cell }) => sum + (cell?.value ?? 0),
      0,
    );
    if (percent && !(total > 0 && priorTotal > 0)) continue;
    let below = 0,
      prior = 0;
    for (const [index, entry] of entries.entries()) {
      prior += entry.cell?.value ?? 0;
      // A percent stack always tops out at 100%: its last tick says nothing.
      const last = percent && index === entries.length - 1;
      out.set(JSON.stringify([id, entry.layer]), {
        cell: entry.cell,
        color: canvasComparisonColor(order.indexOf(entry.layer), order.length),
        tick: mode !== "single" && entry.cell !== undefined && !last,
        below: stacked ? (percent ? below / total : below) : 0,
        mark: stacked
          ? percent
            ? prior / priorTotal
            : prior
          : (entry.cell?.value ?? 0),
        scale: percent ? 1 / total : 1,
      });
      below += entry.value;
    }
  }
  return out.size ? out : undefined;
}

/** A bar that also carries a gold tick at its previous period. */
function tickedBar(marks: ReadonlyMap<string, ReferenceMark>, layer: string) {
  return function TickedBar(raw: unknown) {
    const shape = raw as {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      payload?: Record<string, unknown>;
    };
    const { x = 0, y = 0, width = 0, height = 0, payload } = shape;
    const original = payload?.__canvasOriginalX;
    const value = payload?.[layer];
    const entry =
      typeof original === "number" || typeof original === "string"
        ? marks.get(JSON.stringify([original, layer]))
        : undefined;
    const size = typeof value === "number" ? value * (entry?.scale ?? 1) : 0;
    if (!entry?.tick || !(size > 0) || !(height > 0))
      return <Rectangle {...(raw as object)} />;
    const unit = height / size;
    const at = y + height + entry.below * unit - entry.mark * unit;
    return (
      <g>
        <Rectangle {...(raw as object)} />
        <line
          x1={x - 2}
          x2={x + width + 2}
          y1={at}
          y2={at}
          stroke={entry.color}
          strokeWidth={CHART_STROKE_WIDTH}
          strokeLinecap="round"
        />
      </g>
    );
  };
}

function presetPlane(props: CanvasPlotProps): Plane | null {
  const { model } = props;
  if (model.visual.mode !== "preset") return null;
  const { options } = model.visual;
  const preset = model.presetId;
  const isTime = preset !== "category-bar";
  const x = dataRole(props, isTime ? "time" : "category");
  if (!x) return null;
  const mark: Mark =
    preset === "time-bar" || preset === "category-bar"
      ? "bar"
      : preset === "area" || preset === "streamgraph"
        ? "area"
        : "line";
  const values = model.roles[preset === "bump" ? "rank" : "value"] ?? [];
  const series = dataRole(props, "series");
  const allRows = new Map<Scalar, ChartRow>();
  const labels = new Map<Scalar, string>();
  const exact = new Map<string, string>();
  const layers: Layer[] = [];
  const compared: ComparedBar[] = [];
  const set = (key: Scalar, column: string, value: Point | null) => {
    const item = allRows.get(key) ?? { x: key };
    if (Object.hasOwn(item, column)) return false;
    item[column] = value;
    allRows.set(key, item);
    return true;
  };
  const setLabel = (
    key: Scalar,
    cell: DatasetValue,
    row: Parameters<typeof canvasFieldValue>[1],
  ) => {
    const label = row?.values.label;
    const text =
      label?.kind === "value" && typeof label.value === "string"
        ? label.value
        : formatCanvasCell(cell, props.locale, x.column);
    labels.set(key, text);
  };
  if (preset === "range-band") {
    const lower = dataRole(props, "lower"),
      upper = dataRole(props, "upper"),
      center = dataRole(props, "center");
    if (
      !lower ||
      !upper ||
      lower.column.unit !== upper.column.unit ||
      (center && center.column.unit !== upper.column.unit) ||
      !sameCanvasDataset([x, lower, upper, center])
    )
      return null;
    const band = makeLayers(props, [lower], "band")?.[0];
    if (!band) return null;
    // A name the user gave a field in the editor wins, as it does on the
    // other series.
    const name = (field: CanvasBoundField) =>
      canvasFieldOverride(field, props.model.visual)?.label ??
      field.column.label;
    layers.push({
      ...band,
      label: `${name(lower)} – ${name(upper)}`,
    });
    if (center)
      layers.push({
        key: "center",
        label: name(center),
        color: resolveCanvasColor(),
        axis: "left",
        unit: center.column.unit,
        valueUnit: chartValueUnit(center.column),
        mark: "line",
      });
    for (const row of x.dataset.rows) {
      const time = canvasFieldValue(x, row),
        id = xKey(time, true);
      if (id == null) continue;
      setLabel(id, time, row);
      const lo = plotValue(lower, row),
        hi = plotValue(upper, row);
      if (lo != null && hi != null && lo > hi) return null;
      if (!set(id, band.key, lo != null && hi != null ? [lo, hi] : null))
        return null;
      if (lo != null && hi != null)
        exact.set(
          JSON.stringify([id, band.key]),
          `${formatCanvasFieldCell(canvasFieldValue(lower, row), props.locale, lower, props.model.visual)} – ${formatCanvasFieldCell(canvasFieldValue(upper, row), props.locale, upper, props.model.visual)}`,
        );
      if (center) {
        set(id, "center", plotValue(center, row));
        exact.set(
          JSON.stringify([id, "center"]),
          formatCanvasFieldCell(
            canvasFieldValue(center, row),
            props.locale,
            center,
            props.model.visual,
          ),
        );
      }
    }
  } else {
    const seed = makeLayers(props, values, mark);
    if (!seed) return null;
    const enforceStack =
      preset === "streamgraph" ||
      options.stack === "percent" ||
      options.stack === "stacked" ||
      options.stack === "stream";
    if (
      enforceStack &&
      (!series ||
        values.length !== 1 ||
        !values[0] ||
        !hasCanvasCompletePartition(values[0]))
    )
      return null;
    if (
      enforceStack &&
      (!values.length ||
        values.some((field) => field.column.additivity !== "additive") ||
        values.some(
          (field) =>
            field.dataset.metadata.completeness !== "complete" ||
            field.dataset.metadata.truncated,
        ) ||
        values.some((field) => field.column.unit !== values[0]?.column.unit))
    )
      return null;
    const seriesAppearance = canvasCategoryPalette(
      series?.column.dimensionIdentity ?? series?.column.id ?? "canvas-series",
      series
        ? values.flatMap((v) =>
            v.dataset.rows.map((row) => [canvasFieldValue(series, row)]),
          )
        : [],
    );
    for (const [idx, v] of values.entries()) {
      const base = seed[idx];
      const domain = xFieldFor(x, v, model.legacy ?? false);
      if (!base || !domain || (series && series.dataset !== v.dataset))
        return null;
      // Category bars keep their row keys in the reference window.
      const prior = isTime ? null : referenceByRow(props, v);
      const named = new Map<string, Layer>();
      if (!series)
        layers.push({
          ...base,
          mark: preset === "combo" && idx === 0 ? "bar" : base.mark,
          step: preset === "step" || options.interpolation === "step",
          smooth: options.interpolation === "monotone",
        });
      for (const row of v.dataset.rows) {
        const time = canvasFieldValue(domain, row),
          id = xKey(time, isTime);
        if (id == null) continue;
        setLabel(id, time, row);
        let layer = base;
        if (series) {
          const group = canvasFieldValue(series, row);
          const key = createDatasetKey([group]);
          const previous = named.get(key);
          if (previous) layer = previous;
          else {
            if (layers.length >= 8) return null;
            const appearance = seriesAppearance([group]);
            layer = {
              ...base,
              key: `${base.key}-${named.size}`,
              label: formatCanvasCell(group, props.locale, series.column),
              color: appearance.color,
              // V1 draws every series solid: a dash means comparison only.
              step: preset === "step" || options.interpolation === "step",
              smooth: options.interpolation === "monotone",
            };
            named.set(key, layer);
            layers.push(layer);
          }
        }
        const value = plotValue(v, row);
        if (enforceStack && value != null && value < 0) return null;
        if (!set(id, layer.key, value)) return null;
        if (prior)
          compared.push({
            id,
            layer: layer.key,
            value: typeof value === "number" ? value : 0,
            cell: prior.get(createDatasetKey(row.key)),
          });
        exact.set(
          JSON.stringify([id, layer.key]),
          formatCanvasFieldCell(
            canvasFieldValue(v, row),
            props.locale,
            v,
            props.model.visual,
          ),
        );
      }
      // A lone category bar gains a gold bar beside it for the previous period.
      if (prior && !series) {
        const key = `ref${idx}`;
        const color =
          values.length > 1
            ? canvasComparisonColor(idx, values.length)
            : COMPARISON;
        for (const entry of compared) {
          if (entry.layer !== base.key || !entry.cell) continue;
          set(entry.id, key, entry.cell.value);
          exact.set(JSON.stringify([entry.id, key]), entry.cell.text);
        }
        layers.push({
          ...base,
          key,
          mark: "bar",
          overlay: true,
          referenceOf: base.key,
          color,
          label: `${base.label} · −`,
        });
      }
      const ref = model.referenceRoles.value?.[idx];
      if (!series && isTime && ref) {
        const oldX = xFieldFor(x, ref, true);
        const prev = ref.dataset.metadata.window,
          current = v.dataset.metadata.window;
        const sameDuration =
          prev &&
          current &&
          prev.timeZone === current.timeZone &&
          prev.toMs - prev.fromMs === current.toMs - current.fromMs;
        // Do not shift when the period/time-zone cannot prove a shared bucket axis.
        if (oldX && (sameDuration || model.legacy)) {
          const key = `ref${idx}`;
          let populated = false;
          const toCurrentBucket =
            sameDuration && current && prev
              ? previousBucketAligner(
                  [...allRows.keys()],
                  current.fromMs - prev.fromMs,
                  ref.dataset.rows.length,
                )
              : null;
          for (const [i, row] of ref.dataset.rows.entries()) {
            const time = canvasFieldValue(oldX, row);
            const next =
              toCurrentBucket &&
              time.kind === "value" &&
              typeof time.value === "number"
                ? toCurrentBucket(time.value)
                : model.legacy
                  ? xKey(canvasFieldValue(domain, v.dataset.rows[i]), true)
                  : null;
            if (next == null || typeof next !== "number" || !allRows.has(next))
              continue;
            if (!set(next, key, plotValue(ref, row))) return null;
            populated = true;
            exact.set(
              JSON.stringify([next, key]),
              formatCanvasFieldCell(
                canvasFieldValue(ref, row),
                props.locale,
                ref,
                props.model.visual,
              ),
            );
          }
          if (populated)
            layers.push({
              ...base,
              key,
              mark: "line",
              overlay: true,
              dash: CHART_COMPARISON_DASH,
              color:
                values.length > 1
                  ? canvasComparisonColor(idx, values.length)
                  : COMPARISON,
              label: `${base.label} · −`,
            });
        }
      }
    }
  }
  const referenceMarks = categoryReferenceMarks(
    compared,
    layers,
    series ? options.stack : "single",
  );
  const rows = [...allRows.values()];
  if (isTime) rows.sort((a, b) => Number(a.x) - Number(b.x));
  const limited =
    options.displayLimit && !props.focus
      ? rows.slice(0, options.displayLimit)
      : rows;
  return {
    layers,
    rows: limited,
    labels,
    exact,
    temporal: isTime,
    xField: x,
    referenceMarks,
    reverse: preset === "bump",
    stack:
      preset === "streamgraph" || options.stack === "stream"
        ? "wiggle"
        : options.stack === "percent"
          ? "expand"
          : options.stack === "stacked"
            ? "none"
            : undefined,
  };
}

export function specPlane(
  props: CanvasPlotProps,
  facet?: DatasetValue,
): Plane | null {
  const { visual, datasets } = props.model;
  if (visual.mode !== "spec" || props.model.issues.length) return null;
  const rows = new Map<Scalar, ChartRow>();
  const labels = new Map<Scalar, string>();
  const exact = new Map<string, string>();
  const layers: Layer[] = [];
  const referenceLines: NonNullable<Plane["referenceLines"]>[number][] = [];
  const axisOptions: Partial<
    Record<
      "x" | "left" | "right",
      {
        type: CanvasScaleKind;
        domain?: { min: number; max: number };
      }
    >
  > = {};
  // Explicit series slots colour the whole card from one palette: green
  // while the card's slots fit in it, the gradient once they do not.
  const slotCount = visual.layers.reduce(
    (count, layer) =>
      !layer.reference && layer.color?.kind === "seriesSlot"
        ? Math.max(count, layer.color.slot + 1)
        : count,
    0,
  );
  const layerColor = (color: (typeof visual.layers)[number]["color"]) =>
    color?.kind === "seriesSlot"
      ? canvasSlotColor(color.slot, slotCount)
      : resolveCanvasColor(color);
  for (const scale of visual.scales) {
    if (scale.axis === "size" || scale.axis === "color") continue;
    axisOptions[scale.axis] = {
      type: scale.type,
      domain: scale.domain,
    };
  }
  let xField: CanvasBoundField | undefined;
  let temporal = false,
    continuous = false;
  for (const layer of visual.layers) {
    if (layer.reference) {
      if (layer.mark !== "rule" && layer.mark !== "text") return null;
      referenceLines.push({
        axis: layer.axis,
        value: layer.reference.value,
        // Reference lines are not data: a thin foreground line, unless the
        // author marked it as a good / warn / bad threshold.
        color:
          layer.color?.kind === "semanticRole" &&
          layer.color.role.startsWith("threshold-")
            ? resolveCanvasColor(layer.color)
            : REFERENCE_LINE_COLOR,
        label: layer.reference.label,
      });
      continue;
    }
    if (!isCanvasCartesianMark(layer.mark)) return null;
    const x = layer.channels.x && boundCanvasField(datasets, layer.channels.x);
    const y = layer.channels.y && boundCanvasField(datasets, layer.channels.y);
    const second =
      layer.channels.y2 && boundCanvasField(datasets, layer.channels.y2);
    if (!x || !y) return null;
    xField = x;
    temporal = x.column.type === "instant";
    continuous =
      temporal ||
      (["integer", "number", "decimal"].includes(x.column.type) &&
        !["band", "point", "ordinal"].includes(axisOptions.x?.type ?? ""));
    const split =
      visual.composition.kind === "facet"
        ? boundCanvasField(datasets, visual.composition.by)
        : undefined;

    const fieldLabel =
      layer.channels.label && boundCanvasField(datasets, layer.channels.label);
    const fieldTooltip =
      layer.channels.tooltip &&
      boundCanvasField(datasets, layer.channels.tooltip);
    const paintRefs = [
      layer.channels.color,
      layer.channels.fill,
      layer.channels.stroke,
    ].filter((ref) => Boolean(ref));
    const paint = paintRefs[0]
      ? boundCanvasField(datasets, paintRefs[0])
      : undefined;
    const size =
      layer.channels.size && boundCanvasField(datasets, layer.channels.size);
    const opacity =
      layer.channels.opacity &&
      boundCanvasField(datasets, layer.channels.opacity);
    const shape =
      layer.channels.shape && boundCanvasField(datasets, layer.channels.shape);
    const complete =
      x.dataset.metadata.completeness === "complete" &&
      x.dataset.metadata.precision === "exact" &&
      !x.dataset.metadata.truncated &&
      !x.dataset.metadata.cursor;
    const paintCfg = visual.scales.find(({ axis }) => axis === "color");
    const sizeCfg = visual.scales.find(({ axis }) => axis === "size");
    const paintNumbers = paint
      ? x.dataset.rows.map((row) => plotValue(paint, row))
      : [];
    const categoricalType =
      !!paint && ["string", "boolean", "interval"].includes(paint.column.type);
    const paintIsCategorical = Boolean(
      paint &&
      (categoricalType ||
        ["ordinal", "band", "point"].includes(paintCfg?.type ?? "") ||
        (!paintCfg && paint.column.role === "dimension")),
    );
    if (
      paintCfg &&
      paintIsCategorical &&
      !["ordinal", "band", "point"].includes(paintCfg.type)
    )
      return null;
    const colorScale =
      paint && !paintIsCategorical
        ? canvasEncodingScale(
            paintCfg,
            paintNumbers.filter((n): n is number => n !== null),
            complete && paintNumbers.every((v) => v !== null),
          )
        : null;
    if (paint && !paintIsCategorical && !colorScale) return null;
    const sizes = size ? x.dataset.rows.map((row) => plotValue(size, row)) : [];
    if (sizes.some((n) => n !== null && n < 0)) return null;
    const validSizes = sizes.filter((v): v is number => v !== null);
    const maxSize = validSizes.reduce((high, n) => Math.max(high, n), 0);
    const sizeScale =
      size && sizeCfg
        ? canvasEncodingScale(
            sizeCfg,
            validSizes,
            complete && validSizes.length === sizes.length,
          )
        : null;
    if (size && sizeCfg && !sizeScale) return null;
    const dynamic = new Map<
      Scalar,
      { color: string; size: number; opacity: number; shape?: string }
    >();
    const paintAppearance = canvasCategoryPalette(
      paint?.column.dimensionIdentity ?? "canvas-color",
      paint && paintIsCategorical
        ? x.dataset.rows.map((row) => [canvasFieldValue(paint, row)])
        : [],
    );

    layers.push({
      key: layer.id,
      label: y.column.label,
      color: layerColor(layer.color),
      axis: layer.axis,
      unit: y.column.unit,
      valueUnit: chartValueUnit(y.column),
      mark: layer.mark,
      dynamic: paint || size || shape || opacity ? dynamic : undefined,
    });
    for (const row of x.dataset.rows) {
      if (
        split &&
        facet &&
        createDatasetKey([canvasFieldValue(split, row)]) !==
          createDatasetKey([facet])
      )
        continue;
      const xCell = canvasFieldValue(x, row);
      const id = continuous ? plotValue(x, row) : xKey(xCell, false);
      if (id == null) continue;
      const record = rows.get(id) ?? { x: id };
      if (Object.hasOwn(record, layer.id)) return null;
      const lo = plotValue(y, row),
        hi = plotValue(second, row);
      if (second && lo !== null && hi !== null && lo > hi) return null;
      const pairedMark = layer.mark === "band" || layer.mark === "rect";
      if (pairedMark && !second) return null;
      record[layer.id] = pairedMark
        ? lo !== null && hi !== null
          ? [lo, hi]
          : null
        : lo;
      rows.set(id, record);
      if (paint || size || shape || opacity) {
        const value = paint ? canvasFieldValue(paint, row) : null;
        const appearance =
          value && paintIsCategorical ? paintAppearance([value]) : null;
        const numeric = paint ? plotValue(paint, row) : null;
        const fraction =
          numeric !== null && colorScale ? colorScale(numeric) : null;
        const radiusValue = size ? plotValue(size, row) : null;
        const radius = size
          ? radiusValue !== null && radiusValue > 0
            ? sizeScale
              ? (sizeScale(radiusValue) ?? 0)
              : maxSize
                ? radiusValue / maxSize
                : 0
            : 0
          : 0.09;
        const shapeValue = shape ? canvasFieldValue(shape, row) : null;
        const glyph =
          shapeValue?.kind === "value" &&
          typeof shapeValue.value === "string" &&
          ["circle", "square", "triangle", "diamond"].includes(shapeValue.value)
            ? shapeValue.value
            : appearance?.pointShape;
        const rawOpacity = opacity ? plotValue(opacity, row) : 1;
        const alpha =
          rawOpacity !== null ? Math.min(1, Math.max(0, rawOpacity)) : 1;
        dynamic.set(id, {
          color:
            appearance?.color ??
            (fraction !== null
              ? canvasContinuousColor(fraction)
              : layerColor(layer.color)),
          size: radius,
          opacity: alpha,
          shape: glyph,
        });
      }
      labels.set(id, formatCanvasCell(xCell, props.locale, x.column));
      exact.set(
        JSON.stringify([id, layer.id]),
        [
          formatCanvasFieldCell(
            canvasFieldValue(y, row),
            props.locale,
            y,
            props.model.visual,
          ),
          fieldLabel
            ? formatCanvasFieldCell(
                canvasFieldValue(fieldLabel, row),
                props.locale,
                fieldLabel,
                props.model.visual,
              )
            : null,
          fieldTooltip
            ? formatCanvasFieldCell(
                canvasFieldValue(fieldTooltip, row),
                props.locale,
                fieldTooltip,
                props.model.visual,
              )
            : null,
        ]
          .filter(Boolean)
          .join(" / "),
      );
    }
  }
  const sequence = [...rows.values()];
  if (continuous) sequence.sort((a, b) => Number(a.x) - Number(b.x));
  return {
    rows: sequence,
    layers,
    labels,
    exact,
    temporal,
    xField,
    axisOptions,
    referenceLines,
    ...(continuous
      ? {
          xTicks: sequence.flatMap((r) =>
            typeof r.x === "number" ? [r.x] : [],
          ),
        }
      : {}),
  };
}

function AxisChart({
  plane,
  props,
}: {
  readonly plane: Plane;
  readonly props: CanvasPlotProps;
}) {
  const id = useId();
  const animation = useChartAnimation();
  const xScale = plane.axisOptions?.x?.type;
  const hasProjection = (type: CanvasScaleKind | undefined) =>
    type === "log" || type === "symlog" || type === "sqrt";
  const { rows, layers } = plane;
  const leftScale = plane.axisOptions?.left?.type;
  const rightScale = plane.axisOptions?.right?.type;
  const axes = { left: leftScale, right: rightScale };
  // Recharts resets its travellers when its data array changes reference.
  // The projected rows belong to the plane, not to legend or brush UI state.
  const projection = useMemo(() => {
    let invalid = false;
    const rawX = new Map<Scalar, Scalar>();
    const project = (scale: CanvasScaleKind | undefined, value: number) => {
      const result = projectCanvasCoordinate(scale, value);
      if (result === null) invalid = true;
      return result ?? 0;
    };
    const chartRows = rows.map((row) => {
      const xOriginal = row.x as Scalar;
      const x =
        typeof xOriginal === "number" ? project(xScale, xOriginal) : xOriginal;
      if (rawX.has(x) && rawX.get(x) !== xOriginal) invalid = true;
      rawX.set(x, xOriginal);
      const result: ChartRow = { ...row, x, __canvasOriginalX: xOriginal };
      for (const { key, axis } of layers) {
        const val = row[key];
        const scale = axis === "left" ? leftScale : rightScale;
        if (scale !== "log" && scale !== "symlog" && scale !== "sqrt") continue;
        if (typeof val === "number") result[key] = project(scale, val);
        else if (Array.isArray(val))
          result[key] = [project(scale, val[0]), project(scale, val[1])];
      }
      return result;
    });
    return { chartRows, rawX, invalid };
  }, [rows, layers, xScale, leftScale, rightScale]);
  const { chartRows, rawX } = projection;
  let invalid = projection.invalid;
  const project = (scale: CanvasScaleKind | undefined, value: number) => {
    const result = projectCanvasCoordinate(scale, value);
    if (result === null) invalid = true;
    return result ?? 0;
  };
  // Ticks read in the unit of the axis' first layer (all layers on one axis
  // share a unit), like the V1 cards: "1分33秒", "47.2%", "1.20 s".
  const axisUnit = (axis: "left" | "right" | "x"): ChartValueUnit => {
    if (axis === "x") return "number";
    if (plane.stack === "expand") return "ratio";
    // Ranks may tie at half positions: show them as they are.
    if (plane.reverse) return "number";
    return layers.find((layer) => layer.axis === axis)?.valueUnit ?? "number";
  };
  const formatTick = (v: unknown, axis: "left" | "right" | "x") => {
    const scale = axis === "x" ? xScale : axes[axis];
    const raw =
      typeof v === "number" ? unprojectCanvasCoordinate(scale, v) : null;
    if (raw === null) return String(v);
    const unit = axisUnit(axis);
    const durationScale =
      axis !== "x" && (unit === "duration" || unit === "latency")
        ? chartDurationScale(
            layers.find((layer) => layer.axis === axis)?.unit ?? null,
          )
        : 1;
    return formatChartTick(props.locale, unit, raw * durationScale);
  };

  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const choice = props.onSelect;
  const [pendingBrush, setBrush] = useState<{
    readonly data: readonly ChartRow[];
    readonly indices: readonly [number, number];
  } | null>(null);
  // Never apply indices selected against a different dataset or projection.
  const brush = pendingBrush?.data === chartRows ? pendingBrush.indices : null;
  const canRange = Boolean(
    choice &&
    props.model.visual.mode === "spec" &&
    props.model.visual.interaction.selection === "range" &&
    plane.xField?.column.type === "instant" &&
    plane.xField.column.dimensionIdentity &&
    plane.rows.length > 1,
  );
  const rangeLabel = canvasCopy(props.locale, "applyRange");
  const isContinuous = Boolean(plane.temporal || plane.xTicks);
  const timeZone = plane.xField?.dataset.metadata.window?.timeZone ?? "UTC";
  const grain = plane.xField?.dataset.metadata.grain;
  // V1 dates: "12月14日", with the time for hourly and minute buckets.
  const tickFormat = (v: Scalar) =>
    plane.temporal && typeof v === "number"
      ? (grain === "hour" || grain === "minute" ? shortDateTime : shortDate)(
          props.locale,
          v,
          timeZone,
        ) || String(v)
      : (plane.labels.get(v) ?? String(v));
  const projectedXTick = (v: Scalar) => {
    const known = rawX.get(v);
    if (known !== undefined) return tickFormat(known);
    return typeof v === "number" && hasProjection(xScale)
      ? formatTick(v, "x")
      : tickFormat(v);
  };
  const config = Object.fromEntries(
    plane.layers.map((l) => [l.key, { label: l.label, color: l.color }]),
  );
  const visible = plane.stack
    ? plane.layers
    : plane.layers.filter(({ key }) => !hidden.has(key));
  // A category bar's gold twin speaks through its own bar's tooltip rows.
  const referenceLayers = new Set(
    plane.layers.flatMap((l) => (l.referenceOf ? [l.key] : [])),
  );
  const referenceLabels = chartReferenceLabels(props.messages);
  const valueField = props.model.roles.value?.[0];
  const polarity = valueField
    ? canvasMetricPolarity(
        valueField,
        props.model.visual,
        props.model.legacy ?? false,
      )
    : "neutral";
  const left =
    visible.some(({ axis }) => axis === "left") ||
    plane.referenceLines?.some(({ axis }) => axis === "left");
  const right =
    visible.some(({ axis }) => axis === "right") ||
    plane.referenceLines?.some(({ axis }) => axis === "right");
  const shouldLegend =
    props.model.visual.mode === "preset"
      ? props.model.visual.options.legend !== "hide"
      : true;
  const xDomain = plane.axisOptions?.x?.domain;
  const hasSignedBars =
    visible.some(({ mark }) => mark === "bar") &&
    plane.rows.some((r) =>
      visible.some((l) => typeof r[l.key] === "number" && Number(r[l.key]) < 0),
    );
  const domainFor = (
    axis: "left" | "right",
  ): [number | string, number | string] => {
    const shared = plane.sharedDomain?.[axis];
    const custom = plane.axisOptions?.[axis]?.domain;
    if (custom)
      return [project(axes[axis], custom.min), project(axes[axis], custom.max)];
    if (plane.stack === "expand") return [0, 1];
    if (shared)
      return [project(axes[axis], shared[0]), project(axes[axis], shared[1])];
    if (visible.some((l) => l.axis === axis && l.mark === "bar"))
      return [hasSignedBars ? "dataMin" : 0, "auto"];
    if (plane.stack === "none") return [0, "auto"];
    // Ranks: whole positions from the best to the last observed.
    if (plane.reverse) return ["dataMin", "dataMax"];
    // V1 domains for preset trends: counts from zero, other units fitted.
    if (
      props.model.visual.mode === "preset" &&
      !plane.stack &&
      !plane.reverse &&
      !hasProjection(axes[axis])
    ) {
      const values = plane.rows.flatMap((row) =>
        visible
          .filter((layer) => layer.axis === axis)
          .flatMap((layer) => {
            const value = row[layer.key];
            return typeof value === "number"
              ? [value]
              : Array.isArray(value)
                ? value
                : [];
          }),
      );
      if (values.length) {
        const fitted = chartFitDomain(values, axisUnit(axis));
        return props.model.visual.options.zeroBaseline
          ? chartZeroBaseline(fitted)
          : fitted;
      }
    }
    return ["auto", "auto"];
  };
  const leftDomain = domainFor("left"),
    rightDomain = domainFor("right");
  const shownX = xDomain
    ? ([project(xScale, xDomain.min), project(xScale, xDomain.max)] as [
        number,
        number,
      ])
    : (plane.sharedDomain?.x?.map((v) => project(xScale, v)) as
        [number, number] | undefined);
  const references = (plane.referenceLines ?? []).map((r) => ({
    ...r,
    projected: project(axes[r.axis], r.value),
  }));
  const showTooltip =
    props.model.visual.mode === "preset" ||
    props.model.visual.interaction.hover;
  // Value labels are opt-in; "auto" keeps the clean V1 look.
  const valueLabels =
    props.model.visual.mode === "preset" &&
    props.model.visual.options.labels === "always";
  const curve = (l: Layer) =>
    l.step ? "stepAfter" : l.smooth ? "monotone" : "linear";
  const labelsFor = (l: Layer, inside: boolean) =>
    valueLabels && !l.overlay && l.mark !== "band" ? (
      <LabelList
        dataKey={l.key}
        position={inside ? "center" : "top"}
        fill={inside ? "var(--background)" : CHART_TICK.fill}
        fontSize={CHART_TICK.fontSize}
        formatter={(v: unknown) =>
          typeof v === "number" ? formatTick(v, l.axis) : ""
        }
      />
    ) : null;
  // V1 rule: axes and grid only on big cards; authored specs keep theirs.
  const showAxes =
    props.model.visual.mode === "spec" ||
    chartShowsAxes(props.size, props.focus);
  // A line or area trend follows the axes, not its preset: an area run to
  // the card's edges without them, lines with them. Stacks keep theirs.
  const trend =
    props.model.visual.mode === "preset" &&
    TREND_PRESETS.has(props.model.presetId ?? "") &&
    !plane.stack;
  const trendMark = trend
    ? chartTrendMark(
        showAxes,
        plane.layers.filter(
          (l) => !l.overlay && (l.mark === "line" || l.mark === "area"),
        ).length,
      )
    : null;
  const markOf = (l: Layer): Mark =>
    trendMark && !l.overlay && (l.mark === "line" || l.mark === "area")
      ? trendMark
      : l.mark;
  const flush = trend && !showAxes;
  const legendShown = shouldLegend && plane.layers.length > 1;
  const colorOf = new Map(
    plane.layers.map((layer) => [layer.key, layer.color]),
  );
  const gradientScope = chartGradientId(id, "fill");
  const filled = visible.filter((l) => {
    const mark = markOf(l);
    return mark === "area" || mark === "band";
  });
  const density = props.density ?? "standard";
  const focus = props.focus ?? false;
  if (invalid)
    return (
      <p role="status" className="px-4 text-xs text-muted-foreground">
        {props.messages.customDashboards.card.unsupported}
      </p>
    );
  return (
    <div
      className={`flex min-h-0 flex-1 flex-col ${
        flush ? (legendShown ? "pb-3" : "") : "px-2 pb-3"
      }`}
    >
      <ChartContainer
        config={config}
        className="aspect-auto min-h-0 w-full min-w-0 flex-1"
      >
        <ComposedChart
          data={chartRows}
          margin={
            flush
              ? CHART_FLUSH_MARGIN
              : { ...CHART_MARGIN, left: showAxes ? 0 : 12 }
          }
          stackOffset={plane.stack}
        >
          {filled.length
            ? chartGradientDefs(
                filled.map((layer) => ({
                  id: chartGradientId(gradientScope, layer.key),
                  color: layer.color,
                })),
                filled.filter((layer) => !layer.overlay).length,
                Boolean(plane.stack),
              )
            : null}
          {/* Recharts finds axes by element type: no fragments here. */}
          {showAxes ? <CartesianGrid {...CHART_GRID} /> : null}
          <XAxis
            dataKey="x"
            type={isContinuous ? "number" : "category"}
            scale={
              isContinuous ? "linear" : xScale === "point" ? "point" : "band"
            }
            domain={
              shownX ?? (isContinuous ? ["dataMin", "dataMax"] : undefined)
            }
            hide={!showAxes}
            // Keep the first and last bar of a time axis inside the plot.
            padding={
              isContinuous && !shownX && visible.some((l) => l.mark === "bar")
                ? "gap"
                : undefined
            }
            tickFormatter={projectedXTick}
            tick={CHART_TICK}
            tickLine={false}
            axisLine={false}
            minTickGap={density === "compact" ? 38 : CHART_MIN_TICK_GAP}
          />
          {left ? (
            <YAxis
              yAxisId="left"
              hide={!showAxes}
              domain={leftDomain}
              tickFormatter={(v: unknown) => formatTick(v, "left")}
              allowDecimals={axisUnit("left") !== "count"}
              reversed={plane.reverse}
              tick={CHART_TICK}
              tickLine={false}
              axisLine={false}
              width={CHART_Y_AXIS_WIDTH}
              scale="linear"
            />
          ) : null}
          {right ? (
            <YAxis
              yAxisId="right"
              orientation="right"
              hide={!showAxes}
              domain={rightDomain}
              tickFormatter={(v: unknown) => formatTick(v, "right")}
              allowDecimals={axisUnit("right") !== "count"}
              tick={CHART_TICK}
              tickLine={false}
              axisLine={false}
              width={CHART_Y_AXIS_WIDTH}
              scale="linear"
            />
          ) : null}
          {references.map((r, i) => (
            <ReferenceLine
              key={i}
              yAxisId={r.axis}
              y={r.projected}
              stroke={r.color}
              strokeWidth={1}
              label={{
                value: r.label,
                position: "insideTopRight",
                fontSize: 11,
                fill: "var(--muted-foreground)",
              }}
            />
          ))}
          {showTooltip ? (
            <ChartTooltip
              cursor={false}
              content={({ active, payload, label }) =>
                active && payload?.length ? (
                  <ChartTooltipBox
                    title={projectedXTick(label as Scalar)}
                    rows={payload.flatMap((item) => {
                      const key = String(item.dataKey);
                      if (
                        item.value == null ||
                        hidden.has(key) ||
                        referenceLayers.has(key)
                      )
                        return [];
                      const at = JSON.stringify([
                        rawX.get(label as Scalar) ?? label,
                        key,
                      ]);
                      const prior = plane.referenceMarks?.get(at);
                      const current = (
                        item.payload as Record<string, unknown> | undefined
                      )?.[key];
                      return [
                        {
                          key,
                          label: config[key]?.label ?? key,
                          color: colorOf.get(key) ?? String(item.color),
                          value: plane.exact.get(at) ?? String(item.value),
                        },
                        ...(prior && typeof current === "number"
                          ? chartReferenceRows(
                              key,
                              current,
                              prior.cell?.value,
                              () => prior.cell?.text ?? "",
                              referenceLabels,
                              prior.color,
                              polarity,
                            )
                          : []),
                      ];
                    })}
                  />
                ) : null
              }
            />
          ) : null}
          {canRange ? (
            <Brush
              dataKey="x"
              startIndex={brush?.[0]}
              endIndex={brush?.[1]}
              height={20}
              stroke={resolveCanvasColor()}
              fill="var(--card)"
              tickFormatter={tickFormat}
              onChange={({ startIndex, endIndex }) => {
                if (
                  typeof startIndex === "number" &&
                  typeof endIndex === "number"
                )
                  setBrush((prev) =>
                    prev?.data === chartRows &&
                    prev.indices[0] === startIndex &&
                    prev.indices[1] === endIndex
                      ? prev
                      : { data: chartRows, indices: [startIndex, endIndex] },
                  );
              }}
            />
          ) : null}
          {visible.map((l) => {
            const alpha = hidden.has(l.key) ? 0 : 1;
            const key = l.key,
              graphicId = `${id}-${key}`;
            const stack =
              plane.stack && !l.overlay ? `stack-${l.axis}` : undefined;
            if (l.mark === "bar" || l.mark === "rect")
              return (
                <Bar
                  key={key}
                  id={graphicId}
                  yAxisId={l.axis}
                  dataKey={key}
                  fill={l.color}
                  opacity={alpha}
                  stackId={stack}
                  maxBarSize={CHART_MAX_BAR_SIZE}
                  shape={
                    plane.referenceMarks && !l.overlay
                      ? tickedBar(plane.referenceMarks, key)
                      : undefined
                  }
                  {...animation}
                >
                  {labelsFor(l, Boolean(stack))}
                  {l.dynamic
                    ? plane.rows.map((row, i) => {
                        const style = l.dynamic?.get(row.x as Scalar);
                        return (
                          <Cell
                            key={i}
                            fill={style?.color ?? l.color}
                            fillOpacity={style?.opacity ?? 1}
                          />
                        );
                      })
                    : null}
                </Bar>
              );
            if (markOf(l) === "area" || l.mark === "band")
              return (
                <Area
                  key={key}
                  id={graphicId}
                  yAxisId={l.axis}
                  dataKey={key}
                  stroke={l.color}
                  strokeWidth={CHART_STROKE_WIDTH}
                  // A band's edges are context; its centre line carries it.
                  strokeOpacity={l.mark === "band" ? 0.4 : undefined}
                  fill={`url(#${chartGradientId(gradientScope, key)})`}
                  opacity={alpha}
                  stackId={stack}
                  strokeDasharray={l.dash}
                  type={curve(l)}
                  dot={false}
                  activeDot={
                    l.mark === "band" ? false : chartActiveDot(l.color)
                  }
                  connectNulls={false}
                  {...animation}
                >
                  {labelsFor(l, false)}
                </Area>
              );
            if (l.mark === "point" || l.mark === "symbol")
              return (
                <Scatter
                  key={key}
                  id={graphicId}
                  yAxisId={l.axis}
                  dataKey={key}
                  fill={l.color}
                  shape={
                    l.dynamic
                      ? (glyph: unknown) => {
                          const g = glyph as {
                            cx?: number;
                            cy?: number;
                            payload?: Record<string, unknown>;
                          };
                          const original = g.payload?.__canvasOriginalX;
                          const v =
                            typeof original === "number" ||
                            typeof original === "string"
                              ? l.dynamic?.get(original)
                              : undefined;
                          const cx = g.cx,
                            cy = g.cy,
                            r = (v ? Math.sqrt(v.size) : 0.3) * 10;
                          if (
                            typeof cx !== "number" ||
                            typeof cy !== "number" ||
                            !Number.isFinite(cx) ||
                            !Number.isFinite(cy) ||
                            r <= 0
                          )
                            return <g />;
                          const color = v?.color ?? l.color,
                            opacity = v?.opacity ?? 1;
                          if (v?.shape === "square")
                            return (
                              <rect
                                x={cx - 0.886 * r}
                                y={cy - 0.886 * r}
                                width={1.772 * r}
                                height={1.772 * r}
                                fill={color}
                                opacity={opacity}
                              />
                            );
                          if (v?.shape === "diamond") {
                            const a = Math.sqrt(Math.PI / 2) * r;
                            return (
                              <path
                                d={
                                  "M" +
                                  cx +
                                  "," +
                                  (cy - a) +
                                  "L" +
                                  (cx + a) +
                                  "," +
                                  cy +
                                  "L" +
                                  cx +
                                  "," +
                                  (cy + a) +
                                  "L" +
                                  (cx - a) +
                                  "," +
                                  cy +
                                  "Z"
                                }
                                fill={color}
                                opacity={opacity}
                              />
                            );
                          }
                          if (v?.shape === "triangle") {
                            const a = Math.sqrt(Math.PI / 2) * r;
                            return (
                              <path
                                d={
                                  "M" +
                                  cx +
                                  "," +
                                  (cy - (a * 4) / 3) +
                                  "L" +
                                  (cx + a) +
                                  "," +
                                  (cy + (a * 2) / 3) +
                                  "L" +
                                  (cx - a) +
                                  "," +
                                  (cy + (a * 2) / 3) +
                                  "Z"
                                }
                                fill={color}
                                opacity={opacity}
                              />
                            );
                          }
                          return (
                            <circle
                              cx={cx}
                              cy={cy}
                              r={r}
                              fill={color}
                              opacity={opacity}
                            />
                          );
                        }
                      : undefined
                  }
                  isAnimationActive={false}
                />
              );
            if (l.mark === "text")
              return (
                <Line
                  key={key}
                  id={graphicId}
                  yAxisId={l.axis}
                  dataKey={key}
                  stroke="none"
                  dot={false}
                  isAnimationActive={false}
                >
                  <LabelList
                    dataKey={key}
                    fill={l.color}
                    fontSize={CHART_TICK.fontSize}
                  />
                </Line>
              );
            if (l.mark === "tick")
              return (
                <Bar
                  key={key}
                  id={graphicId}
                  yAxisId={l.axis}
                  dataKey={key}
                  fill={l.color}
                  barSize={1}
                  isAnimationActive={false}
                />
              );
            return (
              <Line
                key={key}
                id={graphicId}
                yAxisId={l.axis}
                dataKey={key}
                stroke={l.color}
                strokeDasharray={l.dash}
                type={curve(l)}
                dot={false}
                activeDot={chartActiveDot(l.color)}
                strokeWidth={CHART_STROKE_WIDTH}
                connectNulls={false}
                {...animation}
              >
                {labelsFor(l, false)}
              </Line>
            );
          })}
        </ComposedChart>
      </ChartContainer>
      {canRange && brush && brush[0] < brush[1] ? (
        <button
          type="button"
          className="mb-1 self-end px-2 text-xs text-muted-foreground underline"
          onClick={() => {
            const field = plane.xField,
              lower = plane.rows[brush[0]]?.x,
              upper = plane.rows[brush[1]]?.x;
            if (
              field &&
              typeof lower === "number" &&
              typeof upper === "number" &&
              lower < upper
            )
              choice?.({
                kind: "range",
                field: field.ref,
                values: [datasetValue(lower), datasetValue(upper)],
              });
          }}
        >
          {rangeLabel}
        </button>
      ) : null}
      {legendShown ? (
        <ChartLegend
          items={plane.layers
            .slice(0, density === "compact" && !focus ? 4 : 16)
            .map((layer) => ({
              key: layer.key,
              label: layer.label,
              color: layer.color,
              dashed: Boolean(layer.dash),
              pressed: !hidden.has(layer.key),
            }))}
          more={
            !focus && density === "compact" && plane.layers.length > 4
              ? plane.layers.length - 4
              : 0
          }
          onToggle={(key) =>
            setHidden((prev) => {
              const next = new Set(prev);
              if (next.has(key)) next.delete(key);
              else next.add(key);
              return next;
            })
          }
        />
      ) : null}
      {choice &&
      (props.model.visual.mode !== "spec" ||
        props.model.visual.interaction.selection === "category") &&
      plane.xField &&
      !isContinuous &&
      plane.xField.column.dimensionIdentity ? (
        <div className="flex max-h-8 shrink-0 gap-1 overflow-auto px-1 text-xs">
          {uniqueCategoryCells(plane.xField).map((cell) => {
            const x = plane.xField!;
            const key = createDatasetKey([cell]);
            return cell.kind === "value" && typeof cell.value !== "object" ? (
              <button
                key={key}
                type="button"
                className="truncate text-muted-foreground underline"
                onClick={() =>
                  choice({ kind: "category", field: x.ref, values: [cell] })
                }
              >
                {formatCanvasCell(cell, props.locale, x.column)}
              </button>
            ) : null;
          })}
        </div>
      ) : null}
    </div>
  );
}

export function CanvasLayerPlot(props: CanvasPlotProps) {
  const { visual, datasets } = props.model;
  const [page, setPage] = useState(0);
  if (visual.mode === "spec" && visual.composition.kind === "facet") {
    const by = boundCanvasField(datasets, visual.composition.by);
    if (!by) return null;
    const groups = new Map<string, DatasetValue>();
    for (const row of by.dataset.rows) {
      const value = canvasFieldValue(by, row);
      groups.set(createDatasetKey([value]), value);
    }
    const pageCount = props.focus
      ? visual.composition.visible
      : Math.min(visual.composition.visible, props.size === "bigCube" ? 4 : 2);
    const ordered = [...groups.entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    );
    const offset = Math.min(
      page * pageCount,
      Math.max(0, Math.floor((ordered.length - 1) / pageCount) * pageCount),
    );
    const facets = ordered.slice(offset, offset + pageCount);
    const sharedDomain: Partial<
      Record<"x" | "left" | "right", [number, number]>
    > = {};
    for (const layer of visual.layers) {
      for (const [axis, ref] of [
        ["x", layer.channels.x],
        [layer.axis, layer.channels.y],
        [layer.axis, layer.channels.y2],
      ] as const) {
        const field = ref ? boundCanvasField(datasets, ref) : undefined;
        const ext = field && canvasFieldExtent(field);
        if (!ext) continue;
        const start = sharedDomain[axis];
        const low = Math.min(start?.[0] ?? ext[0], ext[0]),
          high = Math.max(start?.[1] ?? ext[1], ext[1]);
        sharedDomain[axis] = [
          axis !== "x" && (layer.mark === "bar" || layer.mark === "rect")
            ? Math.min(0, low)
            : low,
          high > low ? high : low + Math.max(1, Math.abs(low) * 0.05),
        ];
      }
    }
    const planes = facets.map(([key, value]) => ({
      key,
      value,
      plane: specPlane(props, value),
    }));
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="grid min-h-0 flex-1 auto-rows-fr grid-cols-2">
          {planes.map(({ key, value, plane }) =>
            plane ? (
              <div key={key} className="flex min-h-0 min-w-0 flex-col">
                <h4 className="truncate px-2 text-xs">
                  {formatCanvasCell(value, props.locale, by.column)}
                </h4>
                <AxisChart plane={{ ...plane, sharedDomain }} props={props} />
              </div>
            ) : null,
          )}
        </div>
        <div className="flex items-center justify-end gap-2 text-xs text-muted-foreground">
          {props.focus ? (
            <button
              type="button"
              aria-label="←"
              disabled={offset === 0}
              onClick={() => setPage((n) => Math.max(0, n - 1))}
            >
              ‹
            </button>
          ) : null}
          <span>
            {offset + 1}–{Math.min(ordered.length, offset + pageCount)} /{" "}
            {ordered.length}
          </span>
          {props.focus ? (
            <button
              type="button"
              aria-label="→"
              disabled={offset + pageCount >= ordered.length}
              onClick={() => setPage((n) => n + 1)}
            >
              ›
            </button>
          ) : null}
        </div>
      </div>
    );
  }
  const plane = visual.mode === "spec" ? specPlane(props) : presetPlane(props);
  return plane && plane.rows.length && plane.layers.length ? (
    <AxisChart plane={plane} props={props} />
  ) : (
    <p className="px-4 text-sm text-muted-foreground">
      {props.model.datasets.some(({ rows }) => rows.length)
        ? props.messages.customDashboards.card.unsupported
        : props.messages.common.noData}
    </p>
  );
}
