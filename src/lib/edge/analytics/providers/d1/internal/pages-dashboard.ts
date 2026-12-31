import type {
  PagesDashboardReaderInput,
  PagesDashboardResult,
} from "@/lib/edge/analytics/contract";
import {
  analyticsFilterRegistry,
  effectiveScopeForPagination,
  filterFingerprint,
  type PagesDashboardMetric,
  type PagesDashboardSortBy,
  type SortDirection,
} from "@/lib/edge/analytics/contract";
import type { Env } from "@/lib/edge/types";

import type {
  FilterDocument,
  PageCardAggregateRow,
  PageCardTrendRow,
  QueryWindow,
} from "./core";
import {
  buildTimeBuckets,
  buildVisitFilterSql,
  buildVisitSourceCte,
  emptyOverviewAggregateRow,
  mapPageCardMetrics,
  normalizePathname,
  percentChange,
  queryD1All,
  sqlIntegerLiteral,
  timeBucketCase,
  visitSourceBindings,
} from "./core";
import {
  mapPageTitleRow,
  mapPageTrendRow,
  pageCursorBinding,
  pageEntryKindSql,
  pageTitleCtes,
  pageTrendSelectionSql,
  queryPageCardDetailsFromD1,
  queryPageCardMetricsAndDetailsFromD1,
  queryPageCardMetricsFromD1,
} from "./pages";
import { decodePageCursor, encodePageCursor, hasExactKeys } from "./pagination";
import { scopedDatasetFor } from "./scoped-dataset";
export interface PageDashboardCursor {
  readonly primary: number;
  readonly secondary: number;
  readonly pathname: string;
}
export interface PageDashboardComparisonCursor {
  readonly sortClass: number;
  readonly primary: number;
  readonly secondary: number;
  readonly pathname: string;
}
async function pagesDashboardCursorBinding(
  siteId: string,
  input: PagesDashboardReaderInput,
): Promise<string> {
  return pageCursorBinding(
    "pages-dashboard",
    siteId,
    input.window,
    input.filters,
    [
      input.interval,
      input.search?.trim().toLowerCase() ?? "",
      input.sort?.key ?? "views",
      input.sort?.direction ?? "desc",
    ],
    input.audience ?? "private-dashboard",
  );
}
function pageDashboardCursor(value: unknown): PageDashboardCursor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  return hasExactKeys(candidate, ["primary", "secondary", "pathname"]) &&
    typeof candidate.primary === "number" &&
    Number.isFinite(candidate.primary) &&
    typeof candidate.secondary === "number" &&
    Number.isFinite(candidate.secondary) &&
    typeof candidate.pathname === "string"
    ? (candidate as unknown as PageDashboardCursor)
    : null;
}
function queryWindowFromTime(time: {
  readonly range: {
    readonly startMs: number;
    readonly endExclusiveMs: number;
  };
  readonly reportingTimeZone: string;
  readonly capturedAtMs: number;
}): QueryWindow {
  return {
    startMs: time.range.startMs,
    endExclusiveMs: time.range.endExclusiveMs,
    nowMs: time.capturedAtMs,
    timeZone: time.reportingTimeZone,
  };
}
interface PageDashboardComparisonSide {
  readonly ctes: string;
  readonly relation: string;
  readonly hasRowId: boolean;
  readonly filterClause: string;
  readonly sourceBindings: readonly (string | number | null)[];
  readonly filterBindings: readonly (string | number | null)[];
}
function renamedPageDashboardScopedDataset(
  dataset: ReturnType<typeof scopedDatasetFor>,
  prefix: string,
): PageDashboardComparisonSide | null {
  if (!dataset) return null;
  const rename = (value: string) =>
    value
      .replace(/\bscope_[A-Za-z0-9_]*/g, (name) => `${prefix}_${name}`)
      .replace(/\bvisit_source\b/g, `${prefix}_visit_source`);
  return {
    ctes: rename(dataset.ctes),
    relation: rename(dataset.visitRelation),
    hasRowId: false,
    filterClause: "",
    sourceBindings: dataset.bindings.map((binding) => binding.value),
    filterBindings: [],
  };
}
function pageDashboardComparisonSide(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  prefix: string,
): PageDashboardComparisonSide {
  const scoped = renamedPageDashboardScopedDataset(
    scopedDatasetFor(siteId, window, filters),
    prefix,
  );
  if (scoped) return scoped;
  const relation = `${prefix}_visit_source`;
  const filter = buildVisitFilterSql(filters, relation, { window });
  return {
    ctes: buildVisitSourceCte(true).replace(/\bvisit_source\b/g, relation),
    relation,
    hasRowId: true,
    filterClause: filter.clause,
    sourceBindings: visitSourceBindings(siteId, window),
    filterBindings: filter.bindings,
  };
}
function pageDashboardMetricColumn(
  metric: PagesDashboardMetric,
  prefix: "current" | "reference",
): string {
  const name =
    metric === "bounceRate"
      ? "bounce_rate"
      : metric === "pagesPerSession"
        ? "pages_per_session"
        : metric === "avgDurationMs"
          ? "avg_duration_ms"
          : metric;
  return `${prefix}_${name}`;
}
function pageDashboardSortColumns(
  metric: PagesDashboardMetric,
  sortBy: PagesDashboardSortBy,
): { primary: string; secondary: string } {
  if (sortBy === "change") {
    return { primary: "change_relative", secondary: "pathname" };
  }
  const prefix = sortBy === "reference" ? "reference" : "current";
  const primary = pageDashboardMetricColumn(metric, prefix);
  const secondary = pageDashboardMetricColumn(
    metric,
    prefix === "current" ? "reference" : "current",
  );
  return { primary, secondary };
}
function pageDashboardComparisonCursor(
  value: unknown,
): PageDashboardComparisonCursor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  return hasExactKeys(candidate, [
    "sortClass",
    "primary",
    "secondary",
    "pathname",
  ]) &&
    typeof candidate.sortClass === "number" &&
    Number.isFinite(candidate.sortClass) &&
    typeof candidate.primary === "number" &&
    Number.isFinite(candidate.primary) &&
    typeof candidate.secondary === "number" &&
    Number.isFinite(candidate.secondary) &&
    typeof candidate.pathname === "string"
    ? (candidate as unknown as PageDashboardComparisonCursor)
    : null;
}
async function pagesDashboardComparisonCursorBinding(
  siteId: string,
  input: PagesDashboardReaderInput,
  current: QueryWindow,
  currentFilters: FilterDocument,
  reference: QueryWindow,
  referenceFilters: FilterDocument,
): Promise<string> {
  return pageCursorBinding(
    "pages-dashboard-comparison",
    siteId,
    current,
    currentFilters,
    [
      input.interval,
      input.search?.trim().toLowerCase() ?? "",
      input.comparison?.metric ?? "views",
      input.comparison?.sortBy ?? "current",
      input.comparison?.direction ?? "desc",
      reference.startMs,
      reference.endExclusiveMs,
      reference.timeZone,
      filterFingerprint(referenceFilters, analyticsFilterRegistry),
      effectiveScopeForPagination(referenceFilters),
    ],
    input.audience ?? "private-dashboard",
  );
}
/**
 * Daily buckets across time changes are spelled out one by one, for both
 * periods. Above this length the details are read separately, so that a long
 * range still fits D1's limit for one statement.
 */
const MAX_COMPARISON_BUCKET_SQL_LENGTH = 50_000;
/** What the tagged rows of the comparison take from a page row. */
const COMPARISON_PAGE_COLUMNS = (["current", "reference"] as const).flatMap(
  (prefix) =>
    [
      "views",
      "sessions",
      "visitors",
      "entrances",
      "bounces",
      "total_duration",
      "duration_views",
    ].map((column) => `${prefix}_${column}`),
);
type PageCardDetails = Awaited<ReturnType<typeof queryPageCardDetailsFromD1>>;
/**
 * Ranks the pages of two periods and reads the titles and trends of the listed
 * ones from the same two relations, so each period is filtered once.
 */
async function queryPageDashboardComparisonPageFromD1(
  env: Env,
  siteId: string,
  interval: PagesDashboardReaderInput["interval"],
  current: QueryWindow,
  currentFilters: FilterDocument,
  reference: QueryWindow,
  referenceFilters: FilterDocument,
  limit: number,
  options: {
    metric: PagesDashboardMetric;
    sortBy: PagesDashboardSortBy;
    direction: SortDirection;
    search?: string;
  },
  cursor: PageDashboardComparisonCursor | null,
): Promise<{
  rows: Array<{
    current: PageCardAggregateRow;
    reference: PageCardAggregateRow;
  }>;
  hasMore: boolean;
  currentDetails: PageCardDetails;
  referenceDetails: PageCardDetails;
}> {
  const currentSide = pageDashboardComparisonSide(
    siteId,
    current,
    currentFilters,
    "current",
  );
  const referenceSide = pageDashboardComparisonSide(
    siteId,
    reference,
    referenceFilters,
    "reference",
  );
  const currentMetric = pageDashboardMetricColumn(options.metric, "current");
  const referenceMetric = pageDashboardMetricColumn(
    options.metric,
    "reference",
  );
  const relative = `CASE WHEN ${currentMetric} < 0 OR ${referenceMetric} < 0 THEN 0.0 WHEN ${referenceMetric} = 0 THEN 0.0 ELSE (${currentMetric} - ${referenceMetric}) * 1.0 / ${referenceMetric} END`;
  const changeClass = `CASE WHEN ${currentMetric} < 0 OR ${referenceMetric} < 0 THEN -1 WHEN ${referenceMetric} = 0 AND ${currentMetric} > 0 THEN 1 ELSE 0 END`;
  const ordering = pageDashboardSortColumns(options.metric, options.sortBy);
  const direction = options.direction;
  const operator = direction === "asc" ? ">" : "<";
  const orderExpression =
    options.sortBy === "change"
      ? `change_class ${direction}, change_relative ${direction}, pathname ASC`
      : `${ordering.primary} ${direction}, ${ordering.secondary} ${direction}, pathname ASC`;
  const cursorClause = cursor
    ? options.sortBy === "change"
      ? `AND (
          change_class ${operator} ?
          OR (change_class = ? AND (
            change_relative ${operator} ?
            OR (change_relative = ? AND pathname > ?)
          ))
        )`
      : `AND (
          ${ordering.primary} ${operator} ?
          OR (${ordering.primary} = ? AND ${ordering.secondary} ${operator} ?)
          OR (${ordering.primary} = ? AND ${ordering.secondary} = ? AND pathname > ?)
        )`
    : "";
  const searchClause = options.search?.trim()
    ? "AND LOWER(pathname) LIKE ? ESCAPE '\\'"
    : "";
  const sideSql = (side: PageDashboardComparisonSide, prefix: string) => `
${prefix}_visits AS MATERIALIZED (
  SELECT pathname, session_id AS sessionId, visitor_id AS visitorId,
    duration_ms AS durationMs, started_at AS startedAt,${prefix === "current" ? " title," : ""}
    ${pageEntryKindSql(side.relation, side.hasRowId)} AS entryKind
  FROM ${side.relation}
  ${side.filterClause || "WHERE 1 = 1"}
  AND TRIM(COALESCE(pathname, '')) != ''
  ${searchClause}
),
${prefix}_path_rollup AS (
  SELECT pathname,
    count(*) AS ${prefix}_views,
    sum(entryKind > 0) AS ${prefix}_entrances,
    sum(entryKind = 2) AS ${prefix}_bounces,
    count(DISTINCT CASE WHEN sessionId != '' THEN sessionId ELSE NULL END) AS ${prefix}_sessions,
    count(DISTINCT CASE WHEN visitorId != '' THEN visitorId ELSE NULL END) AS ${prefix}_visitors,
    COALESCE(sum(CASE WHEN durationMs IS NOT NULL AND durationMs >= 0 THEN durationMs ELSE 0 END), 0) AS ${prefix}_total_duration
  FROM ${prefix}_visits
  GROUP BY pathname
),
${prefix}_metrics AS (
  SELECT
    pr.pathname AS pathname,
    pr.${prefix}_views AS ${prefix}_views,
    pr.${prefix}_sessions AS ${prefix}_sessions,
    pr.${prefix}_visitors AS ${prefix}_visitors,
    pr.${prefix}_entrances AS ${prefix}_entrances,
    pr.${prefix}_bounces AS ${prefix}_bounces,
    pr.${prefix}_total_duration AS ${prefix}_total_duration,
    0 AS ${prefix}_duration_views,
    CASE WHEN pr.${prefix}_entrances <= 0 THEN -1.0 ELSE pr.${prefix}_bounces * 1.0 / pr.${prefix}_entrances END AS ${prefix}_bounce_rate,
    CASE WHEN pr.${prefix}_sessions <= 0 THEN 0.0 ELSE pr.${prefix}_views * 1.0 / pr.${prefix}_sessions END AS ${prefix}_pages_per_session,
    CASE WHEN pr.${prefix}_sessions <= 0 THEN 0.0 ELSE pr.${prefix}_total_duration * 1.0 / pr.${prefix}_sessions END AS ${prefix}_avg_duration_ms
  FROM ${prefix}_path_rollup pr
)`;
  const currentBuckets = buildTimeBuckets(current, interval);
  const referenceBuckets = buildTimeBuckets(reference, interval);
  const bucketOf = (buckets: typeof currentBuckets) =>
    timeBucketCase(buckets, "startedAt", { compactUniform: true });
  let currentBucket = bucketOf(currentBuckets);
  let referenceBucket = bucketOf(referenceBuckets);
  const detailsFit =
    currentBucket.sql.length + referenceBucket.sql.length <=
    MAX_COMPARISON_BUCKET_SQL_LENGTH;
  if (!detailsFit) {
    currentBucket = { sql: "NULL", bindings: [] };
    referenceBucket = currentBucket;
  }
  const noColumns = COMPARISON_PAGE_COLUMNS.map(() => "NULL").join(", ");
  const sql = `
WITH
${currentSide.ctes},
${referenceSide.ctes},
${sideSql(currentSide, "current")},
${sideSql(referenceSide, "reference")},
joined AS (
  SELECT keys.pathname,
    COALESCE(c.current_views, 0) AS current_views,
    COALESCE(c.current_sessions, 0) AS current_sessions,
    COALESCE(c.current_visitors, 0) AS current_visitors,
    COALESCE(c.current_entrances, 0) AS current_entrances,
    COALESCE(c.current_bounces, 0) AS current_bounces,
    COALESCE(c.current_total_duration, 0) AS current_total_duration,
    COALESCE(c.current_duration_views, 0) AS current_duration_views,
    COALESCE(c.current_bounce_rate, -1) AS current_bounce_rate,
    COALESCE(c.current_pages_per_session, 0) AS current_pages_per_session,
    COALESCE(c.current_avg_duration_ms, 0) AS current_avg_duration_ms,
    COALESCE(r.reference_views, 0) AS reference_views,
    COALESCE(r.reference_sessions, 0) AS reference_sessions,
    COALESCE(r.reference_visitors, 0) AS reference_visitors,
    COALESCE(r.reference_entrances, 0) AS reference_entrances,
    COALESCE(r.reference_bounces, 0) AS reference_bounces,
    COALESCE(r.reference_total_duration, 0) AS reference_total_duration,
    COALESCE(r.reference_duration_views, 0) AS reference_duration_views,
    COALESCE(r.reference_bounce_rate, -1) AS reference_bounce_rate,
    COALESCE(r.reference_pages_per_session, 0) AS reference_pages_per_session,
    COALESCE(r.reference_avg_duration_ms, 0) AS reference_avg_duration_ms
  FROM (
    SELECT pathname FROM current_metrics
    UNION
    SELECT pathname FROM reference_metrics
  ) keys
  LEFT JOIN current_metrics c ON c.pathname = keys.pathname
  LEFT JOIN reference_metrics r ON r.pathname = keys.pathname
),
projected AS (
  SELECT *, ${relative} AS change_relative, ${changeClass} AS change_class
  FROM joined
),
page_rows AS MATERIALIZED (
  SELECT *, ROW_NUMBER() OVER (ORDER BY ${orderExpression}) AS rowOrder
  FROM projected
  WHERE 1 = 1
  ${cursorClause}
  ORDER BY ${orderExpression}
  LIMIT ?
),
selected_paths AS MATERIALIZED (
  SELECT TRIM(pathname) AS pathname FROM page_rows
  WHERE rowOrder <= ${sqlIntegerLiteral(detailsFit ? limit : 0)}
),
current_details AS MATERIALIZED (
  SELECT pathname, title, startedAt, visitorId FROM current_visits
  WHERE TRIM(pathname) IN (SELECT pathname FROM selected_paths)
),
${pageTitleCtes("current_details")},
current_trend AS (
  ${pageTrendSelectionSql("current_details", currentBucket.sql)}
),
reference_details AS (
  SELECT pathname, startedAt, visitorId FROM reference_visits
  WHERE TRIM(pathname) IN (SELECT pathname FROM selected_paths)
),
reference_trend AS (
  ${pageTrendSelectionSql("reference_details", referenceBucket.sql)}
),
tagged AS (
  SELECT 'metric' AS rowKind, rowOrder, pathname, NULL AS title, NULL AS bucket,
    NULL AS views, NULL AS visitors, ${COMPARISON_PAGE_COLUMNS.join(", ")}
  FROM page_rows
  UNION ALL
  SELECT 'title', titleRank, pathname, title, NULL, views, NULL, ${noColumns}
  FROM ranked_titles WHERE titleRank <= 3
  UNION ALL
  SELECT 'currentTrend', bucket, pathname, NULL, bucket, views, visitors, ${noColumns}
  FROM current_trend
  UNION ALL
  SELECT 'referenceTrend', bucket, pathname, NULL, bucket, views, visitors, ${noColumns}
  FROM reference_trend
)
SELECT * FROM tagged
ORDER BY rowKind, CASE WHEN rowKind = 'metric' THEN rowOrder ELSE 0 END, pathname, rowOrder
`;
  const searchBindings = options.search?.trim()
    ? [
        `%${options.search
          .trim()
          .toLowerCase()
          .replaceAll("\\", "\\\\")
          .replaceAll("%", "\\%")
          .replaceAll("_", "\\_")}%`,
      ]
    : [];
  const cursorBindings = cursor
    ? options.sortBy === "change"
      ? [
          cursor.sortClass,
          cursor.sortClass,
          cursor.primary,
          cursor.primary,
          cursor.pathname,
        ]
      : [
          cursor.primary,
          cursor.primary,
          cursor.secondary,
          cursor.primary,
          cursor.secondary,
          cursor.pathname,
        ]
    : [];
  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...currentSide.sourceBindings,
    ...referenceSide.sourceBindings,
    ...currentSide.filterBindings,
    ...searchBindings,
    ...referenceSide.filterBindings,
    ...searchBindings,
    ...cursorBindings,
    limit + 1,
    ...currentBucket.bindings,
    ...referenceBucket.bindings,
  ]);
  const number = (row: Record<string, unknown>, key: string) =>
    Number(row[key] ?? 0);
  const rowsOfKind = (kind: string) =>
    rows.filter((row) => row.rowKind === kind);
  const mapped = rowsOfKind("metric").map((row) => ({
    current: {
      pathname: String(row.pathname ?? ""),
      views: number(row, "current_views"),
      sessions: number(row, "current_sessions"),
      visitors: number(row, "current_visitors"),
      entrances: number(row, "current_entrances"),
      bounces: number(row, "current_bounces"),
      totalDuration: number(row, "current_total_duration"),
      durationViews: number(row, "current_duration_views"),
    },
    reference: {
      pathname: String(row.pathname ?? ""),
      views: number(row, "reference_views"),
      sessions: number(row, "reference_sessions"),
      visitors: number(row, "reference_visitors"),
      entrances: number(row, "reference_entrances"),
      bounces: number(row, "reference_bounces"),
      totalDuration: number(row, "reference_total_duration"),
      durationViews: number(row, "reference_duration_views"),
    },
  }));
  const page = mapped.slice(0, limit);
  const paths = page.map((row) => row.current.pathname);
  // SQLite TRIM and JS trim differ for some legacy whitespace, and the separate
  // reader decides which titles and trends such an address gets.
  const separate = !detailsFit || paths.some((path) => path !== path.trim());
  const [currentDetails, referenceDetails] = separate
    ? await Promise.all([
        queryPageCardDetailsFromD1(
          env,
          siteId,
          current,
          interval,
          currentFilters,
          paths,
          3,
        ),
        queryPageCardDetailsFromD1(
          env,
          siteId,
          reference,
          interval,
          referenceFilters,
          paths,
          0,
        ),
      ])
    : [
        {
          titles: rowsOfKind("title").map(mapPageTitleRow),
          trend: rowsOfKind("currentTrend").map((row) =>
            mapPageTrendRow(row, currentBuckets),
          ),
        },
        {
          titles: [],
          trend: rowsOfKind("referenceTrend").map((row) =>
            mapPageTrendRow(row, referenceBuckets),
          ),
        },
      ];
  return {
    rows: page,
    hasMore: mapped.length > limit,
    currentDetails,
    referenceDetails,
  };
}
/**
 * Pure dashboard-page reader. Pagination parsing and HTTP serialization stay
 * in its protocol adapter.
 */
export async function queryPagesDashboard(
  env: Env,
  siteId: string,
  input: PagesDashboardReaderInput,
): Promise<PagesDashboardResult> {
  const { filters, interval, page, window } = input;
  const comparison = input.comparison;
  const comparisonReference = comparison
    ? {
        window: queryWindowFromTime(comparison.reference.time),
        filters: comparison.reference.filters ?? filters,
      }
    : null;
  let details: PageCardDetails;
  let comparisonDetails: PageCardDetails = { titles: [], trend: [] };
  let currentRows: PageCardAggregateRow[];
  let hasMore: boolean;
  let nextCursor: string | null;
  let referenceByPath = new Map<string, PageCardAggregateRow>();

  if (comparison) {
    const referenceWindow = comparisonReference!.window;
    const comparisonCursor =
      await decodePageCursor<PageDashboardComparisonCursor>(
        env,
        await pagesDashboardComparisonCursorBinding(
          siteId,
          input,
          window,
          filters,
          referenceWindow,
          comparisonReference!.filters,
        ),
        page.cursor,
        "pages-dashboard-comparison",
        pageDashboardComparisonCursor,
      );
    const comparisonPage = await queryPageDashboardComparisonPageFromD1(
      env,
      siteId,
      interval,
      window,
      filters,
      referenceWindow,
      comparisonReference!.filters,
      page.limit,
      {
        metric: comparison.metric,
        sortBy: comparison.sortBy,
        direction: comparison.direction,
        search: input.search,
      },
      comparisonCursor,
    );
    currentRows = comparisonPage.rows.map((row) => row.current);
    referenceByPath = new Map(
      comparisonPage.rows.map((row) => [row.current.pathname, row.reference]),
    );
    hasMore = comparisonPage.hasMore;
    details = comparisonPage.currentDetails;
    comparisonDetails = comparisonPage.referenceDetails;
    const lastPair = comparisonPage.rows.at(-1);
    nextCursor =
      hasMore && lastPair
        ? await encodePageCursor(
            env,
            await pagesDashboardComparisonCursorBinding(
              siteId,
              input,
              window,
              filters,
              referenceWindow,
              comparisonReference!.filters,
            ),
            (() => {
              const currentMetrics = mapPageCardMetrics(lastPair.current);
              const referenceMetrics = mapPageCardMetrics(lastPair.reference);
              const currentValue = currentMetrics[comparison.metric] ?? -1;
              const referenceValue = referenceMetrics[comparison.metric] ?? -1;
              const relative =
                currentValue < 0 || referenceValue < 0
                  ? null
                  : referenceValue <= 0
                    ? currentValue <= 0
                      ? 0
                      : null
                    : (currentValue - referenceValue) / referenceValue;
              return {
                sortClass:
                  currentValue < 0 || referenceValue < 0
                    ? -1
                    : referenceValue === 0 && currentValue > 0
                      ? 1
                      : 0,
                primary:
                  comparison.sortBy === "reference"
                    ? referenceValue
                    : comparison.sortBy === "change"
                      ? (relative ?? 0)
                      : currentValue,
                secondary:
                  comparison.sortBy === "current"
                    ? referenceValue
                    : comparison.sortBy === "reference"
                      ? currentValue
                      : 0,
                pathname: lastPair.current.pathname,
              };
            })(),
          )
        : null;
  } else {
    const cursor = await decodePageCursor<PageDashboardCursor>(
      env,
      await pagesDashboardCursorBinding(siteId, input),
      page.cursor,
      "pages-dashboard",
      pageDashboardCursor,
    );
    const combined = await queryPageCardMetricsAndDetailsFromD1(
      env,
      siteId,
      window,
      interval,
      filters,
      page.limit,
      {
        cursor,
        search: input.search,
        sort: input.sort?.key,
        direction: input.sort?.direction,
      },
    );
    const requestedRows = combined.metrics;
    details = combined.details;
    hasMore = requestedRows.length > page.limit;
    currentRows = hasMore ? requestedRows.slice(0, page.limit) : requestedRows;
    const lastRow = currentRows.at(-1);
    nextCursor =
      hasMore && lastRow
        ? await encodePageCursor(
            env,
            await pagesDashboardCursorBinding(siteId, input),
            {
              primary:
                input.sort?.key === "visitors"
                  ? lastRow.visitors
                  : input.sort?.key === "sessions"
                    ? lastRow.sessions
                    : input.sort?.key === "bounceRate"
                      ? lastRow.entrances > 0
                        ? lastRow.bounces / lastRow.entrances
                        : -1
                      : input.sort?.key === "pagesPerSession"
                        ? lastRow.sessions > 0
                          ? lastRow.views / lastRow.sessions
                          : 0
                        : input.sort?.key === "avgDurationMs"
                          ? lastRow.sessions > 0
                            ? lastRow.totalDuration / lastRow.sessions
                            : 0
                          : lastRow.views,
              secondary:
                (input.sort?.key ?? "views") === "views" ||
                input.sort?.key === "bounceRate"
                  ? lastRow.sessions
                  : lastRow.views,
              pathname: lastRow.pathname,
            },
          )
        : null;
  }
  if (currentRows.length === 0) {
    return {
      interval,
      items: [],
      pagination: {
        limit: page.limit,
        returned: 0,
        hasMore: false,
        nextCursor: null,
      },
    };
  }

  const pathnames = currentRows.map((row) => row.pathname);
  const previousStartMs = Math.max(
    window.startMs - (window.endExclusiveMs - window.startMs),
    0,
  );
  const previousWindow: QueryWindow = {
    startMs: previousStartMs,
    endExclusiveMs: window.startMs,
    nowMs: window.nowMs,
    timeZone: window.timeZone,
  };

  const previousRows = comparison
    ? []
    : await queryPageCardMetricsFromD1(env, siteId, previousWindow, filters, {
        pathnames,
      });

  const previousByPath = new Map<string, PageCardAggregateRow>();
  for (const row of previousRows) {
    previousByPath.set(row.pathname, row);
  }

  const titlesByPath = new Map<string, string[]>();
  for (const row of details.titles) {
    const titles = titlesByPath.get(row.pathname) ?? [];
    if (titles.length >= 3) continue;
    const title = row.title.trim();
    if (!title || titles.includes(title)) continue;
    titles.push(title);
    titlesByPath.set(row.pathname, titles);
  }

  const mapTrends = (rows: readonly PageCardTrendRow[]) => {
    const trends = new Map<
      string,
      Array<{ timestampMs: number; views: number; visitors: number }>
    >();
    for (const row of rows) {
      const trend = trends.get(row.pathname) ?? [];
      trend.push({
        timestampMs: row.timestampMs,
        views: row.views,
        visitors: row.visitors,
      });
      trends.set(row.pathname, trend);
    }
    return trends;
  };
  const trendByPath = mapTrends(details.trend);
  const comparisonTrendByPath = mapTrends(comparisonDetails.trend);

  return {
    interval,
    items: currentRows.map((row) => {
      const previousRow =
        (comparison
          ? referenceByPath.get(row.pathname)
          : previousByPath.get(row.pathname)) ?? emptyOverviewAggregateRow();
      const metrics = mapPageCardMetrics(row);
      const previousMetrics = mapPageCardMetrics(previousRow);
      const changes = {
        views: {
          absolute: metrics.views - previousMetrics.views,
          relative: percentChange(metrics.views, previousMetrics.views),
        },
        visitors: {
          absolute: metrics.visitors - previousMetrics.visitors,
          relative: percentChange(metrics.visitors, previousMetrics.visitors),
        },
        sessions: {
          absolute: metrics.sessions - previousMetrics.sessions,
          relative: percentChange(metrics.sessions, previousMetrics.sessions),
        },
        bounceRate: {
          absolute:
            metrics.bounceRate === null || previousMetrics.bounceRate === null
              ? null
              : metrics.bounceRate - previousMetrics.bounceRate,
          relative:
            metrics.bounceRate === null || previousMetrics.bounceRate === null
              ? null
              : percentChange(metrics.bounceRate, previousMetrics.bounceRate),
        },
        pagesPerSession: {
          absolute: metrics.pagesPerSession - previousMetrics.pagesPerSession,
          relative: percentChange(
            metrics.pagesPerSession,
            previousMetrics.pagesPerSession,
          ),
        },
        avgDurationMs: {
          absolute: metrics.avgDurationMs - previousMetrics.avgDurationMs,
          relative: percentChange(
            metrics.avgDurationMs,
            previousMetrics.avgDurationMs,
          ),
        },
      };
      return {
        pathname: normalizePathname(row.pathname),
        titles: titlesByPath.get(row.pathname) ?? [],
        trend: trendByPath.get(row.pathname) ?? [],
        ...(comparison
          ? { referenceTrend: comparisonTrendByPath.get(row.pathname) ?? [] }
          : {}),
        metrics,
        changeRates: {
          views: changes.views.relative,
          visitors: changes.visitors.relative,
          sessions: changes.sessions.relative,
          bounceRate: changes.bounceRate.relative,
          pagesPerSession: changes.pagesPerSession.relative,
          avgDurationMs: changes.avgDurationMs.relative,
        },
        ...(comparison ? { reference: previousMetrics, change: changes } : {}),
      };
    }),
    pagination: {
      limit: page.limit,
      returned: currentRows.length,
      hasMore,
      nextCursor,
    },
  };
}
