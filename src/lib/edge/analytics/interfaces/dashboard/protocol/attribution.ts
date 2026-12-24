import { isRevenueCurrency } from "@insightflare/sdk-core/currencies";

import {
  ATTRIBUTION_DIMENSIONS,
  ATTRIBUTION_LOOKBACKS,
  DEFAULT_ATTRIBUTION_LOOKBACK,
  parseAttributionConversion,
} from "@/lib/attribution/report";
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

/** Private dashboard attribution: conversions credited to their sources. */
export async function handleAttributionContract(
  env: Env,
  siteId: string,
  url: URL,
  ctx?: ResponseContext,
  queryContext = siteQueryContext(siteId, "private-dashboard"),
): Promise<Response> {
  const window = parseWindow(url);
  if (!window) return badRequest("Invalid time window");
  const params = url.searchParams;
  const conversion = parseAttributionConversion(
    params.get("conversion") ?? "purchase",
  );
  if (!conversion) return badRequest("Invalid conversion");
  const dimension = ATTRIBUTION_DIMENSIONS.find(
    (item) => item === (params.get("dimension") ?? "channel"),
  );
  if (!dimension) return badRequest("Invalid dimension");
  const lookbackDays = ATTRIBUTION_LOOKBACKS.find(
    (item) =>
      String(item) ===
      (params.get("lookback") ?? String(DEFAULT_ATTRIBUTION_LOOKBACK)),
  );
  if (!lookbackDays) return badRequest("Invalid lookback");
  // As on the revenue page: either original currencies or converted orders.
  const original = params.get("currency");
  const target = params.get("convert");
  const currency = target ?? original;
  if (
    (currency !== null && !isRevenueCurrency(currency)) ||
    (original !== null && target !== null)
  )
    return badRequest("Invalid currency");
  const runtime = createEdgeSiteAnalyticsRuntime({ env, siteId });
  const result = await runtime.execute("attribution-report", {
    context: queryContext,
    time: queryWindowToTime(window),
    filters: parseFilterUrlForAudience(queryContext.policy.audience, url),
    conversion,
    dimension,
    lookbackDays,
    renewals: params.get("renewals") === "1",
    convert: target ?? (original === null ? undefined : null),
    limit: parseLimit(url, 200, 200),
  });
  if (!result.ok) return queryErrorResponse(result.error);
  return jsonResponseWith(ctx!, { ok: true, data: result.data });
}
