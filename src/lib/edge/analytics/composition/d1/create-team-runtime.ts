import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  EVENT_EXPLORE_DEADLINE_MS,
  type EventExploreExecution,
  guardEventExploreExecution,
} from "@/lib/edge/analytics/application/event-explore-policy";
import {
  AnalyticsProviderRegistry,
  typedQueryProviderFor,
} from "@/lib/edge/analytics/application/provider-registry";
import {
  createPrivateEventSiteRankingExecutor,
  requireTeamExploreDispatch,
} from "@/lib/edge/analytics/application/query-validation";
import {
  type AnalyticsQueryExecutor,
  createAnalyticsQueryRuntime,
} from "@/lib/edge/analytics/composition/query-runtime";
import {
  type AnalyticsResult,
  EMPTY_FILTER_DOCUMENT,
  type OverviewMetrics,
  type QueryContext,
  type QueryTime,
} from "@/lib/edge/analytics/contract";
import {
  isEntityExplore,
  type VisitExploreQuery,
} from "@/lib/edge/analytics/contract/operations/explore";
import {
  matchesPrivateScopedExploreSubject,
  type SemanticSubjectDomain,
} from "@/lib/edge/analytics/engine/semantic/subject";
import { queryEntityExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/entity-explore";
import { queryAuthorizedEventExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-explore";
import { d1FilterSqlHistoryMiddleware } from "@/lib/edge/analytics/providers/d1/internal/filter-sql-history";
import { allOverviewSitesUseRaw } from "@/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries";
import { queryTeamOverviewFromD1 } from "@/lib/edge/analytics/providers/d1/internal/team";
import {
  createPrivateVisitComparisonPlan,
  type PrivateVisitComparisonSide,
  queryAuthorizedVisitExploreFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/visit-explore";
import { readTeamBreakdown } from "@/lib/edge/analytics/providers/d1/operations/team-breakdown";
import { readTeamOverview } from "@/lib/edge/analytics/providers/d1/operations/team-overview";
import { readTeamSites } from "@/lib/edge/analytics/providers/d1/operations/team-sites";
import { readTeamTimeseries } from "@/lib/edge/analytics/providers/d1/operations/team-timeseries";
import type { Env } from "@/lib/edge/types";
interface D1TeamRuntimeBindings {
  readonly env: Env;
  /** Internal targeted Event Canvas proof; never derives from the DTO. */
  readonly privateSharedEventRequest?: Parameters<
    typeof queryAuthorizedEventExploreFromD1
  >[4];
  /** Internal paired-Visit Canvas proof; preserves canonical page/filter planning. */
  readonly privateSharedVisitRequest?: Parameters<
    typeof queryAuthorizedVisitExploreFromD1
  >[4];
  /** Internal authenticated Canvas proof only; never selected by the DTO. */
  readonly privateCurrentVisitViews?: (
    query: VisitExploreQuery,
    execution: EventExploreExecution,
  ) => ReturnType<typeof queryAuthorizedVisitExploreFromD1>;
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
  return buildD1TeamProviderRegistry(options);
}

function buildD1TeamProviderRegistry(
  options: D1TeamRuntimeBindings,
  privateEventProjection?: "site-ranking",
  privateVisitPairSide?: PrivateVisitComparisonSide,
) {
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
        if (options.privateSharedEventRequest && request.source !== "event")
          throw new AnalyticsProviderDomainError({
            kind: "unsupported-operation",
            operation: "explore",
          });
        if (options.privateCurrentVisitViews) {
          if (request.source !== "visit" || privateVisitPairSide)
            throw new AnalyticsProviderDomainError({
              kind: "unsupported-operation",
              operation: "explore",
            });
          // A truly authorized empty scope has no physical statement to meter.
          if (
            request.context.subject.kind === "team" &&
            !request.context.subject.authorizedSiteIds.length
          )
            return queryAuthorizedVisitExploreFromD1(
              options.env,
              request,
              bounded,
            );
          return options.privateCurrentVisitViews(request, bounded);
        }
        if (request.source === "visit")
          return queryAuthorizedVisitExploreFromD1(
            options.env,
            request,
            bounded,
            privateVisitPairSide,
            options.privateSharedVisitRequest,
          );
        if (privateVisitPairSide || options.privateSharedVisitRequest)
          throw new AnalyticsProviderDomainError({
            kind: "unsupported-operation",
            operation: "explore",
          });
        if (isEntityExplore(request)) {
          if (options.privateSharedEventRequest || privateEventProjection)
            throw new AnalyticsProviderDomainError({
              kind: "unsupported-operation",
              operation: "explore",
            });
          return queryEntityExploreFromD1(options.env, request, bounded);
        }
        const result = await queryAuthorizedEventExploreFromD1(
          options.env,
          request,
          bounded,
          privateEventProjection,
          options.privateSharedEventRequest,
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

  if (
    options.privateCurrentVisitViews ||
    options.privateSharedVisitRequest ||
    options.privateSharedEventRequest
  )
    registry.useMiddleware(async (operation, input, next) => {
      if (operation !== "explore")
        throw new AnalyticsProviderDomainError({
          kind: "unsupported-operation",
          operation,
        });
      return next(input);
    });
  registry.useMiddleware(requireTeamExploreDispatch);
  registry.useMiddleware(d1FilterSqlHistoryMiddleware(options.env));
  return registry;
}

export function createD1TeamQueryRuntime(options: D1TeamRuntimeBindings) {
  return createAnalyticsQueryRuntime(createD1TeamProviderRegistry(options));
}

/** A private caller runs each side's existing canonical validation with the
 * same authority/deadline. Only the provider's exact reservations are shared. */
export function executeD1PrivateVisitPair<T extends { readonly ok: boolean }>(
  options: D1TeamRuntimeBindings,
  run: (side: 0 | 1, executor: AnalyticsQueryExecutor) => Promise<T>,
): Promise<[T, T]> {
  const plan = createPrivateVisitComparisonPlan(
    options.privateSharedVisitRequest,
  );
  async function launch(side: 0 | 1) {
    const runtime = createAnalyticsQueryRuntime(
      buildD1TeamProviderRegistry(options, undefined, plan.prepare(side)),
    );
    let ok = false;
    try {
      const result = await run(side, runtime);
      ok = result.ok;
      return result;
    } finally {
      plan.finish(side, ok);
    }
  }
  return Promise.all([launch(0), launch(1)]);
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

/** Staged private-only assembly; application policy owns the closed query. */
export function createD1PrivateEventSiteRankingAdapter(
  options: D1TeamRuntimeBindings,
) {
  const runtime = createAnalyticsQueryRuntime(
    buildD1TeamProviderRegistry(options, "site-ranking"),
  );
  return createPrivateEventSiteRankingExecutor((query, execution) =>
    runtime.execute("explore", query, execution),
  );
}
