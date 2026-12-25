import type {
  BrowserCrossBreakdownDimensionDataRow,
  BrowserCrossBreakdownDimensionRow,
  BrowserCrossBreakdownItemRow,
  ClientCrossAggregateRow,
  FilterDocument,
  QueryWindow,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import {
  CLIENT_CROSS_OTHER_PRIMARY_TOKEN,
  CLIENT_CROSS_OTHER_SECONDARY_TOKEN,
  CLIENT_CROSS_UNKNOWN_TOKEN,
  SHARE_TREND_OTHER_LABEL,
  shareTrendSeriesKey,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import type { Env } from "@/lib/edge/types";

import {
  readVisitReport,
  type ReportRow,
  SESSIONS_SQL,
  VISITORS_SQL,
  type VisitReport,
} from "./visit-reports";

export interface DimensionDefinition {
  labelExpr: string;
  fallbackKeyBase: string;
}

const COUNTS = `sum(visitCount) AS views, ${VISITORS_SQL} AS visitors, ${SESSIONS_SQL} AS sessions`;

/** How the values of one dimension divide between those of another one. */
export function crossReport(
  primaryLimit: number,
  secondaryLimit: number,
  primaryDimension: DimensionDefinition,
  secondaryDimension: DimensionDefinition,
): VisitReport<BrowserCrossBreakdownDimensionDataRow> {
  return {
    build: ({ slot, value }) => {
      const secondary = value(secondaryDimension.labelExpr);
      return {
        ctes: `
-- An empty primary value takes part in none of the numbers.
cross_visits_${slot} AS NOT MATERIALIZED (
  SELECT
    ${value(primaryDimension.labelExpr)} AS primaryValue,
    CASE WHEN ${secondary} != '' THEN ${secondary} ELSE '${CLIENT_CROSS_UNKNOWN_TOKEN}' END AS secondaryValue,
    visitorId, sessionId, visitCount
  FROM visit_groups
  WHERE primaryValue != ''
),
${(["primary", "secondary"] as const)
  .map(
    (side) => `top_${side}_rows_${slot} AS (
  SELECT *, ROW_NUMBER() OVER (
    ORDER BY visitors DESC, views DESC, sessions DESC, ${side}Value ASC
  ) AS rowOrder
  FROM (
    SELECT ${side}Value, ${COUNTS}
    FROM cross_visits_${slot}
    GROUP BY ${side}Value
  )
  ORDER BY rowOrder
  LIMIT ?
)`,
  )
  .join(",\n")},
normalized_visits_${slot} AS (
  SELECT
    CASE
      WHEN primaryValue IN (
        SELECT primaryValue FROM top_primary_rows_${slot} WHERE visitors > 0
      ) THEN primaryValue
      ELSE '${CLIENT_CROSS_OTHER_PRIMARY_TOKEN}'
    END AS primaryBucket,
    CASE
      WHEN secondaryValue IN (
        SELECT secondaryValue FROM top_secondary_rows_${slot} WHERE visitors > 0
      ) THEN secondaryValue
      ELSE '${CLIENT_CROSS_OTHER_SECONDARY_TOKEN}'
    END AS secondaryBucket,
    visitorId, sessionId, visitCount
  FROM cross_visits_${slot}
),
tagged_rows_${slot} AS (
  SELECT 'primary' AS rowType, primaryValue, NULL AS secondaryValue,
    views, visitors, sessions, rowOrder
  FROM top_primary_rows_${slot}
  UNION ALL
  SELECT 'secondary', NULL, secondaryValue, views, visitors, sessions, rowOrder
  FROM top_secondary_rows_${slot}
  UNION ALL
  SELECT part.value,
    CASE part.value WHEN 'pair' THEN primaryBucket END AS primaryKey,
    CASE part.value WHEN 'pair' THEN secondaryBucket END AS secondaryKey,
    ${COUNTS}, 0
  FROM normalized_visits_${slot}
    CROSS JOIN json_each('["pair","other-primary","other-secondary","total"]') part
  WHERE CASE part.value
    WHEN 'other-primary' THEN primaryBucket = '${CLIENT_CROSS_OTHER_PRIMARY_TOKEN}'
    WHEN 'other-secondary' THEN secondaryBucket = '${CLIENT_CROSS_OTHER_SECONDARY_TOKEN}'
    ELSE 1 END
  GROUP BY part.value, primaryKey, secondaryKey
)`,
        rows: `tagged_rows_${slot}`,
        columns: [
          "rowType",
          "primaryValue",
          "secondaryValue",
          "views",
          "visitors",
          "sessions",
        ],
        bindings: [
          Math.min(Math.max(1, primaryLimit), 12),
          Math.min(Math.max(1, secondaryLimit), 8),
        ],
      };
    },
    read: (rows) => readCross(rows, primaryDimension, secondaryDimension),
  };
}

export function queryCrossDimensionFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  primaryLimit: number,
  secondaryLimit: number,
  primaryDimension: DimensionDefinition,
  secondaryDimension: DimensionDefinition,
): Promise<BrowserCrossBreakdownDimensionDataRow> {
  return readVisitReport(
    env,
    siteId,
    window,
    filters,
    crossReport(
      primaryLimit,
      secondaryLimit,
      primaryDimension,
      secondaryDimension,
    ),
  );
}

function readCross(
  queryRows: readonly ReportRow[],
  primaryDimension: DimensionDefinition,
  secondaryDimension: DimensionDefinition,
): BrowserCrossBreakdownDimensionDataRow {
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
