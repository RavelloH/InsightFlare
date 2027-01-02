import { keepPreviousData, queryOptions } from "@tanstack/react-query";

import { emptyPerformance } from "@/lib/dashboard/client/data/empty";
import type {
  PrivateReadTransport,
  RetentionGranularity,
} from "@/lib/dashboard/client/data/types";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import { withFilters } from "@/lib/dashboard/client/utils";
import {
  type DashboardComparisonQuery,
  resolveDashboardComparisonQuery,
} from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import {
  parseFilterDocumentFromSearchParams,
  type TimeWindow,
} from "@/lib/dashboard/query-state";
import type {
  PerformanceData,
  RetentionData,
} from "@/lib/dashboard-api/client/edge";
import {
  attachFilterScopePreference,
  type FilterDocument,
} from "@/lib/filter-contract";
function fallbackUnlessAborted<T>(error: unknown, fallback: () => T): T {
  if (error instanceof Error && error.name === "AbortError") throw error;
  if (
    error instanceof Error &&
    (error.message === "pagination_contract_violation" ||
      error.message === "events_trend_contract_violation")
  ) {
    throw error;
  }
  return fallback();
}
export async function fetchPerformance(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: { signal?: AbortSignal; transport?: PrivateReadTransport },
): Promise<PerformanceData> {
  const requestParams = withFilters(
    {
      siteId,
      from: window.from,
      to: window.to,
      timeZone: window.timeZone,
      interval: window.interval,
    },
    filters,
  );
  const request =
    options?.signal || options?.transport
      ? fetchPrivateJson<PerformanceData>(
          "/api/private/performance",
          requestParams,
          {
            signal: options.signal,
            ...(options.transport ? { transport: options.transport } : {}),
          },
        )
      : fetchPrivateJson<PerformanceData>(
          "/api/private/performance",
          requestParams,
        );
  return request.catch((error) =>
    fallbackUnlessAborted(error, () => emptyPerformance(window.interval)),
  );
}
export async function fetchRetention(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: {
    granularity?: RetentionGranularity;
    /** Event keys; with either set, cohorts come from events. */
    startEvent?: string;
    returnEvent?: string;
    breakdown?: string;
    countBy?: string;
    signal?: AbortSignal;
  },
): Promise<RetentionData> {
  const granularity = options?.granularity ?? "week";
  const requestParams = withFilters(
    {
      siteId,
      from: window.from,
      to: window.to,
      timeZone: window.timeZone,
      granularity,
      ...(options?.startEvent ? { startEvent: options.startEvent } : {}),
      ...(options?.returnEvent ? { returnEvent: options.returnEvent } : {}),
      ...(options?.breakdown ? { breakdown: options.breakdown } : {}),
      ...(options?.countBy ? { countBy: options.countBy } : {}),
    },
    filters,
  );
  return options?.signal
    ? fetchPrivateJson<RetentionData>("/api/private/retention", requestParams, {
        signal: options.signal,
      })
    : fetchPrivateJson<RetentionData>("/api/private/retention", requestParams);
}

/** RUM already has a composite dashboard endpoint: do not repeat its SQL for each metric/card. */
export function startPerformanceInitialReads(
  siteId: string,
  window: TimeWindow,
  search: URLSearchParams,
  transport: PrivateReadTransport,
): void {
  const document = parseFilterDocumentFromSearchParams(search);
  const filters = document.root
    ? document
    : attachFilterScopePreference(document, "auto");
  const comparison = resolveDashboardComparisonQuery(search, window, filters);
  void fetchPerformance(siteId, window, filters, { transport }).catch(
    () => undefined,
  );
  if (comparison)
    void fetchPerformance(siteId, comparison.window, comparison.filters, {
      transport,
    }).catch(() => undefined);
}

export function performanceQueryOptions(input: {
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  comparisonQuery: DashboardComparisonQuery | null;
  transport?: PrivateReadTransport;
  enabled?: boolean;
}) {
  const {
    siteId,
    window: timeWindow,
    filters,
    comparisonQuery,
    transport,
    enabled: queryReady = true,
  } = input;
  const filtersKey = filterQueryKey(filters);
  const comparisonFiltersKey = comparisonQuery
    ? filterQueryKey(comparisonQuery.filters)
    : null;
  return queryOptions({
    queryKey: [
      "dashboard",
      "performance",
      siteId,
      timeWindow.from,
      timeWindow.to,
      timeWindow.interval,
      timeWindow.timeZone,
      filtersKey,
      comparisonQuery?.mode ?? null,
      comparisonQuery?.window.from ?? null,
      comparisonQuery?.window.to ?? null,
      comparisonQuery?.window.interval ?? null,
      comparisonQuery?.window.timeZone ?? null,
      comparisonFiltersKey,
    ],
    queryFn: async ({ signal }) => {
      const currentPromise = fetchPerformance(siteId, timeWindow, filters, {
        signal,
        ...(transport ? { transport } : {}),
      });
      const comparisonPromise = comparisonQuery
        ? fetchPerformance(
            siteId,
            comparisonQuery.window,
            comparisonQuery.filters,
            { signal, ...(transport ? { transport } : {}) },
          )
        : Promise.resolve(null);
      const [performanceData, comparisonData] = await Promise.all([
        currentPromise,
        comparisonPromise,
      ]);

      return {
        performanceData,
        comparisonData,
        dataWindow: {
          from: timeWindow.from,
          to: timeWindow.to,
          interval: timeWindow.interval,
          timeZone: timeWindow.timeZone,
        },
        comparisonDataWindow: comparisonQuery
          ? {
              from: comparisonQuery.window.from,
              to: comparisonQuery.window.to,
              interval: comparisonQuery.window.interval,
              timeZone: comparisonQuery.window.timeZone,
            }
          : null,
      };
    },
    placeholderData: keepPreviousData,
    enabled: queryReady,
  });
}
