import { createFileRoute } from "@tanstack/react-router";

import { AttributionClientPage } from "@/components/dashboard/site-pages/attribution/attribution-client-page";
import { buildSitePath } from "@/lib/dashboard/paths";
import { canManageTeam } from "@/lib/dashboard/permissions";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute(
  "/$locale/app/$teamSlug/$siteSlug/attribution",
)({
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.attribution.title,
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
    <AttributionClientPage
      locale={locale}
      messages={messages}
      siteId={context.activeSite.id}
      pathname={buildSitePath(
        locale,
        context.activeTeam.slug,
        context.activeSite.slug,
        "attribution",
      )}
      canManage={canManageTeam(
        context.activeTeam.membershipRole,
        context.user.systemRole,
      )}
    />
  );
}
