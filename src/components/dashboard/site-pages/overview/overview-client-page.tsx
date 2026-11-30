import { useCallback, useEffect, useMemo } from "react";
import { PageHeading } from "@insightflare/ui/page-heading";

import { OverviewGeoPointsMapCard } from "@/components/dashboard/geo/overview-geo-points-map-card";
import { useDashboardDeferredReadTransport } from "@/components/dashboard/shell/dashboard-query-provider";
import {
  useDashboardQueryControls,
  useDashboardQueryReady,
  useDashboardScopePreference,
  useDashboardTimeWindow,
} from "@/components/dashboard/shell/dashboard-query-provider";
import {
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import {
  dashboardFilterValue,
  serializeDashboardSearchParams,
  setDashboardFilterValue,
  withDashboardFilterSearchParams,
} from "@/lib/dashboard/filter-state";
import { resolveFilterScope } from "@/lib/edge/analytics/contract/scoped-filter";
import { attachFilterScopePreference } from "@/lib/filter-contract";
import { retainLiveOverview } from "@/lib/realtime/client";
import { usePathname } from "@/lib/router";

import { OverviewMetricsSection, OverviewTrendSection } from "./metrics";
import {
  useOverviewComparisonQuery,
  useOverviewLiveReport,
} from "./metrics-data";
import {
  extractGeoCountryCodeFromFilterValue,
  parseOverviewCardFilters,
} from "./overview-filter-model";
import { OverviewPagesSection } from "./pages-section";
import { type OverviewClientPageProps } from "./types";
export function OverviewClientPage({
  locale,
  messages,
  siteId,
  siteDomain,
  pathname,
  showSourceLinkTab,
  deferredReads,
  realtimeAuthorizationScope,
  annotationsAccess,
}: OverviewClientPageProps) {
  const queryEnabled = useDashboardQueryReady();
  const transport = useDashboardDeferredReadTransport(deferredReads);
  const searchParams = useLiveSearchParams();
  const livePathname = usePathname() || pathname;
  const window = useDashboardTimeWindow();
  const scopePreference = useDashboardScopePreference();
  const resolvedScope = useMemo(
    () => resolveFilterScope("overview", scopePreference),
    [scopePreference],
  );
  const searchParamsKey = searchParams.toString();
  const requestFilters = useMemo(
    () => parseOverviewCardFilters(new URLSearchParams(searchParamsKey)),
    [searchParamsKey],
  );
  // Overview's Auto scope is resolved once by the parent operation (event)
  // and passed to every dashboard child request. The URL remains Auto.
  const resolvedRequestFilters = useMemo(
    () =>
      resolvedScope
        ? attachFilterScopePreference(requestFilters, resolvedScope)
        : requestFilters,
    [requestFilters, resolvedScope],
  );
  const comparisonQuery = useOverviewComparisonQuery(
    window,
    resolvedRequestFilters,
  );
  const { refreshWindow } = useDashboardQueryControls();
  const debug =
    searchParams.get("realtimePreview") === "1" && import.meta.env.DEV;
  const liveInput = useMemo(
    () => ({
      siteId,
      window,
      filters: resolvedRequestFilters,
      comparisonQuery,
      transport,
      queryEnabled,
      authorizationScope: realtimeAuthorizationScope,
      enabled:
        !debug &&
        Boolean(realtimeAuthorizationScope) &&
        (import.meta.env.DEV ||
          import.meta.env.VITE_REALTIME_OBSERVATION_MODE === "1"),
      refreshWindow,
    }),
    [
      siteId,
      window,
      resolvedRequestFilters,
      comparisonQuery,
      transport,
      queryEnabled,
      realtimeAuthorizationScope,
      debug,
      refreshWindow,
    ],
  );
  const liveReport = useOverviewLiveReport(liveInput);
  const liveActive = liveReport.result?.phase === "observed";
  useEffect(() => {
    if (liveActive) return retainLiveOverview(siteId);
  }, [liveActive, siteId]);
  const selectedGeoValue = dashboardFilterValue(requestFilters, "geo") ?? null;
  const selectedGeoCountry = useMemo(() => {
    return extractGeoCountryCodeFromFilterValue(selectedGeoValue);
  }, [selectedGeoValue]);
  const handleMapCountrySelect = useCallback(
    (countryCode: string | null) => {
      const normalizedCurrent = String(selectedGeoCountry ?? "")
        .trim()
        .toUpperCase();
      const normalizedNext = String(countryCode ?? "")
        .trim()
        .toUpperCase();
      const nextCountry =
        normalizedNext.length > 0 && normalizedNext !== normalizedCurrent
          ? normalizedNext
          : undefined;
      const nextDocument = setDashboardFilterValue(
        requestFilters,
        "geo",
        nextCountry,
      );
      const params = withDashboardFilterSearchParams(
        searchParams,
        nextDocument,
      );
      const nextQuery = serializeDashboardSearchParams(params);
      const target = nextQuery ? `${livePathname}?${nextQuery}` : livePathname;
      const current = serializeDashboardSearchParams(searchParams);
      if (nextQuery !== current) {
        replaceUrlWithoutNavigation(target);
      }
    },
    [livePathname, requestFilters, searchParams, selectedGeoCountry],
  );

  return (
    <div className="space-y-6">
      <PageHeading
        title={messages.overview.title}
        subtitle={messages.overview.subtitle}
      />
      <OverviewMetricsSection
        realtimeAuthorizationScope={
          debug ? realtimeAuthorizationScope : undefined
        }
        liveReport={liveReport}
        locale={locale}
        messages={messages}
        siteId={siteId}
        window={window}
        filters={resolvedRequestFilters}
        transport={transport}
        queryEnabled={queryEnabled}
      />
      <OverviewTrendSection
        liveReport={liveReport}
        annotationsAccess={annotationsAccess}
        locale={locale}
        messages={messages}
        siteId={siteId}
        window={window}
        filters={resolvedRequestFilters}
        transport={transport}
        queryEnabled={queryEnabled}
      />
      <OverviewPagesSection
        liveDimensions={liveReport.dimensions?.completeTotals}
        liveDimensionDeltas={liveReport.dimensions?.afterCut}
        locale={locale}
        messages={messages}
        siteId={siteId}
        siteDomain={siteDomain}
        pathname={pathname}
        filters={resolvedRequestFilters}
        transport={transport}
        queryEnabled={queryEnabled}
        resolvedScope={resolvedScope ?? undefined}
        showSourceLinkTab={showSourceLinkTab}
      />
      <OverviewGeoPointsMapCard
        liveCountryViews={liveReport.dimensions?.completeTotals?.country}
        liveDimensionDeltas={liveReport.dimensions?.afterCut}
        locale={locale}
        messages={messages}
        siteId={siteId}
        window={window}
        filters={resolvedRequestFilters}
        transport={transport}
        queryEnabled={queryEnabled}
        resolvedScope={resolvedScope ?? undefined}
        selectedCountryCode={selectedGeoCountry}
        onCountrySelect={handleMapCountrySelect}
      />
    </div>
  );
}
