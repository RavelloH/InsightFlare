import {
  explorePrincipalContext,
  explorePrincipalIdentity,
} from "@/lib/api-v1/analytics/explore";
import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import { assertSitesBelongToTeam } from "@/lib/edge/auth/member-site-access";
import type { AnalyticsPrincipal } from "@/lib/edge/auth/principal";
import type { Env } from "@/lib/edge/types";

import { canvasExploreExecutor } from "./canvas-host";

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
