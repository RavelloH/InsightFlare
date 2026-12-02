import { createFileRoute, notFound } from "@tanstack/react-router";

import { RequestObservationClient } from "@/components/dashboard/admin/request-observation/client";
import { RequestObservationSetup } from "@/components/dashboard/admin/request-observation/setup";
import { loadAeSetupState } from "@/lib/dashboard/route-data";
import { dashboardPageTitle } from "@/lib/page-title";
export const Route = createFileRoute("/$locale/app/manage/request-observation")(
  {
    beforeLoad: ({ context }) => {
      if (context.dashboardRoot?.user.systemRole !== "admin") throw notFound();
    },
    loader: () => loadAeSetupState({ data: { feature: "requests" } }),
    head: ({ match }) => ({
      meta: [
        {
          title: dashboardPageTitle(
            match.context.messages.requestObservation.title,
            match.context,
          ),
        },
      ],
    }),
    component: Page,
  },
);
function Page() {
  const { locale, messages } = Route.useRouteContext();
  const setup = Route.useLoaderData();
  return setup ? (
    <RequestObservationSetup
      locale={locale}
      messages={messages}
      setup={setup}
    />
  ) : (
    <RequestObservationClient locale={locale} messages={messages} />
  );
}
