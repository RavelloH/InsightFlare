import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";

/**
 * Session bounce eligibility is measured on unfiltered Visit facts in the
 * half-open report window. Qualification and grouping may remove a session
 * from a result, but cannot turn a multi-page session into a bounce.
 *
 * Call only for in-scope session IDs of contributing Visit rows. Probe at
 * most two rows using the site/session/time index; no complete history scan.
 */
export function reportSingleVisitSessionSql(
  sessionIdSql: string,
  sitePkSql = SITE_PK_FROM_SITE_ID_SQL,
): string {
  return `(SELECT count(*) FROM (
    SELECT 1 FROM visits bounce_fact
    WHERE bounce_fact.site_pk = ${sitePkSql}
      AND bounce_fact.session_id = ${sessionIdSql}
      AND bounce_fact.started_at >= ? AND bounce_fact.started_at < ?
    LIMIT 2
  )) = 1`;
}
