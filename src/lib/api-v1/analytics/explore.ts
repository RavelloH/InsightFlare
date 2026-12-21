import { createApiV1SiteQueryContext } from "@/lib/api-v1/analytics/query-context";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import type { SiteExploreQueryDto } from "@/lib/api-v1/contract/dto/explore";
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
import type { AnalyticsQueryExecutor } from "@/lib/edge/analytics/composition/query-runtime";
import {
  analyticsFilterRegistry,
  type AnalyticsResult,
  createQueryTime,
  type FilterDocument,
  filterFingerprint,
  type QueryContext,
  reconcileFilterScopePreferences,
} from "@/lib/edge/analytics/contract";
import { analyticsFilterFieldsForPrincipal } from "@/lib/edge/analytics/contract/filter-access";
import {
  type ExploreQuery,
  type ExploreResult,
  isTargetedEventCount,
  normalizeExploreEventTarget,
} from "@/lib/edge/analytics/contract/operations/explore";
import {
  type ExploreFactBrush,
  validExploreFactBrush,
} from "@/lib/edge/analytics/contract/operations/explore-fact-brush";
import {
  matchesPrivateScopedExploreSubject as matchesPrivateVisitExploreSubject,
  type SemanticSubjectDomain,
} from "@/lib/edge/analytics/engine/semantic/subject";
import type { AnalyticsPrincipal } from "@/lib/edge/auth/principal";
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

/** Only the private owner Canvas may execute this exact targeted scalar on
 * an already verified subject. Site REST/MCP continue to use the site adapter. */
export function executePrivateEventCountSubjectExplore(
  options: AuthorizedExploreRequest & {
    readonly snapshot: SemanticSubjectDomain;
  },
): Promise<AnalyticsResult<ExploreResult>> {
  return executeExplore(options, {
    snapshot: options.snapshot,
    source: "event",
  });
}

async function executeExplore(
  options: AuthorizedExploreRequest,
  privateSubject?: {
    readonly snapshot: SemanticSubjectDomain;
    readonly source: "visit" | "event";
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
  if (privateSubject?.source === "event" && input.source === "event") {
    if (!isTargetedEventCount(input) || input.comparison || input.page?.cursor)
      return invalid("source", "unsupported_private_event_count");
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
    const query: ExploreQuery = {
      ...canonicalParams,
      context,
      authorizationFingerprint,
      filters,
      ...(factBrush ? { factBrush } : {}),
      scopePreference: reconcileFilterScopePreferences(
        scope ?? "auto",
        savedFilterScopePreferenceFromDocument(filters) ?? "auto",
      ),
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
    const result = await executor.execute("explore", query, {
      signal,
      deadlineMs,
      now,
      capturedAtMs: snapshot.capturedAtMs,
    });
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
