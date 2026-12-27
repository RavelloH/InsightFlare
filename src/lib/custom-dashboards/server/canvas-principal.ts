import {
  explorePrincipalContext,
  explorePrincipalIdentity,
} from "@/lib/api-v1/analytics/explore";
import {
  createEdgeSiteAnalyticsRuntime,
  createEdgeTeamAnalyticsRuntime,
} from "@/lib/edge/analytics/composition";
import { teamQueryContext } from "@/lib/edge/analytics/contract";
import { analyticsFilterFieldsForPrincipal } from "@/lib/edge/analytics/contract/filter-access";
import type { SiteId, TeamId } from "@/lib/edge/analytics/contract/types";
import { createSemanticSubjectDomain } from "@/lib/edge/analytics/engine/semantic/subject";
import { assertSitesBelongToTeam } from "@/lib/edge/auth/member-site-access";
import type { AnalyticsPrincipal } from "@/lib/edge/auth/principal";
import type { Env } from "@/lib/edge/types";

import {
  canvasExploreExecutor,
  canvasScopedExploreResolver,
  type CanvasScopedExploreSource,
} from "./canvas-host";

/** The current transport grant or key authorizes the query, never saved config. */
export function principalCanvasExploreExecutor(
  env: Env,
  resolve: (siteId: string) => Promise<AnalyticsPrincipal | null>,
  nowMs: number,
) {
  return canvasExploreExecutor(async (siteId) => {
    const principal = await resolve(siteId);
    if (
      !principal ||
      !principal.scopes.includes("analytics:read") ||
      !(await assertSitesBelongToTeam(env, principal.teamId, [siteId]))
    )
      return null;
    const trusted = explorePrincipalContext(principal, siteId);
    if (!trusted.ok) return null;
    return {
      context: trusted.context,
      identity: explorePrincipalIdentity(principal),
      executor: createEdgeSiteAnalyticsRuntime({ env, siteId }),
      secrets: env,
    };
  }, nowMs);
}

/** Use the scoped Canvas executor with the caller's narrower Explore policy. */
export function principalCanvasScopedExploreResolver(
  env: Env,
  resolve: (
    source: CanvasScopedExploreSource,
  ) => Promise<AnalyticsPrincipal | null>,
  nowMs: number,
) {
  return canvasScopedExploreResolver(async (source) => {
    const principal = await resolve(source);
    if (!principal || !principal.scopes.includes("analytics:read")) return null;
    const teamId = principal.teamId as TeamId;
    const siteIds = source.type === "team" ? principal.siteIds : source.siteIds;
    if (
      (source.type === "team" && source.teamId !== teamId) ||
      (source.type === "sites" &&
        (new Set(siteIds).size < 2 ||
          siteIds.some((id) => !principal.siteIds.includes(id))))
    )
      return null;
    const snapshot = createSemanticSubjectDomain({
      origin: source.type,
      teamId,
      siteIds: siteIds.map((id) => id as SiteId),
    });
    const context = teamQueryContext(
      teamId,
      "private-dashboard",
      snapshot.siteIds,
    );
    const kind = "kind" in principal ? "oauth" : "apiKey";
    const filters = analyticsFilterFieldsForPrincipal(
      { kind, scopes: principal.scopes },
      "explore",
    );
    return {
      snapshot,
      context: {
        ...context,
        policy: {
          ...context.policy,
          revision: context.policy.revision + ":principal-canvas-explore-v1",
          allowedOperations: new Set(["explore"] as const),
          allowedFilters: filters,
          allowedDetails:
            kind === "oauth"
              ? new Set<"event.payload">(
                  filters.has("event.payload") ? ["event.payload"] : [],
                )
              : context.policy.allowedDetails,
        },
      },
      identity: explorePrincipalIdentity(principal),
      executor: createEdgeTeamAnalyticsRuntime({
        env,
        teamId,
        allowedSiteIds: snapshot.siteIds,
      }),
      secrets: env,
    };
  }, nowMs);
}
