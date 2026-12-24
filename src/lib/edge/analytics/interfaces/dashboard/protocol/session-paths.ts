import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import {
  parseFilterUrlForAudience,
  queryWindowToTime,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import {
  parseLimit,
  parseWindow,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/parsers";
import {
  badRequest,
  jsonResponseWith,
  queryErrorResponse,
  type ResponseContext,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/responses";
import type { Env } from "@/lib/edge/types";
import { readSessionPathOptions } from "@/lib/session-paths/report";

/** Private dashboard: the pages and events of sessions, in order. */
export async function handleSessionPathsContract(
  env: Env,
  siteId: string,
  url: URL,
  ctx?: ResponseContext,
  queryContext = siteQueryContext(siteId, "private-dashboard"),
): Promise<Response> {
  const window = parseWindow(url);
  if (!window) return badRequest("Invalid time window");
  const options = readSessionPathOptions((name) => url.searchParams.get(name));
  if (typeof options === "string") return badRequest(options);
  const runtime = createEdgeSiteAnalyticsRuntime({ env, siteId });
  const result = await runtime.execute("session-paths", {
    context: queryContext,
    time: queryWindowToTime(window),
    filters: parseFilterUrlForAudience(queryContext.policy.audience, url),
    ...options,
    limit: parseLimit(url, 200, 200),
  });
  if (!result.ok) return queryErrorResponse(result.error);
  return jsonResponseWith(ctx!, { ok: true, data: result.data });
}
