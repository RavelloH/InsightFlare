import type { AnalyticsResult } from "@/lib/edge/analytics/contract";
import { validateTypedQueryFilters } from "@/lib/edge/analytics/contract/filter-validation";
import { EMPTY_FILTER_DOCUMENT } from "@/lib/edge/analytics/contract/helpers";
import type { EventExploreQuery } from "@/lib/edge/analytics/contract/operations/events";
import type {
  ExploreQuery,
  ExploreResult,
} from "@/lib/edge/analytics/contract/operations/explore";
import {
  matchesPrivateObservedHistogramSubject,
  matchesPrivateScopedExploreSubject,
  matchesScopedApiExploreSubject,
} from "@/lib/edge/analytics/contract/policy";
import type {
  AnalyticsDomainError,
  ObservedFactReadPurpose,
  ObservedFactReadScope,
  QueryContext,
  QueryInput,
  QueryOperation,
  SemanticSubjectDomain,
} from "@/lib/edge/analytics/contract/types";
import {
  analyzeFilterDocument,
  filterDocumentUsesAdvancedExpressions,
  FilterValidationError,
} from "@/lib/filter-contract";
import { analyticsFilterRegistry } from "@/lib/filter-contract/filter-registry";
import { assertFilterAudience } from "@/lib/filter-contract/filters";

import { AnalyticsProviderDomainError } from "./errors";
import type { EventExploreExecution } from "./event-explore-policy";
import { planQueryOperation } from "./planner";
import type { TypedQueryProviderMiddleware } from "./provider-registry";
export { validateTypedQueryFilters };
function invalidFilterError(
  input: QueryInput,
  operation: QueryOperation,
): AnalyticsDomainError | null {
  const filters = input.filters ?? EMPTY_FILTER_DOCUMENT;
  try {
    assertFilterAudience(
      filters,
      analyticsFilterRegistry,
      input.context.policy.audience,
      input.context.policy.allowedFilters,
    );
  } catch {
    return {
      kind: "invalid-input",
      issues: [{ path: "filters", code: "invalid_or_unauthorized_filter" }],
    };
  }
  try {
    analyzeFilterDocument(filters, analyticsFilterRegistry);
    const unsupported = unsupportedFilterForOperation(operation, filters);
    if (unsupported) return unsupported;
    return null;
  } catch (error) {
    return {
      kind: "invalid-input",
      issues: [
        {
          path: "filters",
          code:
            error instanceof FilterValidationError
              ? error.code
              : "invalid_or_unauthorized_filter",
        },
      ],
    };
  }
}

function unsupportedFilterForOperation(
  operation: QueryOperation,
  filters: NonNullable<QueryInput["filters"]>,
): AnalyticsDomainError | null {
  if (!filterDocumentUsesAdvancedExpressions(filters)) return null;
  // Realtime snapshots are bounded and cannot provide complete selector or
  // relation semantics. Persisted Goal/Funnel step predicates intentionally
  // remain observation-only in Filter v1.
  const forbidden =
    operation === "realtime" ||
    operation === "funnel-analysis" ||
    operation === "goal-summary" ||
    operation === "goal-timeseries";
  return forbidden
    ? {
        kind: "invalid-input",
        issues: [
          {
            path: "filters",
            code: "filter_expression_unsupported_for_operation",
          },
        ],
      }
    : null;
}
export function validateTypedQueryInput(
  operation: QueryOperation,
  input: QueryInput,
): AnalyticsDomainError | null {
  const operationError = planQueryOperation(operation, input.context);
  if (operationError) return operationError;

  const filterAudienceError = invalidFilterError(input, operation);
  if (filterAudienceError) return filterAudienceError;

  return validateTypedQueryFilters(input.context, input.filters);
}

/** Project only a verified subject and range cap into the storage contract.
 * This admission is never a DTO: its frozen fields are non-enumerable and
 * the purpose brand only exists at this issuing boundary. */
export function requireObservedFactReadScope<
  Purpose extends ObservedFactReadPurpose,
>(
  purpose: Purpose,
  context: QueryContext,
  subject: SemanticSubjectDomain,
): ObservedFactReadScope<Purpose> {
  const { teamId } = subject;
  const authorized =
    purpose === "private-facts"
      ? matchesPrivateScopedExploreSubject(context, subject) &&
        context.policy.allowedOperations.has("explore")
      : purpose === "private-histogram" ||
          purpose === "private-page-event-cohort"
        ? matchesPrivateObservedHistogramSubject(context, subject)
        : (purpose === "api-histogram" ||
            purpose === "api-page-event-cohort") &&
          matchesScopedApiExploreSubject(context, subject);
  if (!teamId || !authorized)
    throw new AnalyticsProviderDomainError({
      kind: "not-found",
      resource: "site",
    });
  return Object.freeze(
    Object.defineProperties(
      {},
      {
        subject: {
          value: Object.freeze({
            origin: subject.origin,
            teamId,
            siteIds: Object.freeze([...subject.siteIds]),
          }),
        },
        maxRangeMs: { value: context.policy.limits.maxRangeMs ?? Infinity },
      },
    ),
  ) as ObservedFactReadScope<Purpose>;
}

/** Generic legacy team Explore and the separately admitted scoped API are
 * different paths. Storage composition installs this application check. */
export const requireTeamExploreDispatch: TypedQueryProviderMiddleware = async (
  operation,
  input,
  next,
) => {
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
};

type PrivateEventSiteRankingQuery = Pick<
  EventExploreQuery,
  "context" | "time" | "eventTargets" | "page"
> & {
  readonly snapshot: SemanticSubjectDomain;
  readonly authorizationFingerprint: string;
};

/** Keep the staged private site ranking's admission and closed intent in
 * the application; the supplied dispatcher only executes the agreed shape. */
export function createPrivateEventSiteRankingExecutor(
  execute: (
    query: ExploreQuery,
    execution: EventExploreExecution,
  ) => Promise<AnalyticsResult<ExploreResult>>,
) {
  return async (
    {
      context,
      snapshot,
      authorizationFingerprint,
      time,
      eventTargets,
      page,
    }: PrivateEventSiteRankingQuery,
    { signal, deadlineMs, now }: EventExploreExecution = {},
  ): Promise<AnalyticsResult<ExploreResult>> => {
    if (
      !authorizationFingerprint ||
      !matchesPrivateScopedExploreSubject(context, snapshot) ||
      !context.policy.allowedOperations.has("explore")
    )
      return {
        ok: false,
        error: { kind: "capability-denied", capability: "explore" },
      };
    return execute(
      {
        source: "event",
        grain: "event",
        scopePreference: "event",
        measures: [{ id: "events", operation: "count", entity: "event" }],
        dimensions: [],
        sort: { id: "events", direction: "desc" },
        context,
        time,
        authorizationFingerprint,
        eventTargets,
        page,
      },
      { signal, deadlineMs, now },
    );
  };
}
