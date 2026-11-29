import { memo, useEffect, useMemo, useState } from "react";

import { RealtimeRollingTrendChartIsland } from "@/components/dashboard/realtime/realtime-rolling-trend-chart-island";
import { useDashboardTimeZone } from "@/components/dashboard/shell/dashboard-query-provider";
import {
  createChartAxisDateFormatter,
  createChartTooltipDateFormatter,
} from "@/lib/dashboard/chart-time";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { buildRealtimeTrafficTrendLabels } from "@/lib/product-ui-labels/realtime";
import type { RealtimeEvent } from "@/lib/realtime/types";

import {
  buildRealtimeTrendData,
  floorToMinute,
  MINUTE_MS,
} from "./realtime-trend-data";
interface RealtimeTrafficTrendCardProps {
  locale: Locale;
  messages: AppMessages;
  hasConnected: boolean;
  events: RealtimeEvent[];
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
