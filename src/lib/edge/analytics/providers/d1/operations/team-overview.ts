import "@tanstack/react-start/server-only";

import type {
  FilterDocument,
  OverviewMetrics,
  QuerySource,
  TeamOverviewQueryResult,
} from "@/lib/edge/analytics/contract";
import type { QueryWindow } from "@/lib/edge/analytics/providers/d1/internal/core";
import { queryEventTotalFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-summary";
import { queryOverviewForSitesFromHourlyRollupsPartial } from "@/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries";
import { queryOverviewFromD1 } from "@/lib/edge/analytics/providers/d1/internal/overview";
import { canUseHourlyRollupsForFilter } from "@/lib/edge/analytics/providers/d1/internal/rollup-eligibility";
import { listTeamSites } from "@/lib/edge/analytics/providers/d1/internal/team";
import {
  createOverviewReader,
  toQueryTime,
} from "@/lib/edge/analytics/providers/d1/operations/overview-reader";
import type { Env } from "@/lib/edge/types";
export interface ReadTeamOverviewInput {
  readonly env: Env;
  readonly teamId: string;
  readonly window: QueryWindow;
  readonly filters: FilterDocument;
  readonly allowedSiteIds?: readonly string[];
  readonly includeEvents?: boolean;
}
function source(values: readonly QuerySource[]): QuerySource {
  if (values.length === 0) return "raw";
  if (values.every((value) => value === values[0])) return values[0]!;
  return "mixed";
}
export async function readTeamOverview(
  input: ReadTeamOverviewInput,
): Promise<TeamOverviewQueryResult> {
  const allowed = input.allowedSiteIds ? new Set(input.allowedSiteIds) : null;
  const sites = (await listTeamSites(input.env, input.teamId)).filter(
    (site) => !allowed || allowed.has(site.id),
  );
  const time = toQueryTime(input.window);
  // Only batch the same observation scope supported by the site reader.
  // For sites with no rollup, reuse the canonical raw query without
  // probing their rollup state a second time.
  const rollups =
    sites.length > 1 && canUseHourlyRollupsForFilter(input.filters)
      ? await queryOverviewForSitesFromHourlyRollupsPartial(
          input.env,
          sites.map((site) => site.id),
          input.window,
        )
      : null;
  const results = await Promise.all(
    sites.map(async (site) => {
      if (!rollups)
        return createOverviewReader(input.env, site.id).readOverview({
          time,
          filters: input.filters,
        });
      const rolled = rollups.get(site.id);
      const value =
        rolled ??
        (await queryOverviewFromD1(
          input.env,
          site.id,
          input.window,
          input.filters,
        ));
      return {
        value: {
          views: value.views,
          sessions: value.sessions,
          visitors: value.visitors,
          bounces: value.bounces,
          totalDurationMs: value.totalDuration,
          durationViews: value.durationViews,
        },
        source: rolled ? ("rollup" as const) : ("raw" as const),
        approximateVisitors: false,
      };
    }),
  );
  const events = input.includeEvents
    ? await Promise.all(
        sites.map((site) =>
          queryEventTotalFromD1(
            input.env,
            site.id,
            input.window,
            input.filters,
          ),
        ),
      )
    : undefined;
  const data = results.reduce<OverviewMetrics>(
    (total, result) => ({
      views: total.views + result.value.views,
      sessions: total.sessions + result.value.sessions,
      visitors: total.visitors + result.value.visitors,
      bounces: total.bounces + result.value.bounces,
      totalDurationMs: total.totalDurationMs + result.value.totalDurationMs,
      durationViews: total.durationViews + result.value.durationViews,
    }),
    {
      views: 0,
      sessions: 0,
      visitors: 0,
      bounces: 0,
      totalDurationMs: 0,
      durationViews: 0,
    },
  );
  return {
    data,
    ...(events
      ? { events: events.reduce((total, count) => total + count, 0) }
      : {}),
    source: source(results.map((result) => result.source)),
    approximateVisitors: results.some((result) => result.approximateVisitors),
  };
}
