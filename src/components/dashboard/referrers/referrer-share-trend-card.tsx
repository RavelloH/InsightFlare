import { memo, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { useSiteChartAnnotations } from "@/components/dashboard/annotations/site-annotations-context";
import {
  dashboardComparisonLabel,
  useDashboardComparisonQuery,
} from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import { DIRECT_REFERRER_FILTER_VALUE } from "@/components/dashboard/referrers/referrer-utils";
import { ShareTrendChartCard } from "@/components/dashboard/sharing/share-trend-card";
import { useDashboardQueryReady } from "@/components/dashboard/shell/dashboard-query-provider";
import type { TrafficChannelId } from "@/lib/analytics/traffic-channel-rules";
import { referrerTrendQueryOptions } from "@/lib/dashboard/client/data/referrers";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type {
  BrowserTrendData,
  BrowserTrendSeries,
} from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
interface ReferrerShareTrendCardProps {
  locale: Locale;
  messages: AppMessages;
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  transport?: PrivateReadTransport;
}
function emptyTrendData(interval: TimeWindow["interval"]): BrowserTrendData {
  return {
    ok: true,
    interval,
    series: [],
    data: [],
  };
}
function emptyReferrerTrendData(interval: TimeWindow["interval"]) {
  return {
    ok: true as const,
    interval,
    source: emptyTrendData(interval),
    channel: emptyTrendData(interval),
  };
}
function asBrowserTrendData(
  interval: BrowserTrendData["interval"],
  dimension: Pick<BrowserTrendData, "series" | "data">,
): BrowserTrendData {
  return {
    ok: true,
    interval,
    ...dimension,
  };
}
function ReferrerTrendPanel({
  locale,
  messages,
  siteId,
  window,
  filters,
  transport,
}: ReferrerShareTrendCardProps) {
  const queryReady = useDashboardQueryReady();
  const comparisonQuery = useDashboardComparisonQuery(window, filters);
  const currentDataWindow = useMemo(
    () => ({
      from: window.from,
      to: window.to,
      interval: window.interval,
      timeZone: window.timeZone,
    }),
    [window.from, window.interval, window.timeZone, window.to],
  );
  const fallbackTrendData = useMemo(
    () => emptyReferrerTrendData(window.interval),
    [window.interval],
  );
  const comparisonDataWindow = useMemo(
    () =>
      comparisonQuery
        ? {
            from: comparisonQuery.window.from,
            to: comparisonQuery.window.to,
            interval: comparisonQuery.window.interval,
            timeZone: comparisonQuery.window.timeZone,
          }
        : null,
    [comparisonQuery],
  );
  const {
    data: trendQueryData,
    isFetching,
    isPending,
  } = useQuery(
    referrerTrendQueryOptions({
      siteId,
      window,
      filters,
      comparisonQuery,
      transport,
      enabled: queryReady,
    }),
  );
  const loading = isPending || isFetching;
  const trendData = trendQueryData?.trendData ?? fallbackTrendData;
  const dataWindow = trendQueryData?.dataWindow ?? currentDataWindow;
  const { annotations, annotationStatus } = useSiteChartAnnotations(
    siteId,
    currentDataWindow,
    {
      enabled: queryReady,
      transport,
      displayRange: dataWindow,
    },
  );
  const comparisonTrendData = comparisonQuery
    ? trendQueryData?.comparisonTrendData
    : undefined;
  const resolvedComparisonDataWindow = comparisonQuery
    ? (trendQueryData?.comparisonDataWindow ?? comparisonDataWindow)
    : null;
  const hydrated = Boolean(trendQueryData);
  const sourceTrendData = useMemo(
    () => asBrowserTrendData(trendData.interval, trendData.source),
    [trendData.interval, trendData.source],
  );
  const channelTrendData = useMemo(
    () => asBrowserTrendData(trendData.interval, trendData.channel),
    [trendData.channel, trendData.interval],
  );
  const comparisonSourceTrendData = useMemo(
    () =>
      comparisonTrendData
        ? asBrowserTrendData(
            comparisonTrendData.interval,
            comparisonTrendData.source,
          )
        : null,
    [comparisonTrendData],
  );
  const comparisonChannelTrendData = useMemo(
    () =>
      comparisonTrendData
        ? asBrowserTrendData(
            comparisonTrendData.interval,
            comparisonTrendData.channel,
          )
        : null,
    [comparisonTrendData],
  );

  const formatSourceLabel = useMemo(
    () => (series: BrowserTrendSeries) =>
      series.label === DIRECT_REFERRER_FILTER_VALUE
        ? messages.overview.direct
        : series.label,
    [messages.overview.direct],
  );
  const formatChannelLabel = useMemo(
    () => (series: BrowserTrendSeries) =>
      messages.overview.channelLabels[series.label as TrafficChannelId] ??
      series.label,
    [messages.overview.channelLabels],
  );

  return (
    <div className="space-y-6">
      <ShareTrendChartCard
        locale={locale}
        messages={messages}
        title={messages.overview.sourceTab}
        trendData={sourceTrendData}
        dataWindow={dataWindow}
        annotations={annotations}
        annotationStatus={annotationStatus}
        comparisonTrendData={comparisonSourceTrendData}
        comparisonDataWindow={resolvedComparisonDataWindow}
        comparisonLabel={dashboardComparisonLabel(messages, comparisonQuery)}
        syncId={`share-trend:${siteId}:referrer-source`}
        loading={loading}
        hydrated={hydrated}
        otherLabel={messages.referrers.longTail}
        formatSeriesLabel={formatSourceLabel}
      />
      <ShareTrendChartCard
        locale={locale}
        messages={messages}
        title={messages.overview.channelTab}
        trendData={channelTrendData}
        dataWindow={dataWindow}
        annotations={annotations}
        comparisonTrendData={comparisonChannelTrendData}
        comparisonDataWindow={resolvedComparisonDataWindow}
        comparisonLabel={dashboardComparisonLabel(messages, comparisonQuery)}
        syncId={`share-trend:${siteId}:referrer-channel`}
        loading={loading}
        hydrated={hydrated}
        otherLabel={messages.referrers.channelLongTail}
        formatSeriesLabel={formatChannelLabel}
      />
    </div>
  );
}
export const ReferrerShareTrendCard = memo(function ReferrerShareTrendCard(
  props: ReferrerShareTrendCardProps,
) {
  return <ReferrerTrendPanel {...props} />;
});
