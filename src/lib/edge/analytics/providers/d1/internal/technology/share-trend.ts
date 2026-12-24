import { buildTrafficChannelSqlExpression } from "@/lib/analytics/traffic-channel-rules";
import type {
  BrowserTrendBucketRow,
  BrowserTrendPointRow,
  BrowserTrendSeriesRow,
  ClientDimensionKey,
  FilterDocument,
  Interval,
  QueryWindow,
  TimeBucket,
  UtmDimensionKey,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import {
  buildTimeBuckets,
  clientDimensionDefinition,
  queryD1All,
  referrerDomainDimensionDefinition,
  sessionAttributedLabelSql,
  SHARE_TREND_OTHER_KEY,
  SHARE_TREND_OTHER_LABEL,
  SHARE_TREND_OTHER_TOKEN,
  shareTrendSeriesKey,
  timeBucketCase,
  timeBucketTimestamp,
  usesSessionEntryAttribution,
  utmDimensionDefinition,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import type { Env } from "@/lib/edge/types";

import { technologyVisitSource } from "./scoped-source";
import {
  readVisitReport,
  SESSIONS_SQL,
  VISITORS_SQL,
  type VisitReport,
} from "./visit-reports";

export interface ShareTrendResult {
  series: BrowserTrendSeriesRow[];
  data: BrowserTrendPointRow[];
}

export interface ReferrerAndChannelTrendResult {
  source: ShareTrendResult;
  channel: ShareTrendResult;
}

type ShareTrendQueryRow = Record<string, unknown>;

function combinedShareTrendRows(value: unknown): ShareTrendQueryRow[] {
  if (typeof value !== "string") return [];

  try {
    const parsed = JSON.parse(value) as {
      top?: unknown;
      series?: unknown;
      buckets?: unknown;
    };
    const taggedRows: ShareTrendQueryRow[] = [];
    const appendRows = (
      rows: unknown,
      rowType: "top" | "series" | "bucket",
    ) => {
      if (!Array.isArray(rows)) return;
      for (const row of rows) {
        if (row && typeof row === "object" && !Array.isArray(row)) {
          taggedRows.push({ ...row, rowType });
        }
      }
    };

    appendRows(parsed.top, "top");
    appendRows(parsed.series, "series");
    appendRows(parsed.buckets, "bucket");
    return taggedRows;
  } catch {
    return [];
  }
}

function mapShareTrendRows(
  rows: ShareTrendQueryRow[],
  buckets: TimeBucket[],
  fallbackKeyBase: string,
  acquisition = false,
): ShareTrendResult {
  const topRows = rows
    .filter((row) => String(row.rowType ?? "") === "top")
    .map((row) => ({
      label: String(row.label ?? "").trim(),
      views: Number(row.views ?? 0),
      visitors: Number(row.visitors ?? 0),
      sessions: Number(row.sessions ?? 0),
    }))
    .filter(
      (row) =>
        row.label.length > 0 &&
        (row.visitors > 0 || (acquisition && row.views > 0)),
    );
  const seriesRows = rows
    .filter((row) => String(row.rowType ?? "") === "series")
    .map((row) => ({
      label: String(row.label ?? "").trim(),
      views: Number(row.views ?? 0),
      visitors: Number(row.visitors ?? 0),
      sessions: Number(row.sessions ?? 0),
    }))
    .filter(
      (row) =>
        row.label.length > 0 &&
        (row.visitors > 0 || (acquisition && row.views > 0)),
    );
  const bucketRows = rows
    .filter((row) => String(row.rowType ?? "") === "bucket")
    .map(
      (row) =>
        ({
          bucket: Number(row.bucket ?? 0),
          label: String(row.label ?? "").trim(),
          views: Number(row.views ?? 0),
          visitors: Number(row.visitors ?? 0),
          sessions: Number(row.sessions ?? 0),
        }) satisfies BrowserTrendBucketRow,
    );

  if (seriesRows.length === 0) {
    return {
      series: [],
      data: [],
    };
  }

  const topLabels = topRows.map((row) => row.label);

  const seriesByLabel = new Map(
    seriesRows.map((row) => [row.label, row] as const),
  );
  const usedKeys = new Set<string>([SHARE_TREND_OTHER_KEY]);
  const series: BrowserTrendSeriesRow[] = [];
  const keyByLabel = new Map<string, string>();

  for (const label of topLabels) {
    const row = seriesByLabel.get(label);
    if (!row || (row.visitors <= 0 && !(acquisition && row.views > 0)))
      continue;
    const key = shareTrendSeriesKey(label, usedKeys, fallbackKeyBase);
    keyByLabel.set(label, key);
    series.push({
      key,
      label,
      views: row.views,
      visitors: row.visitors,
      sessions: row.sessions,
    });
  }

  const otherRow = seriesByLabel.get(SHARE_TREND_OTHER_TOKEN);
  if (
    otherRow &&
    (otherRow.visitors > 0 || (acquisition && otherRow.views > 0))
  ) {
    keyByLabel.set(SHARE_TREND_OTHER_TOKEN, SHARE_TREND_OTHER_KEY);
    series.push({
      key: SHARE_TREND_OTHER_KEY,
      label: SHARE_TREND_OTHER_LABEL,
      views: otherRow.views,
      visitors: otherRow.visitors,
      sessions: otherRow.sessions,
      isOther: true,
    });
  }

  const hasBucketOther = bucketRows.some(
    (row) => row.label === SHARE_TREND_OTHER_TOKEN && row.visitors > 0,
  );
  if (!otherRow && hasBucketOther) {
    keyByLabel.set(SHARE_TREND_OTHER_TOKEN, SHARE_TREND_OTHER_KEY);
    series.push({
      key: SHARE_TREND_OTHER_KEY,
      label: SHARE_TREND_OTHER_LABEL,
      views: 0,
      visitors: 0,
      sessions: 0,
      isOther: true,
    });
  }

  if (series.length === 0) {
    return {
      series: [],
      data: [],
    };
  }

  const createEmptyPoint = (bucket: number): BrowserTrendPointRow => ({
    bucket,
    timestampMs: timeBucketTimestamp(buckets, bucket),
    totalVisitors: 0,
    visitorsBySeries: Object.fromEntries(series.map((item) => [item.key, 0])),
  });

  const pointsByBucket = new Map<number, BrowserTrendPointRow>();
  for (const row of bucketRows) {
    const key = keyByLabel.get(row.label);
    if (!key) continue;
    const point =
      pointsByBucket.get(row.bucket) ?? createEmptyPoint(row.bucket);
    point.visitorsBySeries[key] = row.visitors;
    point.totalVisitors += row.visitors;
    pointsByBucket.set(row.bucket, point);
  }

  const data: BrowserTrendPointRow[] = [];
  for (const item of buckets) {
    data.push(pointsByBucket.get(item.index) ?? createEmptyPoint(item.index));
  }

  return {
    series,
    data,
  };
}

export async function queryShareTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  limit: number,
  labelExpr: string,
  fallbackKeyBase: string,
): Promise<ShareTrendResult> {
  const source = technologyVisitSource(siteId, window, filters);
  const buckets = buildTimeBuckets(window, interval);
  const bucket = timeBucketCase(buckets, "started_at", {
    compactUniform: true,
  });
  const normalizedLimit = Math.min(Math.max(1, limit), 12);
  const acquisition = usesSessionEntryAttribution(labelExpr);
  const aggregateLabel = acquisition ? "attributedLabel" : "globalLabel";
  const rankedVisits = acquisition
    ? `
ranked_raw AS (
  SELECT bucket, visitorId, sessionId, labelValue AS attributedLabel,
    FIRST_VALUE(labelValue) OVER (
      PARTITION BY visitorId, bucket ORDER BY startedAt DESC, visitId DESC
    ) AS bucketLabel
  FROM filtered_visits
),
ranked_visits AS MATERIALIZED (
  SELECT bucket, visitorId, sessionId, attributedLabel, bucketLabel, COUNT(*) AS visitCount
  FROM ranked_raw
  GROUP BY bucket, visitorId, sessionId, attributedLabel, bucketLabel
),
`
    : `
ranked_visits AS MATERIALIZED (
  SELECT
    bucket,
    visitId,
    visitorId,
    sessionId,
    FIRST_VALUE(labelValue) OVER (
      PARTITION BY visitorId
      ORDER BY startedAt DESC, visitId DESC
    ) AS globalLabel,
    FIRST_VALUE(labelValue) OVER (
      PARTITION BY bucket, visitorId
      ORDER BY startedAt DESC, visitId DESC
    ) AS bucketLabel
  FROM filtered_visits
  WHERE visitorId != ''
),
`;
  const viewCount = acquisition ? "SUM(visitCount)" : "count(*)";
  // The input has a single consumer (the ranked visits). Reuse the top
  // aggregates for named series; only Other needs cross-label identity counts.
  const sql = `
WITH
${source.ctes},
filtered_visits AS NOT MATERIALIZED (
  SELECT
    ${bucket.sql} AS bucket,
    visit_id AS visitId,
    started_at AS startedAt,
    ${sessionAttributedLabelSql(source.relation, labelExpr)} AS labelValue,
    visitor_id AS visitorId,
    session_id AS sessionId
  FROM ${source.relation}
  ${source.filterClause}
),
${rankedVisits}top_aggregate AS (
  SELECT
    ${aggregateLabel} AS label,
    ${viewCount} AS views,
    count(DISTINCT NULLIF(visitorId, '')) AS visitors,
    count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  WHERE label != ''
  GROUP BY label
),
top_rows AS (
  SELECT
    label,
    views,
    visitors,
    sessions,
    ROW_NUMBER() OVER (
      ORDER BY visitors DESC, views DESC, sessions DESC, label ASC
    ) AS rowOrder
  FROM top_aggregate
  ORDER BY visitors DESC, views DESC, sessions DESC, label ASC
  LIMIT ?
),
series_rows AS (
  SELECT label, views, visitors, sessions
  FROM top_rows
  WHERE label != '${SHARE_TREND_OTHER_TOKEN}'
  UNION ALL
  SELECT
    '${SHARE_TREND_OTHER_TOKEN}' AS label,
    ${viewCount} AS views,
    count(DISTINCT NULLIF(ranked_visits.visitorId, '')) AS visitors,
    count(DISTINCT CASE WHEN ranked_visits.sessionId != '' THEN ranked_visits.sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  LEFT JOIN top_rows
    ON top_rows.label = ranked_visits.${aggregateLabel}
  WHERE top_rows.label IS NULL OR top_rows.label = '${SHARE_TREND_OTHER_TOKEN}'
  HAVING count(*) > 0
),
bucket_rows AS (
  SELECT
    ranked_visits.bucket AS bucket,
    COALESCE(top_rows.label, '${SHARE_TREND_OTHER_TOKEN}') AS label,
    ${viewCount} AS views,
    count(DISTINCT NULLIF(ranked_visits.visitorId, '')) AS visitors,
    count(DISTINCT CASE WHEN ranked_visits.sessionId != '' THEN ranked_visits.sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  LEFT JOIN top_rows
    ON top_rows.label = ranked_visits.bucketLabel
  ${acquisition ? "WHERE ranked_visits.visitorId != '' AND ranked_visits.bucket IS NOT NULL" : ""}
  GROUP BY ranked_visits.bucket, label
),
tagged_rows AS (
  SELECT
    'top' AS rowType,
    NULL AS bucket,
    label,
    views,
    visitors,
    sessions,
    rowOrder
  FROM top_rows
  UNION ALL
  SELECT
    'series' AS rowType,
    NULL AS bucket,
    label,
    views,
    visitors,
    sessions,
    0 AS rowOrder
  FROM series_rows
  UNION ALL
  SELECT
    'bucket' AS rowType,
    bucket,
    label,
    views,
    visitors,
    sessions,
    0 AS rowOrder
  FROM bucket_rows
)
SELECT rowType, bucket, label, views, visitors, sessions
FROM tagged_rows
ORDER BY rowType ASC, rowOrder ASC, bucket ASC, label ASC
`;
  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...source.bindings,
    ...bucket.bindings,
    ...source.filterBindings,
    normalizedLimit,
  ]);
  return mapShareTrendRows(rows, buckets, fallbackKeyBase, acquisition);
}

/**
 * The shares of a value that belongs to the visitor, such as the browser. A
 * visitor counts for the value of their latest visit, both in the whole report
 * and in each bucket.
 */
export function shareTrendReport(
  interval: Interval,
  limit: number,
  {
    labelExpr,
    fallbackKeyBase,
  }: { labelExpr: string; fallbackKeyBase: string },
): VisitReport<ShareTrendResult> {
  return {
    interval,
    build: ({ slot, latestValue }) => {
      const { overall, inBucket } = latestValue(labelExpr);
      const counts = `sum(visitCount) AS views, ${VISITORS_SQL} AS visitors, ${SESSIONS_SQL} AS sessions`;
      return {
        ctes: `
top_rows_${slot} AS (
  SELECT *, ROW_NUMBER() OVER (
    ORDER BY visitors DESC, views DESC, sessions DESC, label ASC
  ) AS rowOrder
  FROM (
    SELECT ${overall} AS label, ${counts}
    FROM ranked_groups
    WHERE ${overall} != ''
    GROUP BY ${overall}
  )
  ORDER BY rowOrder
  LIMIT ?
),
tagged_rows_${slot} AS (
  SELECT 'top' AS rowType, NULL AS bucket, label, views, visitors, sessions, rowOrder
  FROM top_rows_${slot}
  UNION ALL
  SELECT 'series', NULL, '${SHARE_TREND_OTHER_TOKEN}', ${counts}, 0
  FROM ranked_groups
  WHERE ${overall} NOT IN (
    SELECT label FROM top_rows_${slot} WHERE label != '${SHARE_TREND_OTHER_TOKEN}'
  )
  HAVING count(*) > 0
  UNION ALL
  SELECT 'bucket', bucket, COALESCE(label, '${SHARE_TREND_OTHER_TOKEN}'),
    NULL, count(DISTINCT visitorId), NULL, COALESCE(bucket, -1)
  FROM ranked_groups LEFT JOIN (SELECT label FROM top_rows_${slot})
    ON label = ${inBucket}
  GROUP BY 2, 3
)`,
        rows: `tagged_rows_${slot}`,
        columns: [
          "rowType",
          "bucket",
          "label",
          "views",
          "visitors",
          "sessions",
        ],
        bindings: [Math.min(Math.max(1, limit), 12)],
      };
    },
    read: (rows, buckets) =>
      mapShareTrendRows(
        // The values on top are series with the same numbers.
        rows.flatMap((row) =>
          row.rowType === "top" && row.label !== SHARE_TREND_OTHER_TOKEN
            ? [row, { ...row, rowType: "series" }]
            : [row],
        ),
        [...buckets],
        fallbackKeyBase,
      ),
  };
}

/**
 * Reads the visit window once and produces two share trends independently.
 * The two dimensions intentionally use
 * separate top/series/bucket CTEs instead of joining their bucket rows.
 */
export async function queryPairedShareTrendsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  limit: number,
  first: { labelExpr: string; fallbackKeyBase: string },
  second: { labelExpr: string; fallbackKeyBase: string },
): Promise<ReferrerAndChannelTrendResult> {
  const source = technologyVisitSource(siteId, window, filters);
  const buckets = buildTimeBuckets(window, interval);
  const bucket = timeBucketCase(buckets, "started_at", {
    compactUniform: true,
  });
  const normalizedLimit = Math.min(Math.max(1, limit), 12);
  // Preserve the latest labels before compressing repeated observations. Each
  // identity group carries its original visit count; DISTINCT identity counts
  // and the independent source/channel Other semantics remain unchanged.
  // Calendar buckets are contiguous and ordered. If they cover the complete
  // report window, the last occupied bucket also has the latest global label.
  // Truncated plans can have visits with a NULL bucket, so retain the original
  // timestamp-based global window for those plans.
  const coversWindow =
    buckets.length > 0 &&
    buckets[0]!.startMs <= window.startMs &&
    buckets.at(-1)!.endExclusiveMs >= window.endExclusiveMs;
  const acquisition =
    usesSessionEntryAttribution(first.labelExpr) &&
    usesSessionEntryAttribution(second.labelExpr);
  const sourceAggregateLabel = acquisition
    ? "sourceAttributedLabel"
    : "sourceGlobalLabel";
  const channelAggregateLabel = acquisition
    ? "channelAttributedLabel"
    : "channelGlobalLabel";
  const rankedVisits = acquisition
    ? `
ranked_raw AS (
  SELECT bucket, visitorId, sessionId,
    sourceLabelValue AS sourceAttributedLabel,
    channelLabelValue AS channelAttributedLabel,
    FIRST_VALUE(sourceLabelValue) OVER (
      PARTITION BY visitorId, bucket ORDER BY startedAt DESC, visitId DESC
    ) AS sourceBucketLabel,
    FIRST_VALUE(channelLabelValue) OVER (
      PARTITION BY visitorId, bucket ORDER BY startedAt DESC, visitId DESC
    ) AS channelBucketLabel
  FROM filtered_visits
),
ranked_visits AS MATERIALIZED (
  SELECT bucket, visitorId, sessionId, sourceAttributedLabel, channelAttributedLabel,
    sourceBucketLabel, channelBucketLabel, COUNT(*) AS visitCount
  FROM ranked_raw
  GROUP BY bucket, visitorId, sessionId, sourceAttributedLabel, channelAttributedLabel,
    sourceBucketLabel, channelBucketLabel
),
`
    : coversWindow
      ? `
ranked_raw AS (
  SELECT
    bucket,
    visitorId,
    sessionId,
    FIRST_VALUE(sourceLabelValue) OVER (
      PARTITION BY visitorId, bucket
      ORDER BY startedAt DESC, visitId DESC
    ) AS sourceBucketLabel,
    FIRST_VALUE(channelLabelValue) OVER (
      PARTITION BY visitorId, bucket
      ORDER BY startedAt DESC, visitId DESC
    ) AS channelBucketLabel
  FROM filtered_visits
  WHERE visitorId != ''
),
bucket_identity AS (
  SELECT
    bucket,
    visitorId,
    sessionId,
    sourceBucketLabel,
    channelBucketLabel,
    COUNT(*) AS visitCount
  FROM ranked_raw
  GROUP BY bucket, visitorId, sessionId, sourceBucketLabel, channelBucketLabel
),
ranked_visits AS MATERIALIZED (
  SELECT
    *,
    FIRST_VALUE(sourceBucketLabel) OVER (
      PARTITION BY visitorId ORDER BY bucket DESC
    ) AS sourceGlobalLabel,
    FIRST_VALUE(channelBucketLabel) OVER (
      PARTITION BY visitorId ORDER BY bucket DESC
    ) AS channelGlobalLabel
  FROM bucket_identity
),
`
      : `
ranked_raw AS (
  SELECT
    bucket,
    visitId,
    visitorId,
    sessionId,
    FIRST_VALUE(sourceLabelValue) OVER (
      PARTITION BY visitorId
      ORDER BY startedAt DESC, visitId DESC
    ) AS sourceGlobalLabel,
    FIRST_VALUE(sourceLabelValue) OVER (
      PARTITION BY bucket, visitorId
      ORDER BY startedAt DESC, visitId DESC
    ) AS sourceBucketLabel,
    FIRST_VALUE(channelLabelValue) OVER (
      PARTITION BY visitorId
      ORDER BY startedAt DESC, visitId DESC
    ) AS channelGlobalLabel,
    FIRST_VALUE(channelLabelValue) OVER (
      PARTITION BY bucket, visitorId
      ORDER BY startedAt DESC, visitId DESC
    ) AS channelBucketLabel
  FROM filtered_visits
  WHERE visitorId != ''
),
ranked_visits AS MATERIALIZED (
  SELECT
    bucket,
    visitorId,
    sessionId,
    sourceGlobalLabel,
    sourceBucketLabel,
    channelGlobalLabel,
    channelBucketLabel,
    COUNT(*) AS visitCount
  FROM ranked_raw
  GROUP BY
    bucket, visitorId, sessionId, sourceGlobalLabel, sourceBucketLabel,
    channelGlobalLabel, channelBucketLabel
),
`;
  const sql = `
WITH
${source.ctes},
filtered_visits AS NOT MATERIALIZED (
  SELECT
    ${bucket.sql} AS bucket,
    visit_id AS visitId,
    started_at AS startedAt,
    ${sessionAttributedLabelSql(source.relation, first.labelExpr)} AS sourceLabelValue,
    ${sessionAttributedLabelSql(source.relation, second.labelExpr)} AS channelLabelValue,
    visitor_id AS visitorId,
    session_id AS sessionId
  FROM ${source.relation}
  ${source.filterClause}
),
${rankedVisits}
source_top_aggregate AS (
  SELECT
    ${sourceAggregateLabel} AS label,
    SUM(visitCount) AS views,
    count(DISTINCT NULLIF(visitorId, '')) AS visitors,
    count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  WHERE ${sourceAggregateLabel} != ''
  GROUP BY ${sourceAggregateLabel}
),
source_top_rows AS (
  SELECT
    label,
    views,
    visitors,
    sessions,
    ROW_NUMBER() OVER (
      ORDER BY visitors DESC, views DESC, sessions DESC, label ASC
    ) AS rowOrder
  FROM source_top_aggregate
  ORDER BY visitors DESC, views DESC, sessions DESC, label ASC
  LIMIT ?
),
source_series_rows AS (
  SELECT label, views, visitors, sessions
  FROM source_top_rows
  WHERE label != '${SHARE_TREND_OTHER_TOKEN}'
  UNION ALL
  SELECT
    '${SHARE_TREND_OTHER_TOKEN}' AS label,
    SUM(visitCount) AS views,
    count(DISTINCT NULLIF(ranked_visits.visitorId, '')) AS visitors,
    count(DISTINCT CASE WHEN ranked_visits.sessionId != '' THEN ranked_visits.sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  LEFT JOIN source_top_rows
    ON source_top_rows.label = ranked_visits.${sourceAggregateLabel}
  WHERE source_top_rows.label IS NULL OR source_top_rows.label = '${SHARE_TREND_OTHER_TOKEN}'
  HAVING count(*) > 0
),
source_bucket_rows AS (
  SELECT
    ranked_visits.bucket AS bucket,
    COALESCE(source_top_rows.label, '${SHARE_TREND_OTHER_TOKEN}') AS label,
    SUM(visitCount) AS views,
    count(DISTINCT NULLIF(ranked_visits.visitorId, '')) AS visitors,
    count(DISTINCT CASE WHEN ranked_visits.sessionId != '' THEN ranked_visits.sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  LEFT JOIN source_top_rows
    ON source_top_rows.label = ranked_visits.sourceBucketLabel
  ${acquisition ? "WHERE ranked_visits.visitorId != '' AND ranked_visits.bucket IS NOT NULL" : ""}
  GROUP BY ranked_visits.bucket, label
),
channel_top_aggregate AS (
  SELECT
    ${channelAggregateLabel} AS label,
    SUM(visitCount) AS views,
    count(DISTINCT NULLIF(visitorId, '')) AS visitors,
    count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  WHERE ${channelAggregateLabel} != ''
  GROUP BY ${channelAggregateLabel}
),
channel_top_rows AS (
  SELECT
    label,
    views,
    visitors,
    sessions,
    ROW_NUMBER() OVER (
      ORDER BY visitors DESC, views DESC, sessions DESC, label ASC
    ) AS rowOrder
  FROM channel_top_aggregate
  ORDER BY visitors DESC, views DESC, sessions DESC, label ASC
  LIMIT ?
),
channel_series_rows AS (
  SELECT label, views, visitors, sessions
  FROM channel_top_rows
  WHERE label != '${SHARE_TREND_OTHER_TOKEN}'
  UNION ALL
  SELECT
    '${SHARE_TREND_OTHER_TOKEN}' AS label,
    SUM(visitCount) AS views,
    count(DISTINCT NULLIF(ranked_visits.visitorId, '')) AS visitors,
    count(DISTINCT CASE WHEN ranked_visits.sessionId != '' THEN ranked_visits.sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  LEFT JOIN channel_top_rows
    ON channel_top_rows.label = ranked_visits.${channelAggregateLabel}
  WHERE channel_top_rows.label IS NULL OR channel_top_rows.label = '${SHARE_TREND_OTHER_TOKEN}'
  HAVING count(*) > 0
),
channel_bucket_rows AS (
  SELECT
    ranked_visits.bucket AS bucket,
    COALESCE(channel_top_rows.label, '${SHARE_TREND_OTHER_TOKEN}') AS label,
    SUM(visitCount) AS views,
    count(DISTINCT NULLIF(ranked_visits.visitorId, '')) AS visitors,
    count(DISTINCT CASE WHEN ranked_visits.sessionId != '' THEN ranked_visits.sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  LEFT JOIN channel_top_rows
    ON channel_top_rows.label = ranked_visits.channelBucketLabel
  ${acquisition ? "WHERE ranked_visits.visitorId != '' AND ranked_visits.bucket IS NOT NULL" : ""}
  GROUP BY ranked_visits.bucket, label
)
SELECT
  json_object(
    'top', (
      SELECT json_group_array(json_object(
        'label', label,
        'views', views,
        'visitors', visitors,
        'sessions', sessions
      ))
      FROM (
        SELECT label, views, visitors, sessions
        FROM source_top_rows
        ORDER BY rowOrder ASC
      )
    ),
    'series', (
      SELECT json_group_array(json_object(
        'label', label,
        'views', views,
        'visitors', visitors,
        'sessions', sessions
      ))
      FROM source_series_rows
    ),
    'buckets', (
      SELECT json_group_array(json_object(
        'bucket', bucket,
        'label', label,
        'views', views,
        'visitors', visitors,
        'sessions', sessions
      ))
      FROM source_bucket_rows
    )
  ) AS source,
  json_object(
    'top', (
      SELECT json_group_array(json_object(
        'label', label,
        'views', views,
        'visitors', visitors,
        'sessions', sessions
      ))
      FROM (
        SELECT label, views, visitors, sessions
        FROM channel_top_rows
        ORDER BY rowOrder ASC
      )
    ),
    'series', (
      SELECT json_group_array(json_object(
        'label', label,
        'views', views,
        'visitors', visitors,
        'sessions', sessions
      ))
      FROM channel_series_rows
    ),
    'buckets', (
      SELECT json_group_array(json_object(
        'bucket', bucket,
        'label', label,
        'views', views,
        'visitors', visitors,
        'sessions', sessions
      ))
      FROM channel_bucket_rows
    )
  ) AS channel
`;
  const rows = await queryD1All<ShareTrendQueryRow>(env, sql, [
    ...source.bindings,
    ...bucket.bindings,
    ...source.filterBindings,
    normalizedLimit,
    normalizedLimit,
  ]);

  const row = rows[0];
  return {
    source: mapShareTrendRows(
      combinedShareTrendRows(row?.source),
      buckets,
      first.fallbackKeyBase,
      acquisition,
    ),
    channel: mapShareTrendRows(
      combinedShareTrendRows(row?.channel),
      buckets,
      second.fallbackKeyBase,
      acquisition,
    ),
  };
}

export function queryReferrerAndChannelTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  limit: number,
): Promise<ReferrerAndChannelTrendResult> {
  return queryPairedShareTrendsFromD1(
    env,
    siteId,
    window,
    interval,
    filters,
    limit,
    referrerDomainDimensionDefinition(),
    {
      labelExpr: buildTrafficChannelSqlExpression(),
      fallbackKeyBase: "channel",
    },
  );
}

export function queryClientDimensionTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  dimension: ClientDimensionKey,
  limit: number,
): Promise<ShareTrendResult> {
  return readVisitReport(
    env,
    siteId,
    window,
    filters,
    shareTrendReport(interval, limit, clientDimensionDefinition(dimension)),
  );
}

export async function queryUtmDimensionTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  dimension: UtmDimensionKey,
  limit: number,
): Promise<{
  series: BrowserTrendSeriesRow[];
  data: BrowserTrendPointRow[];
}> {
  const definition = utmDimensionDefinition(dimension);
  return queryShareTrendFromD1(
    env,
    siteId,
    window,
    interval,
    filters,
    limit,
    definition.labelExpr,
    definition.fallbackKeyBase,
  );
}

export async function queryReferrerTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  limit: number,
): Promise<{
  series: BrowserTrendSeriesRow[];
  data: BrowserTrendPointRow[];
}> {
  const definition = referrerDomainDimensionDefinition();
  return queryShareTrendFromD1(
    env,
    siteId,
    window,
    interval,
    filters,
    limit,
    definition.labelExpr,
    definition.fallbackKeyBase,
  );
}
