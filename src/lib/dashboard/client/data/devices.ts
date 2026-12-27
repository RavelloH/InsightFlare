import { queryOptions } from "@tanstack/react-query";

import {
  fetchClientCrossBreakdown,
  fetchClientDimensionTrend,
} from "@/lib/dashboard/client/data/browser";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import type { DashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type {
  BrowserCrossBreakdownDimensionData,
  BrowserTrendData,
} from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract";

function emptyDimension(): BrowserCrossBreakdownDimensionData {
  return {
    columns: [],
    rows: [],
    totalVisitors: 0,
  };
}

const EMPTY_SCREEN_TREND: BrowserTrendData = {
  ok: true,
  interval: "day",
  series: [],
  data: [],
};

export function deviceCrossBreakdownQueryOptions(
  input: {
    siteId: string;
    window: TimeWindow;
    filters: FilterDocument;
    transport?: PrivateReadTransport;
    comparisonQuery?: DashboardComparisonQuery | null;
  },
  secondaryDimension: "browser" | "operatingSystem",
) {
  const { siteId, window, filters, transport, comparisonQuery } = input;
  const filtersKey = filterQueryKey(filters);
  const comparisonFiltersKey = comparisonQuery
    ? filterQueryKey(comparisonQuery.filters)
    : "none";
  return queryOptions({
    queryKey: [
      "dashboard",
      "device-cross-breakdown",
      secondaryDimension,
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
    ],
    queryFn: async ({ signal }) => {
      const fetchDimension = (
        requestedWindow: TimeWindow,
        requestedFilters: FilterDocument,
      ) =>
        fetchClientCrossBreakdown(
          siteId,
          requestedWindow,
          "deviceType",
          secondaryDimension,
          requestedFilters,
          {
            primaryLimit: 5,
            secondaryLimit: 6,
            signal,
            ...(transport ? { transport } : {}),
          },
        ).catch((error) => {
          if (error instanceof Error && error.name === "AbortError")
            throw error;
          return emptyDimension();
        });
      const [current, comparison] = await Promise.all([
        fetchDimension(window, filters),
        comparisonQuery
          ? fetchDimension(comparisonQuery.window, comparisonQuery.filters)
          : Promise.resolve(null),
      ]);
      return { current, comparison };
    },
  });
}

export function deviceScreenBreakdownQueryOptions({
  siteId,
  window,
  filters,
  transport,
  comparisonQuery,
}: {
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  transport?: PrivateReadTransport;
  comparisonQuery?: DashboardComparisonQuery | null;
}) {
  return queryOptions({
    queryKey: [
      "dashboard",
      "device-screen-breakdown",
      siteId,
      window.from,
      window.to,
      window.timeZone,
      window.interval,
      filterQueryKey(filters),
      comparisonQuery?.mode ?? "none",
      comparisonQuery?.window.from ?? "none",
      comparisonQuery?.window.to ?? "none",
      comparisonQuery?.window.timeZone ?? "none",
      comparisonQuery ? filterQueryKey(comparisonQuery.filters) : "none",
    ],
    queryFn: async ({ signal }) => {
      try {
        const [current, comparison] = await Promise.all([
          fetchClientDimensionTrend(siteId, window, "screenSize", filters, {
            limit: 10,
            signal,
            ...(transport ? { transport } : {}),
          }),
          comparisonQuery
            ? fetchClientDimensionTrend(
                siteId,
                comparisonQuery.window,
                "screenSize",
                comparisonQuery.filters,
                { limit: 10, signal, ...(transport ? { transport } : {}) },
              )
            : Promise.resolve(null),
        ]);
        return { current, comparison };
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        return { current: EMPTY_SCREEN_TREND, comparison: null };
      }
    },
  });
}
