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
  type CanvasBoundField,
  canvasFieldOverride,
  canvasNumber,
  formatCanvasFieldCell,
} from "@/lib/custom-dashboards/query/canvas-view-model";
import { durationFormat, intlLocale } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import { cn } from "@/lib/utils";

import { formatDefinitionValue } from "./format";
import { HoverHint } from "./hover-hint";

/** Signed percentage like the V1 tiles ("+3.2%", "-1.4%", flat "0.0%");
 * a local copy so this chunk does not pull in the V1 data hooks. */
export function formatCanvasSignedChange(change: number): string {
  if (isFlatChange(change)) return "0.0%";
  const percent = change * 100;
  return `${percent > 0 ? "+" : ""}${percent.toFixed(1)}%`;
}

const signedDuration = (locale: Locale, ms: number) =>
  (ms < 0 ? "-" : "") + durationFormat(locale, Math.abs(ms));

/**
 * Readable display text for a metric value: a fixed figure as its
 * definition formats it, a duration in words. Only presentation: the exact
 * value and unit stay in the title and screen-reader text. Returns null when
 * the canvas formatter should decide (explicit display settings,
 * non-numeric or imprecise cells).
 */
export function canvasMetricText(
  cell: DatasetValue,
  locale: Locale,
  field: CanvasBoundField,
  visual: VisualizationV2,
): string | null {
  if (field.column.unit?.startsWith("currency-minor:")) return null;
  const number = canvasNumber(cell, field.column);
  if (!number || number.approximated) return null;
  const { value } = number;
  const style = canvasFieldOverride(field, visual);
  if (style?.displayUnit !== undefined) return null;
  const format = style?.format === "auto" ? undefined : style?.format;
  if (style?.decimals !== undefined) return null;
  // Worked out from other fields, it has no unit of its own.
  if (format === "duration" && (field.column.unit ?? "ms") === "ms")
    return Math.abs(value) >= 60_000 ? signedDuration(locale, value) : null;
  if (format !== undefined) return null;
  const definition = dataDefinition(field.column.aggregation ?? "");
  if (definition) return formatDefinitionValue(locale, definition, value);
  switch (field.column.unit) {
    case "ms":
      return Math.abs(value) >= 1000 ? signedDuration(locale, value) : null;
    case "decimal":
      return new Intl.NumberFormat(intlLocale(locale), {
        maximumFractionDigits: 2,
      }).format(value);
    default:
      return null;
  }
}

/** Display text for a metric: humanised where possible, else canvas. */
export function canvasMetricDisplay(
  cell: DatasetValue,
  locale: Locale,
  field: CanvasBoundField,
  visual: VisualizationV2,
): string {
  return (
    canvasMetricText(cell, locale, field, visual) ??
    formatCanvasFieldCell(cell, locale, field, visual)
  );
}

/** Explore visit metrics that count what a fixed figure defines. */
const EXPLORE_METRIC_DEFINITIONS: Readonly<Record<string, string>> = {
  views: "traffic.views",
  visitors: "traffic.visitors",
  sessions: "traffic.sessions",
  bounces: "traffic.bounces",
  bounceRate: "traffic.bounce-rate",
  avgDurationMs: "traffic.avg-duration",
  viewsPerSession: "traffic.views-per-session",
};

/** A user override wins; otherwise the figure's definition says which way is
 * good, whether a fixed report or an explore query read it. */
export function canvasMetricPolarity(
  field: CanvasBoundField,
  visual: VisualizationV2,
): DataPolarity {
  const polarity = canvasFieldOverride(field, visual)?.polarity;
  if (polarity === "positive-up") return "higher-better";
  if (polarity === "negative-up") return "lower-better";
  if (polarity === "neutral") return "neutral";
  const aggregation = field.column.aggregation ?? "";
  const definition = Object.hasOwn(EXPLORE_METRIC_DEFINITIONS, aggregation)
    ? EXPLORE_METRIC_DEFINITIONS[aggregation]!
    : aggregation;
  return dataDefinition(definition)?.polarity ?? "neutral";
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
          small
            ? "inline-flex items-baseline font-mono text-[11px] tabular-nums"
            : "inline-flex items-baseline gap-0.5 font-mono text-xs leading-none tabular-nums",
          tone === "positive" && "text-metric-positive",
          tone === "negative" && "text-metric-negative",
          tone === "neutral" && "text-muted-foreground",
        )}
      >
        {Icon ? (
          <Icon
            className={cn(
              "self-center",
              // Only the larger text needs the arrow lifted to its digits.
              small ? "size-3" : "size-3.5 -translate-y-px",
            )}
            aria-hidden
          />
        ) : null}
        {formatCanvasSignedChange(change)}
      </span>
    </HoverHint>
  );
}

/**
 * How a part's share of the whole moved, as the difference of the two shares:
 * the change of its count would not say whether the part or the whole grew.
 */
export function CanvasShareChange({
  current,
  reference,
  label,
  fresh,
  polarity = "neutral",
}: {
  readonly current: number;
  readonly reference: number | null | undefined;
  readonly label?: string;
  readonly fresh?: string;
  readonly polarity?: DataPolarity;
}) {
  if (reference)
    return (
      <CanvasChangeBadge
        change={current - reference}
        polarity={polarity}
        label={label}
        small
      />
    );
  return current !== 0 && fresh ? (
    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
      {fresh}
    </span>
  ) : null;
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
  large = false,
}: {
  readonly rows: readonly {
    readonly key: string;
    readonly label: string;
    readonly value: number;
    readonly text: string;
    readonly color: string;
  }[];
  readonly large?: boolean;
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
          <div className={cn("bg-muted", large ? "h-3.5" : "h-1.5")}>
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
