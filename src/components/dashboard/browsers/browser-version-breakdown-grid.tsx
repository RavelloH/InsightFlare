import { memo, useMemo } from "react";
import { BrowserVersionBreakdownView } from "@insightflare/product-ui/technology";
import { useQuery } from "@tanstack/react-query";

import { useDashboardQueryReady } from "@/components/dashboard/shell/dashboard-query-provider";
import { browserVersionBreakdownQueryOptions } from "@/lib/dashboard/client/data/browser";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import type { DashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type {
  BrowserVersionBreakdownBrowser,
  BrowserVersionBreakdownData,
  BrowserVersionSlice,
} from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { buildBrowserVersionBreakdownLabels } from "@/lib/product-ui-labels/technology";
interface BrowserVersionBreakdownGridProps {
  locale: Locale;
  messages: AppMessages;
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
  transport?: PrivateReadTransport;
  comparisonQuery?: DashboardComparisonQuery | null;
  comparisonLabel?: string;
}
interface BrowserVersionSliceDisplay extends BrowserVersionSlice {
  displayLabel: string;
  share: number;
}
interface BrowserVersionBrowserDisplay extends BrowserVersionBreakdownBrowser {
  versions: BrowserVersionSliceDisplay[];
}
function emptyBrowserVersionBreakdown(): BrowserVersionBreakdownData {
  return {
    ok: true,
    data: [],
  };
}
function versionDisplayLabel(
  slice: BrowserVersionSlice,
  browserName: string,
  messages: AppMessages,
): string {
  if (slice.isOther) return messages.browsers.otherLabel;
  if (slice.isUnknown) return messages.common.unknown;
  return `${browserName} ${slice.label}`.trim();
}
function buildVersionCardData(
  data: BrowserVersionBreakdownData,
  messages: AppMessages,
): BrowserVersionBrowserDisplay[] {
  return data.data.map((browser) => ({
    ...browser,
    versions: browser.versions.map((slice) => ({
      ...slice,
      displayLabel: versionDisplayLabel(slice, browser.browser, messages),
      share: browser.visitors > 0 ? slice.visitors / browser.visitors : 0,
    })),
  }));
}
export const BrowserVersionBreakdownGrid = memo(
  function BrowserVersionBreakdownGrid({
    locale,
    messages,
    siteId,
    window,
    filters,
    transport,
    comparisonQuery,
    comparisonLabel,
  }: BrowserVersionBreakdownGridProps) {
    const queryReady = useDashboardQueryReady();
    const { data, isFetching, isPending } = useQuery({
      ...browserVersionBreakdownQueryOptions({
        siteId,
        window,
        filters,
        transport,
        comparisonQuery,
      }),
      enabled: queryReady,
    });
    const currentData = data?.current;
    const breakdownData = useMemo(
      () => currentData ?? emptyBrowserVersionBreakdown(),
      [currentData],
    );
    const comparisonBreakdownData = useMemo(
      () => data?.comparison ?? undefined,
      [data?.comparison],
    );

    const browsers = useMemo(
      () => buildVersionCardData(breakdownData, messages),
      [breakdownData, messages],
    );
    const comparisonBrowsers = useMemo(
      () =>
        comparisonBreakdownData
          ? buildVersionCardData(comparisonBreakdownData, messages)
          : undefined,
      [comparisonBreakdownData, messages],
    );
    const showOverlayLoading = isFetching && data !== undefined;
    const labels = useMemo(
      () => buildBrowserVersionBreakdownLabels(messages),
      [messages],
    );

    return (
      <BrowserVersionBreakdownView
        locale={locale}
        labels={labels}
        browsers={browsers}
        comparisonBrowsers={comparisonBrowsers}
        comparisonLabel={comparisonLabel}
        loading={isPending}
        refreshing={showOverlayLoading}
      />
    );
  },
);
