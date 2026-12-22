import { useMemo } from "react";
import {
  CanvasAccessibleTable,
  type CanvasSpatialBox,
  type CanvasSpatialCell,
  CanvasSpatialChart,
  type CanvasSpatialDrawing,
  type CanvasSpatialLegend,
  type CanvasSpatialMark,
  type CanvasSpatialText,
  CanvasWaffleChart,
} from "@insightflare/product-ui/canvas-charts";

import {
  createDatasetKey,
  type DatasetRow,
  type DatasetValue,
  datasetValue,
} from "@/lib/analytics/dataset";
import {
  addZonedInterval,
  startOfZonedInterval,
} from "@/lib/analytics/time-zone";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import type { VisualizationV2 } from "@/lib/custom-dashboards/contract/visualization-v2";
import { canvasStatisticOutput } from "@/lib/custom-dashboards/query/canvas-statistic-labels";
import { percentFormatWithOneDecimal } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";

import { chartReferenceLabels } from "./canvas-chart-chrome";
import { canvasChartLabel } from "./canvas-editor-copy";
import {
  CanvasChangeBadge,
  canvasMetricPolarity,
  CanvasShareChange,
  formatCanvasSignedChange,
} from "./canvas-metric-presentation";
import {
  canvasCategoryAppearance,
  canvasCategoryPalette,
  canvasComparisonColor,
  resolveCanvasColor,
} from "./canvas-palette";
import {
  axisName,
  referenceByRow,
  type ReferenceCell,
  referenceRows,
  referenceTipRows,
  referenceTwin,
  selectCategory,
  shareSlices,
} from "./canvas-plot-fields";
import {
  CanvasHierarchyPlot,
  type HierarchyNode,
  type HierarchyScene,
} from "./canvas-plot-hierarchy";
import { plotSelect } from "./canvas-plot-recharts-kit";
import {
  SVG_AXIS_FONT,
  svgFit,
  svgHeatColor,
  svgNiceTicks,
  svgTextWidth,
  type SvgTip,
  svgTipFromText,
} from "./canvas-plot-svg-kit";
import type { CanvasPlotProps } from "./canvas-render";
import {
  type CanvasBoundField,
  canvasFieldValue,
  canvasInterval,
  canvasNumber,
  canvasPreviousShareWhole,
  canvasShareWhole,
  type CanvasViewModel,
  completeReferenceRoles,
  formatCanvasFieldCell,
  sameCanvasDataset,
} from "./canvas-view-model";
import { canvasValueText } from "./category-labels";
import { OTHER_COLOR } from "./palette";

interface CanvasSpatialProps {
  readonly model: CanvasViewModel;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly focus?: boolean;
  readonly onSelect?: CanvasPlotProps["onSelect"];
}

/** The design size, used before layout and in SSR. */
const DESIGN: CanvasSpatialBox = { width: 480, height: 252 };
const PAD = 8;
const DAY = 86_400_000;

type LabeledCell = CanvasSpatialCell;
type ValueRow = LabeledCell & {
  readonly row: DatasetRow;
  readonly value: number | null;
};

/** What a spatial plot draws: the product-ui drawing for one box, plus what is
 * independent of the box. */
interface SpatialScene {
  readonly name: string;
  readonly cells: readonly LabeledCell[];
  readonly drawing: CanvasSpatialDrawing;
  readonly legend?: CanvasSpatialLegend;
}

/** Collects V1 tooltip content for marks; each mark carries its index. */
class Tips {
  readonly list: SvgTip[] = [];
  add(tip: SvgTip): number {
    this.list.push(tip);
    return this.list.length - 1;
  }
  text(text: string, color?: string): number {
    return this.add(svgTipFromText(text, color));
  }
}

/**
 * The header's previous period for one measure: last period's value by
 * source row, and the tooltip rows (gold previous value, then the change).
 */
function previousOf(props: CanvasSpatialProps, field: CanvasBoundField) {
  const prior = referenceByRow(props, field);
  if (!prior) return null;
  const polarity = canvasMetricPolarity(field, props.model.visual);
  const color = canvasComparisonColor(0, 1);
  return {
    polarity,
    get: (row: DatasetRow) => prior.get(createDatasetKey(row.key)),
    rows: (
      key: string,
      current: number,
      reference: ReferenceCell | undefined,
    ) => referenceTipRows(props, key, current, reference, color, polarity),
  };
}

function rowValue(field: CanvasBoundField, row: DatasetRow): number | null {
  return (
    canvasNumber(canvasFieldValue(field, row), field.column)?.value ?? null
  );
}

function label(
  field: CanvasBoundField,
  row: DatasetRow,
  locale: Locale,
  visual: VisualizationV2,
): string {
  return (
    canvasValueText(field, row, locale, visual) ??
    formatCanvasFieldCell(canvasFieldValue(field, row), locale, field, visual)
  );
}

/** A computed number, shown the way the field shows its own. */
function formatted(
  props: CanvasSpatialProps,
  field: CanvasBoundField,
  value: number,
): string {
  return formatCanvasFieldCell(
    datasetValue(value),
    props.locale,
    field,
    props.model.visual,
  );
}

/** Pairs a two-way histogram left outside its bins. */
function outsideGrid(field: CanvasBoundField, locale: Locale): string[] {
  const provider = field.dataset.metadata.provider as
    | {
        readonly statistics?: readonly {
          readonly statistics: Readonly<
            Record<string, { pairedValid?: number; inRange?: number }>
          >;
        }[];
      }
    | undefined;
  const id = field.column.id.replace(/_frequency$/, "");
  const count = (provider?.statistics ?? []).reduce((sum, { statistics }) => {
    const { pairedValid = 0, inRange = pairedValid } = statistics[id] ?? {};
    return sum + pairedValid - inRange;
  }, 0);
  return count
    ? [
        renderCopy(locale).outOfRange.replace(
          "{count}",
          new Intl.NumberFormat(locale).format(count),
        ),
      ]
    : [];
}

function renderCopy(locale: Locale) {
  return getRuntimeMessages(locale).customDashboards.canvas.render;
}

/** Buckets a time axis of a matrix holds at most. */
const MAX_AXIS_BUCKETS = 400;
const AXIS_GRAINS = ["minute", "hour", "day", "week", "month"] as const;

/** Every bucket of the window, so a quiet one keeps its column; else null. */
function axisBuckets(field: CanvasBoundField): readonly number[] | null {
  const { window, grain } = field.dataset.metadata;
  const interval = AXIS_GRAINS.find((item) => item === grain);
  if (field.column.type !== "instant" || !window || !interval) return null;
  const end = Math.min(window.toMs, Date.now());
  const plan: number[] = [];
  let at = startOfZonedInterval(window.fromMs, interval, window.timeZone);
  while (at < end) {
    const next = addZonedInterval(at, interval, window.timeZone);
    if (plan.length >= MAX_AXIS_BUCKETS || !(next > at)) return null;
    plan.push(at);
    at = next;
  }
  const known = new Set(plan);
  const onPlan = field.dataset.rows.every((row) => {
    const time = rowValue(field, row);
    return time === null || known.has(time);
  });
  return onPlan ? plan : null;
}

function fieldKey(field: CanvasBoundField, row: DatasetRow): string {
  return createDatasetKey([canvasFieldValue(field, row)]);
}

function coordinate(values: readonly number[], value: number): number {
  if (values.length === 0) return 0;
  const min = Math.min(...values);
  const max = Math.max(...values);
  return max > min ? (value - min) / (max - min) : 0.5;
}

function mappedColor(
  field: CanvasBoundField | undefined,
  locale: Locale,
  visual: VisualizationV2,
) {
  if (!field) return undefined;
  const quantitative = ["integer", "number", "decimal"].includes(
    field.column.type,
  );
  const numbers = quantitative
    ? field.dataset.rows.flatMap((row) => {
        const n = rowValue(field, row);
        return n == null ? [] : [n];
      })
    : [];
  const magnitude = Math.max(0, ...numbers.map(Math.abs));
  const signed = numbers.some((n) => n < 0);
  const scope = field.column.dimensionIdentity ?? field.column.id;
  const categoryOf = quantitative
    ? (key: readonly DatasetValue[]) => canvasCategoryAppearance(scope, key)
    : canvasCategoryPalette(
        scope,
        field.dataset.rows.map((row) => [canvasFieldValue(field, row)]),
      );
  return (row: DatasetRow) => {
    const cell = canvasFieldValue(field, row);
    const numeric = quantitative ? rowValue(field, row) : null;
    const missing = cell.kind !== "value" || (quantitative && numeric == null);
    const appearance = categoryOf([cell]);
    const color = missing
      ? resolveCanvasColor({ kind: "semanticRole", role: "missing" })
      : numeric == null
        ? appearance.color
        : signed
          ? resolveCanvasColor({
              kind: "semanticRole",
              role:
                numeric < 0 ? "negative" : numeric > 0 ? "positive" : "neutral",
            })
          : svgHeatColor(coordinate(numbers, numeric));
    return {
      color,
      opacity:
        signed && numeric != null && numeric !== 0 && magnitude > 0
          ? 0.3 + (0.7 * Math.abs(numeric)) / magnitude
          : 1,
      missing,
      pattern: !quantitative && !missing ? appearance.linePattern : undefined,
      text: `${field.column.label}: ${label(field, row, locale, visual)}`,
    };
  };
}

function strokeDash(pattern: string | undefined) {
  return pattern === "dash"
    ? "5 2"
    : pattern === "dot"
      ? "1 2"
      : pattern === "dash-dot"
        ? "5 2 1 2"
        : undefined;
}

const WEEK_ORIGIN = Date.UTC(2024, 0, 1); // A Monday, like the V1 active-hours card.

function matrixPlot(
  props: CanvasSpatialProps,
  name: string,
  box: CanvasSpatialBox,
  /** The other panel's shades and categories, so two panels read alike. */
  shared?: {
    readonly shades: readonly number[];
    readonly x: readonly DatasetRow[];
    readonly y: readonly DatasetRow[];
  },
): SpatialScene | null {
  const { model, size, focus, locale } = props;
  const visual = model.visual;
  const x = model.roles[model.presetId === "histogram-2d" ? "binX" : "x"]?.[0];
  const y = model.roles[model.presetId === "histogram-2d" ? "binY" : "y"]?.[0];
  const v =
    model.roles[
      model.presetId === "bubble-matrix"
        ? "size"
        : model.presetId === "histogram-2d"
          ? "frequency"
          : "value"
    ]?.[0];
  const colorField = model.roles.color?.[0];
  if (
    !x ||
    !y ||
    !v ||
    !sameCanvasDataset(colorField ? [x, y, v, colorField] : [x, y, v])
  )
    return null;
  const mapping = mappedColor(colorField, locale, model.visual);
  const previous = previousOf(props, v);
  // A weekday-by-hour heatmap reads as active hours: hours across and
  // weekdays down, without changing which value sits in which cell.
  const activeHours =
    model.presetId === "heatmap" &&
    x.column.semanticType === "day-of-week" &&
    y.column.semanticType === "hour-of-day";
  const across = activeHours ? y : x;
  const down = activeHours ? x : y;

  const all = v.dataset.rows.map((row) => ({
    row,
    key: createDatasetKey([canvasFieldValue(x, row), canvasFieldValue(y, row)]),
    label: `${label(x, row, locale, visual)} × ${label(y, row, locale, visual)}`,
    exact: label(v, row, locale, visual),
    value: rowValue(v, row),
  }));
  // Never aggregate duplicate cells implicitly. A pivot/group transform must name a valid reducer.
  if (new Set(all.map(({ key }) => key)).size !== all.length) return null;

  // A histogram's grid is at most 20 by 20 bins, and a cut one misleads.
  const cap =
    focus || model.presetId === "histogram-2d"
      ? 1000
      : size === "fat"
        ? 180
        : 360;
  const visible = all.slice(0, cap);
  const weekday = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    timeZone: "UTC",
  });
  const weekdayLong = new Intl.DateTimeFormat(locale, {
    weekday: "long",
    timeZone: "UTC",
  });
  const tickLabel = (field: CanvasBoundField, row: DatasetRow) => {
    if (activeHours && field === x) {
      const day = rowValue(x, row);
      return day == null
        ? label(x, row, locale, visual)
        : weekday.format(WEEK_ORIGIN + day * DAY);
    }
    return label(field, row, locale, visual);
  };
  const samples = new Map<CanvasBoundField, Map<string, DatasetRow>>();
  const sortKeys = (field: CanvasBoundField) => {
    const found = new Map<string, DatasetRow>();
    for (const row of (field === x ? shared?.x : shared?.y) ?? []) {
      const key = fieldKey(field, row);
      if (!found.has(key)) found.set(key, row);
    }
    for (const { row } of visible) {
      const key = fieldKey(field, row);
      if (!found.has(key)) found.set(key, row);
    }
    for (const time of axisBuckets(field) ?? []) {
      const row: DatasetRow = {
        key: [],
        values: { [field.ref.fieldId]: datasetValue(time) },
      };
      const key = fieldKey(field, row);
      if (!found.has(key)) found.set(key, row);
    }
    samples.set(field, found);
    const keys = [...found.keys()];
    // Times and numbers read in their own order, names in the data's.
    const ordered =
      activeHours ||
      ["instant", "integer", "number", "decimal"].includes(field.column.type);
    if (!ordered) return keys;
    const at = (key: string) =>
      rowValue(field, found.get(key)!) ?? Number.POSITIVE_INFINITY;
    return keys.sort((a, b) => at(a) - at(b));
  };
  const xKeys = sortKeys(across);
  const yKeys = sortKeys(down);
  const axisX = new Map(xKeys.map((key, index) => [key, index]));
  const axisY = new Map(yKeys.map((key, index) => [key, index]));
  const xs = visible.flatMap(({ row }) => {
    const bin = canvasInterval(canvasFieldValue(across, row));
    return bin ? [bin.lower, bin.upper] : [];
  });
  const ys = visible.flatMap(({ row }) => {
    const bin = canvasInterval(canvasFieldValue(down, row));
    return bin ? [bin.lower, bin.upper] : [];
  });
  const values = all.flatMap(({ value }) => (value == null ? [] : [value]));
  const priorValue = (row: DatasetRow) =>
    model.presetId === "bubble-matrix" ? previous?.get(row)?.value : undefined;
  const maxSize = Math.max(
    0,
    ...values,
    ...visible.flatMap(({ row }) => priorValue(row) ?? []),
  );
  const maps = visible
    .map(({ row }) => mapping?.(row))
    .filter((appearance) => appearance !== undefined);
  const uniqueColors = [
    ...new Map(
      maps.map((appearance) => [appearance.text, appearance]),
    ).values(),
  ];
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  // Bins of unequal size are shaded by what each unit of area holds.
  const areaOf = (row: DatasetRow) => {
    const a = canvasInterval(canvasFieldValue(x, row));
    const b = canvasInterval(canvasFieldValue(y, row));
    return a && b ? (a.upper - a.lower) * (b.upper - b.lower) : 0;
  };
  const areas =
    model.presetId === "histogram-2d" ? all.map((c) => areaOf(c.row)) : [];
  const perArea =
    areas.length > 0 &&
    areas.every((area) => area > 0) &&
    Math.max(...areas) > Math.min(...areas) * 1.0001;
  const densities = perArea
    ? all.flatMap(({ row, value }) =>
        value == null ? [] : [value / areaOf(row)],
      )
    : [];
  const others = shared?.shades ?? [];
  const min = Math.min(...values, ...(perArea ? [] : others));
  const max = Math.max(...values, ...(perArea ? [] : others));
  const shadeValues = [...(perArea ? densities : values), ...others];
  const low = Math.min(...shadeValues);
  const high = Math.max(...shadeValues);
  const diverging = model.presetId === "heatmap" && min < 0;
  const signColor = (value: number) =>
    resolveCanvasColor({
      kind: "semanticRole",
      role: value < 0 ? "negative" : value > 0 ? "positive" : "neutral",
    });
  const compactTick = new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 2,
  });
  const axisLabel = (field: CanvasBoundField) =>
    field.column.unit
      ? `${field.column.label} (${field.column.unit})`
      : field.column.label;

  // Category labels for the down axis decide the left gutter (V1: auto width).
  const sampleOf = (field: CanvasBoundField, key: string) =>
    samples.get(field)?.get(key);
  const downLabels = ys.length
    ? []
    : yKeys.map((key) => {
        const sample = sampleOf(down, key);
        return sample ? tickLabel(down, sample) : "";
      });
  // Category names say what they are; only a binned value needs a title, and a
  // statistic's bins are not named after the statistic.
  const titleOf = (field: CanvasBoundField, bins: readonly number[]) =>
    !bins.length
      ? ""
      : canvasStatisticOutput(field.column)
        ? (axisName(props, field) ?? "")
        : axisLabel(field);
  const titleX = titleOf(across, xs);
  const titleY = titleOf(down, ys);
  const tickFont = activeHours ? 10 : SVG_AXIS_FONT;
  const left = Math.round(
    Math.min(
      box.width * 0.3,
      Math.max(
        24,
        ...downLabels.map((text) => svgTextWidth(text, tickFont) + 8),
        ys.length ? svgTextWidth(compactTick.format(Math.max(...ys))) + 8 : 0,
      ),
    ) + (titleY ? 14 : 0),
  );
  const top = 4;
  const bottom = box.height - (titleX ? 32 : 16);
  const matrixWidth = Math.max(10, box.width - left - 4);
  const matrixHeight = Math.max(10, bottom - top);

  function ticks(
    field: CanvasBoundField,
    bins: number[],
    keys: string[],
    horizontal: boolean,
  ) {
    if (bins.length) {
      const low = Math.min(...bins),
        high = Math.max(...bins);
      const span = horizontal ? matrixWidth : matrixHeight;
      const count = Math.max(
        2,
        Math.min(6, Math.floor(span / (horizontal ? 64 : 32))),
      );
      return svgNiceTicks([low, high], count)
        .values.filter((value) => value >= low && value <= high)
        .map(
          (position) =>
            [
              high > low ? (position - low) / (high - low) : 0.5,
              number.format(position),
              compactTick.format(position),
            ] as const,
        );
    }
    const span = horizontal ? matrixWidth : matrixHeight;
    const slot = horizontal
      ? Math.max(
          ...keys.map((key) => {
            const sample = sampleOf(field, key);
            return sample
              ? svgTextWidth(tickLabel(field, sample), tickFont) + 8
              : 0;
          }),
          16,
        )
      : tickFont + 4;
    const stride =
      activeHours && horizontal
        ? 6
        : Math.max(
            1,
            Math.ceil(keys.length / Math.max(1, Math.floor(span / slot))),
          );
    const budget = horizontal
      ? Math.max(18, (span / keys.length) * stride - 4)
      : left - (titleY ? 20 : 6);
    return keys.flatMap((key, i) => {
      const sample = sampleOf(field, key);
      if (i % stride !== 0 || !sample) return [];
      const title = tickLabel(field, sample);
      return [[(i + 0.5) / keys.length, title, svgFit(title, budget)] as const];
    });
  }
  const tips = new Tips();
  const ramped = (value: number, row: DatasetRow) => {
    if (diverging) return signColor(value);
    const shade = perArea ? value / areaOf(row) : value;
    return svgHeatColor(
      high > low ? (shade - low) / (high - low) : shade > 0 ? 1 : 0,
    );
  };
  const gap = xs.length || ys.length ? 1 : 2;
  const colorValues =
    colorField &&
    ["integer", "number", "decimal"].includes(colorField.column.type)
      ? colorField.dataset.rows.flatMap((row) => {
          const n = rowValue(colorField, row);
          return n == null ? [] : [n];
        })
      : null;
  const rampField = colorField ?? v;
  const rampOf = (low: number, high: number) =>
    Number.isFinite(low) && Number.isFinite(high)
      ? {
          min: formatted(props, rampField, low),
          max: formatted(props, rampField, high),
        }
      : undefined;
  const signSwatches = (low: number, high: number) =>
    [low, 0, high]
      .filter((value, i) => i === 1 || (i === 0 ? value < 0 : value > 0))
      .map((value) => ({
        text: formatted(props, rampField, value),
        color: signColor(value),
        opacity: 1,
      }));
  // A bubble's area carries its value, so only a colour field has a scale.
  let ramp: { min: string; max: string } | undefined;
  let swatches: { text: string; color: string; opacity: number }[] | undefined;
  if (colorValues) {
    const low = Math.min(...colorValues);
    const high = Math.max(...colorValues);
    if (low < 0) swatches = signSwatches(low, high);
    else ramp = rampOf(low, high);
  } else if (mapping) {
    // The legend's label names the field, so each swatch gives only a value.
    const named = new Map(
      visible.flatMap(({ row }) => {
        const appearance = mapping(row);
        return appearance && colorField
          ? [[appearance.text, label(colorField, row, locale, visual)] as const]
          : [];
      }),
    );
    swatches = uniqueColors.slice(0, focus ? 12 : 4).map((appearance) => ({
      text: named.get(appearance.text) ?? appearance.text,
      color: appearance.color,
      opacity: appearance.opacity,
    }));
  } else if (model.presetId !== "bubble-matrix") {
    if (diverging) swatches = signSwatches(min, max);
    else if (perArea) {
      const density = new Intl.NumberFormat(locale, {
        notation: "compact",
        maximumSignificantDigits: 2,
      });
      ramp = { min: density.format(low), max: density.format(high) };
    } else ramp = rampOf(low, high);
  }
  const gold = canvasComparisonColor(0, 1);
  const ringed = visible.some(({ row }) => (priorValue(row) ?? 0) > 0);
  const matrixLegend: CanvasSpatialLegend = {
    kind: "ramp",
    // A bubble's size needs no scale, so without colours there is no name.
    label: perArea
      ? `${v.column.label} · ${renderCopy(locale).perArea}`
      : ramp || swatches
        ? axisLabel(rampField)
        : "",
    ...(ringed
      ? {
          marker: {
            label: chartReferenceLabels(props.messages).previous,
            color: gold,
            shape: "ring" as const,
          },
        }
      : {}),
    scope: model.presetId ?? undefined,
    srOnly: activeHours,
    ramp,
    swatches,
    notes: [
      ...(all.length > cap ? [`${visible.length}/${all.length}`] : []),
      ...(values.length < all.length
        ? [`${all.length - values.length} × —`]
        : []),
      ...outsideGrid(v, locale),
    ],
  };
  const axisTexts: CanvasSpatialText[] = [];
  if (titleX)
    axisTexts.push({
      key: "title-x",
      x: left + matrixWidth / 2,
      y: box.height - 3,
      anchor: "middle",
      text: svgFit(titleX, matrixWidth),
    });
  if (titleY)
    axisTexts.push({
      key: "title-y",
      transform: `translate(10 ${top + matrixHeight / 2}) rotate(-90)`,
      anchor: "middle",
      text: svgFit(titleY, matrixHeight),
    });
  for (const [f, t, tick] of ticks(across, xs, xKeys, true))
    axisTexts.push({
      key: `x:${f}`,
      x: left + f * matrixWidth,
      y: bottom + tickFont + 3,
      // The last tick ends at the edge rather than being cut by it.
      anchor:
        f * matrixWidth + svgTextWidth(tick, tickFont) / 2 > matrixWidth + 4
          ? "end"
          : "middle",
      hint: t !== tick ? t : null,
      mono: activeHours,
      text: tick,
    });
  for (const [f, t, tick] of ticks(down, ys, yKeys, false))
    axisTexts.push({
      key: `y:${f}`,
      x: left - 6,
      y: top + (ys.length ? 1 - f : f) * matrixHeight + tickFont / 2 - 1,
      anchor: "end",
      hint: t !== tick ? t : null,
      text: tick,
    });
  const marks: CanvasSpatialMark[] = visible.map(
    ({ row, key, label: title, exact, value }): CanvasSpatialMark => {
      const xb = canvasInterval(canvasFieldValue(across, row));
      const yb = canvasInterval(canvasFieldValue(down, row));
      const posX =
        left +
        matrixWidth *
          (xb
            ? coordinate(xs, xb.lower)
            : (axisX.get(fieldKey(across, row)) ?? 0) / xKeys.length);
      const posY =
        top +
        matrixHeight *
          (yb
            ? 1 - coordinate(ys, yb.upper)
            : (axisY.get(fieldKey(down, row)) ?? 0) / yKeys.length);
      const width =
        matrixWidth *
        (xb
          ? coordinate(xs, xb.upper) - coordinate(xs, xb.lower)
          : 1 / xKeys.length);
      const height =
        matrixHeight *
        (yb
          ? coordinate(ys, yb.upper) - coordinate(ys, yb.lower)
          : 1 / yKeys.length);
      const appearance = mapping?.(row);
      const text = `${title}: ${exact}${appearance ? `; ${appearance.text}` : ""}`;
      const day = activeHours ? rowValue(x, row) : null;
      const hour = activeHours ? rowValue(y, row) : null;
      const hh = (n: number) => `${String(n).padStart(2, "0")}:00`;
      const priorRows =
        previous && value != null
          ? previous.rows(key, value, previous.get(row))
          : [];
      const tip = tips.add(
        day != null && hour != null
          ? {
              title: `${weekdayLong.format(WEEK_ORIGIN + day * DAY)} ${hh(hour)}–${hh(hour + 1)}`,
              rows: [{ label: v.column.label, value: exact }, ...priorRows],
            }
          : {
              title,
              rows: [
                {
                  label: v.column.label,
                  value: exact,
                  color: appearance?.color,
                },
                ...priorRows,
                ...(appearance && colorField
                  ? [
                      {
                        label: colorField.column.label,
                        value: label(colorField, row, locale, visual),
                      },
                    ]
                  : []),
              ],
            },
      );
      if (model.presetId === "bubble-matrix" && value != null && value >= 0) {
        const radiusOf = (amount: number) =>
          maxSize > 0
            ? Math.max(0, Math.min(width, height) / 2 - 4) *
              Math.sqrt(amount / maxSize)
            : 0;
        const radius = radiusOf(value);
        const before = priorValue(row) ?? 0;
        return {
          kind: "bubble",
          key,
          tip,
          cell: {
            x: posX,
            y: posY,
            width,
            height,
            color: "var(--color-muted)",
            opacity: 0.5,
            gap: 2,
            text,
          },
          cx: posX + width / 2,
          cy: posY + height / 2,
          r: Math.max(0, radius),
          fill: appearance?.color ?? "var(--color-chart-3)",
          fillOpacity: appearance?.opacity,
          ring: Boolean(appearance?.missing),
          ...(before > 0
            ? { prior: { r: radiusOf(before), color: gold } }
            : {}),
        };
      }
      return {
        kind: "rect",
        key,
        x: posX,
        y: posY,
        width,
        height,
        color: value == null ? "var(--color-muted)" : ramped(value, row),
        opacity:
          diverging && value != null && value !== 0
            ? 0.3 + (0.7 * Math.abs(value)) / Math.max(-min, max)
            : undefined,
        hatch: value == null,
        gap,
        tip,
        text,
      };
    },
  );
  return {
    name,
    cells: all,
    drawing: {
      axes: {
        scope: model.presetId ?? undefined,
        fontSize: tickFont,
        texts: axisTexts,
      },
      marks,
      tips: tips.list,
    },
    legend: matrixLegend,
  };
}

/** What each cell of a 2D histogram is shaded by: count per unit of area. */
function binShades(props: CanvasSpatialProps): number[] {
  const x = props.model.roles.binX?.[0];
  const y = props.model.roles.binY?.[0];
  const v = props.model.roles.frequency?.[0];
  if (!x || !y || !v) return [];
  const cells = v.dataset.rows.flatMap((row) => {
    const a = canvasInterval(canvasFieldValue(x, row));
    const b = canvasInterval(canvasFieldValue(y, row));
    const value = rowValue(v, row);
    return a && b && value != null
      ? [{ value, area: (a.upper - a.lower) * (b.upper - b.lower) }]
      : [];
  });
  const areas = cells.map(({ area }) => area);
  const perArea =
    areas.every((area) => area > 0) &&
    Math.max(...areas) > Math.min(...areas) * 1.0001;
  return cells.map(({ value, area }) => (perArea ? value / area : value));
}

/** A field's values as rows of another field, to seed its categories. */
function seed(
  from: CanvasBoundField,
  to: CanvasBoundField,
): readonly DatasetRow[] {
  return from.dataset.rows.map((row) => ({
    key: [],
    values: { [to.ref.fieldId]: canvasFieldValue(from, row) },
  }));
}

/**
 * A compared heatmap or 2D histogram draws both periods as small multiples on
 * one colour scale and one set of categories, side by side where the card is
 * wide and stacked otherwise.
 */
function comparedMatrixPlot(
  props: CanvasSpatialProps,
  name: string,
  box: CanvasSpatialBox,
): SpatialScene | null {
  const histogram = props.model.presetId === "histogram-2d";
  const before: CanvasSpatialProps = {
    ...props,
    model: {
      ...props.model,
      roles: completeReferenceRoles(props.model),
      referenceRoles: {},
    },
  };
  const names = histogram
    ? (["binX", "binY", "frequency"] as const)
    : (["x", "y", "value"] as const);
  const fields = (of: CanvasSpatialProps) =>
    names.map((role) => of.model.roles[role]?.[0]);
  const [x, y, v] = fields(props);
  const [px, py, pv] = fields(before);
  if (!x || !y || !v || !px || !py || !pv) return matrixPlot(props, name, box);
  const shades = (of: CanvasSpatialProps, field: CanvasBoundField) =>
    histogram
      ? binShades(of)
      : field.dataset.rows.flatMap((row) => rowValue(field, row) ?? []);
  const mine = shades(props, v);
  const theirs = shades(before, pv);
  if (!theirs.length) return matrixPlot(props, name, box);
  const beside = box.width > box.height * 1.4;
  const gap = 8;
  const heading = 14;
  const panel = {
    width: beside ? (box.width - gap) / 2 : box.width,
    height: (beside ? box.height : (box.height - gap) / 2) - heading,
  };
  // Both panels list this period's categories first, then the other's.
  const current = matrixPlot(props, name, panel, {
    shades: theirs,
    x: [...seed(x, x), ...seed(px, x)],
    y: [...seed(y, y), ...seed(py, y)],
  });
  const previous = matrixPlot(before, name, panel, {
    shades: mine,
    x: [...seed(x, px), ...seed(px, px)],
    y: [...seed(y, py), ...seed(py, py)],
  });
  if (!current || !previous) return matrixPlot(props, name, box);
  const panels = [
    {
      scene: current,
      title: props.messages.customDashboards.card.currentPeriod,
      dx: 0,
      dy: heading,
    },
    {
      scene: previous,
      title: chartReferenceLabels(props.messages).previous,
      dx: beside ? panel.width + gap : 0,
      dy: beside ? heading : panel.height + gap + heading * 2,
    },
  ];
  const texts: CanvasSpatialText[] = [];
  const marks: CanvasSpatialMark[] = [];
  const tips: SvgTip[] = [];
  for (const [index, { scene, title, dx, dy }] of panels.entries()) {
    const offset = tips.length;
    const { drawing } = scene;
    tips.push(...drawing.tips);
    texts.push({
      key: `${index}:period`,
      x: dx + panel.width / 2,
      y: dy - 4,
      anchor: "middle",
      text: title,
    });
    for (const text of drawing.axes?.texts ?? [])
      texts.push({
        ...text,
        key: `${index}:${text.key}`,
        ...(text.transform
          ? { transform: `translate(${dx} ${dy}) ${text.transform}` }
          : { x: (text.x ?? 0) + dx, y: (text.y ?? 0) + dy }),
      });
    for (const mark of drawing.marks)
      if (mark.kind === "rect")
        marks.push({
          ...mark,
          key: `${index}:${mark.key}`,
          x: mark.x + dx,
          y: mark.y + dy,
          tip: mark.tip === undefined ? undefined : mark.tip + offset,
        });
  }
  return {
    ...current,
    drawing: {
      axes: {
        scope: current.drawing.axes?.scope,
        fontSize: SVG_AXIS_FONT,
        texts,
      },
      marks,
      tips,
    },
  };
}

function calendarIndex(epoch: number, zone: string): number | null {
  let date: Intl.DateTimeFormatPart[];
  try {
    date = new Intl.DateTimeFormat("en", {
      timeZone: zone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
    }).formatToParts(epoch);
  } catch {
    return null;
  }
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(date.find((part) => part.type === type)?.value);
  const result = new Date(0);
  result.setUTCFullYear(get("year"), get("month") - 1, get("day"));
  return Number.isFinite(result.getTime())
    ? Math.floor(result.getTime() / DAY)
    : null;
}

/**
 * Whether a day without a row means zero: a count or a sum read whole. A
 * native comparison reports its completeness as unknown, but is never cut.
 */
function zeroFilled(field: CanvasBoundField, reference = false) {
  const { column, dataset } = field;
  const { completeness, truncated, cursor, provenance } = dataset.metadata;
  return (
    !truncated &&
    !cursor &&
    completeness !== "partial" &&
    (reference || completeness === "complete") &&
    provenance !== "derived" &&
    column.semanticType !== "rank" &&
    (column.additivity === "additive" || column.unit === "count")
  );
}

/** Rows by the civil day their time falls on. */
function rowsByDay(
  time: CanvasBoundField,
  rows: readonly DatasetRow[],
  zone: string,
): Map<number, DatasetRow[]> {
  const days = new Map<number, DatasetRow[]>();
  for (const row of rows) {
    const point = rowValue(time, row);
    if (point == null) continue;
    const civil = calendarIndex(point, zone);
    if (civil == null) continue;
    const list = days.get(civil);
    if (list) list.push(row);
    else days.set(civil, [row]);
  }
  return days;
}

/** A day's value: its one row, or the sum of an additive field's rows. */
function dayValue(
  field: CanvasBoundField,
  rows: readonly DatasetRow[],
): number | null {
  return rows.reduce<number | null>((sum, row) => {
    const value = rowValue(field, row);
    return value === null ? sum : (sum ?? 0) + value;
  }, null);
}

/** Why the data cannot be drawn a day at a time, if it cannot. */
function calendarNotice(props: CanvasSpatialProps): string | null {
  const time = props.model.roles.date?.[0];
  const value = props.model.roles.value?.[0];
  const window = time?.dataset.metadata.window;
  if (!time || !value || !window) return null;
  const { grain } = time.dataset.metadata;
  const coarse = grain === "week" || grain === "month";
  const fine =
    grain === "minute" ||
    grain === "hour" ||
    [...rowsByDay(time, value.dataset.rows, window.timeZone).values()].some(
      (rows) => rows.length > 1,
    );
  return coarse || (fine && value.column.additivity !== "additive")
    ? renderCopy(props.locale).dailyOnly
    : null;
}

function calendarPlot(
  props: CanvasSpatialProps,
  name: string,
  box: CanvasSpatialBox,
): SpatialScene | null {
  const { model, focus, locale } = props;
  const time = model.roles.date?.[0];
  const value = model.roles.value?.[0];
  if (!time || !value || !sameCanvasDataset([time, value])) return null;
  const window = time.dataset.metadata.window;
  if (!window || calendarNotice(props)) return null;
  const end = calendarIndex(window.toMs - 1, window.timeZone);
  const start = calendarIndex(window.fromMs, window.timeZone);
  const today = calendarIndex(Date.now(), window.timeZone);
  if (end == null || start == null || today == null || end < start) return null;
  const weekday = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    timeZone: "UTC",
  });
  const left =
    Math.max(
      ...[0, 2, 4].map((day) =>
        svgTextWidth(weekday.format(WEEK_ORIGIN + day * DAY)),
      ),
    ) + 8;
  const top = SVG_AXIS_FONT + 6;
  // Whole weeks fill the card, ending at the range's last day; a long range
  // shrinks the cells down to 10px before it drops any.
  const mondayOf = (day: number) =>
    day - ((new Date(day * DAY).getUTCDay() + 6) % 7);
  const available = box.width - left - PAD;
  const range = focus ? Math.min(366, end - start + 1) : end - start + 1;
  const needed = Math.ceil((end - mondayOf(end - range + 1) + 1) / 7);
  const cellSize = Math.max(
    4,
    Math.min(
      28,
      (box.height - top - PAD) / 7,
      Math.max(10, available / needed),
    ),
  );
  const numberOfWeeks = Math.max(1, Math.floor(available / cellSize + 1e-6));
  const gridStart = mondayOf(end) - (numberOfWeeks - 1) * 7;
  const first = Math.max(start, gridStart, end - range + 1);
  const days = Array.from(
    { length: end - first + 1 },
    (_, index) => first + index,
  );
  const gridDays = Array.from(
    { length: end - gridStart + 1 },
    (_, index) => gridStart + index,
  );
  const nameDate = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  const byDay = rowsByDay(time, value.dataset.rows, window.timeZone);
  const fill = zeroFilled(value);
  const rows = new Map<number, ValueRow>();
  for (const day of days) {
    const found = byDay.get(day);
    // A day that has not begun is unknown, not zero.
    if (!found && !(fill && day <= today)) continue;
    const amount = found ? dayValue(value, found) : 0;
    rows.set(day, {
      row: found?.[0] ?? { key: [], values: {} },
      key: String(day),
      label: nameDate.format(day * DAY),
      exact:
        found?.length === 1
          ? label(value, found[0]!, locale, model.visual)
          : amount === null
            ? "—"
            : formatted(props, value, amount),
      value: amount,
    });
  }
  const twin = referenceTwin(props, value);
  const priorRows = twin ? referenceRows(props, value, true) : null;
  const priorDays = priorRows
    ? rowsByDay(time, priorRows, window.timeZone)
    : null;
  const priorFill = twin ? zeroFilled(twin, true) : false;
  const polarity = canvasMetricPolarity(value, model.visual);
  const compared = (day: number, current: number) => {
    if (!twin || !priorDays) return [];
    const found = priorDays.get(day);
    const amount = found
      ? dayValue(twin, found)
      : priorFill
        ? 0
        : (null as number | null);
    return referenceTipRows(
      props,
      String(day),
      current,
      amount === null
        ? undefined
        : { value: amount, text: formatted(props, value, amount) },
      canvasComparisonColor(0, 1),
      polarity,
    );
  };
  // The period before falls on the cells ahead of the range, at its own dates.
  const twinTime = referenceTwin(props, time);
  const priorWindow = twinTime?.dataset.metadata.window;
  const earlier = new Map<number, number>();
  if (twin && twinTime && priorWindow) {
    const found = rowsByDay(twinTime, twin.dataset.rows, window.timeZone);
    const from = calendarIndex(priorWindow.fromMs, window.timeZone);
    const to = calendarIndex(priorWindow.toMs - 1, window.timeZone);
    if (from != null && to != null)
      for (const day of gridDays) {
        if (day < from || day > to || day >= start) continue;
        const listed = found.get(day);
        const amount = listed ? dayValue(twin, listed) : priorFill ? 0 : null;
        if (amount !== null) earlier.set(day, amount);
      }
  }
  const stats = [
    ...[...rows.values()].flatMap((row) =>
      row.value == null ? [] : [row.value],
    ),
    ...earlier.values(),
  ];
  const monthName = new Intl.DateTimeFormat(locale, {
    month: "short",
    timeZone: "UTC",
  });
  const gridWidth = numberOfWeeks * cellSize;
  const originX = left + Math.max(0, (box.width - left - PAD - gridWidth) / 2);
  const gridHeight = 7 * cellSize;
  const originY = top + Math.max(0, (box.height - top - PAD - gridHeight) / 2);
  const shownLabel = `${name} · ${nameDate.format(first * DAY)}–${nameDate.format(end * DAY)}`;
  const low = Math.min(...stats);
  const high = Math.max(...stats);
  const tips = new Tips();
  const months = gridDays.flatMap((day, index) => {
    const date = new Date(day * DAY);
    if (date.getUTCDate() !== 1 && index !== 0) return [];
    const column = Math.floor(index / 7);
    return [{ day, column, text: monthName.format(date) }];
  });
  const axisTexts: CanvasSpatialText[] = [
    ...[0, 2, 4].map((day) => ({
      key: `day:${day}`,
      x: originX - 6,
      y: originY + (day + 0.5) * cellSize + 4,
      anchor: "end" as const,
      text: weekday.format(WEEK_ORIGIN + day * DAY),
    })),
    // A cut first month yields its place to the whole one right after it.
    ...months
      .filter(({ column }, i, list) => {
        const next = list[i + 1];
        return !next || next.column - column >= 3;
      })
      .map(({ day, column, text }) => ({
        key: `month:${day}`,
        x: originX + column * cellSize,
        y: originY - 5,
        text,
      })),
  ];
  const previousName = chartReferenceLabels(props.messages).previous;
  const marks: CanvasSpatialMark[] = gridDays.map(
    (day, index): CanvasSpatialMark => {
      const cell = {
        kind: "rect" as const,
        key: String(day),
        x: originX + Math.floor(index / 7) * cellSize,
        y: originY + (index % 7) * cellSize,
        width: cellSize,
        height: cellSize,
        gap: 2,
      };
      const date = nameDate.format(day * DAY);
      if (day < first) {
        const amount = earlier.get(day);
        // Outside the range: the grid's blank cell.
        if (amount === undefined)
          return {
            ...cell,
            color: "var(--color-muted)",
            text: date,
          };
        const exact = formatted(props, value, amount);
        return {
          ...cell,
          color: svgHeatColor(coordinate(stats, amount)),
          outline: canvasComparisonColor(0, 1),
          tip: tips.add({
            title: `${date} · ${previousName}`,
            rows: [{ label: value.column.label, value: exact }],
          }),
          text: `${date}: ${exact}`,
        };
      }
      const found = rows.get(day);
      return {
        ...cell,
        color:
          found?.value == null
            ? "var(--color-muted)"
            : svgHeatColor(coordinate(stats, found.value)),
        hatch: found?.value == null,
        tip: tips.add({
          title: date,
          rows: [
            { label: value.column.label, value: found?.exact ?? "—" },
            ...(found?.value == null ? [] : compared(day, found.value)),
          ],
        }),
        text: `${date}: ${found?.exact ?? "—"}`,
      };
    },
  );
  const total = end - start + 1;
  return {
    name: shownLabel,
    cells: [...rows.values()],
    drawing: {
      axes: { fontSize: SVG_AXIS_FONT, texts: axisTexts },
      marks,
      tips: tips.list,
    },
    legend:
      stats.length > 0
        ? {
            kind: "ramp",
            label: value.column.label,
            plain: true,
            ...(earlier.size
              ? {
                  marker: {
                    label: previousName,
                    color: canvasComparisonColor(0, 1),
                    shape: "outline" as const,
                  },
                }
              : {}),
            ...(days.length < total
              ? { notes: [`${days.length}/${total}`] }
              : {}),
            ramp: {
              min: formatted(props, value, low),
              max: formatted(props, value, high),
            },
          }
        : undefined,
  };
}

interface WeightedLeaf extends LabeledCell {
  readonly keyParts: readonly DatasetValue[];
  readonly labels: readonly string[];
  readonly weight: number;
  readonly source: DatasetRow;
}

function weightedRows(
  fields: readonly CanvasBoundField[],
  weight: CanvasBoundField,
  locale: Locale,
  visual: VisualizationV2,
): WeightedLeaf[] | null {
  if (fields.length === 0 || !sameCanvasDataset([...fields, weight]))
    return null;
  const rows: WeightedLeaf[] = [];
  for (const row of weight.dataset.rows) {
    const number = rowValue(weight, row);
    if (number == null || number < 0) return null;
    const keyParts = fields.map((field) => canvasFieldValue(field, row));
    const labels = fields.map((field) => label(field, row, locale, visual));
    rows.push({
      key: createDatasetKey(keyParts),
      keyParts,
      labels,
      label: labels.join(" / "),
      exact: label(weight, row, locale, visual),
      weight: number,
      source: row,
    });
  }
  return new Set(rows.map(({ key }) => key)).size === rows.length ? rows : null;
}

/** Rows and columns that hold the cells without a part-filled last row. */
function waffleGrid(count: number) {
  let lines = Math.max(1, Math.floor(Math.sqrt(count)));
  while (count % lines) lines--;
  // A count with no near-square factors keeps a near-square grid instead.
  if (count / lines > lines * 2.5) {
    const columns = Math.ceil(Math.sqrt(count));
    return { columns, lines: Math.ceil(count / columns) };
  }
  return { columns: count / lines, lines };
}

/** Cells per slice by largest remainder, so they add up to the grid. */
function waffleCells(
  slices: readonly { readonly key: string; readonly share: number }[],
  count: number,
): number[] {
  const parts = slices.map((slice, at) => {
    const exact = slice.share * count;
    return { at, key: slice.key, n: Math.floor(exact), rest: exact % 1 };
  });
  const left = count - parts.reduce((sum, part) => sum + part.n, 0);
  const ranked = [...parts].sort(
    (a, b) => b.rest - a.rest || (a.key < b.key ? -1 : 1),
  );
  for (const part of ranked.slice(0, left)) part.n++;
  return parts.flatMap((part) => Array<number>(part.n).fill(part.at));
}

/** A grid of squares beside the list of the parts they stand for. */
function WafflePlot(props: CanvasSpatialProps & { readonly name: string }) {
  const { model, locale, messages, size, focus, name } = props;
  const weight = model.roles.weight?.[0];
  const slices = shareSlices(props);
  if (!weight || !slices.length) return <Unsupported />;
  const listed = new Set(slices.map(({ key }) => key));
  const previous = new Map(
    shareSlices(props, true, listed.has("other:rest") ? listed : undefined).map(
      (slice) => [slice.key, slice] as const,
    ),
  );
  const compared = previous.size > 0;
  const copy = messages.customDashboards;
  const reference = chartReferenceLabels(messages);
  const polarity = canvasMetricPolarity(weight, model.visual);
  const count =
    model.visual.mode === "preset"
      ? (model.visual.options.waffleCells ?? 100)
      : 100;
  const grid = waffleGrid(count);
  const amount = (value: number, part: number) =>
    `${formatted(props, weight, value)} · ${percentFormatWithOneDecimal(locale, part)}`;
  return (
    <CanvasWaffleChart
      label={name}
      cells={waffleCells(slices, count)}
      columns={grid.columns}
      lines={grid.lines}
      compact={size === "cube" && !focus}
      compared={compared}
      onSelect={plotSelect(props)}
      slices={slices.map((slice) => {
        const before = previous.get(slice.key);
        return {
          ...slice,
          shareText: percentFormatWithOneDecimal(locale, slice.share),
          select: props.onSelect ? slice.select : undefined,
          change: compared ? (
            <CanvasShareChange
              current={slice.share}
              reference={before?.share}
              label={copy.comparedToPrevious}
              fresh={copy.card?.newInPeriod}
              polarity={polarity}
            />
          ) : undefined,
          tip: {
            title: slice.label,
            rows: [
              {
                label: weight.column.label,
                value: amount(slice.value, slice.share),
                color: slice.color,
              },
              ...(before
                ? [
                    {
                      label: reference.previous,
                      value: amount(before.value, before.share),
                      color: canvasComparisonColor(0, 1),
                    },
                    {
                      label: reference.change,
                      value: formatCanvasSignedChange(
                        slice.share - before.share,
                      ),
                      color: "transparent",
                    },
                  ]
                : []),
            ],
          },
        };
      })}
    />
  );
}

interface TreeNode {
  key: string;
  label: string;
  path: readonly DatasetValue[];
  sum: number;
  exact?: string;
  children: Map<string, TreeNode>;
}

function treeOf(rows: readonly WeightedLeaf[]): TreeNode {
  const root: TreeNode = {
    key: "root",
    label: "",
    path: [],
    sum: 0,
    children: new Map(),
  };
  for (const row of rows) {
    let parent = root;
    parent.sum += row.weight;
    for (const [index, value] of row.keyParts.entries()) {
      const key = createDatasetKey([value]);
      let child = parent.children.get(key);
      if (!child) {
        const path = row.keyParts.slice(0, index + 1);
        child = {
          key: createDatasetKey(path),
          path,
          label: row.labels[index] ?? "",
          sum: 0,
          children: new Map(),
        };
        parent.children.set(key, child);
      }
      child.sum += row.weight;
      if (index === row.keyParts.length - 1) child.exact = row.exact;
      parent = child;
    }
  }
  return root;
}

/**
 * Last period's value for every node, from a tree of the previous period's
 * own rows, so what has since disappeared still counts towards its group.
 * Nothing when the header comparison is off.
 */
function previousNodes(
  props: CanvasSpatialProps,
  weight: CanvasBoundField,
  dimensions: readonly CanvasBoundField[],
) {
  const prior = referenceRows(props, weight);
  const twin = referenceTwin(props, weight);
  const twins = dimensions.map((field) => referenceTwin(props, field));
  if (!prior || !twin || twins.some((field) => !field)) return null;
  const sums = new Map<string, number>();
  let all: number | undefined;
  for (const row of prior) {
    const value = rowValue(twin, row);
    if (value === null) continue;
    all = (all ?? 0) + value;
    const path = twins.map((field) => canvasFieldValue(field, row));
    for (let depth = 1; depth <= path.length; depth++) {
      const key = createDatasetKey(path.slice(0, depth));
      sums.set(key, (sums.get(key) ?? 0) + value);
    }
  }
  const polarity = canvasMetricPolarity(weight, props.model.visual);
  const color = canvasComparisonColor(0, 1);
  return {
    polarity,
    total: all,
    /** The whole before, when its categories' coverage is known. */
    whole:
      all !== undefined && twin.dataset.metadata.categoryShare
        ? canvasPreviousShareWhole(twin, all)?.whole
        : undefined,
    /** What the whole before leaves beside the categories listed now. */
    rest(current: number, listed: readonly WeightedLeaf[]) {
      if (this.whole === undefined) return [];
      const value =
        this.whole -
        listed.reduce((sum, row) => sum + (sums.get(row.key) ?? 0), 0);
      return referenceTipRows(
        props,
        "other:rest",
        current,
        { value, text: formatted(props, weight, value) },
        color,
        polarity,
      );
    },
    rows: (node: Pick<TreeNode, "key" | "sum">) => {
      const value = sums.get(node.key);
      return referenceTipRows(
        props,
        node.key,
        node.sum,
        value === undefined
          ? undefined
          : { value, text: formatted(props, weight, value) },
        color,
        polarity,
      );
    },
  };
}

function hierarchyPlot(
  props: CanvasSpatialProps,
  name: string,
  box: CanvasSpatialBox,
): SpatialScene | null {
  const { model, locale, focus } = props;
  const fields =
    model.presetId === "mosaic"
      ? [model.roles.categoryX?.[0], model.roles.categoryY?.[0]]
      : (model.roles.hierarchy ?? []);
  const weight = model.roles.weight?.[0];
  if (!weight || fields.some((field) => !field)) return null;
  const dimensions = fields.filter(
    (field): field is CanvasBoundField => !!field,
  );
  const rows = weightedRows(dimensions, weight, locale, model.visual);
  if (!rows) return null;
  const colorField = model.roles.color?.[0];
  if (colorField && !sameCanvasDataset([...dimensions, weight, colorField]))
    return null;
  const mapping = mappedColor(colorField, locale, model.visual);
  const colorByKey = new Map(
    rows.map((row) => [row.key, mapping?.(row.source)]),
  );
  const tree = treeOf(rows);
  if (!(tree.sum > 0) || !Number.isFinite(tree.sum)) return null;
  const marks: CanvasSpatialMark[] = [];
  const labels: CanvasSpatialMark[] = [];
  const kind = model.presetId ?? "treemap";
  const depthLimit = Math.max(1, dimensions.length);
  const scope = dimensions[0]?.column.dimensionIdentity ?? "hierarchy";
  const previous = previousNodes(props, weight, dimensions);
  const share = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  });
  const tips = new Tips();
  const insideWidth = box.width - PAD * 2;
  // A mosaic's columns are named under the plot.
  const axisHeight = kind === "mosaic" ? 16 : 0;
  const insideHeight = box.height - PAD * 2 - axisHeight;
  // A ranked breakdown is a share of its whole, not of the rows it returned.
  const whole = canvasShareWhole(weight, tree.sum);
  const total = whole && whole.whole > 0 ? whole.whole : tree.sum;
  const rest = whole && whole.rest > total * 1e-9 ? whole.rest : 0;
  const topColor = canvasCategoryPalette(
    scope,
    [...tree.children.values()].map((item) => item.path.slice(0, 1)),
  );
  const leaves: TreeNode[] = [];
  const collectLeaves = (node: TreeNode): void => {
    for (const child of node.children.values()) {
      if (child.children.size === 0) leaves.push(child);
      else collectLeaves(child);
    }
  };
  if (kind === "mosaic") collectLeaves(tree);
  const columns = [...tree.children.values()];
  const restLabel = whole?.unlisted
    ? props.messages.customDashboards.fullCategoryOther
    : props.messages.customDashboards.other;
  if (rest) {
    tree.children.set("other:rest", {
      key: "other:rest",
      path: [datasetValue("other:rest")],
      label: restLabel,
      sum: rest,
      children: new Map(),
    });
    tree.sum = total;
  }
  // A mosaic's cells are coloured by their Y category.
  const leafColor = canvasCategoryPalette(
    dimensions[1]?.column.dimensionIdentity ?? scope,
    leaves.map((leaf) => leaf.path.slice(-1)),
  );

  function draw(
    parent: TreeNode,
    depth: number,
    x: number,
    y: number,
    width: number,
    height: number,
    angleStart: number,
    angleEnd: number,
    parents: readonly string[] = [],
  ): void {
    let portion = 0;
    for (const item of parent.children.values()) {
      if (!(item.sum > 0)) continue;
      const fraction = item.sum / parent.sum;
      const other = item.key === "other:rest";
      const color = other
        ? OTHER_COLOR
        : kind === "mosaic" && item.children.size === 0
          ? leafColor(item.path.slice(-1)).color
          : topColor(item.path.slice(0, 1)).color;
      const appearance = colorByKey.get(item.key);
      const shown = item.exact ?? formatted(props, weight!, item.sum);
      // Cells carry no group name of their own, so the tip gives the path.
      const path = [...parents, item.label];
      const title = path.join(" / ");
      const text = `${title}: ${shown}${appearance ? `; ${appearance.text}` : ""}`;
      const priorRows = !previous
        ? []
        : other
          ? previous.rest(rest, rows!)
          : previous.rows(item);
      const change = priorRows.find((row) =>
        row.key.endsWith(":change"),
      )?.value;
      const tip = tips.add({
        title,
        rows: [
          {
            label: weight.column.label,
            value: shown,
            color: appearance?.color ?? color,
          },
          ...(whole
            ? [{ label: "%", value: share.format(item.sum / total) }]
            : []),
          ...priorRows,
          ...(appearance ? [{ label: "", value: appearance.text }] : []),
        ],
      });
      const a = angleStart + (angleEnd - angleStart) * portion;
      const b = angleStart + (angleEnd - angleStart) * (portion + fraction);
      if (kind === "icicle") {
        const rowHeight = insideHeight / depthLimit;
        const at = [
          x + width * portion,
          PAD + rowHeight * depth,
          width * fraction,
          rowHeight,
        ] as const;
        marks.push({
          kind: "rect",
          key: item.key,
          x: at[0],
          y: at[1],
          width: at[2],
          height: at[3],
          color,
          gap: 2,
          tip,
          text,
        });
        labels.push({
          kind: "label",
          key: item.key,
          x: at[0],
          y: at[1],
          width: at[2],
          height: at[3],
          name: item.label,
          value: shown,
          change,
          color,
        });
        draw(
          item,
          depth + 1,
          x + width * portion,
          y,
          width * fraction,
          height,
          a,
          b,
          path,
        );
      } else {
        const horizontal = depth % 2 === 0;
        const next = horizontal
          ? ([x + width * portion, y, width * fraction, height] as const)
          : ([x, y + height * portion, width, height * fraction] as const);
        if (item.children.size === 0) {
          marks.push({
            kind: "rect",
            key: item.key,
            x: next[0],
            y: next[1],
            width: next[2],
            height: next[3],
            color: appearance?.color ?? color,
            opacity: appearance?.opacity,
            pattern: appearance?.pattern,
            hatch: appearance?.missing,
            gap: 2,
            tip,
            text,
          });
          labels.push({
            kind: "label",
            key: item.key,
            x: next[0],
            y: next[1],
            width: next[2],
            height: next[3],
            name: item.label,
            value: shown,
            change,
            color: appearance?.color ?? color,
            opacity: appearance?.opacity,
          });
        }
        draw(item, depth + 1, ...next, a, b, path);
      }
      portion += fraction;
    }
  }

  draw(
    tree,
    0,
    PAD,
    PAD,
    insideWidth,
    insideHeight,
    -Math.PI / 2,
    Math.PI * 1.5,
  );
  const axisTexts: CanvasSpatialText[] = [];
  if (kind === "mosaic") {
    let left = PAD;
    for (const item of columns) {
      const width = (insideWidth * item.sum) / tree.sum;
      if (width >= 28) {
        const text = svgFit(item.label, width - 4);
        axisTexts.push({
          key: item.key,
          x: left + width / 2,
          y: box.height - PAD - 3,
          anchor: "middle",
          text,
          hint: text === item.label ? null : item.label,
        });
      }
      left += width;
    }
  }
  const numeric =
    !!colorField &&
    ["integer", "number", "decimal"].includes(colorField.column.type);
  // A mosaic's legend names its cells' colours: the colour field's values, or
  // else the Y categories.
  const named =
    kind === "mosaic" && colorField
      ? [
          ...new Map(
            rows.map((row) => {
              const key = fieldKey(colorField, row.source);
              return [
                key,
                {
                  key,
                  label: label(colorField, row.source, locale, model.visual),
                  color: colorByKey.get(row.key)!.color,
                },
              ];
            }),
          ).values(),
        ]
      : kind === "mosaic"
        ? [
            ...new Map(
              leaves.map((leaf) => {
                const key = createDatasetKey(leaf.path.slice(-1));
                return [
                  key,
                  {
                    key,
                    label: leaf.label,
                    color: leafColor(leaf.path.slice(-1)).color,
                  },
                ];
              }),
            ).values(),
          ]
        : columns.map((item) => ({
            key: item.key,
            label: item.label,
            color: topColor(item.path.slice(0, 1)).color,
          }));
  if (rest)
    named.push({ key: "other:rest", label: restLabel, color: OTHER_COLOR });
  const nested = columns.some((item) => item.children.size > 0);
  // A small tile is the chart alone, read by hovering.
  const bare = props.size === "cube" && !focus;
  const cap = focus ? 30 : props.size === "bigCube" ? 16 : 6;
  return {
    name,
    cells: rows,
    drawing: {
      axes: { fontSize: SVG_AXIS_FONT, texts: axisTexts },
      tips: tips.list,
      marks: [...marks, ...labels],
    },
    // Nested blocks carry values, not names, so their colours need a legend.
    legend: bare
      ? undefined
      : kind === "mosaic" && colorField && numeric
        ? numberScale(props, colorField)
        : nested
          ? {
              kind: "items",
              items: named.slice(0, cap),
              more: Math.max(0, named.length - cap),
              attributes: { "data-canvas-hierarchy-legend": kind },
            }
          : undefined,
  };
}

/**
 * Treemap and sunburst as a tree for the Recharts plot: each node with its
 * colour, exact value and tooltip, the same way the SVG layouts read them.
 */
export function canvasHierarchyScene(
  props: CanvasSpatialProps,
): (HierarchyScene & { cells: LabeledCell[] }) | null {
  const { model, locale, focus } = props;
  const kind = model.presetId;
  if (kind !== "treemap" && kind !== "sunburst") return null;
  const dimensions = model.roles.hierarchy ?? [];
  const weight = model.roles.weight?.[0];
  if (!weight || dimensions.length === 0) return null;
  const rows = weightedRows(dimensions, weight, locale, model.visual);
  if (!rows) return null;
  const colorField = model.roles.color?.[0];
  if (colorField && !sameCanvasDataset([...dimensions, weight, colorField]))
    return null;
  const mapping = mappedColor(colorField, locale, model.visual);
  const colorByKey = new Map(
    rows.map((row) => [row.key, mapping?.(row.source)]),
  );
  const tree = treeOf(rows);
  if (!(tree.sum > 0) || !Number.isFinite(tree.sum)) return null;
  const scope = dimensions[0]?.column.dimensionIdentity ?? "hierarchy";
  const previous = previousNodes(props, weight, dimensions);
  const share = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  });
  // A ranked breakdown is a share of its whole, not of the rows it returned.
  const whole = canvasShareWhole(weight, tree.sum);
  const total = whole && whole.whole > 0 ? whole.whole : tree.sum;
  const rest = whole && whole.rest > total * 1e-9 ? whole.rest : 0;
  const percent = (value: number) =>
    whole
      ? [
          {
            label: "%",
            value: share.format(value / total),
            color: "transparent",
          },
        ]
      : [];
  const sourceByKey = new Map(rows.map((row) => [row.key, row.source]));
  // One level names one category; a nested block would filter only its leaf.
  const single = dimensions.length === 1 && Boolean(props.onSelect);
  const topColor = canvasCategoryPalette(
    scope,
    [...tree.children.values()].map((item) => item.path.slice(0, 1)),
  );
  const build = (
    item: TreeNode,
    depth: number,
    parents: readonly string[],
  ): HierarchyNode => {
    const color = topColor(item.path.slice(0, 1)).color;
    const appearance = colorByKey.get(item.key);
    const shown = item.exact ?? formatted(props, weight, item.sum);
    const leaf = item.children.size === 0;
    const fill =
      kind === "treemap" && leaf ? (appearance?.color ?? color) : color;
    const priorRows = previous ? previous.rows(item) : [];
    return {
      key: item.key,
      name: item.label,
      size: item.sum,
      shown,
      color: fill,
      // Rings fade outwards; treemap leaves keep any mapped opacity.
      opacity:
        kind === "sunburst"
          ? 1 - depth * 0.18
          : leaf
            ? (appearance?.opacity ?? 1)
            : 1,
      hatch: kind === "treemap" && leaf && !!appearance?.missing,
      dash:
        kind === "treemap" && leaf
          ? strokeDash(appearance?.pattern)
          : undefined,
      tip: {
        // The whole path, so a leaf like "6.3" still names its group.
        title: [...parents, item.label].join(" / "),
        rows: [
          {
            label: weight.column.label,
            value: shown,
            color: appearance?.color ?? color,
          },
          ...percent(item.sum),
          ...priorRows,
          ...(appearance
            ? [{ label: "", value: appearance.text, color: "transparent" }]
            : []),
        ],
      },
      // The change printed inside large treemap blocks.
      change: priorRows.find((row) => row.key.endsWith(":change"))?.value,
      select:
        single && sourceByKey.has(item.key)
          ? selectCategory(dimensions[0], sourceByKey.get(item.key)!)
          : undefined,
      children: [...item.children.values()].map((child) =>
        build(child, depth + 1, [...parents, item.label]),
      ),
    };
  };
  const priorTotal = previous?.whole ?? previous?.total;
  const tops = [...tree.children.values()];
  const nested = tops.some((item) => item.children.size > 0);
  const restNode = (): HierarchyNode => {
    const copy = props.messages.customDashboards;
    const name = whole?.unlisted ? copy.fullCategoryOther : copy.other;
    const shown = formatted(props, weight, rest);
    const priorRows = previous?.rest(rest, rows) ?? [];
    return {
      key: "other:rest",
      name,
      size: rest,
      shown,
      color: OTHER_COLOR,
      opacity: 1,
      hatch: false,
      tip: {
        title: name,
        rows: [
          { label: weight.column.label, value: shown, color: OTHER_COLOR },
          ...percent(rest),
          ...priorRows,
        ],
      },
      change: priorRows.find((row) => row.key.endsWith(":change"))?.value,
      children: [],
    };
  };
  const nodes = tops.map((item) => build(item, 0, []));
  if (rest) nodes.push(restNode());
  const numeric =
    !!colorField &&
    ["integer", "number", "decimal"].includes(colorField.column.type);
  const named =
    kind === "treemap" && colorField
      ? numeric
        ? []
        : [
            ...new Map(
              rows.map((row) => {
                const key = fieldKey(colorField, row.source);
                return [
                  key,
                  {
                    key,
                    label: label(colorField, row.source, locale, model.visual),
                    color: colorByKey.get(row.key)!.color,
                  },
                ];
              }),
            ).values(),
          ]
      : kind === "sunburst" || nested
        ? nodes.map(({ key, name, color }) => ({ key, label: name, color }))
        : [];
  // A small tile is the chart alone, read by hovering.
  const bare = props.size === "cube" && !focus;
  const cap = focus ? 30 : props.size === "bigCube" ? 16 : 6;
  return {
    kind,
    nodes,
    depth: Math.max(1, dimensions.length),
    // The sunburst's hole carries the change of the whole.
    center:
      kind === "sunburst" && previous && priorTotal ? (
        <CanvasChangeBadge
          change={(total - priorTotal) / Math.abs(priorTotal)}
          polarity={previous.polarity}
          label={`${props.messages.dashboardHeader?.previousPeriod ?? ""} ${formatted(props, weight, priorTotal)}`.trim()}
          small
        />
      ) : undefined,
    // Leaves coloured by a field are explained by that field's values.
    legend: bare ? [] : named.slice(0, cap),
    more: bare ? 0 : Math.max(0, named.length - cap),
    scale:
      kind === "treemap" && colorField && numeric && !bare
        ? numberScale(props, colorField)
        : undefined,
    cells: rows,
  };
}

/** The ramp, or the two signs, that blocks coloured by a number read by. */
function numberScale(
  props: CanvasSpatialProps,
  field: CanvasBoundField,
): CanvasSpatialLegend | undefined {
  const values = field.dataset.rows.flatMap((row) => {
    const value = rowValue(field, row);
    return value == null ? [] : [value];
  });
  if (!values.length) return undefined;
  const low = Math.min(...values);
  const high = Math.max(...values);
  const text = (value: number) => formatted(props, field, value);
  return {
    kind: "ramp",
    label: field.column.label,
    ...(low < 0
      ? {
          swatches: [low, high].map((value) => ({
            text: text(value),
            color: resolveCanvasColor({
              kind: "semanticRole",
              role: value < 0 ? "negative" : "positive",
            }),
            opacity: 1,
          })),
        }
      : { ramp: { min: text(low), max: text(high) } }),
  };
}

/** The host's plain text for a plot that cannot be drawn. */
function Unsupported({ reason = "—" }: { readonly reason?: string }) {
  return (
    <p className="p-3 text-sm text-muted-foreground" role="status">
      {reason}
    </p>
  );
}

/**
 * Matrix, calendar, waffle and icicle / mosaic plots as a product-ui scene.
 * What does not depend on the box (cells, legend) comes from the design-size
 * build; `layout` rebuilds the marks for the measured box.
 */
function SpatialHost(props: CanvasSpatialProps & { readonly name: string }) {
  const { model, name, focus } = props;
  const build = (box: CanvasSpatialBox) =>
    model.family === "calendar"
      ? calendarPlot(props, name, box)
      : model.family === "hierarchy"
        ? hierarchyPlot(props, name, box)
        : model.presetId === "histogram-2d" || model.presetId === "heatmap"
          ? comparedMatrixPlot(props, name, box)
          : matrixPlot(props, name, box);
  const first = build(DESIGN);
  if (!first)
    return (
      <Unsupported
        reason={
          (model.family === "calendar" && calendarNotice(props)) || undefined
        }
      />
    );
  return (
    <CanvasSpatialChart
      scene={{
        name: first.name,
        cells: first.cells,
        legend: first.legend,
        layout: (box) => (build(box) ?? first).drawing,
      }}
      tableLimit={focus ? 1000 : 20}
    />
  );
}

export function CanvasSpatialPlot(props: CanvasSpatialProps) {
  const name = props.model.presetId
    ? canvasChartLabel(props.model.presetId, props.locale)
    : props.model.family;
  if (props.model.presetId === "treemap" || props.model.presetId === "sunburst")
    return <HierarchyHost {...props} name={name} />;
  if (props.model.presetId === "waffle")
    return <WafflePlot {...props} name={name} />;
  return <SpatialHost {...props} name={name} />;
}

function HierarchyHost(props: CanvasSpatialProps & { readonly name: string }) {
  const scene = useMemo(() => canvasHierarchyScene(props), [props]);
  if (!scene) return <Unsupported />;
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <CanvasHierarchyPlot scene={scene} onSelect={plotSelect(props)} />
      <CanvasAccessibleTable
        title={props.name}
        rows={scene.cells}
        limit={props.focus ? 1000 : 20}
      />
    </div>
  );
}
