import { AsyncLocalStorage } from "node:async_hooks";

import {
  createDatabaseReader,
  createDatabaseRuntime,
  D1_MAX_BOUND_PARAMETERS,
  D1_MAX_SQL_UTF8_BYTES,
  type DatabaseReader,
} from "@/lib/db";
import { scopedFilterMetadata } from "@/lib/edge/analytics/contract";
import {
  type EventTargetInput,
  eventTargetIsSystem,
  eventTargetName,
} from "@/lib/edge/analytics/contract/event-identity";
import {
  currentHotspotCollector,
  type HotspotCollector,
} from "@/lib/edge/analytics-engine/hotspot-collector";
import {
  type QueryVariant,
  runWithStaticSqlTemplate,
  type StaticSqlTemplateId,
} from "@/lib/edge/analytics-engine/query-registry";
import { replicaDatabase } from "@/lib/edge/observability/bindings";
import {
  currentD1Operation,
  currentInvocationLogger,
  type InvocationLogger,
  runWithD1Operation,
} from "@/lib/edge/observability/logger";
import {
  SITE_PK_FROM_SITE_ID_SQL,
  sitePksFromSiteIdsSql,
  teamSiteObservationBoundsSql,
} from "@/lib/edge/sites/identity-sql";
import type { Env } from "@/lib/edge/types";
import { createTaskSlots } from "@/lib/task-slots";

import { buildEventFilterSql, usesSessionBoundaryFilter } from "./core-filters";
import type { FilterDocument, QueryWindow } from "./core-types";
import { type D1ReadDiagnostics, recordD1RowsRead } from "./diagnostics";
import { compileScopedDatasetSql } from "./scoped-dataset";
export const VISIT_SOURCE_COLUMNS = `
    visit_id, site_id, site_pk, visitor_id, session_id, status, started_at, last_activity_at,
    ended_at, finalized_at, duration_ms, duration_source, exit_reason,
    pathname, query_string, hash_fragment, hostname, title, referrer_url, referrer_host,
    utm_source, utm_medium, utm_campaign, utm_term, utm_content,
    is_eu, country, region, region_code, city, continent, latitude, longitude,
    postal_code, metro_code, timezone, as_organization, ua_raw, browser, browser_version,
    os, os_version, device_type, screen_width, screen_height, language,
    user_id, user_name,
    perf_ttfb_ms, perf_fcp_ms, perf_lcp_ms, perf_cls, perf_inp_ms,
    ae_synced_at
  `;
export function buildVisitSourceCte(includeRowId = false): string {
  return `
visit_source AS (
  SELECT ${VISIT_SOURCE_COLUMNS}${includeRowId ? ", rowid AS visit_rowid" : ""}
  FROM visits
  WHERE site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
    AND started_at >= ? AND started_at < ?
)`;
}
/**
 * Event identity: linked events (visit_id set) take session/visitor/user from
 * the same-site Visit; standalone events carry their own optional identity.
 */
export const EVENT_SESSION_ID_SQL =
  "CASE WHEN ce.visit_id IS NULL THEN ce.session_id ELSE v.session_id END";
export const EVENT_VISITOR_ID_SQL =
  "CASE WHEN ce.visit_id IS NULL THEN ce.visitor_id ELSE v.visitor_id END";
export const EVENT_USER_ID_SQL =
  "CASE WHEN ce.visit_id IS NULL THEN ce.user_id ELSE v.user_id END";
/**
 * The same identities as columns of an event source. A CASE has no type, and
 * SQLite indexes no untyped column for a comparison with a text column: a join
 * of visits with the sessions of some events then compares every pair.
 */
export const EVENT_IDENTITY_COLUMNS_SQL = {
  visitor: `CAST(${EVENT_VISITOR_ID_SQL} AS TEXT) AS visitor_id`,
  session: `CAST(${EVENT_SESSION_ID_SQL} AS TEXT) AS session_id`,
  user: `CAST(${EVENT_USER_ID_SQL} AS TEXT) AS user_id`,
} as const;
/** Events joined to their names, site and (optional) linked Visit. */
export const EVENT_RELATION_SQL = `events ce
  INNER JOIN event_names cen
    ON cen.id = ce.event_name_id AND cen.owner_scope = ce.name_owner_scope
  INNER JOIN site_identities ce_site
    ON ce_site.site_pk = ce.site_pk
  LEFT JOIN visits v
    ON v.site_pk = ce.site_pk
   AND v.visit_id = ce.visit_id`;
/** Restricts events to the ordinary and the system events of these names, which
 * an index finds by site, name and time. */
export const EVENT_NAMES_SQL = `IN (SELECT id FROM event_names
  WHERE owner_scope IN (SELECT 0 UNION ALL SELECT site_pk FROM site_identities
      WHERE site_id IN (SELECT value FROM json_each(?)))
    AND name IN (SELECT value FROM json_each(?)))`;

export function eventNamesBindings(
  siteIds: readonly string[],
  targets: readonly EventTargetInput[],
): [string, string] {
  return [
    JSON.stringify(siteIds),
    JSON.stringify([...new Set(targets.map(eventTargetName))].sort()),
  ];
}

/** Scalar JSON node count, matching the legacy value_count meaning. */
export function eventValueCountSql(propertiesColumn: string): string {
  return `(SELECT count(*) FROM json_tree(${propertiesColumn}) WHERE type NOT IN ('object', 'array'))`;
}
export function buildCustomEventSourceCte(): string {
  return `
event_source AS (
  SELECT
    ce.event_pk,
    ce.event_id,
    ce_site.site_id,
    ce.site_pk,
    ce.visit_id,
    ${EVENT_VISITOR_ID_SQL} AS visitor_id,
    ${EVENT_SESSION_ID_SQL} AS session_id,
    ce.occurred_at,
    cen.name AS event_name,
    (ce.event_name_id < 0) AS event_system,
    ce.source AS event_source,
    '{}' AS event_data_json,
    v.pathname,
    v.query_string,
    v.hash_fragment,
    v.hostname,
    v.title,
    v.referrer_url,
    v.referrer_host,
    v.utm_source,
    v.utm_medium,
    v.utm_campaign,
    v.utm_term,
    v.utm_content,
    v.duration_ms,
    ${EVENT_USER_ID_SQL} AS user_id,
    v.user_name,
    v.is_eu,
    v.country,
    v.region,
    v.region_code,
    v.city,
    v.continent,
    v.browser,
    v.browser_version,
    v.os,
    v.os_version,
    v.device_type,
    v.language,
    v.timezone,
    v.as_organization,
    v.screen_width,
    v.screen_height,
    v.perf_ttfb_ms,
    v.perf_fcp_ms,
    v.perf_lcp_ms,
    v.perf_cls,
    v.perf_inp_ms,
    NULL AS ae_synced_at
  FROM ${EVENT_RELATION_SQL}
  WHERE ce.site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
    AND ce.occurred_at >= ? AND ce.occurred_at < ?
)`;
}
export function buildTargetVisitSourceCte(
  targetColumn: "session_id" | "visitor_id",
  options?: { withinWindow?: boolean },
): string {
  return `
visit_source AS (
  SELECT ${VISIT_SOURCE_COLUMNS}
  FROM visits
  WHERE site_pk = ${SITE_PK_FROM_SITE_ID_SQL} AND ${targetColumn} = ?
  ${options?.withinWindow ? "AND started_at >= ? AND started_at < ?" : ""}
)`;
}
export function buildDetailCustomEventSourceCte(options?: {
  materialize?: boolean;
  withinWindow?: boolean;
}): string {
  // Visit-scoped detail: the linked events of the filtered visits.
  return `
event_source${options?.materialize ? " AS MATERIALIZED" : " AS"} (
  SELECT
    ce.event_id, ce_site.site_id, ce.site_pk, ce.visit_id, fv.visitor_id, fv.session_id,
    ce.occurred_at, cen.name AS event_name, (ce.event_name_id < 0) AS event_system,
    ce.source AS event_source, '{}' AS event_data_json,
    fv.pathname, fv.query_string,
    fv.hash_fragment,
    fv.hostname, fv.title,
    fv.referrer_url, fv.referrer_host, fv.country, fv.region, fv.city,
    fv.duration_ms, fv.user_id, fv.user_name, fv.is_eu,
    fv.browser, fv.browser_version, fv.os, fv.os_version, fv.device_type,
    fv.language, fv.timezone, fv.screen_width, fv.screen_height,
    fv.perf_ttfb_ms, fv.perf_fcp_ms, fv.perf_lcp_ms, fv.perf_cls, fv.perf_inp_ms,
    NULL AS ae_synced_at
  FROM ${options?.withinWindow ? "visit_source" : "filtered_visits"} fv
  CROSS JOIN events ce
  INNER JOIN event_names cen
    ON cen.id = ce.event_name_id AND cen.owner_scope = ce.name_owner_scope
  INNER JOIN site_identities ce_site
    ON ce_site.site_pk = ce.site_pk
  WHERE ce.site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
    AND ce.site_pk = fv.site_pk
    AND ce.visit_id = fv.visit_id
    ${options?.withinWindow ? "AND ce.occurred_at >= ? AND ce.occurred_at < ?" : ""}
)`;
}
export function buildEventAnalyticsSourceCte(options?: {
  /** One event target; a bare string is an ordinary name. */
  eventName?: EventTargetInput;
  eventNames?: string[];
  cteName?: string;
  selectColumns?: string;
  visitTarget?: "session" | "visitor";
  /** Internal relation of distinct, already authorized Event primary keys. */
  eventHitsRelation?: string;
  /**
   * Exclude system (negative id) events. Only for consumers that address
   * ordinary names (e.g. `event.name` filter suggestions); generic event
   * analytics keeps system events as separate identities.
   */
  ordinaryOnly?: boolean;
}): string {
  const cteName = options?.cteName ?? "event_source";
  const selectColumns =
    options?.selectColumns ??
    `
    ce.event_pk,
    ce.event_id,
    ce_site.site_id,
    ce.site_pk,
    ce.visit_id,
    '{}' AS event_data_json,
    cen.name AS event_name,
    (ce.event_name_id < 0) AS event_system,
    ce.source AS event_source,
    ce.occurred_at,
    ce.received_at,
    ce.sequence,
    ce.node_count,
    ${EVENT_IDENTITY_COLUMNS_SQL.visitor},
    ${EVENT_IDENTITY_COLUMNS_SQL.session},
    v.pathname,
    v.query_string,
    v.hash_fragment,
    v.hostname,
    v.title,
    v.referrer_url,
    v.referrer_host,
    v.utm_source,
    v.utm_medium,
    v.utm_campaign,
    v.utm_term,
    v.utm_content,
    v.duration_ms,
    ${EVENT_IDENTITY_COLUMNS_SQL.user},
    v.user_name,
    v.is_eu,
    v.country,
    v.region,
    v.region_code,
    v.city,
    v.continent,
    v.browser,
    v.browser_version,
    v.os,
    v.os_version,
    v.device_type,
    v.language,
    v.timezone,
    v.screen_width,
    v.screen_height,
    v.perf_ttfb_ms,
    v.perf_fcp_ms,
    v.perf_lcp_ms,
    v.perf_cls,
    v.perf_inp_ms,
    v.as_organization`;
  const eventNameSource = options?.eventName
    ? `
target_event_name AS MATERIALIZED (
  SELECT id
  FROM event_names
  WHERE ${
    eventTargetIsSystem(options.eventName)
      ? `${SITE_PK_FROM_SITE_ID_SQL} IS NOT NULL AND owner_scope = 0`
      : `owner_scope = ${SITE_PK_FROM_SITE_ID_SQL}`
  } AND name = ?
),`
    : options?.eventNames?.length
      ? `
target_event_names AS MATERIALIZED (
  SELECT id
  FROM event_names
  WHERE owner_scope = ${SITE_PK_FROM_SITE_ID_SQL}
    AND name IN (${options.eventNames.map(() => "?").join(", ")})
),`
      : "";
  const eventNamePredicate = options?.eventName
    ? "ce.event_name_id = (SELECT id FROM target_event_name) AND"
    : options?.eventNames?.length
      ? "ce.event_name_id IN (SELECT id FROM target_event_names) AND"
      : options?.ordinaryOnly
        ? // Unary + keeps the (site_pk, occurred_at) window index as the entry.
          "+ce.event_name_id > 0 AND"
        : "";
  const targetIdentity =
    options?.visitTarget === "session"
      ? EVENT_SESSION_ID_SQL
      : EVENT_VISITOR_ID_SQL;
  const hits = options?.eventHitsRelation;
  return `
${eventNameSource}
${cteName} AS (
  SELECT ${selectColumns}
  FROM ${hits ? `${hits} hits CROSS JOIN ` : ""}${EVENT_RELATION_SQL}
  WHERE ${eventNamePredicate} ce.site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
    AND ce.occurred_at >= ? AND ce.occurred_at < ?
    ${hits ? "AND ce.event_pk = hits.event_pk" : ""}
    ${options?.visitTarget ? `AND ${targetIdentity} = ?` : ""}
)`;
}
export function buildEventFilteredSourceCte(
  siteId: string,
  window: QueryWindow,
  filters: FilterDocument,
  eventName?: EventTargetInput,
  options?: {
    materialize?: boolean;
    summaryProjection?: boolean;
    inlineVisitEvidence?: boolean;
    /**
     * Restrict to ordinary site names. Generic event analytics includes system
     * events as separate identities; only ordinary-name consumers set this.
     */
    ordinaryOnly?: boolean;
    /** The only events that the caller keeps. */
    eventTargets?: readonly EventTargetInput[];
    /** Preselected events of a scoped dataset, ahead of its own CTEs. */
    eventHits?: {
      relation: string;
      sql: string;
      bindings: readonly (string | number)[];
    };
  },
): {
  cte: string;
  bindings: Array<string | number | null>;
} {
  const scopedMetadata = scopedFilterMetadata(filters);
  if (scopedMetadata) {
    const dataset = compileScopedDatasetSql({
      filters,
      plan: scopedMetadata.plan,
      siteIds: [siteId],
      window,
      inlineVisitEvidence: options?.inlineVisitEvidence,
      eventTargets: options?.eventTargets,
      eventHitsRelation: options?.eventHits?.relation,
    });
    const eventNameClause = eventName
      ? `WHERE es.event_system = ${eventTargetIsSystem(eventName) ? 1 : 0} AND TRIM(COALESCE(es.event_name, '')) = ?`
      : options?.ordinaryOnly
        ? "WHERE es.event_system = 0"
        : "";
    return {
      cte: `
WITH
${options?.eventHits ? `${options.eventHits.sql},` : ""}
${dataset.ctes},
filtered_events ${options?.materialize ? "AS MATERIALIZED" : "AS"} (
  SELECT ${options?.summaryProjection ? "event_name, event_system, pathname, title, hostname, session_id, visitor_id" : "*"}
  FROM ${dataset.eventRelation} es
  ${eventNameClause}
)`,
      bindings: [
        ...(options?.eventHits?.bindings ?? []),
        ...dataset.bindings.map((binding) => binding.value),
        ...(eventName ? [eventTargetName(eventName)] : []),
      ],
    };
  }
  const needsVisitSource = usesSessionBoundaryFilter(filters);
  const filter = buildEventFilterSql(filters, "es", {
    sessionSource: needsVisitSource ? "visit_source" : undefined,
  });
  const sourceCtes = [
    needsVisitSource ? buildVisitSourceCte() : "",
    buildEventAnalyticsSourceCte({
      eventName,
      ordinaryOnly: options?.ordinaryOnly,
    }),
  ]
    .filter(Boolean)
    .join(",\n");
  return {
    cte: `
WITH
${sourceCtes},
filtered_events ${options?.materialize ? "AS MATERIALIZED" : "AS"} (
  SELECT ${options?.summaryProjection ? "event_name, event_system, pathname, title, hostname, session_id, visitor_id" : "*"}
  FROM event_source es
  ${filter.clause}
)`,
    bindings: [
      ...(needsVisitSource ? visitSourceBindings(siteId, window) : []),
      ...eventSourceBindings(siteId, window, eventName),
      ...filter.bindings,
    ],
  };
}
export function visitSourceBindings(
  siteId: string,
  window: QueryWindow,
): Array<string | number> {
  return [siteId, window.startMs, window.endExclusiveMs];
}
function isEventTarget(
  value: EventTargetInput | string[] | undefined,
): value is EventTargetInput {
  return typeof value === "string" || (!!value && !Array.isArray(value));
}
export function eventSourceBindings(
  siteId: string,
  window: QueryWindow,
  eventName?: EventTargetInput | string[],
): Array<string | number> {
  return isEventTarget(eventName)
    ? [
        siteId,
        eventTargetName(eventName),
        siteId,
        window.startMs,
        window.endExclusiveMs,
      ]
    : eventName?.length
      ? [siteId, ...eventName, siteId, window.startMs, window.endExclusiveMs]
      : [siteId, window.startMs, window.endExclusiveMs];
}
export function targetVisitSourceBindings(
  siteId: string,
  targetValue: string,
  window?: QueryWindow,
): Array<string | number> {
  return window
    ? [siteId, targetValue, window.startMs, window.endExclusiveMs]
    : [siteId, targetValue];
}
export function detailCustomEventSourceBindings(
  siteId: string,
): Array<string | number> {
  return [siteId];
}
/** Current canonical membership and lower bound, in the same SQLite
 * statement that reads the retained raw facts. The bound binds as seconds. */
export function observedVisitWindowCte(siteCount: number) {
  return `authorized_visit_sites AS MATERIALIZED ${teamSiteObservationBoundsSql(siteCount)},
observed_visit_window AS MATERIALIZED (
  SELECT count(*) AS authorized,
    count(CASE WHEN typeof(created_at)='integer' AND created_at>0
      AND created_at<=? THEN 1 END) AS covered
  FROM authorized_visit_sites
)`;
}
export function buildVisitSourceCteForSites(
  siteCount: number,
  authority?: "team" | "team-observed-window",
): string {
  const observed = authority === "team-observed-window";
  const sites = sitePksFromSiteIdsSql(
    siteCount,
    authority ? "team" : undefined,
  );
  const selected =
    authority === "team"
      ? `\nauthorized_visit_sites AS MATERIALIZED ${sites},`
      : observed
        ? `\n${observedVisitWindowCte(siteCount)},`
        : "";
  return `${selected}
visit_source AS (
  SELECT ${VISIT_SOURCE_COLUMNS}
  FROM visits
  WHERE site_pk IN ${authority ? "(SELECT site_pk FROM authorized_visit_sites)" : sites}
    AND started_at >= ? AND started_at < ?${
      observed
        ? `
    AND (SELECT covered FROM observed_visit_window)=${siteCount}`
        : ""
    }
)`;
}
export function visitSourceBindingsForSites(
  siteIds: string[],
  window: QueryWindow,
  teamId?: string,
  proveObservedLowerBound?: true,
): Array<string | number> {
  return [
    ...siteIds,
    ...(teamId === undefined ? [] : [teamId]),
    ...(proveObservedLowerBound ? [Math.floor(window.startMs / 1000)] : []),
    window.startMs,
    window.endExclusiveMs,
  ];
}
// D1 serves a database one query at a time, and rejects everything that waits
// once the queue takes too long. One page load or dashboard starts many scans,
// so the rest of them wait here, where session checks can still get past them.
// Hourly rollup reads do not come through here: they are short.
const invocationSlots = new WeakMap<
  InvocationLogger,
  ReturnType<typeof createTaskSlots>
>();
function withInvocationSlot<T>(run: () => Promise<T>): Promise<T> {
  const logger = currentInvocationLogger();
  if (!logger) return run();
  let slots = invocationSlots.get(logger);
  if (!slots) {
    slots = createTaskSlots(2);
    invocationSlots.set(logger, slots);
  }
  return slots(run);
}
/** Reads recorded facts, which may come from a replica. */
export function analyticsReader(env: Env): DatabaseReader {
  return createDatabaseReader(replicaDatabase(env));
}
type D1AllInput =
  Parameters<typeof runD1All> extends [unknown, ...infer Input] ? Input : never;
/** Rows of recorded facts: visits, events and what is aggregated from them. */
export function queryD1All<T extends object>(
  env: Env,
  ...input: D1AllInput
): Promise<T[]> {
  return withInvocationSlot(() => runD1All<T>(analyticsReader(env), ...input));
}
/**
 * Rows that must be as they are now, from the primary: what somebody has saved
 * and expects to find, like a goal, and which sites a team owns. A statement
 * that checks the owner while it reads facts belongs here as well.
 */
export function queryPrimaryD1All<T extends object>(
  env: Env,
  ...input: D1AllInput
): Promise<T[]> {
  return withInvocationSlot(() =>
    runD1All<T>(createDatabaseRuntime(env.DB), ...input),
  );
}
async function runD1All<T extends object>(
  database: DatabaseReader,
  sql: string,
  bindings: Array<string | number | null>,
  diagnostics?: D1ReadDiagnostics,
  template?: {
    readonly id: StaticSqlTemplateId;
    readonly variant: QueryVariant;
  },
): Promise<T[]> {
  const logger = currentInvocationLogger();
  const operation = currentD1Operation();
  const startedAt = globalThis.performance?.now() ?? Date.now();
  const execute = () =>
    database.all<T>({
      sql,
      bindings,
      tag: operation ?? "analytics.query.all",
    });
  const result = template
    ? await runWithStaticSqlTemplate(template, execute)
    : await execute();
  const finishedAt = globalThis.performance?.now() ?? Date.now();
  recordD1RowsRead(diagnostics, result);
  if (logger && operation) {
    const rowsRead = result.meta?.rows_read;
    logger.recordD1Operation(operation, {
      durationMs: finishedAt - startedAt,
      ...(typeof rowsRead === "number" && Number.isFinite(rowsRead)
        ? { rowsRead: Math.max(0, Math.trunc(rowsRead)) }
        : {}),
      rowsReadAvailable:
        typeof rowsRead === "number" && Number.isFinite(rowsRead),
    });
  }
  // D1 normally always returns an array, but keep the shared source boundary
  // defensive when a test double or a transient adapter response omits results.
  // Providers should never leak an undefined collection into map/filter code.
  return Array.isArray(result.results) ? result.results : [];
}

/** One statement and what a reader makes of its rows. */
export interface D1Read<T> {
  readonly sql: string;
  readonly bindings: Array<string | number | null>;
  readonly template: {
    readonly id: StaticSqlTemplateId;
    readonly variant: QueryVariant;
  };
  readonly read: (rows: Record<string, unknown>[]) => T;
}
export async function readD1<T>(
  env: Env,
  { sql, bindings, template, read }: D1Read<T>,
  diagnostics?: D1ReadDiagnostics,
): Promise<T> {
  return read(await queryD1All(env, sql, bindings, diagnostics, template));
}
/**
 * Two reads that are only useful together, as one request to D1. An overloaded
 * D1 then refuses both before it has scanned anything, instead of refusing the
 * second one and wasting the first.
 */
export function readD1Pair<A, B>(
  env: Env,
  first: D1Read<A>,
  second: D1Read<B>,
  diagnostics?: D1ReadDiagnostics,
): Promise<[A, B]> {
  return withInvocationSlot(async () => {
    const [current, other] = (await analyticsReader(env).batch(
      [first, second].map(({ sql, bindings, template }) => ({
        sql,
        bindings,
        prepareIn: (prepare) => runWithStaticSqlTemplate(template, prepare),
      })),
    )) as D1Result<Record<string, unknown>>[];
    recordD1RowsRead(diagnostics, current!);
    recordD1RowsRead(diagnostics, other!);
    return [first.read(current!.results), second.read(other!.results)];
  });
}

// The private batch route authorizes one site and caps the number of children.
// Each child either offers its read to a group or finishes independently
// (a cache hit, validation error or unsupported query). Wait for these decisions
// rather than guessing when concurrent D1 definition reads will settle.
export function createConversionBatch<Input, Output>(
  execute: (
    inputs: Input[],
  ) => Promise<Output[] | "budgetFallback" | "sourceFallback">,
) {
  type Pending = {
    input: Input;
    operation: string | undefined;
    resolve: (value: Output | undefined) => void;
    reject: (error: unknown) => void;
  };
  type Scope = {
    collector: HotspotCollector | undefined;
    arrive: (key?: string, pending?: Pending) => void;
    inTurn: <T>(task: () => Promise<T>) => Promise<T>;
  };
  const scopes = new AsyncLocalStorage<Scope>();
  async function flush(group: Pending[], collector?: HotspotCollector) {
    // The metrics know groups of up to four.
    const size = Math.min(group.length, 4);
    if (size < 2) {
      collector?.recordConversionBatch("singleton");
      for (const entry of group) entry.resolve(undefined);
      return;
    }
    try {
      // The last child to arrive may not have been a read at all.
      const { operation } = group[0]!;
      const merged = () => execute(group.map((entry) => entry.input));
      const results = await (operation
        ? runWithD1Operation(operation, merged)
        : merged());
      if (results === "budgetFallback" && group.length > 2) {
        const half = Math.ceil(group.length / 2);
        await flush(group.slice(0, half), collector);
        await flush(group.slice(half), collector);
        return;
      }
      if (typeof results === "string") {
        collector?.recordConversionBatch(results, size);
        for (const entry of group) entry.resolve(undefined);
        return;
      }
      collector?.recordConversionBatch(
        size === 2 ? "merged2" : size === 3 ? "merged3" : "merged4",
        size,
      );
      group.forEach((entry, index) => entry.resolve(results[index]));
    } catch (error) {
      collector?.recordConversionBatch("queryFailure", size);
      // Never replay a failed D1 batch as several expensive queries.
      for (const entry of group) entry.reject(error);
    }
  }
  return {
    /** Whether a read now would belong to a batch. */
    active: () => scopes.getStore() !== undefined,
    run<Item, Result>(
      items: readonly Item[],
      read: (item: Item) => Promise<Result>,
      signal?: AbortSignal,
    ) {
      if (items.length < 2) return Promise.all(items.map(read));
      const collector = currentHotspotCollector(currentInvocationLogger());
      const groups = new Map<string, Pending[]>();
      let remaining = items.length;
      // Analyses of one request run one after another. D1 serves a database
      // one query at a time, so issuing them together only makes them wait in
      // its queue, and a cancelled request could no longer hold the rest back.
      let last: Promise<unknown> = Promise.resolve();
      function inTurn<T>(task: () => Promise<T>, size = 1): Promise<T> {
        const next = last.then(() => {
          if (signal?.aborted) {
            collector?.recordConversionBatch("cancelled", Math.min(size, 4));
            throw new DOMException("Aborted", "AbortError");
          }
          return task();
        });
        last = next.catch(() => undefined);
        return next;
      }
      return Promise.all(
        items.map((item) => {
          let ready = false;
          function arrive(key?: string, pending?: Pending) {
            if (ready) {
              pending?.resolve(undefined);
              return;
            }
            ready = true;
            if (key && pending) {
              const group = groups.get(key) ?? [];
              group.push(pending);
              groups.set(key, group);
            }
            if (--remaining === 0)
              for (const group of groups.values())
                inTurn(() => flush(group, collector), group.length).catch(
                  (error) => {
                    for (const entry of group) entry.reject(error);
                  },
                );
          }
          return scopes.run({ collector, arrive, inTurn }, async () => {
            try {
              return await read(item);
            } finally {
              arrive();
            }
          });
        }),
      );
    },
    /** Read through the group of this request, or alone when it cannot join. */
    async read(
      siteId: string,
      window: QueryWindow,
      candidate:
        | {
            readonly input: Input;
            /** Only reads of the same group can share a statement. */
            readonly group?: string;
          }
        | { readonly skip: "stepLimit" | "unshareable" },
      single: () => Promise<Output>,
    ): Promise<Output> {
      const scope = scopes.getStore();
      if (!scope) return single();
      if ("skip" in candidate) {
        scope.collector?.recordConversionBatch(candidate.skip);
        // Let the group go ahead instead of waiting for this read to finish.
        scope.arrive();
      } else {
        const key = JSON.stringify([
          siteId,
          window.startMs,
          window.endExclusiveMs,
          window.timeZone,
          candidate.group,
        ]);
        const shared = await new Promise<Output | undefined>(
          (resolve, reject) =>
            scope.arrive(key, {
              input: candidate.input,
              operation: currentD1Operation(),
              resolve,
              reject,
            }),
        );
        if (shared) return shared;
      }
      return scope.inTurn(single);
    },
  };
}

/** Reads of one site and period share a statement if this is the same too. */
export const datasetKey = (dataset: {
  readonly ctes: string;
  readonly bindings: readonly unknown[];
}): string => JSON.stringify([dataset.ctes, dataset.bindings]);

export function fitsConversionBatch(sql: string, bindingCount: number) {
  return (
    bindingCount <= D1_MAX_BOUND_PARAMETERS &&
    new TextEncoder().encode(sql).length <= D1_MAX_SQL_UTF8_BYTES
  );
}
