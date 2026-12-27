import { createFileRoute } from "@tanstack/react-router";

import { CampaignsClientPage } from "@/components/dashboard/site-pages/campaigns/campaigns-client-page";
import { sharePath } from "@/lib/dashboard/share-path";
import { sharePageTitle } from "@/lib/page-title";
export const Route = createFileRoute("/$locale/share/$slug/campaigns")({
  head: ({ match }) => ({
    meta: [
      {
        title: sharePageTitle(
          match.context.shareContext.site.name,
          match.context.messages.campaigns.title,
        ),
      },
    ],
  }),
  component: Page,
});
function Page() {
  const { locale, messages, shareContext: c } = Route.useRouteContext();
  const { slug } = Route.useParams();
  return (
    <CampaignsClientPage
      locale={locale}
      messages={messages}
      siteId={c.publicSiteId}
      pathname={sharePath(locale, slug, "campaigns")}
    />
  );
}
