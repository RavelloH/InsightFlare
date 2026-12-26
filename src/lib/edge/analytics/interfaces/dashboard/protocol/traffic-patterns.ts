import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import {
  parseFilterUrlForAudience,
  queryWindowToTime,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import { parseWindow } from "@/lib/edge/analytics/interfaces/dashboard/protocol/parsers";
import {
  badRequest,
  jsonResponseWith,
  queryErrorResponse,
  type ResponseContext,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/responses";
import type { Env } from "@/lib/edge/types";
import { readTrafficPatternsBasis } from "@/lib/traffic-patterns/report";

/** Private dashboard: views and sessions by local hour. */
export async function handleTrafficPatternsContract(
  env: Env,
  siteId: string,
  url: URL,
  ctx?: ResponseContext,
  queryContext = siteQueryContext(siteId, "private-dashboard"),
): Promise<Response> {
  const window = parseWindow(url);
  if (!window) return badRequest("Invalid time window");
  const basis = readTrafficPatternsBasis(url.searchParams.get("basis"));
  if (!basis) return badRequest("Invalid basis");
  const runtime = createEdgeSiteAnalyticsRuntime({ env, siteId });
  const result = await runtime.execute("traffic-patterns", {
    context: queryContext,
    time: queryWindowToTime(window),
    filters: parseFilterUrlForAudience(queryContext.policy.audience, url),
    basis,
    timeZone: window.timeZone ?? "UTC",
  });
  if (!result.ok) return queryErrorResponse(result.error);
  return jsonResponseWith(ctx!, { ok: true, data: result.data });
}
