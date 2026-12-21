/**
 * Resolve an external site id inside the same D1 statement that reads a
 * site-scoped table. SQLite treats the uncorrelated scalar subquery as a
 * constant, so the outer predicate can use a site_pk index without adding a
 * separate Worker-to-D1 round trip.
 */
export const SITE_PK_FROM_SITE_ID_SQL =
  "(SELECT site_pk FROM site_identities WHERE site_id = ?)";

export function sitePksFromSiteIdsSql(
  siteCount: number,
  authority?: "team",
): string {
  if (!Number.isSafeInteger(siteCount) || siteCount <= 0) {
    throw new RangeError("siteCount must be a positive integer");
  }
  const placeholders = Array.from({ length: siteCount }, () => "?").join(", ");
  // The live ownership row is authoritative. A newly created site may
  // have no compact identity until its first fact, but still counts toward
  // the authorized set. Fact IN subqueries can only match non-NULL keys.
  if (authority === "team")
    return `(SELECT si.site_pk FROM sites s
      LEFT JOIN site_identities si ON si.site_id = s.id
      WHERE s.id IN (${placeholders}) AND s.team_id = ?)`;
  return `(SELECT site_pk FROM site_identities WHERE site_id IN (${placeholders}))`;
}
