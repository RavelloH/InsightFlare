import type { Context } from "hono";
import type { Hono } from "hono";

import {
  createAnalysisDefinitionReader,
  fromZodIssues,
  handlePlannedSavedFilters,
  handlePlannedSiteAnalyticsSchema,
  handlePlannedSiteAttributionPaths,
  handlePlannedSiteAttributionReport,
  handlePlannedSiteBreakdown,
  handlePlannedSiteChannels,
  handlePlannedSiteCrossBreakdown,
  handlePlannedSiteEventDetail,
  handlePlannedSiteEventFields,
  handlePlannedSiteEventFieldValues,
  handlePlannedSiteEventsSearch,
  handlePlannedSiteEventsSummary,
  handlePlannedSiteEventsTimeseries,
  handlePlannedSiteEventTypeDetail,
  handlePlannedSiteEventTypes,
  handlePlannedSiteFilterValues,
  handlePlannedSiteFunnelAnalysis,
  handlePlannedSiteGoalSummary,
  handlePlannedSiteGoalTimeseries,
  handlePlannedSiteJourneyEventDetail,
  handlePlannedSiteOverview,
  handlePlannedSitePages,
  handlePlannedSitePerformanceBreakdown,
  handlePlannedSitePerformanceSummary,
  handlePlannedSitePerformanceTimeseries,
  handlePlannedSiteRealtimeActiveVisitors,
  handlePlannedSiteRealtimeEvents,
  handlePlannedSiteRealtimeSessions,
  handlePlannedSiteRealtimeSnapshot,
  handlePlannedSiteReferrers,
  handlePlannedSiteRetention,
  handlePlannedSiteRevenueBreakdown,
  handlePlannedSiteRevenueOrdersSearch,
  handlePlannedSiteRevenueSummary,
  handlePlannedSiteRevenueTimeseries,
  handlePlannedSiteSessionDetail,
  handlePlannedSiteSessionEvents,
  handlePlannedSiteSessionPaths,
  handlePlannedSiteSessionsSearch,
  handlePlannedSiteTimeseries,
  handlePlannedSiteVisitorDetail,
  handlePlannedSiteVisitorEvents,
  handlePlannedSiteVisitorSessions,
  handlePlannedSiteVisitorsSearch,
  handleSiteComparison,
  handleSiteComparisonBreakdown,
  handleSiteExplore,
  jsonError,
  SitePerformanceBreakdownDimensionSchema,
  SiteRevenueBreakdownDimensionSchema,
} from "@/lib/api-v1";
import { EVENT_EXPLORE_DEADLINE_MS } from "@/lib/edge/analytics/application/event-explore-policy";
import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import { resolveApiAnalyticsSiteMiddleware } from "@/lib/hono/middleware/site";
import { apiQueryCapturedAtMs } from "@/lib/hono/routes/v1/shared";
import type { AppEnv } from "@/lib/hono/types";
interface SiteAnalyticsRouteDependencies {
  readonly resolvePrincipal: (c: Context<AppEnv>) => ApiKeyPrincipal;
  readonly resourceNotFound: (c: Context<AppEnv>) => Response;
}
function analyticsRuntime(c: Context<AppEnv>, siteId: string) {
  return createEdgeSiteAnalyticsRuntime({
    env: c.env,
    siteId,
  });
}
function queryExecution(c: Context<AppEnv>) {
  return {
    signal: c.req.raw.signal,
    capturedAtMs: apiQueryCapturedAtMs(c),
    paginationSecrets: c.env,
  };
}
function queryExecutor(c: Context<AppEnv>, siteId: string) {
  return analyticsRuntime(c, siteId);
}
export function registerV1SiteAnalyticsRoutes(
  routes: Hono<AppEnv>,
  deps: SiteAnalyticsRouteDependencies,
): void {
  // An API key's empty siteIds list means "all sites of the key's team", not
  // all sites of the instance. Resolve ownership before any analytics reader
  // runs so a full-access key cannot address another team's site by UUID.
  routes.use("/*", resolveApiAnalyticsSiteMiddleware());
  routes.post("/sites/:siteId/analytics/comparison", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handleSiteComparison(
      c.req.raw,
      deps.resolvePrincipal(c),
      analyticsRuntime(c, siteId),
      siteId,
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
      apiQueryCapturedAtMs(c),
    );
  });
  routes.post(
    "/sites/:siteId/analytics/comparison/breakdowns/:dimension",
    (c) => {
      const siteId = c.req.param("siteId");
      const dimension = c.req.param("dimension");
      if (!siteId || !dimension) return deps.resourceNotFound(c);
      return handleSiteComparisonBreakdown(
        c.req.raw,
        deps.resolvePrincipal(c),
        analyticsRuntime(c, siteId),
        siteId,
        dimension,
        createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
        apiQueryCapturedAtMs(c),
        c.env,
      );
    },
  );
  routes.post("/sites/:siteId/analytics/overview", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteOverview(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.all("/sites/:siteId/analytics/schema", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteAnalyticsSchema(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
    );
  });
  routes.all("/sites/:siteId/saved-filters", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSavedFilters(
      c.req.raw,
      c.env,
      deps.resolvePrincipal(c),
      siteId,
    );
  });
  routes.all("/sites/:siteId/saved-filters/:savedFilterId", (c) => {
    const siteId = c.req.param("siteId");
    const savedFilterId = c.req.param("savedFilterId");
    if (!siteId || !savedFilterId) return deps.resourceNotFound(c);
    return handlePlannedSavedFilters(
      c.req.raw,
      c.env,
      deps.resolvePrincipal(c),
      siteId,
      savedFilterId,
    );
  });
  routes.post("/sites/:siteId/analytics/timeseries", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteTimeseries(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/breakdowns/:dimension", (c) => {
    const siteId = c.req.param("siteId");
    const dimension = c.req.param("dimension");
    if (!siteId || !dimension) return deps.resourceNotFound(c);
    return handlePlannedSiteBreakdown(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      dimension,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/cross-breakdowns", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteCrossBreakdown(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/pages", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSitePages(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/referrers", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteReferrers(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/channels", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteChannels(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/filter-values", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteFilterValues(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/retention/cohorts", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteRetention(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/funnel-analysis", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteFunnelAnalysis(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
      queryExecution(c),
    );
  });
  routes.post("/sites/:siteId/analytics/goals/summary", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    const runtime = analyticsRuntime(c, siteId);
    return handlePlannedSiteGoalSummary(
      c.env,
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      runtime,
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
      queryExecution(c),
      runtime.resources.goals,
    );
  });
  routes.post("/sites/:siteId/analytics/goals/timeseries", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    const runtime = analyticsRuntime(c, siteId);
    return handlePlannedSiteGoalTimeseries(
      c.env,
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      runtime,
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
      queryExecution(c),
      runtime.resources.goals,
    );
  });
  routes.post("/sites/:siteId/analytics/performance/summary", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSitePerformanceSummary(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/performance/timeseries", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSitePerformanceTimeseries(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post(
    "/sites/:siteId/analytics/performance/breakdowns/:dimension",
    (c) => {
      const siteId = c.req.param("siteId");
      const dimension = c.req.param("dimension");
      if (!siteId || !dimension) return deps.resourceNotFound(c);
      const parsedDimension =
        SitePerformanceBreakdownDimensionSchema.safeParse(dimension);
      if (!parsedDimension.success) {
        return jsonError(
          "validation_failed",
          "Unsupported performance breakdown dimension.",
          400,
          {
            dimension,
            supportedDimensions:
              SitePerformanceBreakdownDimensionSchema.options,
          },
          c.req.raw,
          fromZodIssues(parsedDimension.error.issues),
        );
      }
      return handlePlannedSitePerformanceBreakdown(
        c.req.raw,
        deps.resolvePrincipal(c),
        siteId,
        queryExecutor(c, siteId),
        queryExecution(c),
        createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
        parsedDimension.data,
      );
    },
  );
  routes.post("/sites/:siteId/analytics/revenue/summary", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteRevenueSummary(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/revenue/timeseries", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteRevenueTimeseries(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/revenue/breakdowns/:dimension", (c) => {
    const siteId = c.req.param("siteId");
    const dimension = c.req.param("dimension");
    if (!siteId || !dimension) return deps.resourceNotFound(c);
    const parsedDimension =
      SiteRevenueBreakdownDimensionSchema.safeParse(dimension);
    if (!parsedDimension.success)
      return jsonError(
        "validation_failed",
        "Unsupported revenue breakdown dimension.",
        400,
        {
          dimension,
          supportedDimensions: SiteRevenueBreakdownDimensionSchema.options,
        },
        c.req.raw,
        fromZodIssues(parsedDimension.error.issues),
      );
    return handlePlannedSiteRevenueBreakdown(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
      parsedDimension.data,
    );
  });
  routes.post("/sites/:siteId/analytics/revenue/orders/search", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteRevenueOrdersSearch(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/attribution/report", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteAttributionReport(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/attribution/paths", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteAttributionPaths(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/session-paths", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteSessionPaths(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/explore", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    const principal = deps.resolvePrincipal(c);
    return handleSiteExplore(
      c.req.raw,
      principal,
      siteId,
      queryExecutor(c, siteId),
      {
        ...queryExecution(c),
        deadlineMs: Date.now() + EVENT_EXPLORE_DEADLINE_MS,
      },
      createAnalysisDefinitionReader(c.env, principal),
    );
  });
  routes.post("/sites/:siteId/analytics/events/summary", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteEventsSummary(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/events/timeseries", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteEventsTimeseries(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/event-types", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteEventTypes(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/event-types/detail", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteEventTypeDetail(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/event-types/fields", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteEventFields(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/event-types/field-values", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteEventFieldValues(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/events/search", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteEventsSearch(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/events/detail", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteEventDetail(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
    );
  });
  routes.post("/sites/:siteId/analytics/journey-events/detail", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteJourneyEventDetail(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
    );
  });
  routes.post("/sites/:siteId/analytics/realtime/snapshot", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteRealtimeSnapshot(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
    );
  });
  routes.post("/sites/:siteId/analytics/realtime/active-visitors", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteRealtimeActiveVisitors(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
    );
  });
  routes.post("/sites/:siteId/analytics/realtime/events", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteRealtimeEvents(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
    );
  });
  routes.post("/sites/:siteId/analytics/realtime/sessions", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteRealtimeSessions(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
    );
  });
  routes.post("/sites/:siteId/analytics/visitors/detail", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteVisitorDetail(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
    );
  });
  routes.post("/sites/:siteId/analytics/sessions/detail", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteSessionDetail(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
    );
  });
  routes.post("/sites/:siteId/analytics/visitors/search", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteVisitorsSearch(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/sessions/search", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteSessionsSearch(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/visitors/events", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteVisitorEvents(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/visitors/sessions", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteVisitorSessions(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
  routes.post("/sites/:siteId/analytics/sessions/events", (c) => {
    const siteId = c.req.param("siteId");
    if (!siteId) return deps.resourceNotFound(c);
    return handlePlannedSiteSessionEvents(
      c.req.raw,
      deps.resolvePrincipal(c),
      siteId,
      queryExecutor(c, siteId),
      queryExecution(c),
      createAnalysisDefinitionReader(c.env, deps.resolvePrincipal(c)),
    );
  });
}
