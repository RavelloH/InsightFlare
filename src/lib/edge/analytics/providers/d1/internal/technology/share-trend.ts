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
  SHARE_TREND_OTHER_KEY,
  SHARE_TREND_OTHER_LABEL,
  SHARE_TREND_OTHER_TOKEN,
  shareTrendSeriesKey,
  timeBucketCase,
  timeBucketTimestamp,
  utmDimensionDefinition,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import type { Env } from "@/lib/edge/types";
import type {
  ShareBucketIdentity,
  ShareBucketSeed,
} from "@/lib/realtime/share-trend-projection";

import { technologyVisitSource } from "./scoped-source";

export interface ShareTrendResult {
  series: BrowserTrendSeriesRow[];
  data: BrowserTrendPointRow[];
  partialSeed?: ShareBucketSeed;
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
): ShareTrendResult {
  const topRows = rows
    .filter((row) => String(row.rowType ?? "") === "top")
    .map((row) => ({
      label: String(row.label ?? "").trim(),
      views: Number(row.views ?? 0),
      visitors: Number(row.visitors ?? 0),
      sessions: Number(row.sessions ?? 0),
    }))
    .filter((row) => row.label.length > 0 && row.visitors > 0);
  const seriesRows = rows
    .filter((row) => String(row.rowType ?? "") === "series")
    .map((row) => ({
      label: String(row.label ?? "").trim(),
      views: Number(row.views ?? 0),
      visitors: Number(row.visitors ?? 0),
      sessions: Number(row.sessions ?? 0),
    }))
    .filter((row) => row.label.length > 0 && row.visitors > 0);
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
    if (!row || row.visitors <= 0) continue;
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
  if (otherRow && otherRow.visitors > 0) {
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

const SHARE_SEED_MAX_IDENTITIES = 512;
const SHARE_SEED_MAX_BYTES = 64 * 1024;
const validSeedId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 128 &&
  !/[^!-~]/.test(value);

/** Identity rows are internal and must never be included in an ordinary or public response. */
function readShareBucketSeed(
  rows: ShareTrendQueryRow[],
  result: ShareTrendResult,
  bucket: TimeBucket,
  cut: number,
): ShareBucketSeed | undefined {
  const members = rows.filter((row) => row.rowType === "seed");
  if (members.length > SHARE_SEED_MAX_IDENTITIES) return undefined;
  const point = result.data.find((row) => row.bucket === bucket.index) ?? {
    bucket: bucket.index,
    timestampMs: bucket.startMs,
    totalVisitors: 0,
    visitorsBySeries: {},
  };
  if (point.totalVisitors !== members.length) return undefined;
  const labels = new Map(
    result.series
      .filter((row) => !row.isOther)
      .map((row) => [row.label, row.key]),
  );
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  const identities: ShareBucketIdentity[] = [];
  for (const row of members) {
    const { visitors: id, sessions: visitId, views: at, label } = row;
    if (
      !validSeedId(id) ||
      !validSeedId(visitId) ||
      seen.has(id) ||
      typeof at !== "number" ||
      !Number.isSafeInteger(at) ||
      at < bucket.startMs ||
      at >= cut ||
      typeof label !== "string"
    )
      return undefined;
    seen.add(id);
    const key = labels.get(label.trim()) ?? SHARE_TREND_OTHER_KEY;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    identities.push([id, at, visitId, label]);
  }
  for (const [key, count] of Object.entries(point.visitorsBySeries))
    if (count !== (counts.get(key) ?? 0)) return undefined;
  for (const [key, count] of counts)
    if (point.visitorsBySeries[key] !== count) return undefined;
  const seed = { point, identities };
  return new TextEncoder().encode(JSON.stringify(seed)).length <=
    SHARE_SEED_MAX_BYTES
    ? seed
    : undefined;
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
  options: { compressIdentities?: boolean; capturePartialSeed?: boolean } = {},
): Promise<ShareTrendResult> {
  const source = technologyVisitSource(siteId, window, filters);
  const buckets = buildTimeBuckets(window, interval);
  const bucket = timeBucketCase(buckets, "started_at", {
    compactUniform: true,
  });
  const normalizedLimit = Math.min(Math.max(1, limit), 12);
  const cut = window.endExclusiveMs;
  const last = buckets.at(-1);
  const seedBucket =
    options.capturePartialSeed &&
    filters.root === null &&
    Number.isSafeInteger(cut) &&
    cut >= 0 &&
    cut <= window.nowMs &&
    last &&
    last.startMs < cut &&
    cut < last.endExclusiveMs &&
    buckets.length <= 512
      ? last
      : undefined;
  // A fixed-width integer prefix preserves SQLite timestamp/visit ID ordering.
  // Malformed rows poison the seed rather than silently dropping an identity.
  const seedOrder = seedBucket
    ? `
    CASE WHEN bucket = ${seedBucket.index} THEN CASE
      WHEN typeof(startedAt) = 'integer' AND startedAt >= 0
        AND startedAt <= 9007199254740991
        AND length(CAST(visitId AS BLOB)) BETWEEN 1 AND 128
      THEN printf('%016d', startedAt) || visitId
      ELSE '~' END END AS seedOrder,`
    : "";
  const seedAggregate = seedBucket ? "\n    MAX(seedOrder) AS seedOrder," : "";
  const seedRows = seedBucket
    ? `
  UNION ALL
  SELECT 'seed', ${seedBucket.index},
    CASE WHEN length(CAST(bucketLabel AS BLOB)) <= 512 THEN bucketLabel ELSE NULL END,
    CASE WHEN seedOrder != '~' THEN CAST(substr(seedOrder, 1, 16) AS INTEGER) ELSE NULL END,
    CASE WHEN length(CAST(visitorId AS BLOB)) BETWEEN 1 AND 128 THEN visitorId ELSE NULL END,
    substr(seedOrder, 17), 0
  FROM (
    SELECT visitorId, bucketLabel, MAX(seedOrder) AS seedOrder
    FROM ranked_visits
    WHERE bucket = ${seedBucket.index}
    GROUP BY visitorId, bucketLabel
    LIMIT ${SHARE_SEED_MAX_IDENTITIES + 1}
  )`
    : "";
  // Enable weighted compression only for dimensions with measured benefit.
  // Sparse labels (notably UTM) may not amortize the extra grouping.
  const rankedName = options.compressIdentities
    ? "ranked_raw AS ("
    : "ranked_visits AS MATERIALIZED (";
  const rankedCompression = options.compressIdentities
    ? `ranked_visits AS MATERIALIZED (
  SELECT
    bucket, visitorId, sessionId, globalLabel, bucketLabel,${seedAggregate}
    COUNT(*) AS visitCount
  FROM ranked_raw
  GROUP BY bucket, visitorId, sessionId, globalLabel, bucketLabel
),
`
    : "";
  // A complete calendar lets the latest occupied bucket determine the
  // global label. Truncated plans retain timestamp-based global ranking.
  const bucketFirst =
    options.compressIdentities &&
    buckets.length > 0 &&
    buckets[0]!.startMs <= window.startMs &&
    buckets.at(-1)!.endExclusiveMs >= window.endExclusiveMs;
  const rankedVisits = bucketFirst
    ? `
ranked_raw AS (
  SELECT
    bucket,
    visitorId,
    sessionId,${seedOrder}
    FIRST_VALUE(labelValue) OVER (
      PARTITION BY visitorId, bucket
      ORDER BY startedAt DESC, visitId DESC
    ) AS bucketLabel
  FROM filtered_visits
  WHERE visitorId != ''
),
bucket_identity AS (
  SELECT
    bucket, visitorId, sessionId, bucketLabel,${seedAggregate}
    COUNT(*) AS visitCount
  FROM ranked_raw
  GROUP BY bucket, visitorId, sessionId, bucketLabel
),
ranked_visits AS MATERIALIZED (
  SELECT *,
    FIRST_VALUE(bucketLabel) OVER (
      PARTITION BY visitorId ORDER BY bucket DESC
    ) AS globalLabel
  FROM bucket_identity
),
`
    : `${rankedName}
  SELECT
    bucket,
    visitId,
    visitorId,
    sessionId,${seedOrder}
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
${rankedCompression}`;
  const viewCount = options.compressIdentities ? "SUM(visitCount)" : "count(*)";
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
    ${labelExpr} AS labelValue,
    visitor_id AS visitorId,
    session_id AS sessionId
  FROM ${source.relation}
  ${source.filterClause}
),
${rankedVisits}top_aggregate AS (
  SELECT
    globalLabel AS label,
    ${viewCount} AS views,
    count(DISTINCT visitorId) AS visitors,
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
    count(DISTINCT ranked_visits.visitorId) AS visitors,
    count(DISTINCT CASE WHEN ranked_visits.sessionId != '' THEN ranked_visits.sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  LEFT JOIN top_rows
    ON top_rows.label = ranked_visits.globalLabel
  WHERE top_rows.label IS NULL OR top_rows.label = '${SHARE_TREND_OTHER_TOKEN}'
  HAVING count(*) > 0
),
bucket_rows AS (
  SELECT
    ranked_visits.bucket AS bucket,
    COALESCE(top_rows.label, '${SHARE_TREND_OTHER_TOKEN}') AS label,
    ${viewCount} AS views,
    count(DISTINCT ranked_visits.visitorId) AS visitors,
    count(DISTINCT CASE WHEN ranked_visits.sessionId != '' THEN ranked_visits.sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  LEFT JOIN top_rows
    ON top_rows.label = ranked_visits.bucketLabel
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
  FROM bucket_rows${seedRows}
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
  const result = mapShareTrendRows(rows, buckets, fallbackKeyBase);
  if (seedBucket) {
    const partialSeed = readShareBucketSeed(rows, result, seedBucket, cut);
    if (partialSeed) result.partialSeed = partialSeed;
  }
  return result;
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
  capturePartialSeed = false,
): Promise<ReferrerAndChannelTrendResult> {
  const source = technologyVisitSource(siteId, window, filters);
  const buckets = buildTimeBuckets(window, interval);
  const bucket = timeBucketCase(buckets, "started_at", {
    compactUniform: true,
  });
  const normalizedLimit = Math.min(Math.max(1, limit), 12);
  const cut = window.endExclusiveMs;
  const last = buckets.at(-1);
  const seedBucket =
    capturePartialSeed &&
    filters.root === null &&
    Number.isSafeInteger(cut) &&
    cut >= 0 &&
    cut <= window.nowMs &&
    last &&
    last.startMs < cut &&
    cut < last.endExclusiveMs &&
    buckets.length <= 512
      ? last
      : undefined;
  const seedOrder = seedBucket
    ? `
    CASE WHEN bucket = ${seedBucket.index} THEN CASE
      WHEN typeof(startedAt) = 'integer' AND startedAt >= 0
        AND startedAt <= 9007199254740991
        AND length(CAST(visitId AS BLOB)) BETWEEN 1 AND 128
      THEN printf('%016d', startedAt) || visitId
      ELSE '~' END END AS seedOrder,`
    : "";
  const seedAggregate = seedBucket ? "\n    MAX(seedOrder) AS seedOrder," : "";
  // Both dimensions use the same latest visit identity. Read the bounded
  // joint seed only once, then validate each label against its own chart.
  const seedColumn = seedBucket
    ? `,
  (SELECT CASE WHEN COUNT(*) <= ${SHARE_SEED_MAX_IDENTITIES}
    AND COALESCE(SUM(length(CAST(member AS BLOB))), 0) + COUNT(*) + 2 <= ${2 * SHARE_SEED_MAX_BYTES}
    THEN json_group_array(json(member)) ELSE NULL END
    FROM (SELECT json_object(
    'visitors', CASE WHEN length(CAST(visitorId AS BLOB)) BETWEEN 1 AND 128 THEN visitorId ELSE NULL END,
    'views', CASE WHEN seedOrder != '~' THEN CAST(substr(seedOrder, 1, 16) AS INTEGER) ELSE NULL END,
    'sessions', substr(seedOrder, 17),
    'sourceLabel', CASE WHEN length(CAST(sourceBucketLabel AS BLOB)) <= 512 THEN sourceBucketLabel ELSE NULL END,
    'channelLabel', CASE WHEN length(CAST(channelBucketLabel AS BLOB)) <= 512 THEN channelBucketLabel ELSE NULL END
  ) AS member FROM (
    SELECT visitorId, sourceBucketLabel, channelBucketLabel, MAX(seedOrder) AS seedOrder
    FROM ranked_visits
    WHERE bucket = ${seedBucket.index}
    GROUP BY visitorId, sourceBucketLabel, channelBucketLabel
    LIMIT ${SHARE_SEED_MAX_IDENTITIES + 1}
  ))) AS seed`
    : "";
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
  const rankedVisits = coversWindow
    ? `
ranked_raw AS (
  SELECT
    bucket,
    visitorId,
    sessionId,${seedOrder}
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
    channelBucketLabel,${seedAggregate}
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
    sessionId,${seedOrder}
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
    channelBucketLabel,${seedAggregate}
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
    ${first.labelExpr} AS sourceLabelValue,
    ${second.labelExpr} AS channelLabelValue,
    visitor_id AS visitorId,
    session_id AS sessionId
  FROM ${source.relation}
  ${source.filterClause}
),
${rankedVisits}
source_top_aggregate AS (
  SELECT
    sourceGlobalLabel AS label,
    SUM(visitCount) AS views,
    count(DISTINCT visitorId) AS visitors,
    count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  WHERE sourceGlobalLabel != ''
  GROUP BY sourceGlobalLabel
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
    count(DISTINCT ranked_visits.visitorId) AS visitors,
    count(DISTINCT CASE WHEN ranked_visits.sessionId != '' THEN ranked_visits.sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  LEFT JOIN source_top_rows
    ON source_top_rows.label = ranked_visits.sourceGlobalLabel
  WHERE source_top_rows.label IS NULL OR source_top_rows.label = '${SHARE_TREND_OTHER_TOKEN}'
  HAVING count(*) > 0
),
source_bucket_rows AS (
  SELECT
    ranked_visits.bucket AS bucket,
    COALESCE(source_top_rows.label, '${SHARE_TREND_OTHER_TOKEN}') AS label,
    SUM(visitCount) AS views,
    count(DISTINCT ranked_visits.visitorId) AS visitors,
    count(DISTINCT CASE WHEN ranked_visits.sessionId != '' THEN ranked_visits.sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  LEFT JOIN source_top_rows
    ON source_top_rows.label = ranked_visits.sourceBucketLabel
  GROUP BY ranked_visits.bucket, label
),
channel_top_aggregate AS (
  SELECT
    channelGlobalLabel AS label,
    SUM(visitCount) AS views,
    count(DISTINCT visitorId) AS visitors,
    count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  WHERE channelGlobalLabel != ''
  GROUP BY channelGlobalLabel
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
    count(DISTINCT ranked_visits.visitorId) AS visitors,
    count(DISTINCT CASE WHEN ranked_visits.sessionId != '' THEN ranked_visits.sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  LEFT JOIN channel_top_rows
    ON channel_top_rows.label = ranked_visits.channelGlobalLabel
  WHERE channel_top_rows.label IS NULL OR channel_top_rows.label = '${SHARE_TREND_OTHER_TOKEN}'
  HAVING count(*) > 0
),
channel_bucket_rows AS (
  SELECT
    ranked_visits.bucket AS bucket,
    COALESCE(channel_top_rows.label, '${SHARE_TREND_OTHER_TOKEN}') AS label,
    SUM(visitCount) AS views,
    count(DISTINCT ranked_visits.visitorId) AS visitors,
    count(DISTINCT CASE WHEN ranked_visits.sessionId != '' THEN ranked_visits.sessionId ELSE NULL END) AS sessions
  FROM ranked_visits
  LEFT JOIN channel_top_rows
    ON channel_top_rows.label = ranked_visits.channelBucketLabel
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
  ) AS channel${seedColumn}
`;
  const rows = await queryD1All<ShareTrendQueryRow>(env, sql, [
    ...source.bindings,
    ...bucket.bindings,
    ...source.filterBindings,
    normalizedLimit,
    normalizedLimit,
  ]);

  const row = rows[0];
  const result = {
    source: mapShareTrendRows(
      combinedShareTrendRows(row?.source),
      buckets,
      first.fallbackKeyBase,
    ),
    channel: mapShareTrendRows(
      combinedShareTrendRows(row?.channel),
      buckets,
      second.fallbackKeyBase,
    ),
  };
  if (seedBucket && typeof row?.seed === "string") {
    try {
      const members: unknown = JSON.parse(row.seed);
      if (
        Array.isArray(members) &&
        members.length <= SHARE_SEED_MAX_IDENTITIES &&
        members.every(
          (member) =>
            member && typeof member === "object" && !Array.isArray(member),
        )
      ) {
        for (const [key, label] of [
          ["source", "sourceLabel"],
          ["channel", "channelLabel"],
        ] as const) {
          const partialSeed = readShareBucketSeed(
            members.map((member) => ({
              ...member,
              rowType: "seed",
              label: member[label],
            })),
            result[key],
            seedBucket,
            cut,
          );
          if (partialSeed) result[key].partialSeed = partialSeed;
        }
      }
    } catch {
      // Malformed optional seed cannot compromise either historical result.
    }
  }
  return result;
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

export async function queryClientDimensionTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  dimension: ClientDimensionKey,
  limit: number,
): Promise<{
  series: BrowserTrendSeriesRow[];
  data: BrowserTrendPointRow[];
}> {
  const definition = clientDimensionDefinition(dimension);
  return queryShareTrendFromD1(
    env,
    siteId,
    window,
    interval,
    filters,
    limit,
    definition.labelExpr,
    definition.fallbackKeyBase,
    { compressIdentities: dimension === "browser" },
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
    { compressIdentities: true },
  );
}
