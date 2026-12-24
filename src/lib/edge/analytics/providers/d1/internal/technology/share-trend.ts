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
  clientDimensionDefinition,
  referrerDomainDimensionDefinition,
  SHARE_TREND_OTHER_KEY,
  SHARE_TREND_OTHER_LABEL,
  SHARE_TREND_OTHER_TOKEN,
  shareTrendSeriesKey,
  timeBucketTimestamp,
  utmDimensionDefinition,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import type { Env } from "@/lib/edge/types";

import {
  readVisitReport,
  readVisitReports,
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

/** The values on top, all others together, and the visitors per bucket. */
function shareTrendRowsSql({
  slot,
  limit,
  groups,
  label,
  counts,
  buckets,
}: {
  slot: number;
  limit: number;
  groups: string;
  label: string;
  counts: string;
  buckets: string;
}) {
  return {
    ctes: `
top_rows_${slot} AS (
  SELECT *, ROW_NUMBER() OVER (
    ORDER BY visitors DESC, views DESC, sessions DESC, label ASC
  ) AS rowOrder
  FROM (
    SELECT ${label} AS label, ${counts}
    FROM ${groups}
    WHERE ${label} != ''
    GROUP BY ${label}
  )
  ORDER BY rowOrder
  LIMIT ?
),
tagged_rows_${slot} AS (
  SELECT 'top' AS rowType, NULL AS bucket, label, views, visitors, sessions, rowOrder
  FROM top_rows_${slot}
  UNION ALL
  SELECT 'series', NULL, '${SHARE_TREND_OTHER_TOKEN}', ${counts}, 0
  FROM ${groups}
  WHERE ${label} NOT IN (
    SELECT label FROM top_rows_${slot} WHERE label != '${SHARE_TREND_OTHER_TOKEN}'
  )
  HAVING count(*) > 0
  UNION ALL
  ${buckets}
)`,
    rows: `tagged_rows_${slot}`,
    columns: ["rowType", "bucket", "label", "views", "visitors", "sessions"],
    bindings: [Math.min(Math.max(1, limit), 12)],
  };
}

const readShareTrendRows = (
  rows: readonly ShareTrendQueryRow[],
  buckets: readonly TimeBucket[],
  fallbackKeyBase: string,
  acquisition = false,
) =>
  mapShareTrendRows(
    // The values on top are series with the same numbers.
    rows.flatMap((row) =>
      row.rowType === "top" && row.label !== SHARE_TREND_OTHER_TOKEN
        ? [row, { ...row, rowType: "series" }]
        : [row],
    ),
    [...buckets],
    fallbackKeyBase,
    acquisition,
  );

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
      return shareTrendRowsSql({
        slot,
        limit,
        groups: "ranked_groups",
        label: overall,
        counts,
        buckets: `SELECT 'bucket', bucket, COALESCE(label, '${SHARE_TREND_OTHER_TOKEN}'),
    NULL, count(DISTINCT visitorId), NULL, COALESCE(bucket, -1)
  FROM ranked_groups LEFT JOIN (SELECT label FROM top_rows_${slot})
    ON label = ${inBucket}
  GROUP BY 2, 3`,
      });
    },
    read: (rows, buckets) => readShareTrendRows(rows, buckets, fallbackKeyBase),
  };
}

/**
 * The shares of a value of the session, such as its source. A visitor who came
 * from two sources counts for both in the whole report, and for that of the
 * latest visit in each bucket.
 */
export function sessionShareTrendReport(
  interval: Interval,
  limit: number,
  {
    labelExpr,
    fallbackKeyBase,
  }: { labelExpr: string; fallbackKeyBase: string },
): VisitReport<ShareTrendResult> {
  return {
    interval,
    build: ({ slot, value, valueInBucket }) => {
      const label = value(labelExpr);
      const counts = `sum(visitCount) AS views, ${VISITORS_SQL} AS visitors, ${SESSIONS_SQL} AS sessions`;
      return shareTrendRowsSql({
        slot,
        limit,
        groups: "visit_groups",
        label,
        counts,
        buckets: `SELECT 'bucket', bucket, COALESCE(label, '${SHARE_TREND_OTHER_TOKEN}'),
    NULL, sum(visitors), NULL, bucket
  FROM bucket_visitors LEFT JOIN (SELECT label FROM top_rows_${slot})
    ON label = ${valueInBucket(labelExpr)}
  GROUP BY 2, 3`,
      });
    },
    read: (rows, buckets) =>
      readShareTrendRows(rows, buckets, fallbackKeyBase, true),
  };
}

export async function queryReferrerAndChannelTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  limit: number,
): Promise<ReferrerAndChannelTrendResult> {
  const [source, channel] = await readVisitReports(
    env,
    siteId,
    window,
    filters,
    [
      referrerDomainDimensionDefinition(),
      {
        labelExpr: buildTrafficChannelSqlExpression(),
        fallbackKeyBase: "channel",
      },
    ].map((dimension) => sessionShareTrendReport(interval, limit, dimension)),
  );
  return { source: source!, channel: channel! };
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

export function queryUtmDimensionTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  dimension: UtmDimensionKey,
  limit: number,
): Promise<ShareTrendResult> {
  return readVisitReport(
    env,
    siteId,
    window,
    filters,
    sessionShareTrendReport(interval, limit, utmDimensionDefinition(dimension)),
  );
}

export function queryReferrerTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  limit: number,
): Promise<ShareTrendResult> {
  return readVisitReport(
    env,
    siteId,
    window,
    filters,
    sessionShareTrendReport(
      interval,
      limit,
      referrerDomainDimensionDefinition(),
    ),
  );
}
