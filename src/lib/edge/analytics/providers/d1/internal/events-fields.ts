import { AnalyticsProviderDomainError } from "@/lib/edge/analytics/application/errors";
import {
  analyticsFilterRegistry,
  effectiveScopeForPagination,
  filterFingerprint,
  type QueryAudience,
} from "@/lib/edge/analytics/contract";
import {
  type EventTargetInput,
  eventTargetIsSystem,
  eventTargetKey,
  eventTargetName,
} from "@/lib/edge/analytics/contract/event-identity";
import type { Env } from "@/lib/edge/types";

import type {
  EventFieldRow,
  EventFieldValueRow,
  FilterDocument,
  QueryWindow,
} from "./core";
import {
  type FieldCatalogOptions,
  queryEventFieldRowsFromCatalog,
} from "./events-field-catalog";
import {
  decodePageCursor,
  encodePageCursor,
  hasExactKeys,
  type PageResult,
  pageResult,
  paginationBindingForWindow,
} from "./pagination";

export interface EventFieldCursor {
  readonly events: number;
  readonly occurrences: number;
  readonly path: string;
  readonly valueType: number;
}

export interface EventFieldValueCursor {
  readonly occurrences: number;
  readonly events: number;
  readonly stringValue: string;
  readonly numberValue: number;
  readonly booleanValue: number;
}

function eventFieldCursor(value: unknown): EventFieldCursor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  return hasExactKeys(candidate, [
    "events",
    "occurrences",
    "path",
    "valueType",
  ]) &&
    typeof candidate.events === "number" &&
    Number.isFinite(candidate.events) &&
    typeof candidate.occurrences === "number" &&
    Number.isFinite(candidate.occurrences) &&
    typeof candidate.path === "string" &&
    typeof candidate.valueType === "number" &&
    Number.isSafeInteger(candidate.valueType)
    ? (candidate as unknown as EventFieldCursor)
    : null;
}

function eventFieldValueCursor(value: unknown): EventFieldValueCursor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  return hasExactKeys(candidate, [
    "occurrences",
    "events",
    "stringValue",
    "numberValue",
    "booleanValue",
  ]) &&
    typeof candidate.occurrences === "number" &&
    Number.isFinite(candidate.occurrences) &&
    typeof candidate.events === "number" &&
    Number.isFinite(candidate.events) &&
    typeof candidate.stringValue === "string" &&
    typeof candidate.numberValue === "number" &&
    Number.isFinite(candidate.numberValue) &&
    typeof candidate.booleanValue === "number" &&
    Number.isFinite(candidate.booleanValue)
    ? (candidate as unknown as EventFieldValueCursor)
    : null;
}

function eventFieldBinding(
  operation: string,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  eventName?: EventTargetInput,
  fieldPath?: string,
  fieldValueType?: string,
  search?: string,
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
    eventName === undefined ? "" : eventTargetKey(eventName),
    fieldPath ?? "",
    fieldValueType ?? "",
    search?.trim().toLowerCase() ?? "",
  ]);
}
import {
  buildEventFilteredSourceCte,
  customEventJsonTypeCode,
  queryD1All,
} from "./core";

/**
 * Scalar JSON nodes of the filtered events, keyed by the field-discovery
 * path: RFC 6901 member escaping (~0, ~1) with every array step written as
 * "*" (the established discovery format). Containers are not values.
 */
function eventScalarRowsCte(): string {
  return `event_json_nodes(event_pk, occurred_at, value, type, path) AS (
  SELECT fe.event_pk, fe.occurred_at, e.properties_json, 'object', ''
  FROM filtered_events fe
  INNER JOIN events e ON e.event_pk = fe.event_pk
  UNION ALL
  SELECT n.event_pk, n.occurred_at, child.value, child.type,
    n.path || '/' || CASE WHEN n.type = 'array' THEN '*'
      ELSE replace(replace(child.key, '~', '~0'), '/', '~1') END
  FROM event_json_nodes n
  CROSS JOIN json_each(CASE WHEN n.type IN ('object', 'array') THEN n.value ELSE '[]' END) child
),
field_scalars AS (
  SELECT
    path,
    CASE type WHEN 'null' THEN 0 WHEN 'text' THEN 1 WHEN 'integer' THEN 2
      WHEN 'real' THEN 2 ELSE 3 END AS valueType,
    event_pk,
    occurred_at,
    CASE WHEN type = 'text' THEN value END AS stringValue,
    CASE WHEN type IN ('integer', 'real') THEN value END AS numberValue,
    CASE WHEN type IN ('true', 'false') THEN value END AS booleanValue
  FROM event_json_nodes
  WHERE type NOT IN ('object', 'array')
)`;
}

const generationEvents = 1_000;
const generationNodes = 24_000;
const generationBytes = 1_048_576;

/** Bound exact event and payload work before the shared JSON field traversal.
 * The ceiling and traversal are evaluated in the same SQL snapshot. */
function boundedGenerationSource(
  siteId: string,
  window: QueryWindow,
  event: EventTargetInput,
) {
  return {
    cte: `WITH RECURSIVE
requested_site AS MATERIALIZED (SELECT site_pk FROM site_identities WHERE site_id = ?),
selected_event AS MATERIALIZED (
  SELECT id FROM event_names WHERE owner_scope = CASE WHEN ? THEN 0 ELSE (SELECT site_pk FROM requested_site) END AND name = ?
),
catalog_observations AS MATERIALIZED (
  SELECT e.event_pk, e.occurred_at, e.node_count, e.payload_bytes FROM events e
  WHERE e.site_pk = (SELECT site_pk FROM requested_site) AND e.event_name_id = (SELECT id FROM selected_event)
    AND e.occurred_at >= ? AND e.occurred_at < ? LIMIT ${generationEvents + 1}
),
catalog_eligible AS MATERIALIZED (
  SELECT (count(*) <= ${generationEvents} AND coalesce(sum(node_count), 0) <= ${generationNodes}
    AND coalesce(sum(payload_bytes), 0) <= ${generationBytes}) AS allowed FROM catalog_observations
),
filtered_events AS (
  SELECT event_pk, occurred_at FROM catalog_observations WHERE (SELECT allowed FROM catalog_eligible)
)`,
    bindings: [
      siteId,
      Number(eventTargetIsSystem(event)),
      eventTargetName(event),
      window.startMs,
      window.endExclusiveMs,
    ],
  };
}

/** The raw reader's order: events, occurrences desc, then path, valueType. */
function sortFieldRows(rows: readonly EventFieldRow[]): EventFieldRow[] {
  return [...rows].sort(
    (a, b) =>
      b.events - a.events ||
      b.occurrences - a.occurrences ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      a.valueType - b.valueType,
  );
}

function isAfterCursor(row: EventFieldRow, cursor: EventFieldCursor): boolean {
  if (row.events !== cursor.events) return row.events < cursor.events;
  if (row.occurrences !== cursor.occurrences)
    return row.occurrences < cursor.occurrences;
  if (row.path !== cursor.path) return row.path > cursor.path;
  return row.valueType > cursor.valueType;
}

async function fieldRowsPage(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  eventName: EventTargetInput | undefined,
  limit: number,
  sortedAfterCursor: readonly EventFieldRow[],
  audience: QueryAudience,
): Promise<PageResult<EventFieldRow>> {
  const page = pageResult([...sortedAfterCursor.slice(0, limit + 1)], limit);
  const binding = await eventFieldBinding(
    "event-fields",
    siteId,
    window,
    filters,
    eventName,
    undefined,
    undefined,
    undefined,
    audience,
  );
  const nextCursor =
    page.hasMore && page.last
      ? await encodePageCursor(env, binding, {
          events: Number(page.last.events),
          occurrences: Number(page.last.occurrences),
          path: page.last.path,
          valueType: page.last.valueType,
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

export async function queryEventFieldsFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  eventName: EventTargetInput | undefined,
  limit: number,
  options?: FieldCatalogOptions,
): Promise<EventFieldRow[]> {
  const catalogRows = await queryEventFieldRowsFromCatalog(
    env,
    siteId,
    window,
    filters,
    eventName,
    options,
  );
  if (catalogRows) return sortFieldRows(catalogRows).slice(0, limit);
  const source = buildEventFilteredSourceCte(
    siteId,
    window,
    filters,
    eventName,
  );
  const sql = `
${source.cte},
${eventScalarRowsCte()},
field_rows AS (SELECT * FROM field_scalars)
SELECT
  path,
  valueType,
  count(DISTINCT event_pk) AS events,
  count(*) AS occurrences,
  MIN(occurred_at) AS firstSeenAt,
  MAX(occurred_at) AS lastSeenAt,
  MIN(stringValue) AS stringValue,
  MIN(numberValue) AS numberValue,
  MIN(booleanValue) AS booleanValue
FROM field_rows
GROUP BY path, valueType
ORDER BY events DESC, occurrences DESC, path ASC
LIMIT ?
  `;
  return queryD1All<EventFieldRow>(env, sql, [...source.bindings, limit]);
}

export async function queryEventFieldsPageFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  eventName: EventTargetInput | undefined,
  limit: number,
  cursor?: EventFieldCursor | null,
  audience: QueryAudience = "private-dashboard",
  options?: FieldCatalogOptions & { readonly boundedGeneration?: boolean },
): Promise<PageResult<EventFieldRow>> {
  if (options?.boundedGeneration && (!eventName || cursor || filters.root))
    throw new AnalyticsProviderDomainError({
      kind: "invalid-input",
      issues: [{ path: "eventKey", code: "invalid_event_target" }],
    });
  const bounded = Boolean(options?.boundedGeneration && eventName);
  const catalogRows = bounded
    ? null
    : await queryEventFieldRowsFromCatalog(
        env,
        siteId,
        window,
        filters,
        eventName,
        options,
      );
  if (catalogRows) {
    const after = cursor
      ? sortFieldRows(catalogRows).filter((row) => isAfterCursor(row, cursor))
      : sortFieldRows(catalogRows);
    return fieldRowsPage(
      env,
      siteId,
      window,
      filters,
      eventName,
      limit,
      after,
      audience,
    );
  }
  const source =
    bounded && eventName
      ? boundedGenerationSource(siteId, window, eventName)
      : buildEventFilteredSourceCte(siteId, window, filters, eventName);
  const cursorClause = cursor
    ? `
WHERE events < ?
   OR (events = ? AND occurrences < ?)
   OR (events = ? AND occurrences = ? AND path > ?)
   OR (events = ? AND occurrences = ? AND path = ? AND valueType > ?)`
    : "";
  const orderedFields = `SELECT path, valueType, events, occurrences, firstSeenAt, lastSeenAt,
  stringValue, numberValue, booleanValue
FROM rollup
${cursorClause}
ORDER BY events DESC, occurrences DESC, path ASC, valueType ASC
LIMIT ?`;
  const sql = `
${source.cte},
${eventScalarRowsCte()},
field_rows AS (SELECT * FROM field_scalars),
rollup AS (
  SELECT
    path,
    valueType,
    count(DISTINCT event_pk) AS events,
    count(*) AS occurrences,
    MIN(occurred_at) AS firstSeenAt,
    MAX(occurred_at) AS lastSeenAt,
    MIN(stringValue) AS stringValue,
    MIN(numberValue) AS numberValue,
    MIN(booleanValue) AS booleanValue
  FROM field_rows
  GROUP BY path, valueType
)
${
  bounded
    ? `SELECT * FROM (${orderedFields})
UNION ALL SELECT '',-1,0,0,0,0,NULL,NULL,NULL WHERE NOT (SELECT allowed FROM catalog_eligible)`
    : orderedFields
}
`;
  const cursorBindings = cursor
    ? [
        cursor.events,
        cursor.events,
        cursor.occurrences,
        cursor.events,
        cursor.occurrences,
        cursor.path,
        cursor.events,
        cursor.occurrences,
        cursor.path,
        cursor.valueType,
      ]
    : [];
  const rows = await queryD1All<EventFieldRow>(env, sql, [
    ...source.bindings,
    ...cursorBindings,
    limit + 1,
  ]);
  if (bounded && rows.some(({ valueType }) => valueType === -1))
    throw new AnalyticsProviderDomainError({
      kind: "query-cost-exceeded",
      cost: generationNodes + 1,
    });
  const page = pageResult(rows, limit);
  const binding = await eventFieldBinding(
    "event-fields",
    siteId,
    window,
    filters,
    eventName,
    undefined,
    undefined,
    undefined,
    audience,
  );
  const nextCursor =
    page.hasMore && page.last
      ? await encodePageCursor(env, binding, {
          events: Number(page.last.events),
          occurrences: Number(page.last.occurrences),
          path: page.last.path,
          valueType: page.last.valueType,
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

export async function decodeEventFieldCursor(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  eventName?: EventTargetInput,
  cursor?: string | null,
  audience: QueryAudience = "private-dashboard",
): Promise<EventFieldCursor | null> {
  return decodePageCursor<EventFieldCursor>(
    env,
    await eventFieldBinding(
      "event-fields",
      siteId,
      window,
      filters,
      eventName,
      undefined,
      undefined,
      undefined,
      audience,
    ),
    cursor,
    "event-fields",
    eventFieldCursor,
  );
}

// Field VALUE lists (value + exact in-window counts) stay a raw scan: the
// value catalog is capped, sampled and has no counts, so it can never prove an
// exact count or the absence of a value. Filters compile from the path.
export async function queryEventFieldValuesFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  eventName: EventTargetInput | undefined,
  fieldPath: string,
  fieldValueType: string,
  limit: number,
  search?: string,
): Promise<EventFieldValueRow[]> {
  const source = buildEventFilteredSourceCte(
    siteId,
    window,
    filters,
    eventName,
  );
  const valueTypeCode = customEventJsonTypeCode(fieldValueType);
  if (valueTypeCode === null) return [];
  const normalizedSearch = search?.trim().toLowerCase();
  const searchExpression =
    valueTypeCode === 1
      ? "v.stringValue"
      : valueTypeCode === 2
        ? "CAST(v.numberValue AS TEXT)"
        : valueTypeCode === 3
          ? "CASE v.booleanValue WHEN 1 THEN 'true' ELSE 'false' END"
          : "''";
  const searchPattern = normalizedSearch
    ? `%${normalizedSearch.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`
    : null;
  const sql = `
${source.cte},
${eventScalarRowsCte()},
field_rows AS (
  SELECT valueType, event_pk, occurred_at, stringValue, numberValue, booleanValue
  FROM field_scalars v
  WHERE v.path = ? AND v.valueType = ?
  ${searchPattern ? `AND LOWER(TRIM(COALESCE(${searchExpression}, ''))) LIKE ? ESCAPE '\\'` : ""}
)
SELECT
  valueType,
  count(DISTINCT event_pk) AS events,
  count(*) AS occurrences,
  MIN(occurred_at) AS firstSeenAt,
  MAX(occurred_at) AS lastSeenAt,
  MIN(stringValue) AS stringValue,
  MIN(numberValue) AS numberValue,
  MIN(booleanValue) AS booleanValue
FROM field_rows
GROUP BY valueType, stringValue, numberValue, booleanValue
ORDER BY occurrences DESC, events DESC, stringValue ASC, numberValue ASC, booleanValue ASC
LIMIT ?
  `;
  return queryD1All<EventFieldValueRow>(env, sql, [
    ...source.bindings,
    fieldPath,
    valueTypeCode,
    ...(searchPattern ? [searchPattern] : []),
    limit,
  ]);
}

export async function queryEventFieldValuesPageFromD1(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  eventName: EventTargetInput | undefined,
  fieldPath: string,
  fieldValueType: string,
  limit: number,
  search?: string,
  cursor?: EventFieldValueCursor | null,
  audience: QueryAudience = "private-dashboard",
): Promise<PageResult<EventFieldValueRow>> {
  const source = buildEventFilteredSourceCte(
    siteId,
    window,
    filters,
    eventName,
  );
  const valueTypeCode = customEventJsonTypeCode(fieldValueType);
  if (valueTypeCode === null) {
    return {
      items: [],
      pagination: { limit, returned: 0, hasMore: false, nextCursor: null },
    };
  }
  const normalizedSearch = search?.trim().toLowerCase();
  const searchExpression =
    valueTypeCode === 1
      ? "v.stringValue"
      : valueTypeCode === 2
        ? "CAST(v.numberValue AS TEXT)"
        : valueTypeCode === 3
          ? "CASE v.booleanValue WHEN 1 THEN 'true' ELSE 'false' END"
          : "''";
  const searchPattern = normalizedSearch
    ? `%${normalizedSearch.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`
    : null;
  const cursorClause = cursor
    ? `
AND (
  occurrences < ?
  OR (occurrences = ? AND events < ?)
  OR (occurrences = ? AND events = ? AND valueString > ?)
  OR (occurrences = ? AND events = ? AND valueString = ? AND valueNumber > ?)
  OR (occurrences = ? AND events = ? AND valueString = ? AND valueNumber = ? AND valueBoolean > ?)
)`
    : "";
  const sql = `
${source.cte},
${eventScalarRowsCte()},
field_rows AS (
  SELECT valueType, event_pk, occurred_at, stringValue, numberValue, booleanValue
  FROM field_scalars v
  WHERE v.path = ? AND v.valueType = ?
  ${searchPattern ? `AND LOWER(TRIM(COALESCE(${searchExpression}, ''))) LIKE ? ESCAPE '\\'` : ""}
),
rollup AS (
  SELECT
    valueType,
    count(DISTINCT event_pk) AS events,
    count(*) AS occurrences,
    MIN(occurred_at) AS firstSeenAt,
    MAX(occurred_at) AS lastSeenAt,
    MIN(stringValue) AS stringValue,
    MIN(numberValue) AS numberValue,
    MIN(booleanValue) AS booleanValue
  FROM field_rows
  GROUP BY valueType, stringValue, numberValue, booleanValue
)
SELECT valueType, events, occurrences, firstSeenAt, lastSeenAt,
  stringValue, numberValue, booleanValue,
  COALESCE(stringValue, '') AS valueString,
  COALESCE(numberValue, CAST(-9223372036854775808 AS REAL)) AS valueNumber,
  COALESCE(booleanValue, -1) AS valueBoolean
FROM rollup
WHERE 1 = 1
${cursorClause}
ORDER BY occurrences DESC, events DESC, valueString ASC, valueNumber ASC, valueBoolean ASC
LIMIT ?
`;
  const cursorBindings = cursor
    ? [
        cursor.occurrences,
        cursor.occurrences,
        cursor.events,
        cursor.occurrences,
        cursor.events,
        cursor.stringValue,
        cursor.occurrences,
        cursor.events,
        cursor.stringValue,
        cursor.numberValue,
        cursor.occurrences,
        cursor.events,
        cursor.stringValue,
        cursor.numberValue,
        cursor.booleanValue,
      ]
    : [];
  const rows = await queryD1All<EventFieldValueRow>(env, sql, [
    ...source.bindings,
    fieldPath,
    valueTypeCode,
    ...(searchPattern ? [searchPattern] : []),
    ...cursorBindings,
    limit + 1,
  ]);
  const page = pageResult(rows, limit);
  const binding = await eventFieldBinding(
    "event-field-values",
    siteId,
    window,
    filters,
    eventName,
    fieldPath,
    fieldValueType,
    search,
    audience,
  );
  const nextCursor =
    page.hasMore && page.last
      ? await encodePageCursor(env, binding, {
          occurrences: Number(page.last.occurrences),
          events: Number(page.last.events),
          stringValue: String(page.last.stringValue ?? ""),
          numberValue: Number(page.last.numberValue ?? -9223372036854775808),
          booleanValue: Number(page.last.booleanValue ?? -1),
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

export async function decodeEventFieldValueCursor(
  env: Env,
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  eventName: EventTargetInput | undefined,
  fieldPath: string,
  fieldValueType: string,
  search?: string,
  cursor?: string | null,
  audience: QueryAudience = "private-dashboard",
): Promise<EventFieldValueCursor | null> {
  return decodePageCursor<EventFieldValueCursor>(
    env,
    await eventFieldBinding(
      "event-field-values",
      siteId,
      window,
      filters,
      eventName,
      fieldPath,
      fieldValueType,
      search,
      audience,
    ),
    cursor,
    "event-field-values",
    eventFieldValueCursor,
  );
}
