import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import { withFilters } from "@/lib/dashboard/client/utils";
import { resolveDashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import {
  parseFilterDocumentFromSearchParams,
  type TimeWindow,
} from "@/lib/dashboard/query-state";
import type { ClientDimensionKey } from "@/lib/dashboard-api/client/edge";
import type {
  BrowserCrossBreakdownData,
  BrowserCrossBreakdownDimensionData,
  BrowserRadarData,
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
