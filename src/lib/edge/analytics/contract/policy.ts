import {
  ANALYTICS_FILTER_REGISTRY_REVISION,
  filterIdsForAudience,
} from "@/lib/filter-contract/filter-registry";

import type {
  AnalyticsDomainError,
  DetailCapability,
  QueryAudience,
  QueryContext,
  QueryLimits,
  QueryOperation,
  QueryPolicy,
  QuerySubject,
  SemanticSubjectDomain,
  SiteId,
  TeamId,
} from "./types";

const DEFAULT_LIMITS: QueryLimits = {
  maxBuckets: 2_000,
  maxCursorBytes: 12_288,
  maxFilterClauses: 96,
  maxLimit: 500,
};

const ALL_OPERATIONS: readonly QueryOperation[] = [
  "overview",
  "trend",
  "team-sites",
  "comparison",
  "comparison-breakdown",
  "dimension",
  "cross-dimension",
  "share-trend",
  "radar",
  "pages",
  "pages-dashboard",
  "referrers",
  "channels",
  "filter-values",
  "geo-points",
  "retention",
  "performance",
  "realtime",
  "event-summary",
  "revenue-report",
  "revenue-breakdown",
  "revenue-currency-breakdown",
  "revenue-distribution",
  "revenue-orders",
  "attribution-report",
  "attribution-paths",
  "session-paths",
  "traffic-patterns",
  "event-trend",
  "event-types",
  "event-type-detail",
  "event-fields",
  "event-field-values",
  "event-context",
  "event-records",
  "event-record-detail",
  "journey-event-detail",
  "visitor-events",
  "visitor-sessions",
  "session-events",
  "visitors",
  "visitor-detail",
  "sessions",
  "session-detail",
  "funnel-analysis",
  "goal-summary",
  "goal-timeseries",
  "team-dashboard",
  "explore",
];

const PUBLIC_OPERATIONS: readonly QueryOperation[] = [
  "overview",
  "trend",
  "dimension",
  "cross-dimension",
  "share-trend",
  "radar",
  "pages",
  "pages-dashboard",
  "referrers",
  "channels",
  "filter-values",
  "geo-points",
  "retention",
  "performance",
  "event-types",
];

const PRIVATE_DETAILS = new Set<DetailCapability>([
  "page.query",
  "page.hash",
  "referrer.url",
  "precise-location",
  "event.payload",
  "event.context",
  "event.breakdowns",
  "event.fields",
  "visitor.trajectory",
  "session.trajectory",
]);

function policy(
  audience: QueryAudience,
  allowedOperations: readonly QueryOperation[],
  allowedDetails: ReadonlySet<DetailCapability>,
): QueryPolicy {
  return {
    revision: `query-contract-v1/${ANALYTICS_FILTER_REGISTRY_REVISION}`,
    audience,
    allowedOperations: new Set(allowedOperations),
    allowedDimensions: new Set(),
    allowedFilters: filterIdsForAudience(audience),
    allowedDetails,
    limits: DEFAULT_LIMITS,
    cursorPagination: true,
  };
}

export function queryPolicyForAudience(audience: QueryAudience): QueryPolicy {
  return audience === "public-share"
    ? policy(audience, PUBLIC_OPERATIONS, new Set())
    : policy(audience, ALL_OPERATIONS, PRIVATE_DETAILS);
}

export function siteQueryContext(
  siteId: string,
  audience: QueryAudience,
): QueryContext {
  return {
    subject: { kind: "site", siteId: siteId as SiteId },
    policy: queryPolicyForAudience(audience),
  };
}

export function teamQueryContext(
  teamId: string,
  audience: QueryAudience,
  authorizedSiteIds: readonly string[] = [],
): QueryContext {
  return {
    subject: {
      kind: "team",
      teamId: teamId as TeamId,
      authorizedSiteIds: authorizedSiteIds as readonly SiteId[],
    },
    policy: queryPolicyForAudience(audience),
  };
}

export function assertOperationAllowed(
  context: QueryContext,
  operation: QueryOperation,
): AnalyticsDomainError | null {
  return context.policy.allowedOperations.has(operation)
    ? null
    : { kind: "capability-denied", capability: operation };
}

export function assertDetailAllowed(
  context: QueryContext,
  detail: DetailCapability,
): AnalyticsDomainError | null {
  return context.policy.allowedDetails.has(detail)
    ? null
    : { kind: "capability-denied", capability: detail };
}

export function isCanonicalSemanticSubjectDomain(
  subject: SemanticSubjectDomain,
): boolean {
  if (subject.origin === "site" && subject.siteIds.length !== 1) return false;
  if (subject.origin === "sites" && subject.siteIds.length < 2) return false;
  if (subject.origin === "team" && !subject.teamId) return false;
  const canonical = [...new Set(subject.siteIds)].sort();
  return (
    canonical.length === subject.siteIds.length &&
    canonical.every((siteId, index) => siteId === subject.siteIds[index])
  );
}

/** A resolved private Explore subject must agree exactly with the authority.
 * An empty resolved team is legitimate; a mismatched or unresolved one is not. */
export function matchesPrivateScopedExploreSubject(
  context: QueryContext,
  snapshot: SemanticSubjectDomain,
): boolean {
  const { subject, policy } = context;
  return (
    policy.audience === "private-dashboard" &&
    subject.kind === "team" &&
    (snapshot.origin === "sites" || snapshot.origin === "team") &&
    matchesVerifiedTeamSnapshot(subject, snapshot)
  );
}

/** Private observed activity accepts its own verified owner subject, including
 * one explicit site. It never widens the older scoped Canvas Explore rule. */
export function matchesPrivateObservedHistogramSubject(
  context: QueryContext,
  snapshot: SemanticSubjectDomain,
): boolean {
  const { subject, policy } = context;
  return (
    subject.kind === "team" &&
    policy.audience === "private-dashboard" &&
    hasBoundedExplorePolicy(policy) &&
    !policy.cursorPagination &&
    matchesVerifiedTeamSnapshot(subject, snapshot)
  );
}

/** A separate bounded transport policy, not a route to private queries. */
export function matchesScopedApiExploreSubject(
  context: QueryContext,
  snapshot: SemanticSubjectDomain,
): boolean {
  const { subject, policy } = context;
  return (
    subject.kind === "team" &&
    policy.audience === "api-v1" &&
    hasBoundedExplorePolicy(policy) &&
    matchesVerifiedTeamSnapshot(subject, snapshot)
  );
}

function hasBoundedExplorePolicy(policy: QueryPolicy): boolean {
  return (
    policy.allowedOperations.size === 1 &&
    policy.allowedOperations.has("explore") &&
    policy.allowedFilters.size === 0 &&
    policy.allowedDetails.size === 0 &&
    policy.allowedDimensions.size === 0
  );
}

function matchesVerifiedTeamSnapshot(
  subject: Extract<QuerySubject, { kind: "team" }>,
  snapshot: SemanticSubjectDomain,
) {
  return (
    Boolean(snapshot.teamId) &&
    snapshot.teamId === subject.teamId &&
    isCanonicalSemanticSubjectDomain(snapshot) &&
    snapshot.siteIds.length === subject.authorizedSiteIds.length &&
    snapshot.siteIds.every(
      (id, index) => id === subject.authorizedSiteIds[index],
    )
  );
}
