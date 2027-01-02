import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import { parseFilterUrlForAudience } from "@/lib/edge/analytics/contract";
import {
  type Interval,
  type PerformanceQuery,
  queryWindowToTime,
  type RetentionQuery,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import {
  parseInterval,
  parseLimit,
  parseWindow,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/parsers";
import {
  badRequest,
  jsonResponseWith,
  queryErrorResponse,
  type ResponseContext,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/responses";
import { readSiteTrackingConfig } from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";
const VISITOR_IDENTITY = {
  strong: "persistent",
  smart: "dailyEu",
  weak: "daily",
} as const;
export async function handleRetentionContract(
  env: Env,
  siteId: string,
  url: URL,
  ctx?: ResponseContext,
  queryContext = siteQueryContext(siteId, "private-dashboard"),
): Promise<Response> {
  const window = parseWindow(url);
  if (!window) return badRequest("Invalid time window");
  const rawGranularity =
    url.searchParams.get("granularity") ?? url.searchParams.get("interval");
  const allowedGranularities: readonly Interval[] = [
    "minute",
    "hour",
    "day",
    "week",
    "month",
  ];
  const startEvent = url.searchParams.get("startEvent") || undefined;
  const returnEvent = url.searchParams.get("returnEvent") || undefined;
  for (const [name, key] of Object.entries({ startEvent, returnEvent })) {
    if (key === undefined) continue;
    if (queryContext.policy.audience === "public-share")
      return badRequest(`${name} is not available on shared dashboards`);
    if (!parseEventKey(key)) return badRequest(`Invalid ${name}`);
  }
  const breakdown = url.searchParams.get("breakdown") || undefined;
  if (breakdown !== undefined) {
    if (queryContext.policy.audience === "public-share")
      return badRequest("breakdown is not available on shared dashboards");
    if (
      breakdown !== "referrer" &&
      breakdown !== "country" &&
      breakdown !== "device"
    )
      return badRequest("Invalid breakdown");
  }
  const countBy = url.searchParams.get("countBy") || undefined;
  if (countBy !== undefined) {
    if (queryContext.policy.audience === "public-share")
      return badRequest("countBy is not available on shared dashboards");
    if (countBy !== "user") return badRequest("Invalid countBy");
  }
  const query: RetentionQuery = {
    context: queryContext,
    time: queryWindowToTime(window),
    filters: parseFilterUrlForAudience(queryContext.policy.audience, url),
    granularity: allowedGranularities.includes(rawGranularity as Interval)
      ? (rawGranularity as Interval)
      : "week",
    startEvent,
    returnEvent,
    breakdown,
    countBy,
  };
  const result = await createEdgeSiteAnalyticsRuntime({
    env,
    siteId,
  }).execute("retention", query);
  if (!result.ok) return queryErrorResponse(result.error);
  // How long a visitor ID lasts limits what the report can see.
  const tracking = await readSiteTrackingConfig(env, siteId).catch(() => null);
  return jsonResponseWith(ctx!, {
    ok: true,
    ...result.data,
    ...(tracking
      ? { visitorIdentity: VISITOR_IDENTITY[tracking.trackingStrength] }
      : {}),
  });
}
export async function handlePerformanceContract(
  env: Env,
  siteId: string,
  url: URL,
  ctx?: ResponseContext,
  queryContext = siteQueryContext(siteId, "private-dashboard"),
): Promise<Response> {
  const window = parseWindow(url);
  if (!window) return badRequest("Invalid time window");
  const interval = parseInterval(url);
  const query: PerformanceQuery = {
    context: queryContext,
    mode: "dashboard",
    time: queryWindowToTime(window),
    filters: parseFilterUrlForAudience(queryContext.policy.audience, url),
    interval,
    limit: parseLimit(url, 18, 50),
  };
  const result = await createEdgeSiteAnalyticsRuntime({
    env,
    siteId,
  }).execute("performance", query);
  if (!result.ok) return queryErrorResponse(result.error);
  return jsonResponseWith(ctx!, {
    ok: true,
    interval,
    ...result.data,
  });
}
