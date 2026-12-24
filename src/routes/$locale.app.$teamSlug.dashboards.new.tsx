import { createFileRoute } from "@tanstack/react-router";

import { NewDashboardPage } from "@/components/dashboard/custom-dashboards/new-dashboard-page";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute("/$locale/app/$teamSlug/dashboards/new")({
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.customDashboards.create.title,
          match.context,
        ),
      },
    ],
  }),
  component: NewTeamDashboardPage,
});

function NewTeamDashboardPage() {
  const { locale, messages, teamContext } = Route.useRouteContext();
  const teamBase = `/${locale}/app/${teamContext.activeTeam.slug}`;
  return (
    <NewDashboardPage
      userId={teamContext.user.id}
      teamId={teamContext.activeTeam.id}
      teams={[
        { id: teamContext.activeTeam.id, name: teamContext.activeTeam.name },
      ]}
      locale={locale}
      messages={messages}
      links={{
        home: teamBase,
        dashboard: (id) => `${teamBase}/dashboards/${id}`,
      }}
    />
  );
}
