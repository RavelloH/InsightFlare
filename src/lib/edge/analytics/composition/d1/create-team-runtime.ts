import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  EVENT_EXPLORE_DEADLINE_MS,
  guardEventExploreExecution,
} from "@/lib/edge/analytics/application/event-explore-policy";
import {
  AnalyticsProviderRegistry,
  typedQueryProviderFor,
} from "@/lib/edge/analytics/application/provider-registry";
import { createAnalyticsQueryRuntime } from "@/lib/edge/analytics/composition/query-runtime";
import {
  EMPTY_FILTER_DOCUMENT,
  type QueryTime,
} from "@/lib/edge/analytics/contract";
import type { ExploreQuery } from "@/lib/edge/analytics/contract/operations/explore";
import { queryAuthorizedEventExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-explore";
import { d1FilterSqlHistoryMiddleware } from "@/lib/edge/analytics/providers/d1/internal/filter-sql-history";
import { queryAuthorizedVisitExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/visit-explore";
import { readTeamBreakdown } from "@/lib/edge/analytics/providers/d1/operations/team-breakdown";
import { readTeamOverview } from "@/lib/edge/analytics/providers/d1/operations/team-overview";
import { readTeamSites } from "@/lib/edge/analytics/providers/d1/operations/team-sites";
import { readTeamTimeseries } from "@/lib/edge/analytics/providers/d1/operations/team-timeseries";
import type { Env } from "@/lib/edge/types";
interface D1TeamRuntimeBindings {
  readonly env: Env;
}
function timeWindow(time: QueryTime) {
  return {
    startMs: time.range.startMs,
    endExclusiveMs: time.range.endExclusiveMs,
    nowMs: time.capturedAtMs,
    timeZone: time.reportingTimeZone,
  };
}
export function createD1TeamProviderRegistry(options: D1TeamRuntimeBindings) {
  const registry = new AnalyticsProviderRegistry()
    .register(
      "overview",
      typedQueryProviderFor("overview", async (request) => {
        const result = await readTeamOverview({
          env: options.env,
          teamId: request.teamId ?? "",
          allowedSiteIds: request.allowedSiteIds,
          window: timeWindow(request.time),
          filters: request.filters ?? EMPTY_FILTER_DOCUMENT,
        });
        return {
          value: { current: result.data },
          source: result.source,
          approximateVisitors: result.approximateVisitors,
        };
      }),
    )
    .register(
      "trend",
      typedQueryProviderFor("trend", async (request) => {
        const result = await readTeamTimeseries({
          env: options.env,
          teamId: request.teamId ?? "",
          allowedSiteIds: request.allowedSiteIds,
          interval: request.interval,
          window: timeWindow(request.time),
          filters: request.filters ?? EMPTY_FILTER_DOCUMENT,
        });
        return {
          value: result.data,
          source: result.source,
          approximateVisitors: result.approximateVisitors,
        };
      }),
    )
    .register(
      "team-sites",
      typedQueryProviderFor("team-sites", async (request) => {
        const page = request.page
          ? {
              limit: request.page.limit,
              cursor: request.page.cursor ?? null,
            }
          : undefined;
        const result = await readTeamSites({
          env: options.env,
          teamId: request.teamId ?? "",
          allowedSiteIds: request.allowedSiteIds,
          interval: request.interval,
          window: timeWindow(request.time),
          filters: request.filters ?? EMPTY_FILTER_DOCUMENT,
          page,
          audience: request.context.policy.audience,
        });
        return {
          value: result.data,
          source: result.source,
          approximateVisitors: result.approximateVisitors,
        };
      }),
    )
    .register(
      "explore",
      typedQueryProviderFor("explore", async (request, execution) => {
        const now = execution?.now ?? Date.now;
        const bounded = {
          ...execution,
          now,
          deadlineMs: Math.min(
            execution?.deadlineMs ?? Infinity,
            now() + EVENT_EXPLORE_DEADLINE_MS,
          ),
        };
        guardEventExploreExecution(bounded);
        if (request.source === "visit")
          return queryAuthorizedVisitExploreFromD1(
            options.env,
            request,
            bounded,
          );
        const result = await queryAuthorizedEventExploreFromD1(
          options.env,
          request,
          bounded,
        );
        guardEventExploreExecution(bounded);
        return { ...result, value: { ...result.value, source: "event" } };
      }),
    )
    .register(
      "dimension",
      typedQueryProviderFor("dimension", async (request) => {
        if (request.mode !== "breakdown") {
          throw new Error("unsupported-team-dimension-mode");
        }
        return {
          value: await readTeamBreakdown({
            env: options.env,
            teamId: "teamId" in request ? (request.teamId ?? "") : "",
            allowedSiteIds:
              "allowedSiteIds" in request ? request.allowedSiteIds : undefined,
            dimension: request.dimension,
            page: request.page,
            audience: request.context.policy.audience,
            limit:
              typeof request.limit === "number" &&
              Number.isFinite(request.limit)
                ? request.limit
                : 20,
            window: timeWindow(request.time),
            filters: request.filters ?? EMPTY_FILTER_DOCUMENT,
          }),
        };
      }),
    );

  registry.useMiddleware(async (operation, input, next) => {
    if (operation === "explore") {
      const query = input as ExploreQuery;
      if (
        query.context.subject.kind !== "team" ||
        (query.source === "event" &&
          query.context.policy.audience !== "private-dashboard")
      )
        throw new AnalyticsProviderDomainError({
          kind: "capability-denied",
          capability: "explore",
        });
    }
    return next(input);
  });
  registry.useMiddleware(d1FilterSqlHistoryMiddleware(options.env));
  return registry;
}

export function createD1TeamQueryRuntime(options: D1TeamRuntimeBindings) {
  return createAnalyticsQueryRuntime(createD1TeamProviderRegistry(options));
}
