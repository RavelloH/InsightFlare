import { createFileRoute } from "@tanstack/react-router";

import { DevicesClientPage } from "@/components/dashboard/site-pages/devices/devices-client-page";
import { sharePath } from "@/lib/dashboard/share-path";
import { sharePageTitle } from "@/lib/page-title";
export const Route = createFileRoute("/$locale/share/$slug/devices")({
  head: ({ match }) => ({
    meta: [
      {
        title: sharePageTitle(
          match.context.shareContext.site.name,
          match.context.messages.devices.title,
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
    <DevicesClientPage
      locale={locale}
      messages={messages}
      siteId={c.publicSiteId}
      siteDomain={c.site.domain}
      pathname={sharePath(locale, slug, "devices")}
    />
  );
}
