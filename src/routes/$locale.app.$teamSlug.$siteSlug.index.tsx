import { createFileRoute } from "@tanstack/react-router";

import { AddToDashboardButton } from "@/components/dashboard/custom-dashboards/add-to-dashboard-button";
import { overviewSummaryQueryOptions } from "@/components/dashboard/site-pages/overview/metrics-data";
import { OverviewClientPage } from "@/components/dashboard/site-pages/overview/overview-client-page";
import { getBrowserQueryClient } from "@/components/query-client-provider";
import { resolveDashboardComparisonQuery } from "@/lib/dashboard/comparison-query";
import { buildSitePath } from "@/lib/dashboard/paths";
import { canManageTeam } from "@/lib/dashboard/permissions";
import { analyticsNavigationInput } from "@/lib/dashboard/query-preferences";
import { loadSiteAnalyticsStream } from "@/lib/dashboard/route-data";
import { resolveFilterScope } from "@/lib/edge/analytics/contract/scoped-filter";
import {
  attachFilterScopePreference,
  filterScopePreferenceFromDocument,
} from "@/lib/filter-contract";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute("/$locale/app/$teamSlug/$siteSlug/")({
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
        const scope = resolveFilterScope(
          "overview",
          filterScopePreferenceFromDocument(input.filters) ?? "auto",
        );
        const filters = scope
          ? attachFilterScopePreference(input.filters, scope)
          : input.filters;
        void client.prefetchQuery(
          overviewSummaryQueryOptions({
            ...input,
            filters,
            comparisonQuery: resolveDashboardComparisonQuery(
              input.search,
              input.window,
              filters,
            ),
          }),
        );
      }
      return { reads: null };
    }
    // Wait only for the authenticated request scope, not any analytics read.
    const reads = await loadSiteAnalyticsStream({
      data: {
        siteId: context.siteContext.activeSite.id,
        search: location.searchStr,
      },
    }).catch(() => ({}));
    return { reads };
  },
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.overview.title,
          match.context,
        ),
      },
    ],
  }),
  component: SiteOverviewPage,
});

function SiteOverviewPage() {
  const { locale, messages, siteContext } = Route.useRouteContext();
  const { reads } = Route.useLoaderData();
  return (
    <OverviewClientPage
      actions={
        <AddToDashboardButton
          siteId={siteContext.activeSite.id}
          team={siteContext.activeTeam}
          userId={siteContext.user.id}
          dashboardHref={(id, teamId) =>
            teamId
              ? `/${locale}/app/${siteContext.activeTeam.slug}/dashboards/${id}`
              : `/${locale}/app/dashboards/${id}`
          }
          locale={locale}
          messages={messages}
        />
      }
      deferredReads={reads}
      annotationsAccess={{
        userId: siteContext.user.id,
        canManage: canManageTeam(
          siteContext.activeTeam.membershipRole,
          siteContext.user.systemRole,
        ),
      }}
      locale={locale}
      messages={messages}
      siteId={siteContext.activeSite.id}
      siteDomain={siteContext.activeSite.domain}
      realtimeAuthorizationScope={JSON.stringify([
        siteContext.user.id,
        siteContext.user.systemRole,
        siteContext.user.updatedAt,
        siteContext.activeTeam.id,
        siteContext.activeTeam.membershipRole,
        siteContext.activeTeam.updatedAt,
        siteContext.activeSite.id,
        siteContext.activeSite.updatedAt,
      ])}
      pathname={buildSitePath(
        locale,
        siteContext.activeTeam.slug,
        siteContext.activeSite.slug,
      )}
    />
  );
}
