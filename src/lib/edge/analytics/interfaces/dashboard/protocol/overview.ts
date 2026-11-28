import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import {
  analyticsDiagnosticHeaders,
  createAnalyticsReadDiagnostics,
} from "@/lib/edge/analytics/composition";
import { parseFilterUrlForAudience } from "@/lib/edge/analytics/contract";
import {
  type OverviewMetrics,
  type OverviewQuery,
  percentChange,
  previousComparableWindow,
  queryWindowToTime,
  siteQueryContext,
  type TrendPoint,
  type TrendQuery,
} from "@/lib/edge/analytics/contract";
import {
  parseBooleanFlag,
  parseInterval,
  parseWindow,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/parsers";
import {
  badRequest,
  jsonResponseWith,
  queryErrorResponse,
  type ResponseContext,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/responses";
import type { Env } from "@/lib/edge/types";
import { REALTIME_BASELINE_TAIL_MAX_MS } from "@/lib/realtime/types";
function aggregateMetrics(row: OverviewMetrics) {
  return {
    views: row.views,
    sessions: row.sessions,
    visitors: row.visitors,
    bounces: row.bounces,
    totalDurationMs: row.totalDurationMs,
    avgDurationMs:
      row.sessions > 0 ? Math.round(row.totalDurationMs / row.sessions) : 0,
    bounceRate: row.sessions > 0 ? row.bounces / row.sessions : 0,
    approximateVisitors: false,
  };
}
function trendRows(points: readonly TrendPoint[]) {
  return points.map((point) => ({
    bucket: point.bucket,
    timestampMs: point.timestampMs,
    views: point.views,
    visitors: point.visitors,
    sessions: point.sessions,
    bounces: point.bounces,
    totalDurationMs: point.totalDurationMs,
    avgDurationMs:
      point.sessions > 0
        ? Math.round(point.totalDurationMs / point.sessions)
        : 0,
    source: "detail" as const,
  }));
}
export async function handleOverviewContract(
  env: Env,
  siteId: string,
  url: URL,
  ctx?: ResponseContext,
  queryContext = siteQueryContext(siteId, "private-dashboard"),
): Promise<Response> {
  const window = parseWindow(url);
  if (!window) return badRequest("Invalid time window");
  const filters = parseFilterUrlForAudience(queryContext.policy.audience, url);
  const diagnostics = createAnalyticsReadDiagnostics();
  const currentTime = queryWindowToTime(window);
  const previousTime = parseBooleanFlag(url, "includeChange")
    ? queryWindowToTime(previousComparableWindow(window))
    : undefined;
  const includeDetail = parseBooleanFlag(url, "includeDetail");
  const includeViewsBaseline = parseBooleanFlag(url, "includeViewsBaseline");
  const rawTail = url.searchParams.get("viewsBaselineTailFromMs");
  const requestedViewsBaselineTailFromMs =
    rawTail && /^\d+$/.test(rawTail) ? Number(rawTail) : NaN;
  // The product switch also gates server-side identity export and extra
  // baseline work. Development builds retain the local preview protocol.
  const observationEnabled =
    import.meta.env.VITE_DEMO_MODE !== "1" &&
    (import.meta.env.DEV ||
      import.meta.env.VITE_REALTIME_OBSERVATION_MODE === "1");
  const viewsBaselineTailFromMs =
    observationEnabled &&
    includeViewsBaseline &&
    queryContext.policy.audience === "private-dashboard" &&
    filters.root === null &&
    Number.isSafeInteger(requestedViewsBaselineTailFromMs) &&
    requestedViewsBaselineTailFromMs >= window.startMs &&
    requestedViewsBaselineTailFromMs < window.endExclusiveMs &&
    requestedViewsBaselineTailFromMs >=
      window.nowMs - REALTIME_BASELINE_TAIL_MAX_MS &&
    window.endExclusiveMs - requestedViewsBaselineTailFromMs <=
      REALTIME_BASELINE_TAIL_MAX_MS &&
    window.endExclusiveMs >= window.nowMs - 60_000 &&
    window.endExclusiveMs <= window.nowMs + 60_000
      ? requestedViewsBaselineTailFromMs
      : undefined;
  const query = {
    context: queryContext,
    time: currentTime,
    filters,
    previousTime,
    detailInterval: includeDetail ? parseInterval(url) : undefined,
    viewsBaselineTailFromMs,
  } satisfies OverviewQuery;
  const result = await createEdgeSiteAnalyticsRuntime({
    env,
    siteId,
    diagnostics,
  }).execute("overview", query);
  if (!result.ok) return queryErrorResponse(result.error);

  const current = aggregateMetrics(result.data.current);
  const payload: Record<string, unknown> = { ok: true, data: current };
  if (result.data.previous) {
    const previous = aggregateMetrics(result.data.previous);
    payload.previousData = previous;
    payload.changeRates = {
      views: percentChange(current.views, previous.views),
      sessions: percentChange(current.sessions, previous.sessions),
      visitors: percentChange(current.visitors, previous.visitors),
      bounces: percentChange(current.bounces, previous.bounces),
      bounceRate: percentChange(current.bounceRate, previous.bounceRate),
      avgDurationMs: percentChange(
        current.avgDurationMs,
        previous.avgDurationMs,
      ),
    };
  }
  if (viewsBaselineTailFromMs !== undefined && result.data.viewsBaseline) {
    payload.viewsBaseline = result.data.viewsBaseline;
  }
  if (result.data.detail) {
    payload.detail = {
      interval: result.data.detail.interval,
      data: trendRows(result.data.detail.points),
    };
  }
  const response = jsonResponseWith(
    ctx!,
    payload,
    200,
    analyticsDiagnosticHeaders(result.meta.source, diagnostics),
  );
  if (!includeViewsBaseline) return response;
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-store");
  const vary = new Set(
    (headers.get("vary") ?? "")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
  );
  vary.add("authorization");
  vary.add("cookie");
  headers.set("vary", [...vary].join(", "));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
export async function handleTrendContract(
  env: Env,
  siteId: string,
  url: URL,
  ctx?: ResponseContext,
  queryContext = siteQueryContext(siteId, "private-dashboard"),
): Promise<Response> {
  const window = parseWindow(url);
  if (!window) return badRequest("Invalid time window");
  const diagnostics = createAnalyticsReadDiagnostics();
  const time = queryWindowToTime(window);
  const filters = parseFilterUrlForAudience(queryContext.policy.audience, url);
  const query = {
    context: queryContext,
    time,
    filters,
    interval: parseInterval(url),
  } satisfies TrendQuery;
  const result = await createEdgeSiteAnalyticsRuntime({
    env,
    siteId,
    diagnostics,
  }).execute("trend", query);
  if (!result.ok) return queryErrorResponse(result.error);
  return jsonResponseWith(
    ctx!,
    {
      ok: true,
      interval: result.data.interval,
      data: trendRows(result.data.points),
    },
    200,
    analyticsDiagnosticHeaders(result.meta.source, diagnostics),
  );
}
