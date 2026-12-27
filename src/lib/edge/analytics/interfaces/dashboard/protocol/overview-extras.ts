import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import {
  parseFilterUrlForAudience,
  withoutGeoFilter,
} from "@/lib/edge/analytics/contract";
import {
  type BaseQuery,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import { queryWindowToTime } from "@/lib/edge/analytics/contract";
import {
  parseBooleanSearchParam,
  parseLimit,
  parseWindow,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/parsers";
import {
  badRequest,
  jsonResponseWith,
  PRIVATE_CACHE_HEADERS,
  queryErrorResponse,
  type ResponseContext,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/responses";
import type { Env } from "@/lib/edge/types";
export async function handleOverviewGeoPointsContract(
  env: Env,
  siteId: string,
  url: URL,
  ctx?: ResponseContext,
  queryContext = siteQueryContext(siteId, "private-dashboard"),
  execution?: { readonly capturedAtMs?: number },
): Promise<Response> {
  const window = parseWindow(url, execution?.capturedAtMs);
  if (!window) return badRequest("Invalid time window");
  const rawFilters = parseFilterUrlForAudience(
    queryContext.policy.audience,
    url,
  );
  const applyGeoFilter = parseBooleanSearchParam(url, "applyGeoFilter");
  const filters = applyGeoFilter ? rawFilters : withoutGeoFilter(rawFilters);
  const liveCutRequested =
    queryContext.policy.audience === "private-dashboard" &&
    parseBooleanSearchParam(url, "liveGeoCut") &&
    !applyGeoFilter &&
    rawFilters.root === null;
  const cut = Math.min(window.endExclusiveMs, window.nowMs);
  const liveCutMs = liveCutRequested && cut > window.startMs ? cut : undefined;
  const queryWindow =
    liveCutMs === undefined ? window : { ...window, endExclusiveMs: liveCutMs };
  const result = await createEdgeSiteAnalyticsRuntime({ env, siteId }).execute(
    "geo-points",
    {
      context: queryContext,
      time: queryWindowToTime(queryWindow),
      filters,
      limit: parseLimit(url, 5000, 20000),
    } as BaseQuery & { readonly limit: number },
  );
  if (!result.ok) return queryErrorResponse(result.error);
  const { points, ...summary } = result.data;
  const isPublicAudience = queryContext.policy.audience === "public-share";
  return jsonResponseWith(
    ctx!,
    isPublicAudience
      ? {
          ok: true,
          countryCounts: summary.countryCounts,
          regionCounts: [],
          cityCounts: [],
          data: [],
        }
      : {
          ok: true,
          ...summary,
          data: points,
          ...(liveCutMs === undefined ? {} : { liveCutMs }),
        },
    200,
    liveCutRequested ? PRIVATE_CACHE_HEADERS : undefined,
  );
}
