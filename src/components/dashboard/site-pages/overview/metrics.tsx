import { useMemo } from "react";
import { TrafficPairBarChart } from "@insightflare/product-ui/charts";
import {
  type OverviewMetricKey,
  OverviewMetricsView,
  type OverviewMetricsViewItem,
} from "@insightflare/product-ui/overview";
import { AnimatedNumber } from "@insightflare/ui/animated-number";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { RiLineChartLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { ExplainChartButton } from "@/components/dashboard/ai/chart-explainer";
import { AnnotationCoverageNotice } from "@/components/dashboard/annotations/annotation-coverage-notice";
import { SiteAnnotationManager } from "@/components/dashboard/annotations/annotation-manager";
import { trafficTrendInput } from "@/lib/ai/chart-input";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import {
  durationFormat,
  intlLocale,
  numberFormat,
  percentFormat,
} from "@/lib/dashboard/format";
import { buildOverviewMetricsLabels } from "@/lib/product-ui-labels/overview";
import {
  annotationCoverageQueryOptions,
  annotationsInRange,
} from "@/lib/site-annotations/client/query";

import {
  applyOverviewLiveMetricSeries,
  buildOverviewMetricSeries,
  comparisonLabelForQuery,
  resolveOverviewMetricsLoading,
  useOverviewComparisonQuery,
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
    isPlaceholderData,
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
        <div className="inline-flex items-center gap-1">
          <ExplainChartButton
            disabled={!hasTrendData || loading || isPlaceholderData}
            getInput={() =>
              trafficTrendInput(
                {
                  locale,
                  title: messages.overview.trendTitle,
                  window: dataWindow,
                  filters,
                  comparisonWindow: comparisonQuery?.window,
                },
                {
                  points: trendDisplayData,
                  previousViews: comparisonTrendDisplayData?.reduce(
                    (sum, point) => sum + point.views,
                    0,
                  ),
                  viewsLabel: messages.common.views,
                  visitorsLabel: messages.common.visitors,
                },
              )
            }
          />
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
        </div>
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
