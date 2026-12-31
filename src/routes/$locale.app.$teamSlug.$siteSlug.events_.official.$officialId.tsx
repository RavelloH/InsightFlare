import { createFileRoute, notFound } from "@tanstack/react-router";

import { OfficialAnalysisPage } from "@/components/dashboard/custom-dashboards/official-analysis-page";
import {
  getOfficialAnalysis,
  officialAnalysisText,
} from "@/lib/custom-dashboards/presets/official-analyses";
import { buildSitePath } from "@/lib/dashboard/paths";
import { canManageTeam } from "@/lib/dashboard/permissions";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute(
  "/$locale/app/$teamSlug/$siteSlug/events_/official/$officialId",
)({
  beforeLoad: ({ params }) => {
    const definition = getOfficialAnalysis(params.officialId);
    if (!definition) throw notFound();
    return { officialAnalysisId: definition.id };
  },
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          officialAnalysisText(
            match.context.messages,
            match.context.officialAnalysisId,
          ).title,
          match.context,
        ),
      },
    ],
  }),
  component: Page,
});

function Page() {
  const { locale, messages, siteContext, officialAnalysisId } =
    Route.useRouteContext();
  const { activeSite, activeTeam, user } = siteContext;
  const definition = getOfficialAnalysis(officialAnalysisId);
  if (!definition) throw notFound();
  return (
    <OfficialAnalysisPage
      definition={definition}
      site={{ ...activeSite, teamId: activeTeam.id }}
      team={activeTeam}
      viewer={user.id}
      canCreate={canManageTeam(activeTeam.membershipRole, user.systemRole)}
      base={buildSitePath(locale, activeTeam.slug, activeSite.slug, "events")}
      locale={locale}
      messages={messages}
    />
  );
}
