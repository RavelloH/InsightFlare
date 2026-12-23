import { createApiV1SiteQueryContext } from "@/lib/api-v1/analytics/query-context";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import { readBoundedJson } from "@/lib/api-v1/application/request-budget";
import {
  SCOPED_EXPLORE_CAPABILITIES,
  scopedExploreEventTarget,
  type ScopedExploreRequest,
  ScopedExploreRequestSchema,
  type ScopedPageObservations,
  type SiteExploreQueryDto,
} from "@/lib/api-v1/contract/dto/explore";
import {
  type ApiV1ErrorCode,
  type ApiV1ErrorIssue,
  apiV1ErrorRegistry,
  fromAnalyticsDomainError,
  fromInputIssues,
  fromRequestBodyError,
  fromZodIssues,
} from "@/lib/api-v1/contract/errors";
import type { ScopedExploreResponse } from "@/lib/api-v1/contract/wire";
import {
  jsonError,
  jsonSuccess,
  methodNotAllowed,
} from "@/lib/api-v1/contract/wire-helpers";
import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  EVENT_EXPLORE_DEADLINE_MS,
  exploreProjectionDenied,
  guardEventExploreExecution,
} from "@/lib/edge/analytics/application/event-explore-policy";
import {
  analyticsPageSnapshot,
  wrapAnalyticsPage,
} from "@/lib/edge/analytics/application/page-snapshot";
import type { createPrivateEventSiteRankingExecutor } from "@/lib/edge/analytics/application/query-validation";
import {
  createEdgeSiteAnalyticsRuntime,
  createEdgeTeamAnalyticsRuntime,
  inspectRawVisitScalar,
  prepareScopedApiEventCount,
  prepareScopedApiEventHourly,
  prepareScopedApiEventSiteRanking,
  prepareScopedApiObservedHistogram,
  prepareScopedApiPageEventConversion,
  prepareScopedApiVisitHourly,
  prepareScopedApiVisitSiteRanking,
} from "@/lib/edge/analytics/composition/edge-runtime";
import type { AnalyticsQueryExecutor } from "@/lib/edge/analytics/composition/query-runtime";
import {
  type AnalyticsDomainError,
  analyticsFilterRegistry,
  type AnalyticsResult,
  createQueryTime,
  EMPTY_FILTER_DOCUMENT,
  type FilterDocument,
  filterFingerprint,
  type QueryContext,
  type SiteId,
  siteQueryContext,
  type TeamId,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import { analyticsFilterFieldsForPrincipal } from "@/lib/edge/analytics/contract/filter-access";
import {
  canRankScopedSites,
  entityExploreScope,
  type ExploreEventQuery,
  type ExploreQuery,
  type ExploreResult,
  isEntityExplore,
  isTargetedEventCount,
  normalizeExploreEventTarget,
  SCOPED_EVENT_HOUR,
  type VisitExploreQuery,
} from "@/lib/edge/analytics/contract/operations/explore";
import {
  type ExploreFactBrush,
  validExploreFactBrush,
} from "@/lib/edge/analytics/contract/operations/explore-fact-brush";
import {
  createSemanticSubjectDomain,
  matchesPrivateScopedExploreSubject as matchesPrivateVisitExploreSubject,
  semanticSubjectAuthorizationKey,
  type SemanticSubjectDomain,
} from "@/lib/edge/analytics/engine/semantic/subject";
import { semanticTemporalDomainsFromQueryTime } from "@/lib/edge/analytics/engine/semantic/time";
import { type AnalyticsPrincipal, siteAccess } from "@/lib/edge/auth/principal";
import type { Env } from "@/lib/edge/types";
import {
  FILTER_DOCUMENT_VERSION,
  FilterValidationError,
  normalizeFilterDocument,
} from "@/lib/filter-contract/filters";
import { savedFilterScopePreferenceFromDocument } from "@/lib/filter-contract/scope-preference";
import { InvalidCursorError, paginationBinding } from "@/lib/pagination";
import type { SecretSource } from "@/lib/secrets";

/** Use the existing site ACL, and explicitly grant Bounded Explore policy. */
export function explorePrincipalContext(
  principal: AnalyticsPrincipal,
  siteId: string,
) {
  const trusted = createApiV1SiteQueryContext(principal, siteId);
  if (!trusted.ok) return trusted;
  const context = trusted.context;
  const oauth = "kind" in principal && principal.kind === "oauth";
  const filters = analyticsFilterFieldsForPrincipal(
    {
      kind: oauth ? "oauth" : "apiKey",
      scopes: principal.scopes,
    },
    "explore",
  );
  return {
    ok: true as const,
    context: {
      ...context,
      policy: {
        ...context.policy,
        revision: context.policy.revision + ":explore-v1",
        allowedOperations: new Set(["explore"] as const),
        allowedFilters: filters,
        allowedDetails: oauth
          ? new Set<"event.payload">(
              filters.has("event.payload") ? ["event.payload"] : [],
            )
          : context.policy.allowedDetails,
      },
    },
  };
}

export function explorePrincipalIdentity(principal: AnalyticsPrincipal) {
  return [
    "kind" in principal ? principal.kind : "apiKey",
    "kind" in principal ? principal.grantId : principal.keyId,
    "kind" in principal ? principal.userId : null,
    principal.teamId,
    [...principal.siteIds].sort(),
    [...principal.scopes].sort(),
  ];
}

export interface AuthorizedExploreRequest {
  readonly input: SiteExploreQueryDto;
  readonly context: QueryContext;
  /** Server-side identity, including credential/grant, tenant and ACL revision.
   * Each transport re-authorizes the request before supplying this identity. */
  readonly authorizationIdentity: readonly unknown[];
  readonly filters: FilterDocument;
  readonly factBrush?: ExploreFactBrush;
  readonly executor: AnalyticsQueryExecutor;
  readonly secrets: SecretSource;
  readonly nowMs: number;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  readonly now?: () => number;
}

function invalid(path: string, code: string): AnalyticsResult<ExploreResult> {
  return {
    ok: false,
    error: { kind: "invalid-input", issues: [{ path, code }] },
  };
}

/** The common authenticated adapter used by the private UI, HTTP API and MCP.
 * The signed external cursor freezes the evaluation clock, not the database.
 * These bounded queries bypass result caches until their invalidation policy is
 * proven. No caller-provided identity, time snapshot or cache key is trusted.
 */
export function executeAuthorizedExplore(
  options: AuthorizedExploreRequest,
): Promise<AnalyticsResult<ExploreResult>> {
  return executeExplore(options);
}

export { matchesPrivateVisitExploreSubject };

/** Private Canvas may dispatch a bounded Visit query over the exact verified
 * membership. This is a separate entry point; the transport adapter above
 * remains site-only even when called with a team policy. */
export function executePrivateVisitSubjectExplore(
  options: AuthorizedExploreRequest & {
    readonly snapshot: SemanticSubjectDomain;
  },
): Promise<AnalyticsResult<ExploreResult>> {
  return executeExplore(options, {
    snapshot: options.snapshot,
    source: "visit",
  });
}

/** Session and Visitor rows over the exact verified membership. */
export function executePrivateEntitySubjectExplore(
  options: AuthorizedExploreRequest & {
    readonly snapshot: SemanticSubjectDomain;
  },
): Promise<AnalyticsResult<ExploreResult>> {
  return executeExplore(options, {
    snapshot: options.snapshot,
    source: options.input.source === "session" ? "session" : "visitor",
  });
}

export type PrivateEventRankingExecutor = ReturnType<
  typeof createPrivateEventSiteRankingExecutor
>;

/** The private Canvas may dispatch an Event query over the exact verified
 * membership. Site REST/MCP continue to use the site adapter. */
export function executePrivateEventSubjectExplore(
  options: AuthorizedExploreRequest & {
    readonly snapshot: SemanticSubjectDomain;
    readonly rank?: PrivateEventRankingExecutor;
  },
): Promise<AnalyticsResult<ExploreResult>> {
  return executeExplore(options, {
    snapshot: options.snapshot,
    source: "event",
    rank: options.rank,
  });
}

async function executeExplore(
  options: AuthorizedExploreRequest,
  privateSubject?: {
    readonly snapshot: SemanticSubjectDomain;
    readonly source: ExploreQuery["source"];
    readonly rank?: PrivateEventRankingExecutor;
  },
): Promise<AnalyticsResult<ExploreResult>> {
  const subjectSnapshot = privateSubject?.snapshot;
  const {
    input,
    context,
    filters,
    factBrush,
    executor,
    secrets,
    nowMs,
    signal,
    deadlineMs = (options.now?.() ?? Date.now()) + EVENT_EXPLORE_DEADLINE_MS,
    now,
  } = options;
  try {
    guardEventExploreExecution({ signal, deadlineMs, now });
  } catch (error) {
    if (error instanceof AnalyticsProviderDomainError)
      return { ok: false, error: error.domainError };
    throw error;
  }
  if (signal?.aborted)
    return { ok: false, error: { kind: "request-cancelled" } };
  if (
    !(subjectSnapshot
      ? matchesPrivateVisitExploreSubject(context, subjectSnapshot)
      : context.subject.kind === "site") ||
    !context.policy.allowedOperations.has("explore") ||
    !options.authorizationIdentity.length
  )
    return {
      ok: false,
      error: { kind: "capability-denied", capability: "explore" },
    };
  if (privateSubject && input.source !== privateSubject.source)
    return {
      ok: false,
      error: { kind: "unsupported-operation", operation: "explore" },
    };
  if (
    factBrush &&
    (context.policy.audience !== "private-dashboard" ||
      input.source !== factBrush.source ||
      !validExploreFactBrush(factBrush))
  )
    return invalid("filter", "invalid_fact_brush");
  // The closed site ranking has no filter, comparison or paging surface.
  if (privateSubject?.rank && input.source === "event") {
    if (
      !isTargetedEventCount(input) ||
      input.comparison ||
      input.page?.cursor ||
      !canRankScopedSites(privateSubject.snapshot.siteIds.length) ||
      input.eventTargets?.length !== 1 ||
      input.measures[0]?.id !== "events"
    )
      return invalid("source", "unsupported_private_event_site_ranking");
    const declaredScope = savedFilterScopePreferenceFromDocument(filters);
    if (
      factBrush ||
      input.filter ||
      filters.root ||
      (input.scope && input.scope !== "auto" && input.scope !== "event") ||
      (declaredScope && declaredScope !== "auto" && declaredScope !== "event")
    )
      return invalid("filter", "private_event_count_unfiltered_only");
  }
  const denied = exploreProjectionDenied(context, input);
  if (denied)
    return {
      ok: false,
      error: { kind: "capability-denied", capability: denied },
    };
  const authorizationFingerprint = await paginationBinding([
    "explore-authority-v1",
    context.subject,
    context.policy.audience,
    context.policy.revision,
    [...context.policy.allowedOperations].sort(),
    [...context.policy.allowedFilters].sort(),
    [...context.policy.allowedDetails].sort(),
    options.authorizationIdentity,
    ...(subjectSnapshot ? [subjectSnapshot] : []),
  ]);
  const {
    timeRange,
    filter: _filter,
    scope,
    page,
    comparison,
    ...params
  } = input;
  const normalizedTargets =
    params.source === "event"
      ? params.eventTargets?.map(normalizeExploreEventTarget)
      : undefined;
  if (normalizedTargets?.some((target) => target === null))
    return invalid("eventTargets", "invalid_event_target");
  const canonicalParams =
    params.source === "event"
      ? {
          ...params,
          eventTargets: normalizedTargets?.filter((target) => target !== null),
        }
      : params;
  const identity = [
    authorizationFingerprint,
    canonicalParams,
    scope,
    comparison,
    page?.limit ?? 50,
    filterFingerprint(filters, analyticsFilterRegistry),
    savedFilterScopePreferenceFromDocument(filters),
    ...(factBrush ? [factBrush] : []),
  ];
  try {
    const snapshot = await analyticsPageSnapshot(
      secrets,
      timeRange,
      nowMs,
      page?.cursor,
      identity,
      "explore-page-v1",
      true,
    );
    const resolved = resolveApiV1TimeRange(timeRange, snapshot.capturedAtMs);
    if (!resolved) return invalid("timeRange", "invalid_time_range");
    const reference = comparison
      ? resolveApiV1TimeRange(
          { kind: "absolute", ...comparison.referenceTimeRange },
          snapshot.capturedAtMs,
        )
      : undefined;
    if (comparison && !reference)
      return invalid("comparison.referenceTimeRange", "invalid_time_range");
    const time = createQueryTime(
      Date.parse(resolved.from),
      Date.parse(resolved.to),
      resolved.timeZone,
      snapshot.capturedAtMs,
    );
    // The query service reconciles this with the filter's own saved scope.
    const requestedScope = scope ?? "auto";
    const savedScope =
      savedFilterScopePreferenceFromDocument(filters) ?? "auto";
    if (
      requestedScope !== "auto" &&
      savedScope !== "auto" &&
      requestedScope !== savedScope
    )
      return invalid("scope", "scope_conflict");
    // A row is a whole Session or Visitor, so conditions must select those.
    const scopePreference = isEntityExplore(canonicalParams)
      ? entityExploreScope(
          canonicalParams.source,
          !filters.root
            ? "auto"
            : requestedScope === "auto"
              ? savedScope
              : requestedScope,
        )
      : requestedScope;
    if (!scopePreference) return invalid("scope", "scope_narrower_than_rows");
    const query: ExploreQuery = {
      ...canonicalParams,
      context,
      authorizationFingerprint,
      // Its saved scope would otherwise conflict with the one rows need.
      filters:
        isEntityExplore(canonicalParams) && !filters.root
          ? EMPTY_FILTER_DOCUMENT
          : filters,
      ...(factBrush ? { factBrush } : {}),
      scopePreference,
      time,
      page: { limit: page?.limit ?? 50, cursor: snapshot.cursor },
      ...(reference
        ? {
            comparison: {
              referenceTime: createQueryTime(
                Date.parse(reference.from),
                Date.parse(reference.to),
                reference.timeZone,
                snapshot.capturedAtMs,
              ),
            },
          }
        : {}),
    };
    guardEventExploreExecution({ signal, deadlineMs, now });
    const execution = {
      signal,
      deadlineMs,
      now,
      capturedAtMs: snapshot.capturedAtMs,
    };
    const result =
      privateSubject?.rank && query.source === "event"
        ? await privateSubject.rank(
            {
              snapshot: privateSubject.snapshot,
              context,
              time,
              authorizationFingerprint,
              eventTargets: query.eventTargets,
              page: { limit: 50 },
            },
            execution,
          )
        : await executor.execute("explore", query, execution);
    guardEventExploreExecution({ signal, deadlineMs, now });
    return result.ok
      ? { ...result, data: await wrapAnalyticsPage(result.data, snapshot) }
      : result;
  } catch (error) {
    if (signal?.aborted)
      return { ok: false, error: { kind: "request-cancelled" } };
    if (error instanceof AnalyticsProviderDomainError)
      return { ok: false, error: error.domainError };
    if (error instanceof InvalidCursorError)
      return {
        ok: false,
        error: { kind: "invalid-cursor", cursorKind: error.cursorKind },
      };
    throw error;
  }
}

type ScopedExploreFailure = {
  readonly ok: false;
  readonly code: ApiV1ErrorCode;
  readonly issues?: readonly ApiV1ErrorIssue[];
};
type ScopedExploreResult =
  | ScopedExploreFailure
  | { readonly ok: true; readonly data: ScopedExploreResponse };
type ScopedExploreExecution = {
  readonly signal?: AbortSignal;
  readonly capturedAtMs: number;
  readonly deadlineMs: number;
};

type ScopedExplorePrepared = Omit<
  Extract<ScopedExploreResponse, { mode: "validate" }>,
  "mode" | "valid"
>;

type ScopedExploreScalar = Omit<
  Extract<ScopedExploreResponse, { mode: "execute"; value: number | null }>,
  "mode" | "value"
>;

function scopedScalarResult(
  prepared: ScopedExploreScalar,
  value: number | null,
): ScopedExploreResult {
  return { ok: true, data: { ...prepared, mode: "execute", value } };
}

async function completeScopedExplore(
  mode: Exclude<ScopedExploreRequest["mode"], "discover">,
  prepared: ScopedExplorePrepared,
  plannedFactStatements: number,
  read: () => Promise<ScopedExploreResult>,
): Promise<ScopedExploreResult> {
  if (mode === "validate")
    return { ok: true, data: { ...prepared, mode, valid: true } };
  if (mode === "explain")
    return {
      ok: true,
      data: {
        ...prepared,
        mode,
        plannedFactStatements,
        checksFactVolumeAtExecution: true,
      },
    };
  return read();
}

function scopedExploreFailure(
  error: AnalyticsDomainError,
): ScopedExploreFailure {
  switch (error.kind) {
    case "request-cancelled":
      return { ok: false, code: "request_cancelled" };
    case "deadline-exceeded":
      return { ok: false, code: "deadline_exceeded" };
    case "query-cost-exceeded":
      return {
        ok: false,
        code: "query_too_expensive",
        issues: fromInputIssues([
          {
            path: "query.timeRange",
            code: "query_too_expensive",
            message: "Try a shorter window or fewer sites.",
          },
        ]),
      };
    default: {
      const wire = fromAnalyticsDomainError(error);
      return { ok: false, code: wire.code, issues: wire.issues };
    }
  }
}

function scopedExploreAccess(principal: AnalyticsPrincipal) {
  if (
    !principal.scopes.includes("analytics:read") ||
    (!("kind" in principal) && (principal.status ?? "active") !== "active")
  )
    return { kind: "missing-scope" } as const;
  return siteAccess(principal);
}

/** Reuse the registry and filter contract, but construct and accept only
 * this explicit Page condition; never parse a general scoped Explore DSL. */
function normalizeScopedPageObservations(
  selection: ScopedPageObservations,
): ScopedPageObservations | null {
  try {
    const { root } = normalizeFilterDocument(
      {
        version: FILTER_DOCUMENT_VERSION,
        root: {
          kind: "condition",
          target: { kind: "field", field: selection.field },
          operator: selection.operator,
          value: selection.value,
        },
      },
      analyticsFilterRegistry,
    );
    return root?.kind === "condition" &&
      root.target.kind === "field" &&
      root.target.field === "page.path" &&
      root.operator === "eq" &&
      typeof root.value === "string"
      ? { field: "page.path", operator: root.operator, value: root.value }
      : null;
  } catch (error) {
    if (error instanceof FilterValidationError) return null;
    throw error;
  }
}

/** Resolve the live tenant directory through the existing authorized-team
 * resolver. Explicit selections are all-or-nothing; a key wildcard is
 * interpreted only by siteAccess, never from an empty resolved array. */
export async function runScopedExplore(
  env: Env,
  principal: AnalyticsPrincipal,
  input: ScopedExploreRequest,
  execution: ScopedExploreExecution,
): Promise<ScopedExploreResult> {
  const access = scopedExploreAccess(principal);
  if (access.kind === "missing-scope")
    return { ok: false, code: "missing_scope" };
  if (access.kind === "none") return { ok: false, code: "resource_not_found" };

  const { subject, mode } = input;
  const allowed = access.kind === "restricted" ? access.ids : undefined;
  const directory = createEdgeTeamAnalyticsRuntime({
    env,
    teamId: principal.teamId,
    allowedSiteIds: allowed,
  });
  try {
    guardEventExploreExecution(execution);
    const authorized = new Set(await directory.readAuthorizedSiteIds());
    guardEventExploreExecution(execution);
    const requested =
      subject.type === "team"
        ? [...authorized]
        : subject.type === "site"
          ? [subject.siteId]
          : subject.siteIds;
    if (requested.some((id) => !authorized.has(id)))
      return { ok: false, code: "resource_not_found" };
    const snapshot = createSemanticSubjectDomain({
      origin: subject.type,
      teamId: principal.teamId as TeamId,
      // The live authorized directory has verified every requested site.
      siteIds: requested.map((id) => id as SiteId),
    });
    const canRankSites = canRankScopedSites(snapshot.siteIds.length);
    if (mode === "discover")
      return {
        ok: true,
        data: {
          mode,
          subjectType: snapshot.origin,
          capabilities: Object.values(SCOPED_EXPLORE_CAPABILITIES).filter(
            (capability) => capability.shape !== "ranking" || canRankSites,
          ),
        },
      };

    const ranking =
      input.query.capability === "visit.views_by_site" ||
      input.query.capability === "event.count_by_site";
    const hourly =
      input.query.capability === "visit.views_by_hour" ||
      input.query.capability === "event.count_by_hour";
    const histogram =
      input.query.capability === "session.observed_views_histogram" ||
      input.query.capability === "visitor.observed_sessions_histogram";
    const selectedObservations =
      "pageObservations" in input.query
        ? input.query.pageObservations
        : undefined;
    const pageObservations =
      selectedObservations === undefined
        ? undefined
        : histogram
          ? normalizeScopedPageObservations(selectedObservations)
          : null;
    if (pageObservations === null)
      return {
        ok: false,
        code: "validation_failed",
        issues: fromInputIssues([
          {
            path: "query.pageObservations",
            code: "invalid_page_observation_predicate",
            message:
              "Use one case-sensitive page.path equality on an observed histogram.",
          },
        ]),
      };
    const observationScope = pageObservations
      ? { observationScope: "matching-report-pages" as const }
      : {};
    if (ranking && !canRankSites) {
      const empty = snapshot.siteIds.length === 0;
      const code = empty ? "validation_failed" : "query_too_expensive";
      return {
        ok: false,
        code,
        issues: fromInputIssues([
          {
            path: "subject",
            code,
            message: empty
              ? "Choose a subject with at least one authorized site for ranking."
              : "Choose a site or no more than 50 authorized sites for a complete ranking.",
          },
        ]),
      };
    }
    const resolved = resolveApiV1TimeRange(
      input.query.timeRange,
      execution.capturedAtMs,
    );
    if (!resolved)
      return {
        ok: false,
        code: "validation_failed",
        issues: fromInputIssues([
          {
            path: "query.timeRange",
            code: "invalid_time_range",
            message:
              "Use a valid time zone and a range whose end is after its start.",
          },
        ]),
      };
    const time = createQueryTime(
      Date.parse(resolved.from),
      Date.parse(resolved.to),
      resolved.timeZone,
      execution.capturedAtMs,
    );
    const initialContext =
      subject.type === "site" &&
      !ranking &&
      !hourly &&
      !histogram &&
      input.query.capability !== "event.count" &&
      input.query.capability !== "visitor.page_event_conversion"
        ? siteQueryContext(subject.siteId, "api-v1")
        : teamQueryContext(principal.teamId, "api-v1", snapshot.siteIds);
    const context: QueryContext = {
      ...initialContext,
      policy: {
        ...initialContext.policy,
        revision: initialContext.policy.revision + ":subject-explore-scalar-v1",
        allowedOperations: new Set(["explore"]),
        allowedDimensions: new Set(),
        allowedFilters: new Set(),
        allowedDetails: new Set(),
      },
    };
    const window = { subjectType: snapshot.origin, timeRange: resolved };
    const scopedAuthorization = () =>
      paginationBinding(
        semanticSubjectAuthorizationKey(
          snapshot,
          context.policy,
          explorePrincipalIdentity(principal),
        ),
      );
    if (
      input.query.capability === "event.count" ||
      input.query.capability === "event.count_by_hour" ||
      input.query.capability === "event.count_by_site" ||
      input.query.capability === "visitor.page_event_conversion"
    ) {
      const eventKey = input.query.eventKey;
      const target = scopedExploreEventTarget(eventKey);
      if (target === null)
        return {
          ok: false,
          code: "validation_failed",
          issues: fromInputIssues([
            {
              path: "query.eventKey",
              code: "invalid_event_key",
              message: "Use one custom:<name> or system:<registered name> key.",
            },
          ]),
        };
      if (input.query.capability === "visitor.page_event_conversion") {
        const prepared = {
          ...window,
          capability: SCOPED_EXPLORE_CAPABILITIES[input.query.capability],
          eventKey,
        };
        const plan = prepareScopedApiPageEventConversion(
          env,
          snapshot,
          context,
          semanticTemporalDomainsFromQueryTime(time),
          execution,
          target,
        );
        if (mode !== "execute") await plan.validateTarget();
        return await completeScopedExplore(
          mode,
          prepared,
          plan.plannedFactStatements,
          async () => ({
            ok: true,
            data: { ...prepared, mode: "execute", ...(await plan.execute()) },
          }),
        );
      }
      const authorizationFingerprint = await scopedAuthorization();
      const eventQuery: ExploreEventQuery = {
        source: "event",
        grain: "event",
        eventTargets: [target],
        measures: [{ id: "events", operation: "count", entity: "event" }],
        dimensions: [],
        filters: EMPTY_FILTER_DOCUMENT,
        scopePreference: "event",
        authorizationFingerprint,
        context,
        time,
      };
      if (input.query.capability === "event.count_by_hour") {
        const plan = prepareScopedApiEventHourly(
          env,
          snapshot,
          { ...eventQuery, ...SCOPED_EVENT_HOUR },
          execution,
        );
        if (mode !== "execute") await plan.validateTarget();
        const prepared = {
          ...window,
          eventKey,
          capability: SCOPED_EXPLORE_CAPABILITIES["event.count_by_hour"],
          possibleBuckets: plan.possibleBuckets,
        };
        return await completeScopedExplore(
          mode,
          prepared,
          plan.plannedFactStatements,
          async () => ({
            ok: true,
            data: { ...prepared, mode: "execute", rows: await plan.execute() },
          }),
        );
      }
      if (input.query.capability === "event.count_by_site") {
        const prepared = {
          ...window,
          capability: SCOPED_EXPLORE_CAPABILITIES["event.count_by_site"],
          eventKey,
        };
        const planned = prepareScopedApiEventSiteRanking(
          env,
          snapshot,
          eventQuery,
          execution,
        );
        return await completeScopedExplore(
          mode,
          prepared,
          planned.plannedFactStatements,
          async () => ({
            ok: true,
            data: {
              ...prepared,
              mode: "execute",
              rows: await planned.execute(),
            },
          }),
        );
      }
      const planned = prepareScopedApiEventCount(
        env,
        snapshot,
        eventQuery,
        execution,
      );
      const prepared = {
        ...window,
        capability: SCOPED_EXPLORE_CAPABILITIES["event.count"],
        eventKey,
      };
      return await completeScopedExplore(
        mode,
        prepared,
        planned.plannedFactStatements,
        async () => scopedScalarResult(prepared, await planned.execute()),
      );
    }
    if (input.query.capability === "session.observed_views_histogram") {
      const prepared = {
        ...window,
        ...observationScope,
        capability:
          SCOPED_EXPLORE_CAPABILITIES["session.observed_views_histogram"],
      };
      const plan = prepareScopedApiObservedHistogram(
        "session",
        env,
        snapshot,
        context,
        semanticTemporalDomainsFromQueryTime(time),
        execution,
        pageObservations,
      );
      return await completeScopedExplore(
        mode,
        prepared,
        plan.plannedFactStatements,
        async () => {
          const { observedCount, ...histogram } = await plan.execute();
          const result =
            histogram.status === "empty"
              ? { ...histogram, observedSessionCount: 0 as const }
              : { ...histogram, observedSessionCount: observedCount };
          return {
            ok: true,
            data: { ...prepared, mode: "execute", ...result },
          };
        },
      );
    }
    if (input.query.capability === "visitor.observed_sessions_histogram") {
      const prepared = {
        ...window,
        ...observationScope,
        capability:
          SCOPED_EXPLORE_CAPABILITIES["visitor.observed_sessions_histogram"],
      };
      const plan = prepareScopedApiObservedHistogram(
        "visitor",
        env,
        snapshot,
        context,
        semanticTemporalDomainsFromQueryTime(time),
        execution,
        pageObservations,
      );
      return await completeScopedExplore(
        mode,
        prepared,
        plan.plannedFactStatements,
        async () => {
          const { observedCount, ...histogram } = await plan.execute();
          const result =
            histogram.status === "empty"
              ? { ...histogram, observedVisitorCount: 0 as const }
              : { ...histogram, observedVisitorCount: observedCount };
          return {
            ok: true,
            data: { ...prepared, mode: "execute", ...result },
          };
        },
      );
    }
    if (input.query.capability === "visit.views_by_hour") {
      const authorizationFingerprint = await scopedAuthorization();
      const planned = prepareScopedApiVisitHourly(
        env,
        snapshot,
        {
          source: "visit",
          grain: "visit",
          measures: [{ id: "views", operation: "metric", metric: "views" }],
          dimensions: [
            { id: "hour", field: { kind: "visit", field: "visitedAt" } },
          ],
          interval: "hour",
          filters: EMPTY_FILTER_DOCUMENT,
          scopePreference: "auto",
          authorizationFingerprint,
          context,
          time,
        },
        execution,
      );
      const prepared = {
        ...window,
        capability: SCOPED_EXPLORE_CAPABILITIES["visit.views_by_hour"],
        possibleBuckets: planned.possibleBuckets,
      };
      return await completeScopedExplore(
        mode,
        prepared,
        planned.plannedFactStatements,
        async () => ({
          ok: true,
          data: { ...prepared, mode: "execute", rows: await planned.execute() },
        }),
      );
    }
    if (input.query.capability === "visit.views_by_site") {
      const authorizationFingerprint = await scopedAuthorization();
      const prepared = {
        ...window,
        capability: SCOPED_EXPLORE_CAPABILITIES["visit.views_by_site"],
      };
      const planned = prepareScopedApiVisitSiteRanking(
        env,
        snapshot,
        {
          source: "visit",
          grain: "visit",
          measures: [{ id: "views", operation: "metric", metric: "views" }],
          dimensions: [{ id: "site", field: { kind: "visit", field: "site" } }],
          sort: { id: "views", direction: "desc" },
          filters: EMPTY_FILTER_DOCUMENT,
          scopePreference: "auto",
          authorizationFingerprint,
          context,
          time,
        },
        execution,
      );
      return await completeScopedExplore(
        mode,
        prepared,
        planned.plannedFactStatements,
        async () => ({
          ok: true,
          data: { ...prepared, mode: "execute", rows: await planned.execute() },
        }),
      );
    }

    const capability = SCOPED_EXPLORE_CAPABILITIES[input.query.capability];
    const prepared = { ...window, capability };
    const metric = capability.metric;
    const query: VisitExploreQuery = {
      source: "visit",
      grain: "visit",
      measures: [{ id: metric, operation: "metric", metric }],
      dimensions: [],
      filters: EMPTY_FILTER_DOCUMENT,
      scopePreference: "auto",
      context,
      time,
    };
    const plannedFactStatements = inspectRawVisitScalar(query);
    guardEventExploreExecution(execution);
    return await completeScopedExplore(
      mode,
      prepared,
      plannedFactStatements,
      async () => {
        const runtime =
          subject.type === "site"
            ? createEdgeSiteAnalyticsRuntime({ env, siteId: subject.siteId })
            : createEdgeTeamAnalyticsRuntime({
                env,
                teamId: principal.teamId,
                allowedSiteIds: snapshot.siteIds,
              });
        const result = await runtime.execute("explore", query, execution);
        guardEventExploreExecution(execution);
        if (!result.ok) return scopedExploreFailure(result.error);
        const { rows, pagination } = result.data;
        const value = rows[0]?.measures[metric];
        if (
          result.data.source !== "visit" ||
          result.meta.source !== "raw" ||
          pagination.hasMore ||
          pagination.nextCursor ||
          result.data.comparison ||
          (snapshot.siteIds.length === 0
            ? rows.length !== 0
            : rows.length !== 1 ||
              typeof value !== "number" ||
              !Number.isSafeInteger(value) ||
              value < 0)
        )
          return { ok: false, code: "data_unavailable" };
        return scopedScalarResult(
          prepared,
          typeof value === "number" ? value : null,
        );
      },
    );
  } catch (error) {
    if (execution.signal?.aborted)
      return { ok: false, code: "request_cancelled" };
    if (error instanceof AnalyticsProviderDomainError)
      return scopedExploreFailure(error.domainError);
    return { ok: false, code: "internal_error" };
  }
}

export async function handleScopedExplore(
  request: Request,
  env: Env,
  principal: AnalyticsPrincipal,
  capturedAtMs: number,
): Promise<Response> {
  const fail = (code: ApiV1ErrorCode, issues?: readonly ApiV1ErrorIssue[]) =>
    jsonError(
      code,
      apiV1ErrorRegistry[code].message,
      apiV1ErrorRegistry[code].status,
      undefined,
      request,
      issues,
    );
  if (request.method !== "POST") return methodNotAllowed(request, "POST");
  if (scopedExploreAccess(principal).kind === "missing-scope")
    return fail("missing_scope");
  if (
    request.headers.has("content-encoding") ||
    request.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase() !== "application/json"
  )
    return fail("unsupported_media_type");
  const accept = request.headers.get("accept");
  if (
    accept &&
    !accept
      .split(",")
      .some((part) =>
        ["application/json", "application/*", "*/*"].includes(
          part.split(";", 1)[0]?.trim().toLowerCase() ?? "",
        ),
      )
  )
    return fail("not_acceptable");
  const execution = {
    signal: request.signal,
    capturedAtMs,
    deadlineMs: Date.now() + EVENT_EXPLORE_DEADLINE_MS,
  };
  let body: unknown;
  try {
    body = await readBoundedJson(request);
  } catch (error) {
    if (request.signal.aborted) return fail("request_cancelled");
    const issues = fromRequestBodyError(error);
    return fail(
      issues[0]?.code === "body_too_large"
        ? "payload_too_large"
        : "validation_failed",
      issues,
    );
  }
  const parsed = ScopedExploreRequestSchema.safeParse(body);
  if (!parsed.success)
    return fail("validation_failed", fromZodIssues(parsed.error.issues));
  const result = await runScopedExplore(env, principal, parsed.data, execution);
  return result.ok
    ? jsonSuccess(result.data, { request, includeGeneratedAt: false })
    : fail(result.code, result.issues);
}
