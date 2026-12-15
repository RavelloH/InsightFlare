import type {
  BrowserCrossBreakdownDimensionDataRow,
  BrowserCrossBreakdownDimensionRow,
  BrowserCrossBreakdownItemRow,
  ClientCrossAggregateRow,
  FilterDocument,
  QueryWindow,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import {
  appendSqlConditions,
  CLIENT_CROSS_OTHER_PRIMARY_TOKEN,
  CLIENT_CROSS_OTHER_SECONDARY_TOKEN,
  CLIENT_CROSS_UNKNOWN_TOKEN,
  queryD1All,
  sessionAttributedLabelSql,
  SHARE_TREND_OTHER_LABEL,
  shareTrendSeriesKey,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import type { Env } from "@/lib/edge/types";

import { technologyVisitSource } from "./scoped-source";

interface DimensionDefinition {
  labelExpr: string;
  fallbackKeyBase: string;
}

export async function queryCrossDimensionFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  primaryLimit: number,
  secondaryLimit: number,
  primaryDimension: DimensionDefinition,
  secondaryDimension: DimensionDefinition,
): Promise<BrowserCrossBreakdownDimensionDataRow> {
  const source = technologyVisitSource(siteId, window, filters);
  const normalizedPrimaryLimit = Math.min(Math.max(1, primaryLimit), 12);
  const normalizedSecondaryLimit = Math.min(Math.max(1, secondaryLimit), 8);
  const primaryExpr = sessionAttributedLabelSql(
    source.relation,
    primaryDimension.labelExpr,
  );
  const secondaryExpr = sessionAttributedLabelSql(
    source.relation,
    secondaryDimension.labelExpr,
  );
  const normalizedSecondaryExpr = `CASE WHEN ${secondaryExpr} != '' THEN ${secondaryExpr} ELSE '${CLIENT_CROSS_UNKNOWN_TOKEN}' END`;

  // Every aggregate excludes an empty primary label. Apply that predicate
  // before materializing the shared observations, particularly for sparse UTM
  // and query-string dimensions. Secondary unknowns still participate.
  const filterClause = appendSqlConditions(source.filterClause, [
    `(${primaryExpr}) != ''`,
  ]);
  const sql = `
WITH
${source.ctes},
filtered_visits AS MATERIALIZED (
  SELECT
    ${primaryExpr} AS primaryValue,
    ${normalizedSecondaryExpr} AS secondaryValue,
    visitor_id AS visitorId,
    session_id AS sessionId
  FROM ${source.relation}
  ${filterClause}
),
top_primary_aggregate AS (
  SELECT
    primaryValue,
    count(*) AS views,
    count(DISTINCT CASE WHEN visitorId != '' THEN visitorId ELSE NULL END) AS visitors,
    count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END) AS sessions
  FROM filtered_visits
  GROUP BY primaryValue
),
top_primary_rows AS (
  SELECT
    primaryValue,
    views,
    visitors,
    sessions,
    ROW_NUMBER() OVER (
      ORDER BY visitors DESC, views DESC, sessions DESC, primaryValue ASC
    ) AS rowOrder
  FROM top_primary_aggregate
  ORDER BY visitors DESC, views DESC, sessions DESC, primaryValue ASC
  LIMIT ?
),
top_secondary_aggregate AS (
  SELECT
    secondaryValue,
    count(*) AS views,
    count(DISTINCT CASE WHEN visitorId != '' THEN visitorId ELSE NULL END) AS visitors,
    count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END) AS sessions
  FROM filtered_visits
  GROUP BY secondaryValue
),
top_secondary_rows AS (
  SELECT
    secondaryValue,
    views,
    visitors,
    sessions,
    ROW_NUMBER() OVER (
      ORDER BY visitors DESC, views DESC, sessions DESC, secondaryValue ASC
    ) AS rowOrder
  FROM top_secondary_aggregate
  ORDER BY visitors DESC, views DESC, sessions DESC, secondaryValue ASC
  LIMIT ?
),
normalized_visits AS (
  SELECT
    CASE
      WHEN primaryValue IN (
        SELECT primaryValue
        FROM top_primary_rows
        WHERE primaryValue != '' AND visitors > 0
      ) THEN primaryValue
      ELSE '${CLIENT_CROSS_OTHER_PRIMARY_TOKEN}'
    END AS primaryBucket,
    CASE
      WHEN secondaryValue IN (
        SELECT secondaryValue
        FROM top_secondary_rows
        WHERE visitors > 0
      ) THEN secondaryValue
      ELSE '${CLIENT_CROSS_OTHER_SECONDARY_TOKEN}'
    END AS secondaryBucket,
    visitorId,
    sessionId
  FROM filtered_visits
),
pair_rows AS (
  SELECT
    primaryBucket AS primaryValue,
    secondaryBucket AS secondaryValue,
    count(*) AS views,
    count(DISTINCT CASE WHEN visitorId != '' THEN visitorId ELSE NULL END) AS visitors,
    count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END) AS sessions
  FROM normalized_visits
  GROUP BY primaryBucket, secondaryBucket
),
-- Keep each compound SELECT within the D1 term limit.
ranked_tagged_rows AS (
  SELECT
    'primary' AS rowType,
    primaryValue,
    NULL AS secondaryValue,
    views,
    visitors,
    sessions,
    rowOrder
  FROM top_primary_rows
  UNION ALL
  SELECT
    'secondary' AS rowType,
    NULL AS primaryValue,
    secondaryValue,
    views,
    visitors,
    sessions,
    rowOrder
  FROM top_secondary_rows
  UNION ALL
  SELECT
    'pair' AS rowType,
    primaryValue,
    secondaryValue,
    views,
    visitors,
    sessions,
    0 AS rowOrder
  FROM pair_rows
),
summary_tagged_rows AS (
  SELECT
    'other-primary' AS rowType,
    '${CLIENT_CROSS_OTHER_PRIMARY_TOKEN}' AS primaryValue,
    NULL AS secondaryValue,
    count(*) AS views,
    count(DISTINCT CASE WHEN visitorId != '' THEN visitorId ELSE NULL END) AS visitors,
    count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END) AS sessions,
    0 AS rowOrder
  FROM normalized_visits
  WHERE primaryBucket = '${CLIENT_CROSS_OTHER_PRIMARY_TOKEN}'
  UNION ALL
  SELECT
    'other-secondary' AS rowType,
    NULL AS primaryValue,
    '${CLIENT_CROSS_OTHER_SECONDARY_TOKEN}' AS secondaryValue,
    count(*) AS views,
    count(DISTINCT CASE WHEN visitorId != '' THEN visitorId ELSE NULL END) AS visitors,
    count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END) AS sessions,
    0 AS rowOrder
  FROM normalized_visits
  WHERE secondaryBucket = '${CLIENT_CROSS_OTHER_SECONDARY_TOKEN}'
  UNION ALL
  SELECT
    'total' AS rowType,
    NULL AS primaryValue,
    NULL AS secondaryValue,
    count(*) AS views,
    count(DISTINCT CASE WHEN visitorId != '' THEN visitorId ELSE NULL END) AS visitors,
    count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END) AS sessions,
    0 AS rowOrder
  FROM normalized_visits
),
tagged_rows AS (
  SELECT * FROM ranked_tagged_rows
  UNION ALL
  SELECT * FROM summary_tagged_rows
)
SELECT rowType, primaryValue, secondaryValue, views, visitors, sessions
FROM tagged_rows
ORDER BY rowType ASC, rowOrder ASC, primaryValue ASC, secondaryValue ASC
`;
  const queryRows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...source.bindings,
    ...source.filterBindings,
    normalizedPrimaryLimit,
    normalizedSecondaryLimit,
  ]);
  const topPrimaryRows = queryRows
    .filter((row) => row.rowType === "primary")
    .map((row) => ({
      value: String(row.primaryValue ?? "").trim(),
      views: Number(row.views ?? 0),
      visitors: Number(row.visitors ?? 0),
      sessions: Number(row.sessions ?? 0),
    }))
    .filter((row) => row.value.length > 0 && row.visitors > 0);

  if (topPrimaryRows.length === 0) {
    return {
      columns: [],
      rows: [],
      totalVisitors: 0,
    };
  }

  const topSecondaryRows = queryRows
    .filter((row) => row.rowType === "secondary")
    .map((row) => ({
      value:
        String(row.secondaryValue ?? "").trim() || CLIENT_CROSS_UNKNOWN_TOKEN,
      views: Number(row.views ?? 0),
      visitors: Number(row.visitors ?? 0),
      sessions: Number(row.sessions ?? 0),
    }))
    .filter((row) => row.visitors > 0);

  if (topSecondaryRows.length === 0) {
    return {
      columns: [],
      rows: [],
      totalVisitors: 0,
    };
  }

  const pairRows = queryRows
    .filter((row) => row.rowType === "pair")
    .map(
      (row) =>
        ({
          primary: String(row.primaryValue ?? "").trim(),
          secondary: String(row.secondaryValue ?? "").trim(),
          views: Number(row.views ?? 0),
          visitors: Number(row.visitors ?? 0),
          sessions: Number(row.sessions ?? 0),
        }) satisfies ClientCrossAggregateRow,
    )
    .filter(
      (row) =>
        row.primary.length > 0 && row.secondary.length > 0 && row.visitors > 0,
    );

  const rowBuckets = new Map<
    string,
    Map<string, { views: number; visitors: number; sessions: number }>
  >();
  for (const row of pairRows) {
    const cells = rowBuckets.get(row.primary) ?? new Map();
    cells.set(row.secondary, {
      views: row.views,
      visitors: row.visitors,
      sessions: row.sessions,
    });
    rowBuckets.set(row.primary, cells);
  }
  const totals = (kind: string) => {
    const row = queryRows.find((row) => row.rowType === kind);
    return {
      views: Number(row?.views ?? 0),
      visitors: Number(row?.visitors ?? 0),
      sessions: Number(row?.sessions ?? 0),
    };
  };
  const otherRow = totals("other-primary");
  const otherColumn = totals("other-secondary");

  const columnKeySet = new Set<string>(["other", "unknown"]);
  const columnDescriptors: Array<{
    bucket: string;
    item: BrowserCrossBreakdownItemRow;
  }> = topSecondaryRows.map((row) => {
    if (row.value === CLIENT_CROSS_UNKNOWN_TOKEN) {
      return {
        bucket: row.value,
        item: {
          key: "unknown",
          label: "Unknown",
          views: row.views,
          visitors: row.visitors,
          sessions: row.sessions,
          isUnknown: true,
        } satisfies BrowserCrossBreakdownItemRow,
      };
    }

    return {
      bucket: row.value,
      item: {
        key: shareTrendSeriesKey(
          row.value,
          columnKeySet,
          secondaryDimension.fallbackKeyBase,
        ),
        label: row.value,
        views: row.views,
        visitors: row.visitors,
        sessions: row.sessions,
      } satisfies BrowserCrossBreakdownItemRow,
    };
  });

  if (otherColumn.visitors > 0) {
    columnDescriptors.push({
      bucket: CLIENT_CROSS_OTHER_SECONDARY_TOKEN,
      item: {
        key: "other",
        label: SHARE_TREND_OTHER_LABEL,
        views: otherColumn.views,
        visitors: otherColumn.visitors,
        sessions: otherColumn.sessions,
        isOther: true,
      } satisfies BrowserCrossBreakdownItemRow,
    });
  }

  const rowKeySet = new Set<string>(["other"]);
  const rowDescriptors: Array<{
    bucket: string;
    item: BrowserCrossBreakdownItemRow;
  }> = topPrimaryRows.map((row) => ({
    bucket: row.value,
    item: {
      key: shareTrendSeriesKey(
        row.value,
        rowKeySet,
        primaryDimension.fallbackKeyBase,
      ),
      label: row.value,
      views: row.views,
      visitors: row.visitors,
      sessions: row.sessions,
    } satisfies BrowserCrossBreakdownItemRow,
  }));

  if (otherRow.visitors > 0) {
    rowDescriptors.push({
      bucket: CLIENT_CROSS_OTHER_PRIMARY_TOKEN,
      item: {
        key: "other",
        label: SHARE_TREND_OTHER_LABEL,
        views: otherRow.views,
        visitors: otherRow.visitors,
        sessions: otherRow.sessions,
        isOther: true,
      } satisfies BrowserCrossBreakdownItemRow,
    });
  }

  const columns = columnDescriptors.map((column) => column.item);
  const rows = rowDescriptors
    .map((row) => {
      const bucket = rowBuckets.get(row.bucket);
      const cells = columnDescriptors.map((column) => {
        const cell = bucket?.get(column.bucket) ?? {
          views: 0,
          visitors: 0,
          sessions: 0,
        };
        return {
          key: column.item.key,
          label: column.item.label,
          views: cell.views,
          visitors: cell.visitors,
          sessions: cell.sessions,
          ...(column.item.isOther ? { isOther: true } : {}),
          ...(column.item.isUnknown ? { isUnknown: true } : {}),
        } satisfies BrowserCrossBreakdownItemRow;
      });

      return {
        ...row.item,
        cells,
      } satisfies BrowserCrossBreakdownDimensionRow;
    })
    .filter((row) => row.visitors > 0);

  return {
    columns,
    rows,
    totalVisitors: totals("total").visitors,
  };
}
