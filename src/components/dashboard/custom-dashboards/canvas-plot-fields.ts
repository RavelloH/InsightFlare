import {
  createDatasetKey,
  type DatasetRow,
  datasetValue,
} from "@/lib/analytics/dataset";
import type { DataPolarity } from "@/lib/custom-dashboards/contract/definitions";
import {
  type CanvasDrawMode,
  canvasDrawMode,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import { intlLocale } from "@/lib/dashboard/format";

import {
  chartReferenceLabels,
  chartReferenceRows,
} from "./canvas-chart-chrome";
import type { CanvasPlotProps } from "./canvas-render";
import {
  type CanvasBoundField,
  canvasFieldValue,
  canvasNumber,
  formatCanvasFieldCell,
} from "./canvas-view-model";
import { canvasValueText } from "./category-labels";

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

/** Reference values of a field by row key; null when nothing is compared. */
export function referenceByRow(
  props: ReferenceProps,
  field: CanvasBoundField | undefined,
): ReadonlyMap<string, ReferenceCell> | null {
  const twin = referenceTwin(props, field);
  if (!twin) return null;
  const out = new Map<string, ReferenceCell>();
  for (const row of twin.dataset.rows) {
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
export function padded(domain: readonly [number, number]): [number, number] {
  const pad = (domain[1] - domain[0]) * 0.04;
  return [domain[0] - pad, domain[1] + pad];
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
  return field?.column.unit ?? field?.column.label;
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
