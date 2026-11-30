import { memo } from "react";

import { ShareTrendCard } from "@/components/dashboard/sharing/share-trend-card";
import { captureBrowserShareTrend } from "@/lib/dashboard/client/data/browser";
import { fetchBrowserTrend } from "@/lib/dashboard/client/data/index";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import type { RealtimeEvent } from "@/lib/realtime/types";
const browserLabel = (event: RealtimeEvent) => event.browser ?? "";

interface BrowserShareTrendCardProps {
  locale: Locale;
  messages: AppMessages;
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  transport?: PrivateReadTransport;
  realtimeAuthorizationScope?: string;
}

export const BrowserShareTrendCard = memo(function BrowserShareTrendCard({
  locale,
  messages,
  siteId,
  window,
  filters,
  transport,
  realtimeAuthorizationScope,
}: BrowserShareTrendCardProps) {
  return (
    <ShareTrendCard
      locale={locale}
      messages={messages}
      siteId={siteId}
      window={window}
      filters={filters}
      transport={transport}
      queryKey={["browser"]}
      title={messages.browsers.trendTitle}
      fetchTrend={fetchBrowserTrend}
      realtimeAuthorizationScope={realtimeAuthorizationScope}
      fetchCapture={captureBrowserShareTrend}
      resolveRealtimeLabel={browserLabel}
    />
  );
});
