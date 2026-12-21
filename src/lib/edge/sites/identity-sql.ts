/**
 * Resolve an external site id inside the same D1 statement that reads a
 * site-scoped table. SQLite treats the uncorrelated scalar subquery as a
 * constant, so the outer predicate can use a site_pk index without adding a
 * separate Worker-to-D1 round trip.
 */
export const SITE_PK_FROM_SITE_ID_SQL =
  "(SELECT site_pk FROM site_identities WHERE site_id = ?)";

function sitePlaceholders(siteCount: number): string {
  if (!Number.isSafeInteger(siteCount) || siteCount <= 0) {
    throw new RangeError("siteCount must be a positive integer");
  }
  return Array.from({ length: siteCount }, () => "?").join(", ");
}

function teamSiteIdentityRows(
  placeholders: string,
  includeCreatedAt: boolean,
): string {
  // A newly created site may not have a fact identity yet, but it still
  // belongs to the authorized scope. Fact IN only matches non-NULL keys.
  return `(SELECT si.site_pk${includeCreatedAt ? ",s.created_at" : ""} FROM sites s
      LEFT JOIN site_identities si ON si.site_id = s.id
      WHERE s.id IN (${placeholders}) AND s.team_id = ?)`;
}

export function sitePksFromSiteIdsSql(
  siteCount: number,
  authority?: "team",
): string {
  const placeholders = sitePlaceholders(siteCount);
  return authority === "team"
    ? teamSiteIdentityRows(placeholders, false)
    : `(SELECT site_pk FROM site_identities WHERE site_id IN (${placeholders}))`;
}

/** Live membership with the bounded stored-observation lower edge. */
export function teamSiteObservationBoundsSql(siteCount: number): string {
  return teamSiteIdentityRows(sitePlaceholders(siteCount), true);
}
