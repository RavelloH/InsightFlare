import { isRevenueCurrency } from "@insightflare/sdk-core/currencies";

import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import {
  parseFilterUrlForAudience,
  queryWindowToTime,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import {
  parseInterval,
  parseLimit,
  parseListSearch,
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
import {
  REVENUE_DIMENSIONS,
  REVENUE_IDENTITIES,
  REVENUE_REFUND_STATES,
  REVENUE_SORT_KEYS,
} from "@/lib/revenue/report";

/** Private dashboard revenue: totals and trend, a breakdown, or the orders. */
export async function handleRevenueContract(
  env: Env,
  siteId: string,
  operation:
    | "revenue-report"
    | "revenue-breakdown"
    | "revenue-distribution"
    | "revenue-orders",
  url: URL,
  ctx?: ResponseContext,
  queryContext = siteQueryContext(siteId, "private-dashboard"),
): Promise<Response> {
  const window = parseWindow(url);
  if (!window) return badRequest("Invalid time window");
  const base = {
    context: queryContext,
    time: queryWindowToTime(window),
    filters: parseFilterUrlForAudience(queryContext.policy.audience, url),
  };
  const runtime = createEdgeSiteAnalyticsRuntime({ env, siteId });
  // Orders of one currency, or all of them converted to one.
  const original = url.searchParams.get("currency");
  const target = url.searchParams.get("convert");
  const currency = target ?? original;
  if (
    (currency !== null && !isRevenueCurrency(currency)) ||
    (original !== null && target !== null)
  )
    return badRequest("Invalid currency");
  if (operation === "revenue-report") {
    const result = await runtime.execute(operation, {
      ...base,
      interval: parseInterval(url),
      convert: target ?? (original === null ? undefined : null),
      bucketVisitors: true,
    });
    if (!result.ok) return queryErrorResponse(result.error);
    return jsonResponseWith(ctx!, {
      ok: true,
      data: { ...result.data, ...(await visitorIdentityField(env, siteId)) },
    });
  }
  if (currency === null) return badRequest("Invalid currency");
  const convert = target !== null;
  if (operation === "revenue-distribution") {
    const result = await runtime.execute(operation, {
      ...base,
      currency,
      convert,
    });
    if (!result.ok) return queryErrorResponse(result.error);
    return jsonResponseWith(ctx!, { ok: true, data: result.data });
  }
  if (operation === "revenue-breakdown") {
    const dimension = REVENUE_DIMENSIONS.find(
      (item) => item === url.searchParams.get("dimension"),
    );
    if (!dimension) return badRequest("Invalid dimension");
    const key = url.searchParams.get("sort");
    const sortKey = REVENUE_SORT_KEYS.find((item) => item === key);
    if (key !== null && !sortKey) return badRequest("Invalid sort");
    const result = await runtime.execute(operation, {
      ...base,
      currency,
      convert,
      dimension,
      sort: sortKey && {
        key: sortKey,
        direction: url.searchParams.get("direction") === "asc" ? "asc" : "desc",
      },
      limit: parseLimit(url, 50, 200),
      interval: url.searchParams.has("interval")
        ? parseInterval(url)
        : undefined,
    });
    if (!result.ok) return queryErrorResponse(result.error);
    return jsonResponseWith(ctx!, { ok: true, data: result.data });
  }
  const requested = url.searchParams.get("refund");
  const refund = REVENUE_REFUND_STATES.find((item) => item === requested);
  if (requested !== null && !refund) return badRequest("Invalid refund state");
  const status = url.searchParams.get("link");
  const link = REVENUE_IDENTITIES.find((item) => item === status);
  if (status !== null && !link) return badRequest("Invalid link status");
  const result = await runtime.execute(operation, {
    ...base,
    currency,
    convert,
    refund,
    link,
    search: parseListSearch(url),
    page: {
      limit: parseLimit(url, 50, 200),
      cursor: url.searchParams.get("cursor"),
    },
  });
  if (!result.ok) return queryErrorResponse(result.error);
  return jsonResponseWith(ctx!, { ok: true, data: result.data });
}
