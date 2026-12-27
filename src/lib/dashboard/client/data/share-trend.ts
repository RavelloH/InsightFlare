import { queryOptions } from "@tanstack/react-query";

import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import type { DashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { BrowserTrendData } from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract";

export type ShareTrendFetcher = (
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: {
    limit?: number;
    signal?: AbortSignal;
    transport?: PrivateReadTransport;
  },
) => Promise<BrowserTrendData>;

function emptyShareTrendData(
  interval: TimeWindow["interval"],
): BrowserTrendData {
  return {
    ok: true,
    interval,
    series: [],
    data: [],
  };
}

function fallbackUnlessAborted<T>(error: unknown, fallback: () => T): T {
  if (error instanceof Error && error.name === "AbortError") throw error;
  return fallback();
}

/** Identical observers (overview and chart) share one cancellable query. */
export function shareTrendQueryOptions(input: {
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  queryKey: readonly unknown[];
  fetchTrend: ShareTrendFetcher;
  comparisonQuery: DashboardComparisonQuery | null;
  transport?: PrivateReadTransport;
  limit?: number;
}) {
  const {
    siteId,
    window,
    filters,
    queryKey,
    fetchTrend,
    comparisonQuery,
    transport,
    limit = 5,
  } = input;
  const filtersKey = filterQueryKey(filters);
  const comparisonFiltersKey = comparisonQuery
    ? filterQueryKey(comparisonQuery.filters)
    : "none";
  const currentDataWindow = {
    from: window.from,
    to: window.to,
    interval: window.interval,
    timeZone: window.timeZone,
  };
  const comparisonDataWindow = comparisonQuery
    ? {
        from: comparisonQuery.window.from,
        to: comparisonQuery.window.to,
        interval: comparisonQuery.window.interval,
        timeZone: comparisonQuery.window.timeZone,
      }
    : null;
  return queryOptions({
    queryKey: [
      "dashboard",
      "share-trend",
      ...queryKey,
      siteId,
      window.from,
      window.to,
      window.interval,
      window.timeZone,
      filtersKey,
      comparisonQuery?.mode ?? "none",
      comparisonQuery?.window.from ?? "none",
      comparisonQuery?.window.to ?? "none",
      comparisonQuery?.window.interval ?? "none",
      comparisonQuery?.window.timeZone ?? "none",
      comparisonFiltersKey,
      limit,
    ],
    queryFn: async ({ signal }) => {
      const fetchShareTrend = (
        requestedWindow: TimeWindow,
        requestedFilters: FilterDocument,
      ) =>
        fetchTrend(siteId, requestedWindow, requestedFilters, {
          limit,
          signal,
          ...(transport ? { transport } : {}),
        }).catch((error) =>
          fallbackUnlessAborted(error, () =>
            emptyShareTrendData(requestedWindow.interval),
          ),
        );
      const [trendData, comparisonTrendData] = await Promise.all([
        fetchShareTrend(window, filters),
        comparisonQuery
          ? fetchShareTrend(comparisonQuery.window, comparisonQuery.filters)
          : Promise.resolve(null),
      ]);
      return {
        trendData,
        comparisonTrendData,
        dataWindow: currentDataWindow,
        comparisonDataWindow,
      };
    },
  });
}
