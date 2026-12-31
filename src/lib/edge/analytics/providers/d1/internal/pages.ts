import {
  analyticsFilterRegistry,
  effectiveScopeForPagination,
  filterFingerprint,
  type PagesDashboardMetric,
  type QueryAudience,
  type SortDirection,
} from "@/lib/edge/analytics/contract";
import type { Env } from "@/lib/edge/types";

import type {
  DimensionRow,
  FilterDocument,
  Interval,
  PageCardAggregateRow,
  PageCardTitleRow,
  PageCardTrendRow,
  PageRow,
  QueryWindow,
} from "./core";
import {
  appendSqlConditions,
  buildTimeBuckets,
  buildVisitFilterSql,
  buildVisitSourceCte,
  queryD1All,
  timeBucketCase,
  timeBucketTimestamp,
  visitSourceBindings,
} from "./core";
import type { D1ReadDiagnostics } from "./diagnostics";
import {
  queryPageTabsFromD1,
  queryVisitDimensionFromD1,
  sessionEdgeRankingSql,
} from "./dimensions";
import { type PageDashboardCursor } from "./pages-dashboard";
import {
  decodePageCursor,
  encodePageCursor,
  hasExactKeys,
  type PageResult,
  pageResult,
  paginationBindingForWindow,
} from "./pagination";
import {
  scopedDatasetFor,
  scopedDatasetForUnpreparedReader,
} from "./scoped-dataset";
export interface PageAggregateCursor {
  readonly views: number;
  readonly sessions: number;
  readonly pathname: string;
  readonly query: string;
  readonly hash: string;
}
function pageAggregateCursor(value: unknown): PageAggregateCursor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  return hasExactKeys(candidate, [
    "views",
    "sessions",
    "pathname",
    "query",
    "hash",
  ]) &&
    typeof candidate.views === "number" &&
    Number.isFinite(candidate.views) &&
    typeof candidate.sessions === "number" &&
    Number.isFinite(candidate.sessions) &&
    typeof candidate.pathname === "string" &&
    typeof candidate.query === "string" &&
    typeof candidate.hash === "string"
    ? (candidate as unknown as PageAggregateCursor)
    : null;
}
export function pageCursorBinding(
  operation: string,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  extra: readonly unknown[] = [],
  audience: QueryAudience = "private-dashboard",
): Promise<string> {
  return paginationBindingForWindow(window, [
    `analytics-${operation}-v1`,
    audience,
    siteId,
    window.startMs,
    window.endExclusiveMs,
    window.timeZone,
    filterFingerprint(filters, analyticsFilterRegistry),
    effectiveScopeForPagination(filters),
    ...extra,
  ]);
}
export async function queryTopPagesFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  limit: number,
  includeDetails: boolean,
  filters: FilterDocument,
): Promise<PageRow[]> {
  const scopedDataset = scopedDatasetFor(siteId, window, filters);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const queryExpr = includeDetails ? "query_string" : "''";
  const hashExpr = includeDetails ? "hash_fragment" : "''";
  const sql = `
WITH
${scopedDataset?.ctes ?? buildVisitSourceCte()},
filtered_visits AS (
  SELECT *
  FROM ${scopedDataset?.visitRelation ?? "visit_source"}
  ${filter?.clause ?? ""}
)
SELECT
  pathname,
  ${queryExpr} AS queryValue,
  ${hashExpr} AS hashValue,
  count(*) AS views,
  count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions
FROM filtered_visits
GROUP BY pathname, queryValue, hashValue
ORDER BY views DESC, pathname ASC
LIMIT ?
`;
  return (
    await queryD1All<Record<string, unknown>>(env, sql, [
      ...(scopedDataset
        ? scopedDataset.bindings.map((binding) => binding.value)
        : [
            ...visitSourceBindings(siteId, window),
            ...(filter?.bindings ?? []),
          ]),
      limit,
    ])
  ).map((row) => ({
    pathname: String(row.pathname ?? ""),
    query: String(row.queryValue ?? ""),
    hash: String(row.hashValue ?? ""),
    views: Number(row.views ?? 0),
    sessions: Number(row.sessions ?? 0),
  }));
}
export async function queryPagesFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  includeDetails: boolean,
): Promise<PageRow[]> {
  return queryTopPagesFromD1(
    env,
    siteId,
    window,
    limit,
    includeDetails,
    filters,
  );
}
export async function queryPagesAggregate(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  includeDetails: boolean,
): Promise<PageRow[]> {
  return queryPagesFromD1(env, siteId, window, filters, limit, includeDetails);
}
/** Keyset-paginated page aggregate. The legacy aggregate reader above remains
 * intentionally bounded for cards, reports, and other Top-N consumers. */
export async function queryPagesPageFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  includeDetails: boolean,
  cursor?: PageAggregateCursor | null,
  audience: QueryAudience = "private-dashboard",
): Promise<PageResult<PageRow>> {
  const scopedDataset = scopedDatasetFor(siteId, window, filters);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const queryExpr = includeDetails ? "query_string" : "''";
  const hashExpr = includeDetails ? "hash_fragment" : "''";
  const cursorClause = cursor
    ? `
WHERE views < ?
   OR (views = ? AND sessions < ?)
   OR (views = ? AND sessions = ? AND pathname > ?)
   OR (views = ? AND sessions = ? AND pathname = ? AND queryValue > ?)
   OR (views = ? AND sessions = ? AND pathname = ? AND queryValue = ? AND hashValue > ?)`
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
  SELECT
    pathname,
    ${queryExpr} AS queryValue,
    ${hashExpr} AS hashValue,
    count(*) AS views,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions
  FROM filtered_visits
  GROUP BY pathname, queryValue, hashValue
)
SELECT pathname, queryValue, hashValue, views, sessions
FROM rollup
${cursorClause}
ORDER BY views DESC, sessions DESC, pathname ASC, queryValue ASC, hashValue ASC
LIMIT ?
`;
  const cursorBindings = cursor
    ? [
        cursor.views,
        cursor.views,
        cursor.sessions,
        cursor.views,
        cursor.sessions,
        cursor.pathname,
        cursor.views,
        cursor.sessions,
        cursor.pathname,
        cursor.query,
        cursor.views,
        cursor.sessions,
        cursor.pathname,
        cursor.query,
        cursor.hash,
      ]
    : [];
  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...(scopedDataset
      ? scopedDataset.bindings.map((binding) => binding.value)
      : [...visitSourceBindings(siteId, window), ...(filter?.bindings ?? [])]),
    ...cursorBindings,
    limit + 1,
  ]);
  const mapped = rows.map((row) => ({
    pathname: String(row.pathname ?? ""),
    query: String(row.queryValue ?? ""),
    hash: String(row.hashValue ?? ""),
    views: Number(row.views ?? 0),
    sessions: Number(row.sessions ?? 0),
  }));
  const page = pageResult(mapped, limit);
  const binding = await pageCursorBinding(
    "pages",
    siteId,
    window,
    filters,
    [includeDetails],
    audience,
  );
  const nextCursor =
    page.hasMore && page.last
      ? await encodePageCursor(env, binding, {
          views: page.last.views,
          sessions: page.last.sessions,
          pathname: page.last.pathname,
          query: page.last.query,
          hash: page.last.hash,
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
export async function decodePagesCursor(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  includeDetails: boolean,
  cursor?: string | null,
  audience: QueryAudience = "private-dashboard",
): Promise<PageAggregateCursor | null> {
  const binding = await pageCursorBinding(
    "pages",
    siteId,
    window,
    filters,
    [includeDetails],
    audience,
  );
  return decodePageCursor(env, binding, cursor, "pages", pageAggregateCursor);
}
export async function queryPageTabsAggregate(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
): Promise<{
  path: DimensionRow[];
  title: DimensionRow[];
  hostname: DimensionRow[];
  entry: DimensionRow[];
  exit: DimensionRow[];
}> {
  return queryPageTabsFromD1(env, siteId, window, filters, limit);
}
export interface PagesWithTabsResult {
  readonly pages: PageResult<PageRow>;
  readonly tabs: {
    path: DimensionRow[];
    title: DimensionRow[];
    hostname: DimensionRow[];
    entry: DimensionRow[];
    exit: DimensionRow[];
  };
}
/**
 * Reads the paginated page rows and the five page tabs from one materialized
 * visits relation. The protocol adapter uses this only when tabs are
 * requested, keeping the regular pages query and its cursor contract intact.
 */
export async function queryPagesWithTabsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  includeDetails: boolean,
  cursor?: PageAggregateCursor | null,
  audience: QueryAudience = "private-dashboard",
): Promise<PagesWithTabsResult> {
  const preparedDataset = scopedDatasetFor(siteId, window, filters);
  const expandedDataset =
    preparedDataset ??
    scopedDatasetForUnpreparedReader(
      "pages",
      siteId,
      window,
      filters,
      "session",
    );
  const scopedDataset = preparedDataset ?? expandedDataset;
  const filter = preparedDataset
    ? null
    : buildVisitFilterSql(filters, "rv", { window });
  const observationVisitRelation = preparedDataset
    ? preparedDataset.visitRelation
    : expandedDataset
      ? "scope_raw_visits"
      : "visit_source";
  const edgeVisitRelation =
    preparedDataset || !expandedDataset
      ? "filtered_visits"
      : expandedDataset.visitRelation;
  const queryExpr = includeDetails ? "query_string" : "''";
  const hashExpr = includeDetails ? "hash_fragment" : "''";
  const visitSource = buildVisitSourceCte().replace(
    "visit_source AS (",
    "visit_source AS MATERIALIZED (",
  );
  const cursorClause = cursor
    ? `
WHERE views < ?
   OR (views = ? AND sessions < ?)
   OR (views = ? AND sessions = ? AND pathname > ?)
   OR (views = ? AND sessions = ? AND pathname = ? AND queryValue > ?)
   OR (views = ? AND sessions = ? AND pathname = ? AND queryValue = ? AND hashValue > ?)`
    : "";
  const sql = `
WITH
${scopedDataset?.ctes ?? visitSource},
filtered_visits AS MATERIALIZED (
  SELECT
    pathname,
    ${queryExpr} AS queryValue,
    ${hashExpr} AS hashValue,
    TRIM(COALESCE(pathname, '')) AS pathValue,
    session_id,
    visitor_id,
    started_at,
    visit_id,
    TRIM(COALESCE(title, '')) AS title,
    TRIM(COALESCE(hostname, '')) AS hostname
  FROM ${observationVisitRelation} rv
  ${filter?.clause ?? ""}
),
page_rollup AS (
  SELECT
    pathname,
    queryValue,
    hashValue,
    count(*) AS views,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions
  FROM filtered_visits
  GROUP BY pathname, queryValue, hashValue
),
page_candidates AS (
  SELECT
    pathname,
    queryValue,
    hashValue,
    views,
    sessions,
    ROW_NUMBER() OVER (
      ORDER BY views DESC, sessions DESC, pathname ASC, queryValue ASC, hashValue ASC
    ) AS pageRank
  FROM page_rollup
  ${cursorClause}
),
page_rows AS (
  SELECT
    'page' AS rowType,
    '' AS cardType,
    pathname,
    queryValue,
    hashValue,
    '' AS value,
    views,
    sessions,
    0 AS visitors,
    pageRank AS rowRank
  FROM page_candidates
  ORDER BY pageRank ASC
  LIMIT ?
),
ranked_session_visits AS (
  SELECT
    vs.session_id,
    vs.visitor_id,
    TRIM(COALESCE(vs.pathname, '')) AS pathname,
    ${sessionEdgeRankingSql(true)}
  FROM ${edgeVisitRelation} vs
  WHERE vs.session_id != '' AND TRIM(COALESCE(vs.pathname, '')) != ''
),
session_edges AS (
  SELECT session_id, visitor_id, pathname AS entry, last_path AS exit
  FROM ranked_session_visits
  WHERE first_rank = 1
),
card_rows AS (
  SELECT
    'path' AS card_type,
    pathValue AS value,
    COUNT(*) AS views,
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END) AS sessions,
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM filtered_visits
  WHERE pathValue != ''
  GROUP BY pathValue
  UNION ALL
  SELECT
    'title' AS card_type,
    title AS value,
    COUNT(*) AS views,
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END) AS sessions,
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM filtered_visits
  WHERE title != ''
  GROUP BY title
  UNION ALL
  SELECT
    'hostname' AS card_type,
    hostname AS value,
    COUNT(*) AS views,
    COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id END) AS sessions,
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM filtered_visits
  WHERE hostname != ''
  GROUP BY hostname
  UNION ALL
  SELECT
    'entry' AS card_type,
    entry AS value,
    COUNT(*) AS views,
    COUNT(*) AS sessions,
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM session_edges
  WHERE entry != ''
  GROUP BY entry
  UNION ALL
  SELECT
    'exit' AS card_type,
    exit AS value,
    COUNT(*) AS views,
    COUNT(*) AS sessions,
    COUNT(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id END) AS visitors
  FROM session_edges
  WHERE exit != ''
  GROUP BY exit
),
ranked_cards AS (
  SELECT
    card_type,
    value,
    views,
    sessions,
    visitors,
    ROW_NUMBER() OVER (
      PARTITION BY card_type
      ORDER BY views DESC, sessions DESC, value ASC
    ) AS cardRank
  FROM card_rows
)
SELECT rowType, cardType, pathname, queryValue, hashValue, value,
  views, sessions, visitors, rowRank
FROM page_rows
UNION ALL
SELECT
  'tab' AS rowType,
  card_type AS cardType,
  '' AS pathname,
  '' AS queryValue,
  '' AS hashValue,
  value,
  views,
  sessions,
  visitors,
  cardRank AS rowRank
FROM ranked_cards
WHERE cardRank <= ?
ORDER BY rowType ASC, cardType ASC, rowRank ASC, value ASC
`;
  const cursorBindings = cursor
    ? [
        cursor.views,
        cursor.views,
        cursor.sessions,
        cursor.views,
        cursor.sessions,
        cursor.pathname,
        cursor.views,
        cursor.sessions,
        cursor.pathname,
        cursor.query,
        cursor.views,
        cursor.sessions,
        cursor.pathname,
        cursor.query,
        cursor.hash,
      ]
    : [];
  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...(scopedDataset
      ? scopedDataset.bindings.map((binding) => binding.value)
      : [...visitSourceBindings(siteId, window)]),
    ...(filter?.bindings ?? []),
    ...cursorBindings,
    limit + 1,
    limit,
  ]);
  const pageRows = rows
    .filter((row) => row.rowType === "page")
    .map((row) => ({
      pathname: String(row.pathname ?? ""),
      query: String(row.queryValue ?? ""),
      hash: String(row.hashValue ?? ""),
      views: Number(row.views ?? 0),
      sessions: Number(row.sessions ?? 0),
    }));
  const page = pageResult(pageRows, limit);
  const binding = await pageCursorBinding(
    "pages",
    siteId,
    window,
    filters,
    [includeDetails],
    audience,
  );
  const nextCursor =
    page.hasMore && page.last
      ? await encodePageCursor(env, binding, {
          views: page.last.views,
          sessions: page.last.sessions,
          pathname: page.last.pathname,
          query: page.last.query,
          hash: page.last.hash,
        })
      : null;
  const byCard = new Map<string, DimensionRow[]>();
  for (const row of rows.filter((item) => item.rowType === "tab")) {
    const card = String(row.cardType ?? "");
    const values = byCard.get(card) ?? [];
    values.push({
      value: String(row.value ?? ""),
      views: Number(row.views ?? 0),
      sessions: Number(row.sessions ?? 0),
      visitors: Number(row.visitors ?? 0),
    });
    byCard.set(card, values);
  }
  return {
    pages: {
      items: page.rows,
      pagination: {
        limit,
        returned: page.rows.length,
        hasMore: page.hasMore,
        nextCursor,
      },
    },
    tabs: {
      path: byCard.get("path") ?? [],
      title: byCard.get("title") ?? [],
      hostname: byCard.get("hostname") ?? [],
      entry: byCard.get("entry") ?? [],
      exit: byCard.get("exit") ?? [],
    },
  };
}
type PageCardMetricsOptions = {
  pathnames?: string[];
  limit?: number;
  cursor?: PageDashboardCursor | null;
  search?: string;
  sort?: PagesDashboardMetric;
  direction?: SortDirection;
};
/** Entry membership is determined from the complete stored session, not
 * the report's selected pageviews. A second index row is enough to rule out a bounce.
 */
export function pageEntryKindSql(relation: string, hasRowId = false): string {
  const identity = hasRowId ? "visit_rowid" : "visit_id";
  const entryIdentity = hasRowId ? "rowid" : "visit_id";
  return `CASE WHEN ${relation}.session_id != ''
    AND ${relation}.${identity} = (
      SELECT e.${entryIdentity} FROM visits e
      WHERE e.site_pk = ${relation}.site_pk AND e.session_id = ${relation}.session_id
      ORDER BY e.started_at, e.rowid LIMIT 1
    )
    THEN CASE WHEN EXISTS (
      SELECT 1 FROM visits x
      WHERE x.site_pk = ${relation}.site_pk AND x.session_id = ${relation}.session_id
      LIMIT 1 OFFSET 1
    ) THEN 1 ELSE 2 END
    ELSE 0 END`;
}
function buildPageCardMetricsQuery(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  options?: PageCardMetricsOptions,
  includeDetailFacts = false,
) {
  const scopedDataset = scopedDatasetFor(siteId, window, filters);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const requestedPathnames = Array.from(
    new Set(
      (options?.pathnames ?? [])
        .map((pathname) => String(pathname ?? "").trim())
        .filter((pathname) => pathname.length > 0),
    ),
  );
  const pathnameCondition =
    requestedPathnames.length > 0
      ? `TRIM(COALESCE(pathname, '')) IN (${requestedPathnames.map(() => "?").join(", ")})`
      : "";
  const filteredClause = appendSqlConditions(filter?.clause ?? "", [
    `TRIM(COALESCE(pathname, '')) != ''`,
    pathnameCondition,
    options?.search?.trim() ? "LOWER(pathname) LIKE ? ESCAPE '\\'" : "",
  ]);
  const hasLimit = typeof options?.limit === "number";
  const cursor = options?.cursor;
  const sort = options?.sort ?? "views";
  const direction = options?.direction ?? "desc";
  const sortColumns: Record<
    PagesDashboardMetric,
    { primary: string; secondary: string }
  > = {
    views: { primary: "views", secondary: "sessions" },
    visitors: { primary: "visitors", secondary: "views" },
    sessions: { primary: "sessions", secondary: "views" },
    bounceRate: { primary: "bounceRate", secondary: "sessions" },
    pagesPerSession: { primary: "pagesPerSession", secondary: "views" },
    avgDurationMs: { primary: "avgDurationMs", secondary: "views" },
  };
  const { primary, secondary } = sortColumns[sort];
  const operator = direction === "asc" ? ">" : "<";
  const cursorClause = cursor
    ? `AND (
        pr.${primary} ${operator} ?
        OR (pr.${primary} = ? AND pr.${secondary} ${operator} ?)
        OR (pr.${primary} = ? AND pr.${secondary} = ? AND pr.pathname > ?)
      )`
    : "";
  const ctes = `
WITH
${scopedDataset?.ctes ?? buildVisitSourceCte(true)},
filtered_visits AS MATERIALIZED (
  SELECT
    pathname,
    session_id AS sessionId,
    visitor_id AS visitorId,
    ${pageEntryKindSql(scopedDataset?.visitRelation ?? "visit_source", !scopedDataset)} AS entryKind,
    duration_ms AS durationMs${includeDetailFacts ? ", title, started_at AS startedAt" : ""}
  FROM ${scopedDataset?.visitRelation ?? "visit_source"}
  ${filteredClause}
),
path_rollup AS (
  SELECT
    pathname,
    count(*) AS views,
    sum(entryKind > 0) AS entrances,
    sum(entryKind = 2) AS bounces,
    count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END) AS sessions,
    count(DISTINCT CASE WHEN visitorId != '' THEN visitorId ELSE NULL END) AS visitors,
    COALESCE(sum(CASE WHEN durationMs IS NOT NULL AND durationMs >= 0 THEN durationMs ELSE 0 END), 0) AS totalDuration
  FROM filtered_visits
  GROUP BY pathname
),
path_metrics AS (
  SELECT
    pr.pathname AS pathname,
    pr.views AS views,
    pr.sessions AS sessions,
    pr.visitors AS visitors,
    pr.entrances AS entrances,
    pr.bounces AS bounces,
    pr.totalDuration AS totalDuration,
    0 AS durationViews,
    CASE WHEN pr.entrances <= 0 THEN -1.0
      ELSE pr.bounces * 1.0 / pr.entrances END AS bounceRate,
    CASE WHEN pr.sessions <= 0 THEN 0.0
      ELSE pr.views * 1.0 / pr.sessions END AS pagesPerSession,
    CASE WHEN pr.sessions <= 0 THEN 0.0
      ELSE pr.totalDuration * 1.0 / pr.sessions END AS avgDurationMs
  FROM path_rollup pr
)`;
  const order = `pr.${primary} ${direction}, pr.${secondary} ${direction}, pr.pathname ASC`;
  const selection = `
SELECT
  pr.pathname AS pathname,
  pr.views AS views,
  pr.sessions AS sessions,
  pr.visitors AS visitors,
  pr.entrances AS entrances,
  pr.bounces AS bounces,
  pr.totalDuration AS totalDuration,
  pr.durationViews AS durationViews${includeDetailFacts ? `,\n  ROW_NUMBER() OVER (ORDER BY ${order}) AS rowOrder` : ""}
FROM path_metrics pr
WHERE 1 = 1
${cursorClause}
ORDER BY ${order}
${hasLimit ? "LIMIT ?" : ""}
`;
  const searchBindings = options?.search?.trim()
    ? [
        `%${options.search
          .trim()
          .toLowerCase()
          .replaceAll("\\", "\\\\")
          .replaceAll("%", "\\%")
          .replaceAll("_", "\\_")}%`,
      ]
    : [];
  return {
    ctes,
    selection,
    bindings: [
      ...(scopedDataset
        ? scopedDataset.bindings.map((binding) => binding.value)
        : [
            ...visitSourceBindings(siteId, window),
            ...(filter?.bindings ?? []),
          ]),
      ...requestedPathnames,
      ...searchBindings,
      ...(cursor
        ? [
            cursor.primary,
            cursor.primary,
            cursor.secondary,
            cursor.primary,
            cursor.secondary,
            cursor.pathname,
          ]
        : []),
      ...(hasLimit ? [options?.limit ?? 0] : []),
    ],
  };
}
function mapPageCardAggregate(
  row: Record<string, unknown>,
): PageCardAggregateRow {
  return {
    pathname: String(row.pathname ?? ""),
    views: Number(row.views ?? 0),
    sessions: Number(row.sessions ?? 0),
    visitors: Number(row.visitors ?? 0),
    entrances: Number(row.entrances ?? 0),
    bounces: Number(row.bounces ?? 0),
    totalDuration: Number(row.totalDuration ?? 0),
    durationViews: Number(row.durationViews ?? 0),
  };
}
export async function queryPageCardMetricsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  options?: PageCardMetricsOptions,
): Promise<PageCardAggregateRow[]> {
  const query = buildPageCardMetricsQuery(siteId, window, filters, options);
  return (
    await queryD1All<Record<string, unknown>>(
      env,
      query.ctes + query.selection,
      query.bindings,
    )
  ).map(mapPageCardAggregate);
}
/** The visits per page and time bucket of a relation that is already filtered. */
export function pageTrendSelectionSql(
  source: string,
  bucketSql: string,
): string {
  return `SELECT pathname, ${bucketSql} AS bucket, count(*) AS views,
    count(DISTINCT CASE WHEN visitorId != '' THEN visitorId ELSE NULL END) AS visitors
  FROM ${source}
  GROUP BY pathname, bucket`;
}
/** The titles per page of the same kind of relation, most viewed first. */
export function pageTitleCtes(source: string): string {
  return `title_rollup AS (
  SELECT pathname, TRIM(COALESCE(title, '')) AS title, count(*) AS views
  FROM ${source}
  WHERE TRIM(COALESCE(title, '')) != ''
  GROUP BY pathname, TRIM(COALESCE(title, ''))
),
ranked_titles AS (
  SELECT pathname, title, views,
    ROW_NUMBER() OVER (PARTITION BY pathname ORDER BY views DESC, title ASC) AS titleRank
  FROM title_rollup
)`;
}
export function mapPageTitleRow(
  row: Record<string, unknown>,
): PageCardTitleRow {
  return {
    pathname: String(row.pathname ?? ""),
    title: String(row.title ?? ""),
    views: Number(row.views ?? 0),
  };
}
export function mapPageTrendRow(
  row: Record<string, unknown>,
  buckets: ReturnType<typeof buildTimeBuckets>,
): PageCardTrendRow {
  const bucket = Number(row.bucket ?? 0);
  return {
    pathname: String(row.pathname ?? ""),
    bucket,
    timestampMs: timeBucketTimestamp(buckets, bucket),
    views: Number(row.views ?? 0),
    visitors: Number(row.visitors ?? 0),
  };
}
/**
 * One materialized scoped fact relation supplies page selection and details.
 * The extra metric row remains a pagination sentinel, not a detail candidate.
 */
export async function queryPageCardMetricsAndDetailsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  limit: number,
  options?: Omit<PageCardMetricsOptions, "limit" | "pathnames">,
): Promise<{
  metrics: PageCardAggregateRow[];
  details: { titles: PageCardTitleRow[]; trend: PageCardTrendRow[] };
}> {
  const query = buildPageCardMetricsQuery(
    siteId,
    window,
    filters,
    { ...options, limit: limit + 1 },
    true,
  );
  const buckets = buildTimeBuckets(window, interval);
  const bucket = timeBucketCase(buckets, "startedAt", { compactUniform: true });
  const sql = `${query.ctes},
page_rows AS MATERIALIZED (
  ${query.selection}
),
selected_paths AS MATERIALIZED (
  SELECT TRIM(pathname) AS pathname FROM page_rows WHERE rowOrder <= ?
),
detail_visits AS MATERIALIZED (
  SELECT pathname, title, startedAt, visitorId
  FROM filtered_visits
  WHERE TRIM(pathname) IN (SELECT pathname FROM selected_paths)
),
${pageTitleCtes("detail_visits")},
trend_rollup AS (
  ${pageTrendSelectionSql("detail_visits", bucket.sql)}
),
tagged AS (
  SELECT 'metric' AS rowKind, pathname, views, sessions, visitors, entrances, bounces,
    totalDuration, durationViews, NULL AS title, NULL AS bucket, rowOrder
  FROM page_rows
  UNION ALL
  SELECT 'title', pathname, views, NULL, NULL, NULL, NULL, NULL, NULL, title, NULL, titleRank
  FROM ranked_titles WHERE titleRank <= ?
  UNION ALL
  SELECT 'trend', pathname, views, NULL, visitors, NULL, NULL, NULL, NULL, NULL, bucket, bucket
  FROM trend_rollup
)
SELECT * FROM tagged
ORDER BY rowKind, CASE WHEN rowKind = 'metric' THEN rowOrder ELSE 0 END, pathname, rowOrder
`;
  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...query.bindings,
    limit,
    ...bucket.bindings,
    3,
  ]);
  const metrics = rows
    .filter((row) => row.rowKind === "metric")
    .map(mapPageCardAggregate);
  const paths = metrics.slice(0, limit).map((row) => row.pathname);
  // SQLite TRIM and JS trim differ for some legacy whitespace. Preserve the
  // original reader's normalization rather than guessing a new contract.
  if (paths.some((path) => path !== path.trim())) {
    return {
      metrics,
      details: await queryPageCardDetailsFromD1(
        env,
        siteId,
        window,
        interval,
        filters,
        paths,
        3,
      ),
    };
  }
  return {
    metrics,
    details: {
      titles: rows
        .filter((row) => row.rowKind === "title")
        .map(mapPageTitleRow),
      trend: rows
        .filter((row) => row.rowKind === "trend")
        .map((row) => mapPageTrendRow(row, buckets)),
    },
  };
}
export async function queryPageCardTitlesFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  pathnames: string[],
  titleLimit: number,
): Promise<PageCardTitleRow[]> {
  const requestedPathnames = Array.from(
    new Set(
      pathnames
        .map((pathname) => String(pathname ?? "").trim())
        .filter((pathname) => pathname.length > 0),
    ),
  );
  if (requestedPathnames.length === 0) return [];

  const scopedDataset = scopedDatasetFor(siteId, window, filters);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const filteredClause = appendSqlConditions(filter?.clause ?? "", [
    `TRIM(COALESCE(pathname, '')) IN (${requestedPathnames.map(() => "?").join(", ")})`,
  ]);
  const sql = `
WITH
${scopedDataset?.ctes ?? buildVisitSourceCte()},
filtered_visits AS (
  SELECT pathname, title
  FROM ${scopedDataset?.visitRelation ?? "visit_source"}
  ${filteredClause}
),
title_rollup AS (
  SELECT
    pathname,
    TRIM(COALESCE(title, '')) AS title,
    count(*) AS views
  FROM filtered_visits
  WHERE TRIM(COALESCE(title, '')) != ''
  GROUP BY pathname, TRIM(COALESCE(title, ''))
),
ranked_titles AS (
  SELECT
    pathname,
    title,
    views,
    ROW_NUMBER() OVER (PARTITION BY pathname ORDER BY views DESC, title ASC) AS titleRank
  FROM title_rollup
)
SELECT
  pathname,
  title,
  views
FROM ranked_titles
WHERE titleRank <= ?
ORDER BY pathname ASC, titleRank ASC
`;
  return (
    await queryD1All<Record<string, unknown>>(env, sql, [
      ...(scopedDataset
        ? scopedDataset.bindings.map((binding) => binding.value)
        : [
            ...visitSourceBindings(siteId, window),
            ...(filter?.bindings ?? []),
          ]),
      ...requestedPathnames,
      titleLimit,
    ])
  ).map((row) => ({
    pathname: String(row.pathname ?? ""),
    title: String(row.title ?? ""),
    views: Number(row.views ?? 0),
  }));
}
export async function queryPageCardTrendFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  pathnames: string[],
): Promise<PageCardTrendRow[]> {
  const requestedPathnames = Array.from(
    new Set(
      pathnames
        .map((pathname) => String(pathname ?? "").trim())
        .filter((pathname) => pathname.length > 0),
    ),
  );
  if (requestedPathnames.length === 0) return [];

  const scopedDataset = scopedDatasetFor(siteId, window, filters);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const buckets = buildTimeBuckets(window, interval);
  const bucket = timeBucketCase(buckets, "startedAt", { compactUniform: true });
  const filteredClause = appendSqlConditions(filter?.clause ?? "", [
    `TRIM(COALESCE(pathname, '')) IN (${requestedPathnames.map(() => "?").join(", ")})`,
  ]);
  const sql = `
WITH
${scopedDataset?.ctes ?? buildVisitSourceCte()},
filtered_visits AS (
  SELECT
    pathname,
    started_at AS startedAt,
    visitor_id AS visitorId
  FROM ${scopedDataset?.visitRelation ?? "visit_source"}
  ${filteredClause}
)
SELECT
  pathname,
  ${bucket.sql} AS bucket,
  count(*) AS views,
  count(DISTINCT CASE WHEN visitorId != '' THEN visitorId ELSE NULL END) AS visitors
FROM filtered_visits
GROUP BY pathname, bucket
ORDER BY pathname ASC, bucket ASC
`;
  return (
    await queryD1All<Record<string, unknown>>(env, sql, [
      ...(scopedDataset
        ? scopedDataset.bindings.map((binding) => binding.value)
        : [
            ...visitSourceBindings(siteId, window),
            ...(filter?.bindings ?? []),
          ]),
      ...requestedPathnames,
      ...bucket.bindings,
    ])
  ).map((row) => ({
    pathname: String(row.pathname ?? ""),
    bucket: Number(row.bucket ?? 0),
    timestampMs: timeBucketTimestamp(buckets, Number(row.bucket ?? 0)),
    views: Number(row.views ?? 0),
    visitors: Number(row.visitors ?? 0),
  }));
}
export async function queryPageCardDetailsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  interval: Interval,
  filters: FilterDocument,
  pathnames: string[],
  titleLimit: number,
): Promise<{ titles: PageCardTitleRow[]; trend: PageCardTrendRow[] }> {
  // Comparison reference cards only need the trend. Reuse the existing
  // single-pass reader instead of materializing visits and ranking titles
  // that would all be discarded by a zero title limit.
  if (titleLimit === 0) {
    return {
      titles: [],
      trend: await queryPageCardTrendFromD1(
        env,
        siteId,
        window,
        interval,
        filters,
        pathnames,
      ),
    };
  }
  const requestedPathnames = Array.from(
    new Set(
      pathnames
        .map((pathname) => String(pathname ?? "").trim())
        .filter((pathname) => pathname.length > 0),
    ),
  );
  if (requestedPathnames.length === 0) return { titles: [], trend: [] };

  const scopedDataset = scopedDatasetFor(siteId, window, filters);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const buckets = buildTimeBuckets(window, interval);
  const bucket = timeBucketCase(buckets, "startedAt", { compactUniform: true });
  const filteredClause = appendSqlConditions(filter?.clause ?? "", [
    `TRIM(COALESCE(pathname, '')) IN (${requestedPathnames.map(() => "?").join(", ")})`,
  ]);
  const sql = `
WITH
${scopedDataset?.ctes ?? buildVisitSourceCte()},
filtered_visits AS MATERIALIZED (
  SELECT
    pathname,
    title,
    started_at AS startedAt,
    visitor_id AS visitorId
  FROM ${scopedDataset?.visitRelation ?? "visit_source"}
  ${filteredClause}
),
title_rollup AS (
  SELECT
    pathname,
    TRIM(COALESCE(title, '')) AS title,
    count(*) AS views
  FROM filtered_visits
  WHERE TRIM(COALESCE(title, '')) != ''
  GROUP BY pathname, TRIM(COALESCE(title, ''))
),
ranked_titles AS (
  SELECT
    pathname,
    title,
    views,
    ROW_NUMBER() OVER (PARTITION BY pathname ORDER BY views DESC, title ASC) AS titleRank
  FROM title_rollup
),
trend_rollup AS (
  SELECT
    pathname,
    ${bucket.sql} AS bucket,
    count(*) AS views,
    count(DISTINCT CASE WHEN visitorId != '' THEN visitorId ELSE NULL END) AS visitors
  FROM filtered_visits
  GROUP BY pathname, bucket
)
SELECT
  'title' AS rowKind,
  pathname,
  title,
  views,
  NULL AS bucket,
  NULL AS visitors,
  titleRank AS rowOrder
FROM ranked_titles
WHERE titleRank <= ?
UNION ALL
SELECT
  'trend' AS rowKind,
  pathname,
  NULL AS title,
  views,
  bucket,
  visitors,
  bucket AS rowOrder
FROM trend_rollup
ORDER BY rowKind ASC, pathname ASC, rowOrder ASC
`;
  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...(scopedDataset
      ? scopedDataset.bindings.map((binding) => binding.value)
      : [...visitSourceBindings(siteId, window), ...(filter?.bindings ?? [])]),
    ...requestedPathnames,
    ...bucket.bindings,
    titleLimit,
  ]);
  const titles: PageCardTitleRow[] = [];
  const trend: PageCardTrendRow[] = [];
  for (const row of rows) {
    if (row.rowKind === "title") {
      titles.push({
        pathname: String(row.pathname ?? ""),
        title: String(row.title ?? ""),
        views: Number(row.views ?? 0),
      });
      continue;
    }
    if (row.rowKind === "trend") {
      const trendBucket = Number(row.bucket ?? 0);
      trend.push({
        pathname: String(row.pathname ?? ""),
        bucket: trendBucket,
        timestampMs: timeBucketTimestamp(buckets, trendBucket),
        views: Number(row.views ?? 0),
        visitors: Number(row.visitors ?? 0),
      });
    }
  }
  return { titles, trend };
}
export async function queryDimensionAggregate(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  d1Expr: string,
  options?: { excludeEmpty?: boolean },
  diagnostics?: D1ReadDiagnostics,
): Promise<DimensionRow[]> {
  return queryVisitDimensionFromD1(
    env,
    siteId,
    window,
    filters,
    limit,
    d1Expr,
    options,
    diagnostics,
  );
}
