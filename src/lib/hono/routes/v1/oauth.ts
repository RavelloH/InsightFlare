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
import { pinnedClients } from "@/lib/oauth/http";
import { OAuthStore } from "@/lib/oauth/store";

// Deliberately narrow API OAuth boundary. Unknown routes never reach API-key handlers.
export async function oauthApi(request: Request, env: Env, token: string) {
  const url = new URL(request.url),
    issuer = env.OAUTH_ISSUER;
  if (!issuer || !issuer.startsWith("https://") || url.origin !== issuer)
    return new Response(null, { status: 401 });
  const principal = await new OAuthStore(
    createDatabaseRuntime(env.DB),
    pinnedClients(env.OAUTH_PUBLIC_CLIENTS).map((c) => c.client_id),
  ).authenticate(token, issuer + "/api/v1");
  const challenge =
    'Bearer resource_metadata="' +
    issuer +
    '/.well-known/oauth-protected-resource/api/v1"';
  if (!principal)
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
    !principal.scopes.includes("analytics:read")
  )
    return new Response(null, {
      status: 403,
      headers: {
        "WWW-Authenticate": challenge + ', error="insufficient_scope"',
      },
    });
  const siteId = match[1];
  if (!includesSite(siteAccess(principal), siteId))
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
