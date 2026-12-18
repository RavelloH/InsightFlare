import {
  analyticsFilterRegistry,
  effectiveScopeForPagination,
  filterFingerprint,
  type QueryAudience,
} from "@/lib/edge/analytics/contract";
import { eventKeySql } from "@/lib/edge/analytics/contract/event-identity";
import type { Env } from "@/lib/edge/types";
import { systemEventRegistry } from "@/lib/events/registry";

import type {
  DimensionRow,
  EventSummaryCards,
  EventSummaryRow,
  FilterDocument,
  QueryWindow,
} from "./core";
import { buildEventFilteredSourceCte, queryD1All } from "./core";
import {
  type HybridCountOptions,
  readUnfilteredEventTotal,
} from "./events-hybrid-counts";
import {
  decodePageCursor,
  encodePageCursor,
  hasExactKeys,
  type PageResult,
  pageResult,
  paginationBindingForWindow,
} from "./pagination";

export interface EventTypeAggregateCursor {
  readonly views: number;
  readonly sessions: number;
  readonly value: string;
  /** 1 for a system event identity, 0 for an ordinary name. */
  readonly system: number;
}

export interface EventTypeReadOptions {
  /**
   * Only ordinary names. Used by `event.name` filter suggestions: that filter
   * addresses ordinary names only, so system identities are never offered.
   */
  readonly ordinaryOnly?: boolean;
  /** Public reports keep the previously ordinary outbound observation, not business events. */
  readonly includeMigratedOutbound?: boolean;
  /** Key suggestions include tagged names; never suggest unknown system names. */
  readonly taggedKeys?: boolean;
}

function eventTypeRow(row: Record<string, unknown>): DimensionRow {
  return {
    value: String(row.value ?? ""),
    ...(Number(row.system ?? 0) === 1 ? { system: 1 } : {}),
    views: Number(row.views ?? 0),
    sessions: Number(row.sessions ?? 0),
    visitors: Number(row.visitors ?? 0),
  };
}

function eventTypeCursor(value: unknown): EventTypeAggregateCursor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  return hasExactKeys(candidate, ["views", "sessions", "value", "system"]) &&
    (candidate.system === 0 || candidate.system === 1) &&
    typeof candidate.views === "number" &&
    Number.isFinite(candidate.views) &&
    typeof candidate.sessions === "number" &&
    Number.isFinite(candidate.sessions) &&
    typeof candidate.value === "string"
    ? (candidate as unknown as EventTypeAggregateCursor)
    : null;
}

function eventTypeCursorBinding(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  search?: string,
  audience: QueryAudience = "private-dashboard",
  options?: EventTypeReadOptions,
): Promise<string> {
  return paginationBindingForWindow(window, [
    "analytics-event-types-v2",
    options?.includeMigratedOutbound
      ? "ordinary-with-outbound"
      : options?.ordinaryOnly
        ? "ordinary"
        : options?.taggedKeys
          ? "tagged"
          : "all",
    audience,
    siteId,
    window.startMs,
    window.endExclusiveMs,
    window.timeZone,
    filterFingerprint(filters, analyticsFilterRegistry),
    effectiveScopeForPagination(filters),
    search?.trim().toLowerCase() ?? "",
  ]);
}

const REGISTERED_EVENT_NAMES = systemEventRegistry.definitions.map(
  ({ name }) => name,
);
function eventTypeSuggestionWhere(options?: EventTypeReadOptions): string {
  if (!options?.taggedKeys) return "";
  if (!REGISTERED_EVENT_NAMES.length) return "AND system = 0";
  return (
    "AND (system = 0 OR value IN (" +
    REGISTERED_EVENT_NAMES.map(() => "?").join(", ") +
    "))"
  );
}
function eventTypeSearchExpression(options?: EventTypeReadOptions): string {
  return options?.taggedKeys
    ? "(CASE WHEN system = 1 THEN 'system:' ELSE 'custom:' END || value)"
    : "value";
}
function searchPattern(search?: string): string | null {
  const normalized = search?.trim().toLowerCase();
  return normalized
    ? `%${normalized.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`
    : null;
}

async function queryCustomEventNamesFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  search?: string,
  options?: EventTypeReadOptions,
): Promise<DimensionRow[]> {
  const source = buildEventFilteredSourceCte(
    siteId,
    window,
    filters,
    undefined,
    {
      ordinaryOnly: options?.ordinaryOnly,
      includeMigratedOutbound: options?.includeMigratedOutbound,
    },
  );
  const limitClause = limit > 0 ? "\nLIMIT ?" : "";
  const sql = `
${source.cte},
event_rollup AS (
  SELECT
    COALESCE(event_name, '') AS value,
    event_system AS system,
    count(*) AS views,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
  FROM filtered_events
  GROUP BY value, system
)
SELECT value, system, views, sessions, visitors
FROM event_rollup
WHERE TRIM(value) != ''
${eventTypeSuggestionWhere(options)}
${search ? "AND LOWER(" + eventTypeSearchExpression(options) + ") LIKE ? ESCAPE '\\'" : ""}
ORDER BY views DESC, sessions DESC, value ASC, system ASC
${limitClause}
`;
  return (
    await queryD1All<Record<string, unknown>>(env, sql, [
      ...source.bindings,
      ...(options?.taggedKeys ? REGISTERED_EVENT_NAMES : []),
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
      ...(limit > 0 ? [limit] : []),
    ])
  ).map(eventTypeRow);
}

export async function queryEventTypeAggregate(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  search?: string,
  options?: EventTypeReadOptions,
): Promise<DimensionRow[]> {
  return queryCustomEventNamesFromD1(
    env,
    siteId,
    window,
    filters,
    limit,
    search,
    options,
  );
}

export async function queryEventTypePageFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  limit: number,
  search?: string,
  cursor?: EventTypeAggregateCursor | null,
  audience: QueryAudience = "private-dashboard",
  options?: EventTypeReadOptions,
): Promise<PageResult<DimensionRow>> {
  const source = buildEventFilteredSourceCte(
    siteId,
    window,
    filters,
    undefined,
    {
      ordinaryOnly: options?.ordinaryOnly,
      includeMigratedOutbound: options?.includeMigratedOutbound,
    },
  );
  const pattern = searchPattern(search);
  const cursorClause = cursor
    ? `
AND (
  views < ?
  OR (views = ? AND sessions < ?)
  OR (views = ? AND sessions = ? AND value > ?)
  OR (views = ? AND sessions = ? AND value = ? AND system > ?)
)`
    : "";
  const sql = `
${source.cte},
event_rollup AS (
  SELECT
    COALESCE(event_name, '') AS value,
    event_system AS system,
    count(*) AS views,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
  FROM filtered_events
  GROUP BY value, system
)
SELECT value, system, views, sessions, visitors
FROM event_rollup
WHERE TRIM(value) != ''
${eventTypeSuggestionWhere(options)}
${pattern ? "AND LOWER(" + eventTypeSearchExpression(options) + ") LIKE ? ESCAPE '\\'" : ""}
${cursorClause}
ORDER BY views DESC, sessions DESC, value ASC, system ASC
LIMIT ?
`;
  const cursorBindings = cursor
    ? [
        cursor.views,
        cursor.views,
        cursor.sessions,
        cursor.views,
        cursor.sessions,
        cursor.value,
        cursor.views,
        cursor.sessions,
        cursor.value,
        cursor.system,
      ]
    : [];
  const rows = await queryD1All<Record<string, unknown>>(env, sql, [
    ...source.bindings,
    ...(options?.taggedKeys ? REGISTERED_EVENT_NAMES : []),
    ...(pattern ? [pattern] : []),
    ...cursorBindings,
    limit + 1,
  ]);
  const mapped = rows.map(eventTypeRow);
  const page = pageResult(mapped, limit);
  const binding = await eventTypeCursorBinding(
    siteId,
    window,
    filters,
    search,
    audience,
    options,
  );
  const nextCursor =
    page.hasMore && page.last
      ? await encodePageCursor(env, binding, {
          views: page.last.views,
          sessions: page.last.sessions,
          value: page.last.value,
          system: page.last.system === 1 ? 1 : 0,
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

export async function decodeEventTypeCursor(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  search?: string,
  cursor?: string | null,
  audience: QueryAudience = "private-dashboard",
  options?: EventTypeReadOptions,
): Promise<EventTypeAggregateCursor | null> {
  return decodePageCursor<EventTypeAggregateCursor>(
    env,
    await eventTypeCursorBinding(
      siteId,
      window,
      filters,
      search,
      audience,
      options,
    ),
    cursor,
    "event-types",
    eventTypeCursor,
  );
}

/**
 * Total-only reader for comparison projections; no unused distinct counts.
 * Unfiltered totals are served from hourly rollups plus a raw read of the
 * uncovered edges (see events-hybrid-counts); filtered totals stay raw.
 */
export async function queryEventTotalFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  options?: HybridCountOptions,
): Promise<number> {
  const hybrid = await readUnfilteredEventTotal(
    env,
    siteId,
    window,
    filters,
    options,
  );
  if (hybrid !== null) return hybrid;
  const source = buildEventFilteredSourceCte(siteId, window, filters);
  const [row] = await queryD1All<{ events: number }>(
    env,
    `${source.cte}
SELECT count(*) AS events FROM filtered_events`,
    source.bindings,
  );
  return Number(row?.events ?? 0);
}

export async function queryEventSummaryMetricsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
): Promise<EventSummaryRow> {
  const source = buildEventFilteredSourceCte(siteId, window, filters);
  const [summaryRow] = await queryD1All<EventSummaryRow>(
    env,
    `${source.cte}
SELECT
  count(*) AS events,
  count(DISTINCT ${eventKeySql()}) AS eventTypes,
  count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
  count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
FROM filtered_events
`,
    source.bindings,
  );
  return (
    summaryRow ?? {
      events: 0,
      eventTypes: 0,
      sessions: 0,
      visitors: 0,
    }
  );
}

export async function queryEventsSummaryFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
): Promise<{
  summary: EventSummaryRow;
  cards: EventSummaryCards;
}> {
  // All five aggregates share only these six dimensions. Collapse identical
  // combinations once, retaining their multiplicities for event counts.
  // Each card can apply its own exact top-N ordering before the final union.
  const source = buildEventFilteredSourceCte(
    siteId,
    window,
    filters,
    undefined,
    {
      summaryProjection: true,
    },
  );
  const rows =
    (await queryD1All<{
      cardType: string;
      value: string | null;
      system: number;
      views: number;
      eventTypes: number;
      sessions: number;
      visitors: number;
    }>(
      env,
      `${source.cte},
event_facts AS MATERIALIZED (
 SELECT event_name, event_system, pathname, title, hostname, session_id, visitor_id, count(*) AS event_count
 FROM filtered_events
 GROUP BY event_name, event_system, pathname, title, hostname, session_id, visitor_id
),
card_rows AS (
  SELECT
    '__summary__' AS cardType,
    NULL AS value,
    0 AS system,
    COALESCE(sum(event_count),0) AS views,
    count(DISTINCT ${eventKeySql()}) AS eventTypes,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
  FROM event_facts
  UNION ALL
  SELECT * FROM (
  SELECT 'event' AS cardType, event_name AS value, event_system AS system, COALESCE(sum(event_count),0) AS views, 0 AS eventTypes,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
  FROM event_facts
  WHERE TRIM(COALESCE(event_name, '')) != ''
  GROUP BY event_name, event_system
  ORDER BY views DESC, sessions DESC, visitors DESC, value ASC, system ASC LIMIT 100
  )
  UNION ALL
  SELECT * FROM (
  SELECT 'path' AS cardType, pathname AS value, 0 AS system, COALESCE(sum(event_count),0) AS views, 0 AS eventTypes,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
  FROM event_facts
  WHERE TRIM(COALESCE(pathname, '')) != ''
  GROUP BY pathname
  ORDER BY views DESC, sessions DESC, visitors DESC, value ASC LIMIT 100
  )
  UNION ALL
  SELECT * FROM (
  SELECT 'title' AS cardType, title AS value, 0 AS system, COALESCE(sum(event_count),0) AS views, 0 AS eventTypes,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
  FROM event_facts
  WHERE TRIM(COALESCE(title, '')) != ''
  GROUP BY title
  ORDER BY views DESC, sessions DESC, visitors DESC, value ASC LIMIT 100
  )
  UNION ALL
  SELECT * FROM (
  SELECT 'hostname' AS cardType, hostname AS value, 0 AS system, COALESCE(sum(event_count),0) AS views, 0 AS eventTypes,
    count(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE NULL END) AS sessions,
    count(DISTINCT CASE WHEN visitor_id != '' THEN visitor_id ELSE NULL END) AS visitors
  FROM event_facts
  WHERE TRIM(COALESCE(hostname, '')) != ''
  GROUP BY hostname
  ORDER BY views DESC, sessions DESC, visitors DESC, value ASC LIMIT 100
  )
)
SELECT cardType, value, system, views, eventTypes, sessions, visitors
FROM card_rows
ORDER BY cardType ASC, views DESC, sessions DESC, visitors DESC, value ASC
`,
      source.bindings,
    )) ?? [];
  const summaryRow = rows.find((row) => row.cardType === "__summary__");
  const summary: EventSummaryRow = summaryRow
    ? {
        events: Number(summaryRow.views ?? 0),
        eventTypes: Number(summaryRow.eventTypes ?? 0),
        sessions: Number(summaryRow.sessions ?? 0),
        visitors: Number(summaryRow.visitors ?? 0),
      }
    : { events: 0, eventTypes: 0, sessions: 0, visitors: 0 };
  const readDimension = (cardType: string): DimensionRow[] =>
    rows.filter((row) => row.cardType === cardType).map(eventTypeRow);
  const eventNames = readDimension("event");
  const path = readDimension("path");
  const title = readDimension("title");
  const hostname = readDimension("hostname");

  return {
    summary,
    cards: {
      event: {
        name: eventNames,
      },
      page: {
        path,
        title,
        hostname,
      },
    },
  };
}
