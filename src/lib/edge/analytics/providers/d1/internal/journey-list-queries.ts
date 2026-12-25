import {
  createScopedFilterPlan,
  EMPTY_FILTER_DOCUMENT,
  type FilterDocument,
  type FunnelConfigV2,
  type JourneyAnalysisContext,
} from "@/lib/edge/analytics/contract";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import { pageResult } from "@/lib/pagination";

import type {
  JourneyEventRow,
  ListSort,
  QueryWindow,
  SessionListSortKey,
  SessionRow,
  VisitorListSortKey,
  VisitorRow,
} from "./core";
import {
  browserMajorVersionExpr,
  buildCustomEventSourceCte,
  buildVisitFilterSql,
  buildVisitSourceCte,
  DEFAULT_SESSION_LIST_SORT,
  DEFAULT_VISITOR_LIST_SORT,
  eventSourceBindings,
  queryD1All,
  visitSourceBindings,
} from "./core";
import { fitsConversionBatch } from "./core-sources";
import {
  assertHistoricalConfigShape,
  buildFunnelMembershipSqlPlan,
} from "./funnel-planner";
import { buildFunnelTrailMembership } from "./funnel-trails";
import {
  buildSessionAggregationSql,
  buildVisitorAggregationSql,
} from "./journey-aggregation-sql";
import {
  buildJourneySearchSql,
  mapJourneyEventRow,
  mapSessionRow,
  mapVisitorRow,
  sessionListOrderBy,
  visitorListOrderBy,
  whereClauseWithTarget,
} from "./journey-helpers";
import type { ScopedDatasetSql } from "./scoped-dataset";
import {
  applyObservationFilterToScopedDataset,
  compileScopedDatasetSql,
  scopedDatasetFor,
  scopedDatasetForUnpreparedReader,
} from "./scoped-dataset";
import { sessionPathMembershipSql } from "./session-paths";
export type JourneyListAnalysis =
  | { readonly type: "goal"; readonly filter: FilterDocument }
  | {
      readonly type: "funnel";
      readonly config: FunnelConfigV2;
      readonly stepIndex: number;
      readonly outcome?: "converted" | "dropoff";
    }
  | Extract<JourneyAnalysisContext, { readonly type: "path" }>;
export interface VisitorListCursor {
  sortValue: number;
  lastSeenAt?: number;
  visitorId: string;
}
export interface SessionListCursor {
  sortValue: number;
  startedAt?: number;
  sessionId: string;
}
export interface VisitorListPage {
  rows: VisitorRow[];
  nextCursor: VisitorListCursor | null;
}
export interface SessionListPage {
  rows: SessionRow[];
  nextCursor: SessionListCursor | null;
}
export interface JourneyEventCursor {
  readonly occurredAt: number;
  readonly id: string;
}
export interface JourneyEventPage {
  readonly items: readonly JourneyEventRow[];
  readonly pagination: {
    readonly limit: number;
    readonly returned: number;
    readonly hasMore: boolean;
    readonly nextCursor: JourneyEventCursor | null;
  };
}
/**
 * Direct readers receive normalized filters without scoped-query metadata.
 * Resolve filter/search membership first, then expand each matching entity to
 * every visit in the window so aggregation is not limited to the hit row.
 */
function entityFilterCtes(
  entity: "visitor" | "session",
  filterClause: string,
  searchCondition?: string,
): string {
  const column = entity === "visitor" ? "visitor_id" : "session_id";
  const entityRelation =
    entity === "visitor"
      ? "visitor_filter_entities"
      : "session_filter_entities";
  return `${entityRelation} AS (
  SELECT DISTINCT visit_source.${column}
  FROM visit_source
  ${filterClause}
    AND visit_source.${column} != ''
    ${searchCondition ? `AND ${searchCondition}` : ""}
),
filtered_visits AS (
  SELECT v.*, 1 AS is_visit_observation
  FROM visit_source v
  INNER JOIN ${entityRelation} entity_ids
    ON entity_ids.${column} = v.${column}
)`;
}
const EVENT_ONLY_VISIT_PROJECTION = `
    e.visit_id,
    e.site_id,
    e.site_pk,
    e.visitor_id,
    e.session_id,
    NULL,
    e.occurred_at,
    e.occurred_at,
    e.occurred_at,
    e.occurred_at,
    NULL,
    NULL,
    NULL,
    e.pathname,
    e.query_string,
    e.hash_fragment,
    e.hostname,
    e.title,
    e.referrer_url,
    e.referrer_host,
    e.utm_source,
    e.utm_medium,
    e.utm_campaign,
    e.utm_term,
    e.utm_content,
    NULL,
    e.country,
    e.region,
    e.region_code,
    e.city,
    e.continent,
    NULL,
    NULL,
    NULL,
    NULL,
    e.timezone,
    e.as_organization,
    NULL,
    e.browser,
    e.browser_version,
    e.os,
    e.os_version,
    e.device_type,
    e.screen_width,
    e.screen_height,
    e.language,
    e.user_id,
    e.user_name,
    NULL,
    NULL,
    NULL,
    NULL,
    NULL,
    NULL,
    0 AS is_visit_observation`;
// Default session pages without search consume only these fields after
// scope qualification. Keep the Visit and Event-only projections aligned;
// the latter preserves the established event timestamp and null semantics.
const SESSION_LIST_FACT_COLUMNS = [
  "visit_id",
  "session_id",
  "visitor_id",
  "started_at",
  "last_activity_at",
  "ended_at",
  "duration_ms",
  "status",
  "pathname",
  "referrer_host",
  "referrer_url",
  "country",
  "region",
  "region_code",
  "city",
  "latitude",
  "longitude",
  "browser",
  "browser_version",
  "os",
  "os_version",
  "device_type",
  "screen_width",
  "screen_height",
  "user_id",
  "user_name",
] as const;
const SESSION_LIST_VISIT_PROJECTION = SESSION_LIST_FACT_COLUMNS.map(
  (column) => "v." + column,
).join(", ");
const SESSION_LIST_EVENT_PROJECTION =
  SESSION_LIST_FACT_COLUMNS.map((column) => {
    switch (column) {
      case "started_at":
      case "last_activity_at":
      case "ended_at":
        return "e.occurred_at";
      case "duration_ms":
      case "status":
      case "latitude":
      case "longitude":
        return "NULL";
      default:
        return "e." + column;
    }
  }).join(", ") + ", 0 AS is_visit_observation";
// The canonical unfiltered dataset is single-site (site_id is unique in
// site_identities). Page times prefer visits; events are fallback observations
// only for sessions without visits. Count all events, including events for
// legacy whitespace IDs with visits, but never admit whitespace-only events.
function sessionPagePresenceFactsCte(dataset: ScopedDatasetSql): string {
  return `page_facts AS NOT MATERIALIZED (
  SELECT v.session_id, v.started_at, 1 AS is_visit
  FROM ${dataset.visitRelation} v
  UNION ALL
  SELECT e.session_id, e.occurred_at AS started_at, 0 AS is_visit
  FROM ${dataset.eventRelation} e
  WHERE e.site_pk IS NOT NULL AND COALESCE(e.session_id, '') != ''
)`;
}
function sessionPagePresenceDetailsCte(dataset: ScopedDatasetSql): string {
  return `filtered_visits AS (
  SELECT ${SESSION_LIST_VISIT_PROJECTION}, 1 AS is_visit_observation
  FROM ${dataset.visitRelation} v
  WHERE v.session_id IN (SELECT sessionId FROM page_entities)
  UNION ALL
  SELECT ${SESSION_LIST_EVENT_PROJECTION}
  FROM ${dataset.eventRelation} e
  WHERE e.session_id IN (SELECT sessionId FROM page_entities WHERE hasVisit=0)
    AND e.site_pk IS NOT NULL AND TRIM(COALESCE(e.session_id, '')) != ''
)`;
}
function scopedAggregationFilteredVisitsCte(
  dataset: ScopedDatasetSql,
  entity: "visitor" | "session",
  targetClause: string,
  omitRedundantSessionMembership = false,
  compactSessionFacts = false,
  pageMode?: "time" | "details",
): string {
  const column = entity === "visitor" ? "visitor_id" : "session_id";
  const eventTargetClause = targetClause.replace(
    /^WHERE\s+(session_id|visitor_id)\s*=/i,
    "WHERE e.$1 =",
  );
  const visitProjection =
    pageMode === "time"
      ? "v.session_id, v.started_at"
      : (compactSessionFacts ? SESSION_LIST_VISIT_PROJECTION : "v.*") +
        ", 1 AS is_visit_observation";
  const eventProjection =
    pageMode === "time"
      ? "e.session_id, e.occurred_at AS started_at"
      : compactSessionFacts
        ? SESSION_LIST_EVENT_PROJECTION
        : EVENT_ONLY_VISIT_PROJECTION;
  const pageVisitWhere =
    pageMode === "details"
      ? "WHERE v.session_id IN (SELECT sessionId FROM page_entities)"
      : targetClause;
  const pageEventWhere =
    pageMode === "details"
      ? "e.session_id IN (SELECT sessionId FROM page_entities) AND "
      : "";
  return `${pageMode === "time" ? "page_facts AS NOT MATERIALIZED" : "filtered_visits AS"} (
  SELECT ${visitProjection}
  FROM ${dataset.visitRelation} v
  ${pageVisitWhere}
  UNION ALL
  SELECT ${eventProjection}
  FROM ${dataset.eventRelation} e
  ${
    omitRedundantSessionMembership
      ? "WHERE " +
        pageEventWhere +
        "e.site_pk IS NOT NULL AND TRIM(COALESCE(e.session_id, '')) != '' AND"
      : `INNER JOIN ${entity === "visitor" ? dataset.visitorRelation : dataset.sessionRelation} entity_ids
    ON entity_ids.site_pk = e.site_pk
   AND entity_ids.${column} = e.${column}
  WHERE`
  } NOT EXISTS (
    SELECT 1
    FROM ${dataset.visitRelation} existing_visit
    WHERE existing_visit.site_pk = e.site_pk
      AND existing_visit.${column} = e.${column}
  )
  ${eventTargetClause ? eventTargetClause.replace(/^WHERE\s+/i, "AND ") : ""}
)`;
}
function baseAnalysisDataset(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  entity: "visitor" | "session",
): ScopedDatasetSql {
  const prepared = scopedDatasetFor(siteId, window, filters);
  if (prepared) return prepared;

  if (filters.root !== null) {
    const compatibility = scopedDatasetForUnpreparedReader(
      "goal-summary",
      siteId,
      window,
      filters,
      entity,
    );
    if (compatibility) return compatibility;
  }

  const plan = createScopedFilterPlan(
    "goal-summary",
    EMPTY_FILTER_DOCUMENT,
    "event",
  );
  if (!plan) throw new Error("analysis_scope_unavailable");
  return compileScopedDatasetSql({
    filters: EMPTY_FILTER_DOCUMENT,
    plan,
    siteIds: [siteId],
    window,
  });
}
function analysisEntityDataset(
  base: ScopedDatasetSql,
  membership: {
    readonly ctes: string;
    readonly bindings: readonly { readonly value: string | number | null }[];
    readonly relation: string;
    readonly column: "session_id" | "visitor_id";
  },
): ScopedDatasetSql {
  const prefix = "journey_analysis";
  const ids = `${prefix}_entity_ids`;
  const visits = `${prefix}_visits`;
  const events = `${prefix}_events`;
  const sessions = `${prefix}_sessions`;
  const visitors = `${prefix}_visitors`;
  // The session of an event may come from its visit, which SQLite joins last.
  // A join would compare every event with every entity before that.
  const ctes = `
${base.ctes},
${membership.ctes},
${ids} AS (
  SELECT DISTINCT site_pk, ${membership.column} AS entity_id
  FROM ${membership.relation}
  WHERE site_pk IS NOT NULL
    AND TRIM(COALESCE(${membership.column}, '')) != ''
),
${visits} AS (
  SELECT source.*
  FROM ${base.visitRelation} source
  INNER JOIN ${ids} matching
    ON matching.site_pk = source.site_pk
   AND matching.entity_id = source.${membership.column}
),
${events} AS (
  SELECT source.*
  FROM ${base.eventRelation} source
  WHERE (source.site_pk, source.${membership.column}) IN (
    SELECT site_pk, entity_id FROM ${ids}
  )
),
${sessions} AS (
  SELECT DISTINCT site_pk, session_id
  FROM ${visits}
  WHERE TRIM(COALESCE(session_id, '')) != ''
  UNION
  SELECT DISTINCT site_pk, session_id
  FROM ${events}
  WHERE TRIM(COALESCE(session_id, '')) != ''
),
${visitors} AS (
  SELECT DISTINCT site_pk, visitor_id
  FROM ${visits}
  WHERE TRIM(COALESCE(visitor_id, '')) != ''
  UNION
  SELECT DISTINCT site_pk, visitor_id
  FROM ${events}
  WHERE TRIM(COALESCE(visitor_id, '')) != ''
)`;
  return {
    ctes,
    bindings: [...base.bindings, ...membership.bindings],
    visitRelation: visits,
    eventRelation: events,
    sessionRelation: sessions,
    visitorRelation: visitors,
    scope: base.scope,
  };
}
/** The most that a list binds itself: a search, a cursor, a target, a limit. */
const LIST_BINDINGS = 31;

function funnelMembership(
  { config, stepIndex, outcome }: JourneyListAnalysis & { type: "funnel" },
  base: ScopedDatasetSql,
) {
  assertHistoricalConfigShape(config);
  if (base.uniqueObservationIds === true) {
    // The first form reads less, but needs a bound parameter per listed value.
    for (const inlineTextLists of [true, false]) {
      const plan = buildFunnelTrailMembership(
        config,
        base,
        stepIndex,
        outcome,
        inlineTextLists,
      );
      if (
        plan &&
        fitsConversionBatch(
          base.ctes + plan.ctes,
          base.bindings.length + plan.bindings.length + LIST_BINDINGS,
        )
      )
        return plan;
    }
  }
  return buildFunnelMembershipSqlPlan(config, base, stepIndex, {
    allowHistoricalOverLimit: true,
    outcome,
  });
}
function analysisDatasetFor(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  analysis: JourneyListAnalysis,
  entity: "visitor" | "session",
): ScopedDatasetSql {
  const base = baseAnalysisDataset(siteId, window, filters, entity);
  if (analysis.type === "goal") {
    const matched = applyObservationFilterToScopedDataset(
      base,
      analysis.filter,
      "journey_analysis_goal",
    );
    return analysisEntityDataset(base, {
      ctes: matched.ctes,
      bindings: matched.bindings,
      relation:
        entity === "visitor"
          ? matched.visitorRelation
          : matched.sessionRelation,
      column: entity === "visitor" ? "visitor_id" : "session_id",
    });
  }
  if (analysis.type === "path")
    return analysisEntityDataset(
      base,
      sessionPathMembershipSql(
        siteId,
        base,
        analysis.options,
        analysis.selection,
      ),
    );

  const funnel = funnelMembership(analysis, base);
  return analysisEntityDataset(base, {
    ctes: funnel.ctes,
    bindings: funnel.bindings,
    relation: funnel.relation,
    column: funnel.identity,
  });
}
/**
 * Establishes a target's site/window scope before reading its trajectory.
 * Empty trajectories are valid. Presence is established from the unfiltered
 * observation universe, so a target with only an in-window custom event (or a
 * session whose visit began before the window) is still a real target.
 */
export async function queryJourneyTargetExistsFromD1(
  env: Env,
  siteId: string,
  target: { readonly type: "visitor" | "session"; readonly value: string },
  window: QueryWindow,
): Promise<boolean> {
  const targetColumn = target.type === "visitor" ? "visitor_id" : "session_id";
  const rows = await queryD1All<{ present: number }>(
    env,
    `
SELECT 1 AS present
WHERE EXISTS (
  SELECT 1
  FROM visits
  WHERE site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
    AND ${targetColumn} = ?
    AND started_at >= ? AND started_at < ?
)
OR EXISTS (
  SELECT 1
  FROM visits v
  INNER JOIN events ce
    ON ce.site_pk = v.site_pk AND ce.visit_id = v.visit_id
  WHERE v.site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
    AND v.${targetColumn} = ?
    AND ce.occurred_at >= ? AND ce.occurred_at < ?
)
OR EXISTS (
  SELECT 1
  FROM events ce
  WHERE ce.site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
    AND ce.visit_id IS NULL
    AND ce.${targetColumn} = ?
    AND ce.occurred_at >= ? AND ce.occurred_at < ?
)
`,
    [
      siteId,
      target.value,
      window.startMs,
      window.endExclusiveMs,
      siteId,
      target.value,
      window.startMs,
      window.endExclusiveMs,
      siteId,
      target.value,
      window.startMs,
      window.endExclusiveMs,
    ],
  );
  return rows.length > 0;
}
function visitorCursorFromRow(
  row: VisitorRow,
  sort: ListSort<VisitorListSortKey>,
): VisitorListCursor {
  return sort.key === "lastSeenAt"
    ? { sortValue: row.lastSeenAt, visitorId: row.visitorId }
    : {
        sortValue: row[sort.key],
        lastSeenAt: row.lastSeenAt,
        visitorId: row.visitorId,
      };
}
function sessionCursorFromRow(
  row: SessionRow,
  sort: ListSort<SessionListSortKey>,
): SessionListCursor {
  return sort.key === "startedAt"
    ? { sortValue: row.startedAt, sessionId: row.sessionId }
    : {
        sortValue: sort.key === "durationMs" ? row.durationMs : row[sort.key],
        startedAt: row.startedAt,
        sessionId: row.sessionId,
      };
}
function visitorCursorFilter(
  cursor: VisitorListCursor,
  sort: ListSort<VisitorListSortKey>,
): { clause: string; bindings: Array<string | number> } {
  const column: Record<VisitorListSortKey, string> = {
    firstSeenAt: "vm.firstSeenAt",
    lastSeenAt: "vm.lastSeenAt",
    sessions: "vm.sessions",
    views: "vm.views",
  };
  const primary = column[sort.key];
  const operator = sort.direction === "asc" ? ">" : "<";
  if (sort.key === "lastSeenAt") {
    return {
      clause: `AND (${primary} ${operator} ? OR (${primary} = ? AND vm.visitor_id > ?))`,
      bindings: [cursor.sortValue, cursor.sortValue, cursor.visitorId],
    };
  }
  return {
    clause: `AND (
  ${primary} ${operator} ?
  OR (${primary} = ? AND (vm.lastSeenAt < ? OR (vm.lastSeenAt = ? AND vm.visitor_id > ?)))
)`,
    bindings: [
      cursor.sortValue,
      cursor.sortValue,
      cursor.lastSeenAt!,
      cursor.lastSeenAt!,
      cursor.visitorId,
    ],
  };
}
function sessionCursorFilter(
  cursor: SessionListCursor,
  sort: ListSort<SessionListSortKey>,
): { clause: string; bindings: Array<string | number> } {
  const column: Record<SessionListSortKey, string> = {
    startedAt: "sm.startedAt",
    durationMs: "sm.totalDurationMs",
    views: "sm.views",
  };
  const primary = column[sort.key];
  const operator = sort.direction === "asc" ? ">" : "<";
  if (sort.key === "startedAt") {
    return {
      clause: `AND (${primary} ${operator} ? OR (${primary} = ? AND sm.session_id > ?))`,
      bindings: [cursor.sortValue, cursor.sortValue, cursor.sessionId],
    };
  }
  return {
    clause: `AND (
  ${primary} ${operator} ?
  OR (${primary} = ? AND (sm.startedAt < ? OR (sm.startedAt = ? AND sm.session_id > ?)))
)`,
    bindings: [
      cursor.sortValue,
      cursor.sortValue,
      cursor.startedAt!,
      cursor.startedAt!,
      cursor.sessionId,
    ],
  };
}
export async function queryVisitorsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  targetVisitorId?: string,
  sort: ListSort<VisitorListSortKey> = DEFAULT_VISITOR_LIST_SORT,
  search?: string,
): Promise<VisitorRow[]> {
  const rows: VisitorRow[] = [];
  let cursor: VisitorListCursor | null = null;
  const pageLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
  while (rows.length < limit) {
    const page = await queryVisitorListPageFromD1(
      env,
      siteId,
      window,
      filters,
      {
        limit: pageLimit,
        sort,
        search,
        cursor,
      },
    );
    const candidates = targetVisitorId
      ? page.rows.filter((row) => row.visitorId === targetVisitorId)
      : page.rows;
    rows.push(...candidates.slice(0, limit - rows.length));
    if (rows.length >= limit || !page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return rows;
}
// Only fields consumed by the visitor aggregation after page selection.
const VISITOR_LIST_FACT_COLUMNS = [
  "visit_id",
  "visitor_id",
  "session_id",
  "started_at",
  "country",
  "region",
  "region_code",
  "city",
  "referrer_host",
  "referrer_url",
  "browser",
  "browser_version",
  "os",
  "os_version",
  "device_type",
  "screen_width",
  "screen_height",
  "user_id",
  "user_name",
] as const;
function visitorPagePresenceFactsCte(dataset: ScopedDatasetSql): string {
  return `page_facts AS NOT MATERIALIZED (
  SELECT v.visitor_id, v.started_at, 1 AS is_visit
  FROM ${dataset.visitRelation} v
  UNION ALL
  SELECT e.visitor_id, e.occurred_at AS started_at, 0 AS is_visit
  FROM ${dataset.eventRelation} e
  WHERE e.site_pk IS NOT NULL AND COALESCE(e.visitor_id, '') != ''
)`;
}
function visitorPagePresenceDetailsCte(dataset: ScopedDatasetSql): string {
  const visits = VISITOR_LIST_FACT_COLUMNS.map((column) => "v." + column).join(
    ", ",
  );
  const events = VISITOR_LIST_FACT_COLUMNS.map((column) =>
    column === "started_at" ? "e.occurred_at" : "e." + column,
  ).join(", ");
  return `filtered_visits AS (
  SELECT ${visits}, 1 AS is_visit_observation
  FROM ${dataset.visitRelation} v
  WHERE v.visitor_id IN (SELECT visitorId FROM page_entities)
  UNION ALL
  SELECT ${events}, 0 AS is_visit_observation
  FROM ${dataset.eventRelation} e
  WHERE e.visitor_id IN (SELECT visitorId FROM page_entities WHERE hasVisit=0)
    AND e.site_pk IS NOT NULL AND TRIM(COALESCE(e.visitor_id, '')) != ''
)`;
}
export async function queryVisitorListPageFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  options: {
    limit: number;
    sort: ListSort<VisitorListSortKey>;
    search?: string;
    cursor?: VisitorListCursor | null;
    analysis?: JourneyListAnalysis;
  },
): Promise<VisitorListPage> {
  const scopedDataset = options.analysis
    ? analysisDatasetFor(siteId, window, filters, options.analysis, "visitor")
    : scopedDatasetFor(siteId, window, filters);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const searchSql = buildJourneySearchSql(options.search);
  const hasFilters = !scopedDataset && filters.root !== null;
  const expandEntities = hasFilters;
  const searchCte = searchSql
    ? `,
visitor_search_entities AS (
  SELECT DISTINCT visitor_id
  FROM filtered_visits
  WHERE visitor_id != '' AND ${searchSql.condition}
)`
    : "";
  const searchWhere = searchSql
    ? "AND fv.visitor_id IN (SELECT visitor_id FROM visitor_search_entities)"
    : "";
  const cursor = options.cursor
    ? visitorCursorFilter(options.cursor, options.sort)
    : { clause: "", bindings: [] };
  // A canonical dataset is single-site (site_identities.site_id is unique).
  // Restrict the shared page metrics to the measured default UI shape.
  const windowMs = window.endExclusiveMs - window.startMs;
  const pagePresenceCounts =
    !options.analysis &&
    !options.cursor &&
    !options.search?.trim() &&
    options.sort.key === "lastSeenAt" &&
    options.sort.direction === "desc" &&
    scopedDataset?.scope === "event" &&
    scopedDataset.visitorRelation === "scope_final_visitors" &&
    filters.root === null &&
    options.limit === 50 &&
    windowMs >= 7 * 86_400_000 &&
    windowMs <= 30 * 86_400_000;
  const sql = `
WITH
${scopedDataset?.ctes ?? `${buildVisitSourceCte()},\n${buildCustomEventSourceCte()}`},
${scopedDataset ? `event_source AS (SELECT * FROM ${scopedDataset.eventRelation}),` : ""}
${
  scopedDataset
    ? pagePresenceCounts
      ? visitorPagePresenceFactsCte(scopedDataset)
      : scopedAggregationFilteredVisitsCte(scopedDataset, "visitor", "")
    : expandEntities
      ? entityFilterCtes("visitor", filter?.clause ?? "", searchSql?.condition)
      : `filtered_visits AS (
  SELECT visit_source.*, 1 AS is_visit_observation
  FROM visit_source
  ${filter?.clause ?? ""}
  )`
}
${expandEntities ? "" : searchCte},
${buildVisitorAggregationSql({
  searchWhere: expandEntities ? "" : searchWhere,
  browserVersionExpression: browserMajorVersionExpr(),
  cursorWhere: cursor.clause,
  orderBy: visitorListOrderBy(options.sort),
  limitOffset: "LIMIT ?",
  pageFirst: true,
  pageSortKey: options.sort.key,
  pagePresenceDetailsCte:
    pagePresenceCounts && scopedDataset
      ? visitorPagePresenceDetailsCte(scopedDataset)
      : undefined,
})}`;
  const records = await queryD1All<Record<string, unknown>>(env, sql, [
    ...(scopedDataset
      ? scopedDataset.bindings.map((binding) => binding.value)
      : [
          ...visitSourceBindings(siteId, window),
          ...eventSourceBindings(siteId, window),
        ]),
    ...(filter?.bindings ?? []),
    ...(searchSql?.bindings ?? []),
    ...cursor.bindings,
    options.limit + 1,
  ]);
  const hasMore = records.length > options.limit;
  const pageRecords = hasMore ? records.slice(0, options.limit) : records;
  const rows = pageRecords.map(mapVisitorRow);
  const lastRow = rows.at(-1);
  return {
    rows,
    nextCursor:
      hasMore && lastRow ? visitorCursorFromRow(lastRow, options.sort) : null,
  };
}
export async function querySessionsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  target?: { type: "visitor" | "session"; value: string },
  sort: ListSort<SessionListSortKey> = DEFAULT_SESSION_LIST_SORT,
  search?: string,
): Promise<SessionRow[]> {
  const rows: SessionRow[] = [];
  let cursor: SessionListCursor | null = null;
  const pageLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
  while (rows.length < limit) {
    const page = await querySessionListPageFromD1(
      env,
      siteId,
      window,
      filters,
      {
        limit: pageLimit,
        sort,
        search,
        cursor,
        target,
      },
    );
    rows.push(...page.rows.slice(0, limit - rows.length));
    if (rows.length >= limit || !page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return rows;
}
export async function querySessionListPageFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  options: {
    limit: number;
    sort: ListSort<SessionListSortKey>;
    search?: string;
    cursor?: SessionListCursor | null;
    target?: { readonly type: "visitor" | "session"; readonly value: string };
    analysis?: JourneyListAnalysis;
  },
): Promise<SessionListPage> {
  const scopedDataset = options.analysis
    ? analysisDatasetFor(siteId, window, filters, options.analysis, "session")
    : scopedDatasetFor(siteId, window, filters);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const searchSql = buildJourneySearchSql(options.search);
  const hasFilters = !scopedDataset && filters.root !== null;
  const expandEntities = hasFilters;
  const searchCte = searchSql
    ? `,
session_search_entities AS (
  SELECT DISTINCT session_id
  FROM filtered_visits
  WHERE session_id != '' AND ${searchSql.condition}
)`
    : "";
  const searchWhere = searchSql
    ? "AND fv.session_id IN (SELECT session_id FROM session_search_entities)"
    : "";
  const cursor = options.cursor
    ? sessionCursorFilter(options.cursor, options.sort)
    : { clause: "", bindings: [] };
  const targetColumn =
    options.target?.type === "visitor"
      ? "visitor_id"
      : options.target?.type === "session"
        ? "session_id"
        : "";
  const targetClause = options.target
    ? scopedDataset
      ? `WHERE ${targetColumn} = ?`
      : whereClauseWithTarget(filter?.clause ?? "", {
          column: targetColumn,
          value: options.target.value,
        })
    : (filter?.clause ?? "");
  // The canonical session relation is the distinct union of scoped
  // visits and events. A nonblank event session already belongs to it.
  // Keep other datasets and query shapes on the original path.
  const root = filters.root;
  const defaultScopedSessionPage =
    !options.analysis &&
    !options.target &&
    !options.cursor &&
    !options.search?.trim() &&
    options.sort.key === "startedAt" &&
    options.sort.direction === "desc" &&
    scopedDataset?.sessionRelation === "scope_final_sessions";
  const omitRedundantSessionMembership =
    defaultScopedSessionPage &&
    (scopedDataset?.scope === "visitor" ||
      scopedDataset?.scope === "session") &&
    root?.kind === "and" &&
    root.children.some((child) => child.kind === "or" || child.kind === "not");
  const compactSessionFacts =
    defaultScopedSessionPage &&
    (omitRedundantSessionMembership ||
      (scopedDataset?.scope === "event" && root === null));
  // A narrow time scan plus indexed detail reads is cheaper for measured
  // small, long-window unfiltered pages. Do not repeat expensive entity
  // qualification or apply it to larger pages / short windows.
  const windowMs = window.endExclusiveMs - window.startMs;
  const narrowDefaultPage =
    defaultScopedSessionPage &&
    scopedDataset?.scope === "event" &&
    root === null &&
    Number.isInteger(options.limit) &&
    options.limit >= 10 &&
    options.limit <= 20 &&
    windowMs >= 7 * 86_400_000 &&
    windowMs <= 30 * 86_400_000;
  // The dashboard's 50-row page benefits from retaining the visit-presence
  // flag and event count in the same time aggregation. Smaller/shorter
  // unmeasured shapes and the legacy 80-row API page keep their old paths.
  const pagePresenceCounts =
    defaultScopedSessionPage &&
    scopedDataset?.scope === "event" &&
    root === null &&
    options.limit === 50 &&
    windowMs >= 7 * 86_400_000 &&
    windowMs <= 30 * 86_400_000;
  const sql = `
WITH
${scopedDataset?.ctes ?? `${buildVisitSourceCte()},\n${buildCustomEventSourceCte()}`},
${scopedDataset ? `event_source AS (SELECT * FROM ${scopedDataset.eventRelation}),` : ""}
${
  scopedDataset
    ? pagePresenceCounts
      ? sessionPagePresenceFactsCte(scopedDataset)
      : scopedAggregationFilteredVisitsCte(
          scopedDataset,
          "session",
          targetClause,
          omitRedundantSessionMembership || narrowDefaultPage,
          compactSessionFacts,
          narrowDefaultPage ? "time" : undefined,
        )
    : expandEntities
      ? entityFilterCtes("session", targetClause, searchSql?.condition)
      : `filtered_visits AS (
  SELECT visit_source.*, 1 AS is_visit_observation
  FROM visit_source
  ${targetClause}
  )`
}
${expandEntities ? "" : searchCte},
${buildSessionAggregationSql({
  searchWhere: expandEntities ? "" : searchWhere,
  browserVersionExpression: browserMajorVersionExpr(),
  cursorWhere: cursor.clause,
  orderBy: sessionListOrderBy(options.sort),
  limitOffset: "LIMIT ?",
  pageFirst: true,
  pageSortKey: options.sort.key,
  pagePresenceCounts,
  pageDetailsCte:
    pagePresenceCounts && scopedDataset
      ? sessionPagePresenceDetailsCte(scopedDataset)
      : narrowDefaultPage && scopedDataset
        ? scopedAggregationFilteredVisitsCte(
            scopedDataset,
            "session",
            "",
            true,
            true,
            "details",
          )
        : undefined,
})}`;
  const records = await queryD1All<Record<string, unknown>>(env, sql, [
    ...(scopedDataset
      ? scopedDataset.bindings.map((binding) => binding.value)
      : [
          ...visitSourceBindings(siteId, window),
          ...eventSourceBindings(siteId, window),
        ]),
    ...(scopedDataset && options.target
      ? [options.target.value, options.target.value]
      : options.target
        ? [options.target.value]
        : []),
    ...(filter?.bindings ?? []),
    ...(searchSql?.bindings ?? []),
    ...cursor.bindings,
    options.limit + 1,
  ]);
  const hasMore = records.length > options.limit;
  const pageRecords = hasMore ? records.slice(0, options.limit) : records;
  const rows = pageRecords.map(mapSessionRow);
  const lastRow = rows.at(-1);
  return {
    rows,
    nextCursor:
      hasMore && lastRow ? sessionCursorFromRow(lastRow, options.sort) : null,
  };
}
export async function queryJourneyEventsPageFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  target: { type: "visitor" | "session"; value: string },
  limit: number,
  cursor?: JourneyEventCursor | null,
): Promise<JourneyEventPage> {
  const scopedDataset = scopedDatasetFor(siteId, window, filters, target);
  const filter = scopedDataset
    ? null
    : buildVisitFilterSql(filters, "visit_source", { window });
  const targetColumn = target.type === "visitor" ? "visitor_id" : "session_id";
  const targetClause = scopedDataset
    ? `WHERE ${targetColumn} = ?`
    : whereClauseWithTarget(filter?.clause ?? "", {
        column: targetColumn,
        value: target.value,
      });
  // Linked events follow the filtered visits; standalone events (no Visit)
  // carry their own identity and only qualify while no Visit filter applies.
  const eventTargetClause = scopedDataset
    ? `WHERE es.${targetColumn} = ?`
    : `WHERE fv.visit_id IS NOT NULL
    OR (es.visit_id IS NULL AND es.${targetColumn} = ? AND ${filter?.clause ? 0 : 1})`;
  const customEventProjection = scopedDataset
    ? `
    es.session_id AS sessionId,
    es.visitor_id AS visitorId,
    es.pathname AS pathname,
    es.hash_fragment AS hash,
    es.title AS title,
    es.hostname AS hostname,
    es.referrer_host AS referrerHost,
    es.referrer_url AS referrerUrl,
    es.country AS country,
    es.region AS region,
    es.city AS city,
    es.browser AS browser,
    es.browser_version AS browserVersion,
    es.os AS os,
    es.os_version AS osVersion,
    es.device_type AS deviceType,
    es.screen_width AS screenWidth,
    es.screen_height AS screenHeight,
    0 AS durationMs,
    NULL AS perfTtfbMs,
    NULL AS perfFcpMs,
    NULL AS perfLcpMs,
    NULL AS perfCls,
    NULL AS perfInpMs`
    : `
    COALESCE(fv.session_id, es.session_id) AS sessionId,
    COALESCE(fv.visitor_id, es.visitor_id) AS visitorId,
    COALESCE(NULLIF(es.pathname, ''), fv.pathname) AS pathname,
    COALESCE(NULLIF(es.hash_fragment, ''), fv.hash_fragment) AS hash,
    COALESCE(NULLIF(es.title, ''), fv.title) AS title,
    COALESCE(NULLIF(es.hostname, ''), fv.hostname) AS hostname,
    COALESCE(NULLIF(es.referrer_host, ''), fv.referrer_host) AS referrerHost,
    COALESCE(NULLIF(es.referrer_url, ''), fv.referrer_url) AS referrerUrl,
    COALESCE(NULLIF(es.country, ''), fv.country) AS country,
    COALESCE(NULLIF(es.region, ''), fv.region) AS region,
    COALESCE(NULLIF(es.city, ''), fv.city) AS city,
    COALESCE(NULLIF(es.browser, ''), fv.browser) AS browser,
    fv.browser_version AS browserVersion,
    COALESCE(NULLIF(es.os, ''), fv.os) AS os,
    COALESCE(NULLIF(es.os_version, ''), fv.os_version) AS osVersion,
    COALESCE(NULLIF(es.device_type, ''), fv.device_type) AS deviceType,
    COALESCE(es.screen_width, fv.screen_width) AS screenWidth,
    COALESCE(es.screen_height, fv.screen_height) AS screenHeight,
    0 AS durationMs,
    fv.perf_ttfb_ms AS perfTtfbMs,
    fv.perf_fcp_ms AS perfFcpMs,
    fv.perf_lcp_ms AS perfLcpMs,
    fv.perf_cls AS perfCls,
    fv.perf_inp_ms AS perfInpMs`;
  const cursorClause = cursor
    ? "WHERE occurredAt < ? OR (occurredAt = ? AND id < ?)"
    : "";
  const sql = `
WITH
${scopedDataset?.ctes ?? `${buildVisitSourceCte()},\n${buildCustomEventSourceCte()}`},
${scopedDataset ? `event_source AS (SELECT * FROM ${scopedDataset.eventRelation}),` : ""}
filtered_visits AS (
  SELECT *
  FROM ${scopedDataset?.visitRelation ?? "visit_source"}
  ${targetClause}
),
page_events AS (
  SELECT
    visit_id AS id,
    'pageview' AS kind,
    'pageview' AS eventType,
    started_at AS occurredAt,
    visit_id AS visitId,
    session_id AS sessionId,
    visitor_id AS visitorId,
    pathname,
    hash_fragment AS hash,
    title,
    hostname,
    referrer_host AS referrerHost,
    referrer_url AS referrerUrl,
    country,
    region,
    city,
    browser,
    browser_version AS browserVersion,
    os,
    os_version AS osVersion,
    device_type AS deviceType,
    screen_width AS screenWidth,
    screen_height AS screenHeight,
    COALESCE(duration_ms, 0) AS durationMs,
    perf_ttfb_ms AS perfTtfbMs,
    perf_fcp_ms AS perfFcpMs,
    perf_lcp_ms AS perfLcpMs,
    perf_cls AS perfCls,
    perf_inp_ms AS perfInpMs
  FROM filtered_visits
),
custom_event_rows AS (
  SELECT
    es.event_id AS id,
    'custom' AS kind,
    es.event_name AS eventType,
    es.occurred_at AS occurredAt,
    es.visit_id AS visitId,
    ${customEventProjection}
  FROM event_source es
  ${scopedDataset ? "" : "LEFT JOIN filtered_visits fv ON fv.visit_id = es.visit_id"}
  ${eventTargetClause}
)
SELECT *
FROM (
  SELECT * FROM page_events
  UNION ALL
  SELECT * FROM custom_event_rows
)
AS journey_events
${cursorClause}
ORDER BY occurredAt DESC, id DESC
LIMIT ?
`;
  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...(scopedDataset
      ? scopedDataset.bindings.map((binding) => binding.value)
      : [
          ...visitSourceBindings(siteId, window),
          ...eventSourceBindings(siteId, window),
        ]),
    target.value,
    ...(filter?.bindings ?? []),
    target.value,
    ...(cursor ? [cursor.occurredAt, cursor.occurredAt, cursor.id] : []),
    limit + 1,
  ]);
  const mapped = rows.map(mapJourneyEventRow);
  const page = pageResult(mapped, limit);
  const last = page.last;
  return {
    items: page.rows,
    pagination: {
      limit,
      returned: page.rows.length,
      hasMore: page.hasMore,
      nextCursor:
        page.hasMore && last
          ? { occurredAt: last.occurredAt, id: last.id }
          : null,
    },
  };
}
export async function queryJourneyEventsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  target: { type: "visitor" | "session"; value: string },
  limit: number,
): Promise<JourneyEventRow[]> {
  const page = await queryJourneyEventsPageFromD1(
    env,
    siteId,
    window,
    filters,
    target,
    limit,
  );
  return [...page.items];
}
