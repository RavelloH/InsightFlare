import { createFileRoute } from "@tanstack/react-router";

import { TrafficPatternsClientPage } from "@/components/dashboard/site-pages/traffic-patterns/traffic-patterns-client-page";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute(
  "/$locale/app/$teamSlug/$siteSlug/patterns",
)({
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.trafficPatterns.title,
          match.context,
        ),
      },
    ],
  }),
  component: Page,
});
function Page() {
  const { locale, messages, siteContext: c } = Route.useRouteContext();
  return (
    <TrafficPatternsClientPage
      locale={locale}
      messages={messages}
      siteId={c.activeSite.id}
    />
  );
}
