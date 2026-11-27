import { createFileRoute, notFound } from "@tanstack/react-router";

import { CustomDashboardPage } from "@/components/dashboard/custom-dashboards/dashboard-page";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute("/$locale/app/dashboards/$dashboardId")({
  beforeLoad: ({ context }) => {
    if (!context.dashboardRoot) throw notFound();
  },
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.workspace.personalDashboards,
          match.context,
        ),
      },
    ],
  }),
  component: PersonalDashboardPage,
});

function PersonalDashboardPage() {
  const { locale, messages, dashboardRoot } = Route.useRouteContext();
  const { dashboardId } = Route.useParams();
  if (!dashboardRoot) throw notFound();
  const appRoot = `/${locale}/app`;
  return (
    <CustomDashboardPage
      key={dashboardId}
      dashboardId={dashboardId}
      userId={dashboardRoot.user.id}
      locale={locale}
      messages={messages}
      teams={dashboardRoot.teams.map((team) => ({
        id: team.id,
        name: team.name,
      }))}
      links={{
        home: appRoot,
        dashboard: (id) => `${appRoot}/dashboards/${id}`,
      }}
    />
  );
}
