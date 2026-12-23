import { useState } from "react";
import { CanvasLayerChart } from "@insightflare/product-ui/canvas-charts";

import { zonedIntervalBuckets } from "@/lib/analytics/calendar-buckets";
import {
  createDatasetKey,
  type DatasetRow,
  type DatasetValue,
  datasetValue,
  type TypedDataset,
} from "@/lib/analytics/dataset";
import {
  addZonedInterval,
  type ZonedInterval,
} from "@/lib/analytics/time-zone";
import { isCanvasCartesianMark } from "@/lib/custom-dashboards/contract/visualization-v2";
import { shortDate, shortDateTime } from "@/lib/dashboard/format";

import {
  CHART_COMPARISON_DASH,
  chartReferenceLabels,
  chartShowsAxes,
  type ChartValueUnit,
  chartValueUnit,
} from "./canvas-chart-chrome";
import { canvasCopy } from "./canvas-editor-copy";
import { canvasMetricPolarity } from "./canvas-metric-presentation";
import {
  canvasCategoryPalette,
  canvasComparisonColor,
  canvasComparisonInGradient,
  canvasContinuousColor,
  canvasSeriesComparisonColor,
  canvasSlotColor,
  resolveCanvasColor,
} from "./canvas-palette";
import { referenceByRow, type ReferenceCell } from "./canvas-plot-fields";
import { PlotEmpty } from "./canvas-plot-recharts-kit";
import {
  canvasEncodingScale,
  type CanvasScaleKind,
} from "./canvas-plot-scales";
import type { CanvasPlotProps } from "./canvas-render";
import {
  boundCanvasField,
  type CanvasBoundField,
  canvasFieldExtent,
  canvasFieldOverride,
  canvasFieldValue,
  canvasNumber,
  formatCanvasFieldCell,
  formatPrivateHourlyVisitInstant,
  hasCanvasCompletePartition,
  sameCanvasDataset,
} from "./canvas-view-model";
import { canvasCellText, canvasValueText } from "./category-labels";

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
  readonly comparisonOf?: string;
  /** Another layer whose legend entry also hides this one. */
  readonly hiddenWith?: string;
  readonly legend?: false;
  readonly tooltip?: false;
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
  /** Series drawn out of those read, when some are left out. */
  readonly shown?: readonly [number, number];
  /**
   * Previous-period values by [x, layer], read in the layer's tooltip: those
   * of category bars, and of stacked series, which draw no comparison of their
   * own. `tick` bars carry a gold tick at `mark`, measured like the bar:
   * `below` and `mark` in the bar's own units, `scale` turning its raw value
   * into them.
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

/** A series' previous values by the current bucket they are read onto. */
type EarlierBuckets = Map<number, { value: number | null; text: string }>;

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
/**
 * The x field of a value from another query: that query's own dimension of
 * the same kind (its time buckets, its category of the same dimension), so
 * series read separately line up on one axis.
 */
function xFieldFor(x: CanvasBoundField, value: CanvasBoundField) {
  if (value.dataset === x.dataset) return x;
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
    const color = override?.color
      ? resolveCanvasColor(override.color)
      : values.length === 1
        ? resolveCanvasColor()
        : resolveCanvasColor(undefined, {
            scope: f.column.dimensionIdentity ?? f.dataset.id,
            key: [typed],
            order: { index: i, count: values.length },
          });
    layers.push({
      key: `series${i}`,
      // Series read from different queries are named for what tells them apart.
      label:
        override?.label ??
        props.seriesLabels?.[f.ref.datasetId] ??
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

/** A time grain's length; a month's is its average. */
const GRAIN_MS: Readonly<Record<ZonedInterval, number>> = {
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
  month: 2_629_746_000,
};
/** As many buckets as a server plan holds. */
const MAX_TIME_BUCKETS = 2000;
/** Series a card draws at once; comparisons take no place among them. */
const MAX_SERIES = 8;

function timeGrain(dataset: TypedDataset): ZonedInterval | undefined {
  const { grain } = dataset.metadata;
  return grain && Object.hasOwn(GRAIN_MS, grain)
    ? (grain as ZonedInterval)
    : undefined;
}

/**
 * Every bucket of a dataset's window as the server plans them, so a quiet one
 * has its place. Just the buckets read when they do not sit on that plan (no
 * window or grain, or another calendar).
 */
function timeBuckets(x: CanvasBoundField): readonly number[] {
  const read = x.dataset.rows.flatMap((row) => {
    const time = xKey(canvasFieldValue(x, row), true);
    return typeof time === "number" ? [time] : [];
  });
  const { window } = x.dataset.metadata;
  const grain = timeGrain(x.dataset);
  if (!window || !grain) return read;
  // Nothing is known about buckets that have not begun.
  const { buckets, truncated } = zonedIntervalBuckets({
    ...window,
    toMs: Math.min(window.toMs, Date.now()),
    interval: grain,
    maxBuckets: MAX_TIME_BUCKETS,
  });
  if (truncated) return read;
  const plan = new Set(buckets.map(({ startMs }) => startMs));
  return read.every((time) => plan.has(time)) ? [...plan] : read;
}

/**
 * Whether a bucket without a row means zero: a count or a sum read whole.
 * A native comparison reports its completeness as unknown, but is never cut.
 */
function zeroFilled(field: CanvasBoundField, reference = false) {
  const { column, dataset } = field;
  const { completeness, truncated, cursor, provenance } = dataset.metadata;
  return (
    !truncated &&
    !cursor &&
    completeness !== "partial" &&
    (reference || completeness === "complete") &&
    // A transform may have dropped rows, so an absent one says nothing.
    provenance !== "derived" &&
    column.semanticType !== "rank" &&
    (column.additivity === "additive" || column.unit === "count")
  );
}

/** Maps a previous-period bucket onto the current period's bucket axis.
 * The window ends at "now", so its length is rarely a whole number of
 * buckets: shifting by the exact window offset would land between buckets
 * and drop every point. Shift by the nearest whole number of buckets of the
 * data's grain (calendar days, weeks and months in its time zone), then snap
 * to the closest current bucket within half a bucket. Without a grain the
 * closest pair of current buckets gives the step. */
function previousBucketAligner(
  keys: readonly Scalar[],
  offsetMs: number,
  referenceRows: number,
  grain?: ZonedInterval,
  timeZone = "UTC",
): (time: number) => number | null {
  const times = keys
    .filter((key): key is number => typeof key === "number")
    .sort((a, b) => a - b);
  let step = grain ? GRAIN_MS[grain] : Infinity;
  if (!grain)
    for (let i = 1; i < times.length; i++)
      step = Math.min(step, times[i]! - times[i - 1]!);
  if (!Number.isFinite(step) || step <= 0)
    return () => (times.length === 1 && referenceRows === 1 ? times[0]! : null);
  const count = Math.round(offsetMs / step);
  const calendar =
    grain === "day" || grain === "week" || grain === "month"
      ? grain
      : undefined;
  const known = new Set(times);
  return (time) => {
    const target = calendar
      ? addZonedInterval(time, calendar, timeZone, count)
      : time + count * step;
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

/**
 * The series a card draws when they outnumber its places: the largest by
 * total, or for a rank trend those that place high most often. Ties keep the
 * order read, as does the result.
 */
function keptSeries(
  series: CanvasBoundField,
  value: CanvasBoundField,
  limit: number,
  ranked: boolean,
) {
  const rows = value.dataset.rows;
  const worst = ranked
    ? rows.reduce((high, row) => Math.max(high, plotValue(value, row) ?? 0), 0)
    : 0;
  const scores = new Map<string, number>();
  for (const row of rows) {
    const key = createDatasetKey([canvasFieldValue(series, row)]);
    const read = plotValue(value, row);
    const score =
      read === null ? 0 : ranked ? worst + 1 - read : Math.abs(read);
    scores.set(key, (scores.get(key) ?? 0) + score);
  }
  const largest = [...scores.keys()].sort(
    (a, b) => scores.get(b)! - scores.get(a)!,
  );
  return { kept: new Set(largest.slice(0, limit)), total: scores.size };
}

export function canvasPresetPlane(props: CanvasPlotProps): Plane | null {
  const { model } = props;
  if (model.visual.mode !== "preset") return null;
  const { options } = model.visual;
  const previousLabel = chartReferenceLabels(props.messages).previous;
  const comparisonLayerLabel = (label: string) =>
    previousLabel ? `${label} · ${previousLabel}` : `${label} · −`;
  const preset = model.presetId;
  const isTime = preset !== "category-bar";
  const x = dataRole(props, isTime ? "time" : "category");
  if (!x) return null;
  const mark: Mark =
    preset === "time-bar" || preset === "category-bar"
      ? "bar"
      : preset === "area"
        ? "area"
        : "line";
  // A rank trend plots ranks; its previous period reads the same role.
  const valueRole = preset === "bump" ? "rank" : "value";
  const values = model.roles[valueRole] ?? [];
  const series = dataRole(props, "series");
  const allRows = new Map<Scalar, ChartRow>();
  const labels = new Map<Scalar, string>();
  const exact = new Map<string, string>();
  const layers: Layer[] = [];
  const compared: ComparedBar[] = [];
  // Previous values a stack reports in its tooltip alone.
  const earlierMarks = new Map<string, ReferenceMark>();
  let shown: [number, number] | undefined;
  const format = (cell: DatasetValue, field: CanvasBoundField) =>
    formatCanvasFieldCell(cell, props.locale, field, props.model.visual);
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
    labels.set(
      key,
      (row
        ? canvasValueText(x, row, props.locale, props.model.visual)
        : canvasCellText(x, cell, props.locale, props.model.visual)) ??
        formatCanvasFieldCell(cell, props.locale, x, props.model.visual),
    );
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
    const style = (field: CanvasBoundField | undefined) =>
      field ? canvasFieldOverride(field, props.model.visual) : undefined;
    const name = (field: CanvasBoundField) =>
      style(field)?.label ?? field.column.label;
    const bandLabel = `${name(lower)} – ${name(upper)}`;
    // The fields draw one figure: either edge styles the band, and an axis set
    // on any field moves all of it, so the centre is never read on another
    // scale than its range.
    const shape = {
      axis:
        style(lower)?.axis ??
        style(upper)?.axis ??
        style(center)?.axis ??
        "left",
      step: options.interpolation === "step",
      smooth: options.interpolation === "monotone",
    };
    const bandColor = style(lower)?.color ?? style(upper)?.color;
    const bandLine = style(lower)?.lineStyle ?? style(upper)?.lineStyle;
    const area: Layer = {
      ...band,
      ...shape,
      label: bandLabel,
      color: bandColor ? resolveCanvasColor(bandColor) : band.color,
      dash: bandLine ? DASHES[bandLine] : undefined,
    };
    layers.push(area);
    if (center) {
      const own = style(center);
      layers.push({
        ...shape,
        key: "center",
        label: name(center),
        color: resolveCanvasColor(own?.color),
        dash: own?.lineStyle ? DASHES[own.lineStyle] : undefined,
        unit: center.column.unit,
        valueUnit: chartValueUnit(center.column),
        mark: "line",
      });
    }
    if (x.dataset.rows.length)
      for (const time of timeBuckets(x)) allRows.set(time, { x: time });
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
    // The previous period: its range as two dashed edges, and its centre.
    const refLower = model.referenceRoles.lower?.[0],
      refUpper = model.referenceRoles.upper?.[0],
      refCenter = center ? model.referenceRoles.center?.[0] : undefined;
    const oldX = refLower ? xFieldFor(x, refLower) : undefined;
    const prev = refLower?.dataset.metadata.window,
      current = x.dataset.metadata.window;
    if (
      refLower &&
      refUpper &&
      oldX &&
      refUpper.dataset === refLower.dataset &&
      (!refCenter || refCenter.dataset === refLower.dataset) &&
      prev &&
      current &&
      prev.timeZone === current.timeZone &&
      prev.toMs - prev.fromMs === current.toMs - current.fromMs
    ) {
      const toCurrentBucket = previousBucketAligner(
        [...allRows.keys()],
        current.fromMs - prev.fromMs,
        refLower.dataset.rows.length,
        timeGrain(x.dataset),
        current.timeZone,
      );
      const text = (field: CanvasBoundField, row: DatasetRow) =>
        format(canvasFieldValue(field, row), field);
      let ranged = false,
        centred = false;
      for (const row of refLower.dataset.rows) {
        const time = canvasFieldValue(oldX, row);
        const next =
          time.kind === "value" && typeof time.value === "number"
            ? toCurrentBucket(time.value)
            : null;
        if (next == null || typeof next !== "number" || !allRows.has(next))
          continue;
        const lo = plotValue(refLower, row),
          hi = plotValue(refUpper, row);
        if (lo != null && hi != null && lo <= hi) {
          if (!set(next, "ref-upper", hi) || !set(next, "ref-lower", lo))
            return null;
          exact.set(
            JSON.stringify([next, "ref-upper"]),
            `${text(refLower, row)} – ${text(refUpper, row)}`,
          );
          ranged = true;
        }
        const mid = refCenter ? plotValue(refCenter, row) : null;
        if (refCenter && mid != null) {
          if (!set(next, "ref-center", mid)) return null;
          exact.set(JSON.stringify([next, "ref-center"]), text(refCenter, row));
          centred = true;
        }
      }
      const previous = (
        key: string,
        label: string,
        of: string,
        rest: Partial<Layer> = {},
      ) =>
        layers.push({
          ...area,
          key,
          label: comparisonLayerLabel(label),
          color: COMPARISON,
          mark: "line",
          overlay: true,
          comparisonOf: of,
          dash: CHART_COMPARISON_DASH,
          ...rest,
        });
      // One legend entry and one tooltip row name the previous range.
      if (ranged) {
        previous("ref-upper", bandLabel, band.key);
        previous("ref-lower", bandLabel, band.key, {
          hiddenWith: "ref-upper",
          legend: false,
          tooltip: false,
        });
      }
      if (centred && center) previous("ref-center", name(center), "center");
    }
  } else {
    const seed = makeLayers(props, values, mark);
    if (!seed) return null;
    const enforceStack =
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
    // Series past the card's places: the largest stay, and each value takes an
    // equal part of the places.
    const picked =
      series && values[0]
        ? keptSeries(
            series,
            values[0],
            Math.max(1, Math.floor(MAX_SERIES / values.length)),
            preset === "bump",
          )
        : undefined;
    if (picked && picked.total > picked.kept.size)
      shown = [picked.kept.size, picked.total];
    // A stack keeps the rest as one layer, so its totals and shares stay true.
    const overflow = enforceStack && shown !== undefined;
    const seriesCount = picked
      ? picked.kept.size * values.length + Number(overflow)
      : values.length;
    // Each value of each series takes its own colour.
    const appearanceKey = (group: DatasetValue, v: CanvasBoundField) =>
      values.length > 1 ? [group, datasetValue(v.ref.fieldId)] : [group];
    const seriesAppearance = canvasCategoryPalette(
      series?.column.dimensionIdentity ?? series?.column.id ?? "canvas-series",
      series
        ? values.flatMap((v) =>
            v.dataset.rows.flatMap((row) => {
              const group = canvasFieldValue(series, row);
              return picked?.kept.has(createDatasetKey([group]))
                ? [appearanceKey(group, v)]
                : [];
            }),
          )
        : [],
    );
    // Every bucket has its place before any period is read onto the axis.
    if (isTime)
      for (const v of values) {
        const domain = xFieldFor(x, v);
        if (domain && v.dataset.rows.length)
          for (const time of timeBuckets(domain))
            allRows.set(time, { x: time });
      }
    // Series comparisons placed so far, across values: each takes its own colour.
    let compareIndex = 0;
    for (const [idx, v] of values.entries()) {
      const seeded = seed[idx];
      const domain = xFieldFor(x, v);
      if (!seeded || !domain || (series && series.dataset !== v.dataset))
        return null;
      // Comparisons are drawn from this, so they take the same interpolation.
      const base: Layer = {
        ...seeded,
        step: options.interpolation === "step",
        smooth: options.interpolation === "monotone",
      };
      // Category bars keep their row keys in the reference window.
      const prior = isTime ? null : referenceByRow(props, v);
      const named = new Map<string, Layer>();
      const rest: Layer | undefined = overflow
        ? {
            ...base,
            key: `${base.key}-other`,
            label: props.messages.customDashboards.other,
            color: resolveCanvasColor({ kind: "semanticRole", role: "other" }),
          }
        : undefined;
      const restTotals = new Map<Scalar, number>();
      if (!series)
        layers.push({
          ...base,
          mark: preset === "combo" && idx === 0 ? "bar" : base.mark,
        });
      for (const row of v.dataset.rows) {
        const time = canvasFieldValue(domain, row),
          id = xKey(time, isTime);
        if (id == null) continue;
        setLabel(id, time, row);
        const value = plotValue(v, row);
        if (enforceStack && value != null && value < 0) return null;
        let layer = base;
        if (series) {
          const group = canvasFieldValue(series, row);
          const key = createDatasetKey([group]);
          if (!picked?.kept.has(key)) {
            // The bucket keeps its place even when nothing of it is drawn.
            if (!allRows.has(id)) allRows.set(id, { x: id });
            if (rest && value != null)
              restTotals.set(id, (restTotals.get(id) ?? 0) + value);
            continue;
          }
          const existing = named.get(key);
          if (existing) layer = existing;
          else {
            const appearance = seriesAppearance(appearanceKey(group, v));
            const seriesName =
              canvasValueText(series, row, props.locale, props.model.visual) ??
              formatCanvasFieldCell(
                group,
                props.locale,
                series,
                props.model.visual,
              );
            layer = {
              ...base,
              key: `${base.key}-${named.size}`,
              label:
                values.length > 1
                  ? `${seriesName} · ${base.label}`
                  : seriesName,
              color: appearance.color,
            };
            named.set(key, layer);
            layers.push(layer);
          }
        }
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
          format(canvasFieldValue(v, row), v),
        );
      }
      const currentLayers = series ? [...named.values()] : [base];
      if (rest && restTotals.size) {
        for (const [id, total] of restTotals) {
          set(id, rest.key, total);
          exact.set(
            JSON.stringify([id, rest.key]),
            format(datasetValue(total), v),
          );
        }
        layers.push(rest);
        currentLayers.push(rest);
      }
      // A quiet bucket of a count or a sum is a zero, not a gap.
      if (isTime && zeroFilled(v)) {
        const buckets = timeBuckets(domain);
        const zero = format(datasetValue(0), v);
        for (const layer of currentLayers)
          for (const time of buckets)
            if (allRows.has(time) && set(time, layer.key, 0))
              exact.set(JSON.stringify([time, layer.key]), zero);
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
          // In a gradient the comparison reads by its colour; up to five each
          // keeps its own "· previous" entry.
          ...(canvasComparisonInGradient(values.length)
            ? { label: base.label, legend: false as const }
            : { label: comparisonLayerLabel(base.label) }),
        });
      }
      const ref = model.referenceRoles[valueRole]?.[idx];
      if (!isTime || !ref) continue;
      const oldSeries = series ? model.referenceRoles.series?.[0] : undefined;
      const oldX = xFieldFor(x, ref);
      const prev = ref.dataset.metadata.window,
        current = v.dataset.metadata.window;
      // Do not shift when the period/time-zone cannot prove a shared bucket axis.
      if (
        !oldX ||
        !prev ||
        !current ||
        prev.timeZone !== current.timeZone ||
        prev.toMs - prev.fromMs !== current.toMs - current.fromMs ||
        (series && oldSeries?.dataset !== ref.dataset)
      )
        continue;
      const toCurrentBucket = previousBucketAligner(
        [...allRows.keys()],
        current.fromMs - prev.fromMs,
        ref.dataset.rows.length,
        timeGrain(v.dataset),
        current.timeZone,
      );
      const earlier = new Map<Layer, EarlierBuckets>();
      // The previous period has series this card does not draw.
      let unshown = false;
      for (const row of ref.dataset.rows) {
        const time = canvasFieldValue(oldX, row);
        const next =
          time.kind === "value" && typeof time.value === "number"
            ? toCurrentBucket(time.value)
            : null;
        if (next == null || !allRows.has(next)) continue;
        const layer = oldSeries
          ? (named.get(createDatasetKey([canvasFieldValue(oldSeries, row)])) ??
            rest)
          : base;
        if (!layer || !currentLayers.includes(layer)) {
          unshown = true;
          continue;
        }
        const buckets: EarlierBuckets = earlier.get(layer) ?? new Map();
        earlier.set(layer, buckets);
        const value = plotValue(ref, row);
        const before = buckets.get(next);
        if (layer === rest) {
          const total =
            value === null
              ? (before?.value ?? null)
              : (before?.value ?? 0) + value;
          buckets.set(next, {
            value: total,
            text: format(datasetValue(total), ref),
          });
        } else {
          if (before) return null;
          buckets.set(next, {
            value,
            text: format(canvasFieldValue(ref, row), ref),
          });
        }
      }
      if (zeroFilled(ref, true)) {
        const zero = { value: 0, text: format(datasetValue(0), ref) };
        for (const time of timeBuckets(oldX)) {
          const next = toCurrentBucket(time);
          if (next == null || !allRows.has(next)) continue;
          for (const buckets of earlier.values())
            if (!buckets.has(next)) buckets.set(next, zero);
        }
      }
      const inGradient = canvasComparisonInGradient(
        series ? seriesCount : values.length,
      );
      // Time bars set the previous period beside each bar, as the overview's
      // trend does; a gradient keeps the dashed line, as each previous bar
      // would take its own bar's colour. A previous stack short of a series
      // would misstate its height.
      const paired =
        preset === "time-bar" && !inGradient && !(enforceStack && unshown);
      // A line over a stack would be read against the wrong baseline.
      const tooltipOnly = enforceStack && !paired;
      for (const [index, layer] of currentLayers.entries()) {
        const buckets = earlier.get(layer);
        if (!buckets) continue;
        const color = series
          ? canvasSeriesComparisonColor(
              compareIndex + index,
              seriesCount,
              layer.color,
            )
          : values.length > 1
            ? canvasSeriesComparisonColor(idx, values.length, layer.color)
            : COMPARISON;
        if (tooltipOnly) {
          for (const [time, cell] of buckets) {
            if (cell.value === null) continue;
            earlierMarks.set(JSON.stringify([time, layer.key]), {
              cell: { value: cell.value, text: cell.text },
              color,
              tick: false,
              below: 0,
              mark: 0,
              scale: 1,
            });
          }
          continue;
        }
        const key = series ? `ref-${layer.key}` : `ref${idx}`;
        for (const [time, cell] of buckets) {
          set(time, key, cell.value);
          exact.set(JSON.stringify([time, key]), cell.text);
        }
        layers.push({
          ...layer,
          key,
          mark: paired ? "bar" : "line",
          overlay: true,
          comparisonOf: layer.key,
          dash: paired ? undefined : CHART_COMPARISON_DASH,
          color,
          // In a gradient the comparison reads by its series' colour; up to
          // five each keeps its own "· previous" entry.
          ...(inGradient
            ? { label: layer.label, legend: false as const }
            : { label: comparisonLayerLabel(layer.label) }),
        });
      }
      compareIndex += currentLayers.length;
    }
  }
  const referenceMarks =
    categoryReferenceMarks(
      compared,
      layers,
      series ? options.stack : "single",
    ) ?? (earlierMarks.size ? earlierMarks : undefined);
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
    shown,
    reverse: preset === "bump",
    stack:
      options.stack === "stream"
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
      labels.set(
        id,
        canvasValueText(x, row, props.locale, props.model.visual) ??
          formatCanvasFieldCell(xCell, props.locale, x, props.model.visual),
      );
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
  const choice = props.onSelect;
  const { visual } = props.model;
  const timeZone = plane.xField?.dataset.metadata.window?.timeZone ?? "UTC";
  const grain = plane.xField?.dataset.metadata.grain;
  // V1 dates: "12月14日", with the time for hourly and minute buckets.
  const formatX = (v: Scalar) =>
    plane.temporal && typeof v === "number"
      ? (formatPrivateHourlyVisitInstant(plane.xField, props.locale, v) ??
        ((grain === "hour" || grain === "minute" ? shortDateTime : shortDate)(
          props.locale,
          v,
          timeZone,
        ) ||
          String(v)))
      : (plane.labels.get(v) ?? String(v));
  const isContinuous = Boolean(plane.temporal || plane.xTicks);
  const field = plane.xField;
  const canRange = Boolean(
    choice &&
    visual.mode === "spec" &&
    visual.interaction.selection === "range" &&
    field?.column.type === "instant" &&
    field.column.dimensionIdentity &&
    plane.rows.length > 1,
  );
  const canCategory = Boolean(
    choice &&
    (visual.mode !== "spec" || visual.interaction.selection === "category") &&
    field &&
    !isContinuous &&
    field.column.dimensionIdentity,
  );
  const categories =
    canCategory && field
      ? uniqueCategoryCells(field).flatMap((cell) =>
          cell.kind === "value" && typeof cell.value !== "object"
            ? [
                {
                  key: createDatasetKey([cell]),
                  label:
                    canvasCellText(field, cell, props.locale, visual) ??
                    formatCanvasFieldCell(cell, props.locale, field, visual),
                  select: {
                    kind: "category" as const,
                    field: field.ref,
                    values: [cell],
                  },
                },
              ]
            : [],
        )
      : undefined;
  const valueField = props.model.roles.value?.[0];
  const polarity = valueField
    ? canvasMetricPolarity(valueField, visual)
    : "neutral";
  return (
    <CanvasLayerChart
      plane={plane}
      locale={props.locale}
      formatX={formatX}
      // V1 rule: axes and grid only on big cards; authored specs keep theirs.
      showAxes={
        visual.mode === "spec" || chartShowsAxes(props.size, props.focus)
      }
      preset={visual.mode === "preset"}
      zeroBaseline={visual.mode === "preset" && visual.options.zeroBaseline}
      // Value labels are opt-in; "auto" keeps the clean V1 look.
      valueLabels={
        visual.mode === "preset" && visual.options.labels === "always"
      }
      legend={
        visual.mode === "preset" ? visual.options.legend !== "hide" : true
      }
      tooltip={visual.mode === "preset" || visual.interaction.hover}
      compact={(props.density ?? "standard") === "compact"}
      focus={props.focus ?? false}
      polarity={polarity}
      referenceLabels={chartReferenceLabels(props.messages)}
      unsupported={props.messages.customDashboards.card.unsupported}
      brushColor={resolveCanvasColor()}
      rangeLabel={canRange ? canvasCopy(props.locale, "applyRange") : undefined}
      onRange={
        canRange
          ? (lower, upper) => {
              if (field && lower < upper)
                choice?.({
                  kind: "range",
                  field: field.ref,
                  values: [datasetValue(lower), datasetValue(upper)],
                });
            }
          : undefined
      }
      categories={categories}
      onSelect={
        choice
          ? (token) => choice(token as Parameters<typeof choice>[0])
          : undefined
      }
    />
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
                  {canvasCellText(
                    by,
                    value,
                    props.locale,
                    props.model.visual,
                  ) ??
                    formatCanvasFieldCell(
                      value,
                      props.locale,
                      by,
                      props.model.visual,
                    )}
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
  const plane =
    visual.mode === "spec" ? specPlane(props) : canvasPresetPlane(props);
  return plane && plane.rows.length && plane.layers.length ? (
    <AxisChart plane={plane} props={props} />
  ) : (
    <PlotEmpty props={props} />
  );
}
