import { createFileRoute } from "@tanstack/react-router";

import { TeamInsightsClientPage } from "@/components/dashboard/site-pages/insights/team-insights-client-page";
import { canManageTeam } from "@/lib/dashboard/permissions";
import { dashboardPageTitle } from "@/lib/page-title";
import { getProjectSlug } from "@/lib/project-slug";

export const Route = createFileRoute("/$locale/app/$teamSlug/manage/insights")({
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
  const { locale, messages, teamContext: context } = Route.useRouteContext();
  const { activeTeam, sites, user } = context;
  return (
    <TeamInsightsClientPage
      key={activeTeam.id}
      locale={locale}
      messages={messages}
      teamId={activeTeam.id}
      teamPath={`/${locale}/app/${activeTeam.slug}`}
      sites={sites.map((site) => ({
        id: site.id,
        name: site.name,
        slug: getProjectSlug(site),
      }))}
      canManage={canManageTeam(activeTeam.membershipRole, user.systemRole)}
    />
  );
}
