import {
  createDatasetKey,
  type DatasetRow,
  datasetValue,
  readDatasetValue,
} from "@/lib/analytics/dataset";
import type { DataPolarity } from "@/lib/custom-dashboards/contract/definitions";
import {
  type CanvasDrawMode,
  canvasDrawMode,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  CANVAS_STATISTIC_DEFAULT_LABELS,
  canvasStatisticOutput,
} from "@/lib/custom-dashboards/query/canvas-statistic-labels";
import {
  type CanvasBoundField,
  canvasFieldValue,
  canvasNumber,
  canvasPreviousShareWhole,
  canvasShareWhole,
  canvasUnitText,
  durationValueHasUnit,
  formatCanvasFieldCell,
  sameCanvasDataset,
} from "@/lib/custom-dashboards/query/canvas-view-model";
import { intlLocale } from "@/lib/dashboard/format";
import { getRuntimeMessages } from "@/lib/i18n/runtime-messages";

import {
  chartReferenceLabels,
  chartReferenceRows,
} from "./canvas-chart-chrome";
import { resolveCanvasColor } from "./canvas-palette";
import type { CanvasPlotProps } from "./canvas-render";
import { canvasValueContent, canvasValueText } from "./category-labels";
import { OTHER_COLOR } from "./palette";

/**
 * Field readers shared by the preset plots: one value, label or tick text per
 * bound field, so the hand-drawn and the Recharts plots read rows alike.
 */

export function number(field: CanvasBoundField | undefined, row: DatasetRow) {
  return field
    ? (canvasNumber(canvasFieldValue(field, row), field.column)?.value ?? null)
    : null;
}
export function label(
  props: Pick<CanvasPlotProps, "model" | "locale">,
  f: CanvasBoundField | undefined,
  row: DatasetRow,
) {
  return !f
    ? ""
    : (canvasValueText(f, row, props.locale, props.model.visual) ??
        formatCanvasFieldCell(
          canvasFieldValue(f, row),
          props.locale,
          f,
          props.model.visual,
        ));
}
export function role(props: CanvasPlotProps, key: string) {
  return props.model.roles[key]?.[0];
}

/** What the reference readers need: the data table has no card size. */
type ReferenceProps = Pick<CanvasPlotProps, "model" | "locale" | "messages">;

/**
 * The reference-period twin of a bound field: the field at the same role and
 * position in referenceRoles. The header comparison reruns the card's own
 * query over the reference window, so rows keep their keys.
 */
export function referenceTwin(
  props: Pick<CanvasPlotProps, "model">,
  field: CanvasBoundField | undefined,
): CanvasBoundField | undefined {
  if (!field) return undefined;
  for (const [name, list] of Object.entries(props.model.roles)) {
    const index = list.indexOf(field);
    if (index >= 0) return props.model.referenceRoles[name]?.[index];
  }
  return undefined;
}

export interface ReferenceCell {
  readonly value: number;
  /** The value as the card formats it, for tooltips. */
  readonly text: string;
}

/** Nominal bucket lengths; a month is matched to the nearest one. */
const BUCKET_MS: Readonly<Record<string, number>> = {
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
  month: 2_629_800_000,
};

/**
 * The reference twin's rows as the current period would key them. A time
 * dimension is moved on by the offset between the two windows, in whole
 * buckets, onto the nearest current bucket. A row without one is left out,
 * or with keepUnmatched stays at its moved time (not for calendar months);
 * other rows are as they are. Null when nothing is compared, or the windows
 * cannot be matched bucket by bucket.
 */
export function referenceRows(
  props: Pick<CanvasPlotProps, "model">,
  field: CanvasBoundField | undefined,
  keepUnmatched = false,
): readonly DatasetRow[] | null {
  const twin = referenceTwin(props, field);
  if (!field || !twin) return null;
  const column = twin.dataset.columns.find(
    ({ role, type }) => role === "dimension" && type === "instant",
  );
  const now = field.dataset.metadata.window,
    before = twin.dataset.metadata.window;
  if (!column || !now || !before) return twin.dataset.rows;
  if (
    now.timeZone !== before.timeZone ||
    now.toMs - now.fromMs !== before.toMs - before.fromMs
  )
    return null;
  const timeOf = (row: DatasetRow) => {
    const cell = readDatasetValue(row, column.id);
    return cell.kind === "value" && typeof cell.value === "number"
      ? cell.value
      : null;
  };
  const known = new Set(field.dataset.rows.flatMap((row) => timeOf(row) ?? []));
  const times = [...known].sort((a, b) => a - b);
  let step = BUCKET_MS[field.dataset.metadata.grain ?? ""] ?? Infinity;
  if (step === Infinity)
    for (let i = 1; i < times.length; i++)
      step = Math.min(step, times[i]! - times[i - 1]!);
  // One bucket and no grain: only a lone previous bucket can be its twin.
  const lone =
    step === Infinity &&
    times.length === 1 &&
    new Set(twin.dataset.rows.map(timeOf)).size === 1;
  const offset = now.fromMs - before.fromMs;
  const align = (time: number) => {
    if (step === Infinity) return lone ? times[0] : undefined;
    const target = time + Math.round(offset / step) * step;
    if (known.has(target)) return target;
    let best: number | undefined;
    let distance = step / 2;
    for (const candidate of times) {
      const gap = Math.abs(candidate - target);
      if (gap < distance) {
        best = candidate;
        distance = gap;
      }
    }
    return (
      best ??
      (keepUnmatched && field.dataset.metadata.grain !== "month"
        ? target
        : undefined)
    );
  };
  return twin.dataset.rows.flatMap((row) => {
    const time = timeOf(row);
    if (time === null) return [row];
    const next = align(time);
    if (next === undefined) return [];
    const cell = datasetValue(next);
    return [
      {
        key: row.key.map((part) =>
          part.kind === "value" && part.value === time ? cell : part,
        ),
        values: { ...row.values, [column.id]: cell },
      },
    ];
  });
}

/** Past the cap, time buckets keep the latest; other categories the first. */
export function cappedRows<T extends { readonly row: DatasetRow }>(
  category: CanvasBoundField,
  rows: readonly T[],
  cap: number,
): readonly T[] {
  if (rows.length <= cap) return rows;
  if (category.column.type !== "instant") return rows.slice(0, cap);
  const time = (entry: T) => {
    const cell = canvasFieldValue(category, entry.row);
    return cell.kind === "value" ? Number(cell.value) : -Infinity;
  };
  const latest = new Set(
    [...rows].sort((a, b) => time(b) - time(a)).slice(0, cap),
  );
  return rows.filter((entry) => latest.has(entry));
}

/** Reference values of a field by row key; null when nothing is compared. */
export function referenceByRow(
  props: ReferenceProps,
  field: CanvasBoundField | undefined,
  keepUnmatched = false,
): ReadonlyMap<string, ReferenceCell> | null {
  const twin = referenceTwin(props, field);
  const rows = referenceRows(props, field, keepUnmatched);
  if (!twin || !rows) return null;
  const out = new Map<string, ReferenceCell>();
  for (const row of rows) {
    const value = number(twin, row);
    if (value !== null)
      out.set(createDatasetKey(row.key), {
        value,
        text: label(props, twin, row),
      });
  }
  return out;
}

/** Tooltip rows for a compared mark (previous value, then the change). */
export function referenceTipRows(
  props: ReferenceProps,
  key: string,
  current: number,
  reference: ReferenceCell | undefined,
  color: string,
  polarity: DataPolarity = "neutral",
) {
  return chartReferenceRows(
    key,
    current,
    reference?.value,
    () => reference?.text ?? "",
    chartReferenceLabels(props.messages),
    color,
    polarity,
  );
}
export function options(props: CanvasPlotProps) {
  return props.model.visual.mode === "preset" ? props.model.visual.options : {};
}
/** The preset, or the layout it draws: violin on density, slope on dumbbell. */
export function drawMode(props: CanvasPlotProps): CanvasDrawMode | null {
  return canvasDrawMode(props.model.presetId, props.model.visual);
}
export function range(
  values: readonly number[],
  zero = false,
): [number, number] {
  let lo = zero ? 0 : Infinity,
    hi = zero ? 0 : -Infinity;
  for (const value of values) {
    if (Number.isFinite(value)) {
      lo = Math.min(lo, value);
      hi = Math.max(hi, value);
    }
  }
  if (lo === Infinity) return [0, 1];
  if (hi === lo) {
    const delta = Math.max(Math.abs(lo) * 0.1, 1);
    if (zero && lo === 0) return [0, 1];
    return [lo - delta, hi + delta];
  }
  return [lo, hi];
}
/** Room around the outer marks, never past zero into a sign the data lacks. */
export function padded([lo, hi]: readonly [number, number]): [number, number] {
  const pad = (hi - lo) * 0.04;
  return [
    lo >= 0 ? Math.max(0, lo - pad) : lo - pad,
    hi <= 0 ? Math.min(0, hi + pad) : hi + pad,
  ];
}
export function tickText(
  props: CanvasPlotProps,
  field: CanvasBoundField | undefined,
  value: number,
  percent = false,
) {
  if (percent)
    return new Intl.NumberFormat(props.locale, {
      style: "percent",
      maximumFractionDigits: 1,
    }).format(value);
  if (field && ["integer", "number", "decimal"].includes(field.column.type))
    return formatCanvasFieldCell(
      datasetValue(value),
      props.locale,
      field,
      props.model.visual,
      "compact",
    );
  return new Intl.NumberFormat(props.locale, {
    maximumFractionDigits: 2,
    notation: Math.abs(value) >= 1e4 ? "compact" : "standard",
  }).format(value);
}
export function unit(field: CanvasBoundField | undefined) {
  return canvasUnitText(field?.column.unit ?? null) ?? field?.column.label;
}

export function axisUnit(
  field: CanvasBoundField | undefined,
  visual?: CanvasPlotProps["model"]["visual"],
) {
  return field && durationValueHasUnit(field, visual)
    ? field.column.label
    : unit(field);
}
/** The name of a statistic, and whether the column has no better one. */
function statisticName(
  { locale }: Pick<CanvasPlotProps, "locale">,
  { column }: CanvasBoundField,
) {
  const output = canvasStatisticOutput(column);
  if (!output) return undefined;
  const name =
    getRuntimeMessages(locale).customDashboards.canvas.statistics[output];
  return {
    name,
    generic: [
      column.id,
      CANVAS_STATISTIC_DEFAULT_LABELS[output],
      name,
    ].includes(column.label),
  };
}

/**
 * An axis title for a field. A statistic column is named after its statistic
 * ("Bin", "Lower bound"), which says nothing about what was measured, so it
 * gives its unit instead, or no title.
 */
export function axisName(
  props: Pick<CanvasPlotProps, "locale">,
  field: CanvasBoundField | undefined,
): string | undefined {
  if (!field) return undefined;
  const { column } = field;
  return statisticName(props, field)?.generic
    ? canvasUnitText(column.unit)
    : column.label;
}

/** The field that names the axis for all of them, under its own name again
 * where it stands beside the others. */
export function withStatisticName(
  props: Pick<CanvasPlotProps, "locale">,
  field: CanvasBoundField,
  others: readonly CanvasBoundField[],
): CanvasBoundField {
  const own = statisticName(props, field);
  return own &&
    !own.generic &&
    others.every((other) => statisticName(props, other)?.generic)
    ? { ...field, column: { ...field.column, label: own.name } }
    : field;
}

export function dataCap(props: CanvasPlotProps, base: number) {
  const choice = options(props).displayLimit;
  return props.focus
    ? Math.min(1000, choice ?? 1000)
    : Math.min(base, choice ?? base);
}
/** Category ticks drop a midnight clock so day buckets read "Dec 10". */
export function tickLabel(
  props: CanvasPlotProps,
  f: CanvasBoundField | undefined,
  row: DatasetRow,
) {
  const cell = f ? canvasFieldValue(f, row) : null;
  if (
    !f ||
    f.column.type !== "instant" ||
    cell?.kind !== "value" ||
    typeof cell.value !== "number" ||
    Number.isNaN(new Date(cell.value).getTime())
  )
    return label(props, f, row);
  const timeZone = f.dataset.metadata.window?.timeZone ?? "UTC";
  const clock = new Intl.DateTimeFormat("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(cell.value);
  return clock === "00:00"
    ? new Intl.DateTimeFormat(intlLocale(props.locale), {
        month: "short",
        day: "numeric",
        timeZone,
      }).format(cell.value)
    : label(props, f, row);
}
export function selectCategory(
  field: CanvasBoundField | undefined,
  row: DatasetRow,
) {
  if (!field?.column.dimensionIdentity) return undefined;
  const value = canvasFieldValue(field, row);
  return value.kind === "value" && typeof value.value !== "object"
    ? { field, value }
    : undefined;
}

/** The parts of a whole a share chart draws: each category, then the rest. */
export function shareSlices(
  props: ReferenceProps,
  reference = false,
  /** The categories the current ring names; the reference rest is all others. */
  listed?: ReadonlySet<string>,
) {
  const roles = reference ? props.model.referenceRoles : props.model.roles;
  const cat = roles.category?.[0];
  const weight = roles.weight?.[0];
  if (!cat || !weight || !sameCanvasDataset([cat, weight])) return [];
  const rows = weight.dataset.rows.flatMap((row) => {
    const v = canvasNumber(canvasFieldValue(weight, row), weight.column);
    if (!v || v.value < 0) return [];
    const key = canvasFieldValue(cat, row);
    return [
      {
        key: createDatasetKey([key]),
        value: v.value,
        label: label(props, cat, row),
        select: selectCategory(cat, row),
        content: canvasValueContent(cat, row, props.locale, props.model.visual),
        typed: key,
      },
    ];
  });
  if (rows.length !== weight.dataset.rows.length) return [];
  const returned = rows.reduce((n, v) => n + v.value, 0);
  const share = (reference ? canvasPreviousShareWhole : canvasShareWhole)(
    weight,
    returned,
  );
  const total = share?.whole ?? 0;
  if (!share || !(Number.isFinite(total) && total > 0)) return [];
  const copy = props.messages.customDashboards;
  const named = listed ? rows.filter(({ key }) => listed.has(key)) : rows;
  const rest = listed
    ? total - named.reduce((n, v) => n + v.value, 0)
    : share.rest;
  return [
    ...named.map(({ key, value, label, content, typed, select }, i) => ({
      key,
      value,
      label,
      content,
      select,
      share: value / total,
      color: resolveCanvasColor(undefined, {
        scope: cat.column.dimensionIdentity ?? cat.column.id,
        key: [typed],
        order: { index: i, count: named.length },
      }),
    })),
    // The part of the whole no returned row covers.
    ...(rest > total * 1e-9
      ? [
          {
            key: "other:rest",
            select: undefined,
            value: rest,
            label: share.unlisted ? copy.fullCategoryOther : copy.other,
            share: rest / total,
            color: OTHER_COLOR,
          },
        ]
      : []),
  ];
}
