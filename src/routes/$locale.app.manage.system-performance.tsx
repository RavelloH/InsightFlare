import { createFileRoute, notFound } from "@tanstack/react-router";

import { SystemPerformanceClient } from "@/components/dashboard/admin/system-performance/client";
import { loadAeSetupState } from "@/lib/dashboard/route-data";
import { dashboardPageTitle } from "@/lib/page-title";
export const Route = createFileRoute("/$locale/app/manage/system-performance")({
  beforeLoad: async ({ context }) => {
    if (context.dashboardRoot?.user.systemRole !== "admin") throw notFound();
    return {};
  },
  loader: () => loadAeSetupState({ data: { feature: "performance" } }),
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.systemPerformance.title,
          match.context,
        ),
      },
    ],
  }),
  component: Page,
});
function Page() {
  const { locale, messages } = Route.useRouteContext();
  const setup = Route.useLoaderData();
  return (
    <SystemPerformanceClient
      locale={locale}
      messages={messages}
      setup={setup}
    />
  );
}
