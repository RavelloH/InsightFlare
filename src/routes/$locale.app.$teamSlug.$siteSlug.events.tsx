import { createFileRoute } from "@tanstack/react-router";

import { EventsClientPage } from "@/components/dashboard/site-pages/events/events-client-page";
import { getBrowserQueryClient } from "@/components/query-client-provider";
import {
  eventRecordsQueryOptions,
  eventsAnalyticsQueryOptions,
} from "@/lib/dashboard/client/data/events";
import { buildSitePath } from "@/lib/dashboard/paths";
import { canManageTeam } from "@/lib/dashboard/permissions";
import { analyticsNavigationInput } from "@/lib/dashboard/query-preferences";
import { loadSiteAnalyticsStream } from "@/lib/dashboard/route-data";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute("/$locale/app/$teamSlug/$siteSlug/events")(
  {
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
          preserveEmptyScope: true,
        });
        if (input) {
          const client = getBrowserQueryClient();
          const options = eventsAnalyticsQueryOptions(input);
          void client.prefetchQuery(options.summary);
          void client.prefetchQuery(options.trend);
          const list = eventRecordsQueryOptions({
            siteId: input.siteId,
            window: input.window,
            filters: input.filters,
          });
          if (client.getQueryData(list.queryKey) === undefined)
            void client.prefetchInfiniteQuery(list);
        }
        return { reads: null };
      }
      return {
        reads: await loadSiteAnalyticsStream({
          data: {
            page: "events",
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
            match.context.messages.events.title,
            match.context,
          ),
        },
      ],
    }),
    component: Page,
  },
);
function Page() {
  const { locale, messages, siteContext: c } = Route.useRouteContext();
  const { reads } = Route.useLoaderData();
  return (
    <EventsClientPage
      deferredReads={reads}
      locale={locale}
      messages={messages}
      siteId={c.activeSite.id}
      siteDomain={c.activeSite.domain}
      canCreateAnalysis={canManageTeam(
        c.activeTeam.membershipRole,
        c.user.systemRole,
      )}
      pathname={buildSitePath(
        locale,
        c.activeTeam.slug,
        c.activeSite.slug,
        "events",
      )}
    />
  );
}
