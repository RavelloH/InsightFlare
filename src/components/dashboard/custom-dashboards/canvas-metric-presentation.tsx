import { RiArrowDownLine, RiArrowUpLine } from "@remixicon/react";

import type { DatasetValue } from "@/lib/analytics/dataset";
import {
  changeTone,
  dataDefinition,
  type DataPolarity,
  isFlatChange,
} from "@/lib/custom-dashboards/contract/definitions";
import type { VisualizationV2 } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  durationFormat,
  intlLocale,
  numberFormat,
} from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import { cn } from "@/lib/utils";

import {
  type CanvasBoundField,
  canvasFieldOverride,
  canvasNumber,
  formatCanvasFieldCell,
} from "./canvas-view-model";
import { formatDefinitionValue } from "./format";
import { HoverHint } from "./hover-hint";
import { KPI_COMPARISON_COLOR } from "./palette";

/** Signed percentage like the V1 tiles ("+3.2%", "-1.4%", flat "0.0%");
 * a local copy so this chunk does not pull in the V1 data hooks. */
export function formatCanvasSignedChange(change: number): string {
  if (isFlatChange(change)) return "0.0%";
  const percent = change * 100;
  return `${percent > 0 ? "+" : ""}${percent.toFixed(1)}%`;
}

/**
 * The V1 tiles draw their area on green step 1, so reference trends and bars
 * take the matching gold step 1.
 */
export const CANVAS_LEGACY_COMPARISON_COLOR = KPI_COMPARISON_COLOR;

/**
 * V1-style readable display text for a metric value. Only presentation: the
 * exact value and unit stay in the title and screen-reader text. Returns
 * null when the canvas formatter should decide (explicit display settings,
 * non-numeric or imprecise cells).
 */
export function canvasMetricText(
  cell: DatasetValue,
  locale: Locale,
  field: CanvasBoundField,
  visual: VisualizationV2,
  legacy: boolean,
): string | null {
  const number = canvasNumber(cell, field.column);
  if (!number || number.approximated) return null;
  const { value } = number;
  const style = canvasFieldOverride(field, visual);
  if (style?.displayUnit !== undefined) return null;
  const format = style?.format === "auto" ? undefined : style?.format;
  if (legacy && format !== undefined) {
    // Calculated V1 metrics: the V1 calculated formatter.
    const decimals = style?.decimals ?? 1;
    switch (format) {
      case "percent":
        return new Intl.NumberFormat(intlLocale(locale), {
          style: "percent",
          minimumFractionDigits: decimals,
          maximumFractionDigits: decimals,
        }).format(value);
      case "duration":
        return durationFormat(locale, value);
      case "decimal":
        return new Intl.NumberFormat(intlLocale(locale), {
          maximumFractionDigits: decimals,
        }).format(value);
      case "integer":
        return numberFormat(locale, Math.round(value));
      default:
        return null;
    }
  }
  if (format !== undefined || style?.decimals !== undefined) return null;
  const definition = legacy
    ? dataDefinition(field.column.aggregation ?? "")
    : undefined;
  if (definition) return formatDefinitionValue(locale, definition, value);
  switch (field.column.unit) {
    case "ms":
      return Math.abs(value) >= 1000 ? durationFormat(locale, value) : null;
    case "decimal":
      return new Intl.NumberFormat(intlLocale(locale), {
        maximumFractionDigits: 2,
      }).format(value);
    default:
      return null;
  }
}

/** Display text for a metric: V1 humanised where possible, else canvas. */
export function canvasMetricDisplay(
  cell: DatasetValue,
  locale: Locale,
  field: CanvasBoundField,
  visual: VisualizationV2,
  legacy: boolean,
  density: "normal" | "compact" = "normal",
): string {
  return (
    canvasMetricText(cell, locale, field, visual, legacy) ??
    formatCanvasFieldCell(cell, locale, field, visual, density)
  );
}

/** A user override wins; V1 metrics keep their definition's polarity. */
export function canvasMetricPolarity(
  field: CanvasBoundField,
  visual: VisualizationV2,
  legacy: boolean,
): DataPolarity {
  const polarity = canvasFieldOverride(field, visual)?.polarity;
  if (polarity === "positive-up") return "higher-better";
  if (polarity === "negative-up") return "lower-better";
  if (polarity === "neutral") return "neutral";
  return legacy
    ? (dataDefinition(field.column.aggregation ?? "")?.polarity ?? "neutral")
    : "neutral";
}

/** The V1 change badge: arrow, signed percentage and polarity colour. */
export function CanvasChangeBadge({
  change,
  polarity,
  label,
  small = false,
}: {
  readonly change: number;
  readonly polarity: DataPolarity;
  readonly label?: string;
  readonly small?: boolean;
}) {
  const tone = changeTone(change, polarity);
  const Icon = isFlatChange(change)
    ? null
    : change > 0
      ? RiArrowUpLine
      : RiArrowDownLine;
  return (
    <HoverHint content={label}>
      <span
        data-canvas-change={tone}
        className={cn(
          // The V1 strings as written: leading-none after text-xs survives the
          // class merge, the list badge keeps its natural line height.
          small
            ? "inline-flex items-center font-mono text-[11px] tabular-nums"
            : "inline-flex items-center gap-0.5 font-mono text-xs leading-none tabular-nums",
          tone === "positive" && "text-metric-positive",
          tone === "negative" && "text-metric-negative",
          tone === "neutral" && "text-muted-foreground",
        )}
      >
        {Icon ? (
          <Icon className={small ? "size-3" : "size-3.5"} aria-hidden />
        ) : null}
        {formatCanvasSignedChange(change)}
      </span>
    </HoverHint>
  );
}

/** Relative change of a value against its reference, or null when the
 * reference is missing or zero. */
export function canvasRelativeChange(
  current: number | null | undefined,
  reference: number | null | undefined,
): number | null {
  return current != null &&
    reference != null &&
    Number.isFinite(current) &&
    Number.isFinite(reference) &&
    reference !== 0
    ? (current - reference) / Math.abs(reference)
    : null;
}

/**
 * One item's change against the header comparison: the small change badge,
 * or a muted "new" mark for an item the reference period did not have.
 */
export function CanvasReferenceChange({
  current,
  reference,
  label,
  fresh,
  polarity = "neutral",
}: {
  readonly current: number | null | undefined;
  readonly reference: number | null | undefined;
  readonly label?: string;
  readonly fresh?: string;
  readonly polarity?: DataPolarity;
}) {
  const change = canvasRelativeChange(current, reference);
  if (change !== null)
    return (
      <CanvasChangeBadge
        change={change}
        polarity={polarity}
        label={label}
        small
      />
    );
  return current != null && current !== 0 && !reference && fresh ? (
    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
      {fresh}
    </span>
  ) : null;
}

/**
 * This period against its reference as two bars, for tiles without a trend
 * (a local copy of the V1 metric tile's private ReferenceBars).
 */
export function CanvasReferenceBars({
  rows,
}: {
  readonly rows: readonly {
    readonly key: string;
    readonly label: string;
    readonly value: number;
    readonly text: string;
    readonly color: string;
  }[];
}) {
  const max = Math.max(...rows.map(({ value }) => Math.abs(value))) || 1;
  return (
    <div className="mt-auto space-y-2.5 px-4 pb-4">
      {rows.map((row) => (
        <div key={row.key} className="space-y-1">
          <div className="flex items-baseline justify-between gap-2 text-xs">
            <span className="truncate text-muted-foreground">{row.label}</span>
            <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
              {row.text}
            </span>
          </div>
          <div className="h-1.5 bg-muted">
            <div
              data-canvas-mark="reference-bar"
              className="h-full transition-[width] duration-300 motion-reduce:transition-none"
              style={{
                width: `${Math.max(2, (Math.abs(row.value) / max) * 100)}%`,
                background: row.color,
              }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}
