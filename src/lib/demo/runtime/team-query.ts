import { generateDemoTeamDashboard } from "@/lib/demo/realtime/team-dashboard";
import type { TeamDashboardQueryResult } from "@/lib/edge/analytics/providers/d1/internal/team";
import type { ReadTeamDashboardInput } from "@/lib/edge/analytics/providers/d1/operations/team-dashboard";
type DemoTeamDashboardEnvelope = {
  readonly ok: boolean;
  readonly data?: TeamDashboardQueryResult["data"];
};
export function readDemoTeamDashboardData(
  input: Pick<
    ReadTeamDashboardInput,
    "teamId" | "window" | "interval" | "allowedSiteIds"
  >,
): TeamDashboardQueryResult {
  const generated = generateDemoTeamDashboard(input.teamId, {
    from: input.window.startMs,
    to: input.window.endExclusiveMs,
    interval: input.interval,
    timeZone: input.window.timeZone,
  }) as DemoTeamDashboardEnvelope;
  if (!generated.ok || !generated.data) {
    throw new Error("demo_team_dashboard_generation_failed");
  }

  const allowedSiteIds = input.allowedSiteIds
    ? new Set(input.allowedSiteIds)
    : null;
  const sites = allowedSiteIds
    ? generated.data.sites.filter((site) => allowedSiteIds.has(site.id))
    : generated.data.sites;

  return {
    data: {
      sites,
      trend: generated.data.trend.map((bucket) => ({
        ...bucket,
        sites: allowedSiteIds
          ? bucket.sites.filter((site) => allowedSiteIds.has(site.siteId))
          : bucket.sites,
      })),
    },
    source: "mock",
  };
}
