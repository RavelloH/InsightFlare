import { toProjectContext } from "@/lib/dashboard/project-context";
import type {
  DashboardContext,
  DashboardTeamContext,
} from "@/lib/dashboard/server";

/** Select only a site from the authorized team read model. */
export function dashboardSiteContext(
  team: DashboardTeamContext,
  siteSlug: string,
): DashboardContext | null {
  // Prefer immutable identity so a private slug cannot shadow a full ID fallback.
  const activeSite =
    team.sites.find((site) => site.id === siteSlug) ??
    team.sites.find((site) => site.slug === siteSlug);
  if (!activeSite) return null;
  return {
    user: team.user,
    teams: team.teams,
    teamGroups: team.teamGroups,
    activeTeam: team.activeTeam,
    sites: team.sites,
    activeSite,
    project: toProjectContext(activeSite),
  };
}
