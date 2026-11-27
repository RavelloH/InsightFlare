import { createFileRoute } from "@tanstack/react-router";

import { CustomDashboardPage } from "@/components/dashboard/custom-dashboards/dashboard-page";
import { getBrowserQueryClient } from "@/components/query-client-provider";
import { dashboardDetailQueryOptions } from "@/lib/custom-dashboards/client/api";
import type { DashboardResponse } from "@/lib/custom-dashboards/contract/resource";
import { loadCustomDashboardDetail } from "@/lib/custom-dashboards/route-data";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute(
  "/$locale/app/$teamSlug/dashboards/$dashboardId",
)({
  loader: ({ context, params }) => {
    const userId = context.teamContext.user.id;
    if (!userId) return { deferred: null };
    if (typeof window === "undefined")
      return {
        deferred: loadCustomDashboardDetail({
          data: { dashboardId: params.dashboardId },
        }).then(
          (body) => (body ? (JSON.parse(body) as DashboardResponse) : null),
          () => null,
        ),
      };
    void getBrowserQueryClient().prefetchQuery(
      dashboardDetailQueryOptions(userId, params.dashboardId),
    );
    return { deferred: null };
  },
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
  const { deferred } = Route.useLoaderData();
  const teamBase = `/${locale}/app/${teamContext.activeTeam.slug}`;
  return (
    <CustomDashboardPage
      key={dashboardId}
      dashboardId={dashboardId}
      deferred={deferred}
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
