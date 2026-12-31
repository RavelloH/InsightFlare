import { createFileRoute, notFound } from "@tanstack/react-router";

import { SmartIndexClient } from "@/components/dashboard/admin/smart-index-client";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute("/$locale/app/manage/smart-index")({
  beforeLoad: ({ context }) => {
    if (context.dashboardRoot?.user.systemRole !== "admin") throw notFound();
  },
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.managementNav.smartIndex,
          match.context,
        ),
      },
    ],
  }),
  component: Page,
});

function Page() {
  const { locale, messages, dashboardRoot } = Route.useRouteContext();
  if (!dashboardRoot) throw notFound();
  return (
    <SmartIndexClient
      key={dashboardRoot.user.id}
      locale={locale}
      messages={messages}
      userId={dashboardRoot.user.id}
    />
  );
}
