import type {
  QueryContext,
  QueryPolicy,
  QuerySubject,
  SiteId,
  TeamId,
} from "@/lib/edge/analytics/contract/types";

export interface SemanticSubjectDomain {
  readonly origin: "site" | "sites" | "team";
  readonly siteIds: readonly SiteId[];
  readonly teamId?: TeamId;
}

export class SemanticSubjectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SemanticSubjectError";
  }
}

export function createSemanticSubjectDomain(input: {
  readonly origin: "site" | "sites" | "team";
  readonly siteIds: readonly SiteId[];
  readonly teamId?: TeamId;
}): SemanticSubjectDomain {
  if (input.origin === "site" && input.siteIds.length !== 1) {
    throw new SemanticSubjectError(
      "A site subject must contain exactly one authorized site.",
    );
  }
  if (input.origin === "team" && !input.teamId) {
    throw new SemanticSubjectError("A team subject requires a team ID.");
  }
  const siteIds = Object.freeze([...new Set(input.siteIds)].sort());
  if (input.origin === "sites" && siteIds.length < 2) {
    throw new SemanticSubjectError(
      "An explicit site set must contain at least two authorized sites.",
    );
  }
  return Object.freeze({
    origin: input.origin,
    siteIds,
    ...(input.teamId ? { teamId: input.teamId } : {}),
  });
}

export function semanticSubjectFromQuerySubject(
  subject: QuerySubject,
): SemanticSubjectDomain {
  if (subject.kind === "site") {
    return createSemanticSubjectDomain({
      origin: "site",
      siteIds: [subject.siteId],
      ...(subject.teamId ? { teamId: subject.teamId } : {}),
    });
  }
  return createSemanticSubjectDomain({
    origin: "team",
    teamId: subject.teamId,
    siteIds: subject.authorizedSiteIds,
  });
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

/** Internal scheduler authority for an already-verified subject. Include the
 * effective projection, not merely the policy revision, because grants can
 * narrow a surface's defaults. Time and query parameters are operation keys. */
export function semanticSubjectAuthorizationKey(
  subject: SemanticSubjectDomain,
  policy: QueryPolicy,
  grantIdentity: readonly unknown[],
): readonly unknown[] {
  return [
    "analytics-subject-v1",
    subject,
    grantIdentity,
    policy.audience,
    policy.revision,
    [...policy.allowedOperations].sort(),
    [...policy.allowedDimensions].sort(),
    [...policy.allowedFilters].sort(),
    [...policy.allowedDetails].sort(),
    policy.limits,
    policy.cursorPagination,
  ];
}
