import type { DatabaseRuntime } from "@/lib/db";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";
import type {
  FilterDocument,
  FilterExpression,
} from "@/lib/filter-contract/filters";

import {
  type PayloadFilterShape,
  payloadFilterShape,
  type PayloadValueType,
} from "./payload-index-shape";
import { OBSERVATION_LIMITS } from "./smart-index-contract";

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

export { OBSERVATION_LIMITS };

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Mandatory scalar payload predicates. Alternative or negated branches cannot
 * establish an index opportunity.
 */
export function extractPayloadFilterShapes(
  document: FilterDocument | null | undefined,
): PayloadFilterShape[] {
  const shapes = new Map<string, PayloadFilterShape>();
  const visit = (node: FilterExpression | null | undefined, depth: number) => {
    if (!node || depth > 32) return;
    if (shapes.size >= OBSERVATION_LIMITS.maxShapesPerQuery) return;
    if (node.kind === "and") {
      for (const child of node.children) visit(child, depth + 1);
      return;
    }
    if (node.kind !== "condition") return;
    const shape = payloadFilterShape(node);
    if (!shape) return;
    shapes.set(
      `${shape.path}\u0000${shape.valueType}\u0000${shape.operatorClass}`,
      shape,
    );
  };
  visit(document?.root, 0);
  return [...shapes.values()];
}

interface Counters {
  requests: number;
  statements: number;
  rowsRead: number;
  costedStatements: number;
  managedRequests: number;
  rewrittenStatements: number;
}

interface Pending {
  /** Unflushed counters per observation day, oldest first. */
  readonly days: Map<number, Counters>;
  lastWriteAt: number | null;
}

export interface PayloadCandidateObservation {
  /** Public site ID, or an internal caller's already resolved site PK. */
  readonly site: string | number;
  /** Ordinary Event name, or a registry-verified Event name ID. */
  readonly event: string | number;
  readonly path: string;
  readonly valueType: PayloadValueType;
  readonly statements: number;
  readonly rowsRead: number;
  readonly costedStatements: number;
  readonly managedEligible?: boolean;
  readonly rewrittenStatements?: number;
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
  // ?8 now(ms) ?9 now(s) ?10 day key ?11 min day ?12 window start
  // ?13 site cap ?14 days ?15 database cap ?16 statements with rows_read
  // ?17 measured requests eligible for the guarded compiler ?18 rewritten statements
  const dayKey = `'$."' || ?10 || '"'`;
  const old = "event_payload_indexes.observation_buckets_json";
  const oldValue = (key: string) =>
    `coalesce(json_extract(${old}, ${dayKey} || '.${key}'), 0)`;
  const legacy = `CASE WHEN json_type(${old}, ${dayKey}) = 'integer'
      THEN json_extract(${old}, ${dayKey}) ELSE 0 END`;
  const newBucket = `json_object('requests', ?5, 'statements', ?6,
      'rowsRead', ?7, 'costedStatements', ?16, 'managedRequests', ?17,
      'rewrittenStatements', ?18)`;
  const buckets = `(SELECT json_group_object(key, json(value)) FROM (
      SELECT key, value FROM json_each(
        json_set(${old}, ${dayKey}, json_object(
          'requests', ${legacy} + ${oldValue("requests")} + ?5,
          'statements', ${oldValue("statements")} + ?6,
          'rowsRead', ${oldValue("rowsRead")} + ?7,
          'costedStatements', ${oldValue("costedStatements")} + ?16,
          'managedRequests', ${oldValue("managedRequests")} + ?17,
          'rewrittenStatements', ${oldValue("rewrittenStatements")} + ?18)))
      WHERE CAST(key AS INTEGER) >= ?11
      ORDER BY CAST(key AS INTEGER) DESC LIMIT ?14))`;
  return `WITH scoped_site AS (
      SELECT ?1 AS site_pk WHERE typeof(?1) IN ('integer', 'real')
      UNION ALL SELECT site_pk FROM site_identities WHERE site_id = ?1 AND typeof(?1) = 'text'
    ), scoped_name AS (
      SELECT site_pk,
        CASE WHEN typeof(?2) IN ('integer', 'real') THEN ?2 ELSE (
          SELECT id FROM event_names
          WHERE owner_scope = scoped_site.site_pk AND name = ?2 AND id > 0
        ) END AS name_id
      FROM scoped_site
    )
    INSERT INTO event_payload_indexes (
      site_pk, event_name_id, path, value_type, status, policy,
      observed_requests, observed_sql_statements, observed_sql_rows_read,
      observation_buckets_json, first_observed_at, last_observed_at,
      created_at, updated_at)
    SELECT s.site_pk, s.name_id, ?3, ?4, 'candidate', 'auto', ?5, ?6, ?7,
      json_object(?10, ${newBucket}), ?8, ?8, ?9, ?9
    FROM scoped_name s
    WHERE s.name_id IS NOT NULL AND (
      EXISTS (SELECT 1 FROM event_payload_indexes e
        WHERE e.site_pk = s.site_pk AND e.event_name_id = s.name_id AND e.path = ?3
          AND e.value_type = ?4 AND e.index_kind = 'scalar_btree')
      OR (
        NOT EXISTS (SELECT 1 FROM event_payload_indexes c WHERE c.site_pk = s.site_pk
          LIMIT 1 OFFSET ?13)
        AND NOT EXISTS (SELECT 1 FROM event_payload_indexes LIMIT 1 OFFSET ?15)
      )
    )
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

export function payloadCandidateKey(
  candidate: PayloadCandidateObservation,
): string {
  return JSON.stringify([
    candidate.site,
    candidate.event,
    candidate.path,
    candidate.valueType,
  ]);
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
    await persistPayloadObservations(
      input.db,
      nameIds.flatMap((event) =>
        shapes.map(({ path, valueType }) => ({
          site: input.sitePk,
          event,
          path,
          valueType,
          statements: input.sqlStatements ?? 0,
          rowsRead: input.sqlRowsRead ?? 0,
          costedStatements:
            input.sqlRowsRead === undefined ? 0 : (input.sqlStatements ?? 0),
        })),
      ),
      input.now,
    );
  } catch (error) {
    currentInvocationLogger()?.warn("payload_index_observation.failed", {
      error: error instanceof Error ? error.name : "Error",
    });
  }
}

const OBSERVATION_SQL = observationSql();

/** A single finalizer supplies distinct candidates from successfully executed reads. */
export async function persistPayloadObservations(
  db: DatabaseRuntime,
  candidates: Iterable<PayloadCandidateObservation>,
  now: number,
): Promise<void> {
  try {
    const statements: {
      sql: string;
      bindings: (string | number)[];
      tag: string;
    }[] = [];
    const flushed: string[] = [];
    const eligible: {
      key: string;
      candidate: PayloadCandidateObservation;
      pending: Pending;
    }[] = [];
    const flushedDays: number[] = [];
    const seen = new Set<string>();
    const day = Math.floor(now / DAY_MS);
    for (const candidate of candidates) {
      const key = payloadCandidateKey(candidate);
      // Equality and range predicates share a physical candidate. Count
      // one observation of that candidate per query, not per predicate.
      if (seen.has(key)) continue;
      seen.add(key);
      const pending = throttle.get(key) ?? {
        days: new Map<number, Counters>(),
        lastWriteAt: null,
      };
      for (const old of pending.days.keys())
        if (old <= day - OBSERVATION_LIMITS.bucketDays)
          pending.days.delete(old);
      const counters = pending.days.get(day) ?? {
        requests: 0,
        statements: 0,
        rowsRead: 0,
        costedStatements: 0,
        managedRequests: 0,
        rewrittenStatements: 0,
      };
      counters.requests += 1;
      counters.statements += candidate.statements;
      counters.rowsRead += candidate.rowsRead;
      counters.costedStatements += candidate.costedStatements;
      counters.managedRequests += Number(candidate.managedEligible === true);
      counters.rewrittenStatements += candidate.rewrittenStatements ?? 0;
      pending.days.set(day, counters);
      remember(key, pending);
      if (
        pending.lastWriteAt !== null &&
        now - pending.lastWriteAt < OBSERVATION_LIMITS.observationWindowMs
      )
        continue;
      eligible.push({ key, candidate, pending });
    }
    // Never-attempted shapes and the least recently attempted ones go first.
    // A high-cardinality query cannot consume the entire invocation budget.
    eligible.sort(
      (a, b) => (a.pending.lastWriteAt ?? -1) - (b.pending.lastWriteAt ?? -1),
    );
    for (const { key, candidate, pending } of eligible.slice(
      0,
      OBSERVATION_LIMITS.maxWritesPerObservation,
    )) {
      // One day per write; later days follow in the next windows.
      const [observedDay, counters] = pending.days.entries().next().value!;
      statements.push({
        sql: OBSERVATION_SQL,
        bindings: [
          candidate.site,
          candidate.event,
          candidate.path,
          candidate.valueType,
          counters.requests,
          counters.statements,
          counters.rowsRead,
          now,
          Math.trunc(now / 1000),
          String(observedDay),
          day - OBSERVATION_LIMITS.bucketDays + 1,
          now - OBSERVATION_LIMITS.observationWindowMs,
          OBSERVATION_LIMITS.maxCandidatesPerSite - 1,
          OBSERVATION_LIMITS.bucketDays,
          OBSERVATION_LIMITS.maxCandidatesPerDatabase - 1,
          counters.costedStatements,
          counters.managedRequests,
          counters.rewrittenStatements,
        ],
        tag: "events.payload_index.observe",
      });
      flushed.push(key);
      flushedDays.push(observedDay);
    }
    if (statements.length === 0) return;
    // Sampling state advances before the write: a failed write is not retried
    // within the window, which keeps D1 pressure bounded.
    for (const [index, key] of flushed.entries()) {
      const pending = throttle.get(key);
      if (!pending) continue;
      pending.days.delete(flushedDays[index]!);
      pending.lastWriteAt = now;
    }
    for (const statement of statements) {
      try {
        await db.run(statement);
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

export interface PayloadObservationBucket {
  readonly requests: number;
  readonly statements: number;
  readonly rowsRead: number;
  readonly costedStatements: number;
  readonly managedRequests: number;
  readonly rewrittenStatements: number;
}

export function decodePayloadObservationBuckets(
  raw: string,
): Record<string, PayloadObservationBucket> {
  const count = (value: unknown): number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? value
      : 0;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return {};
    const buckets: Record<string, PayloadObservationBucket> = {};
    for (const [day, value] of Object.entries(parsed)) {
      if (!/^\d{1,9}$/.test(day)) continue;
      const bucket: Record<string, unknown> =
        typeof value === "object" && value && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : { requests: value };
      buckets[day] = {
        requests: count(bucket.requests),
        statements: count(bucket.statements),
        rowsRead: count(bucket.rowsRead),
        costedStatements: count(bucket.costedStatements),
        managedRequests: count(bucket.managedRequests),
        rewrittenStatements: count(bucket.rewrittenStatements),
      };
    }
    return buckets;
  } catch {
    return {};
  }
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
    const buckets = decodePayloadObservationBuckets(
      row.observation_buckets_json,
    );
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
      observationBuckets: Object.fromEntries(
        Object.entries(buckets).map(([day, bucket]) => [day, bucket.requests]),
      ),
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
