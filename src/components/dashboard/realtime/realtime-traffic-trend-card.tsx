import { memo, useEffect, useMemo, useState } from "react";
import type { TrafficPairDataPoint } from "@insightflare/product-ui/charts";

import { RealtimeRollingTrendChartIsland } from "@/components/dashboard/realtime/realtime-rolling-trend-chart-island";
import { useDashboardTimeZone } from "@/components/dashboard/shell/dashboard-query-provider";
import {
  createChartAxisDateFormatter,
  createChartTooltipDateFormatter,
} from "@/lib/dashboard/chart-time";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { buildRealtimeTrafficTrendLabels } from "@/lib/product-ui-labels/realtime";
import type { RealtimeEventCollection } from "@/lib/realtime/types";
interface RealtimeTrafficTrendCardProps {
  locale: Locale;
  messages: AppMessages;
  hasConnected: boolean;
  events: RealtimeEventCollection;
}
const TREND_WINDOW_MINUTES = 30;
const MINUTE_MS = 60 * 1000;
const VIEW_EVENT_TYPES = new Set(["visit", "pageview"]);
function floorToMinute(timestampMs: number): number {
  return Math.floor(timestampMs / MINUTE_MS) * MINUTE_MS;
}
function buildRealtimeTrendData(
  events: RealtimeEventCollection,
  now: number,
): TrafficPairDataPoint[] {
  const rangeEnd = floorToMinute(now);
  const rangeStart = rangeEnd - (TREND_WINDOW_MINUTES - 1) * MINUTE_MS;
  const points = Array.from({ length: TREND_WINDOW_MINUTES }, (_, index) => ({
    timestampMs: rangeStart + index * MINUTE_MS,
    views: 0,
    visitors: 0,
  }));
  const pointIndexByTimestamp = new Map(
    points.map((point, index) => [point.timestampMs, index] as const),
  );
  const bucketVisitors = Array.from(
    { length: TREND_WINDOW_MINUTES },
    () => new Set<string>(),
  );

  events.forEach((event) => {
    if (!VIEW_EVENT_TYPES.has(event.eventType)) return;

    const bucketTimestamp = floorToMinute(event.eventAt);
    const pointIndex = pointIndexByTimestamp.get(bucketTimestamp);
    if (pointIndex === undefined) return;

    const point = points[pointIndex];
    if (!point) return;

    point.views += 1;
    const visitorId = event.visitorId.trim();
    if (visitorId) {
      bucketVisitors[pointIndex]?.add(visitorId);
    }
  });

  return points.map((point, index) => ({
    ...point,
    visitors: bucketVisitors[index]?.size ?? 0,
  }));
}
export const RealtimeTrafficTrendCard = memo(function RealtimeTrafficTrendCard({
  locale,
  messages,
  hasConnected,
  events,
}: RealtimeTrafficTrendCardProps) {
  const timeZone = useDashboardTimeZone();
  const [now, setNow] = useState(() => floorToMinute(Date.now()));

  useEffect(() => {
    let timeoutId: number | null = null;
    const scheduleNextMinute = () => {
      const delay = Math.max(1, MINUTE_MS - (Date.now() % MINUTE_MS) + 1);
      timeoutId = window.setTimeout(() => {
        setNow(floorToMinute(Date.now()));
        scheduleNextMinute();
      }, delay);
    };

    scheduleNextMinute();

    return () => {
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
      }
    };
  }, []);

  const trendData = useMemo(
    () => buildRealtimeTrendData(events, now),
    [events, now],
  );
  const isInitialLoading = !hasConnected && events.length === 0;
  const labels = useMemo(
    () => buildRealtimeTrafficTrendLabels(messages),
    [messages],
  );
  const axisFormatter = useMemo(
    () => createChartAxisDateFormatter(locale, "minute", timeZone, "time"),
    [locale, timeZone],
  );
  const tooltipFormatter = useMemo(
    () => createChartTooltipDateFormatter(locale, "minute", timeZone),
    [locale, timeZone],
  );
  const chartData = useMemo(
    () =>
      trendData.map((point) => {
        const date = new Date(point.timestampMs);
        return {
          label: axisFormatter.format(date),
          tooltipLabel: tooltipFormatter.format(date),
          views: point.views,
          visitors: point.visitors,
        };
      }),
    [axisFormatter, tooltipFormatter, trendData],
  );

  return (
    <RealtimeRollingTrendChartIsland
      locale={locale}
      data={chartData}
      {...labels}
      state={isInitialLoading ? "loading" : "ready"}
    />
  );
});
