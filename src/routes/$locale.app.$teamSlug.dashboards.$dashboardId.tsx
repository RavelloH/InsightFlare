import { createFileRoute } from "@tanstack/react-router";

import {
  CustomDashboardPage,
  PrivateScopedCanvasPage,
} from "@/components/dashboard/custom-dashboards/dashboard-page";
import { loadDashboardRoute } from "@/components/dashboard/custom-dashboards/route-loader";
import { requestsPrivateScopedCanvas } from "@/lib/custom-dashboards/contract/canvas-http";
import { dashboardPageTitle } from "@/lib/page-title";
import { useSearchParams } from "@/lib/router";

export const Route = createFileRoute(
  "/$locale/app/$teamSlug/dashboards/$dashboardId",
)({
  loader: ({ context, params, location }) =>
    loadDashboardRoute({
      userId: context.teamContext.user.id,
      dashboardId: params.dashboardId,
      search: location.searchStr,
      allowPrivateScoped: true,
    }),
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
  const { deferred, reads } = Route.useLoaderData();
  const scoped = requestsPrivateScopedCanvas(useSearchParams());
  if (scoped)
    return (
      <PrivateScopedCanvasPage
        key={dashboardId}
        dashboardId={dashboardId}
        userId={teamContext.user.id}
        team={{
          id: teamContext.activeTeam.id,
          name: teamContext.activeTeam.name,
        }}
        locale={locale}
        messages={messages}
      />
    );
  const teamBase = `/${locale}/app/${teamContext.activeTeam.slug}`;
  return (
    <CustomDashboardPage
      key={dashboardId}
      dashboardId={dashboardId}
      deferred={deferred}
      reads={reads}
      userId={teamContext.user.id}
      locale={locale}
      messages={messages}
      teams={[
        { id: teamContext.activeTeam.id, name: teamContext.activeTeam.name },
      ]}
      links={{
        scopedTeamId: teamContext.activeTeam.id,
        home: teamBase,
        dashboard: (id) => `${teamBase}/dashboards/${id}`,
      }}
    />
  );
}
