import {
  explorePrincipalContext,
  explorePrincipalIdentity,
} from "@/lib/api-v1/analytics/explore";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import {
  createEdgeSiteAnalyticsRuntime,
  createEdgeTeamAnalyticsRuntime,
} from "@/lib/edge/analytics/composition";
import {
  type QueryContext,
  type QueryOperation,
  siteQueryContext,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import {
  analyticsFilterFieldsForPrincipal,
  assertAnalyticsFilterAccess,
} from "@/lib/edge/analytics/contract/filter-access";
import type { SiteId, TeamId } from "@/lib/edge/analytics/contract/types";
import { createSemanticSubjectDomain } from "@/lib/edge/analytics/engine/semantic/subject";
import { assertSitesBelongToTeam } from "@/lib/edge/auth/member-site-access";
import {
  type AnalyticsPrincipal,
  includesSite,
  siteAccess,
} from "@/lib/edge/auth/principal";
import type { Env } from "@/lib/edge/types";

import { isCanvasDomainOperation } from "./canvas-domain";
import { executeCanvasFixed } from "./canvas-fixed";
import {
  canvasExploreExecutor,
  canvasScopedExploreResolver,
  type CanvasScopedExploreSource,
} from "./canvas-host";
import type { CanvasCardReadOptions, DashboardQueryInput } from "./card-data";
import { categoryField } from "./card-data-capabilities";

/** The reports behind fixed cards: aggregates only, no records or details. */
const FIXED_OPERATIONS: ReadonlySet<QueryOperation> = new Set([
  "overview",
  "trend",
  "team-sites",
  "goal-summary",
  "goal-timeseries",
  "funnel-analysis",
  "event-summary",
  "event-trend",
  "event-types",
  "dimension",
  "channels",
  "performance",
  "retention",
  "realtime",
  "revenue-report",
  "revenue-currency-breakdown",
  "attribution-report",
  "session-paths",
]);

/** Fixed cards read as on the dashboard page, under the caller's narrower
 * policy: its sites, its filter fields, and only categories of such fields. */
export function principalCanvasFixedExecutor(
  env: Env,
  resolve: (
    subject: DashboardQueryInput["subject"],
  ) => Promise<AnalyticsPrincipal | null>,
  nowMs: number,
): CanvasCardReadOptions["executeFixed"] {
  return async (query, signal) => {
    const { subject } = query;
    // The online trend is the dashboard page's own extra.
    const { includeOnlineTrend, ...params } = (query.params ?? {}) as Record<
      string,
      unknown
    >;
    const principal = await resolve(subject);
    if (
      !principal?.scopes.includes("analytics:read") ||
      !principal.scopes.includes("analysis:read") ||
      ("kind" in principal && isCanvasDomainOperation(query.type)) ||
      (subject.type === "team"
        ? subject.id !== principal.teamId
        : !includesSite(siteAccess(principal), subject.id) ||
          !(await assertSitesBelongToTeam(env, principal.teamId, [subject.id])))
    )
      throw new Error("capability-denied");
    const actor = {
      kind: "kind" in principal ? ("oauth" as const) : ("apiKey" as const),
      scopes: principal.scopes,
    };
    const fields = analyticsFilterFieldsForPrincipal(actor);
    const filters = parseBindingFilter(query.filter?.expression ?? "");
    if (!filters) throw new Error("invalid_filter");
    try {
      assertAnalyticsFilterAccess(filters, actor);
    } catch {
      throw new Error("capability-denied");
    }
    if (
      query.type === "breakdown" &&
      !fields.has(categoryField(String(params.dimension)))
    )
      throw new Error("capability-denied");
    const base: QueryContext =
      subject.type === "team"
        ? teamQueryContext(subject.id, "api-v1", principal.siteIds)
        : siteQueryContext(subject.id, "api-v1");
    const context: QueryContext = {
      ...base,
      policy: {
        ...base.policy,
        revision: base.policy.revision + ":principal-canvas-fixed-v1",
        allowedOperations: FIXED_OPERATIONS,
        allowedFilters: fields,
        allowedDetails: new Set(),
      },
    };
    return executeCanvasFixed(
      env,
      context,
      includeOnlineTrend === undefined ? query : { ...query, params },
      { signal, nowMs },
    );
  };
}

/** The current transport grant or key authorizes the query, never saved config. */
export function principalCanvasExploreExecutor(
  env: Env,
  resolve: (siteId: string) => Promise<AnalyticsPrincipal | null>,
  nowMs: number,
) {
  return canvasExploreExecutor(async (siteId) => {
    const principal = await resolve(siteId);
    if (
      !principal ||
      !principal.scopes.includes("analytics:read") ||
      !(await assertSitesBelongToTeam(env, principal.teamId, [siteId]))
    )
      return null;
    const trusted = explorePrincipalContext(principal, siteId);
    if (!trusted.ok) return null;
    return {
      context: trusted.context,
      identity: explorePrincipalIdentity(principal),
      executor: createEdgeSiteAnalyticsRuntime({ env, siteId }),
      secrets: env,
    };
  }, nowMs);
}

/** Use the scoped Canvas executor with the caller's narrower Explore policy. */
export function principalCanvasScopedExploreResolver(
  env: Env,
  resolve: (
    source: CanvasScopedExploreSource,
  ) => Promise<AnalyticsPrincipal | null>,
  nowMs: number,
) {
  return canvasScopedExploreResolver(async (source) => {
    const principal = await resolve(source);
    if (!principal || !principal.scopes.includes("analytics:read")) return null;
    const teamId = principal.teamId as TeamId;
    const siteIds = source.type === "team" ? principal.siteIds : source.siteIds;
    if (
      (source.type === "team" && source.teamId !== teamId) ||
      (source.type === "sites" &&
        (new Set(siteIds).size < 2 ||
          siteIds.some((id) => !principal.siteIds.includes(id))))
    )
      return null;
    const snapshot = createSemanticSubjectDomain({
      origin: source.type,
      teamId,
      siteIds: siteIds.map((id) => id as SiteId),
    });
    const context = teamQueryContext(
      teamId,
      "private-dashboard",
      snapshot.siteIds,
    );
    const kind = "kind" in principal ? "oauth" : "apiKey";
    const filters = analyticsFilterFieldsForPrincipal(
      { kind, scopes: principal.scopes },
      "explore",
    );
    return {
      snapshot,
      context: {
        ...context,
        policy: {
          ...context.policy,
          revision: context.policy.revision + ":principal-canvas-explore-v1",
          allowedOperations: new Set(["explore"] as const),
          allowedFilters: filters,
          allowedDetails:
            kind === "oauth"
              ? new Set<"event.payload">(
                  filters.has("event.payload") ? ["event.payload"] : [],
                )
              : context.policy.allowedDetails,
        },
      },
      identity: explorePrincipalIdentity(principal),
      executor: createEdgeTeamAnalyticsRuntime({
        env,
        teamId,
        allowedSiteIds: snapshot.siteIds,
      }),
      secrets: env,
    };
  }, nowMs);
}
