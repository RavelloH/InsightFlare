import { memo, useMemo } from "react";
import { BrowserRadarView } from "@insightflare/product-ui/technology";
import { useQuery } from "@tanstack/react-query";

import {
  dashboardComparisonLabel,
  useDashboardComparisonQuery,
} from "@/components/dashboard/comparison/use-dashboard-comparison-query";
import { useDashboardQueryReady } from "@/components/dashboard/shell/dashboard-query-provider";
import { browserRadarQueryOptions } from "@/lib/dashboard/client/data/browser";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { FilterDocument } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { buildBrowserRadarLabels } from "@/lib/product-ui-labels/technology";
/* ---------- main component ---------- */

interface BrowserPerformanceRadarCardProps {
  locale: Locale;
  messages: AppMessages;
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  transport?: PrivateReadTransport;
}
export const BrowserPerformanceRadarCard = memo(
  function BrowserPerformanceRadarCard({
    locale,
    messages,
    siteId,
    window: tw,
    filters,
    transport,
  }: BrowserPerformanceRadarCardProps) {
    const queryReady = useDashboardQueryReady();
    const comparisonQuery = useDashboardComparisonQuery(tw, filters);
    const { data: response, isPending: loading } = useQuery({
      ...browserRadarQueryOptions({
        siteId,
        window: tw,
        filters,
        transport,
        comparisonQuery,
      }),
      enabled: queryReady,
    });
    const data = response?.current ?? [];
    const comparisonData = response?.comparison ?? [];
    const comparisonLabel = dashboardComparisonLabel(messages, comparisonQuery);
    const labels = useMemo(() => buildBrowserRadarLabels(messages), [messages]);

    return (
      <BrowserRadarView
        labels={labels}
        locale={locale}
        loading={loading}
        items={data}
        comparisonItems={comparisonData}
        comparisonLabel={comparisonLabel}
      />
    );
  },
);
