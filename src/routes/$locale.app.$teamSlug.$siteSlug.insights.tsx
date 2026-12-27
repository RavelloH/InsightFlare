import { createFileRoute } from "@tanstack/react-router";

import { InsightsClientPage } from "@/components/dashboard/site-pages/insights/insights-client-page";
import { buildSitePath } from "@/lib/dashboard/paths";
import { canManageTeam } from "@/lib/dashboard/permissions";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute(
  "/$locale/app/$teamSlug/$siteSlug/insights",
)({
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.insights.title,
          match.context,
        ),
      },
    ],
  }),
  component: Page,
});

function Page() {
  const { locale, messages, siteContext: context } = Route.useRouteContext();
  return (
    <InsightsClientPage
      key={context.activeSite.id}
      locale={locale}
      messages={messages}
      siteId={context.activeSite.id}
      sitePath={buildSitePath(
        locale,
        context.activeTeam.slug,
        context.activeSite.slug,
      )}
      canManage={canManageTeam(
        context.activeTeam.membershipRole,
        context.user.systemRole,
      )}
    />
  );
}
