import type {
  FilterDocument,
  QueryWindow,
  ReferrerRadarRow,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import { visitSourceBindings } from "@/lib/edge/analytics/providers/d1/internal/core";
import { reportSingleVisitSessionSql } from "@/lib/edge/analytics/providers/d1/internal/report-bounces";
import type { Env } from "@/lib/edge/types";

import {
  readVisitReport,
  REFERRER_HOST_SQL,
  SESSIONS_SQL,
  type VisitReport,
} from "./visit-reports";

type BrowserRadarRow = Omit<ReferrerRadarRow, "referrer"> & { browser: string };
type RadarRow = Omit<ReferrerRadarRow, "referrer"> & { label: string };

/** How visitors behave with each value, such as the browser. */
function radarReport(
  labelExpr: string,
  siteId: string,
  window: QueryWindow,
  { withEmpty = false, limit }: { withEmpty?: boolean; limit?: number } = {},
): VisitReport<RadarRow[]> {
  return {
    build: ({ slot, value, needsDuration }) => {
      needsDuration();
      const label = value(labelExpr);
      const counted = withEmpty ? "" : `${label} != '' AND `;
      return {
        ctes: `
radar_rows_${slot} AS (
  SELECT s.*, v.visitors, v.returningVisitors, v.visitorSessions,
    (SELECT count(DISTINCT visitorId) FROM visit_groups
      WHERE ${counted}visitorId != '') AS totalVisitors,
    ROW_NUMBER() OVER (
      ORDER BY v.visitors DESC, ${withEmpty ? "s.sessions DESC, " : ""}s.label ASC
    ) AS rowOrder
  FROM (
    SELECT label, count(*) AS sessions,
      sum(CASE WHEN visits = 1 AND ${reportSingleVisitSessionSql("sessionId")} THEN 1 ELSE 0 END) AS bounces,
      sum(visits) AS visits, sum(duration) AS duration
    FROM (
      SELECT ${label} AS label, sessionId, sum(visitCount) AS visits, sum(duration) AS duration
      FROM visit_groups
      WHERE ${counted}sessionId != ''
      GROUP BY ${label}, sessionId
    )
    GROUP BY label
  ) s
  INNER JOIN (
    SELECT label, count(*) AS visitors, sum(sessions > 1) AS returningVisitors,
      sum(sessions) AS visitorSessions
    FROM (
      SELECT ${label} AS label, ${SESSIONS_SQL} AS sessions
      FROM visit_groups
      WHERE ${counted}visitorId != ''
      GROUP BY ${label}, visitorId
    )
    GROUP BY label
  ) v ON v.label = s.label${limit === undefined ? "" : "\n  ORDER BY rowOrder\n  LIMIT ?"}
)`,
        rows: `radar_rows_${slot}`,
        columns: [
          "label",
          "sessions",
          "bounces",
          "visits",
          "duration",
          "visitors",
          "returningVisitors",
          "visitorSessions",
          "totalVisitors",
        ],
        bindings: [
          ...visitSourceBindings(siteId, window),
          ...(limit === undefined ? [] : [limit]),
        ],
      };
    },
    read: (rows) =>
      rows
        .map((row) => {
          const of = (name: string) => Number(row[name] ?? 0);
          const per = (name: string, total: string) =>
            of(total) > 0 ? of(name) / of(total) : 0;
          return {
            label: String(row.label ?? "").trim(),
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
        .filter((row) => row.visitors > 0),
  };
}

export async function queryBrowserRadarFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
): Promise<BrowserRadarRow[]> {
  const rows = await readVisitReport(
    env,
    siteId,
    window,
    filters,
    radarReport("TRIM(COALESCE(browser, ''))", siteId, window),
  );
  return rows
    .filter((row) => row.label.length > 0)
    .map(({ label, ...row }) => ({ browser: label, ...row }));
}

/** Direct visits have the empty referrer, which is part of the report. */
export async function queryReferrerRadarFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
): Promise<ReferrerRadarRow[]> {
  const rows = await readVisitReport(
    env,
    siteId,
    window,
    filters,
    radarReport(REFERRER_HOST_SQL, siteId, window, { withEmpty: true, limit }),
  );
  return rows.map(({ label, ...row }) => ({ referrer: label, ...row }));
}
