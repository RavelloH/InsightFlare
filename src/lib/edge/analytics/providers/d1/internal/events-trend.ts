import { D1_MAX_BOUND_PARAMETERS, D1_MAX_SQL_UTF8_BYTES } from "@/lib/db";
import { scopedFilterMetadata } from "@/lib/edge/analytics/contract";
import {
  eventIdentity,
  eventKeySql,
  type EventTargetInput,
} from "@/lib/edge/analytics/contract/event-identity";
import type { Env } from "@/lib/edge/types";

import type {
  EventTrendPointRow,
  EventTrendSeriesRow,
  EventTypeTrendPointRow,
  FilterDocument,
  Interval,
  QueryWindow,
} from "./core";
import {
  buildEventFilteredSourceCte,
  buildTimeBuckets,
  queryD1All,
  SHARE_TREND_OTHER_KEY,
  SHARE_TREND_OTHER_LABEL,
  SHARE_TREND_OTHER_TOKEN,
  shareTrendSeriesKey,
  timeBucketCase,
} from "./core";

/** Comparison needs bucket totals, not the top-event series or Other identities. */
export async function queryEventTotalsTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
): Promise<
  readonly { bucket: number; timestampMs: number; totalEvents: number }[]
> {
  const source = buildEventFilteredSourceCte(siteId, window, filters);
  const buckets = buildTimeBuckets(window, interval);
  const bucket = timeBucketCase(buckets, "occurred_at", {
    compactUniform: true,
  });
  const rows = await queryD1All<{ bucket: number; events: number }>(
    env,
    `${source.cte},
bucketed AS (
  SELECT ${bucket.sql} AS bucket, count(*) AS events
  FROM filtered_events
  GROUP BY bucket
)
SELECT bucket, events FROM bucketed
WHERE bucket IS NOT NULL
ORDER BY bucket ASC`,
    [...source.bindings, ...bucket.bindings],
  );
  const totals = new Map(
    rows.map((row) => [Number(row.bucket), Number(row.events ?? 0)]),
  );
  return buckets.map((item) => ({
    bucket: item.index,
    timestampMs: item.timestampMs,
    totalEvents: totals.get(item.index) ?? 0,
  }));
}

type EventTrendRows = {
  seriesRows: EventTrendSeriesRow[];
  trendRows: EventTrendPointRow[];
  otherSeriesRow?: EventTrendSeriesRow;
};

async function querySharedEventTrendRows(
  env: Env,
  source: ReturnType<typeof buildEventFilteredSourceCte>,
  bucket: ReturnType<typeof timeBucketCase>,
  limit: number,
): Promise<EventTrendRows | null> {
  const sql = `${source.cte},
trend_observations AS MATERIALIZED (
  SELECT event_name, event_system, ${eventKeySql()} AS event_key,
    session_id, visitor_id, occurred_at FROM filtered_events
),
top_rows AS MATERIALIZED (
  SELECT event_key AS eventKey, min(event_name) AS displayName, min(event_system) AS system,
    count(*) AS events,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM trend_observations
  GROUP BY event_key
  ORDER BY events DESC, sessions DESC, eventKey ASC
  LIMIT ?
),
bucketed AS (
  SELECT ${bucket.sql} AS bucket,
    CASE WHEN event_key IN (SELECT eventKey FROM top_rows) THEN event_key
      ELSE '${SHARE_TREND_OTHER_TOKEN}' END AS seriesKey,
    count(*) AS events
  FROM trend_observations
  GROUP BY bucket, seriesKey
),
other_counts AS (
  SELECT count(*) AS events,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM trend_observations
  WHERE event_key NOT IN (SELECT eventKey FROM top_rows)
  HAVING count(*) > 0
)
SELECT 'top' AS rowType, eventKey, displayName, system, NULL AS bucket, events, sessions, visitors FROM top_rows
UNION ALL SELECT 'bucket', seriesKey, NULL, NULL, bucket, events, NULL, NULL FROM bucketed WHERE bucket IS NOT NULL
UNION ALL SELECT 'other', '${SHARE_TREND_OTHER_TOKEN}', NULL, NULL, NULL, events, sessions, visitors FROM other_counts
ORDER BY rowType, events DESC, sessions DESC, eventKey ASC, bucket ASC`;
  const bindings = [...source.bindings, limit, ...bucket.bindings];
  if (
    bindings.length > D1_MAX_BOUND_PARAMETERS ||
    new TextEncoder().encode(sql).byteLength > D1_MAX_SQL_UTF8_BYTES
  )
    return null;
  const rows = await queryD1All<
    EventTrendSeriesRow & {
      rowType: string;
      bucket: number | null;
      eventKey: string;
      displayName: string | null;
    }
  >(env, sql, bindings);
  return {
    seriesRows: rows
      .filter((row) => row.rowType === "top")
      .map((row) => ({ ...row, eventName: row.displayName ?? "" })),
    trendRows: rows
      .filter((row) => row.rowType === "bucket")
      .map((row) => ({
        bucket: row.bucket!,
        seriesKey: row.eventKey,
        events: row.events,
      })),
    otherSeriesRow: rows.find((row) => row.rowType === "other"),
  };
}

export async function queryEventsTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  limit: number,
  eventName?: EventTargetInput,
) {
  const buckets = buildTimeBuckets(window, interval);
  const bucket = timeBucketCase(buckets, "occurred_at", {
    compactUniform: true,
  });
  const scope = scopedFilterMetadata(filters)?.plan.scope;
  // Nonempty entity scopes repeat costly membership qualification.
  // Reuse the measured Visit-evidence guard only on the shared statement.
  // Preserve the legacy empty-string, zero-limit and budget fallback paths.
  const shareEligible =
    filters.root !== null &&
    (scope === "session" || scope === "visitor") &&
    eventName !== "" &&
    limit > 0;
  const source = buildEventFilteredSourceCte(
    siteId,
    window,
    filters,
    eventName,
    shareEligible ? { inlineVisitEvidence: true } : undefined,
  );
  const shared = shareEligible
    ? await querySharedEventTrendRows(env, source, bucket, limit)
    : null;
  let result: EventTrendRows;
  if (shared) {
    result = shared;
  } else {
    const fallbackSource = shareEligible
      ? buildEventFilteredSourceCte(siteId, window, filters, eventName)
      : source;
    const baseCte = fallbackSource.cte;
    const seriesRows = await queryD1All<EventTrendSeriesRow>(
      env,
      `${baseCte}
SELECT
  ${eventKeySql()} AS eventKey,
  min(event_name) AS eventName,
  min(event_system) AS system,
  count(*) AS events,
  count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
  count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
FROM filtered_events
GROUP BY eventKey
ORDER BY events DESC, sessions DESC, eventKey ASC
LIMIT ?
`,
      [...fallbackSource.bindings, limit],
    );
    const seriesNames = seriesRows.map((row) => row.eventKey!);
    const namesClause =
      seriesNames.length > 0
        ? `CASE WHEN ${eventKeySql()} IN (${seriesNames.map(() => "?").join(", ")}) THEN ${eventKeySql()} ELSE ? END`
        : "?";
    const trendRows = await queryD1All<EventTrendPointRow>(
      env,
      `${baseCte},
bucketed AS (
  SELECT
    ${bucket.sql} AS bucket,
    ${namesClause} AS seriesName,
    count(*) AS events
  FROM filtered_events
  GROUP BY bucket, seriesName
)
SELECT
  bucket,
  seriesName AS seriesKey,
  events
FROM bucketed
WHERE bucket IS NOT NULL
ORDER BY bucket ASC
`,
      [...fallbackSource.bindings, ...seriesNames, SHARE_TREND_OTHER_TOKEN],
    );
    const hasOther = trendRows.some(
      (row) => String(row.seriesKey) === SHARE_TREND_OTHER_TOKEN,
    );
    const [otherSeriesRow] = hasOther
      ? await queryD1All<EventTrendSeriesRow>(
          env,
          `${baseCte}
SELECT
  ? AS eventName,
  count(*) AS events,
  count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
  count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
FROM filtered_events
${seriesNames.length > 0 ? `WHERE ${eventKeySql()} NOT IN (${seriesNames.map(() => "?").join(", ")})` : ""}
  `,
          [...fallbackSource.bindings, SHARE_TREND_OTHER_LABEL, ...seriesNames],
        )
      : [];

    result = { seriesRows, trendRows, otherSeriesRow };
  }
  const { seriesRows, trendRows, otherSeriesRow } = result;
  const hasOther = trendRows.some(
    (row) => String(row.seriesKey) === SHARE_TREND_OTHER_TOKEN,
  );
  const seriesKeyByName = new Map<string, string>();
  const usedKeys = new Set<string>();
  for (const row of seriesRows) {
    seriesKeyByName.set(
      row.eventKey!,
      shareTrendSeriesKey(row.eventName, usedKeys, "event"),
    );
  }
  const series: Array<{
    key: string;
    eventName: string;
    kind?: ReturnType<typeof eventIdentity>["kind"];
    eventKey?: string;
    label: string;
    events: number;
    sessions: number;
    visitors: number;
    isOther?: boolean;
  }> = seriesRows.map((row) => ({
    key: seriesKeyByName.get(row.eventKey!)!,
    eventName: row.eventName,
    ...eventIdentity(row.eventName, row.system === 1),
    label: row.eventName,
    events: row.events,
    sessions: row.sessions,
    visitors: row.visitors,
  }));
  if (hasOther) {
    series.push({
      key: SHARE_TREND_OTHER_KEY,
      eventName: SHARE_TREND_OTHER_LABEL,
      label: SHARE_TREND_OTHER_LABEL,
      events:
        Number(otherSeriesRow?.events ?? 0) ||
        trendRows
          .filter((row) => String(row.seriesKey) === SHARE_TREND_OTHER_TOKEN)
          .reduce((sum, row) => sum + Number(row.events ?? 0), 0),
      sessions: Number(otherSeriesRow?.sessions ?? 0),
      visitors: Number(otherSeriesRow?.visitors ?? 0),
      isOther: true,
    });
  }
  const data = buckets.map((item) => ({
    bucket: item.index,
    timestampMs: item.timestampMs,
    totalEvents: 0,
    eventsBySeries: {} as Record<string, number>,
  }));
  for (const row of trendRows) {
    const bucketIndex = Number(row.bucket ?? -1);
    const point = data[bucketIndex];
    if (!point) continue;
    const rawSeries = String(row.seriesKey ?? "");
    const key =
      rawSeries === SHARE_TREND_OTHER_TOKEN
        ? SHARE_TREND_OTHER_KEY
        : (seriesKeyByName.get(rawSeries) ?? rawSeries);
    const events = Number(row.events ?? 0);
    point.eventsBySeries[key] = events;
    point.totalEvents += events;
  }
  return { series, data };
}

export async function queryEventTypeTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  eventName: EventTargetInput,
) {
  const source = buildEventFilteredSourceCte(
    siteId,
    window,
    filters,
    eventName,
  );
  const buckets = buildTimeBuckets(window, interval);
  const bucket = timeBucketCase(buckets, "occurred_at", {
    compactUniform: true,
  });
  const rows = await queryD1All<EventTypeTrendPointRow>(
    env,
    `${source.cte},
bucketed AS (
  SELECT
    ${bucket.sql} AS bucket,
    count(*) AS events,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
  FROM filtered_events
  GROUP BY bucket
)
SELECT
  bucket,
  events,
  visitors
FROM bucketed
WHERE bucket IS NOT NULL
ORDER BY bucket ASC
`,
    source.bindings,
  );
  const data = buckets.map((item) => ({
    bucket: item.index,
    timestampMs: item.timestampMs,
    events: 0,
    visitors: 0,
  }));
  for (const row of rows) {
    const bucketIndex = Number(row.bucket ?? -1);
    const point = data[bucketIndex];
    if (!point) continue;
    point.events = Number(row.events ?? 0);
    point.visitors = Number(row.visitors ?? 0);
  }
  return { data };
}
