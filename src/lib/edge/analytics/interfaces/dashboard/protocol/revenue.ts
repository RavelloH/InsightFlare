import { isRevenueCurrency } from "@insightflare/sdk-core/currencies";

import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import {
  hasFilters,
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

/**
 * Private dashboard revenue summary. Revenue does not support filters in this
 * version, so a filtered request is rejected instead of silently ignored.
 */
export async function handleRevenueSummaryContract(
  env: Env,
  siteId: string,
  url: URL,
  ctx?: ResponseContext,
  queryContext = siteQueryContext(siteId, "private-dashboard"),
): Promise<Response> {
  const window = parseWindow(url);
  if (!window) return badRequest("Invalid time window");
  const currency = url.searchParams.get("currency");
  if (currency !== null && !isRevenueCurrency(currency))
    return badRequest("Invalid currency");
  let filtered: boolean;
  try {
    filtered = hasFilters(
      parseFilterUrlForAudience(queryContext.policy.audience, url),
    );
  } catch {
    filtered = true;
  }
  if (filtered) return badRequest("Filters are not supported for revenue");
  const result = await createEdgeSiteAnalyticsRuntime({ env, siteId }).execute(
    "revenue-summary",
    {
      context: queryContext,
      time: queryWindowToTime(window),
      ...(currency ? { currency } : {}),
    },
  );
  if (!result.ok) return queryErrorResponse(result.error);
  return jsonResponseWith(ctx!, { ok: true, data: result.data });
}
