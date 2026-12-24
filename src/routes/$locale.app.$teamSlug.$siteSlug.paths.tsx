import { createFileRoute } from "@tanstack/react-router";

import { PathsClientPage } from "@/components/dashboard/site-pages/paths/paths-client-page";
import { buildSitePath } from "@/lib/dashboard/paths";
import { canManageTeam } from "@/lib/dashboard/permissions";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute("/$locale/app/$teamSlug/$siteSlug/paths")({
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.sessionPaths.title,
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
    <PathsClientPage
      locale={locale}
      messages={messages}
      siteId={context.activeSite.id}
      pathname={buildSitePath(
        locale,
        context.activeTeam.slug,
        context.activeSite.slug,
        "paths",
      )}
      canManage={canManageTeam(
        context.activeTeam.membershipRole,
        context.user.systemRole,
      )}
    />
  );
}
