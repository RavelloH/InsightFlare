import { type QueryAudience } from "@/lib/edge/analytics/contract";
import type { Env } from "@/lib/edge/types";

import {
  inVisitReportBatch,
  readVisitReport,
  REFERRER_HOST_SQL,
  type VisitReport,
  visitTableReport,
} from "./technology/visit-reports";
import type {
  FilterDocument,
  QueryWindow,
  ReferrerRow,
  ReferrerSummaryRow,
} from "./core";
import {
  buildVisitFilterSql,
  buildVisitSourceCte,
  queryD1All,
  visitSourceBindings,
} from "./core";
import { sessionEntryRollupSql } from "./core-dimensions";
import type { D1ReadDiagnostics } from "./diagnostics";
import { queryReferrersFromD1, readWithVisitCards } from "./dimensions";
import { pageCursorBinding } from "./pages";
import {
  decodePageCursor,
  encodePageCursor,
  hasExactKeys,
  type PageResult,
  pageResult,
} from "./pagination";
import { scopedDatasetFor } from "./scoped-dataset";
export interface ReferrerAggregateCursor {
  /** The first two values are the concrete ORDER BY metrics. */
  readonly primary: number;
  readonly secondary: number;
  readonly referrer: string;
}
export type ReferrerPageSortKey = "views" | "visitors";
function referrerAggregateCursor(
  value: unknown,
): ReferrerAggregateCursor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  return hasExactKeys(candidate, ["primary", "secondary", "referrer"]) &&
    typeof candidate.primary === "number" &&
    Number.isFinite(candidate.primary) &&
    typeof candidate.secondary === "number" &&
    Number.isFinite(candidate.secondary) &&
    typeof candidate.referrer === "string"
    ? (candidate as unknown as ReferrerAggregateCursor)
    : null;
}
export async function queryReferrerAggregate(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  includeFullUrl: boolean,
  diagnostics?: D1ReadDiagnostics,
  search?: string,
): Promise<ReferrerRow[]> {
  return queryReferrersFromD1(
    env,
    siteId,
    window,
    filters,
    limit,
    includeFullUrl,
    diagnostics,
    search,
  );
}
/** Explicit Top-N reader for reports/cards. It intentionally has no cursor. */
export async function queryTopReferrersFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  includeFullUrl: boolean,
  diagnostics?: D1ReadDiagnostics,
  search?: string,
): Promise<ReferrerRow[]> {
  return queryReferrersFromD1(
    env,
    siteId,
    window,
    filters,
    limit,
    includeFullUrl,
    diagnostics,
    search,
  );
}
/** Explicit aggregate for referrer summary cards. It is intentionally
 * independent from the paginated referrer collection. */
export async function queryReferrerSummaryFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  topN: number,
): Promise<ReferrerSummaryRow> {
  return readVisitReport(
    env,
    siteId,
    window,
    filters,
    referrerSummaryReport(topN),
  );
}
const referrerSummaryReport = (
  topN: number,
): VisitReport<ReferrerSummaryRow> => ({
  build: ({ slot, value }) => {
    const host = value(REFERRER_HOST_SQL);
    const url = value("TRIM(COALESCE(referrer_url, ''))");
    return {
      ctes: `
summary_rows_${slot} AS (
  SELECT 'summary' AS rowType, '' AS referrer, sum(visitCount) AS views,
    sum(CASE WHEN ${host} = '' THEN visitCount ELSE 0 END) AS directViews,
    count(DISTINCT NULLIF(${host}, '')) AS uniqueDomains,
    count(DISTINCT NULLIF(${url}, '')) AS uniqueLinks,
    0 AS rowOrder
  FROM visit_groups
  UNION ALL
  SELECT * FROM (
    SELECT 'top', ${host}, sum(visitCount) AS views, NULL, NULL, NULL,
      ROW_NUMBER() OVER (ORDER BY sum(visitCount) DESC, ${host} ASC) AS rowRank
    FROM visit_groups
    WHERE ${host} != ''
    GROUP BY ${host}
    ORDER BY rowRank
    LIMIT ?
  )
)`,
      rows: `summary_rows_${slot}`,
      columns: [
        "rowType",
        "referrer",
        "views",
        "directViews",
        "uniqueDomains",
        "uniqueLinks",
      ],
      bindings: [topN + 1],
    };
  },
  read: (rows) => {
    const summary = rows.find((row) => row.rowType === "summary") ?? {};
    const topRows = rows.filter((row) => row.rowType === "top");
    const totalViews = Number(summary.views ?? 0);
    const directViews = Number(summary.directViews ?? 0);
    return {
      totalViews,
      directViews,
      externalViews: totalViews - directViews,
      uniqueDomains: Number(summary.uniqueDomains ?? 0),
      uniqueLinks: Number(summary.uniqueLinks ?? 0),
      truncated: topRows.length > topN,
      topSources: topRows.slice(0, topN).map((row) => ({
        referrer: String(row.referrer ?? ""),
        views: Number(row.views ?? 0),
      })),
    };
  },
});
/** Keyset-paginated referrer aggregate. */
export async function queryReferrersPageFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  includeFullUrl: boolean,
  search?: string,
  cursor?: ReferrerAggregateCursor | null,
  diagnostics?: D1ReadDiagnostics,
  audience: QueryAudience = "private-dashboard",
  sortBy: ReferrerPageSortKey = "views",
  sortDirection: "asc" | "desc" = "desc",
  batch?: { readonly signal?: AbortSignal },
): Promise<PageResult<ReferrerRow>> {
  const scopedDataset = scopedDatasetFor(siteId, window, filters);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const keyExpr = includeFullUrl ? "referrer_url" : "referrer_host";
  const primary = sortBy === "visitors" ? "visitors" : "views";
  const secondary = sortBy === "visitors" ? "views" : "sessions";
  const operator = sortDirection === "asc" ? ">" : "<";
  const cursorClause = cursor
    ? `
WHERE ${primary} ${operator} ?
   OR (${primary} = ? AND ${secondary} ${operator} ?)
   OR (${primary} = ? AND ${secondary} = ? AND referrer > ?)`
    : "";
  const sql = `
WITH
${scopedDataset?.ctes ?? buildVisitSourceCte()},
filtered_visits AS (
  SELECT *
  FROM ${scopedDataset?.visitRelation ?? "visit_source"}
  ${filter?.clause ?? ""}
),
rollup AS (
  SELECT * FROM (
    ${sessionEntryRollupSql("filtered_visits", keyExpr, "referrer")}
  )
  ${search ? "WHERE LOWER(referrer) LIKE ? ESCAPE '\\'" : ""}
)
SELECT referrer, views, sessions, visitors
FROM rollup
${cursorClause}
  ORDER BY views DESC, sessions DESC, referrer ASC
LIMIT ?
`;
  const orderedSql = sql.replace(
    "ORDER BY views DESC, sessions DESC, referrer ASC",
    `ORDER BY ${primary} ${sortDirection}, ${secondary} ${sortDirection}, referrer ASC`,
  );
  const cursorBindings = cursor
    ? [
        cursor.primary,
        cursor.primary,
        cursor.secondary,
        cursor.primary,
        cursor.secondary,
        cursor.referrer,
      ]
    : [];
  const sourceBindings = scopedDataset
    ? scopedDataset.bindings.map((binding) => binding.value)
    : [...visitSourceBindings(siteId, window), ...(filter?.bindings ?? [])];
  const orderBy = `${primary} ${sortDirection}, ${secondary} ${sortDirection}, value ASC`;
  const table = {
    selectExpr: keyExpr,
    primary,
    secondary,
    sortDirection,
    pageBindings: [limit + 1],
    includeTotalViews: false,
    page: (rollup: string) =>
      `SELECT * FROM ${rollup} ORDER BY ${orderBy} LIMIT ?`,
  };
  const shareable = batch && !search && !cursor && !diagnostics;
  const shared =
    shareable && inVisitReportBatch()
      ? await readVisitReport(
          env,
          siteId,
          window,
          filters,
          visitTableReport(table),
        )
      : shareable && !filters.root
        ? await readWithVisitCards(
            env,
            siteId,
            window,
            {
              ctes: scopedDataset?.ctes ?? buildVisitSourceCte(),
              relation: scopedDataset?.visitRelation ?? "visit_source",
              bindings: sourceBindings,
            },
            { kind: "table", table },
            audience,
            batch.signal,
          )
        : undefined;
  if (batch?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const rows =
    shared?.map((row) => ({ ...row, referrer: row.value })) ??
    (await queryD1All<Record<string, unknown>>(
      env,
      orderedSql,
      [
        ...sourceBindings,
        ...(search
          ? [
              `%${search
                .trim()
                .toLowerCase()
                .replaceAll("\\", "\\\\")
                .replaceAll("%", "\\%")
                .replaceAll("_", "\\_")}%`,
            ]
          : []),
        ...cursorBindings,
        limit + 1,
      ],
      diagnostics,
    ));
  const mapped = rows.map((row: Record<string, unknown>) => ({
    referrer: String(row.referrer ?? ""),
    views: Number(row.views ?? 0),
    sessions: Number(row.sessions ?? 0),
    visitors: Number(row.visitors ?? 0),
  }));
  const page = pageResult(mapped, limit);
  const binding = await pageCursorBinding(
    "referrers",
    siteId,
    window,
    filters,
    [includeFullUrl, search?.trim().toLowerCase() ?? "", sortBy, sortDirection],
    audience,
  );
  const nextCursor =
    page.hasMore && page.last
      ? await encodePageCursor(env, binding, {
          primary: sortBy === "visitors" ? page.last.visitors : page.last.views,
          secondary:
            sortBy === "visitors" ? page.last.views : page.last.sessions,
          referrer: page.last.referrer,
        })
      : null;
  return {
    items: page.rows,
    pagination: {
      limit,
      returned: page.rows.length,
      hasMore: page.hasMore,
      nextCursor,
    },
  };
}
export async function decodeReferrersCursor(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  includeFullUrl: boolean,
  search?: string,
  cursor?: string | null,
  audience: QueryAudience = "private-dashboard",
  sortBy: ReferrerPageSortKey = "views",
  sortDirection: "asc" | "desc" = "desc",
): Promise<ReferrerAggregateCursor | null> {
  const binding = await pageCursorBinding(
    "referrers",
    siteId,
    window,
    filters,
    [includeFullUrl, search?.trim().toLowerCase() ?? "", sortBy, sortDirection],
    audience,
  );
  return decodePageCursor(
    env,
    binding,
    cursor,
    "referrers",
    referrerAggregateCursor,
  );
}
