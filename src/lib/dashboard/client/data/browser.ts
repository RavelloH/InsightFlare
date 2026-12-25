import { queryOptions } from "@tanstack/react-query";

import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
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
import type { ClientDimensionKey } from "@/lib/dashboard-api/client/edge";
import type {
  BrowserCrossBreakdownData,
  BrowserCrossBreakdownDimensionData,
  BrowserRadarData,
  BrowserRadarItem,
  BrowserTrendData,
  BrowserVersionBreakdownData,
  ClientCrossBreakdownData,
} from "@/lib/dashboard-api/client/edge";
import {
  attachFilterScopePreference,
  type FilterDocument,
} from "@/lib/filter-contract";
export async function fetchClientDimensionTrend(
  siteId: string,
  window: TimeWindow,
  dimension: ClientDimensionKey,
  filters?: FilterDocument,
  options?: {
    limit?: number;
    signal?: AbortSignal;
    transport?: PrivateReadTransport;
  },
): Promise<BrowserTrendData> {
  return fetchPrivateJson<BrowserTrendData>(
    "/api/private/client-dimension-trend",
    withFilters(
      {
        siteId,
        from: window.from,
        to: window.to,
        timeZone: window.timeZone,
        interval: window.interval,
        dimension,
        limit: options?.limit ?? 5,
      },
      filters,
    ),
    {
      signal: options?.signal,
      ...(options?.transport ? { transport: options.transport } : {}),
    },
  );
}
export async function fetchClientCrossBreakdown(
  siteId: string,
  window: TimeWindow,
  primaryDimension: ClientDimensionKey,
  secondaryDimension: ClientDimensionKey,
  filters?: FilterDocument,
  options?: {
    primaryLimit?: number;
    secondaryLimit?: number;
    signal?: AbortSignal;
    transport?: PrivateReadTransport;
  },
): Promise<BrowserCrossBreakdownDimensionData> {
  const response = await fetchPrivateJson<ClientCrossBreakdownData>(
    "/api/private/client-cross-breakdown",
    withFilters(
      {
        siteId,
        from: window.from,
        to: window.to,
        timeZone: window.timeZone,
        primaryDimension,
        secondaryDimension,
        primaryLimit: options?.primaryLimit ?? 5,
        secondaryLimit: options?.secondaryLimit ?? 6,
      },
      filters,
    ),
    {
      signal: options?.signal,
      ...(options?.transport ? { transport: options.transport } : {}),
    },
  );
  return response.data;
}
export async function fetchBrowserTrend(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: {
    limit?: number;
    signal?: AbortSignal;
    transport?: PrivateReadTransport;
  },
): Promise<BrowserTrendData> {
  return fetchPrivateJson<BrowserTrendData>(
    "/api/private/browser-trend",
    withFilters(
      {
        siteId,
        from: window.from,
        to: window.to,
        timeZone: window.timeZone,
        interval: window.interval,
        limit: options?.limit ?? 5,
      },
      filters,
    ),
    {
      signal: options?.signal,
      ...(options?.transport ? { transport: options.transport } : {}),
    },
  );
}
export async function fetchBrowserEngineTrend(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: {
    limit?: number;
    signal?: AbortSignal;
    transport?: PrivateReadTransport;
  },
): Promise<BrowserTrendData> {
  return fetchPrivateJson<BrowserTrendData>(
    "/api/private/browser-engine-trend",
    withFilters(
      {
        siteId,
        from: window.from,
        to: window.to,
        timeZone: window.timeZone,
        interval: window.interval,
        limit: options?.limit ?? 5,
      },
      filters,
    ),
    {
      signal: options?.signal,
      ...(options?.transport ? { transport: options.transport } : {}),
    },
  );
}
export async function fetchBrowserVersionBreakdown(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: {
    browserLimit?: number;
    versionLimit?: number;
    /** Splits the major versions of Safari into minor versions. */
    minorVersions?: boolean;
    signal?: AbortSignal;
    transport?: PrivateReadTransport;
  },
): Promise<BrowserVersionBreakdownData> {
  const requestParams = withFilters(
    {
      siteId,
      from: window.from,
      to: window.to,
      timeZone: window.timeZone,
      browserLimit: options?.browserLimit ?? 0,
      versionLimit: options?.versionLimit ?? 5,
      ...(options?.minorVersions ? { minorVersions: 1 } : {}),
    },
    filters,
  );
  return fetchPrivateJson<BrowserVersionBreakdownData>(
    "/api/private/browser-version-breakdown",
    requestParams,
    options?.signal || options?.transport
      ? {
          signal: options?.signal,
          ...(options?.transport ? { transport: options.transport } : {}),
        }
      : undefined,
  );
}
export async function fetchBrowserCrossBreakdown(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: {
    browserLimit?: number;
    osLimit?: number;
    deviceTypeLimit?: number;
    signal?: AbortSignal;
    transport?: PrivateReadTransport;
  },
): Promise<BrowserCrossBreakdownData> {
  const requestParams = withFilters(
    {
      siteId,
      from: window.from,
      to: window.to,
      timeZone: window.timeZone,
      browserLimit: options?.browserLimit ?? 8,
      osLimit: options?.osLimit ?? 6,
      deviceTypeLimit: options?.deviceTypeLimit ?? 5,
    },
    filters,
  );
  return fetchPrivateJson<BrowserCrossBreakdownData>(
    "/api/private/browser-cross-breakdown",
    requestParams,
    options?.signal || options?.transport
      ? {
          signal: options?.signal,
          ...(options?.transport ? { transport: options.transport } : {}),
        }
      : undefined,
  );
}
export async function fetchBrowserRadar(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: { signal?: AbortSignal; transport?: PrivateReadTransport },
): Promise<BrowserRadarData> {
  const requestParams = withFilters(
    {
      siteId,
      from: window.from,
      to: window.to,
      timeZone: window.timeZone,
    },
    filters,
  );
  return fetchPrivateJson<BrowserRadarData>(
    "/api/private/browser-radar",
    requestParams,
    options?.signal || options?.transport
      ? {
          signal: options?.signal,
          ...(options?.transport ? { transport: options.transport } : {}),
        }
      : undefined,
  );
}

export function fetchDeviceTypeTrend(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: {
    limit?: number;
    signal?: AbortSignal;
    transport?: PrivateReadTransport;
  },
) {
  return fetchClientDimensionTrend(
    siteId,
    window,
    "deviceType",
    filters,
    options,
  );
}
export function fetchOperatingSystemTrend(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: {
    limit?: number;
    signal?: AbortSignal;
    transport?: PrivateReadTransport;
  },
) {
  return fetchClientDimensionTrend(
    siteId,
    window,
    "operatingSystem",
    filters,
    options,
  );
}
export function startTechnologyInitialReads(
  page: "browsers" | "devices",
  siteId: string,
  window: TimeWindow,
  search: URLSearchParams,
  transport: PrivateReadTransport,
  /** Starts all reads at once, so that they can share a statement. */
  runBatch: (reads: readonly (() => Promise<unknown>)[]) => Promise<unknown>,
): void {
  const document = parseFilterDocumentFromSearchParams(search);
  const filters = document.root
    ? document
    : attachFilterScopePreference(document, "auto");
  const comparison = resolveDashboardComparisonQuery(search, window, filters);
  const versions = (
    w: TimeWindow,
    f: FilterDocument,
    options: { versionLimit: number; minorVersions?: boolean },
  ) =>
    fetchBrowserVersionBreakdown(siteId, w, f, {
      browserLimit: 0,
      ...options,
      transport,
    });
  const period = (w: TimeWindow, f: FilterDocument) =>
    page === "browsers"
      ? [
          () => fetchBrowserTrend(siteId, w, f, { limit: 5, transport }),
          () => fetchBrowserEngineTrend(siteId, w, f, { limit: 5, transport }),
          () => fetchBrowserRadar(siteId, w, f, { transport }),
          () => versions(w, f, { versionLimit: 5 }),
          () => fetchBrowserCrossBreakdown(siteId, w, f, { transport }),
        ]
      : [
          () => fetchDeviceTypeTrend(siteId, w, f, { limit: 5, transport }),
          () =>
            fetchOperatingSystemTrend(siteId, w, f, { limit: 5, transport }),
          () =>
            fetchClientDimensionTrend(siteId, w, "screenSize", f, {
              limit: 10,
              transport,
            }),
          ...(["browser", "operatingSystem"] as const).map(
            (secondary) => () =>
              fetchClientCrossBreakdown(siteId, w, "deviceType", secondary, f, {
                primaryLimit: 5,
                secondaryLimit: 6,
                transport,
              }),
          ),
        ];
  void runBatch([
    ...period(window, filters),
    ...(comparison ? period(comparison.window, comparison.filters) : []),
    ...(page === "browsers"
      ? [
          () =>
            versions(window, filters, { versionLimit: 0, minorVersions: true }),
        ]
      : []),
  ]).catch(() => undefined);
}

function emptyBrowserCrossBreakdown(): BrowserCrossBreakdownData {
  const emptyDimension = {
    columns: [],
    rows: [],
    totalVisitors: 0,
  };
  return {
    ok: true,
    operatingSystem: emptyDimension,
    deviceType: emptyDimension,
  };
}
function emptyBrowserCrossBreakdownUnlessAborted(
  error: unknown,
): BrowserCrossBreakdownData {
  if (error instanceof Error && error.name === "AbortError") throw error;
  return emptyBrowserCrossBreakdown();
}
export function browserCrossBreakdownQueryOptions({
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
  const filtersKey = filterQueryKey(filters);
  const comparisonFiltersKey = comparisonQuery
    ? filterQueryKey(comparisonQuery.filters)
    : "none";
  return queryOptions({
    queryKey: [
      "dashboard",
      "browser-cross-breakdown",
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
      const fetchBreakdown = (
        requestedWindow: TimeWindow,
        requestedFilters: FilterDocument,
      ) =>
        fetchBrowserCrossBreakdown(siteId, requestedWindow, requestedFilters, {
          signal,
          ...(transport ? { transport } : {}),
        }).catch(emptyBrowserCrossBreakdownUnlessAborted);

      const [current, comparison] = await Promise.all([
        fetchBreakdown(window, filters),
        comparisonQuery
          ? fetchBreakdown(comparisonQuery.window, comparisonQuery.filters)
          : Promise.resolve(null),
      ]);

      return { current, comparison };
    },
  });
}

function emptyBrowserRadarUnlessAborted(error: unknown): BrowserRadarItem[] {
  if (error instanceof Error && error.name === "AbortError") throw error;
  return [];
}
export function browserRadarQueryOptions({
  siteId,
  window: tw,
  filters,
  transport,
  comparisonQuery,
}: {
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  transport?: PrivateReadTransport;
  comparisonQuery: DashboardComparisonQuery | null;
}) {
  const filtersKey = filterQueryKey(filters);
  const comparisonFiltersKey = comparisonQuery
    ? filterQueryKey(comparisonQuery.filters)
    : "none";
  return queryOptions({
    queryKey: [
      "dashboard",
      "browser-radar",
      siteId,
      tw.from,
      tw.to,
      tw.timeZone,
      filtersKey,
      comparisonQuery?.mode ?? "none",
      comparisonQuery?.window.from ?? "none",
      comparisonQuery?.window.to ?? "none",
      comparisonQuery?.window.interval ?? "none",
      comparisonQuery?.window.timeZone ?? "none",
      comparisonFiltersKey,
    ],
    queryFn: async ({ signal }) => {
      const fetchRadarData = (
        requestedWindow: TimeWindow,
        requestedFilters: FilterDocument,
      ) =>
        fetchBrowserRadar(siteId, requestedWindow, requestedFilters, {
          signal,
          ...(transport ? { transport } : {}),
        })
          .then((result) =>
            Array.isArray(result.data)
              ? result.data
              : ([] as BrowserRadarItem[]),
          )
          .catch(emptyBrowserRadarUnlessAborted);

      const [current, comparison] = await Promise.all([
        fetchRadarData(tw, filters),
        comparisonQuery
          ? fetchRadarData(comparisonQuery.window, comparisonQuery.filters)
          : Promise.resolve(null),
      ]);
      return { current, comparison };
    },
  });
}

function emptyBrowserVersionBreakdown(): BrowserVersionBreakdownData {
  return { ok: true, data: [] };
}
function emptyBrowserVersionBreakdownUnlessAborted(
  error: unknown,
): BrowserVersionBreakdownData {
  if (error instanceof Error && error.name === "AbortError") throw error;
  return emptyBrowserVersionBreakdown();
}
export function browserVersionBreakdownQueryOptions({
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
  const filtersKey = filterQueryKey(filters);
  const comparisonFiltersKey = comparisonQuery
    ? filterQueryKey(comparisonQuery.filters)
    : "none";
  return queryOptions({
    queryKey: [
      "dashboard",
      "browser-version-breakdown",
      siteId,
      window.from,
      window.to,
      window.timeZone,
      filtersKey,
      comparisonQuery?.mode ?? "none",
      comparisonQuery?.window.from ?? "none",
      comparisonQuery?.window.to ?? "none",
      comparisonQuery?.window.timeZone ?? "none",
      comparisonFiltersKey,
    ],
    queryFn: async ({ signal }) => {
      const fetchBreakdown = (
        requestedWindow: TimeWindow,
        requestedFilters: FilterDocument,
      ) =>
        fetchBrowserVersionBreakdown(
          siteId,
          requestedWindow,
          requestedFilters,
          {
            browserLimit: 0,
            versionLimit: 5,
            signal,
            ...(transport ? { transport } : {}),
          },
        ).catch(emptyBrowserVersionBreakdownUnlessAborted);

      const [current, comparison] = await Promise.all([
        fetchBreakdown(window, filters),
        comparisonQuery
          ? fetchBreakdown(comparisonQuery.window, comparisonQuery.filters)
          : Promise.resolve(null),
      ]);
      return { current, comparison };
    },
  });
}

export function caniuseBrowsersQueryOptions({
  siteId,
  window: tw,
  filters,
  transport,
}: {
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  transport?: PrivateReadTransport;
}) {
  return queryOptions({
    queryKey: [
      "dashboard",
      "caniuse-browser-versions",
      siteId,
      tw.from,
      tw.to,
      tw.timeZone,
      filterQueryKey(filters),
    ],
    queryFn: async ({ signal }) => {
      try {
        return await fetchBrowserVersionBreakdown(siteId, tw, filters, {
          browserLimit: 0,
          versionLimit: 0,
          minorVersions: true,
          signal,
          ...(transport ? { transport } : {}),
        });
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        return emptyBrowserVersionBreakdown();
      }
    },
  });
}
