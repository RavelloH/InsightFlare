import { scopedFilterMetadata } from "@/lib/edge/analytics/contract";
import type { CanonicalNotFoundReport } from "@/lib/edge/analytics/contract/operation-results";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import {
  NOT_FOUND_EVENT_ID,
  NOT_FOUND_EVENT_NAME,
} from "@/lib/events/registry";
import { TRACKER_404_WITHHELD_PATH } from "@/lib/tracker-settings";

import { queryD1All } from "./core-sources";
import type { FilterDocument, QueryWindow } from "./core-types";
import { scopedDatasetFor } from "./scoped-dataset";

/** A failed Visit is one eligible Visit with at least one registered #404. Never
 * recover paths for a standalone observation from its session, visitor or URL. */
export async function readNotFoundReport(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
): Promise<CanonicalNotFoundReport | null> {
  const scope = scopedFilterMetadata(filters)?.plan.scope;
  if (filters.root && scope !== "session" && scope !== "visitor") return null;
  const scoped =
    scope === "session" || scope === "visitor"
      ? scopedDatasetFor(siteId, window, filters)
      : null;
  const bounds = [siteId, window.startMs, window.endExclusiveMs];
  const sources = scoped
    ? `${scoped.ctes},
      observations AS (SELECT visit_id FROM ${scoped.eventRelation} WHERE event_system = 1 AND event_name = ?),
      eligible AS (SELECT visit_id, visitor_id, session_id, hostname, pathname, referrer_host, started_at FROM ${scoped.visitRelation})`
    : `observations AS (SELECT visit_id FROM events WHERE site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
        AND occurred_at >= ? AND occurred_at < ? AND event_name_id = ?),
      eligible AS (SELECT visit_id, visitor_id, session_id, hostname, pathname, referrer_host, started_at
        FROM visits WHERE site_pk = ${SITE_PK_FROM_SITE_ID_SQL} AND started_at >= ? AND started_at < ?)`;
  const rows = await queryD1All<{
    kind: string;
    host: string;
    value: string;
    observations: number;
    affected: number;
    visits: number;
  }>(
    env,
    `WITH ${sources},
    matched AS MATERIALIZED (
      SELECT e.visit_id, v.hostname AS host, v.pathname AS path, v.referrer_host AS referrer, v.session_id AS session
      FROM observations e LEFT JOIN eligible v ON v.visit_id = e.visit_id
        AND v.pathname <> ? AND trim(coalesce(v.pathname,'')) <> '' AND trim(coalesce(v.hostname,'')) <> ''
    ),
    page_errors AS (
      SELECT host, path, count(*) AS observations, count(distinct visit_id) AS affected
      FROM matched WHERE path IS NOT NULL GROUP BY host, path
      ORDER BY affected DESC, observations DESC, host, path LIMIT 10
    ),
    pages AS (
      SELECT p.host, p.path, p.observations, p.affected, count(*) AS visits
      FROM page_errors p JOIN eligible v ON v.hostname = p.host AND v.pathname = p.path
      GROUP BY p.host, p.path
    ),
    affected_sessions AS (
      SELECT DISTINCT session FROM matched WHERE path IS NOT NULL AND trim(coalesce(session,'')) <> ''
    ),
    session_starts AS (
      SELECT v.session_id, v.hostname, v.pathname, row_number() OVER
        (PARTITION BY v.session_id ORDER BY v.started_at, v.visit_id) AS pos
      FROM eligible v JOIN affected_sessions s ON s.session = v.session_id
    ),
    entries AS (
      SELECT s.hostname AS host, s.pathname AS value, count(*) AS observations
      FROM matched m JOIN session_starts s ON s.session_id = m.session AND s.pos = 1
      WHERE m.path IS NOT NULL AND trim(coalesce(s.hostname,'')) <> '' AND trim(coalesce(s.pathname,'')) <> '' AND s.pathname <> ?
      GROUP BY s.hostname,s.pathname ORDER BY observations DESC, host, value LIMIT 10
    ),
    referrers AS (
      SELECT referrer AS value, count(*) AS observations FROM matched
      WHERE path IS NOT NULL AND trim(coalesce(referrer,'')) <> ''
      GROUP BY referrer ORDER BY observations DESC, value LIMIT 10
    )
    SELECT 'page' AS kind, host, path AS value, observations, affected, visits FROM pages
    UNION ALL SELECT 'entry', host, value, observations, 0, 0 FROM entries
    UNION ALL SELECT 'referrer', '', value, observations, 0, 0 FROM referrers
    UNION ALL SELECT 'unknown', '', '', count(*), 0, 0 FROM matched WHERE path IS NULL
    ORDER BY kind, affected DESC, observations DESC, host, value`,
    [
      ...(scoped
        ? [...scoped.bindings.map((b) => b.value), NOT_FOUND_EVENT_NAME]
        : [...bounds, NOT_FOUND_EVENT_ID, ...bounds]),
      TRACKER_404_WITHHELD_PATH,
      TRACKER_404_WITHHELD_PATH,
    ],
  );
  return {
    pages: rows
      .filter((r) => r.kind === "page")
      .map((r) => ({
        hostname: r.host,
        pathname: r.value,
        events: r.observations,
        affectedVisits: r.affected,
        visits: r.visits,
      })),
    entries: rows
      .filter((r) => r.kind === "entry")
      .map((r) => ({
        hostname: r.host,
        pathname: r.value,
        events: r.observations,
      })),
    referrers: rows
      .filter((r) => r.kind === "referrer")
      .map((r) => ({ domain: r.value, events: r.observations })),
    unattributedEvents:
      rows.find((r) => r.kind === "unknown")?.observations ?? 0,
  };
}
