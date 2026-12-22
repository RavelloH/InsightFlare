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
} from "@insightflare/product-ui/canvas-charts";

import {
  createDatasetKey,
  type DatasetRow,
  type DatasetValue,
} from "@/lib/analytics/dataset";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import type { VisualizationV2 } from "@/lib/custom-dashboards/contract/visualization-v2";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { canvasChartLabel } from "./canvas-editor-copy";
import {
  CanvasChangeBadge,
  canvasMetricPolarity,
} from "./canvas-metric-presentation";
import {
  canvasCategoryAppearance,
  canvasCategoryPalette,
  canvasComparisonColor,
  resolveCanvasColor,
} from "./canvas-palette";
import {
  referenceByRow,
  type ReferenceCell,
  referenceTipRows,
} from "./canvas-plot-fields";
import {
  CanvasHierarchyPlot,
  type HierarchyNode,
  type HierarchyScene,
} from "./canvas-plot-hierarchy";
import {
  SVG_AXIS_FONT,
  svgFit,
  svgHeatColor,
  svgNiceTicks,
  svgTextWidth,
  type SvgTip,
  svgTipFromText,
} from "./canvas-plot-svg-kit";
import {
  type CanvasBoundField,
  canvasFieldValue,
  canvasInterval,
  canvasNumber,
  type CanvasViewModel,
  formatCanvasCell,
  formatCanvasFieldCell,
  sameCanvasDataset,
} from "./canvas-view-model";
import { canvasValueText } from "./category-labels";

interface CanvasSpatialProps {
  readonly model: CanvasViewModel;
  readonly size: CardSize;
  readonly locale: Locale;
  readonly messages: AppMessages;
  readonly focus?: boolean;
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

  const cap = focus ? 1000 : size === "fat" ? 180 : 360;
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
  const sortKeys = (field: CanvasBoundField) => {
    const keys = [...new Set(visible.map(({ row }) => fieldKey(field, row)))];
    if (!activeHours) return keys;
    const order = new Map(
      visible.map(({ row }) => [
        fieldKey(field, row),
        rowValue(field, row) ?? 0,
      ]),
    );
    return keys.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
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
  const maxSize = Math.max(0, ...values);
  const maps = visible
    .map(({ row }) => mapping?.(row))
    .filter((appearance) => appearance !== undefined);
  const uniqueColors = [
    ...new Map(
      maps.map((appearance) => [appearance.text, appearance]),
    ).values(),
  ];
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const min = Math.min(...values);
  const max = Math.max(...values);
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
    visible.find(({ row }) => fieldKey(field, row) === key);
  const downLabels = ys.length
    ? []
    : yKeys.map((key) => {
        const sample = sampleOf(down, key);
        return sample ? tickLabel(down, sample.row) : "";
      });
  const titled = !activeHours;
  const tickFont = activeHours ? 10 : SVG_AXIS_FONT;
  const left = Math.round(
    Math.min(
      box.width * 0.3,
      Math.max(
        24,
        ...downLabels.map((text) => svgTextWidth(text, tickFont) + 8),
        ys.length ? svgTextWidth(compactTick.format(Math.max(...ys))) + 8 : 0,
      ),
    ) + (titled ? 14 : 0),
  );
  const top = 4;
  const bottom = box.height - (titled ? 32 : 16);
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
              ? svgTextWidth(tickLabel(field, sample.row), tickFont) + 8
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
      : left - (titled ? 20 : 6);
    return keys.flatMap((key, i) => {
      const sample = sampleOf(field, key);
      if (i % stride !== 0 || !sample) return [];
      const title = tickLabel(field, sample.row);
      return [[(i + 0.5) / keys.length, title, svgFit(title, budget)] as const];
    });
  }
  const tips = new Tips();
  const ramped = (value: number) =>
    svgHeatColor(max > min ? (value - min) / (max - min) : value > 0 ? 1 : 0);
  const gap = xs.length || ys.length ? 1 : 2;
  const legendLabel = axisLabel(colorField ?? v);
  const matrixLegend: CanvasSpatialLegend = {
    kind: "ramp",
    label: legendLabel,
    scope: model.presetId ?? undefined,
    srOnly: activeHours,
    ramp:
      !mapping && Number.isFinite(min) && Number.isFinite(max)
        ? { min: number.format(min), max: number.format(max) }
        : undefined,
    swatches: mapping
      ? uniqueColors.slice(0, focus ? 12 : 4).map((appearance) => ({
          text: appearance.text,
          color: appearance.color,
          opacity: appearance.opacity,
        }))
      : undefined,
    notes: [
      ...(all.length > cap ? [`${visible.length}/${all.length}`] : []),
      ...(values.length < all.length
        ? [
            `${all.length - values.length} × ${formatCanvasCell({ kind: "missing" }, locale, v.column)}`,
          ]
        : []),
    ],
  };
  const axisTexts: CanvasSpatialText[] = [];
  if (titled) {
    axisTexts.push(
      {
        key: "title-x",
        x: left + matrixWidth / 2,
        y: box.height - 3,
        anchor: "middle",
        text: svgFit(axisLabel(across), matrixWidth),
      },
      {
        key: "title-y",
        transform: `translate(10 ${top + matrixHeight / 2}) rotate(-90)`,
        anchor: "middle",
        text: svgFit(axisLabel(down), matrixHeight),
      },
    );
  }
  for (const [f, t, tick] of ticks(across, xs, xKeys, true))
    axisTexts.push({
      key: `x:${f}`,
      x: left + f * matrixWidth,
      y: bottom + tickFont + 3,
      anchor: "middle",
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
        const radius =
          maxSize > 0
            ? Math.max(0, Math.min(width, height) / 2 - 4) *
              Math.sqrt(value / maxSize)
            : 0;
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
        };
      }
      return {
        kind: "rect",
        key,
        x: posX,
        y: posY,
        width,
        height,
        color: value == null ? "var(--color-muted)" : ramped(value),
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

function calendarPlot(
  { model, focus, locale }: CanvasSpatialProps,
  name: string,
  box: CanvasSpatialBox,
): SpatialScene | null {
  const visual = model.visual;
  const time = model.roles.date?.[0];
  const value = model.roles.value?.[0];
  if (!time || !value || !sameCanvasDataset([time, value])) return null;
  const window = time.dataset.metadata.window;
  if (!window) return null;
  const rows = new Map<number, ValueRow>();
  for (const row of value.dataset.rows) {
    const point = rowValue(time, row);
    if (point == null) continue;
    const civil = calendarIndex(point, window.timeZone);
    if (civil == null || rows.has(civil)) return null;
    rows.set(civil, {
      row,
      key: String(civil),
      label: label(time, row, locale, visual),
      exact: label(value, row, locale, visual),
      value: rowValue(value, row),
    });
  }
  const end = calendarIndex(window.toMs - 1, window.timeZone);
  const start = calendarIndex(window.fromMs, window.timeZone);
  if (end == null || start == null || end < start) return null;
  const first = Math.max(start, end - (focus ? 366 : 84) + 1);
  const days = Array.from(
    { length: end - first + 1 },
    (_, index) => first + index,
  );
  const dayOffset = (new Date(first * DAY).getUTCDay() + 6) % 7;
  const numberOfWeeks = Math.max(1, Math.ceil((days.length + dayOffset) / 7));
  const stats = [...rows.values()].flatMap((row) =>
    row.value == null ? [] : [row.value],
  );
  const nameDate = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  const monthName = new Intl.DateTimeFormat(locale, {
    month: "short",
    timeZone: "UTC",
  });
  const weekday = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    timeZone: "UTC",
  });
  // GitHub-style calendar in the V1 heatmap language: square cells with a
  // 2px gutter, weekday labels at the left, months along the top.
  const left =
    Math.max(
      ...[0, 2, 4].map((day) =>
        svgTextWidth(weekday.format(WEEK_ORIGIN + day * DAY)),
      ),
    ) + 8;
  const top = SVG_AXIS_FONT + 6;
  const cellSize = Math.max(
    4,
    Math.min(
      28,
      (box.height - top - PAD) / 7,
      (box.width - left - PAD) / numberOfWeeks,
    ),
  );
  const gridWidth = numberOfWeeks * cellSize;
  const originX = left + Math.max(0, (box.width - left - PAD - gridWidth) / 2);
  const gridHeight = 7 * cellSize;
  const originY = top + Math.max(0, (box.height - top - PAD - gridHeight) / 2);
  const shownLabel = `${name} · ${nameDate.format(first * DAY)}–${nameDate.format(end * DAY)}`;
  const low = Math.min(...stats);
  const high = Math.max(...stats);
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const tips = new Tips();
  const months = days.flatMap((day, index) => {
    const date = new Date(day * DAY);
    if (date.getUTCDate() !== 1 && index !== 0) return [];
    const column = Math.floor((index + dayOffset) / 7);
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
    ...months
      .filter(
        ({ column }, i, list) =>
          i === 0 || column - (list[i - 1]?.column ?? 0) >= 3,
      )
      .map(({ day, column, text }) => ({
        key: `month:${day}`,
        x: originX + column * cellSize,
        y: originY - 5,
        text,
      })),
  ];
  const marks: CanvasSpatialMark[] = days.map(
    (day, index): CanvasSpatialMark => {
      const found = rows.get(day);
      const position = index + dayOffset;
      const text = `${nameDate.format(day * DAY)}: ${found?.exact ?? "—"}`;
      return {
        kind: "rect",
        key: String(day),
        x: originX + Math.floor(position / 7) * cellSize,
        y: originY + (position % 7) * cellSize,
        width: cellSize,
        height: cellSize,
        gap: 2,
        color:
          found?.value == null
            ? "var(--color-muted)"
            : svgHeatColor(coordinate(stats, found.value)),
        hatch: found?.value == null,
        tip: tips.add({
          title: nameDate.format(day * DAY),
          rows: [{ label: value.column.label, value: found?.exact ?? "—" }],
        }),
        text,
      };
    },
  );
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
            ramp: { min: number.format(low), max: number.format(high) },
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

function wafflePlot(
  props: CanvasSpatialProps,
  name: string,
  box: CanvasSpatialBox,
): SpatialScene | null {
  const { model, locale, focus } = props;
  const weight = model.roles.weight?.[0];
  const category = model.roles.category?.[0];
  if (!weight || !category) return null;
  const rows = weightedRows([category], weight, locale, model.visual);
  if (!rows) return null;
  const total = rows.reduce((sum, row) => sum + row.weight, 0);
  if (!(total > 0) || !Number.isFinite(total)) return null;
  const count =
    model.visual.mode === "preset"
      ? (model.visual.options.waffleCells ?? 100)
      : 100;
  const allocations = rows.map((row) => {
    const n = (row.weight / total) * count;
    return { row, n: Math.floor(n), remainder: n - Math.floor(n) };
  });
  const left = count - allocations.reduce((sum, row) => sum + row.n, 0);
  const ranked = [...allocations].sort(
    (a, b) =>
      b.remainder - a.remainder ||
      (a.row.key < b.row.key ? -1 : a.row.key === b.row.key ? 0 : 1),
  );
  for (const allocation of ranked.slice(0, left)) allocation.n++;
  const fill = allocations.flatMap(({ row, n }) =>
    Array<WeightedLeaf>(n).fill(row),
  );
  const cols = Math.ceil(Math.sqrt(count));
  const lines = Math.ceil(count / cols);
  const length = Math.max(
    2,
    Math.min((box.height - PAD) / lines, (box.width - PAD * 2) / cols),
  );
  const marginX = (box.width - cols * length) / 2;
  const marginY = Math.max(0, (box.height - lines * length) / 2);
  const scope = category.column.dimensionIdentity ?? category.column.id;
  const colorOf = canvasCategoryPalette(
    scope,
    rows.map((row) => row.keyParts),
  );
  const layerColor = (key: readonly DatasetValue[]) => colorOf(key).color;
  const share = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  });
  const tips = new Tips();
  const previous = previousOf(props, weight);
  const tipFor = new Map(
    rows.map((row) => [
      row.key,
      tips.add({
        title: row.label,
        rows: [
          {
            label: weight.column.label,
            value: row.exact,
            color: layerColor(row.keyParts),
          },
          { label: "%", value: share.format(row.weight / total) },
          ...(previous
            ? previous.rows(row.key, row.weight, previous.get(row.source))
            : []),
        ],
      }),
    ]),
  );
  return {
    name,
    cells: rows,
    drawing: {
      tips: tips.list,
      marks: fill.map((item, index): CanvasSpatialMark => ({
        kind: "rect",
        key: String(index),
        x: marginX + (index % cols) * length,
        y: marginY + Math.floor(index / cols) * length,
        width: length,
        height: length,
        gap: Math.min(2, length / 5),
        color: layerColor(item.keyParts),
        tip: tipFor.get(item.key),
        text: `${item.label}: ${item.exact}`,
      })),
    },
    legend: {
      kind: "items",
      items: rows.slice(0, focus ? 20 : 6).map((row) => ({
        key: row.key,
        label: row.label,
        color: layerColor(row.keyParts),
      })),
      more: Math.max(0, rows.length - (focus ? 20 : 6)),
    },
  };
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
 * Last period's value for every node: a leaf's own row, a group's sum of the
 * leaves that have one. Nothing when the header comparison is off.
 */
function previousNodes(
  props: CanvasSpatialProps,
  weight: CanvasBoundField,
  rows: readonly WeightedLeaf[],
  number: Intl.NumberFormat,
) {
  const previous = previousOf(props, weight);
  if (!previous) return null;
  const leaves = new Map(
    rows.map((row) => [row.key, previous.get(row.source)]),
  );
  const sum = (node: TreeNode): number | undefined => {
    if (node.children.size === 0) return leaves.get(node.key)?.value;
    let total: number | undefined;
    for (const child of node.children.values()) {
      const value = sum(child);
      if (value !== undefined) total = (total ?? 0) + value;
    }
    return total;
  };
  const cell = (node: TreeNode): ReferenceCell | undefined => {
    if (node.children.size === 0) return leaves.get(node.key);
    const value = sum(node);
    return value === undefined
      ? undefined
      : { value, text: number.format(value) };
  };
  return {
    polarity: previous.polarity,
    total: sum,
    rows: (node: TreeNode) => previous.rows(node.key, node.sum, cell(node)),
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
  const number = new Intl.NumberFormat(locale);
  const previous = previousNodes(props, weight, rows, number);
  const share = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  });
  const tips = new Tips();
  const insideWidth = box.width - PAD * 2;
  const insideHeight = box.height - PAD * 2;
  const topColor = canvasCategoryPalette(
    scope,
    [...tree.children.values()].map((item) => item.path.slice(0, 1)),
  );
  const leafKeys: (readonly DatasetValue[])[] = [];
  const collectLeaves = (node: TreeNode): void => {
    for (const child of node.children.values()) {
      if (child.children.size === 0) leafKeys.push(child.path.slice(-1));
      else collectLeaves(child);
    }
  };
  if (kind === "mosaic") collectLeaves(tree);
  const leafColor = canvasCategoryPalette(scope, leafKeys);

  function draw(
    parent: TreeNode,
    depth: number,
    x: number,
    y: number,
    width: number,
    height: number,
    angleStart: number,
    angleEnd: number,
  ): void {
    let portion = 0;
    for (const item of parent.children.values()) {
      if (!(item.sum > 0)) continue;
      const fraction = item.sum / parent.sum;
      const color = topColor(item.path.slice(0, 1)).color;
      const appearance = colorByKey.get(item.key);
      const shown = item.exact ?? number.format(item.sum);
      const text = `${item.label}: ${shown}${appearance ? `; ${appearance.text}` : ""}`;
      const tip = tips.add({
        title: item.label,
        rows: [
          {
            label: weight.column.label,
            value: shown,
            color: appearance?.color ?? color,
          },
          { label: "%", value: share.format(item.sum / tree.sum) },
          ...(previous ? previous.rows(item) : []),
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
            color:
              appearance?.color ??
              (kind === "mosaic"
                ? leafColor(item.path.slice(-1)).color
                : topColor(item.path.slice(0, 1)).color),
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
          });
        }
        draw(item, depth + 1, ...next, a, b);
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
  const legendItems = [...tree.children.values()]
    .slice(0, focus ? 20 : 5)
    .map((item) => ({
      key: item.key,
      label: item.label,
      color: topColor(item.path.slice(0, 1)).color,
    }));
  return {
    name,
    cells: rows,
    drawing: {
      tips: tips.list,
      marks: [...marks, ...labels],
    },
    // The mosaic colours its columns by the first level too, so it keeps the
    // legend as well; its cells carry values, not names.
    legend: [...tree.children.values()].some((item) => item.children.size > 0)
      ? {
          kind: "items",
          items: legendItems,
          more: Math.max(0, tree.children.size - legendItems.length),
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
  const number = new Intl.NumberFormat(locale);
  const previous = previousNodes(props, weight, rows, number);
  const share = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  });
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
    const shown = item.exact ?? number.format(item.sum);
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
          {
            label: "%",
            value: share.format(item.sum / tree.sum),
            color: "transparent",
          },
          ...priorRows,
          ...(appearance
            ? [{ label: "", value: appearance.text, color: "transparent" }]
            : []),
        ],
      },
      // The change printed inside large treemap blocks.
      change: priorRows.find((row) => row.key.endsWith(":change"))?.value,
      children: [...item.children.values()].map((child) =>
        build(child, depth + 1, [...parents, item.label]),
      ),
    };
  };
  const priorTotal = previous?.total(tree);
  const tops = [...tree.children.values()];
  const nested = tops.some((item) => item.children.size > 0);
  return {
    kind,
    nodes: tops.map((item) => build(item, 0, [])),
    depth: Math.max(1, dimensions.length),
    // The sunburst's hole carries the change of the whole.
    center:
      kind === "sunburst" && previous && priorTotal ? (
        <CanvasChangeBadge
          change={(tree.sum - priorTotal) / Math.abs(priorTotal)}
          polarity={previous.polarity}
          label={`${props.messages.dashboardHeader?.previousPeriod ?? ""} ${number.format(priorTotal)}`.trim()}
          small
        />
      ) : undefined,
    legend:
      kind === "sunburst" || nested
        ? tops.slice(0, focus ? 20 : 5).map((item) => ({
            key: item.key,
            label: item.label,
            color: topColor(item.path.slice(0, 1)).color,
          }))
        : [],
    cells: rows,
  };
}

/** The host's plain text for a plot that cannot be drawn. */
function Unsupported() {
  return (
    <p className="p-3 text-sm text-muted-foreground" role="status">
      —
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
    model.presetId === "waffle"
      ? wafflePlot(props, name, box)
      : model.family === "calendar"
        ? calendarPlot(props, name, box)
        : model.family === "hierarchy"
          ? hierarchyPlot(props, name, box)
          : matrixPlot(props, name, box);
  const first = build(DESIGN);
  if (!first) return <Unsupported />;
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
  return <SpatialHost {...props} name={name} />;
}

function HierarchyHost(props: CanvasSpatialProps & { readonly name: string }) {
  const scene = useMemo(() => canvasHierarchyScene(props), [props]);
  if (!scene) return <Unsupported />;
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <CanvasHierarchyPlot scene={scene} />
      <CanvasAccessibleTable
        title={props.name}
        rows={scene.cells}
        limit={props.focus ? 1000 : 20}
      />
    </div>
  );
}
