import { createFileRoute } from "@tanstack/react-router";

import { RevenueClientPage } from "@/components/dashboard/site-pages/revenue/revenue-client-page";
import { buildSitePath } from "@/lib/dashboard/paths";
import { canManageTeam } from "@/lib/dashboard/permissions";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute(
  "/$locale/app/$teamSlug/$siteSlug/revenue",
)({
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.revenue.title,
          match.context,
        ),
      },
    ],
  }),
  component: Page,
});

function Page() {
  const { locale, messages, siteContext: context } = Route.useRouteContext();
  return (
    <RevenueClientPage
      locale={locale}
      messages={messages}
      siteId={context.activeSite.id}
      pathname={buildSitePath(
        locale,
        context.activeTeam.slug,
        context.activeSite.slug,
        "revenue",
      )}
      canManage={canManageTeam(
        context.activeTeam.membershipRole,
        context.user.systemRole,
      )}
    />
  );
}
