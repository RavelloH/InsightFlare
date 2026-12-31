import { createFileRoute } from "@tanstack/react-router";

import { CustomAnalysisListPage } from "@/components/dashboard/custom-dashboards/custom-analysis-pages";
import { buildSitePath } from "@/lib/dashboard/paths";
import { canManageTeam } from "@/lib/dashboard/permissions";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute(
  "/$locale/app/$teamSlug/$siteSlug/events_/analysis",
)({
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.customAnalyses.title,
          match.context,
        ),
      },
    ],
  }),
  component: Page,
});

function Page() {
  const { locale, messages, siteContext } = Route.useRouteContext();
  const { activeSite, activeTeam, user } = siteContext;
  return (
    <CustomAnalysisListPage
      site={{ ...activeSite, teamId: activeTeam.id }}
      team={activeTeam}
      viewer={user.id}
      canCreate={canManageTeam(activeTeam.membershipRole, user.systemRole)}
      base={
        buildSitePath(locale, activeTeam.slug, activeSite.slug, "events") +
        "/analysis"
      }
      locale={locale}
      messages={messages}
    />
  );
}
