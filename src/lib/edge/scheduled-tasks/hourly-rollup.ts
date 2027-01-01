import { createDatabaseRuntime, type DatabaseStatement } from "@/lib/db";
import {
  ROLLUP_LAG_HOURS,
  ROLLUP_SCHEMA_VERSION,
  type StoredRollupRow,
} from "@/lib/edge/analytics/contract/hourly-rollup";
import type { Env } from "@/lib/edge/types";
import { ONE_HOUR_MS } from "@/lib/edge/utils";

import type {
  ScheduledTaskContext,
  ScheduledTaskLogger,
  ScheduledTaskOutcome,
  ScheduledTaskStopReason,
} from "./runner";
const ROLLUP_MAX_HOURS_PER_SITE = 24 * 7;
// Active visits ('open' and 'hidden_pending') remain mutable until finalized and
// must hold back safeEndHour. Previously sealed visit_hourly_rollups rows are not
// retroactively backfilled unless visit_hourly_aggregation_state is reset for
// affected hours.
const ACTIVE_VISIT_STATUS_SQL = "('open', 'hidden_pending')";
const EVENT_VISITOR_ID_SQL =
  "CASE WHEN ce.visit_id IS NULL THEN ce.visitor_id ELSE v.visitor_id END";
const EVENT_SESSION_ID_SQL =
  "CASE WHEN ce.visit_id IS NULL THEN ce.session_id ELSE v.session_id END";
interface HourlyAggregationOptions {
  logger?: ScheduledTaskLogger;
  shouldStop?: ScheduledTaskContext["shouldStop"];
}
interface HourlyAggregationSummary {
  cutoffMs: number;
  endHour: number;
  staleOpenVisitsFinalized: number;
  candidateSites: number;
  sitesProcessed: number;
  sitesSkippedNoClosedVisit: number;
  sitesAlreadyCurrent: number;
  sitesBlockedByOpenVisit: number;
  sitesFailed: number;
  hoursAggregated: number;
  rollupRowsWritten: number;
}
interface AggregationCandidateRow {
  siteId: string;
  sitePk: number;
  aggregatedUntilHour: number | null;
  lastError: string | null;
}
interface HourBucketRow {
  hourBucket: number | null;
}
async function listAggregationCandidates(
  env: Env,
  endHour: number,
): Promise<AggregationCandidateRow[]> {
  const endExclusiveMs = (endHour + 1) * ONE_HOUR_MS;
  const result = await createDatabaseRuntime(
    env.DB,
  ).all<AggregationCandidateRow>({
    sql: `
      SELECT
        s.id AS siteId,
        si.site_pk AS sitePk,
        st.aggregated_until_hour AS aggregatedUntilHour,
        st.last_error AS lastError
      FROM sites s
      INNER JOIN site_identities si
        ON si.site_id = s.id
      LEFT JOIN visit_hourly_aggregation_state st
        ON st.site_pk = si.site_pk
      WHERE st.site_pk IS NOT NULL
         OR EXISTS (
           SELECT 1
           FROM visits v
           WHERE v.site_pk = si.site_pk
             AND v.started_at < ?
           LIMIT 1
         )
         OR EXISTS (
           SELECT 1
           FROM events ce
           WHERE ce.site_pk = si.site_pk
             AND ce.occurred_at < ?
           LIMIT 1
         )
      ORDER BY COALESCE(st.last_success_at, 0) ASC, s.id ASC
    `,
    bindings: [endExclusiveMs, endExclusiveMs],
    tag: "scheduled-tasks.sites.all",
  });
  return result.results.map((row) => ({
    siteId: String(row.siteId ?? ""),
    sitePk: Number(row.sitePk),
    aggregatedUntilHour:
      row.aggregatedUntilHour === null || row.aggregatedUntilHour === undefined
        ? null
        : Number(row.aggregatedUntilHour),
    lastError:
      row.lastError === null || row.lastError === undefined
        ? null
        : String(row.lastError),
  }));
}
async function readFirstClosedHour(
  env: Env,
  sitePk: number,
  endHour: number,
): Promise<number | null> {
  const endExclusiveMs = (endHour + 1) * ONE_HOUR_MS;
  const row = await createDatabaseRuntime(env.DB).first<HourBucketRow>({
    sql: `
      SELECT MIN(hourBucket) AS hourBucket
      FROM (
        SELECT hourBucket FROM (
          SELECT CAST(started_at / ? AS INTEGER) AS hourBucket
          FROM visits
          WHERE site_pk = ?
            AND started_at < ?
            AND status NOT IN ${ACTIVE_VISIT_STATUS_SQL}
          ORDER BY started_at ASC
          LIMIT 1
        )
        UNION ALL
        SELECT hourBucket FROM (
          SELECT CAST(occurred_at / ? AS INTEGER) AS hourBucket
          FROM events
          WHERE site_pk = ?
            AND occurred_at < ?
          ORDER BY occurred_at ASC
          LIMIT 1
        )
      )
    `,
    bindings: [
      ONE_HOUR_MS,
      sitePk,
      endExclusiveMs,
      ONE_HOUR_MS,
      sitePk,
      endExclusiveMs,
    ],
    tag: "scheduled-tasks.visits.first",
  });
  if (!row || row.hourBucket === null || row.hourBucket === undefined) {
    return null;
  }
  const hour = Number(row.hourBucket);
  return Number.isFinite(hour) ? hour : null;
}
async function readFirstOpenHour(
  env: Env,
  sitePk: number,
  endHour: number,
): Promise<number | null> {
  const endExclusiveMs = (endHour + 1) * ONE_HOUR_MS;
  const row = await createDatabaseRuntime(env.DB).first<HourBucketRow>({
    sql: `
      SELECT CAST(started_at / ? AS INTEGER) AS hourBucket
      FROM visits
      WHERE site_pk = ?
        AND status IN ${ACTIVE_VISIT_STATUS_SQL}
        AND started_at < ?
      ORDER BY started_at ASC
      LIMIT 1
    `,
    bindings: [ONE_HOUR_MS, sitePk, endExclusiveMs],
    tag: "scheduled-tasks.visits.first",
  });
  if (!row || row.hourBucket === null || row.hourBucket === undefined) {
    return null;
  }
  const hour = Number(row.hourBucket);
  return Number.isFinite(hour) ? hour : null;
}
async function finalizeStaleOpenVisits(
  env: Env,
  cutoffMs: number,
  finalizedAt: number,
): Promise<number> {
  const result = await createDatabaseRuntime(env.DB).run({
    sql: `
      UPDATE visits
      SET status = 'timeout',
          last_activity_at = ?,
          ended_at = ?,
          finalized_at = ?,
          duration_ms = NULL,
          duration_source = 'timeout'
      WHERE status IN ${ACTIVE_VISIT_STATUS_SQL}
        AND last_activity_at < ?
    `,
    bindings: [finalizedAt, finalizedAt, finalizedAt, cutoffMs],
    tag: "scheduled_tasks.hourly_rollup.finalize_stale_visits",
  });
  return Number(result.meta.changes ?? 0);
}
async function aggregateSiteHours(
  env: Env,
  siteId: string,
  sitePk: number,
  startHour: number,
  endHour: number,
  inputCutoffMs: number,
): Promise<number> {
  if (endHour < startHour) return 0;
  const startMs = startHour * ONE_HOUR_MS;
  const endExclusiveMs = (endHour + 1) * ONE_HOUR_MS;
  const metrics = await createDatabaseRuntime(env.DB).all<
    Omit<StoredRollupRow, "siteId">
  >({
    sql: `
      WITH
        bounds AS MATERIALIZED (
          SELECT ? AS hour_ms, ? AS site_pk, ? AS start_ms, ? AS end_ms
        ),
        base_visits AS MATERIALIZED (
          SELECT
            CAST(started_at / b.hour_ms AS INTEGER) AS hourBucket,
            duration_ms,
            perf_ttfb_ms,
            perf_fcp_ms,
            perf_lcp_ms,
            perf_cls,
            perf_inp_ms,
            TRIM(COALESCE(visitor_id, '')) AS visitor_id,
            TRIM(COALESCE(session_id, '')) AS session_id
          FROM bounds b
          CROSS JOIN visits v
          WHERE v.site_pk = b.site_pk
            AND v.started_at >= b.start_ms
            AND v.started_at < b.end_ms
            AND v.status NOT IN ${ACTIVE_VISIT_STATUS_SQL}
        ),
        base_events AS MATERIALIZED (
          SELECT
            CAST(ce.occurred_at / b.hour_ms AS INTEGER) AS hourBucket,
            TRIM(COALESCE(${EVENT_VISITOR_ID_SQL}, '')) AS visitor_id,
            TRIM(COALESCE(${EVENT_SESSION_ID_SQL}, '')) AS session_id
          FROM bounds b
          CROSS JOIN events ce
          LEFT JOIN visits v
            ON v.site_pk = ce.site_pk
           AND v.visit_id = ce.visit_id
          WHERE ce.site_pk = b.site_pk
            AND ce.occurred_at >= b.start_ms
            AND ce.occurred_at < b.end_ms
        ),
        all_hours AS (
          SELECT DISTINCT hourBucket FROM base_visits
          UNION
          SELECT DISTINCT hourBucket FROM base_events
        ),
        visit_basic AS (
          SELECT
            hourBucket,
            COUNT(*) AS views,
            COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL AND duration_ms >= 0 THEN duration_ms ELSE 0 END), 0) AS durationMsSum,
            COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL AND duration_ms >= 0 THEN 1 ELSE 0 END), 0) AS durationMsCount,
            COALESCE(SUM(CASE WHEN perf_ttfb_ms IS NOT NULL THEN perf_ttfb_ms ELSE 0 END), 0) AS perfTtfbSum,
            COALESCE(SUM(CASE WHEN perf_ttfb_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS perfTtfbCount,
            COALESCE(SUM(CASE WHEN perf_fcp_ms IS NOT NULL THEN perf_fcp_ms ELSE 0 END), 0) AS perfFcpSum,
            COALESCE(SUM(CASE WHEN perf_fcp_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS perfFcpCount,
            COALESCE(SUM(CASE WHEN perf_lcp_ms IS NOT NULL THEN perf_lcp_ms ELSE 0 END), 0) AS perfLcpSum,
            COALESCE(SUM(CASE WHEN perf_lcp_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS perfLcpCount,
            COALESCE(SUM(CASE WHEN perf_cls IS NOT NULL THEN perf_cls ELSE 0 END), 0) AS perfClsSum,
            COALESCE(SUM(CASE WHEN perf_cls IS NOT NULL THEN 1 ELSE 0 END), 0) AS perfClsCount,
            COALESCE(SUM(CASE WHEN perf_inp_ms IS NOT NULL THEN perf_inp_ms ELSE 0 END), 0) AS perfInpSum,
            COALESCE(SUM(CASE WHEN perf_inp_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS perfInpCount
          FROM base_visits
          GROUP BY hourBucket
        ),
        visitor_hours AS (
          SELECT
            hourBucket,
            COUNT(DISTINCT visitor_id) AS visitors,
            COALESCE(json_group_array(DISTINCT visitor_id), '[]') AS visitorSetJson
          FROM (
            SELECT hourBucket, visitor_id FROM base_visits WHERE visitor_id != ''
            UNION ALL
            SELECT hourBucket, visitor_id FROM base_events WHERE visitor_id != ''
          )
          GROUP BY hourBucket
        ),
        session_rollup AS (
          SELECT
            hourBucket,
            session_id,
            SUM(is_visit) AS visit_count
          FROM (
            SELECT hourBucket, session_id, 1 AS is_visit FROM base_visits WHERE session_id != ''
            UNION ALL
            SELECT hourBucket, session_id, 0 AS is_visit FROM base_events WHERE session_id != ''
          )
          GROUP BY hourBucket, session_id
        ),
        session_hours AS (
          SELECT
            hourBucket,
            COUNT(*) AS sessions,
            SUM(CASE WHEN visit_count = 1 THEN 1 ELSE 0 END) AS bounces,
            COALESCE(
              json_group_array(json_array(session_id, visit_count)),
              '[]'
            ) AS sessionCountsJson
          FROM session_rollup
          GROUP BY hourBucket
        )
      SELECT
        h.hourBucket,
        COALESCE(vb.views, 0) AS views,
        COALESCE(sh.sessions, 0) AS sessions,
        COALESCE(vh.visitors, 0) AS visitors,
        COALESCE(sh.bounces, 0) AS bounces,
        COALESCE(vb.durationMsSum, 0) AS durationMsSum,
        COALESCE(vb.durationMsCount, 0) AS durationMsCount,
        COALESCE(vh.visitorSetJson, '[]') AS visitorSetJson,
        COALESCE(sh.sessionCountsJson, '[]') AS sessionCountsJson,
        COALESCE(vb.perfTtfbSum, 0) AS perfTtfbSum,
        COALESCE(vb.perfTtfbCount, 0) AS perfTtfbCount,
        COALESCE(vb.perfFcpSum, 0) AS perfFcpSum,
        COALESCE(vb.perfFcpCount, 0) AS perfFcpCount,
        COALESCE(vb.perfLcpSum, 0) AS perfLcpSum,
        COALESCE(vb.perfLcpCount, 0) AS perfLcpCount,
        COALESCE(vb.perfClsSum, 0) AS perfClsSum,
        COALESCE(vb.perfClsCount, 0) AS perfClsCount,
        COALESCE(vb.perfInpSum, 0) AS perfInpSum,
        COALESCE(vb.perfInpCount, 0) AS perfInpCount
      FROM all_hours h
      LEFT JOIN visit_basic vb ON vb.hourBucket = h.hourBucket
      LEFT JOIN visitor_hours vh ON vh.hourBucket = h.hourBucket
      LEFT JOIN session_hours sh ON sh.hourBucket = h.hourBucket
      ORDER BY h.hourBucket ASC
    `,
    bindings: [ONE_HOUR_MS, sitePk, startMs, endExclusiveMs],
    tag: "scheduled-tasks.visits.all",
  });

  const statements: DatabaseStatement[] = [];
  for (const row of metrics.results) {
    const hour = Number(row.hourBucket);
    statements.push({
      sql: `
          INSERT INTO visit_hourly_rollups (
            site_id, site_pk, hour_bucket, views, sessions, visitors, bounces,
            duration_ms_sum, duration_ms_count, visitor_set_json,
            session_counts_json, perf_ttfb_sum, perf_ttfb_count,
            perf_fcp_sum, perf_fcp_count, perf_lcp_sum, perf_lcp_count,
            perf_cls_sum, perf_cls_count, perf_inp_sum, perf_inp_count,
            input_cutoff_ms, aggregated_at, schema_version
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch(), ?)
          ON CONFLICT(site_pk, hour_bucket) DO UPDATE SET
            site_pk = excluded.site_pk,
            views = excluded.views,
            sessions = excluded.sessions,
            visitors = excluded.visitors,
            bounces = excluded.bounces,
            duration_ms_sum = excluded.duration_ms_sum,
            duration_ms_count = excluded.duration_ms_count,
            visitor_set_json = excluded.visitor_set_json,
            session_counts_json = excluded.session_counts_json,
            perf_ttfb_sum = excluded.perf_ttfb_sum,
            perf_ttfb_count = excluded.perf_ttfb_count,
            perf_fcp_sum = excluded.perf_fcp_sum,
            perf_fcp_count = excluded.perf_fcp_count,
            perf_lcp_sum = excluded.perf_lcp_sum,
            perf_lcp_count = excluded.perf_lcp_count,
            perf_cls_sum = excluded.perf_cls_sum,
            perf_cls_count = excluded.perf_cls_count,
            perf_inp_sum = excluded.perf_inp_sum,
            perf_inp_count = excluded.perf_inp_count,
            input_cutoff_ms = excluded.input_cutoff_ms,
            aggregated_at = excluded.aggregated_at,
            schema_version = excluded.schema_version
        `,
      bindings: [
        siteId,
        sitePk,
        hour,
        Number(row.views ?? 0),
        Number(row.sessions ?? 0),
        Number(row.visitors ?? 0),
        Number(row.bounces ?? 0),
        Number(row.durationMsSum ?? 0),
        Number(row.durationMsCount ?? 0),
        String(row.visitorSetJson ?? "[]"),
        String(row.sessionCountsJson ?? "[]"),
        Number(row.perfTtfbSum ?? 0),
        Number(row.perfTtfbCount ?? 0),
        Number(row.perfFcpSum ?? 0),
        Number(row.perfFcpCount ?? 0),
        Number(row.perfLcpSum ?? 0),
        Number(row.perfLcpCount ?? 0),
        Number(row.perfClsSum ?? 0),
        Number(row.perfClsCount ?? 0),
        Number(row.perfInpSum ?? 0),
        Number(row.perfInpCount ?? 0),
        inputCutoffMs,
        ROLLUP_SCHEMA_VERSION,
      ],
      tag: "scheduled_tasks.hourly_rollup.upsert_hour",
    });
  }

  statements.push({
    sql: `
        INSERT INTO visit_hourly_aggregation_state (
          site_id, site_pk, aggregated_until_hour, lag_hours, last_run_at,
          last_success_at, last_error
        ) VALUES (?, ?, ?, ?, unixepoch(), unixepoch(), NULL)
        ON CONFLICT(site_pk) DO UPDATE SET
          site_pk = excluded.site_pk,
          aggregated_until_hour = excluded.aggregated_until_hour,
          lag_hours = excluded.lag_hours,
          last_run_at = excluded.last_run_at,
          last_success_at = excluded.last_success_at,
          last_error = NULL
      `,
    bindings: [siteId, sitePk, endHour, ROLLUP_LAG_HOURS],
    tag: "scheduled_tasks.hourly_rollup.update_state",
  });

  await createDatabaseRuntime(env.DB).batch(statements);
  return metrics.results.length;
}
async function markAggregationFailed(
  env: Env,
  siteId: string,
  sitePk: number,
  error: unknown,
): Promise<void> {
  const message = String(error instanceof Error ? error.message : error).slice(
    0,
    400,
  );
  await createDatabaseRuntime(env.DB).run({
    sql: `
      INSERT INTO visit_hourly_aggregation_state (
        site_id, site_pk, aggregated_until_hour, lag_hours, last_run_at, last_error
      ) VALUES (?, ?, 0, ?, unixepoch(), ?)
      ON CONFLICT(site_pk) DO UPDATE SET
        site_pk = excluded.site_pk,
        last_run_at = excluded.last_run_at,
        last_error = excluded.last_error
    `,
    bindings: [siteId, sitePk, ROLLUP_LAG_HOURS, message],
    tag: "scheduled_tasks.hourly_rollup.mark_failed",
  });
}
export async function runHourlyAggregation(
  env: Env,
  scheduledTime?: number,
  options: HourlyAggregationOptions = {},
): Promise<ScheduledTaskOutcome> {
  const nowMs =
    typeof scheduledTime === "number" && Number.isFinite(scheduledTime)
      ? scheduledTime
      : Date.now();
  const cutoffMs = nowMs - ROLLUP_LAG_HOURS * ONE_HOUR_MS;
  const endHour = Math.floor(cutoffMs / ONE_HOUR_MS) - 1;
  const summary: HourlyAggregationSummary = {
    cutoffMs,
    endHour,
    staleOpenVisitsFinalized: 0,
    candidateSites: 0,
    sitesProcessed: 0,
    sitesSkippedNoClosedVisit: 0,
    sitesAlreadyCurrent: 0,
    sitesBlockedByOpenVisit: 0,
    sitesFailed: 0,
    hoursAggregated: 0,
    rollupRowsWritten: 0,
  };
  if (endHour < 0) {
    await options.logger?.info(
      "aggregation_skipped",
      "Cutoff is before epoch",
      {
        cutoffMs,
        endHour,
      },
    );
    return { status: "skipped", summary: { ...summary } };
  }

  summary.staleOpenVisitsFinalized = await finalizeStaleOpenVisits(
    env,
    cutoffMs,
    nowMs,
  );

  const candidates = await listAggregationCandidates(env, endHour);
  summary.candidateSites = candidates.length;
  await options.logger?.info(
    "aggregation_candidates",
    "Aggregation candidates loaded",
    {
      candidateSites: candidates.length,
      endHour,
      lagHours: ROLLUP_LAG_HOURS,
      maxHoursPerSite: ROLLUP_MAX_HOURS_PER_SITE,
      staleOpenVisitsFinalized: summary.staleOpenVisitsFinalized,
    },
  );

  let stopped: ScheduledTaskStopReason | null = null;
  for (const site of candidates) {
    // Finished sites are current, so a later run continues with the others.
    stopped = options.shouldStop?.() ?? null;
    if (stopped) break;
    if (!site.siteId) continue;
    if (
      site.aggregatedUntilHour !== null &&
      Number.isFinite(site.aggregatedUntilHour) &&
      site.aggregatedUntilHour >= endHour &&
      site.lastError === null
    ) {
      summary.sitesAlreadyCurrent += 1;
      continue;
    }
    const firstClosedHour = await readFirstClosedHour(
      env,
      site.sitePk,
      endHour,
    );
    if (firstClosedHour === null) {
      summary.sitesSkippedNoClosedVisit += 1;
      continue;
    }
    const startHour =
      site.aggregatedUntilHour === null
        ? firstClosedHour
        : Math.max(firstClosedHour, site.aggregatedUntilHour + 1);
    if (startHour > endHour) {
      summary.sitesAlreadyCurrent += 1;
      continue;
    }
    const batchEndHour = Math.min(
      endHour,
      startHour + ROLLUP_MAX_HOURS_PER_SITE - 1,
    );
    const minOpenHour = await readFirstOpenHour(env, site.sitePk, batchEndHour);
    const safeEndHour =
      minOpenHour !== null && minOpenHour <= batchEndHour
        ? minOpenHour - 1
        : batchEndHour;
    if (safeEndHour < startHour) {
      summary.sitesBlockedByOpenVisit += 1;
      continue;
    }
    try {
      const rollupRowsWritten = await aggregateSiteHours(
        env,
        site.siteId,
        site.sitePk,
        startHour,
        safeEndHour,
        cutoffMs,
      );
      summary.sitesProcessed += 1;
      summary.hoursAggregated += safeEndHour - startHour + 1;
      summary.rollupRowsWritten += rollupRowsWritten;
    } catch (error) {
      summary.sitesFailed += 1;
      await options.logger?.error(
        "site_aggregation_failed",
        "Failed to aggregate a site",
        {
          siteId: site.siteId,
          startHour,
          endHour: safeEndHour,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      await markAggregationFailed(env, site.siteId, site.sitePk, error);
    }
  }
  const status =
    summary.sitesFailed > 0
      ? "partial"
      : summary.sitesProcessed > 0
        ? "success"
        : "skipped";
  await options.logger?.info("aggregation_summary", "Aggregation completed", {
    status,
    candidateSites: summary.candidateSites,
    sitesProcessed: summary.sitesProcessed,
    sitesFailed: summary.sitesFailed,
    hoursAggregated: summary.hoursAggregated,
    rollupRowsWritten: summary.rollupRowsWritten,
    staleOpenVisitsFinalized: summary.staleOpenVisitsFinalized,
  });
  return { status, summary: { ...summary }, ...(stopped ? { stopped } : {}) };
}
