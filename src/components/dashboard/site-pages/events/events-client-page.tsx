import type { ComponentProps } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DetailModal } from "@insightflare/product-ui/detail-drawer";
import { Button } from "@insightflare/ui/button";
import { MetricSummaryGrid } from "@insightflare/ui/metric-summary-grid";
import {
  ResponsiveDropdownMenu,
  ResponsiveDropdownMenuContent,
  ResponsiveDropdownMenuItem,
  ResponsiveDropdownMenuTrigger,
} from "@insightflare/ui/responsive-dropdown-menu";
import { queryOptions, useQuery } from "@tanstack/react-query";

import { AnnotationCoverageNotice } from "@/components/dashboard/annotations/annotation-coverage-notice";
import { useSiteChartAnnotations } from "@/components/dashboard/annotations/site-annotations-context";
import { useDashboardDeferredReadTransport } from "@/components/dashboard/shell/dashboard-query-provider";
import { useDashboardQueryReady } from "@/components/dashboard/shell/dashboard-query-provider";
import { DETAIL_QUERY_PARAM } from "@/components/dashboard/site-pages/common/detail-query-param";
import { useDashboardTimeWindow } from "@/components/dashboard/site-pages/common/use-dashboard-query";
import { EventTypeDetailClientPage } from "@/components/dashboard/site-pages/events/event-type-detail-client-page";
import { LinkActivityReport } from "@/components/dashboard/site-pages/events/link-activity-report";
import {
  createEventMetricItems,
  EventTrendStackedBarCard,
} from "@/components/dashboard/site-pages/events/metrics-components";
import { EventPageHeader } from "@/components/dashboard/site-pages/events/page-header";
import { EventRecordsSection } from "@/components/dashboard/site-pages/events/records-section";
import { RevenueSection } from "@/components/dashboard/site-pages/events/revenue-section";
import { parseOverviewCardFilters } from "@/components/dashboard/site-pages/overview/overview-filter-model";
import { OverviewPagesSection } from "@/components/dashboard/site-pages/overview/pages-section";
import { type OverviewPagesSectionCardData } from "@/components/dashboard/site-pages/overview/types";
import { useHydrated } from "@/hooks/use-hydrated";
import {
  EVENT_INITIAL_TREND_LIMIT,
  fetchEventComparisonTab,
} from "@/lib/dashboard/client/data/events";
import {
  fetchEventsSummary,
  fetchEventsTrend,
} from "@/lib/dashboard/client/data/index";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import {
  pushUrlWithoutNavigation,
  replaceUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import { type DeferredPrivateReads } from "@/lib/dashboard/client/request";
import type { DashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { resolveDashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { serializeDashboardSearchParams } from "@/lib/dashboard/filter-state";
import { MEDIA_REPORT_KEYS } from "@/lib/dashboard/media-report-keys";
import {
  CLIPBOARD_EVENT_KEY,
  FORM_FIELD_EVENT_KEY,
  FORM_SUBMIT_EVENT_KEY,
} from "@/lib/dashboard/observation-report-keys";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { STAGE3_REPORT_KEYS } from "@/lib/dashboard/stage3-report-keys";
import type {
  EventsSummaryData,
  EventsTrendData,
} from "@/lib/dashboard-api/client/edge";
import {
  ELEMENT_CLICK_KEY,
  ELEMENT_IMPRESSION_KEY,
} from "@/lib/edge/analytics/contract/element-observation-report";
import {
  eventKey,
  FILE_DOWNLOAD_EVENT_KEY,
  NOT_FOUND_EVENT_KEY,
  OUTBOUND_EVENT_KEY,
} from "@/lib/edge/analytics/contract/event-identity";
import { SUPPLEMENTAL_EVENT_REPORTS } from "@/lib/edge/analytics/contract/supplemental-event-report";
import { SITE_SEARCH_REPORT_KEY } from "@/lib/events/site-search-identifiers";
import { WEBMCP_EVENT_KEY } from "@/lib/events/webmcp";
import type { FilterDocument } from "@/lib/filter-contract";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import {
  capturePerceptionGuard,
  observeLoadedDimension,
} from "@/lib/perception-search/runtime";
interface EventsClientPageProps {
  locale: Locale;
  messages: AppMessages;
  siteId: string;
  siteDomain: string;
  pathname: string;
  deferredReads?: DeferredPrivateReads | null;
}
function emptySummary(): EventsSummaryData {
  return {
    ok: true,
    summary: {
      events: 0,
      eventTypes: 0,
      sessions: 0,
      visitors: 0,
      avgEventsPerSession: 0,
    },
    cards: emptySummaryCards(),
  };
}
function emptySummaryCards(): EventsSummaryData["cards"] {
  return {
    event: {
      name: [],
    },
    page: {
      path: [],
      title: [],
      hostname: [],
    },
  };
}
const EMPTY_SUMMARY = emptySummary();
function emptyOverviewPageSectionCards(): OverviewPagesSectionCardData {
  return {
    page: {
      path: [],
      query: [],
      title: [],
      hostname: [],
      entry: [],
      exit: [],
    },
    source: {
      domain: [],
      link: [],
    },
    client: {
      browser: [],
      osVersion: [],
      deviceType: [],
      language: [],
      screenSize: [],
    },
    geo: {
      country: [],
      region: [],
      city: [],
      continent: [],
      timezone: [],
      organization: [],
    },
  };
}
function buildEventCardDataOverride(
  rows: EventsSummaryData["cards"]["event"]["name"],
): OverviewPagesSectionCardData {
  const emptyCards = emptyOverviewPageSectionCards();
  return {
    ...emptyCards,
    page: {
      ...emptyCards.page,
      path: rows,
    },
  };
}
function buildContextCardDataOverride(
  page: EventsSummaryData["cards"]["page"],
): OverviewPagesSectionCardData {
  const emptyCards = emptyOverviewPageSectionCards();
  return {
    ...emptyCards,
    page: {
      ...emptyCards.page,
      path: page.path,
      title: page.title,
      hostname: page.hostname,
    },
  };
}
function emptyTrend(interval: TimeWindow["interval"]): EventsTrendData {
  return {
    ok: true,
    interval,
    series: [],
    data: [],
  };
}
function detailQueryTarget(
  pathname: string,
  searchParams: URLSearchParams,
  detailId: string,
): string | null {
  const normalized = detailId.trim();
  if (!normalized) return null;

  const params = new URLSearchParams(searchParams.toString());
  params.set(DETAIL_QUERY_PARAM, normalized);
  params.delete("eventName");
  const query = serializeDashboardSearchParams(params);
  return query ? `${pathname}?${query}` : pathname;
}
function comparisonLabelForEvents(
  messages: AppMessages,
  mode: "same" | "previous" | undefined,
  hasComparisonFilter: boolean,
): string {
  return mode === "previous" && !hasComparisonFilter
    ? messages.dashboardHeader.previousPeriod
    : messages.dashboardHeader.compareButton;
}
const EMPTY_EVENT_COMPARISON_CARDS = buildEventCardDataOverride([]);
export function eventsAnalyticsQueryOptions(input: {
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
    : "none";
  const baseKey = [
    siteId,
    timeWindow.from,
    timeWindow.to,
    timeWindow.interval,
    timeWindow.timeZone,
    filtersKey,
    comparisonQuery?.mode ?? "none",
    comparisonQuery?.window.from ?? "none",
    comparisonQuery?.window.to ?? "none",
    comparisonQuery?.window.interval ?? "none",
    comparisonQuery?.window.timeZone ?? "none",
    comparisonFiltersKey,
  ];
  const summary = queryOptions({
    queryKey: ["dashboard", "events-summary", ...baseKey],
    queryFn: async ({ signal }) => {
      const observationGuard = capturePerceptionGuard(siteId);
      const options = { signal, ...(transport ? { transport } : {}) };
      const [summary, comparisonSummary] = await Promise.all([
        fetchEventsSummary(siteId, timeWindow, filters, options).then(
          (summary) => {
            if (!signal.aborted)
              observeLoadedDimension(
                siteId,
                "event.name",
                // `event.name` filters address ordinary names only.
                summary.cards.event.name
                  .filter((row) => !row.kind || row.kind === "custom")
                  .map((row) => row.label),
                observationGuard,
              );
            return summary;
          },
        ),
        comparisonQuery
          ? fetchEventsSummary(
              siteId,
              comparisonQuery.window,
              comparisonQuery.filters,
              options,
            )
          : Promise.resolve(undefined),
      ]);
      return { summary, comparisonSummary };
    },
    enabled: queryReady,
  });
  const trend = queryOptions({
    queryKey: ["dashboard", "events-trend", ...baseKey],
    queryFn: async ({ signal }) => {
      const options = {
        limit: EVENT_INITIAL_TREND_LIMIT,
        signal,
        ...(transport ? { transport } : {}),
      };
      const [trend, comparisonTrend] = await Promise.all([
        fetchEventsTrend(siteId, timeWindow, filters, options),
        comparisonQuery
          ? fetchEventsTrend(
              siteId,
              comparisonQuery.window,
              comparisonQuery.filters,
              options,
            )
          : Promise.resolve(undefined),
      ]);
      return { trend, comparisonTrend };
    },
    enabled: queryReady,
  });

  return { summary, trend };
}
export function EventsClientPage({
  locale,
  messages,
  siteId,
  siteDomain,
  pathname,
  deferredReads,
}: EventsClientPageProps) {
  const hydrated = useHydrated();
  const queryReady = useDashboardQueryReady();
  const transport = useDashboardDeferredReadTransport(deferredReads);
  const labels = messages.events;
  const [linkActivityOpen, setLinkActivityOpen] = useState(false);
  const searchParams = useLiveSearchParams();
  const detailEventName = searchParams.get(DETAIL_QUERY_PARAM)?.trim() || "";
  const openedDetailFromListRef = useRef(false);
  const timeWindow = useDashboardTimeWindow();
  const searchParamsKey = searchParams.toString();
  const filters = useMemo(
    () => parseOverviewCardFilters(new URLSearchParams(searchParamsKey)),
    [searchParamsKey],
  );
  const comparisonQuery = useMemo(
    () =>
      resolveDashboardComparisonQuery(
        new URLSearchParams(searchParamsKey),
        timeWindow,
        filters,
      ),
    [filters, searchParamsKey, timeWindow],
  );

  useEffect(() => {
    if (!detailEventName) {
      openedDetailFromListRef.current = false;
    }
  }, [detailEventName]);

  const options = eventsAnalyticsQueryOptions({
    siteId,
    window: timeWindow,
    filters,
    comparisonQuery,
    transport,
    enabled: queryReady,
  });
  const summaryQuery = useQuery(options.summary);
  const trendQuery = useQuery(options.trend);
  const summary = summaryQuery.data?.summary ?? EMPTY_SUMMARY;
  const trend = trendQuery.data?.trend ?? emptyTrend(timeWindow.interval);
  const { annotations, annotationStatus } = useSiteChartAnnotations(
    siteId,
    timeWindow,
    {
      enabled: queryReady,
      transport,
    },
  );
  const comparisonLabel = comparisonLabelForEvents(
    messages,
    comparisonQuery?.mode,
    Boolean(comparisonQuery?.filters.root),
  );
  const initialLoading = summaryQuery.isPending && !summaryQuery.data;

  // System events (kind != custom) are separate identities; their drill-down
  // is not routed by name, so a name click must never open the same-named
  // ordinary event.
  const systemEventLabels = useRef(new Set<string>());
  const openEventType = useCallback(
    (eventName: string) => {
      if (systemEventLabels.current.has(eventName)) return;
      const target = detailQueryTarget(pathname, searchParams, eventName);
      if (!target) return;
      openedDetailFromListRef.current = true;
      pushUrlWithoutNavigation(target);
    },
    [pathname, searchParams],
  );
  // The chart reports the raw name, which a system series may share with an
  // ordinary event.
  const trendSeries = trend.series;
  const openTrendEvent = useCallback(
    (eventName: string) => {
      const system = trendSeries.some(
        (series) =>
          series.eventName === eventName &&
          series.kind !== undefined &&
          series.kind !== "custom",
      );
      if (!system) openEventType(eventName);
    },
    [openEventType, trendSeries],
  );
  const closeEventType = useCallback(() => {
    const params = new URLSearchParams(globalThis.window.location.search);
    if (!params.has(DETAIL_QUERY_PARAM)) return;

    if (openedDetailFromListRef.current) {
      openedDetailFromListRef.current = false;
      globalThis.window.history.back();
      return;
    }

    params.delete(DETAIL_QUERY_PARAM);
    params.delete("eventName");
    const query = serializeDashboardSearchParams(params);
    replaceUrlWithoutNavigation(query ? `${pathname}?${query}` : pathname);
  }, [pathname]);
  const siteBasePath = useMemo(
    () => pathname.replace(/\/events$/, ""),
    [pathname],
  );
  const eventCardDataOverride = useMemo<OverviewPagesSectionCardData>(() => {
    for (const row of summary.cards.event.name)
      if (row.kind && row.kind !== "custom")
        systemEventLabels.current.add(row.label);
    return buildEventCardDataOverride(summary.cards.event.name);
  }, [summary.cards.event.name]);
  const contextCardDataOverride = useMemo<OverviewPagesSectionCardData>(
    () => buildContextCardDataOverride(summary.cards.page),
    [summary.cards.page],
  );

  const comparisonFetchers = useMemo(() => {
    type Fetcher = NonNullable<
      NonNullable<
        ComponentProps<typeof OverviewPagesSection>["pageCardFetchers"]
      >["path"]
    >;
    const make =
      (tab: Parameters<typeof fetchEventComparisonTab>[2]): Fetcher =>
      (id, w, f, scope, options) =>
        fetchEventComparisonTab(id, w, tab, f, {
          ...options,
          resolvedScope: scope,
          transport,
        }).then((page) => {
          if (tab === "name")
            for (const row of page.items)
              if ((row as { kind?: string }).kind !== undefined) {
                const kind = (row as { kind?: string }).kind;
                if (kind !== "custom") systemEventLabels.current.add(row.label);
              }
          return page;
        });
    return {
      event: { path: make("name") },
      context: {
        path: make("path"),
        title: make("title"),
        hostname: make("hostname"),
      },
    };
  }, [transport]);

  return (
    <div className="space-y-6">
      <EventPageHeader
        messages={messages}
        title={messages.events.title}
        subtitle={messages.events.subtitle}
        actions={
          <div className="flex flex-wrap gap-2">
            {!siteId.startsWith("public:") ? (
              <Button
                variant="outline"
                size="sm"
                disabled={!hydrated}
                aria-expanded={linkActivityOpen}
                aria-controls="event-link-activity"
                onClick={() => setLinkActivityOpen((v) => !v)}
              >
                {labels.linkActivity.title}
              </Button>
            ) : null}
            {!siteId.startsWith("public:")
              ? (
                  [
                    [NOT_FOUND_EVENT_KEY, messages.events.notFound.title],
                    [
                      SITE_SEARCH_REPORT_KEY,
                      messages.events.siteSearchReport.title,
                    ],
                    ...(
                      [
                        "engagement",
                        "anchorNavigation",
                        "uiInteraction",
                      ] as const
                    ).map(
                      (kind) =>
                        [
                          eventKey(SUPPLEMENTAL_EVENT_REPORTS[kind].name, true),
                          labels.supplementalReports[kind],
                        ] as const,
                    ),
                    [WEBMCP_EVENT_KEY, messages.events.webMcpReport.title],
                    [MEDIA_REPORT_KEYS.start, labels.mediaReport.title],
                    [
                      FORM_FIELD_EVENT_KEY,
                      messages.events.formFieldReport.title,
                    ],
                    [STAGE3_REPORT_KEYS.pwa[0], labels.stage3Reports.pwa.title],
                    [
                      STAGE3_REPORT_KEYS.print[0],
                      labels.stage3Reports.print.title,
                    ],
                    [
                      STAGE3_REPORT_KEYS.network[0],
                      labels.stage3Reports.network.title,
                    ],
                    [
                      STAGE3_REPORT_KEYS.files[0],
                      labels.stage3Reports.files.title,
                    ],
                    [
                      FORM_SUBMIT_EVENT_KEY,
                      labels.observationReports.formTitle,
                    ],
                    [
                      CLIPBOARD_EVENT_KEY,
                      labels.observationReports.clipboardTitle,
                    ],
                    [
                      FILE_DOWNLOAD_EVENT_KEY,
                      messages.events.fileDownloads.title,
                    ],
                  ] as const
                ).map(([key, label]) => (
                  <Button key={key} asChild variant="outline" size="sm">
                    <a
                      href={
                        detailQueryTarget(pathname, searchParams, key) ??
                        undefined
                      }
                      onClick={(e) => {
                        if (
                          e.ctrlKey ||
                          e.metaKey ||
                          e.shiftKey ||
                          e.altKey ||
                          e.button !== 0
                        )
                          return;
                        e.preventDefault();
                        openedDetailFromListRef.current = true;
                        pushUrlWithoutNavigation(e.currentTarget.href);
                      }}
                    >
                      {label}
                    </a>
                  </Button>
                ))
              : null}
            <Button
              variant="outline"
              size="sm"
              onClick={() => openEventType(OUTBOUND_EVENT_KEY)}
            >
              {labels.outbound.title}
            </Button>
            {!siteId.startsWith("public:") && (
              <ResponsiveDropdownMenu modal={false}>
                <ResponsiveDropdownMenuTrigger asChild>
                  <Button variant="outline" size="sm" disabled={!hydrated}>
                    {labels.elementObservations.report}
                  </Button>
                </ResponsiveDropdownMenuTrigger>
                <ResponsiveDropdownMenuContent
                  title={labels.elementObservations.report}
                  align="end"
                >
                  <ResponsiveDropdownMenuItem
                    onSelect={() => openEventType(ELEMENT_CLICK_KEY)}
                  >
                    {labels.elementObservations.clickTitle}
                  </ResponsiveDropdownMenuItem>
                  <ResponsiveDropdownMenuItem
                    onSelect={() => openEventType(ELEMENT_IMPRESSION_KEY)}
                  >
                    {labels.elementObservations.impressionTitle}
                  </ResponsiveDropdownMenuItem>
                </ResponsiveDropdownMenuContent>
              </ResponsiveDropdownMenu>
            )}
          </div>
        }
      />

      {!siteId.startsWith("public:") && linkActivityOpen ? (
        <div id="event-link-activity">
          <LinkActivityReport
            initialKind="internal"
            siteId={siteId}
            window={timeWindow}
            filters={filters}
            labels={labels.linkActivity}
            locale={locale}
          />
        </div>
      ) : null}
      <MetricSummaryGrid
        items={createEventMetricItems({
          locale,
          labels,
          summary: summary.summary,
          comparisonSummary: summaryQuery.data?.comparisonSummary?.summary,
          comparisonLabel,
          loading: summaryQuery.isPending || summaryQuery.isFetching,
        })}
      />

      <div>
        <AnnotationCoverageNotice locale={locale} status={annotationStatus} />
        <EventTrendStackedBarCard
          locale={locale}
          labels={labels}
          trend={trend}
          comparisonTrend={trendQuery.data?.comparisonTrend}
          comparisonWindow={comparisonQuery?.window}
          window={timeWindow}
          title={labels.trendTitle}
          loading={trendQuery.isPending || trendQuery.isFetching}
          cumulativeLabel={messages.common.cumulativeEvents}
          currentPeriodLabel={messages.dashboardHeader.compareCurrentPeriod}
          comparisonLabel={comparisonLabel}
          onSelectEvent={openTrendEvent}
          annotations={annotations}
        />
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <OverviewPagesSection
          locale={locale}
          messages={messages}
          siteId={siteId}
          siteDomain={siteDomain}
          pathname={pathname}
          filters={filters}
          loading={initialLoading}
          queryEnabled={
            queryReady && (Boolean(comparisonQuery) || !initialLoading)
          }
          cardDataOverride={
            comparisonQuery
              ? EMPTY_EVENT_COMPARISON_CARDS
              : eventCardDataOverride
          }
          pageCardFetchers={comparisonFetchers.event}
          pageCardRequestNamespace="event-name"
          visibleCards={["page"]}
          pageCardTabs={["path"]}
          pageCardTabMetaOverride={{
            path: {
              label: labels.topEvents,
              columnLabel: labels.eventName,
              primaryMetricLabel: labels.totalEvents,
              mono: false,
              showIcon: false,
            },
          }}
          pageCardFilterEnabledOverride={{ path: false }}
          pageCardNavigableTabs={[]}
          pageCardDetailTabs={["path"]}
          pageCardDetailClickResolvers={{
            path: ({ value }) => openEventType(value),
          }}
          pageCardShowVisitors
          primaryMetricLabel={labels.totalEvents}
          sectionClassName="xl:grid-cols-1"
        />

        <OverviewPagesSection
          locale={locale}
          messages={messages}
          siteId={siteId}
          siteDomain={siteDomain}
          pathname={siteBasePath}
          filters={filters}
          loading={initialLoading}
          queryEnabled={
            queryReady && (Boolean(comparisonQuery) || !initialLoading)
          }
          cardDataOverride={
            comparisonQuery
              ? EMPTY_EVENT_COMPARISON_CARDS
              : contextCardDataOverride
          }
          pageCardFetchers={comparisonFetchers.context}
          pageCardRequestNamespace="event-context"
          visibleCards={["page"]}
          pageCardTabs={["path", "title", "hostname"]}
          primaryMetricLabel={labels.totalEvents}
          sectionClassName="xl:grid-cols-1"
        />
      </div>

      <RevenueSection
        locale={locale}
        labels={messages.events.revenue}
        siteId={siteId}
        window={timeWindow}
        transport={transport}
        enabled={queryReady}
      />

      <EventRecordsSection
        locale={locale}
        messages={messages}
        labels={labels}
        siteId={siteId}
        pathname={pathname}
        window={timeWindow}
        filters={filters}
        transport={transport}
      />

      {detailEventName ? (
        <DetailModal
          ariaLabel={messages.events.detailTitle}
          modalKey={`event:${detailEventName}`}
          onClose={closeEventType}
        >
          <EventTypeDetailClientPage
            locale={locale}
            messages={messages}
            siteId={siteId}
            siteDomain={siteDomain}
            pathname={pathname}
            eventName={detailEventName}
          />
        </DetailModal>
      ) : null}
    </div>
  );
}
