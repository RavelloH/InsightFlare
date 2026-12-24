import { createFileRoute, notFound } from "@tanstack/react-router";

import { NewDashboardPage } from "@/components/dashboard/custom-dashboards/new-dashboard-page";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute("/$locale/app/dashboards/new")({
  beforeLoad: ({ context }) => {
    if (!context.dashboardRoot) throw notFound();
  },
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
  component: NewPersonalDashboardPage,
});

function NewPersonalDashboardPage() {
  const { locale, messages, dashboardRoot } = Route.useRouteContext();
  if (!dashboardRoot) throw notFound();
  const appRoot = `/${locale}/app`;
  return (
    <NewDashboardPage
      userId={dashboardRoot.user.id}
      teamId={null}
      teams={dashboardRoot.teams.map((team) => ({
        id: team.id,
        name: team.name,
      }))}
      locale={locale}
      messages={messages}
      links={{
        home: appRoot,
        dashboard: (id) => `${appRoot}/dashboards/${id}`,
      }}
    />
  );
}
