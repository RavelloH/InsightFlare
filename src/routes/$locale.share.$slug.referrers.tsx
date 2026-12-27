import { createFileRoute } from "@tanstack/react-router";

import { ReferrersClientPage } from "@/components/dashboard/site-pages/referrers/referrers-client-page";
import { sharePath } from "@/lib/dashboard/share-path";
import { sharePageTitle } from "@/lib/page-title";
export const Route = createFileRoute("/$locale/share/$slug/referrers")({
  head: ({ match }) => ({
    meta: [
      {
        title: sharePageTitle(
          match.context.shareContext.site.name,
          match.context.messages.referrers.title,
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
    <ReferrersClientPage
      locale={locale}
      messages={messages}
      siteId={c.publicSiteId}
      pathname={sharePath(locale, slug, "referrers")}
      showSourceLinkTab={false}
    />
  );
}
