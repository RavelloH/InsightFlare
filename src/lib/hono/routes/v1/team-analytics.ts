import type { Context } from "hono";
import type { Hono } from "hono";

import {
  handlePlannedTeamAnalyticsSchema,
  handlePlannedTeamOverview,
  handlePlannedTeamSites,
  handlePlannedTeamTimeseries,
  handleTeamBreakdown,
  handleTeamComparison,
  handleTeamComparisonBreakdown,
} from "@/lib/api-v1";
import { handleScopedExplore } from "@/lib/api-v1/analytics/explore";
import { createEdgeTeamAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import { apiQueryCapturedAtMs } from "@/lib/hono/routes/v1/shared";
import type { AppEnv } from "@/lib/hono/types";
interface TeamAnalyticsRouteDependencies {
  readonly resolvePrincipal: (c: Context<AppEnv>) => ApiKeyPrincipal;
  readonly resourceNotFound: (c: Context<AppEnv>) => Response;
}
function analyticsRuntime(c: Context<AppEnv>, principal: ApiKeyPrincipal) {
  return createEdgeTeamAnalyticsRuntime({
    env: c.env,
    teamId: principal.teamId,
    allowedSiteIds: principal.siteIds.length
      ? [...principal.siteIds].sort()
      : undefined,
  });
}
async function comparisonAccess(
  c: Context<AppEnv>,
  principal: ApiKeyPrincipal,
) {
  // API Key [] means all; canonical runtime [] means an explicitly empty set.
  // Resolve live authorized IDs once, then use them for both sides and the
  // handler's cache/cursor identity. Never turn an empty team into wildcard.
  const siteIds = [
    ...(await analyticsRuntime(c, principal).readAuthorizedSiteIds()),
  ];
  return {
    principal: { ...principal, siteIds },
    runtime: createEdgeTeamAnalyticsRuntime({
      env: c.env,
      teamId: principal.teamId,
      allowedSiteIds: siteIds,
    }),
  };
}
function typedTeamOverview(
  c: Context<AppEnv>,
  deps: TeamAnalyticsRouteDependencies,
): Promise<Response> {
  const principal = deps.resolvePrincipal(c);
  return handlePlannedTeamOverview(
    c.req.raw,
    principal,
    analyticsRuntime(c, principal),
    { signal: c.req.raw.signal, capturedAtMs: apiQueryCapturedAtMs(c) },
  );
}
function typedTeamTimeseries(
  c: Context<AppEnv>,
  deps: TeamAnalyticsRouteDependencies,
): Promise<Response> {
  const principal = deps.resolvePrincipal(c);
  return handlePlannedTeamTimeseries(
    c.req.raw,
    principal,
    analyticsRuntime(c, principal),
    { signal: c.req.raw.signal, capturedAtMs: apiQueryCapturedAtMs(c) },
  );
}
function typedTeamSites(
  c: Context<AppEnv>,
  deps: TeamAnalyticsRouteDependencies,
): Promise<Response> {
  const principal = deps.resolvePrincipal(c);
  return handlePlannedTeamSites(
    c.req.raw,
    principal,
    analyticsRuntime(c, principal),
    {
      signal: c.req.raw.signal,
      capturedAtMs: apiQueryCapturedAtMs(c),
      paginationSecrets: c.env,
    },
  );
}
function typedTeamBreakdown(
  c: Context<AppEnv>,
  deps: TeamAnalyticsRouteDependencies,
): Promise<Response> {
  const dimension = c.req.param("dimension");
  if (!dimension) return Promise.resolve(deps.resourceNotFound(c));
  const principal = deps.resolvePrincipal(c);
  return handleTeamBreakdown(
    c.req.raw,
    principal,
    dimension,
    analyticsRuntime(c, principal),
    {
      signal: c.req.raw.signal,
      capturedAtMs: apiQueryCapturedAtMs(c),
      paginationSecrets: c.env,
    },
  );
}
export function registerV1TeamAnalyticsRoutes(
  routes: Hono<AppEnv>,
  deps: TeamAnalyticsRouteDependencies,
): void {
  routes.post("/team/analytics/breakdowns/:dimension", (c) =>
    typedTeamBreakdown(c, deps),
  );
  routes.post("/team/analytics/comparison", async (c) => {
    const principal = deps.resolvePrincipal(c);
    const resolved = await comparisonAccess(c, principal);
    return handleTeamComparison(
      c.req.raw,
      resolved.principal,
      resolved.runtime,
      apiQueryCapturedAtMs(c),
    );
  });
  routes.post("/team/analytics/comparison/breakdowns/:dimension", async (c) => {
    const dimension = c.req.param("dimension");
    if (!dimension) return deps.resourceNotFound(c);
    const principal = deps.resolvePrincipal(c);
    const resolved = await comparisonAccess(c, principal);
    return handleTeamComparisonBreakdown(
      c.req.raw,
      resolved.principal,
      resolved.runtime,
      dimension,
      apiQueryCapturedAtMs(c),
      c.env,
    );
  });
  routes.all("/team/analytics/explore", (c) =>
    handleScopedExplore(
      c.req.raw,
      c.env,
      deps.resolvePrincipal(c),
      apiQueryCapturedAtMs(c),
    ),
  );
  routes.post("/team/analytics/overview", (c) => typedTeamOverview(c, deps));
  routes.post("/team/analytics/timeseries", (c) =>
    typedTeamTimeseries(c, deps),
  );
  routes.post("/team/analytics/sites", (c) => typedTeamSites(c, deps));
  routes.all("/team/analytics/schema", (c) =>
    handlePlannedTeamAnalyticsSchema(c.req.raw, deps.resolvePrincipal(c)),
  );
}
