import { createFileRoute } from "@tanstack/react-router";

import { browserCrossBreakdownQueryOptions } from "@/components/dashboard/browsers/browser-cross-breakdown-grid";
import { browserRadarQueryOptions } from "@/components/dashboard/browsers/browser-performance-radar-card";
import { browserVersionBreakdownQueryOptions } from "@/components/dashboard/browsers/browser-version-breakdown-grid";
import { caniuseBrowsersQueryOptions } from "@/components/dashboard/browsers/caniuse-compat-card";
import { shareTrendQueryOptions } from "@/components/dashboard/sharing/share-trend-card";
import { BrowsersClientPage } from "@/components/dashboard/site-pages/browsers/browsers-client-page";
import { getBrowserQueryClient } from "@/components/query-client-provider";
import {
  fetchBrowserEngineTrend,
  fetchBrowserTrend,
} from "@/lib/dashboard/client/data/browser";
import { buildSitePath } from "@/lib/dashboard/paths";
import { analyticsNavigationInput } from "@/lib/dashboard/query-preferences";
import { loadSiteAnalyticsStream } from "@/lib/dashboard/route-data";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute(
  "/$locale/app/$teamSlug/$siteSlug/browsers",
)({
  preloadStaleTime: 0,
  loader: async ({ context, location, preload, cause }) => {
    if (typeof window !== "undefined") {
      const input = analyticsNavigationInput({
        preload,
        cause,
        siteId: context.siteContext.activeSite.id,
        window: context.initialDashboardWindow,
        accountTimeZone: context.siteContext.user.timeZone,
        search: location.searchStr,
      });
      if (input) {
        const client = getBrowserQueryClient();
        void client.prefetchQuery(
          shareTrendQueryOptions({
            ...input,
            queryKey: ["browser"],
            fetchTrend: fetchBrowserTrend,
          }),
        );
        void client.prefetchQuery(
          shareTrendQueryOptions({
            ...input,
            queryKey: ["browser-engine"],
            fetchTrend: fetchBrowserEngineTrend,
          }),
        );
        // Started together, all reports of the page share one read.
        void client.prefetchQuery(browserRadarQueryOptions(input));
        void client.prefetchQuery(browserVersionBreakdownQueryOptions(input));
        void client.prefetchQuery(browserCrossBreakdownQueryOptions(input));
        void client.prefetchQuery(caniuseBrowsersQueryOptions(input));
      }
      return { reads: null };
    }
    return {
      reads: await loadSiteAnalyticsStream({
        data: {
          page: "browsers",
          siteId: context.siteContext.activeSite.id,
          search: location.searchStr,
        },
      }).catch(() => ({})),
    };
  },
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.browsers.title,
          match.context,
        ),
      },
    ],
  }),
  component: Page,
});
function Page() {
  const { locale, messages, siteContext: c } = Route.useRouteContext();
  const { reads } = Route.useLoaderData();
  return (
    <BrowsersClientPage
      deferredReads={reads}
      locale={locale}
      messages={messages}
      siteId={c.activeSite.id}
      pathname={buildSitePath(
        locale,
        c.activeTeam.slug,
        c.activeSite.slug,
        "browsers",
      )}
    />
  );
}
