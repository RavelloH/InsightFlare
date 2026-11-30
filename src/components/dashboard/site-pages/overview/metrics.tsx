import { useMemo, useRef, useState } from "react";
import { TrafficPairBarChart } from "@insightflare/product-ui/charts";
import {
  type OverviewMetricKey,
  OverviewMetricsView,
  type OverviewMetricsViewItem,
} from "@insightflare/product-ui/overview";
import { AnimatedNumber } from "@insightflare/ui/animated-number";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { RiLineChartLine } from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { AnnotationCoverageNotice } from "@/components/dashboard/annotations/annotation-coverage-notice";
import { SiteAnnotationManager } from "@/components/dashboard/annotations/annotation-manager";
import { useDashboardQueryControls } from "@/components/dashboard/shell/dashboard-query-provider";
import { useLiveSearchParams } from "@/lib/dashboard/client/history";
import type { DashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import {
  durationFormat,
  intlLocale,
  numberFormat,
  percentFormat,
} from "@/lib/dashboard/format";
import { buildOverviewMetricsLabels } from "@/lib/product-ui-labels/overview";
import { requestRealtimeSnapshotRefresh } from "@/lib/realtime/client";
import {
  annotationCoverageQueryOptions,
  annotationsInRange,
} from "@/lib/site-annotations/client/query";

import {
  applyOverviewLiveMetricSeries,
  buildOverviewMetricSeries,
  comparisonLabelForQuery,
  isOverviewObservationEligible,
  overviewSummaryQueryOptions,
  resolveOverviewMetricsLoading,
  useOverviewActivityNotice,
  useOverviewComparisonQuery,
  useOverviewRealtimeViews,
  useOverviewSummaryQuery,
} from "./metrics-data";
import {
  buildEmptyTrendData,
  EMPTY_TREND_POINTS,
  emptyOverviewData,
  emptyTrendData,
  normalizeTrendData,
  toDeltaPercent,
} from "./overview-model";
import { type OverviewDataSectionProps } from "./types";
export function OverviewMetricsSection({
  locale,
  messages,
  siteId,
  window,
  filters,
  transport,
  queryEnabled,
  realtimeAuthorizationScope,
  liveReport,
}: OverviewDataSectionProps) {
  const comparisonQuery = useOverviewComparisonQuery(window, filters);
  const {
    data: metricsData,
    isFetching,
    isPending,
    isPlaceholderData,
    dataUpdatedAt,
  } = useOverviewSummaryQuery({
    siteId,
    window,
    filters,
    comparisonQuery,
    transport,
    queryEnabled,
  });
  const loading = resolveOverviewMetricsLoading({
    isPending,
    isFetching,
    isPlaceholderData,
    capturingBaseline: liveReport?.capturingBaseline,
    recovering: liveReport?.recovering,
  });
  const reportKey = JSON.stringify([
    siteId,
    window.from,
    window.to,
    window.interval,
    window.timeZone,
    filterQueryKey(filters),
    comparisonQuery && [
      comparisonQuery.mode,
      comparisonQuery.window.from,
      comparisonQuery.window.to,
      comparisonQuery.window.interval,
      comparisonQuery.window.timeZone,
      filterQueryKey(comparisonQuery.filters),
    ],
  ]);
  const overview = metricsData?.overview ?? emptyOverviewData();
  // Only apply projections that survived the shared generation checks.
  const displayResult = liveReport?.displayResult;
  const observed = displayResult?.phase === "observed" ? displayResult : null;
  const currentViews = observed?.views ?? overview.data.views;
  const currentVisitors =
    observed?.distinct?.visitors ?? overview.data.visitors;
  const currentSessions =
    observed?.distinct?.sessions ?? overview.data.sessions;
  const currentBounceRate =
    observed?.distinct?.bounceRate ?? overview.data.bounceRate;
  const currentAvgDurationMs =
    observed?.totalDurationMs !== undefined && observed.distinct
      ? observed.distinct.sessions > 0
        ? Math.round(observed.totalDurationMs / observed.distinct.sessions)
        : 0
      : overview.data.avgDurationMs;
  // A frozen result is useful for display during recovery, but is not a live
  // number source. A query refresh/replacement also starts a new number epoch
  // (including comparison/reference values), so no digits roll across cuts.
  const realtimeNumberKey =
    liveReport?.ready &&
    liveReport.result?.phase === "observed" &&
    observed === liveReport.result &&
    !liveReport.recovering &&
    queryEnabled !== false &&
    !isFetching &&
    !isPlaceholderData &&
    metricsData?.overview.ok === true &&
    filters.root === null &&
    !comparisonQuery
      ? JSON.stringify([
          liveReport.generationToken.scopeKey,
          dataUpdatedAt,
          locale,
        ])
      : undefined;
  const identityNumberKey = observed?.distinct ? realtimeNumberKey : undefined;
  const bounceNumberKey =
    observed?.distinct?.bounceRate != null ? realtimeNumberKey : undefined;
  const pagesNumberKey =
    observed?.distinct?.viewsPerSession != null ? realtimeNumberKey : undefined;
  const durationNumberKey =
    observed?.totalDurationMs !== undefined && observed.distinct
      ? realtimeNumberKey
      : undefined;
  const previousOverview = metricsData?.previousOverview ?? emptyOverviewData();
  const detailSeries = metricsData?.trendData.data ?? EMPTY_TREND_POINTS;
  const comparisonOverview = metricsData?.comparisonOverview;
  const comparisonDetailSeries =
    metricsData?.comparisonTrendData?.data ?? EMPTY_TREND_POINTS;

  const pagesPerSessionFormatter = useMemo(
    () =>
      new Intl.NumberFormat(intlLocale(locale), {
        maximumFractionDigits: 2,
      }),
    [locale],
  );
  const previous = previousOverview.data;
  const currentPagesPerSession =
    observed?.distinct?.viewsPerSession ??
    (overview.data.sessions > 0
      ? overview.data.views / overview.data.sessions
      : 0);
  const previousPagesPerSession =
    previous.sessions > 0 ? previous.views / previous.sessions : 0;

  const metricSeries = useMemo(() => {
    return applyOverviewLiveMetricSeries(
      buildOverviewMetricSeries(detailSeries),
      liveReport?.displayTrend,
      liveReport?.displayIdentityTrend,
    );
  }, [
    detailSeries,
    liveReport?.displayTrend,
    liveReport?.displayIdentityTrend,
  ]);
  const comparisonMetricSeries = useMemo(
    () => buildOverviewMetricSeries(comparisonDetailSeries),
    [comparisonDetailSeries],
  );
  const comparison = comparisonOverview?.data ?? emptyOverviewData().data;
  const comparisonPagesPerSession =
    comparison.sessions > 0 ? comparison.views / comparison.sessions : 0;
  const metricChartAnimationKey = useMemo(() => {
    const firstTimestamp = detailSeries[0]?.timestampMs ?? 0;
    const lastTimestamp =
      detailSeries[detailSeries.length - 1]?.timestampMs ?? 0;
    const comparisonFirstTimestamp =
      comparisonDetailSeries[0]?.timestampMs ?? 0;
    const comparisonLastTimestamp =
      comparisonDetailSeries[comparisonDetailSeries.length - 1]?.timestampMs ??
      0;
    return `${detailSeries.length}:${firstTimestamp}:${lastTimestamp}:${comparisonQuery?.mode ?? "none"}:${comparisonDetailSeries.length}:${comparisonFirstTimestamp}:${comparisonLastTimestamp}`;
  }, [comparisonDetailSeries, comparisonQuery?.mode, detailSeries]);
  const comparisonLabel = comparisonLabelForQuery(messages, comparisonQuery);
  const hasComparisonData = Boolean(
    comparisonQuery &&
    metricsData?.comparisonOverview &&
    metricsData.comparisonTrendData,
  );
  const reference = comparisonQuery ? comparison : previous;
  const referencePagesPerSession = comparisonQuery
    ? comparisonPagesPerSession
    : previousPagesPerSession;

  const labels = useMemo(
    () => buildOverviewMetricsLabels(messages),
    [messages],
  );
  const items = useMemo<OverviewMetricsViewItem[]>(() => {
    const comparisonTrend = (key: OverviewMetricKey) =>
      hasComparisonData ? comparisonMetricSeries[key] : undefined;
    const formatCount = (value: number) =>
      numberFormat(locale, Math.round(value));
    return [
      {
        key: "views",
        realtimeNumberKey,
        value: numberFormat(locale, currentViews),
        number: currentViews,
        delta: toDeltaPercent(currentViews, reference.views),
        trend: metricSeries.views,
        comparisonTrend: comparisonTrend("views"),
        formatTrendValue: formatCount,
      },
      {
        key: "visitors",
        realtimeNumberKey: identityNumberKey,
        value: numberFormat(locale, currentVisitors),
        number: currentVisitors,
        delta: toDeltaPercent(currentVisitors, reference.visitors),
        trend: metricSeries.visitors,
        comparisonTrend: comparisonTrend("visitors"),
        formatTrendValue: formatCount,
      },
      {
        key: "sessions",
        realtimeNumberKey: identityNumberKey,
        value: numberFormat(locale, currentSessions),
        number: currentSessions,
        delta: toDeltaPercent(currentSessions, reference.sessions),
        trend: metricSeries.sessions,
        comparisonTrend: comparisonTrend("sessions"),
        formatTrendValue: formatCount,
      },
      {
        key: "bounceRate",
        realtimeNumberKey: bounceNumberKey,
        value: percentFormat(locale, currentBounceRate),
        number: currentBounceRate,
        numberFormat: { style: "percent", maximumFractionDigits: 1 },
        delta: toDeltaPercent(currentBounceRate, reference.bounceRate),
        lowerIsBetter: true,
        trend: metricSeries.bounceRate,
        comparisonTrend: comparisonTrend("bounceRate"),
        formatTrendValue: (value) => percentFormat(locale, value),
      },
      {
        key: "pagesPerSession",
        realtimeNumberKey: pagesNumberKey,
        value: pagesPerSessionFormatter.format(currentPagesPerSession),
        number: currentPagesPerSession,
        numberFormat: { maximumFractionDigits: 2 },
        delta: toDeltaPercent(currentPagesPerSession, referencePagesPerSession),
        trend: metricSeries.pagesPerSession,
        comparisonTrend: comparisonTrend("pagesPerSession"),
        formatTrendValue: (value) => pagesPerSessionFormatter.format(value),
      },
      {
        key: "avgDuration",
        realtimeNumberKey: durationNumberKey,
        value: durationFormat(locale, currentAvgDurationMs),
        valueNode: durationNumberKey
          ? durationFormat(locale, currentAvgDurationMs)
              .split(/(\d+)/)
              .map((part, i) =>
                /^\d+$/.test(part) ? (
                  <AnimatedNumber
                    key={i}
                    value={Number(part)}
                    locales={intlLocale(locale)}
                    format={{ useGrouping: false }}
                    continuous
                  />
                ) : (
                  part
                ),
              )
          : undefined,
        delta: toDeltaPercent(currentAvgDurationMs, reference.avgDurationMs),
        trend: metricSeries.avgDuration,
        comparisonTrend: comparisonTrend("avgDuration"),
        formatTrendValue: (value) =>
          durationFormat(locale, Math.max(0, Math.round(value))),
      },
    ];
  }, [
    comparisonMetricSeries,
    realtimeNumberKey,
    identityNumberKey,
    bounceNumberKey,
    pagesNumberKey,
    durationNumberKey,
    currentPagesPerSession,
    hasComparisonData,
    locale,
    metricSeries,
    currentAvgDurationMs,
    currentBounceRate,
    currentSessions,
    currentVisitors,
    currentViews,
    pagesPerSessionFormatter,
    reference.avgDurationMs,
    reference.bounceRate,
    reference.sessions,
    reference.visitors,
    reference.views,
    referencePagesPerSession,
  ]);

  return (
    <>
      <div
        data-overview-views={currentViews}
        data-overview-query-loading={loading}
        data-overview-query-fetching={isFetching}
        data-overview-live={
          liveReport?.result?.phase === "observed" ? "true" : "false"
        }
        data-overview-recovering={liveReport?.recovering ? "true" : "false"}
        data-overview-live-visitors={
          liveReport?.result?.phase === "observed"
            ? liveReport.result.distinct?.visitors
            : undefined
        }
        data-overview-live-sessions={
          liveReport?.result?.phase === "observed"
            ? liveReport.result.distinct?.sessions
            : undefined
        }
        data-overview-live-bounces={
          liveReport?.result?.phase === "observed"
            ? liveReport.result.distinct?.bounces
            : undefined
        }
        data-overview-live-duration-ms={
          liveReport?.result?.phase === "observed"
            ? liveReport.result.totalDurationMs
            : undefined
        }
        data-overview-live-identity-trend={
          liveReport?.identityTrend?.length ?? undefined
        }
        data-overview-live-bounce-trend={
          liveReport?.identityTrend?.length
            ? liveReport.identityTrend[0][4] !== undefined
            : undefined
        }
        data-overview-live-duration-trend={
          liveReport?.identityTrend?.length
            ? liveReport.identityTrend[0][5] !== undefined
            : undefined
        }
      >
        {realtimeAuthorizationScope ? (
          <OverviewActivityNotice
            siteId={siteId}
            window={window}
            filters={filters}
            comparisonQuery={comparisonQuery}
            authorizationScope={realtimeAuthorizationScope}
            snapshotUpdatedAt={dataUpdatedAt}
            isFetching={isFetching}
            enabled={
              queryEnabled !== false &&
              !isPlaceholderData &&
              metricsData?.overview.ok === true
            }
            messages={messages}
          />
        ) : null}
        <OverviewMetricsView
          reportKey={reportKey}
          items={items}
          labels={labels}
          loading={loading}
          locale={locale}
          timeZone={window.timeZone}
          interval={window.interval}
          animationKey={metricChartAnimationKey}
          comparisonLabel={comparisonLabel}
        />
      </div>
      {(import.meta.env.DEV ||
        import.meta.env.VITE_REALTIME_OBSERVATION_MODE === "1") &&
      realtimeAuthorizationScope ? (
        <OverviewRealtimeObservationEntry
          messages={messages}
          siteId={siteId}
          locale={locale}
          window={window}
          filters={filters}
          comparisonQuery={comparisonQuery}
          queryEnabled={queryEnabled}
          realtimeAuthorizationScope={realtimeAuthorizationScope}
          isFetching={isFetching}
        />
      ) : null}
    </>
  );
}
function OverviewActivityNotice({
  messages,
  isFetching,
  ...input
}: Parameters<typeof useOverviewActivityNotice>[0] &
  Pick<OverviewDataSectionProps, "messages"> & { isFetching: boolean }) {
  const activity = useOverviewActivityNotice(input);
  const { refreshWindow } = useDashboardQueryControls();
  return (
    <AutoResizer initial={false}>
      <AutoTransition initial={false} type="fade">
        {activity.visible ? (
          <div
            key="overview-activity-notice"
            data-overview-activity-notice
            className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-none border bg-muted/30 px-3 py-2 text-sm"
          >
            <p role="status" className="min-w-0">
              {messages.realtime.overviewActivityObserved}
            </p>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={isFetching}
                onClick={refreshWindow}
              >
                {messages.realtime.listRefresh}
              </Button>
              <Button variant="ghost" size="sm" onClick={activity.dismiss}>
                {messages.realtime.overviewActivityDismiss}
              </Button>
            </div>
          </div>
        ) : null}
      </AutoTransition>
    </AutoResizer>
  );
}
// The default build and ordinary page never arm the candidate. The product
// switch is deliberately ephemeral and scoped to the current report.
type ObservationProps = Pick<
  OverviewDataSectionProps,
  | "siteId"
  | "locale"
  | "messages"
  | "window"
  | "filters"
  | "queryEnabled"
  | "realtimeAuthorizationScope"
> & { comparisonQuery: DashboardComparisonQuery | null; isFetching: boolean };
function OverviewRealtimeObservationEntry(props: ObservationProps) {
  const {
    siteId,
    window,
    filters,
    comparisonQuery,
    realtimeAuthorizationScope,
    queryEnabled,
    messages,
  } = props;
  const search = useLiveSearchParams();
  const development = Boolean(
    import.meta.env.DEV &&
    ["localhost", "127.0.0.1", "[::1]"].includes(
      globalThis.location?.hostname,
    ) &&
    search.get("realtimePreview") === "1",
  );
  const eligible =
    (import.meta.env.VITE_REALTIME_OBSERVATION_MODE === "1" ||
      (import.meta.env.DEV && import.meta.env.VITE_DEMO_MODE === "1")) &&
    queryEnabled !== false &&
    isOverviewObservationEligible(
      siteId,
      window,
      filters,
      comparisonQuery,
      realtimeAuthorizationScope,
    );
  const scope = useMemo(
    () => ({
      siteId,
      realtimeAuthorizationScope,
      preset: window.preset,
      from: window.from,
      interval: window.interval,
      timeZone: window.timeZone,
      eligible,
    }),
    [
      siteId,
      realtimeAuthorizationScope,
      window.preset,
      window.from,
      window.interval,
      window.timeZone,
      eligible,
    ],
  );
  const [enabled, setEnabled] = useState<typeof scope | null>(null);
  if (development)
    return (
      <OverviewRealtimeObservation key="development" {...props} development />
    );
  if (!eligible) return null;
  if (enabled === scope)
    return (
      <OverviewRealtimeObservation
        key="product"
        {...props}
        development={false}
        stop={() => setEnabled(null)}
      />
    );
  return (
    <Button
      data-realtime-observation-entry
      variant="outline"
      size="sm"
      onClick={() => setEnabled(scope)}
    >
      {messages.realtime.overviewObservationEnable}
    </Button>
  );
}
function OverviewRealtimeObservation({
  siteId,
  locale,
  window,
  filters,
  comparisonQuery,
  queryEnabled,
  realtimeAuthorizationScope,
  isFetching,
  messages,
  development,
  stop,
}: ObservationProps & { development: boolean; stop?: () => void }) {
  const previewEnabled = Boolean(realtimeAuthorizationScope);
  const copy = messages.realtime;
  const [paused, setPaused] = useState(false);
  const { refreshWindow } = useDashboardQueryControls();
  const refreshScope = useMemo(
    () => ({
      siteId,
      realtimeAuthorizationScope,
      from: window.from,
      to: window.to,
      preset: window.preset,
      interval: window.interval,
      timeZone: window.timeZone,
      previewEnabled,
      paused,
      filters,
      comparisonQuery,
    }),
    [
      siteId,
      realtimeAuthorizationScope,
      window.from,
      window.to,
      window.preset,
      window.interval,
      window.timeZone,
      previewEnabled,
      paused,
      filters,
      comparisonQuery,
    ],
  );
  const [snapshotRefresh, setSnapshotRefresh] = useState<{
    scope: typeof refreshScope;
    status: "pending" | "ready" | "unavailable";
  } | null>(null);
  const refreshStatus =
    snapshotRefresh?.scope === refreshScope ? snapshotRefresh.status : null;
  const preview = useOverviewRealtimeViews(
    siteId,
    window,
    filters,
    comparisonQuery,
    realtimeAuthorizationScope,
    previewEnabled && !paused && queryEnabled !== false,
  );
  const queryClient = useQueryClient();
  const [startingPreview, setStartingPreview] = useState(false);
  const previewStarted = useRef(false);
  const previewBuckets = preview.trend?.slice(-30) ?? [];
  const previewMax = Math.max(1, ...previewBuckets.map((row) => row[2]));
  const startPreview = async () => {
    if (
      !previewEnabled ||
      paused ||
      !preview.ready ||
      preview.result ||
      previewStarted.current ||
      startingPreview ||
      refreshStatus === "pending" ||
      isFetching
    )
      return;
    const ordinary = overviewSummaryQueryOptions({
      siteId,
      window,
      filters,
      comparisonQuery,
      queryEnabled,
    });
    if (queryClient.isFetching({ queryKey: ordinary.queryKey, exact: true }))
      return;
    previewStarted.current = true;
    setStartingPreview(true);
    // Validate coverage and attach the buffer before a manual query. A
    // rejected intent must not trigger an unrelated ordinary refresh.
    const intent = preview.takeBaselineIntent();
    let pendingIntent = intent;
    try {
      if (!intent) return;
      const options = overviewSummaryQueryOptions({
        siteId,
        window,
        filters,
        comparisonQuery,
        queryEnabled,
        takeBaselineIntent: () => {
          const next = pendingIntent;
          pendingIntent = undefined;
          return next;
        },
      });
      await queryClient.fetchQuery({ ...options, staleTime: 0, retry: false });
    } catch {
      /* Ordinary query error handling remains in charge. */
    } finally {
      pendingIntent = undefined;
      intent?.consume(null);
      setStartingPreview(false);
    }
  };
  const refreshSnapshot = async () => {
    if (
      !previewEnabled ||
      paused ||
      !preview.ready ||
      startingPreview ||
      refreshStatus === "pending" ||
      preview.result?.phase === "observed"
    )
      return;
    setSnapshotRefresh({ scope: refreshScope, status: "pending" });
    const ok = await requestRealtimeSnapshotRefresh(siteId);
    setSnapshotRefresh((current) =>
      current?.scope === refreshScope
        ? { scope: refreshScope, status: ok ? "ready" : "unavailable" }
        : current,
    );
  };
  return (
    <>
      {previewEnabled ? (
        <Card data-realtime-overview-preview>
          <CardHeader>
            <CardTitle>
              {development
                ? "Development preview · observed views"
                : copy.overviewObservationTitle}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <p className="text-muted-foreground">
              {development
                ? "Candidate only; historical coverage is not proven. SQL metrics above remain unchanged. Preview expires after 5 minutes or when leaving the visible page."
                : import.meta.env.DEV && import.meta.env.VITE_DEMO_MODE === "1"
                  ? "Demo · " + copy.overviewObservationDescription
                  : copy.overviewObservationDescription}
            </p>
            {paused ? (
              <p role="status">
                {development
                  ? "Observation paused. Resume to prepare a new capture; no historical query is issued automatically."
                  : copy.overviewObservationPaused}
              </p>
            ) : preview.result?.phase === "observed" ? (
              <>
                {!development ? (
                  <p className="text-muted-foreground">
                    {copy.overviewObservationViews}
                  </p>
                ) : null}
                <div className="text-2xl tabular-nums">
                  {numberFormat(locale, preview.result.views)}
                </div>
                <p>
                  {development
                    ? "Observed increment"
                    : copy.overviewObservationIncrement}
                  : +{numberFormat(locale, preview.result.additionalViews)}
                </p>
                {preview.result.distinct ? (
                  <div
                    className="grid grid-cols-2 gap-2 tabular-nums"
                    data-realtime-observed-distinct
                  >
                    <p>
                      {development
                        ? "Observed visitors"
                        : copy.overviewObservationVisitors}
                      : {numberFormat(locale, preview.result.distinct.visitors)}
                    </p>
                    <p>
                      {development
                        ? "Observed sessions"
                        : copy.overviewObservationSessions}
                      : {numberFormat(locale, preview.result.distinct.sessions)}
                    </p>
                    <p>
                      {development
                        ? "Observed bounce rate"
                        : copy.overviewObservationBounceRate}
                      :{" "}
                      {preview.result.distinct.bounceRate == null
                        ? "—"
                        : percentFormat(
                            locale,
                            preview.result.distinct.bounceRate,
                          )}
                    </p>
                    <p>
                      {development
                        ? "Observed views / session"
                        : copy.overviewObservationViewsPerSession}
                      :{" "}
                      {preview.result.distinct.viewsPerSession == null
                        ? "—"
                        : numberFormat(
                            locale,
                            preview.result.distinct.viewsPerSession,
                          )}
                    </p>
                  </div>
                ) : (
                  <p className="text-muted-foreground">
                    {development
                      ? "Observed visitors and sessions unavailable (identity coverage or budget)."
                      : copy.overviewObservationDistinctUnavailable}
                  </p>
                )}
                <div
                  className="space-y-2 border-t pt-3"
                  data-realtime-increment-dimensions
                >
                  <p className="font-medium">
                    {copy.overviewIncrementDimensionsTitle}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {copy.overviewIncrementDimensionsDescription}
                  </p>
                  {preview.dimensions ? (
                    preview.result.additionalViews === 0 ? (
                      <p className="text-muted-foreground">
                        {copy.overviewIncrementDimensionsEmpty}
                      </p>
                    ) : (
                      <div className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-4">
                        {(
                          [
                            ["pathname", copy.overviewIncrementDimensionsPath],
                            [
                              "referrerHost",
                              copy.overviewIncrementDimensionsSource,
                            ],
                            [
                              "country",
                              copy.overviewIncrementDimensionsCountry,
                            ],
                            [
                              "deviceType",
                              copy.overviewIncrementDimensionsDevice,
                            ],
                          ] as const
                        ).map(([field, label]) => (
                          <div
                            key={field}
                            className="min-w-0 space-y-1"
                            data-increment-dimension={field}
                          >
                            <p className="text-xs font-medium text-muted-foreground">
                              {label}
                            </p>
                            {preview.dimensions![field].map(
                              ([value, count]) => (
                                <div
                                  key={value}
                                  className="flex min-w-0 items-center justify-between gap-2"
                                >
                                  <span className="truncate" title={value}>
                                    {value ||
                                      (field === "referrerHost"
                                        ? messages.overview.direct
                                        : messages.common.unknown)}
                                  </span>
                                  <span className="shrink-0 tabular-nums">
                                    {numberFormat(locale, count)}
                                  </span>
                                </div>
                              ),
                            )}
                          </div>
                        ))}
                      </div>
                    )
                  ) : (
                    <p className="text-muted-foreground">
                      {copy.overviewIncrementDimensionsUnavailable}
                    </p>
                  )}
                </div>
                <div
                  className="space-y-2 border-t pt-3"
                  data-realtime-report-dimensions
                >
                  <p className="font-medium">
                    {copy.overviewObservationDimensionTitle}
                  </p>
                  {preview.dimensions?.totals ? (
                    <>
                      <p className="text-xs text-muted-foreground">
                        {copy.overviewObservationDimensionDescription}
                      </p>
                      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                        {(
                          [
                            [
                              "country",
                              copy.overviewIncrementDimensionsCountry,
                            ],
                            [
                              "deviceType",
                              copy.overviewIncrementDimensionsDevice,
                            ],
                          ] as const
                        ).map(([field, label]) => (
                          <div
                            key={field}
                            className="min-w-0 space-y-1"
                            data-report-dimension={field}
                          >
                            <p className="text-xs font-medium text-muted-foreground">
                              {label}
                            </p>
                            {preview.dimensions!.totals![field].map(
                              ([value, count]) => (
                                <div
                                  key={value}
                                  className="flex min-w-0 items-center justify-between gap-2"
                                >
                                  <span className="truncate" title={value}>
                                    {value || messages.common.unknown}
                                  </span>
                                  <span
                                    className="shrink-0 tabular-nums"
                                    data-report-dimension-count
                                  >
                                    {numberFormat(locale, count)}
                                  </span>
                                </div>
                              ),
                            )}
                          </div>
                        ))}
                      </div>
                    </>
                  ) : (
                    <p className="text-muted-foreground">
                      {copy.overviewObservationDimensionUnavailable}
                    </p>
                  )}
                </div>
                {preview.trend && preview.trend.length > 0 ? (
                  <div
                    className="flex h-12 items-end gap-0.5"
                    data-realtime-views-trend
                    role="img"
                    aria-label={
                      development
                        ? "Observed view trend, latest 30 calendar buckets"
                        : copy.overviewObservationTrend
                    }
                  >
                    {previewBuckets.map(([start, _end, views]) => (
                      <div
                        key={start}
                        className="min-w-0 flex-1 rounded-none bg-foreground/60"
                        style={{
                          height: Math.max(1, (views / previewMax) * 48) + "px",
                        }}
                        title={numberFormat(locale, views)}
                        aria-hidden="true"
                      />
                    ))}
                  </div>
                ) : null}
                <div className="space-y-2" data-realtime-identity-trend>
                  {preview.identityTrend ? (
                    <>
                      <p className="text-xs text-muted-foreground">
                        {copy.overviewIdentityTrendDescription}
                      </p>
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        {(
                          [
                            [2, copy.overviewIdentityTrendVisitors],
                            [3, copy.overviewIdentityTrendSessions],
                          ] as const
                        ).map(([index, label]) => {
                          const rows = preview.identityTrend!.slice(-30),
                            max = Math.max(1, ...rows.map((row) => row[index]));
                          return (
                            <div key={index} className="space-y-1">
                              <p className="text-xs font-medium">{label}</p>
                              <div
                                className="flex h-12 items-end gap-0.5"
                                role="img"
                                aria-label={label}
                                data-identity-trend={
                                  index === 2 ? "visitors" : "sessions"
                                }
                              >
                                {rows.map((row) => (
                                  <div
                                    key={row[0]}
                                    className="min-w-0 flex-1 rounded-none bg-foreground/60"
                                    style={{
                                      height:
                                        Math.max(1, (row[index] / max) * 48) +
                                        "px",
                                    }}
                                    title={numberFormat(locale, row[index])}
                                    data-bucket-count={row[index]}
                                    aria-hidden="true"
                                  />
                                ))}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </>
                  ) : (
                    <p className="text-muted-foreground">
                      {copy.overviewIdentityTrendUnavailable}
                    </p>
                  )}
                </div>
              </>
            ) : preview.result?.phase === "invalid" ? (
              <p>
                {development
                  ? "Preview unavailable (" +
                    preview.result.reason +
                    "). Pause and resume to prepare a new capture. Refresh the report window or shared snapshot if needed."
                  : copy.overviewObservationUnavailable}
              </p>
            ) : (
              <Button
                variant="outline"
                size="sm"
                disabled={
                  !preview.ready ||
                  Boolean(preview.result) ||
                  isFetching ||
                  startingPreview ||
                  refreshStatus === "pending" ||
                  previewStarted.current
                }
                onClick={() => void startPreview()}
              >
                {preview.result?.phase === "collecting" || startingPreview
                  ? development
                    ? "Collecting…"
                    : copy.overviewObservationCollecting
                  : previewStarted.current
                    ? development
                      ? "Pause and resume to try again"
                      : copy.overviewObservationRetry
                    : development
                      ? "Refresh summary and capture preview"
                      : copy.overviewObservationCapture}
              </Button>
            )}
            {refreshStatus ? (
              <p role="status" data-preview-snapshot-refresh>
                {refreshStatus === "pending"
                  ? development
                    ? "Refreshing shared snapshot…"
                    : copy.overviewObservationSnapshotRefreshing
                  : refreshStatus === "ready"
                    ? development
                      ? "Shared snapshot is fresh."
                      : copy.overviewObservationSnapshotFresh
                    : development
                      ? "Shared snapshot refresh unavailable. No automatic retry."
                      : copy.overviewObservationSnapshotUnavailable}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={
                  paused ||
                  !preview.ready ||
                  startingPreview ||
                  refreshStatus === "pending" ||
                  preview.result?.phase === "observed"
                }
                onClick={() => void refreshSnapshot()}
              >
                {development
                  ? "Refresh shared snapshot"
                  : copy.overviewObservationRefreshSnapshot}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={
                  paused ||
                  !preview.ready ||
                  startingPreview ||
                  isFetching ||
                  preview.result?.phase === "observed"
                }
                onClick={refreshWindow}
              >
                {development
                  ? "Refresh report window"
                  : copy.overviewObservationRefreshWindow}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={startingPreview}
                onClick={() => {
                  if (paused) {
                    previewStarted.current = false;
                    setPaused(false);
                  } else setPaused(true);
                }}
              >
                {paused
                  ? development
                    ? "Resume observation"
                    : copy.overviewObservationResume
                  : development
                    ? "Pause observation"
                    : copy.overviewObservationPause}
              </Button>
              {stop ? (
                <Button variant="ghost" size="sm" onClick={stop}>
                  {copy.overviewObservationStop}
                </Button>
              ) : null}
            </div>
          </CardContent>
        </Card>
      ) : null}
    </>
  );
}
export function OverviewTrendSection({
  locale,
  messages,
  siteId,
  window,
  filters,
  transport,
  queryEnabled,
  liveReport,
  annotationsAccess,
}: OverviewDataSectionProps & {
  annotationsAccess?: { userId: string; canManage: boolean };
}) {
  const comparisonQuery = useOverviewComparisonQuery(window, filters);
  const currentDataWindow = useMemo(
    () => ({
      from: window.from,
      to: window.to,
      interval: window.interval,
      timeZone: window.timeZone,
    }),
    [window.from, window.interval, window.timeZone, window.to],
  );
  const {
    data: trendQueryData,
    isFetching,
    isPending,
  } = useOverviewSummaryQuery({
    siteId,
    window,
    filters,
    comparisonQuery,
    transport,
    queryEnabled,
  });
  const loading = isPending || (isFetching && !trendQueryData);
  const trendData =
    trendQueryData?.trendData ?? emptyTrendData(window.interval);
  const dataWindow = trendQueryData?.dataWindow ?? currentDataWindow;
  const hasTrendData = Boolean(trendQueryData);
  const annotationQuery = useQuery({
    ...annotationCoverageQueryOptions(
      annotationsAccess?.userId ?? "",
      siteId,
      currentDataWindow,
      undefined,
      transport,
    ),
    enabled: Boolean(
      annotationsAccess?.userId &&
      !siteId.startsWith("public:") &&
      queryEnabled !== false,
    ),
  });
  const visibleAnnotations = useMemo(
    () =>
      annotationsAccess
        ? annotationsInRange(annotationQuery.data, dataWindow).filter(
            (row) => row.occurredAt <= Date.now(),
          )
        : [],
    [annotationsAccess, annotationQuery.data, dataWindow],
  );

  const trendDisplayData = useMemo(() => {
    if (!hasTrendData && isPending) {
      return buildEmptyTrendData(dataWindow);
    }
    const ordinary = normalizeTrendData(dataWindow, trendData.data);
    if (!liveReport?.displayTrend) return ordinary;
    const byTime = new Map(ordinary.map((row) => [row.timestampMs, row]));
    const visitors = new Map(
      liveReport.displayIdentityTrend?.map(([at, , count]) => [at, count]) ??
        [],
    );
    return liveReport.displayTrend.map(([timestampMs, , views]) => ({
      timestampMs,
      views,
      visitors:
        visitors.get(timestampMs) ?? byTime.get(timestampMs)?.visitors ?? 0,
    }));
  }, [
    dataWindow,
    hasTrendData,
    isPending,
    trendData.data,
    liveReport?.displayTrend,
    liveReport?.displayIdentityTrend,
  ]);
  const comparisonTrendDisplayData = useMemo(() => {
    if (!comparisonQuery || !trendQueryData?.comparisonTrendData) {
      return undefined;
    }
    return normalizeTrendData(
      comparisonQuery.window,
      trendQueryData.comparisonTrendData.data,
    );
  }, [comparisonQuery, trendQueryData?.comparisonTrendData]);
  const comparisonLabel = comparisonLabelForQuery(messages, comparisonQuery);
  return (
    <Card className="overflow-visible">
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle className="inline-flex items-center gap-2">
          <RiLineChartLine className="size-4" />
          {messages.overview.trendTitle}
        </CardTitle>
        {annotationsAccess && !siteId.startsWith("public:") ? (
          <SiteAnnotationManager
            key={annotationsAccess.userId + ":" + siteId}
            {...annotationsAccess}
            siteId={siteId}
            range={{ from: window.from, to: window.to }}
            timeZone={window.timeZone}
            locale={locale}
            messages={messages}
          />
        ) : null}
      </CardHeader>
      <CardContent>
        {annotationsAccess ? (
          <AnnotationCoverageNotice
            locale={locale}
            status={
              annotationQuery.isError
                ? "error"
                : annotationQuery.data?.truncated
                  ? "truncated"
                  : "ok"
            }
          />
        ) : null}
        <div>
          <TrafficPairBarChart
            data={trendDisplayData}
            locale={locale}
            timeZone={dataWindow.timeZone}
            interval={dataWindow.interval}
            viewsLabel={messages.common.views}
            visitorsLabel={messages.common.visitors}
            axisDateFormat="regular"
            showLegend
            loading={loading}
            className="h-[280px]"
            range={comparisonQuery ? window : undefined}
            comparisonData={comparisonTrendDisplayData}
            comparisonRange={comparisonQuery?.window}
            currentPeriodLabel={messages.dashboardHeader.compareCurrentPeriod}
            comparisonLabel={comparisonLabel}
            annotations={visibleAnnotations}
            annotationRange={dataWindow}
          />
        </div>
      </CardContent>
    </Card>
  );
}
