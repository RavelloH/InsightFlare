import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  EVENT_EXPLORE_DEADLINE_MS,
  guardEventExploreExecution,
} from "@/lib/edge/analytics/application/event-explore-policy";
import {
  AnalyticsProviderRegistry,
  typedQueryProviderFor,
} from "@/lib/edge/analytics/application/provider-registry";
import { requireTeamExploreDispatch } from "@/lib/edge/analytics/application/query-validation";
import { createAnalyticsQueryRuntime } from "@/lib/edge/analytics/composition/query-runtime";
import {
  type AnalyticsResult,
  EMPTY_FILTER_DOCUMENT,
  type OverviewMetrics,
  type QueryContext,
  type QueryTime,
} from "@/lib/edge/analytics/contract";
import { isEntityExplore } from "@/lib/edge/analytics/contract/operations/explore";
import {
  matchesPrivateScopedExploreSubject,
  type SemanticSubjectDomain,
} from "@/lib/edge/analytics/engine/semantic/subject";
import { queryEntityExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/entity-explore";
import { queryAuthorizedEventExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-explore";
import { d1FilterSqlHistoryMiddleware } from "@/lib/edge/analytics/providers/d1/internal/filter-sql-history";
import { allOverviewSitesUseRaw } from "@/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries";
import { queryTeamOverviewFromD1 } from "@/lib/edge/analytics/providers/d1/internal/team";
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
          includeEvents: request.includeEvents,
        });
        return {
          value: {
            current: result.data,
            ...(result.events === undefined ? {} : { events: result.events }),
          },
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
        if (isEntityExplore(request))
          return queryEntityExploreFromD1(options.env, request, bounded);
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

  registry.useMiddleware(requireTeamExploreDispatch);
  registry.useMiddleware(d1FilterSqlHistoryMiddleware(options.env));
  return registry;
}

export function createD1TeamQueryRuntime(options: D1TeamRuntimeBindings) {
  return createAnalyticsQueryRuntime(createD1TeamProviderRegistry(options));
}

interface PrivateRawFixedViewsQuery {
  readonly snapshot: SemanticSubjectDomain;
  readonly context: QueryContext;
  readonly time: QueryTime;
  readonly scopePreference: "auto" | "event";
}

/** Internal adapter only: admit one private authorized explicit-site scalar
 * when the canonical Overview rollup rule says every site would be raw. */
export async function planD1PrivateRawFixedViews(
  { env }: D1TeamRuntimeBindings,
  { snapshot, context, time, scopePreference }: PrivateRawFixedViewsQuery,
  signal?: AbortSignal,
): Promise<((signal: AbortSignal) => Promise<AnalyticsResult<number>>) | null> {
  if (
    snapshot.origin !== "sites" ||
    snapshot.siteIds.length > 50 ||
    !matchesPrivateScopedExploreSubject(context, snapshot) ||
    !context.policy.allowedOperations.has("overview")
  )
    throw new AnalyticsProviderDomainError({
      kind: "capability-denied",
      capability: "overview",
    });
  signal?.throwIfAborted();
  const siteIds = [...snapshot.siteIds];
  const window = timeWindow(time);
  const uncovered = await allOverviewSitesUseRaw(env, siteIds, window);
  signal?.throwIfAborted();
  if (!uncovered) return null;
  const runtime = createAnalyticsQueryRuntime(
    new AnalyticsProviderRegistry().register(
      "overview",
      typedQueryProviderFor("overview", async (request, execution) => {
        execution?.signal?.throwIfAborted();
        const rows = await queryTeamOverviewFromD1(
          env,
          siteIds,
          timeWindow(request.time),
          undefined,
          undefined,
          { requireUncovered: true },
        );
        execution?.signal?.throwIfAborted();
        const current = {
          views: 0,
          sessions: 0,
          visitors: 0,
          bounces: 0,
          totalDurationMs: 0,
          durationViews: 0,
        } satisfies OverviewMetrics;
        for (const row of rows.values()) {
          current.views += row.views;
          current.sessions += row.sessions;
          current.visitors += row.visitors;
          current.bounces += row.bounces;
          current.totalDurationMs += row.totalDuration;
          current.durationViews += row.durationViews;
        }
        return {
          value: { current },
          source: "raw",
          approximateVisitors: false,
        };
      }),
    ),
  );
  return async (signal) => {
    const result = await runtime.execute(
      "overview",
      {
        context,
        filters: EMPTY_FILTER_DOCUMENT,
        scopePreference,
        time,
      },
      { signal, capturedAtMs: time.capturedAtMs },
    );
    return result.ok ? { ...result, data: result.data.current.views } : result;
  };
}
