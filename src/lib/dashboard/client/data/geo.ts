import { queryOptions } from "@tanstack/react-query";

import { parseGeoLocationValue } from "@/lib/analytics/geo-location";
import {
  emptyOverviewGeoPoints,
  emptyOverviewGeoTab,
} from "@/lib/dashboard/client/data/empty";
import type {
  DashboardListRequestOptions,
  OverviewGeoDimensionTab,
  OverviewGeoTabRows,
  PrivateReadTransport,
} from "@/lib/dashboard/client/data/types";
import { fetchPrivateJson } from "@/lib/dashboard/client/request";
import {
  normalizePaginatedCollection,
  withComparison,
  withFilters,
} from "@/lib/dashboard/client/utils";
import {
  type DashboardComparisonQuery,
  resolveDashboardComparisonQuery,
} from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { setDashboardFilterValue } from "@/lib/dashboard/filter-state";
import {
  parseFilterDocumentFromSearchParams,
  type TimeWindow,
} from "@/lib/dashboard/query-state";
import type {
  OverviewGeoPointsData,
  OverviewGeoTabData,
} from "@/lib/dashboard-api/client/edge";
import {
  attachFilterScopePreference,
  type FilterDocument,
  type FilterScope,
  filterScopePreferenceFromDocument,
} from "@/lib/filter-contract";
import { isReportObservationEligible } from "@/lib/realtime/report-window";
function emptyGeoPointsUnlessAborted(error: unknown): OverviewGeoPointsData {
  if (error instanceof Error && error.name === "AbortError") throw error;
  return emptyOverviewGeoPoints();
}
function emptyGeoTabUnlessAborted(error: unknown): OverviewGeoTabData {
  if (error instanceof Error && error.name === "AbortError") throw error;
  return emptyOverviewGeoTab();
}
function normalizeGeoDimensionLabel(
  tab: OverviewGeoDimensionTab,
  row: Record<string, unknown>,
): string {
  const label = String(row.label ?? "").trim();
  const value = String(row.value ?? "").trim();
  const fallback = label || value;
  if (tab !== "region" && tab !== "city") return fallback;
  const segmentIndex = tab === "region" ? 2 : 3;
  return (
    fallback
      .split("::")
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0)[segmentIndex] || fallback
  );
}
export function overviewGeoPointsFilters(
  filters: FilterDocument,
): FilterDocument {
  return attachFilterScopePreference(
    {
      ...filters,
      country: undefined,
      geo: undefined,
      geoContinent: undefined,
      geoTimezone: undefined,
      geoOrganization: undefined,
    } as FilterDocument,
    filterScopePreferenceFromDocument(filters) ?? "auto",
  );
}
type OverviewGeoPointsOptions = DashboardListRequestOptions & {
  applyGeoFilter?: boolean;
  liveGeoCut?: boolean;
  resolvedScope?: FilterScope;
};

/** SSR planners only need to start the exact request, not normalize its rows. */
export function requestOverviewGeoPoints<T>(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: OverviewGeoPointsOptions,
): Promise<T> {
  return fetchPrivateJson<T>(
    "/api/private/overview-geo-points",
    withComparison(
      withFilters(
        {
          siteId,
          from: window.from,
          to: window.to,
          timeZone: window.timeZone,
          limit: options?.limit ?? 5000,
          ...(options?.applyGeoFilter ? { applyGeoFilter: 1 } : {}),
          ...(options?.liveGeoCut ? { liveGeoCut: 1 } : {}),
        },
        filters,
        options?.resolvedScope,
      ),
      options?.comparison,
      {
        metric: options?.comparisonMetric,
        sortBy: options?.comparisonSortBy,
      },
    ),
    {
      signal: options?.signal,
      batchOverview: options?.batchOverview,
      transport: options?.transport,
    },
  );
}
export async function fetchOverviewGeoPoints(
  siteId: string,
  window: TimeWindow,
  filters?: FilterDocument,
  options?: OverviewGeoPointsOptions,
): Promise<OverviewGeoPointsData> {
  return requestOverviewGeoPoints<OverviewGeoPointsData>(
    siteId,
    window,
    filters,
    options,
  )
    .then((payload) => ({
      ok: payload.ok,
      ...(options?.liveGeoCut &&
      Number.isSafeInteger(payload.liveCutMs) &&
      Number(payload.liveCutMs) > window.from &&
      Number(payload.liveCutMs) <= window.to
        ? { liveCutMs: payload.liveCutMs }
        : {}),
      data: Array.isArray(payload.data)
        ? payload.data.map((row) => ({
            latitude: Number((row as { latitude?: unknown }).latitude ?? 0),
            longitude: Number((row as { longitude?: unknown }).longitude ?? 0),
            timestampMs: Number(
              (row as { timestampMs?: unknown }).timestampMs ?? 0,
            ),
            country: String((row as { country?: unknown }).country ?? ""),
            region: String((row as { region?: unknown }).region ?? ""),
            regionCode: String(
              (row as { regionCode?: unknown }).regionCode ?? "",
            ),
            city: String((row as { city?: unknown }).city ?? ""),
            pointCount: Math.max(
              1,
              Number((row as { pointCount?: unknown }).pointCount ?? 1),
            ),
          }))
        : [],
      countryCounts: Array.isArray(payload.countryCounts)
        ? payload.countryCounts.map((row) => ({
            country: String((row as { country?: unknown }).country ?? ""),
            views: Number((row as { views?: unknown }).views ?? 0),
            sessions: Number((row as { sessions?: unknown }).sessions ?? 0),
            visitors: Number((row as { visitors?: unknown }).visitors ?? 0),
          }))
        : [],
      regionCounts: Array.isArray(payload.regionCounts)
        ? payload.regionCounts.map((row) => ({
            value: String((row as { value?: unknown }).value ?? ""),
            label: String((row as { label?: unknown }).label ?? ""),
            views: Number((row as { views?: unknown }).views ?? 0),
            sessions: Number((row as { sessions?: unknown }).sessions ?? 0),
            visitors: Number((row as { visitors?: unknown }).visitors ?? 0),
          }))
        : [],
      cityCounts: Array.isArray(payload.cityCounts)
        ? payload.cityCounts.map((row) => ({
            value: String((row as { value?: unknown }).value ?? ""),
            label: String((row as { label?: unknown }).label ?? ""),
            views: Number((row as { views?: unknown }).views ?? 0),
            sessions: Number((row as { sessions?: unknown }).sessions ?? 0),
            visitors: Number((row as { visitors?: unknown }).visitors ?? 0),
          }))
        : [],
    }))
    .catch(emptyGeoPointsUnlessAborted);
}
export async function fetchOverviewGeoDimensionTab(
  siteId: string,
  window: TimeWindow,
  tab: OverviewGeoDimensionTab,
  filters?: FilterDocument,
  options?: {
    limit?: number;
    signal?: AbortSignal;
    transport?: PrivateReadTransport;
    resolvedScope?: FilterScope;
    comparison?: DashboardListRequestOptions["comparison"];
    comparisonMetric?: DashboardListRequestOptions["comparisonMetric"];
    comparisonSortBy?: DashboardListRequestOptions["comparisonSortBy"];
  },
): Promise<OverviewGeoTabRows> {
  const page = await fetchOverviewGeoDimensionTabPage(
    siteId,
    window,
    tab,
    filters,
    options,
  );
  return page.items as unknown as OverviewGeoTabRows;
}
/** Paginated form used by TabbedDataTableCard loaders. */
export async function fetchOverviewGeoDimensionTabPage(
  siteId: string,
  window: TimeWindow,
  tab: OverviewGeoDimensionTab,
  filters?: FilterDocument,
  options?: DashboardListRequestOptions & { resolvedScope?: FilterScope },
): Promise<OverviewGeoTabData["data"]> {
  const payload = await fetchPrivateJson<OverviewGeoTabData>(
    `/api/private/overview-geo-${tab}`,
    withComparison(
      withFilters(
        {
          siteId,
          from: window.from,
          to: window.to,
          timeZone: window.timeZone,
          limit: options?.limit ?? 100,
          ...(options?.cursor ? { cursor: options.cursor } : {}),
          ...(options?.search?.trim() ? { search: options.search.trim() } : {}),
          ...(options?.sort ? { sort: options.sort } : {}),
          ...(options?.direction ? { direction: options.direction } : {}),
        },
        filters,
        options?.resolvedScope,
      ),
      options?.comparison,
      {
        metric: options?.comparisonMetric,
        sortBy: options?.comparisonSortBy,
      },
    ),
    {
      signal: options?.signal,
      batchOverview: options?.batchOverview,
      transport: options?.transport,
    },
  ).catch(emptyGeoTabUnlessAborted);
  const rows = normalizePaginatedCollection<
    OverviewGeoTabData["data"]["items"][number]
  >(payload.data);
  return {
    ...rows,
    items: rows.items.map((row) => ({
      ...row,
      value:
        String((row as { value?: unknown }).value ?? "").trim() ||
        String((row as { label?: unknown }).label ?? "").trim(),
      label: normalizeGeoDimensionLabel(
        tab,
        row as unknown as Record<string, unknown>,
      ),
      views: Number((row as { views?: unknown }).views ?? 0),
      sessions: Number((row as { sessions?: unknown }).sessions ?? 0),
      visitors: Number((row as { visitors?: unknown }).visitors ?? 0),
    })) as OverviewGeoTabRows,
  };
}

/** A geographic drill-down replaces only the geographic control, in both periods. */
export function resolveGeoPageRequest(
  filters: FilterDocument,
  comparison: DashboardComparisonQuery | null,
  locationValue: string | null,
  options?: { allowSubCountryDrilldown?: boolean },
) {
  const allowSubCountryDrilldown = options?.allowSubCountryDrilldown ?? true;
  const location = allowSubCountryDrilldown
    ? parseGeoLocationValue(locationValue)
    : null;
  const applyLocation = (document: FilterDocument) =>
    location
      ? setDashboardFilterValue(document, "geo", location.canonical)
      : document;
  const statsTab: OverviewGeoDimensionTab = location
    ? location.level === "country"
      ? "region"
      : "city"
    : "country";
  return {
    location,
    filters: applyLocation(filters),
    statsTab,
    comparison: comparison
      ? { ...comparison, filters: applyLocation(comparison.filters) }
      : null,
  };
}
export const GEO_PAGE_POINT_LIMIT = 5000;
export function geoPageStatsLimit(tab: OverviewGeoDimensionTab) {
  return tab === "city" ? 600 : 400;
}
/** Both the private route preloader and SSR planner must choose the same
 * query. The points endpoint already returns the complete country counts. */
export function shouldUseGeoLiveBaseline(
  siteId: string,
  window: TimeWindow,
  filters: FilterDocument,
  comparison: DashboardComparisonQuery | null,
  locationValue: string | null,
  authorized: boolean,
) {
  return (
    authorized &&
    !locationValue &&
    isReportObservationEligible(siteId, window, filters, comparison, "private")
  );
}
export function startGeoInitialReads(
  siteId: string,
  window: TimeWindow,
  search: URLSearchParams,
  transport: PrivateReadTransport,
): void {
  const document = parseFilterDocumentFromSearchParams(search);
  const filters = document.root
    ? document
    : attachFilterScopePreference(document, "auto");
  const request = resolveGeoPageRequest(
    filters,
    resolveDashboardComparisonQuery(search, window, filters),
    search.get("location"),
  );
  const liveGeoCut = shouldUseGeoLiveBaseline(
    siteId,
    window,
    filters,
    request.comparison,
    search.get("location"),
    true,
  );
  void requestOverviewGeoPoints<unknown>(siteId, window, request.filters, {
    limit: GEO_PAGE_POINT_LIMIT,
    applyGeoFilter: Boolean(request.location),
    liveGeoCut,
    transport,
  }).catch(() => undefined);
  if (liveGeoCut) return;
  void fetchOverviewGeoDimensionTab(
    siteId,
    window,
    request.statsTab,
    request.filters,
    {
      limit: geoPageStatsLimit(request.statsTab),
      comparison: request.comparison,
      comparisonMetric: "views",
      comparisonSortBy: "current",
      transport,
    },
  ).catch(() => undefined);
}

export function geoAnalyticsQueryOptions(input: {
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  comparisonQuery: DashboardComparisonQuery | null;
  locationValue: string | null;
  transport?: PrivateReadTransport;
  enabled?: boolean;
  realtime?: boolean;
  allowSubCountryDrilldown?: boolean;
}) {
  const {
    siteId,
    window,
    filters,
    comparisonQuery,
    locationValue,
    transport,
    enabled: queryReady = true,
    realtime = false,
    allowSubCountryDrilldown = true,
  } = input;
  const {
    location: activeLocation,
    filters: requestFilters,
    statsTab,
    comparison: comparisonRequest,
  } = resolveGeoPageRequest(filters, comparisonQuery, locationValue, {
    allowSubCountryDrilldown,
  });
  const locationKey = activeLocation?.canonical ?? "";
  const requestFiltersKey = filterQueryKey(requestFilters);
  const comparisonFiltersKey = comparisonRequest
    ? filterQueryKey(comparisonRequest.filters)
    : "none";
  const baseKey = [
    siteId,
    window.from,
    window.to,
    window.interval,
    window.timeZone,
    locationKey,
    requestFiltersKey,
  ];
  const liveBaseline = shouldUseGeoLiveBaseline(
    siteId,
    window,
    filters,
    comparisonQuery,
    locationValue,
    realtime,
  );
  const points = queryOptions({
    queryKey: [
      "dashboard",
      "geo-points",
      ...baseKey,
      ...(liveBaseline ? ["live-cut"] : []),
    ],
    queryFn: async ({ signal }) => ({
      siteId,
      locationKey,
      value: await fetchOverviewGeoPoints(siteId, window, requestFilters, {
        limit: GEO_PAGE_POINT_LIMIT,
        applyGeoFilter: Boolean(activeLocation),
        liveGeoCut: liveBaseline,
        signal,
        ...(transport ? { transport } : {}),
      }),
    }),
    placeholderData: (previous) =>
      previous?.siteId === siteId && previous.locationKey === locationKey
        ? previous
        : undefined,
    enabled: queryReady,
  });
  const stats = queryOptions({
    queryKey: [
      "dashboard",
      "geo-stats",
      ...baseKey,
      statsTab,
      comparisonRequest?.mode ?? "none",
      comparisonRequest?.window.from ?? "none",
      comparisonRequest?.window.to ?? "none",
      comparisonRequest?.window.interval ?? "none",
      comparisonRequest?.window.timeZone ?? "none",
      comparisonFiltersKey,
    ],
    queryFn: async ({ signal }) => ({
      siteId,
      locationKey,
      value: await fetchOverviewGeoDimensionTab(
        siteId,
        window,
        statsTab,
        requestFilters,
        {
          limit: geoPageStatsLimit(statsTab),
          comparison: comparisonRequest,
          comparisonMetric: "views",
          comparisonSortBy: "current",
          signal,
          ...(transport ? { transport } : {}),
        },
      ),
    }),
    placeholderData: (previous) =>
      previous?.siteId === siteId && previous.locationKey === locationKey
        ? previous
        : undefined,
    enabled: queryReady && !liveBaseline,
  });

  return { points, stats, liveBaseline };
}
