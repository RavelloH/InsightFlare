import { type DatasetRow, datasetValue } from "@/lib/analytics/dataset";

import type { CanvasPlotProps } from "./canvas-render";
import {
  type CanvasBoundField,
  canvasFieldValue,
  canvasNumber,
  formatCanvasFieldCell,
} from "./canvas-view-model";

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
  props: CanvasPlotProps,
  f: CanvasBoundField | undefined,
  row: DatasetRow,
) {
  return !f
    ? ""
    : formatCanvasFieldCell(
        canvasFieldValue(f, row),
        props.locale,
        f,
        props.model.visual,
      );
}
export function role(props: CanvasPlotProps, key: string) {
  return props.model.roles[key]?.[0];
}
export function options(props: CanvasPlotProps) {
  return props.model.visual.mode === "preset" ? props.model.visual.options : {};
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
