import { createFileRoute, notFound } from "@tanstack/react-router";

import { CustomDashboardPage } from "@/components/dashboard/custom-dashboards/dashboard-page";
import { loadDashboardRoute } from "@/components/dashboard/custom-dashboards/route-loader";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute("/$locale/app/dashboards/$dashboardId")({
  beforeLoad: ({ context }) => {
    if (!context.dashboardRoot) throw notFound();
  },
  loader: ({ context, params, location }) =>
    loadDashboardRoute({
      userId: context.dashboardRoot?.user.id,
      dashboardId: params.dashboardId,
      search: location.searchStr,
    }),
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
  const { deferred, reads } = Route.useLoaderData();
  if (!dashboardRoot) throw notFound();
  const appRoot = `/${locale}/app`;
  return (
    <CustomDashboardPage
      key={dashboardId}
      dashboardId={dashboardId}
      deferred={deferred}
      reads={reads}
      userId={dashboardRoot.user.id}
      locale={locale}
      messages={messages}
      teams={dashboardRoot.teams.map((team) => ({
        id: team.id,
        name: team.name,
      }))}
      links={{
        home: appRoot,
        dashboard: (id, teamId) => {
          const team = dashboardRoot.teams.find((item) => item.id === teamId);
          return `${team ? `${appRoot}/${team.slug}` : appRoot}/dashboards/${id}`;
        },
      }}
    />
  );
}
