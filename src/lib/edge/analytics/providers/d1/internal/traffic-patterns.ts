import { normalizeTimeZone } from "@/lib/analytics/time-zone";
import type { Env } from "@/lib/edge/types";
import {
  type OffsetSegment,
  offsetSegments,
} from "@/lib/traffic-patterns/offsets";
import type {
  TrafficPatternsBasis,
  TrafficPatternsReport,
} from "@/lib/traffic-patterns/report";

import type { FilterDocument, QueryWindow } from "./core";
import {
  buildVisitFilterSql,
  buildVisitSourceCte,
  queryD1All,
  visitSourceBindings,
} from "./core";
import {
  scopedDatasetFor,
  scopedDatasetForUnpreparedReader,
} from "./scoped-dataset";

/** Views and sessions per local hour; a session counts where it was first seen. */
export async function queryTrafficPatternsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  basis: TrafficPatternsBasis,
  timeZone: string,
): Promise<TrafficPatternsReport> {
  const scoped =
    scopedDatasetFor(siteId, window, filters) ??
    scopedDatasetForUnpreparedReader(
      "traffic-patterns",
      siteId,
      window,
      filters,
      "event",
    );
  const filter = scoped
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const source = scoped
    ? scoped.ctes.trim()
    : `${buildVisitSourceCte()},
filtered_visits AS (SELECT * FROM visit_source ${filter!.clause})`;
  const sourceBindings = scoped
    ? scoped.bindings.map((binding) => binding.value)
    : [...visitSourceBindings(siteId, window), ...filter!.bindings];
  const visits = scoped?.visitRelation ?? "filtered_visits";
  const byVisitor = basis === "visitor";

  const eventZone = byVisitor ? "timezone" : "''";
  const events = scoped
    ? `
  UNION ALL
  SELECT session_id, occurred_at, ${eventZone}, 0 FROM ${scoped.eventRelation}`
    : "";
  const observations = `(
  SELECT session_id, started_at AS at, ${byVisitor ? "timezone" : "''"} AS zone, 1 AS is_view
  FROM ${visits}${events}
)`;

  const segments: OffsetSegment[] = [];
  if (byVisitor) {
    // Only the range each zone has visits in is worth working out.
    const zones = await queryD1All<{
      zone: string;
      first: number;
      last: number;
    }>(
      env,
      `WITH ${source},
observations AS ${observations}
SELECT zone, min(at) AS first, max(at) AS last FROM observations GROUP BY zone`,
      sourceBindings,
    );
    for (const { zone, first, last } of zones) {
      const known = normalizeTimeZone(zone);
      if (!known) continue;
      const found = offsetSegments(known, zone, first, last + 1);
      // A visit that arrives between the two reads still has to be placed.
      const [name, from, , offset] = found.pop()!;
      segments.push(...found, [name, from, window.endExclusiveMs, offset]);
    }
  } else {
    segments.push(
      ...offsetSegments(timeZone, "", window.startMs, window.endExclusiveMs),
    );
  }

  const sql = `
WITH
${source},
offsets AS MATERIALIZED (
  -- Without the type, SQLite cannot index the zone against the visits' text
  -- column and compares every view with every offset.
  SELECT CAST(json_extract(value, '$[0]') AS TEXT) AS zone, json_extract(value, '$[1]') AS from_ms,
    json_extract(value, '$[2]') AS to_ms, json_extract(value, '$[3]') AS offset_ms
  FROM json_each(?)
),
observations AS MATERIALIZED ${observations},
sessions AS (
  -- SQLite takes the bare zone from the row that has the minimum.
  SELECT session_id, min(at) AS at, zone FROM observations
  WHERE trim(coalesce(session_id, '')) != '' GROUP BY session_id
),
points AS (
  SELECT at, zone, 1 AS views, 0 AS sessions FROM observations WHERE is_view = 1
  UNION ALL
  SELECT at, zone, 0, 1 FROM sessions
)
SELECT (points.at + offsets.offset_ms) / 3600000 AS hour,
  sum(points.views) AS views, sum(points.sessions) AS sessions
FROM points LEFT JOIN offsets
  ON offsets.zone = points.zone AND points.at >= offsets.from_ms AND points.at < offsets.to_ms
GROUP BY 1 ORDER BY 1`;

  const rows = await queryD1All<{
    hour: number | null;
    views: number;
    sessions: number;
  }>(env, sql, [...sourceBindings, JSON.stringify(segments)]);

  const unplaced = rows.find((row) => row.hour === null);
  return {
    basis,
    cells: rows.flatMap((row) =>
      row.hour === null
        ? []
        : [
            [
              Number(row.hour),
              Number(row.views),
              Number(row.sessions),
            ] as const,
          ],
    ),
    unplaced: {
      views: Number(unplaced?.views ?? 0),
      sessions: Number(unplaced?.sessions ?? 0),
    },
  };
}
