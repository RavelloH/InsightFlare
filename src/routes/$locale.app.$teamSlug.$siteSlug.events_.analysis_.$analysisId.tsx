import { createFileRoute } from "@tanstack/react-router";

import { CustomAnalysisDetailPage } from "@/components/dashboard/custom-dashboards/custom-analysis-pages";
import { loadCustomAnalysisPage } from "@/lib/custom-dashboards/route-data";
import { buildSitePath } from "@/lib/dashboard/paths";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute(
  "/$locale/app/$teamSlug/$siteSlug/events_/analysis_/$analysisId",
)({
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.customAnalyses.title,
          match.context,
        ),
      },
    ],
  }),
  loader: ({ context, params, location, preload }) =>
    typeof window === "undefined" && !preload
      ? loadCustomAnalysisPage({
          data: {
            siteId: context.siteContext.activeSite.id,
            analysisId: params.analysisId,
            search: location.searchStr,
          },
        }).catch(() => null)
      : null,
  component: Page,
});

function Page() {
  const { locale, messages, siteContext } = Route.useRouteContext();
  const { analysisId } = Route.useParams();
  const snapshot = Route.useLoaderData();
  const { activeSite, activeTeam, user } = siteContext;
  return (
    <CustomAnalysisDetailPage
      id={analysisId}
      snapshot={snapshot}
      site={{ ...activeSite, teamId: activeTeam.id }}
      team={activeTeam}
      viewer={user.id}
      canCreate={false}
      base={
        buildSitePath(locale, activeTeam.slug, activeSite.slug, "events") +
        "/analysis"
      }
      locale={locale}
      messages={messages}
    />
  );
}
