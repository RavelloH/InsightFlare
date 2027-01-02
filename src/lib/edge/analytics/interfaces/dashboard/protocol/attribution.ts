import { isRevenueCurrency } from "@insightflare/sdk-core/currencies";

import {
  ATTRIBUTION_COUNTINGS,
  ATTRIBUTION_DIMENSIONS,
  ATTRIBUTION_LOOKBACKS,
  type AttributionConversion,
  DEFAULT_ATTRIBUTION_COUNTING,
  DEFAULT_ATTRIBUTION_LOOKBACK,
  parseAttributionConversion,
  parseAttributionMatch,
} from "@/lib/attribution/report";
import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import {
  GOAL_FILTER_DSL_VERSION,
  GoalConfigValidationError,
  parseFilterUrlForAudience,
  parseGoalFilter,
  queryWindowToTime,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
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
import { visitorIdentityField } from "@/lib/edge/analytics/interfaces/dashboard/protocol/visitor-identity";
import type { Env } from "@/lib/edge/types";

/** Goals are checked when they are saved, but this condition is not saved. */
function hasValidCondition(conversion: AttributionConversion): boolean {
  if (conversion.kind !== "filter") return true;
  try {
    parseGoalFilter({
      filterDslVersion: GOAL_FILTER_DSL_VERSION,
      filterDsl: conversion.filterDsl,
    });
    return true;
  } catch (error) {
    if (error instanceof GoalConfigValidationError) return false;
    throw error;
  }
}

/** Private dashboard attribution: conversions credited to their sources, or
 * the sessions that led to them. */
export async function handleAttributionContract(
  env: Env,
  siteId: string,
  operation: "attribution-report" | "attribution-paths",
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
  if (!conversion || !hasValidCondition(conversion))
    return badRequest("Invalid conversion");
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
  const counting = ATTRIBUTION_COUNTINGS.find(
    (item) => item === (params.get("counting") ?? DEFAULT_ATTRIBUTION_COUNTING),
  );
  if (!counting) return badRequest("Invalid counting");
  const credited = params.get("credited");
  const match = credited === null ? undefined : parseAttributionMatch(credited);
  if (match === null) return badRequest("Invalid credited sessions");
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
  const query = {
    context: queryContext,
    time: queryWindowToTime(window),
    filters: parseFilterUrlForAudience(queryContext.policy.audience, url),
    conversion,
    dimension,
    lookbackDays,
    counting,
    renewals: params.get("renewals") === "1",
    convert: target ?? (original === null ? undefined : null),
    limit: parseLimit(url, 200, 200),
  };
  const result =
    operation === "attribution-paths"
      ? await runtime.execute(operation, query)
      : await runtime.execute(operation, {
          ...query,
          match,
          interval: params.has("interval") ? parseInterval(url) : undefined,
        });
  if (!result.ok) return queryErrorResponse(result.error);
  // Only the page's own report, which also asks for the trend.
  const identity =
    operation === "attribution-report" && params.has("interval")
      ? await visitorIdentityField(env, siteId)
      : {};
  return jsonResponseWith(ctx!, {
    ok: true,
    data: { ...result.data, ...identity },
  });
}
