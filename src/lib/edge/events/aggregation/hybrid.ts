import type { DatabaseRuntime } from "@/lib/db";

import { HOUR_MS } from "./pipeline";

/**
 * Per-name Event counts for a half-open window [fromMs, toMs).
 *
 * Whole hours at or below the published watermark that are not dirty use
 * `event_hourly_rollups` (an hour without rows there is a proven zero: empty
 * hours are skipped only after an index check). Partial edge hours, the
 * unpublished tail, dirty hours and incomplete name/hour counts read raw
 * facts by index range. Keep the covered bounds and range sources on the
 * left of CROSS JOINs so SQLite can seek each range rather than scan the
 * site's facts before testing coverage. Everything is one SQL statement.
 */
export async function readEventCounts(
  db: DatabaseRuntime,
  input: { sitePk: number; fromMs: number; toMs: number },
): Promise<Map<number, number>> {
  const { sitePk, fromMs, toMs } = input;
  if (
    !Number.isSafeInteger(sitePk) ||
    !Number.isSafeInteger(fromMs) ||
    !Number.isSafeInteger(toMs) ||
    fromMs >= toMs
  )
    throw new Error("invalid_event_count_window");
  const firstWhole = Math.ceil(fromMs / HOUR_MS);
  const endWhole = Math.floor(toMs / HOUR_MS);
  const rows = await db.all<{ name: number; total: number }>({
    sql: `WITH bounds AS (
        SELECT ? AS first_hour,
          max(?, min(?, coalesce((SELECT aggregated_until_hour + 1
            FROM event_hourly_aggregation_state WHERE site_pk = ?), ?))) AS end_hour
      ), covered AS (
        SELECT first_hour, CASE WHEN end_hour < first_hour THEN first_hour ELSE end_hour END AS end_hour
        FROM bounds
      ), parts AS (
        SELECT r.event_name_id AS name, r.event_count AS c
        FROM covered b CROSS JOIN event_hourly_rollups r
        WHERE r.site_pk = ? AND r.hour_bucket >= b.first_hour AND r.hour_bucket < b.end_hour
          AND r.count_complete = 1
          AND NOT EXISTS (SELECT 1 FROM event_dirty_hours d
            WHERE d.site_pk = r.site_pk AND d.hour_bucket = r.hour_bucket)
        UNION ALL
        SELECT e.event_name_id, 1 FROM covered b CROSS JOIN events e
        WHERE e.site_pk = ? AND e.occurred_at >= ? AND e.occurred_at < min(?, b.first_hour * ${HOUR_MS})
        UNION ALL
        SELECT e.event_name_id, 1 FROM covered b CROSS JOIN events e
        WHERE e.site_pk = ? AND e.occurred_at >= max(?, b.end_hour * ${HOUR_MS}) AND e.occurred_at < ?
        UNION ALL
        SELECT e.event_name_id, 1 FROM covered b
        CROSS JOIN event_dirty_hours d
        CROSS JOIN events e
        WHERE d.site_pk = ? AND d.hour_bucket >= b.first_hour AND d.hour_bucket < b.end_hour
          AND e.site_pk = d.site_pk AND e.occurred_at >= d.hour_bucket * ${HOUR_MS}
          AND e.occurred_at < (d.hour_bucket + 1) * ${HOUR_MS}
        UNION ALL
        SELECT e.event_name_id, 1 FROM covered b
        CROSS JOIN event_hourly_rollups r
        CROSS JOIN events e
        WHERE r.site_pk = ? AND r.hour_bucket >= b.first_hour AND r.hour_bucket < b.end_hour
          AND r.count_complete <> 1
          AND e.site_pk = r.site_pk AND e.event_name_id = r.event_name_id
          AND e.occurred_at >= r.hour_bucket * ${HOUR_MS}
          AND e.occurred_at < (r.hour_bucket + 1) * ${HOUR_MS}
          AND NOT EXISTS (SELECT 1 FROM event_dirty_hours d
            WHERE d.site_pk = r.site_pk AND d.hour_bucket = r.hour_bucket)
      )
      SELECT name, sum(c) AS total FROM parts GROUP BY name ORDER BY name`,
    bindings: [
      firstWhole,
      firstWhole,
      endWhole,
      sitePk,
      firstWhole,
      sitePk,
      sitePk,
      fromMs,
      toMs,
      sitePk,
      fromMs,
      toMs,
      sitePk,
      sitePk,
    ],
    tag: "events.aggregation.hybrid_counts",
  });
  return new Map(
    (rows.results ?? []).map((row) => [row.name, Number(row.total)]),
  );
}
