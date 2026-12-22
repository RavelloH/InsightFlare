import { memo, useMemo } from "react";
import { TrafficPairBarChart } from "@insightflare/product-ui/charts";
import { useDetailModalClose } from "@insightflare/product-ui/detail-drawer";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { MetricSummaryGrid } from "@insightflare/ui/metric-summary-grid";
import { RiPulseLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { AnnotationCoverageNotice } from "@/components/dashboard/annotations/annotation-coverage-notice";
import { useSiteChartAnnotations } from "@/components/dashboard/annotations/site-annotations-context";
import { JourneyDetailStateSwitch } from "@/components/dashboard/journeys/journey-detail-state";
import { useDashboardTimeWindow } from "@/components/dashboard/site-pages/common/use-dashboard-query";
import { ElementObservationBreakdowns } from "@/components/dashboard/site-pages/events/element-observation-breakdown";
import { EventFieldsCard } from "@/components/dashboard/site-pages/events/fields-card";
import { FileDownloadReport } from "@/components/dashboard/site-pages/events/file-download-report";
import { MediaReport } from "@/components/dashboard/site-pages/events/media-report";
import { createEventMetricItems } from "@/components/dashboard/site-pages/events/metrics-components";
import { NotFoundReport } from "@/components/dashboard/site-pages/events/not-found-report";
import { ObservationReport } from "@/components/dashboard/site-pages/events/observation-reports";
import { OutboundBreakdown } from "@/components/dashboard/site-pages/events/outbound-breakdown";
import { EventPageHeader } from "@/components/dashboard/site-pages/events/page-header";
import { EventRecordsSection } from "@/components/dashboard/site-pages/events/records-section";
import {
  selectStage3ReportLabels,
  Stage3Report,
} from "@/components/dashboard/site-pages/events/stage3-report";
import { parseOverviewCardFilters } from "@/components/dashboard/site-pages/overview/overview-filter-model";
import { OverviewPagesSection } from "@/components/dashboard/site-pages/overview/pages-section";
import {
  fetchEventTypeContextCards,
  fetchEventTypeDetail,
  type OverviewTabRows,
} from "@/lib/dashboard/client/data/index";
import { useLiveSearchParams } from "@/lib/dashboard/client/history";
import { resolveDashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import { isMediaReportKey } from "@/lib/dashboard/media-report-keys";
import {
  CLIPBOARD_EVENT_KEY,
  FORM_FIELD_EVENT_KEY,
  isFormReportKey,
} from "@/lib/dashboard/observation-report-keys";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import { stage3ReportKind } from "@/lib/dashboard/stage3-report-keys";
import type { EventTypeDetailData } from "@/lib/dashboard-api/client/edge";
import {
  ELEMENT_CLICK_KEY,
  isElementObservationKey,
} from "@/lib/edge/analytics/contract/element-observation-report";
import {
  eventTargetFromKey,
  eventTargetKey,
  FILE_DOWNLOAD_EVENT_KEY,
  NOT_FOUND_EVENT_KEY,
  OUTBOUND_EVENT_KEY,
} from "@/lib/edge/analytics/contract/event-identity";
import { supplementalReportKind } from "@/lib/edge/analytics/contract/supplemental-event-report";
import { SITE_SEARCH_REPORT_KEY } from "@/lib/events/site-search-identifiers";
import { WEBMCP_EVENT_KEY } from "@/lib/events/webmcp";
import type { FilterDocument, FilterScope } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { FormFieldReportCard } from "./form-field-report";
import { SiteSearchReport } from "./site-search-report";
import { SupplementalReport } from "./supplemental-report";
import { WebMcpReport } from "./webmcp-call-report";
interface EventTypeDetailClientPageProps {
  locale: Locale;
  messages: AppMessages;
  siteId: string;
  siteDomain: string;
  pathname: string;
  eventName: string;
}
function emptyEventTypeDetail(eventName: string): EventTypeDetailData {
  return {
    ok: true,
    eventName,
    summary: {
      events: 0,
      eventTypes: eventName ? 1 : 0,
      sessions: 0,
      visitors: 0,
      avgEventsPerSession: 0,
      shareOfAllEvents: 0,
    },
    trend: {
      data: [],
    },
    breakdowns: {
      pages: [],
      countries: [],
      devices: [],
      browsers: [],
    },
    cards: emptyDetailCards(),
  };
}
function emptyDetailCards(): EventTypeDetailData["cards"] {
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
type EventTypeContextFetcherOptions = {
  comparison?: {
    mode: "same" | "previous";
    window: TimeWindow;
    filters: FilterDocument;
  } | null;
  signal?: AbortSignal;
};
function eventContextRowKey(row: OverviewTabRows[number]): string {
  const canonicalValue = row.value?.trim();
  return row.key?.trim() || canonicalValue || String(row.label ?? "").trim();
}
function eventContextRowMetricValue(
  row: OverviewTabRows[number] | undefined,
  metric: "views" | "sessions" | "visitors",
): number {
  return Math.max(0, Number(row?.[metric] ?? 0));
}
function mergeEventTypeContextRows(
  currentRows: OverviewTabRows,
  comparisonRows: OverviewTabRows,
): OverviewTabRows {
  const currentByKey = new Map(
    currentRows.map((row) => [eventContextRowKey(row), row]),
  );
  const comparisonByKey = new Map(
    comparisonRows.map((row) => [eventContextRowKey(row), row]),
  );
  const keys = [
    ...currentRows.map(eventContextRowKey),
    ...comparisonRows
      .map(eventContextRowKey)
      .filter((key) => !currentByKey.has(key)),
  ];

  return keys.map((key) => {
    const current = currentByKey.get(key);
    const comparison = comparisonByKey.get(key);
    const row = current ??
      comparison ?? {
        label: key,
        views: 0,
        sessions: 0,
        visitors: 0,
      };
    const views = eventContextRowMetricValue(current, "views");
    const sessions = eventContextRowMetricValue(current, "sessions");
    const visitors = eventContextRowMetricValue(current, "visitors");
    const referenceViews = eventContextRowMetricValue(comparison, "views");
    const referenceSessions = eventContextRowMetricValue(
      comparison,
      "sessions",
    );
    const referenceVisitors = eventContextRowMetricValue(
      comparison,
      "visitors",
    );
    const relativeChange = (value: number, reference: number) =>
      reference === 0 ? null : (value - reference) / reference;

    return {
      ...row,
      key,
      label: row.label ?? key,
      views,
      sessions,
      visitors,
      reference: {
        views: referenceViews,
        sessions: referenceSessions,
        visitors: referenceVisitors,
      },
      change: {
        views: {
          absolute: views - referenceViews,
          relative: relativeChange(views, referenceViews),
        },
        sessions: {
          absolute: sessions - referenceSessions,
          relative: relativeChange(sessions, referenceSessions),
        },
        visitors: {
          absolute: visitors - referenceVisitors,
          relative: relativeChange(visitors, referenceVisitors),
        },
      },
    };
  });
}
function createEventTypeContextFetcher(
  eventName: string,
  cardKey: string,
  select: (cards: EventTypeDetailData["cards"]) => OverviewTabRows,
) {
  return async (
    siteId: string,
    window: TimeWindow,
    filters: FilterDocument,
    _resolvedScope?: FilterScope,
    options?: EventTypeContextFetcherOptions,
  ): Promise<OverviewTabRows> => {
    const currentRequest = fetchEventTypeContextCards(
      siteId,
      window,
      eventName,
      cardKey,
      filters,
    );
    const comparison = options?.comparison;
    if (!comparison) return select(await currentRequest);

    const [currentCards, comparisonCards] = await Promise.all([
      currentRequest,
      fetchEventTypeContextCards(
        siteId,
        comparison.window,
        eventName,
        cardKey,
        comparison.filters,
      ),
    ]);

    return mergeEventTypeContextRows(
      select(currentCards),
      select(comparisonCards),
    );
  };
}
function comparisonLabelForEventDetail(
  messages: AppMessages,
  mode: "same" | "previous" | undefined,
  hasComparisonFilter: boolean,
): string {
  return mode === "previous" && !hasComparisonFilter
    ? messages.dashboardHeader.previousPeriod
    : messages.dashboardHeader.compareButton;
}
export const EventTypeDetailClientPage = memo(
  function EventTypeDetailClientPage({
    locale,
    messages,
    siteId,
    siteDomain,
    pathname,
    eventName,
  }: EventTypeDetailClientPageProps) {
    const modalClose = useDetailModalClose();
    const liveSearchParams = useLiveSearchParams();
    const labels = messages.events;
    const stage3 = stage3ReportKind(eventName);
    const window = useDashboardTimeWindow();
    const eventsPath = pathname.replace(/\/detail$/, "");
    const siteBasePath = eventsPath.replace(/\/events$/, "");
    const liveSearchParamsKey = liveSearchParams.toString();
    const filters = useMemo(
      () => parseOverviewCardFilters(new URLSearchParams(liveSearchParamsKey)),
      [liveSearchParamsKey],
    );
    const filtersKey = useMemo(() => filterQueryKey(filters), [filters]);
    const comparisonQuery = useMemo(
      () =>
        resolveDashboardComparisonQuery(
          new URLSearchParams(liveSearchParamsKey),
          window,
          filters,
        ),
      [filters, liveSearchParamsKey, window],
    );
    const comparisonFiltersKey = useMemo(
      () =>
        comparisonQuery ? filterQueryKey(comparisonQuery.filters) : "none",
      [comparisonQuery],
    );
    const requestFilters = filters;
    const requestWindow = useMemo(
      () => ({
        preset: window.preset,
        from: window.from,
        to: window.to,
        interval: window.interval,
        timeZone: window.timeZone,
      }),
      [window.from, window.interval, window.preset, window.timeZone, window.to],
    );
    const { annotations, annotationStatus } = useSiteChartAnnotations(
      siteId,
      requestWindow,
      { enabled: !stage3 },
    );
    const requestKey = useMemo(
      () =>
        [
          siteId,
          eventName,
          requestWindow.from,
          requestWindow.to,
          requestWindow.interval,
          requestWindow.timeZone,
          filtersKey,
          comparisonQuery?.mode ?? "none",
          comparisonQuery?.window.from ?? "none",
          comparisonQuery?.window.to ?? "none",
          comparisonQuery?.window.interval ?? "none",
          comparisonQuery?.window.timeZone ?? "none",
          comparisonFiltersKey,
        ].join(":"),
      [
        eventName,
        filtersKey,
        requestWindow.from,
        requestWindow.interval,
        requestWindow.timeZone,
        requestWindow.to,
        siteId,
        comparisonFiltersKey,
        comparisonQuery?.mode,
        comparisonQuery?.window.from,
        comparisonQuery?.window.interval,
        comparisonQuery?.window.timeZone,
        comparisonQuery?.window.to,
      ],
    );
    const {
      data,
      isError: error,
      isFetching: loading,
    } = useQuery({
      queryKey: [
        "dashboard",
        "event-type-detail",
        siteId,
        eventName,
        requestWindow.from,
        requestWindow.to,
        requestWindow.interval,
        requestWindow.timeZone,
        filtersKey,
        comparisonQuery?.mode ?? "none",
        comparisonQuery?.window.from ?? "none",
        comparisonQuery?.window.to ?? "none",
        comparisonQuery?.window.interval ?? "none",
        comparisonQuery?.window.timeZone ?? "none",
        comparisonFiltersKey,
      ],
      queryFn: async ({ signal }) => {
        const currentRequest = fetchEventTypeDetail(
          siteId,
          requestWindow,
          eventName,
          requestFilters,
          { signal },
        );
        if (!comparisonQuery) {
          return { current: await currentRequest };
        }

        const [current, comparison] = await Promise.all([
          currentRequest,
          fetchEventTypeDetail(
            siteId,
            comparisonQuery.window,
            eventName,
            comparisonQuery.filters,
            { signal },
          ),
        ]);
        return { current, comparison };
      },
      enabled: typeof window !== "undefined" && Boolean(eventName) && !stage3,
    });
    const detail = data?.current ?? emptyEventTypeDetail(eventName);
    const selectedEventKey = eventTargetKey(
      eventTargetFromKey(eventName) ?? eventName,
    );
    const isOutbound = selectedEventKey === OUTBOUND_EVENT_KEY;
    const isNotFound = selectedEventKey === NOT_FOUND_EVENT_KEY;
    const isElementObservation = isElementObservationKey(selectedEventKey);
    const isSiteSearch = selectedEventKey === SITE_SEARCH_REPORT_KEY;
    const isWebMcp = selectedEventKey === WEBMCP_EVENT_KEY;
    const isDownloads = selectedEventKey === FILE_DOWNLOAD_EVENT_KEY;
    const isMedia = isMediaReportKey(selectedEventKey);
    const isFormField = selectedEventKey === FORM_FIELD_EVENT_KEY;
    const supplementalKind = supplementalReportKind(selectedEventKey);
    const reportTitle = supplementalKind
      ? labels.supplementalReports[supplementalKind]
      : isFormField
        ? labels.formFieldReport.title
        : isSiteSearch
          ? labels.siteSearchReport.title
          : isMedia
            ? labels.mediaReport.title
            : isWebMcp
              ? labels.webMcpReport.title
              : isOutbound
                ? labels.outbound.title
                : isNotFound
                  ? labels.notFound.title
                  : isDownloads
                    ? labels.fileDownloads.title
                    : undefined;
    const observationKind = isFormReportKey(selectedEventKey)
      ? "form"
      : selectedEventKey === CLIPBOARD_EVENT_KEY
        ? "clipboard"
        : null;
    const comparisonDetail = data?.comparison;
    const comparisonLabel = comparisonLabelForEventDetail(
      messages,
      comparisonQuery?.mode,
      Boolean(comparisonQuery?.filters.root),
    );
    const trendData = useMemo(
      () =>
        detail.trend.data.map((point) => ({
          timestampMs: point.timestampMs,
          views: Math.max(0, Number(point.events ?? 0)),
          visitors: Math.max(0, Number(point.visitors ?? 0)),
        })),
      [detail.trend.data],
    );
    const comparisonTrendData = useMemo(
      () =>
        comparisonDetail?.trend.data.map((point) => ({
          timestampMs: point.timestampMs,
          views: Math.max(0, Number(point.events ?? 0)),
          visitors: Math.max(0, Number(point.visitors ?? 0)),
        })),
      [comparisonDetail?.trend.data],
    );
    const contextCardFetchers = useMemo(
      () => ({
        pageCardFetchers: {
          path: createEventTypeContextFetcher(
            eventName,
            "path",
            (cards) => cards.page.path,
          ),
          query: createEventTypeContextFetcher(
            eventName,
            "query",
            (cards) => cards.page.query,
          ),
          title: createEventTypeContextFetcher(
            eventName,
            "title",
            (cards) => cards.page.title,
          ),
          hostname: createEventTypeContextFetcher(
            eventName,
            "hostname",
            (cards) => cards.page.hostname,
          ),
          entry: createEventTypeContextFetcher(
            eventName,
            "entry",
            (cards) => cards.page.entry,
          ),
          exit: createEventTypeContextFetcher(
            eventName,
            "exit",
            (cards) => cards.page.exit,
          ),
        },
        sourceCardFetchers: {
          domain: createEventTypeContextFetcher(
            eventName,
            "sourceDomain",
            (cards) => cards.source.domain,
          ),
          link: createEventTypeContextFetcher(
            eventName,
            "sourceLink",
            (cards) => cards.source.link,
          ),
        },
        clientCardFetchers: {
          browser: createEventTypeContextFetcher(
            eventName,
            "browser",
            (cards) => cards.client.browser,
          ),
          osVersion: createEventTypeContextFetcher(
            eventName,
            "osVersion",
            (cards) => cards.client.osVersion,
          ),
          deviceType: createEventTypeContextFetcher(
            eventName,
            "deviceType",
            (cards) => cards.client.deviceType,
          ),
          language: createEventTypeContextFetcher(
            eventName,
            "language",
            (cards) => cards.client.language,
          ),
          screenSize: createEventTypeContextFetcher(
            eventName,
            "screenSize",
            (cards) => cards.client.screenSize,
          ),
        },
        geoCardFetchers: {
          country: createEventTypeContextFetcher(
            eventName,
            "country",
            (cards) => cards.geo.country,
          ),
          region: createEventTypeContextFetcher(
            eventName,
            "region",
            (cards) => cards.geo.region,
          ),
          city: createEventTypeContextFetcher(
            eventName,
            "city",
            (cards) => cards.geo.city,
          ),
          continent: createEventTypeContextFetcher(
            eventName,
            "continent",
            (cards) => cards.geo.continent,
          ),
          timezone: createEventTypeContextFetcher(
            eventName,
            "timezone",
            (cards) => cards.geo.timezone,
          ),
          organization: createEventTypeContextFetcher(
            eventName,
            "organization",
            (cards) => cards.geo.organization,
          ),
        },
      }),
      [eventName],
    );

    if (stage3)
      return (
        <div className="mx-auto w-full max-w-[1400px] space-y-6 p-4 md:p-6">
          <EventPageHeader
            messages={messages}
            title={selectStage3ReportLabels(labels.stage3Reports, stage3).title}
            subtitle={messages.events.typeDetailSubtitle}
            backHref={eventsPath}
            backLabel={messages.events.backToEvents}
            onBack={modalClose ?? undefined}
          />
          <Stage3Report
            kind={stage3}
            siteId={siteId}
            filters={requestFilters}
            window={requestWindow}
            labels={labels.stage3Reports}
            locale={locale}
          />
        </div>
      );

    // A failed report query is not a measured zero. Keep the ordinary event fallback unchanged.
    const missingReport =
      (isNotFound ||
        isDownloads ||
        isSiteSearch ||
        isMedia ||
        isFormField ||
        isOutbound ||
        isElementObservation ||
        observationKind ||
        supplementalKind) &&
      error &&
      !data?.current;
    if (!eventName || missingReport) {
      return (
        <div className="mx-auto w-full max-w-[1400px] space-y-6 p-4 md:p-6">
          <EventPageHeader
            messages={messages}
            title={
              missingReport
                ? (reportTitle ?? messages.events.detailTitle)
                : messages.events.detailTitle
            }
            subtitle={messages.events.typeDetailSubtitle}
            backHref={eventsPath}
            backLabel={messages.events.backToEvents}
            onBack={modalClose ?? undefined}
          />
          <JourneyDetailStateSwitch stateKey="event-type-missing">
            <Card>
              <CardContent className="py-8 text-sm text-muted-foreground">
                {missingReport
                  ? messages.events.loadError
                  : messages.events.noEventName}
              </CardContent>
            </Card>
          </JourneyDetailStateSwitch>
        </div>
      );
    }

    return (
      <div className="mx-auto w-full max-w-[1400px] space-y-6 p-4 md:p-6">
        <EventPageHeader
          messages={messages}
          title={
            reportTitle ??
            (isElementObservation
              ? selectedEventKey === ELEMENT_CLICK_KEY
                ? labels.elementObservations.clickTitle
                : labels.elementObservations.impressionTitle
              : observationKind === "form"
                ? labels.observationReports.formTitle
                : observationKind === "clipboard"
                  ? labels.observationReports.clipboardTitle
                  : detail.eventName || eventName)
          }
          subtitle={
            isOutbound
              ? labels.outbound.subtitle
              : isDownloads
                ? labels.fileDownloads.subtitle
                : isElementObservation
                  ? labels.elementObservations.subtitle
                  : messages.events.typeDetailSubtitle
          }
          backHref={eventsPath}
          backLabel={messages.events.backToEvents}
          onBack={modalClose ?? undefined}
        />

        <div className="space-y-6">
          {error ? (
            <Card>
              <CardContent className="py-4 text-sm text-muted-foreground">
                {messages.events.loadError}
              </CardContent>
            </Card>
          ) : null}

          {isFormField ? (
            <FormFieldReportCard
              labels={labels.formFieldReport}
              report={detail.formFieldReport}
              loading={loading}
              locale={locale}
            />
          ) : null}
          {observationKind ? (
            <ObservationReport
              kind={observationKind}
              siteId={siteId}
              filters={requestFilters}
              window={requestWindow}
              labels={labels.observationReports}
              locale={locale}
            />
          ) : null}

          <MetricSummaryGrid
            items={createEventMetricItems({
              locale,
              labels: isDownloads
                ? {
                    ...labels,
                    totalEvents: labels.fileDownloads.intents,
                    detailSubtitle: labels.fileDownloads.subtitle,
                  }
                : labels,
              summary: detail.summary,
              comparisonSummary: comparisonDetail?.summary,
              comparisonLabel,
              includeShare: true,
              loading,
            })}
          />

          <Card className="overflow-visible">
            <CardHeader>
              <CardTitle className="inline-flex items-center gap-2">
                <RiPulseLine className="size-4" />
                {messages.events.trendTitle}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <AnnotationCoverageNotice
                locale={locale}
                status={annotationStatus}
              />
              <TrafficPairBarChart
                data={trendData}
                annotations={annotations}
                annotationRange={requestWindow}
                locale={locale}
                timeZone={requestWindow.timeZone}
                interval={requestWindow.interval}
                range={{
                  from: requestWindow.from,
                  to: requestWindow.to,
                }}
                viewsLabel={
                  isDownloads
                    ? labels.fileDownloads.intents
                    : labels.triggerCount
                }
                visitorsLabel={labels.triggerVisitors}
                axisDateFormat="regular"
                showLegend
                loading={loading}
                comparisonData={comparisonTrendData}
                comparisonRange={
                  comparisonQuery
                    ? {
                        from: comparisonQuery.window.from,
                        to: comparisonQuery.window.to,
                      }
                    : undefined
                }
                currentPeriodLabel={
                  messages.dashboardHeader.compareCurrentPeriod
                }
                comparisonLabel={comparisonLabel}
                className="h-[280px]"
              />
            </CardContent>
          </Card>

          {isOutbound ? (
            <div className="grid gap-4 md:grid-cols-2">
              <OutboundBreakdown
                {...{ siteId, filters: requestFilters, window: requestWindow }}
                path="/domain"
                title={labels.outbound.domains}
                empty={labels.outbound.empty}
                error={labels.loadError}
                count={labels.triggerCount}
              />
              <OutboundBreakdown
                {...{ siteId, filters: requestFilters, window: requestWindow }}
                path="/url"
                title={labels.outbound.urls}
                empty={labels.outbound.empty}
                error={labels.loadError}
                count={labels.triggerCount}
              />
              <a
                className="text-sm underline underline-offset-4"
                href={`${siteBasePath}/settings#site-settings-plugins`}
              >
                {labels.outbound.settings}
              </a>
            </div>
          ) : null}

          {isNotFound ? (
            <>
              <NotFoundReport
                report={detail.notFoundReport}
                locale={locale}
                labels={labels.notFound}
                loading={loading}
              />
              <OutboundBreakdown
                {...{ siteId, filters: requestFilters, window: requestWindow }}
                eventKey={selectedEventKey}
                path="/detection"
                title={labels.notFound.detection}
                valueLabels={labels.notFound}
                empty={labels.notFound.empty}
                error={labels.loadError}
                count={labels.triggerCount}
              />
            </>
          ) : null}

          {isElementObservation && (
            <ElementObservationBreakdowns
              siteId={siteId}
              eventKey={selectedEventKey}
              window={requestWindow}
              filters={requestFilters}
              labels={labels}
              comparison={comparisonQuery}
              currentLabel={messages.dashboardHeader.compareCurrentPeriod}
              comparisonLabel={comparisonLabel}
            />
          )}

          {isSiteSearch && (
            <SiteSearchReport
              report={detail.siteSearchReport}
              labels={labels.siteSearchReport}
              locale={locale}
              loading={loading}
            />
          )}
          {isMedia && (
            <MediaReport
              siteId={siteId}
              filters={requestFilters}
              window={requestWindow}
              labels={labels.mediaReport}
              locale={locale}
            />
          )}
          {supplementalKind && (
            <SupplementalReport
              kind={supplementalKind}
              labels={labels.supplementalReports}
              report={detail.supplementalReport}
              loading={loading}
              locale={locale}
            />
          )}

          {isWebMcp && (
            <WebMcpReport
              report={detail.webMcpReport}
              labels={labels.webMcpReport}
              locale={locale}
              loading={loading}
            />
          )}
          {isDownloads ? (
            <FileDownloadReport
              report={detail.fileDownloadReport}
              locale={locale}
              labels={labels.fileDownloads}
              loading={loading}
            />
          ) : null}

          {!supplementalKind &&
          !isSiteSearch &&
          !isWebMcp &&
          !isNotFound &&
          !isDownloads &&
          !isElementObservation &&
          !isMedia ? (
            <OverviewPagesSection
              key={requestKey}
              locale={locale}
              messages={messages}
              siteId={siteId}
              siteDomain={siteDomain}
              pathname={siteBasePath}
              filters={requestFilters}
              loading={loading}
              {...contextCardFetchers}
              primaryMetricLabel={labels.totalEvents}
              geoPageBasePathname={siteBasePath}
            />
          ) : null}

          {!supplementalKind &&
          !isDownloads &&
          !isWebMcp &&
          !isSiteSearch &&
          !isMedia ? (
            <>
              <EventFieldsCard
                locale={locale}
                labels={labels}
                siteId={siteId}
                window={requestWindow}
                filters={requestFilters}
                eventName={eventName}
                loading={loading}
              />

              {!isElementObservation && (
                <EventRecordsSection
                  locale={locale}
                  messages={messages}
                  labels={labels}
                  siteId={siteId}
                  pathname={eventsPath}
                  window={requestWindow}
                  filters={requestFilters}
                  eventName={eventName}
                />
              )}
            </>
          ) : null}
        </div>
      </div>
    );
  },
);
