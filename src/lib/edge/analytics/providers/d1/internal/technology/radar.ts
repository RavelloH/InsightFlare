import type {
  FilterDocument,
  QueryWindow,
  ReferrerRadarRow,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import {
  queryD1All,
  sessionAttributedLabelSql,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import type { Env } from "@/lib/edge/types";

import { technologyVisitSource } from "./scoped-source";
import {
  readVisitReport,
  SESSIONS_SQL,
  VISITORS_SQL,
  type VisitReport,
} from "./visit-reports";

type BrowserRadarRow = Omit<ReferrerRadarRow, "referrer"> & { browser: string };

/** How visitors behave with each browser. */
export function browserRadarReport(): VisitReport<BrowserRadarRow[]> {
  return {
    build: ({ slot, value, needsDuration }) => {
      needsDuration();
      const browser = value("TRIM(COALESCE(browser, ''))");
      return {
        ctes: `
radar_rows_${slot} AS (
  SELECT s.*, v.visitors, v.returningVisitors, v.visitorSessions,
    (SELECT ${VISITORS_SQL} FROM visit_groups WHERE ${browser} != '') AS totalVisitors,
    ROW_NUMBER() OVER (ORDER BY v.visitors DESC, s.browser ASC) AS rowOrder
  FROM (
    SELECT browser, count(*) AS sessions, sum(visits = 1) AS bounces,
      sum(visits) AS visits, sum(duration) AS duration
    FROM (
      SELECT ${browser} AS browser, sum(visitCount) AS visits, sum(duration) AS duration
      FROM visit_groups
      WHERE ${browser} != '' AND sessionId != ''
      GROUP BY ${browser}, sessionId
    )
    GROUP BY browser
  ) s
  INNER JOIN (
    SELECT browser, count(*) AS visitors, sum(sessions > 1) AS returningVisitors,
      sum(sessions) AS visitorSessions
    FROM (
      SELECT ${browser} AS browser, ${SESSIONS_SQL} AS sessions
      FROM visit_groups
      WHERE ${browser} != '' AND visitorId != ''
      GROUP BY ${browser}, visitorId
    )
    GROUP BY browser
  ) v ON v.browser = s.browser
)`,
        rows: `radar_rows_${slot}`,
        columns: [
          "browser",
          "sessions",
          "bounces",
          "visits",
          "duration",
          "visitors",
          "returningVisitors",
          "visitorSessions",
          "totalVisitors",
        ],
        bindings: [],
      };
    },
    read: (rows) =>
      rows
        .map((row) => {
          const of = (name: string) => Number(row[name] ?? 0);
          const per = (name: string, total: string) =>
            of(total) > 0 ? of(name) / of(total) : 0;
          return {
            browser: String(row.browser ?? "").trim(),
            sessions: of("sessions"),
            bounces: of("bounces"),
            avgDurationMs: per("duration", "sessions"),
            avgDepth: per("visits", "sessions"),
            visitors: of("visitors"),
            returningVisitors: of("returningVisitors"),
            avgFrequency: per("visitorSessions", "visitors"),
            trafficShare: per("visitors", "totalVisitors"),
          };
        })
        .filter((row) => row.browser.length > 0 && row.visitors > 0),
  };
}

export function queryBrowserRadarFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
): Promise<BrowserRadarRow[]> {
  return readVisitReport(env, siteId, window, filters, browserRadarReport());
}

export async function queryReferrerRadarFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
): Promise<ReferrerRadarRow[]> {
  const source = technologyVisitSource(siteId, window, filters);

  const sql = `
WITH
${source.ctes},

filtered_visits AS MATERIALIZED (
  SELECT
    visit_id,
    visitor_id,
    session_id,
    ${sessionAttributedLabelSql(source.relation, "TRIM(COALESCE(referrer_host, ''))")} AS referrer,
    CASE WHEN duration_ms IS NOT NULL AND duration_ms >= 0
         THEN duration_ms ELSE 0 END AS safe_duration_ms
  FROM ${source.relation}
  ${source.filterClause}
),

session_level AS (
  SELECT
    referrer,
    session_id,
    count(*) AS visit_count,
    sum(safe_duration_ms) AS session_duration
  FROM filtered_visits
  WHERE session_id != ''
  GROUP BY referrer, session_id
),

referrer_session_agg AS (
  SELECT
    referrer,
    count(*) AS sessions,
    sum(CASE WHEN visit_count = 1 THEN 1 ELSE 0 END) AS bounces,
    CASE WHEN count(*) > 0
         THEN CAST(sum(session_duration) AS REAL) / count(*)
         ELSE 0 END AS avgDurationMs,
    CASE WHEN count(*) > 0
         THEN CAST(sum(visit_count) AS REAL) / count(*)
         ELSE 0 END AS avgDepth
  FROM session_level
  GROUP BY referrer
),

visitor_level AS (
  SELECT
    referrer,
    visitor_id,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS session_count
  FROM filtered_visits
  WHERE visitor_id != ''
  GROUP BY referrer, visitor_id
),

referrer_visitor_agg AS (
  SELECT
    referrer,
    count(*) AS visitors,
    sum(CASE WHEN session_count > 1 THEN 1 ELSE 0 END) AS returningVisitors,
    CASE WHEN count(*) > 0
         THEN CAST(sum(session_count) AS REAL) / count(*)
         ELSE 0 END AS avgFrequency
  FROM visitor_level
  GROUP BY referrer
),

total_visitors AS (
  SELECT count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS total
  FROM filtered_visits
)

SELECT
  rsa.referrer,
  rsa.sessions,
  rsa.bounces,
  rsa.avgDurationMs,
  rsa.avgDepth,
  rva.visitors,
  rva.returningVisitors,
  rva.avgFrequency,
  CASE WHEN tv.total > 0
       THEN CAST(rva.visitors AS REAL) / tv.total
       ELSE 0 END AS trafficShare
FROM referrer_session_agg rsa
INNER JOIN referrer_visitor_agg rva ON rsa.referrer = rva.referrer
CROSS JOIN total_visitors tv
ORDER BY rva.visitors DESC, rsa.sessions DESC, rsa.referrer ASC
LIMIT ?
`;

  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...source.bindings,
    ...source.filterBindings,
    limit,
  ]);

  return rows
    .map((row) => ({
      referrer: String(row.referrer ?? "").trim(),
      sessions: Number(row.sessions ?? 0),
      bounces: Number(row.bounces ?? 0),
      avgDurationMs: Number(row.avgDurationMs ?? 0),
      avgDepth: Number(row.avgDepth ?? 0),
      visitors: Number(row.visitors ?? 0),
      returningVisitors: Number(row.returningVisitors ?? 0),
      avgFrequency: Number(row.avgFrequency ?? 0),
      trafficShare: Number(row.trafficShare ?? 0),
    }))
    .filter((row) => row.visitors > 0);
}
