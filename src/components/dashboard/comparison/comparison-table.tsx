import { memo, type ReactNode } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Clickable } from "@insightflare/ui/clickable";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import { RiBarChartLine, RiTimeLine, RiUserLine } from "@remixicon/react";

import type {
  TabbedDataTableColumn,
  TabbedDataTableRowBase,
} from "@/components/dashboard/common/tabbed-data-table-card";
import { numberFormat } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
export type ComparisonTableMetric = "views" | "visitors" | "sessions";
export type ComparisonTableSortKey = "current" | "reference" | "change";
export interface ComparisonTableMetricChange {
  absolute: number;
  relative: number | null;
}
function formatChangeRate(value: number | null): string | null {
  if (value === null) return null;
  return `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`;
}
function changeRateClass(value: number | null): string {
  if (value === null) return "text-muted-foreground";
  return value >= 0 ? "text-metric-positive" : "text-metric-negative";
}
/** A row of a report with a limited number of values. */
export interface ComparableRow<TRow> extends TabbedDataTableRowBase {
  readonly key: string;
  /** Null for what has no value, which every report can tell. */
  readonly value: string | null;
  /** Set on the row that adds up the values beyond the limit. */
  readonly otherValues?: number | null;
  /** Only in a comparison: both sides. Null if the value is only part of the
   * rest of that side. */
  readonly sides?: {
    readonly current: TRow | null;
    readonly reference: TRow | null;
  };
}

interface ReportRows<TRow> {
  readonly rows: readonly TRow[];
  /** Stands for a value that the report does not have. */
  readonly empty: (row: TRow) => TRow;
}

/** Every value of either report, with both sides. */
export function compareRows<TRow extends ComparableRow<TRow>>(
  current: ReportRows<TRow>,
  reference: ReportRows<TRow>,
): TRow[] {
  const sideOf = ({ rows, empty }: ReportRows<TRow>) => {
    const known = new Map(rows.map((row) => [row.key, row]));
    const hasRest = rows.some((row) => row.otherValues !== undefined);
    return (row: TRow) =>
      known.get(row.key) ?? (hasRest && row.value !== null ? null : empty(row));
  };
  const currentOf = sideOf(current);
  const referenceOf = sideOf(reference);
  const keys = new Set(current.rows.map(({ key }) => key));
  return [
    ...current.rows,
    ...reference.rows.filter(({ key }) => !keys.has(key)),
  ].map((row) => ({
    ...row,
    // The rest of each side holds different values.
    ...(row.otherValues === undefined ? {} : { otherValues: null }),
    sides: { current: currentOf(row), reference: referenceOf(row) },
  }));
}

/** One column of a table for both sides of `compareRows`. */
export function createSideColumns<
  TRow extends ComparableRow<TRow>,
  TTab extends string,
>({
  column,
  tab,
  comparisonLabel,
  messages,
  lowerIsBetter,
  isKnown = () => true,
  formatCrossing,
}: {
  column: TabbedDataTableColumn<TRow, string, TTab>;
  tab: TTab;
  comparisonLabel: string;
  messages: AppMessages;
  lowerIsBetter?: boolean;
  /** Whether a row has the value of the column. */
  isKnown?: (row: TRow) => boolean;
  /** Shows the difference instead of a rate if the value changed its sign. */
  formatCrossing?: (difference: number) => string;
}) {
  const read = (row: TRow | null | undefined) =>
    row && isKnown(row) ? column.getValue(row, tab) : undefined;
  const show = (row: TRow | null | undefined) => {
    const value = read(row);
    return value === undefined
      ? "—"
      : (column.format?.(value, row!, tab) ?? value);
  };
  return createChangeColumns<TRow, TTab>({
    currentLabel: column.label,
    comparisonLabel,
    messages,
    lowerIsBetter,
    getCurrent: (row) => read(row.sides?.current) ?? 0,
    getReference: (row) => read(row.sides?.reference),
    getChange: (row) => {
      const current = read(row.sides?.current);
      const reference = read(row.sides?.reference);
      return current === undefined ||
        reference === undefined ||
        row.otherValues !== undefined
        ? undefined
        : {
            absolute: current - reference,
            relative: reference
              ? (current - reference) / Math.abs(reference)
              : null,
          };
    },
    formatCurrent: (_value, row) => show(row.sides?.current),
    formatReference: (_value, row) => show(row.sides?.reference),
    formatCrossing,
  });
}

/** The other period or filter, the current one and the change between them. */
export function createChangeColumns<
  TRow extends TabbedDataTableRowBase,
  TTab extends string,
>({
  currentLabel,
  comparisonLabel,
  messages,
  getCurrent,
  getReference,
  getChange,
  formatCurrent,
  formatReference,
  lowerIsBetter = false,
  formatCrossing,
}: {
  currentLabel: string;
  comparisonLabel: string;
  messages: AppMessages;
  getCurrent: (row: TRow) => number;
  getReference: (row: TRow) => number | undefined;
  getChange: (row: TRow) => ComparisonTableMetricChange | undefined;
  formatCurrent: (value: number, row: TRow) => ReactNode;
  formatReference: (value: number, row: TRow) => ReactNode;
  lowerIsBetter?: boolean;
  formatCrossing?: (difference: number) => string;
}): readonly TabbedDataTableColumn<TRow, ComparisonTableSortKey, TTab>[] {
  const changeClass = (value: number | null) =>
    changeRateClass(value && lowerIsBetter ? -value : value);
  return [
    {
      key: "reference",
      label: comparisonLabel,
      getValue: (row) => getReference(row) ?? 0,
      sortValue: (row) => getReference(row) ?? 0,
      format: formatReference,
    },
    {
      key: "current",
      label: currentLabel,
      getValue: getCurrent,
      sortValue: getCurrent,
      format: formatCurrent,
    },
    {
      key: "change",
      label: messages.common.change,
      getValue: (row) => getChange(row)?.absolute ?? 0,
      sortValue: (row) => getChange(row)?.relative ?? Infinity,
      format: (_value, row) => {
        const change = getChange(row);
        if (!change) {
          return <span className="text-muted-foreground">—</span>;
        }
        if (change.relative === null) {
          return (
            <span className={changeClass(getCurrent(row) > 0 ? 100 : null)}>
              {getCurrent(row) > 0 ? messages.common.new : "—"}
            </span>
          );
        }
        const previous = getCurrent(row) - change.absolute;
        if (formatCrossing && getCurrent(row) * previous < 0) {
          return (
            <span className={changeClass(change.absolute)}>
              {formatCrossing(change.absolute)}
            </span>
          );
        }
        return (
          <span className={changeClass(change.relative * 100)}>
            {formatChangeRate(change.relative * 100) ?? "0.0%"}
          </span>
        );
      },
    },
  ];
}

export function createComparisonTableColumns<
  TRow extends TabbedDataTableRowBase,
  TTab extends string,
>({
  metric,
  comparisonLabel,
  locale,
  messages,
  getCurrent,
  getReference,
  getChange,
}: {
  metric: ComparisonTableMetric;
  comparisonLabel: string;
  locale: Locale;
  messages: AppMessages;
  getCurrent: (row: TRow) => number;
  getReference: (row: TRow) => number | undefined;
  getChange: (row: TRow) => ComparisonTableMetricChange | undefined;
}): readonly TabbedDataTableColumn<TRow, ComparisonTableSortKey, TTab>[] {
  const currentLabel =
    metric === "views"
      ? messages.common.views
      : metric === "visitors"
        ? messages.common.visitors
        : messages.common.sessions;

  return createChangeColumns({
    currentLabel,
    comparisonLabel,
    messages,
    getCurrent,
    getReference,
    getChange,
    formatCurrent: (value) => numberFormat(locale, value),
    formatReference: (value) => numberFormat(locale, value),
  });
}
/** Chooses what a table compares, in the header of its card. */
export function MeasureSelect<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: Value;
  /** Null while there is nothing to choose. */
  readonly options: readonly (readonly [Value, string])[] | null;
  readonly onChange: (value: Value) => void;
}) {
  return (
    <AutoTransition
      initial={false}
      duration={0.15}
      transitionKey={options ? "measure" : "none"}
      className="shrink-0"
    >
      {options ? (
        <Select value={value} onValueChange={(next) => onChange(next as Value)}>
          <SelectTrigger
            size="sm"
            aria-label={label}
            className="border-transparent dark:bg-transparent"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            {options.map(([key, text]) => (
              <SelectItem key={key} value={key}>
                {text}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
    </AutoTransition>
  );
}
const METRIC_ICONS: Record<ComparisonTableMetric, typeof RiBarChartLine> = {
  views: RiBarChartLine,
  visitors: RiUserLine,
  sessions: RiTimeLine,
};
export const ComparisonMetricToggle = memo(function ComparisonMetricToggle({
  metric,
  metrics,
  messages,
  onMetricChange,
}: {
  metric: ComparisonTableMetric;
  metrics: readonly ComparisonTableMetric[];
  messages: AppMessages;
  onMetricChange: (metric: ComparisonTableMetric) => void;
}) {
  const currentIndex = Math.max(0, metrics.indexOf(metric));
  const nextMetric = metrics[(currentIndex + 1) % metrics.length] ?? metric;
  const label =
    metric === "views"
      ? messages.common.views
      : metric === "visitors"
        ? messages.common.visitors
        : messages.common.sessions;
  const Icon = METRIC_ICONS[metric];

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Clickable
          className="size-6 text-muted-foreground hover:text-foreground"
          aria-label={label}
          onClick={() => onMetricChange(nextMetric)}
        >
          <AutoTransition
            as="span"
            type="crossFade"
            duration={0.18}
            initial={false}
            transitionKey={metric}
            className="inline-flex size-4 items-center justify-center"
          >
            <Icon key={metric} className="size-4" aria-hidden="true" />
          </AutoTransition>
        </Clickable>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
});
