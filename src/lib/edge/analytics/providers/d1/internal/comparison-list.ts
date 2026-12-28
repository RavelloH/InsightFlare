import {
  compareMetricProjections,
  type ComparisonBreakdownQuery,
  type ComparisonBreakdownResult,
  type ComparisonBreakdownSortKey,
  type ComparisonMetricKey,
  type FilterDocument,
} from "@/lib/edge/analytics/contract";
import type { Env } from "@/lib/edge/types";

import { buildTrafficChannelCaseSql } from "./channels";
import {
  buildVisitFilterSql,
  buildVisitSourceCte,
  queryD1All,
  type QueryWindow,
  visitSourceBindings,
} from "./core";
import { sessionEntryRollupSql } from "./core-dimensions";
import { scopedDatasetFor } from "./scoped-dataset";

const METRICS = ["views", "sessions", "visitors"] as const;

interface ComparisonSide {
  readonly window: QueryWindow;
  readonly filters: FilterDocument;
}

/** The groups of one range, as the pages, referrers and channels views have them. */
function rollup(
  siteId: string,
  { window, filters }: ComparisonSide,
  dimension: string,
) {
  const dataset = scopedDatasetFor(siteId, window, filters);
  const filter = dataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const grouped =
    dimension === "page.path"
      ? `SELECT pathname AS value, count(*) AS views,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
  FROM filtered_visits
  GROUP BY pathname`
      : sessionEntryRollupSql(
          "filtered_visits",
          dimension === "referrer.domain"
            ? "referrer_host"
            : buildTrafficChannelCaseSql(),
        );
  return {
    // A scope of its own, as both ranges use the same names.
    sql: `(
  WITH ${dataset?.ctes ?? buildVisitSourceCte()},
  filtered_visits AS (
    SELECT * FROM ${dataset?.visitRelation ?? "visit_source"}
    ${filter?.clause ?? ""}
  )
  SELECT * FROM (${grouped})
)`,
    bindings: dataset
      ? dataset.bindings.map((binding) => binding.value)
      : [...visitSourceBindings(siteId, window), ...(filter?.bindings ?? [])],
  };
}

/** Null is not comparable, and stays last in either direction. */
function sortSql(by: ComparisonBreakdownQuery["sort"]["by"]): string {
  if (by === "key") return "value";
  const [side, metric, kind] = by.split(".");
  if (side !== "change") return `${side}_${metric}`;
  const [current, reference] = [`current_${metric}`, `reference_${metric}`];
  return kind === "absolute"
    ? `${current} - ${reference}`
    : `CASE WHEN ${reference} != 0 THEN (${current} - ${reference}) * 1.0 / ${reference}
      WHEN ${current} = 0 THEN 0.0 END`;
}

/**
 * One page of the values that either range has, with the counts of both. The
 * database joins, sorts and cuts them, because a site can have more paths than
 * a Worker should read for one page of them.
 */
export async function queryComparisonListFromD1(
  env: Env,
  siteId: string,
  current: ComparisonSide,
  reference: ComparisonSide,
  query: Pick<
    ComparisonBreakdownQuery,
    "dimension" | "limit" | "sort" | "search"
  >,
  after?: ComparisonBreakdownSortKey | null,
): Promise<ComparisonBreakdownResult> {
  const sides = [
    rollup(siteId, current, query.dimension),
    rollup(siteId, reference, query.dimension),
  ] as const;
  const search = query.search?.trim().toLowerCase();
  const direction = query.sort.direction === "asc" ? "ASC" : "DESC";
  const beyond = direction === "ASC" ? ">" : "<";
  const cursor = !after
    ? { sql: "", bindings: [] }
    : after.value === null
      ? {
          sql: "WHERE sort_value IS NULL AND value > ?",
          bindings: [after.key],
        }
      : {
          sql: `WHERE sort_value ${beyond} ? OR (sort_value = ? AND value > ?) OR sort_value IS NULL`,
          bindings: [after.value, after.value, after.key],
        };
  const sql = `
WITH ranges AS (
  SELECT value, views AS current_views, sessions AS current_sessions, visitors AS current_visitors,
    0 AS reference_views, 0 AS reference_sessions, 0 AS reference_visitors
  FROM ${sides[0].sql}
  UNION ALL
  SELECT value, 0, 0, 0, views, sessions, visitors
  FROM ${sides[1].sql}
),
compared AS (
  SELECT value, ${["current", "reference"]
    .flatMap((side) => METRICS.map((metric) => `${side}_${metric}`))
    .map((column) => `sum(${column}) AS ${column}`)
    .join(", ")}
  FROM ranges
  ${search ? "WHERE LOWER(value) LIKE ? ESCAPE '\\'" : ""}
  GROUP BY value
),
sorted AS (SELECT *, ${sortSql(query.sort.by)} AS sort_value FROM compared)
SELECT * FROM sorted
${cursor.sql}
ORDER BY sort_value IS NULL, sort_value ${direction}, value ASC
LIMIT ?
`;
  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...sides[0].bindings,
    ...sides[1].bindings,
    ...(search ? [`%${search.replace(/[\\%_]/g, "\\$&")}%`] : []),
    ...cursor.bindings,
    query.limit,
  ]);
  return {
    items: rows.map((row) => {
      const counts = (side: string) =>
        Object.fromEntries(
          METRICS.map((metric) => [metric, Number(row[`${side}_${metric}`])]),
        ) as Record<ComparisonMetricKey, number>;
      const [current, reference] = [counts("current"), counts("reference")];
      const key = String(row.value ?? "");
      return {
        key,
        label: key,
        current,
        reference,
        change: compareMetricProjections(current, reference, METRICS),
      };
    }),
    complete: true,
  };
}
