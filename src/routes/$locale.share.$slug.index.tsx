import { createFileRoute } from "@tanstack/react-router";

import { OverviewClientPage } from "@/components/dashboard/site-pages/overview/overview-client-page";
import { sharePath } from "@/lib/dashboard/share-path";
import { sharePageTitle } from "@/lib/page-title";
export const Route = createFileRoute("/$locale/share/$slug/")({
  head: ({ match }) => ({
    meta: [{ title: sharePageTitle(match.context.shareContext.site.name) }],
  }),
  component: Page,
});
function Page() {
  const { locale, messages, shareContext: c } = Route.useRouteContext();
  const { slug } = Route.useParams();
  return (
    <OverviewClientPage
      locale={locale}
      messages={messages}
      siteId={c.publicSiteId}
      siteDomain={c.site.domain}
      pathname={sharePath(locale, slug)}
      showSourceLinkTab={false}
      showPrivateGeoTabs={false}
    />
  );
}
