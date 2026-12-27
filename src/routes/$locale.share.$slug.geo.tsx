import { createFileRoute } from "@tanstack/react-router";

import { GeoClientPage } from "@/components/dashboard/site-pages/geo/geo-client-page";
import { sharePageTitle } from "@/lib/page-title";
export const Route = createFileRoute("/$locale/share/$slug/geo")({
  head: ({ match }) => ({
    meta: [
      {
        title: sharePageTitle(
          match.context.shareContext.site.name,
          match.context.messages.geo.title,
        ),
      },
    ],
  }),
  component: Page,
});
function Page() {
  const { locale, messages, shareContext: c } = Route.useRouteContext();
  return (
    <GeoClientPage
      allowSubCountryDrilldown={false}
      locale={locale}
      messages={messages}
      siteId={c.publicSiteId}
    />
  );
}
