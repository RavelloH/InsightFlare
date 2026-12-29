import type { DatabaseRuntime } from "@/lib/db";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";
import type {
  FilterDocument,
  FilterExpression,
  FilterValue,
} from "@/lib/filter-contract/filters";

/**
 * Smart Index observation (control plane only).
 *
 * Records which event payload filter shapes are queried, into the
 * `event_payload_indexes` registry as `candidate` rows. This module never
 * creates indexes, evaluates benefit, runs DDL or reclaims anything. It stores
 * no query values: only (site, event name, canonical pointer, scalar type) and
 * bounded counters.
 *
 * Bounds:
 * - at most maxShapesPerQuery shapes extracted per query;
 * - at most maxWritesPerObservation D1 attempts per observation call;
 *   unflushed samples stay in the bounded map for later queries;
 * - at most one D1 write per shape per OBSERVATION_WINDOW_MS per isolate, and
 *   the SQL itself refuses a second write inside the window from any isolate;
 * - at most MAX_CANDIDATES_PER_SITE registry rows per site (extra shapes are
 *   ignored, nothing is evicted);
 * - observation_buckets_json keeps at most BUCKET_DAYS day buckets;
 * - the per-isolate throttle map holds at most MAX_TRACKED_SHAPES entries.
 * Observation is best effort: run it through `waitUntil`, never on the
 * request critical path, and every failure is swallowed.
 */

export const OBSERVATION_LIMITS = {
  maxShapesPerQuery: 16,
  maxNamesPerQuery: 8,
  maxWritesPerObservation: 8,
  maxCandidatesPerSite: 64,
  observationWindowMs: 10 * 60 * 1000,
  bucketDays: 14,
  maxTrackedShapes: 512,
  maxPathLength: 1024,
  listLimit: 200,
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;

/** event_payload_indexes.value_type: 1 = string, 2 = number. */
export type PayloadValueType = 1 | 2;
export type PayloadOperatorClass = "equality" | "range";

export interface PayloadFilterShape {
  /** Canonical JSON pointer, always starting with "/". */
  readonly path: string;
  readonly valueType: PayloadValueType;
  readonly operatorClass: PayloadOperatorClass;
}

function valueTypeOf(value: unknown): PayloadValueType | null {
  if (typeof value === "string") return 1;
  if (typeof value === "number" && Number.isFinite(value)) return 2;
  return null;
}

function homogeneousType(values: readonly unknown[]): PayloadValueType | null {
  let type: PayloadValueType | null = null;
  for (const value of values) {
    const next = valueTypeOf(value);
    if (next === null) return null;
    if (type !== null && type !== next) return null;
    type = next;
  }
  return type;
}

function sargablePath(path: string): boolean {
  return (
    path.startsWith("/") &&
    path.length <= OBSERVATION_LIMITS.maxPathLength &&
    // "~2" (rollup) and "*" (query) are array wildcards; scalar indexes cannot cover them.
    !/~2/.test(path) &&
    !path.split("/").slice(1).includes("*")
  );
}

function conditionShape(
  path: string,
  operator: string,
  value: unknown,
): PayloadFilterShape | null {
  if (!sargablePath(path)) return null;
  switch (operator) {
    case "eq": {
      const valueType = valueTypeOf(value);
      return valueType ? { path, valueType, operatorClass: "equality" } : null;
    }
    case "in": {
      if (!Array.isArray(value) || value.length === 0) return null;
      const valueType = homogeneousType(value);
      return valueType ? { path, valueType, operatorClass: "equality" } : null;
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const valueType = valueTypeOf(value);
      return valueType ? { path, valueType, operatorClass: "range" } : null;
    }
    case "between": {
      if (!Array.isArray(value) || value.length !== 2) return null;
      const valueType = homogeneousType(value);
      return valueType ? { path, valueType, operatorClass: "range" } : null;
    }
    default:
      return null;
  }
}

/**
 * Pure extractor: the distinct indexable payload shapes of a Filter document.
 * Conditions under `not` are skipped (not index-assisted); `and`/`or` are
 * traversed. Values are inspected for their type only and never returned.
 */
export function extractPayloadFilterShapes(
  document: FilterDocument | null | undefined,
): PayloadFilterShape[] {
  const shapes = new Map<string, PayloadFilterShape>();
  const visit = (node: FilterExpression | null | undefined, depth: number) => {
    if (!node || depth > 32) return;
    if (shapes.size >= OBSERVATION_LIMITS.maxShapesPerQuery) return;
    if (node.kind === "and" || node.kind === "or") {
      for (const child of node.children) visit(child, depth + 1);
      return;
    }
    if (node.kind !== "condition") return;
    const target = node.target;
    if (target.kind !== "event-payload" && target.kind !== "current-payload")
      return;
    const shape = conditionShape(
      target.path,
      node.operator,
      node.value as FilterValue | readonly FilterValue[] | undefined,
    );
    if (!shape) return;
    shapes.set(
      `${shape.path}\u0000${shape.valueType}\u0000${shape.operatorClass}`,
      shape,
    );
  };
  visit(document?.root, 0);
  return [...shapes.values()];
}

interface Pending {
  requests: number;
  statements: number;
  rowsRead: number;
  lastWriteAt: number | null;
}

const throttle = new Map<string, Pending>();

/** Test hook: forget the per-isolate sampling state. */
export function resetPayloadObservationThrottle(): void {
  throttle.clear();
}

export interface PayloadObservationInput {
  db: DatabaseRuntime;
  sitePk: number;
  /** Selected event name ids (system ids are negative); no name scope, no record. */
  eventNameIds: readonly number[];
  filter: FilterDocument | null | undefined;
  now: number;
  /** Optional cost of the observed query, aggregated into the counters. */
  sqlStatements?: number;
  sqlRowsRead?: number;
}

function observationSql(): string {
  // ?1 site ?2 name ?3 path ?4 type ?5 requests ?6 statements ?7 rows read
  // ?8 now(ms) ?9 now(s) ?10 day key ?11 min day ?12 window start ?13 cap ?14 days
  const buckets = `(SELECT json_group_object(key, value) FROM (
      SELECT key, value FROM json_each(
        json_set(CASE WHEN json_valid(event_payload_indexes.observation_buckets_json)
            THEN event_payload_indexes.observation_buckets_json ELSE '{}' END,
          '$."' || ?10 || '"',
          coalesce(json_extract(event_payload_indexes.observation_buckets_json, '$."' || ?10 || '"'), 0) + ?5))
      WHERE CAST(key AS INTEGER) >= ?11
      ORDER BY CAST(key AS INTEGER) DESC LIMIT ?14))`;
  return `INSERT INTO event_payload_indexes (
      site_pk, event_name_id, path, value_type, status, policy,
      observed_requests, observed_sql_statements, observed_sql_rows_read,
      observation_buckets_json, first_observed_at, last_observed_at,
      created_at, updated_at)
    SELECT ?1, ?2, ?3, ?4, 'candidate', 'auto', ?5, ?6, ?7,
      json_object(?10, ?5), ?8, ?8, ?9, ?9
    WHERE EXISTS (SELECT 1 FROM event_payload_indexes e
        WHERE e.site_pk = ?1 AND e.event_name_id = ?2 AND e.path = ?3
          AND e.value_type = ?4 AND e.index_kind = 'scalar_btree')
      OR (SELECT count(*) FROM event_payload_indexes c WHERE c.site_pk = ?1) < ?13
    ON CONFLICT (site_pk, event_name_id, path, value_type, index_kind) DO UPDATE SET
      observed_requests = observed_requests + ?5,
      observed_sql_statements = observed_sql_statements + ?6,
      observed_sql_rows_read = observed_sql_rows_read + ?7,
      observation_buckets_json = ${buckets},
      first_observed_at = coalesce(first_observed_at, ?8),
      last_observed_at = ?8,
      updated_at = ?9
    WHERE last_observed_at IS NULL OR last_observed_at <= ?12`;
}

function throttleKey(
  sitePk: number,
  nameId: number,
  shape: PayloadFilterShape,
): string {
  return `${sitePk}\u0000${nameId}\u0000${shape.path}\u0000${shape.valueType}`;
}

function remember(key: string, pending: Pending): void {
  if (
    !throttle.has(key) &&
    throttle.size >= OBSERVATION_LIMITS.maxTrackedShapes
  ) {
    // Bounded memory: drop the oldest tracked shape (Map keeps insertion order).
    const oldest = throttle.keys().next().value;
    if (oldest !== undefined) throttle.delete(oldest);
  }
  throttle.set(key, pending);
}

/**
 * Record the filter's payload shapes. Resolves after best-effort writes; never
 * rejects. Intended to be passed to `ctx.waitUntil`.
 */
export async function observePayloadFilterShapes(
  input: PayloadObservationInput,
): Promise<void> {
  try {
    const nameIds = [...new Set(input.eventNameIds)]
      .filter((id) => Number.isSafeInteger(id) && id !== 0)
      .slice(0, OBSERVATION_LIMITS.maxNamesPerQuery);
    if (!Number.isSafeInteger(input.sitePk) || input.sitePk <= 0) return;
    if (nameIds.length === 0) return;
    const shapes = extractPayloadFilterShapes(input.filter);
    if (shapes.length === 0) return;
    const statements: {
      sql: string;
      bindings: (string | number)[];
      tag: string;
    }[] = [];
    const flushed: string[] = [];
    const eligible: {
      key: string;
      nameId: number;
      shape: PayloadFilterShape;
      pending: Pending;
    }[] = [];
    const seen = new Set<string>();
    const day = Math.floor(input.now / DAY_MS);
    for (const nameId of nameIds) {
      for (const shape of shapes) {
        const key = throttleKey(input.sitePk, nameId, shape);
        // Equality and range predicates share a physical candidate. Count
        // one observation of that candidate per query, not per predicate.
        if (seen.has(key)) continue;
        seen.add(key);
        const pending = throttle.get(key) ?? {
          requests: 0,
          statements: 0,
          rowsRead: 0,
          lastWriteAt: null,
        };
        pending.requests += 1;
        pending.statements += Math.max(0, Math.trunc(input.sqlStatements ?? 0));
        pending.rowsRead += Math.max(0, Math.trunc(input.sqlRowsRead ?? 0));
        remember(key, pending);
        if (
          pending.lastWriteAt !== null &&
          input.now - pending.lastWriteAt <
            OBSERVATION_LIMITS.observationWindowMs
        )
          continue;
        eligible.push({ key, nameId, shape, pending });
      }
    }
    // Never-attempted shapes and the least recently attempted ones go first.
    // A high-cardinality query cannot consume the entire invocation budget.
    eligible.sort(
      (a, b) => (a.pending.lastWriteAt ?? -1) - (b.pending.lastWriteAt ?? -1),
    );
    for (const { key, nameId, shape, pending } of eligible.slice(
      0,
      OBSERVATION_LIMITS.maxWritesPerObservation,
    )) {
      statements.push({
        sql: observationSql(),
        bindings: [
          input.sitePk,
          nameId,
          shape.path,
          shape.valueType,
          pending.requests,
          pending.statements,
          pending.rowsRead,
          input.now,
          Math.trunc(input.now / 1000),
          String(day),
          day - OBSERVATION_LIMITS.bucketDays + 1,
          input.now - OBSERVATION_LIMITS.observationWindowMs,
          OBSERVATION_LIMITS.maxCandidatesPerSite,
          OBSERVATION_LIMITS.bucketDays,
        ],
        tag: "events.payload_index.observe",
      });
      flushed.push(key);
    }
    if (statements.length === 0) return;
    // Sampling state advances before the write: a failed write is not retried
    // within the window, which keeps D1 pressure bounded.
    for (const key of flushed) {
      remember(key, {
        requests: 0,
        statements: 0,
        rowsRead: 0,
        lastWriteAt: input.now,
      });
    }
    for (const statement of statements) {
      try {
        await input.db.run(statement);
      } catch (error) {
        // Typically FK (unknown name for this site); one bad shape must not
        // stop the others.
        currentInvocationLogger()?.warn("payload_index_observation.failed", {
          error: error instanceof Error ? error.name : "Error",
        });
      }
    }
  } catch (error) {
    currentInvocationLogger()?.warn("payload_index_observation.failed", {
      error: error instanceof Error ? error.name : "Error",
    });
  }
}

/** Fire-and-forget wrapper for the request path. */
export function schedulePayloadObservation(
  waitUntil: (promise: Promise<unknown>) => void,
  input: PayloadObservationInput,
): void {
  try {
    waitUntil(observePayloadFilterShapes(input));
  } catch {
    // Observation must never affect the request.
  }
}

export interface PayloadIndexCandidate {
  id: number;
  eventNameId: number;
  path: string;
  valueType: number;
  status: string;
  policy: string;
  physicalStatus: string;
  observedRequests: number;
  observedSqlStatements: number;
  observedSqlRowsRead: number;
  observationBuckets: Record<string, number>;
  firstObservedAt: number | null;
  lastObservedAt: number | null;
}

/** Read-only registry accessor for diagnostics / future admin tooling. */
export async function listPayloadIndexCandidates(
  db: DatabaseRuntime,
  sitePk: number,
  options: { status?: string; limit?: number } = {},
): Promise<PayloadIndexCandidate[]> {
  const limit = Math.max(
    1,
    Math.min(OBSERVATION_LIMITS.listLimit, Math.trunc(options.limit ?? 50)),
  );
  const result = await db.all<{
    id: number;
    event_name_id: number;
    path: string;
    value_type: number;
    status: string;
    policy: string;
    physical_status: string;
    observed_requests: number;
    observed_sql_statements: number;
    observed_sql_rows_read: number;
    observation_buckets_json: string;
    first_observed_at: number | null;
    last_observed_at: number | null;
  }>({
    sql: `SELECT id, event_name_id, path, value_type, status, policy, physical_status,
        observed_requests, observed_sql_statements, observed_sql_rows_read,
        observation_buckets_json, first_observed_at, last_observed_at
      FROM event_payload_indexes
      WHERE site_pk = ? AND (? IS NULL OR status = ?)
      ORDER BY last_observed_at DESC, id LIMIT ?`,
    bindings: [sitePk, options.status ?? null, options.status ?? null, limit],
    tag: "events.payload_index.candidates",
  });
  return (result.results ?? []).map((row) => {
    let buckets: Record<string, number> = {};
    try {
      const parsed: unknown = JSON.parse(row.observation_buckets_json);
      if (parsed && typeof parsed === "object") {
        buckets = parsed as Record<string, number>;
      }
    } catch {
      // Corrupt buckets are reported as empty rather than failing diagnostics.
    }
    return {
      id: row.id,
      eventNameId: row.event_name_id,
      path: row.path,
      valueType: row.value_type,
      status: row.status,
      policy: row.policy,
      physicalStatus: row.physical_status,
      observedRequests: row.observed_requests,
      observedSqlStatements: row.observed_sql_statements,
      observedSqlRowsRead: row.observed_sql_rows_read,
      observationBuckets: buckets,
      firstObservedAt: row.first_observed_at,
      lastObservedAt: row.last_observed_at,
    };
  });
}

/** Bounded lookup of site-scoped event name ids (off the critical path). */
export async function resolveObservedEventNameIds(
  db: DatabaseRuntime,
  sitePk: number,
  names: readonly string[],
): Promise<number[]> {
  const unique = [...new Set(names)].slice(
    0,
    OBSERVATION_LIMITS.maxNamesPerQuery,
  );
  if (unique.length === 0) return [];
  const result = await db.all<{ id: number }>({
    sql: `SELECT id FROM event_names WHERE site_pk = ? AND name IN (${unique
      .map(() => "?")
      .join(", ")})`,
    bindings: [sitePk, ...unique],
    tag: "events.payload_index.names",
  });
  return (result.results ?? []).map((row) => row.id);
}

/**
 * Adapter for the analytics execution boundary: pass the returned function as
 * `QueryExecutionContext.onPreparedQuery`. Shapes are extracted synchronously
 * (pure, cheap); name resolution and D1 writes run inside `waitUntil` only.
 */
export function createPayloadObservationHook(options: {
  db: DatabaseRuntime;
  waitUntil: (promise: Promise<unknown>) => void;
  sitePk: number;
  resolveEventNameIds: (query: {
    readonly filters?: FilterDocument;
  }) => Promise<readonly number[]> | readonly number[];
  now?: () => number;
}): (query: { readonly filters?: FilterDocument }) => void {
  return (query) => {
    try {
      if (extractPayloadFilterShapes(query.filters).length === 0) return;
      const now = (options.now ?? Date.now)();
      options.waitUntil(
        (async () => {
          const eventNameIds = await options.resolveEventNameIds(query);
          await observePayloadFilterShapes({
            db: options.db,
            sitePk: options.sitePk,
            eventNameIds,
            filter: query.filters,
            now,
          });
        })().catch(() => {
          currentInvocationLogger()?.warn("payload_index_observation.failed");
        }),
      );
    } catch {
      // Observation must never affect the query.
    }
  };
}
