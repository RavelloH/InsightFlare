import { createFileRoute, notFound } from "@tanstack/react-router";

import { CustomDashboardPage } from "@/components/dashboard/custom-dashboards/dashboard-page";
import { getBrowserQueryClient } from "@/components/query-client-provider";
import { dashboardDetailQueryOptions } from "@/lib/custom-dashboards/client/api";
import type { DashboardResponse } from "@/lib/custom-dashboards/contract/resource";
import { loadCustomDashboardDetail } from "@/lib/custom-dashboards/route-data";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute("/$locale/app/dashboards/$dashboardId")({
  beforeLoad: ({ context }) => {
    if (!context.dashboardRoot) throw notFound();
  },
  loader: ({ context, params }) => {
    const userId = context.dashboardRoot?.user.id;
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
  const { deferred } = Route.useLoaderData();
  if (!dashboardRoot) throw notFound();
  const appRoot = `/${locale}/app`;
  return (
    <CustomDashboardPage
      key={dashboardId}
      dashboardId={dashboardId}
      deferred={deferred}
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
