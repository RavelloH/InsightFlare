import { isValidElement, type ReactNode } from "react";
import type { TabbedDataTableColumn } from "@insightflare/product-ui/tabbed-table";

import type { TimeWindow } from "@/lib/dashboard/query-state";
import type {
  BrowserTrendData,
  BrowserTrendSeries,
} from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";

import {
  type ChartExplainInput,
  EXPLAIN_MAX_LABEL,
  EXPLAIN_MAX_METRICS,
  EXPLAIN_MAX_POINTS,
  EXPLAIN_MAX_ROWS,
  EXPLAIN_MAX_SERIES,
} from "./chart-explanation";

type ChartWindow = Pick<TimeWindow, "from" | "to" | "interval" | "timeZone">;

export interface ChartInputContext {
  locale: Locale;
  title: string;
  window: ChartWindow;
  filters: FilterDocument;
  comparisonWindow?: ChartWindow | null;
}

function clip(value: string, fallback: string): string {
  const text = value.trim();
  const clipped =
    text.length > EXPLAIN_MAX_LABEL
      ? `${text.slice(0, EXPLAIN_MAX_LABEL - 1)}…`
      : text;
  return clipped || fallback;
}

/** Visible text of a formatted cell, or null when it cannot be read. */
function nodeText(node: ReactNode): string | null {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) {
    const parts = node.map((item: ReactNode) => nodeText(item) ?? "");
    return parts.join("") || null;
  }
  return isValidElement<{ children?: ReactNode }>(node)
    ? nodeText(node.props.children)
    : null;
}

function base(context: ChartInputContext) {
  const { locale, title, window, filters, comparisonWindow } = context;
  return {
    locale,
    title: clip(title, "-"),
    timeZone: window.timeZone,
    period: { from: window.from, to: window.to },
    ...(comparisonWindow
      ? { comparison: { from: comparisonWindow.from, to: comparisonWindow.to } }
      : {}),
    filtered: filters.root !== null,
  };
}

const isCount = (text: string | null) =>
  text === null || /^[\d.,\s]+$/.test(text);

/** Null when the table has nothing to explain. */
export function tableChartInput<
  TRow extends { key?: string },
  TKey extends string,
  TTab extends string,
>(
  context: ChartInputContext,
  table: {
    tab: TTab;
    dimension: string;
    columns: readonly TabbedDataTableColumn<TRow, TKey, TTab>[];
    rows: readonly TRow[];
    getRowLabel: (row: TRow, tab: TTab) => string;
    hasMore: boolean;
    unnamedLabel: string;
  },
): ChartExplainInput | null {
  const { tab } = table;
  const rows = table.rows.slice(0, EXPLAIN_MAX_ROWS);
  const first = rows[0];
  if (!first) return null;
  const cellText = (column: (typeof table.columns)[number], row: TRow) =>
    nodeText(column.format?.(column.getValue(row, tab), row, tab));

  // Comparison tables show "previous", "current" and "change" columns. Counts
  // are paired so that the server works out the change itself.
  const reference = table.columns.find((column) => column.key === "reference");
  const current = table.columns.find((column) => column.key === "current");
  const paired =
    reference !== undefined &&
    current !== undefined &&
    isCount(cellText(current, first));
  const columns = table.columns
    .filter(
      (column) =>
        !paired || (column.key !== "reference" && column.key !== "change"),
    )
    .slice(0, EXPLAIN_MAX_METRICS);
  if (columns.length === 0) return null;

  return {
    ...base(reference ? context : { ...context, comparisonWindow: null }),
    dimension: clip(table.dimension, "-"),
    metrics: columns.map((column) => ({
      label: clip(column.label, column.key),
      additive: column.key === "views",
    })),
    rows: rows.map((row) => ({
      label: clip(table.getRowLabel(row, tab), table.unnamedLabel),
      values: columns.map((column) => {
        const value = column.getValue(row, tab);
        const text = cellText(column, row)?.trim();
        const previous =
          paired && column === current ? reference.getValue(row, tab) : null;
        return {
          value: Number.isFinite(value) ? value : 0,
          ...(text ? { text: text.slice(0, 64) } : {}),
          ...(previous !== null && Number.isFinite(previous)
            ? { previous }
            : {}),
        };
      }),
    })),
    truncated: table.hasMore || table.rows.length > EXPLAIN_MAX_ROWS,
  };
}

/** Page views and visitors over time, as on the overview page. */
export function trafficTrendInput(
  context: ChartInputContext,
  trend: {
    points: readonly { timestampMs: number; views: number; visitors: number }[];
    previousViews?: number;
    viewsLabel: string;
    visitorsLabel: string;
  },
): ChartExplainInput | null {
  if (!trend.points.some((point) => point.views > 0 || point.visitors > 0))
    return null;
  return {
    ...base(context),
    metrics: [],
    rows: [],
    truncated: false,
    trend: {
      interval: context.window.interval,
      series: [
        { label: clip(trend.viewsLabel, "views"), additive: true },
        { label: clip(trend.visitorsLabel, "visitors"), additive: false },
      ],
      points: trend.points.slice(-EXPLAIN_MAX_POINTS).map((point) => ({
        at: point.timestampMs,
        values: [point.views, point.visitors],
      })),
      ...(trend.previousViews === undefined
        ? {}
        : { previousTotals: [trend.previousViews, null] }),
    },
  };
}

/** Visitors split by one dimension: period totals plus the split over time. */
export function shareTrendInput(
  context: ChartInputContext,
  share: {
    trendData: BrowserTrendData;
    comparisonTrendData?: BrowserTrendData | null;
    visitorsLabel: string;
    otherLabel: string;
    unnamedLabel: string;
    formatSeriesLabel?: (series: BrowserTrendSeries) => string;
  },
): ChartExplainInput | null {
  const series = share.trendData.series.slice(0, EXPLAIN_MAX_SERIES);
  const points = share.trendData.data.slice(-EXPLAIN_MAX_POINTS);
  if (series.length === 0 || points.length === 0) return null;
  const labels = series.map((item) =>
    clip(
      item.isOther
        ? share.otherLabel
        : (share.formatSeriesLabel?.(item) ?? item.label),
      share.unnamedLabel,
    ),
  );
  return {
    ...base(context),
    metrics: [{ label: clip(share.visitorsLabel, "visitors"), additive: true }],
    rows: series.map((item, index) => {
      // "Other" covers different names in each period, so it has no change.
      const previous = item.isOther
        ? undefined
        : share.comparisonTrendData?.series.find(
            (candidate) => !candidate.isOther && candidate.key === item.key,
          );
      return {
        label: labels[index]!,
        values: [
          {
            value: item.visitors,
            ...(previous ? { previous: previous.visitors } : {}),
          },
        ],
      };
    }),
    truncated: false,
    trend: {
      interval: share.trendData.interval,
      series: labels.map((label) => ({ label, additive: false })),
      points: points.map((point) => ({
        at: point.timestampMs,
        values: series.map((item) => point.visitorsBySeries[item.key] ?? 0),
      })),
    },
  };
}
