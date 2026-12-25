import { createFileRoute } from "@tanstack/react-router";

import { PerformanceClientPage } from "@/components/dashboard/site-pages/performance/performance-client-page";
import { sharePageTitle } from "@/lib/page-title";
export const Route = createFileRoute("/$locale/share/$slug/performance")({
  head: ({ match }) => ({
    meta: [
      {
        title: sharePageTitle(
          match.context.shareContext.site.name,
          match.context.messages.performance.title,
        ),
      },
    ],
  }),
  component: Page,
});
function Page() {
  const { locale, messages, shareContext: c } = Route.useRouteContext();
  return (
    <PerformanceClientPage
      locale={locale}
      messages={messages}
      siteId={c.publicSiteId}
    />
  );
}
