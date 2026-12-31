import { memo, useEffect, useRef } from "react";
import type {
  TabbedDataTableActionView,
  TabbedDataTableCardProps,
} from "@insightflare/product-ui/tabbed-table";
import {
  TabbedDataTableCardDataController,
  type TabbedDataTablePage,
  type TabbedDataTableQueryOptions,
  type TabbedDataTableRowBase,
} from "@insightflare/product-ui/tabbed-table";
import {
  type InfiniteData,
  type QueryKey,
  useInfiniteQuery,
} from "@tanstack/react-query";

import {
  ExplainChartButton,
  useChartExplainer,
} from "@/components/dashboard/ai/chart-explainer";
import { useDashboardComparisonQuery } from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import { useDashboardQuery } from "@/components/dashboard/shell/dashboard-query-provider";
import { EXPLAIN_MAX_ROWS } from "@/lib/ai/chart-explanation";
import { placeholderRowKind, tableChartInput } from "@/lib/ai/chart-input";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";

export type * from "@insightflare/product-ui/tabbed-table";

function useDashboardTableQuery<TRow extends TabbedDataTableRowBase>(
  options: TabbedDataTableQueryOptions<TRow>,
) {
  return useInfiniteQuery<
    TabbedDataTablePage<TRow>,
    Error,
    InfiniteData<TabbedDataTablePage<TRow>, string | null>,
    QueryKey,
    string | null
  >({
    queryKey: options.queryKey,
    staleTime: options.staleTime,
    queryFn: ({ pageParam, signal }) => options.queryFn({ pageParam, signal }),
    initialPageParam: options.initialPageParam,
    getNextPageParam: options.getNextPageParam,
    placeholderData: options.placeholderData,
    enabled: options.enabled,
  });
}

/** Their rows name places, or addresses with personal data in them. */
const DETAILED_TABS: ReadonlySet<string> = new Set([
  "region",
  "city",
  "organization",
  "query",
  "link",
]);

function ExplainTableButton<
  TTab extends string,
  TRow extends TabbedDataTableRowBase,
  TKey extends string,
>({ view }: { view: TabbedDataTableActionView<TTab, TRow, TKey> }) {
  const explainer = useChartExplainer();
  const { window, filters } = useDashboardQuery();
  const comparison = useDashboardComparisonQuery(window, filters);
  const viewKey = JSON.stringify([
    view.tab.value,
    window.from,
    window.to,
    filterQueryKey(filters),
  ]);
  const shownKey = useRef(viewKey);
  useEffect(() => {
    shownKey.current = viewKey;
  }, [viewKey]);
  if (!explainer) return null;
  return (
    <ExplainChartButton
      detailed={DETAILED_TABS.has(view.tab.value)}
      disabled={view.loading || view.rows.length === 0}
      getInput={async () => {
        const rows = view.rows.slice(0, EXPLAIN_MAX_ROWS);
        // Names of regions and cities may still be on their way.
        const labels = await Promise.all(
          rows.map(async (row) => view.getRowLabel(row, view.tab.value)),
        );
        // Another tab, period or filter was chosen in the meantime.
        if (shownKey.current !== viewKey) return null;
        const labelOf = new Map(rows.map((row, index) => [row, labels[index]]));
        return tableChartInput(
          {
            locale: explainer.locale,
            title: view.tab.label,
            window,
            filters,
            comparisonWindow: comparison?.window,
          },
          {
            tab: view.tab.value,
            dimension: view.dimensionLabel,
            columns: view.columns,
            rows: view.rows,
            getRowLabel: (row) => labelOf.get(row) ?? "",
            getRowKind: (label, row) =>
              placeholderRowKind(
                label,
                explainer.messages,
                view.getLabelKind(row, view.tab.value),
              ),
            hasMore: view.hasMore,
            unnamedLabel: explainer.messages.aiCharts.unnamed,
          },
        );
      }}
    />
  );
}

function TabbedDataTableCardImpl<
  TTab extends string,
  TRow extends TabbedDataTableRowBase,
  TKey extends string = string,
>(props: TabbedDataTableCardProps<TTab, TRow, TKey>) {
  return (
    <TabbedDataTableCardDataController
      renderAction={(view) => <ExplainTableButton view={view} />}
      {...props}
      useDataQuery={useDashboardTableQuery}
    />
  );
}

export const TabbedDataTableCard = memo(
  TabbedDataTableCardImpl,
) as typeof TabbedDataTableCardImpl;
