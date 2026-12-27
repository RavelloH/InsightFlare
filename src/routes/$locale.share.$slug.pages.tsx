import { createFileRoute } from "@tanstack/react-router";

import { PagesClientPage } from "@/components/dashboard/site-pages/pages/pages-client-page";
import { sharePath } from "@/lib/dashboard/share-path";
import { sharePageTitle } from "@/lib/page-title";
export const Route = createFileRoute("/$locale/share/$slug/pages")({
  head: ({ match }) => ({
    meta: [
      {
        title: sharePageTitle(
          match.context.shareContext.site.name,
          match.context.messages.pages.title,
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
    <PagesClientPage
      locale={locale}
      messages={messages}
      siteId={c.publicSiteId}
      siteDomain={c.site.domain}
      pathname={sharePath(locale, slug, "pages")}
      sitePathname={sharePath(locale, slug)}
    />
  );
}
