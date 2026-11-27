import { createFileRoute } from "@tanstack/react-router";

import { CustomDashboardPage } from "@/components/dashboard/custom-dashboards/dashboard-page";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute(
  "/$locale/app/$teamSlug/dashboards/$dashboardId",
)({
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.workspace.teamDashboards,
          match.context,
        ),
      },
    ],
  }),
  component: TeamDashboardPage,
});

function TeamDashboardPage() {
  const { locale, messages, teamContext } = Route.useRouteContext();
  const { dashboardId } = Route.useParams();
  const teamBase = `/${locale}/app/${teamContext.activeTeam.slug}`;
  return (
    <CustomDashboardPage
      key={dashboardId}
      dashboardId={dashboardId}
      userId={teamContext.user.id}
      locale={locale}
      messages={messages}
      teams={[
        { id: teamContext.activeTeam.id, name: teamContext.activeTeam.name },
      ]}
      links={{
        home: teamBase,
        dashboard: (id) => `${teamBase}/dashboards/${id}`,
      }}
    />
  );
}
