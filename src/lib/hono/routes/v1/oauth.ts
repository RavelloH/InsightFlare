import {
  createAnalysisDefinitionReader,
  handlePlannedSiteChannels,
  handlePlannedSiteEventsTimeseries,
  handlePlannedSiteOverview,
  handlePlannedSitePerformanceSummary,
  handlePlannedSitePerformanceTimeseries,
  handlePlannedSiteRetention,
  handlePlannedSiteTimeseries,
} from "@/lib/api-v1";
import { createDatabaseRuntime } from "@/lib/db";
import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import { includesSite, siteAccess } from "@/lib/edge/auth/principal";
import type { Env } from "@/lib/edge/types";
import { GrantAccessResolver } from "@/lib/oauth/grant-access";
import { readInstance } from "@/lib/oauth/instance";
import { UserOAuthStore } from "@/lib/oauth/user-store";

// Deliberately narrow API OAuth boundary. Unknown routes never reach API-key handlers.
export async function oauthApi(
  request: Request,
  env: Env,
  token: string,
  stagedStore?: UserOAuthStore,
) {
  const url = new URL(request.url),
    instance = await readInstance(env),
    issuer = instance?.publicOrigin;
  if (!issuer || !issuer.startsWith("https://") || url.origin !== issuer)
    return new Response(null, { status: 401 });
  const store =
    stagedStore ??
    new UserOAuthStore(createDatabaseRuntime(env.DB), instance?.epoch ?? "");
  const identity = await store.authenticate(token, issuer + "/api/v1");
  const challenge =
    'Bearer resource_metadata="' +
    issuer +
    '/.well-known/oauth-protected-resource/api/v1"';
  if (!identity)
    return new Response(null, {
      status: 401,
      headers: { "WWW-Authenticate": challenge },
    });
  const handlers = {
    overview: handlePlannedSiteOverview,
    timeseries: handlePlannedSiteTimeseries,
    channels: handlePlannedSiteChannels,
    "retention/cohorts": handlePlannedSiteRetention,
    "performance/summary": handlePlannedSitePerformanceSummary,
    "performance/timeseries": handlePlannedSitePerformanceTimeseries,
    "events/timeseries": handlePlannedSiteEventsTimeseries,
  };
  const match = /^\/api\/v1\/sites\/([^/]+)\/analytics\/(.+)$/.exec(
    url.pathname,
  );
  if (
    !match ||
    !Object.hasOwn(handlers, match[2]) ||
    !identity.scopes.includes("analytics:read")
  )
    return new Response(null, {
      status: 403,
      headers: {
        "WWW-Authenticate": challenge + ', error="insufficient_scope"',
      },
    });
  const siteId = match[1];
  const principal = await new GrantAccessResolver(
    store.db,
    identity,
  ).resolveSite(siteId);
  if (!principal || !includesSite(siteAccess(principal), siteId))
    return new Response(null, { status: 404 });
  const handler = handlers[match[2] as keyof typeof handlers];
  return handler(
    request,
    principal,
    siteId,
    createEdgeSiteAnalyticsRuntime({ env, siteId }),
    { capturedAtMs: Date.now(), signal: request.signal },
    createAnalysisDefinitionReader(env, principal),
  );
}
