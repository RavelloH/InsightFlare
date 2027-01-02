import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";
import { ROLLUP_STALE_EVENT_SCHEMA_VERSION } from "@/lib/edge/analytics/contract/hourly-rollup";

import {
  addCountOnly,
  addEvent,
  AGGREGATION_FINGERPRINT,
  AGGREGATION_LIMITS,
  AGGREGATION_SCHEMA_VERSION,
  type CatalogCandidate,
  catalogCandidates,
  emptyCheckpoint,
  type HourCheckpoint,
  parseCheckpoint,
  serializeCheckpoint,
} from "./accumulator";

/**
 * Resumable hourly Event aggregation for one site, one bounded step at a
 * time. Every write is a D1 batch whose first statement re-checks the claim
 * (token, fact revision, step, hour) and aborts the whole batch otherwise.
 * The Event writer invalidates an active claim in the same transaction as a
 * new fact (fact_revision + 1, step 0, checkpoint reset), and marks covered
 * hours dirty, so a step never publishes a stale aggregate.
 */

export const HOUR_MS = 3_600_000;
export const LEASE_MS = 2 * 60 * 1000;
export const INITIAL_BACKOFF_MS = HOUR_MS;
export const MAX_BACKOFF_MS = 24 * HOUR_MS;

// A small final catalog page can publish in the same guarded transaction.
// Keep this below the usual catalog budget and exclude count-overflow scans.
const INLINE_PUBLISH_LIMITS = { fields: 4, names: 8, bytes: 8 * 1024 } as const;

export type StepResult =
  | "idle"
  | "initialized"
  | "skipped"
  | "claimed"
  | "computed"
  | "cataloged"
  | "published"
  | "stale";

interface StateRow {
  site_pk: number;
  aggregated_until_hour: number | null;
  lag_hours: number;
  claim_hour: number | null;
  claim_mode: "advance" | "repair" | null;
  claim_token: string | null;
  lease_expires_at: number | null;
  fact_revision: number;
  step: number;
  phase: "compute" | "catalog" | "publish" | null;
  cursor_occurred_at: number | null;
  cursor_event_pk: number | null;
  checkpoint_json: string;
  backoff_until: number | null;
}

export interface MalformedPayloadReport {
  hour: number;
  count: number;
}

export interface StepContext {
  db: DatabaseRuntime;
  sitePk: number;
  now: number;
  /** Claim tokens owned by this run, by site. */
  tokens: Map<number, string>;
  newToken?: () => string;
  onMalformedPayloads?: (report: MalformedPayloadReport) => void;
}

class StaleClaimError extends Error {
  constructor() {
    super("stale_claim");
  }
}

function hourOf(ms: number): number {
  return Math.floor(ms / HOUR_MS);
}

/** All callers return at most one row (PK, aggregate, or LIMIT 1).
 * Use all() to retain D1 metadata without a second query. */
async function readOne<T extends object>(
  db: DatabaseRuntime,
  statement: DatabaseStatement,
): Promise<T | null> {
  return (await db.all<T>(statement)).results?.[0] ?? null;
}

async function readState(
  db: DatabaseRuntime,
  sitePk: number,
): Promise<StateRow | null> {
  return readOne<StateRow>(db, {
    sql: `SELECT site_pk, aggregated_until_hour, lag_hours, claim_hour, claim_mode, claim_token,
        lease_expires_at, fact_revision, step, phase, cursor_occurred_at, cursor_event_pk,
        checkpoint_json, backoff_until
      FROM event_hourly_aggregation_state WHERE site_pk = ?`,
    bindings: [sitePk],
    tag: "events.aggregation.state",
  });
}

function guard(state: StateRow, token: string): DatabaseStatement {
  return {
    sql: `SELECT CASE WHEN EXISTS (SELECT 1 FROM event_hourly_aggregation_state
        WHERE site_pk = ? AND claim_token = ? AND fact_revision = ? AND step = ? AND claim_hour = ?)
      THEN 1 ELSE json('stale_claim') END`,
    bindings: [
      state.site_pk,
      token,
      state.fact_revision,
      state.step,
      state.claim_hour,
    ],
    tag: "events.aggregation.guard",
  };
}

async function guarded(
  db: DatabaseRuntime,
  state: StateRow,
  token: string,
  statements: DatabaseStatement[],
): Promise<void> {
  try {
    await db.batch([guard(state, token), ...statements]);
  } catch (error) {
    // The guard raises "malformed JSON"; any other failure propagates.
    if (
      error instanceof Error &&
      /malformed JSON|stale_claim/i.test(error.message)
    )
      throw new StaleClaimError();
    throw error;
  }
}

/** Highest hour that is complete given the aggregation lag. */
function lastClosedHour(now: number, lagHours: number): number {
  return hourOf(now) - lagHours - 1;
}

async function initialize(ctx: StepContext): Promise<StepResult> {
  // Choose the first fact and initialize in one statement: a historical
  // repair (or normal insert) racing initialization must not be below an
  // incorrectly advanced watermark without a dirty marker.
  const result = await ctx.db.run({
    sql: `INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour)
      SELECT ?, CAST(occurred_at / ${HOUR_MS} AS INTEGER) - 1
      FROM events WHERE site_pk = ? ORDER BY occurred_at LIMIT 1
      ON CONFLICT(site_pk) DO NOTHING`,
    bindings: [ctx.sitePk, ctx.sitePk],
    tag: "events.aggregation.init",
  });
  return Number(result.meta?.changes ?? 0) > 0 ? "initialized" : "idle";
}

async function claim(ctx: StepContext, state: StateRow): Promise<StepResult> {
  const { db, sitePk, now } = ctx;
  const token = ctx.newToken?.() ?? crypto.randomUUID();
  const dirty = await readOne<{ h: number | null }>(db, {
    sql: "SELECT min(hour_bucket) AS h FROM event_dirty_hours WHERE site_pk = ?",
    bindings: [sitePk],
    tag: "events.aggregation.dirty",
  });
  let hour: number;
  let mode: "advance" | "repair";
  if (dirty?.h !== null && dirty?.h !== undefined) {
    hour = dirty.h;
    mode = "repair";
  } else {
    const watermark = state.aggregated_until_hour ?? -1;
    const target = watermark + 1;
    const limit = lastClosedHour(now, state.lag_hours);
    if (target > limit) return "idle";
    const next = await readOne<{ t: number | null }>(db, {
      sql: `SELECT occurred_at AS t FROM events WHERE site_pk = ? AND occurred_at >= ?
        ORDER BY occurred_at LIMIT 1`,
      bindings: [sitePk, target * HOUR_MS],
      tag: "events.aggregation.next_fact",
    });
    const nextHour =
      next?.t === null || next?.t === undefined ? null : hourOf(next.t);
    if (nextHour === null || nextHour > target) {
      // Skip empty hours in one statement that re-checks the skipped range;
      // a fact landing afterwards is below the watermark and marked dirty.
      const until = Math.min(nextHour === null ? limit : nextHour - 1, limit);
      const result = await db.run({
        sql: `UPDATE event_hourly_aggregation_state SET aggregated_until_hour = ?, last_served_at = ?
          WHERE site_pk = ? AND aggregated_until_hour IS ? AND claim_token IS NULL
            AND NOT EXISTS (SELECT 1 FROM events WHERE site_pk = ?
              AND occurred_at >= ? AND occurred_at < ?)`,
        bindings: [
          until,
          now,
          sitePk,
          state.aggregated_until_hour,
          sitePk,
          target * HOUR_MS,
          (until + 1) * HOUR_MS,
        ],
        tag: "events.aggregation.skip",
      });
      return Number(result.meta?.changes ?? 0) > 0 ? "skipped" : "stale";
    }
    hour = target;
    mode = "advance";
  }
  const result = await db.run({
    sql: `UPDATE event_hourly_aggregation_state SET claim_hour = ?, claim_mode = ?,
        claim_token = ?, lease_expires_at = ?, phase = 'compute', step = 0,
        cursor_occurred_at = NULL, cursor_event_pk = NULL, checkpoint_json = '{}',
        last_served_at = ?
      WHERE site_pk = ? AND claim_token IS NULL AND aggregated_until_hour IS ?`,
    bindings: [
      hour,
      mode,
      token,
      now + LEASE_MS,
      now,
      sitePk,
      state.aggregated_until_hour,
    ],
    tag: "events.aggregation.claim",
  });
  if (Number(result.meta?.changes ?? 0) === 0) return "stale";
  ctx.tokens.set(sitePk, token);
  return "claimed";
}

/** Take over an expired lease: new token, keep the still-valid progress. */
async function takeOver(ctx: StepContext, state: StateRow): Promise<boolean> {
  const token = ctx.newToken?.() ?? crypto.randomUUID();
  const result = await ctx.db.run({
    sql: `UPDATE event_hourly_aggregation_state SET claim_token = ?, lease_expires_at = ?
      WHERE site_pk = ? AND claim_token = ? AND lease_expires_at <= ?`,
    bindings: [
      token,
      ctx.now + LEASE_MS,
      ctx.sitePk,
      state.claim_token,
      ctx.now,
    ],
    tag: "events.aggregation.takeover",
  });
  if (Number(result.meta?.changes ?? 0) === 0) return false;
  ctx.tokens.set(ctx.sitePk, token);
  return true;
}

function stateUpdate(
  state: StateRow,
  token: string,
  now: number,
  patch: {
    phase: "compute" | "catalog" | "publish";
    checkpoint: string;
    cursor: [number, number] | null;
  },
): DatabaseStatement {
  return {
    sql: `UPDATE event_hourly_aggregation_state SET phase = ?, checkpoint_json = ?,
        cursor_occurred_at = ?, cursor_event_pk = ?, step = step + 1, lease_expires_at = ?,
        last_run_at = ?
      WHERE site_pk = ? AND claim_token = ? AND fact_revision = ? AND step = ?`,
    bindings: [
      patch.phase,
      patch.checkpoint,
      patch.cursor?.[0] ?? null,
      patch.cursor?.[1] ?? null,
      now + LEASE_MS,
      now,
      state.site_pk,
      token,
      state.fact_revision,
      state.step,
    ],
    tag: "events.aggregation.progress",
  };
}

async function compute(
  ctx: StepContext,
  state: StateRow,
  token: string,
): Promise<StepResult> {
  const { db, sitePk } = ctx;
  const hour = state.claim_hour!;
  const checkpoint =
    state.step === 0 && state.cursor_event_pk === null
      ? emptyCheckpoint()
      : parseCheckpoint(state.checkpoint_json);
  const after: [number, number] =
    state.cursor_occurred_at === null
      ? [hour * HOUR_MS - 1, 0]
      : [state.cursor_occurred_at, state.cursor_event_pk ?? 0];
  // Narrow metadata keyset first; full payloads only for the chosen rows.
  const meta = await db.all<{
    event_pk: number;
    occurred_at: number;
    node_count: number;
    payload_bytes: number;
  }>({
    sql: `SELECT event_pk, occurred_at, node_count, payload_bytes FROM events
      WHERE site_pk = ? AND occurred_at >= ? AND occurred_at < ?
        AND (occurred_at, event_pk) > (?, ?)
      ORDER BY occurred_at, event_pk LIMIT ?`,
    bindings: [
      sitePk,
      Math.max(hour * HOUR_MS, after[0]),
      (hour + 1) * HOUR_MS,
      after[0],
      after[1],
      AGGREGATION_LIMITS.sliceRows,
    ],
    tag: "events.aggregation.slice_meta",
  });
  const rows = meta.results ?? [];
  const chosen: typeof rows = [];
  let nodes = 0;
  let bytes = 0;
  for (const row of rows) {
    if (
      chosen.length > 0 &&
      (nodes + row.node_count > AGGREGATION_LIMITS.sliceNodes ||
        bytes + row.payload_bytes > AGGREGATION_LIMITS.sliceBytes)
    )
      break;
    chosen.push(row);
    nodes += row.node_count;
    bytes += row.payload_bytes;
  }
  // A single fact above the slice budget is counted without its payload.
  const oversized =
    chosen.length === 1 &&
    (chosen[0]!.node_count > AGGREGATION_LIMITS.sliceNodes ||
      chosen[0]!.payload_bytes > AGGREGATION_LIMITS.sliceBytes);
  let malformedPayloads = 0;
  if (chosen.length) {
    // Force the bounded rowid lookup: otherwise ORDER BY can make SQLite
    // choose the site/time index and scan every fact of this site.
    const facts = await db.all<{
      event_pk: number;
      event_name_id: number;
      properties_json: string | null;
    }>({
      sql: `SELECT event_pk, event_name_id, ${oversized ? "NULL" : "properties_json"} AS properties_json
        FROM events NOT INDEXED WHERE site_pk = ? AND event_pk IN (${chosen.map(() => "?").join(",")})
        ORDER BY occurred_at, event_pk`,
      bindings: [sitePk, ...chosen.map((row) => row.event_pk)],
      tag: "events.aggregation.slice_facts",
    });
    for (const fact of facts.results ?? []) {
      if (fact.properties_json === null) {
        addCountOnly(checkpoint, fact.event_name_id);
        continue;
      }
      let properties: unknown;
      try {
        properties = JSON.parse(fact.properties_json);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        malformedPayloads += 1;
        addCountOnly(checkpoint, fact.event_name_id);
        continue;
      }
      addEvent(checkpoint, fact.event_name_id, properties);
    }
  }
  const last = chosen[chosen.length - 1];
  const done =
    rows.length < AGGREGATION_LIMITS.sliceRows && chosen.length === rows.length;
  await guarded(db, state, token, [
    stateUpdate(state, token, ctx.now, {
      phase: done ? "catalog" : "compute",
      checkpoint: serializeCheckpoint(checkpoint),
      cursor: last
        ? [last.occurred_at, last.event_pk]
        : state.cursor_occurred_at === null
          ? null
          : after,
    }),
  ]);
  if (malformedPayloads > 0) {
    ctx.onMalformedPayloads?.({ hour, count: malformedPayloads });
  }
  return "computed";
}

/** The bounded final page is reusable only if every catalog mutation is a
 * no-op. Numeric/container definitions need no enum; an overflowed enum is
 * terminal. A complete enum must already contain every observed value. */
function catalogReuseProof(sitePk: number, page: CatalogCandidate[]) {
  const pending = `SELECT 1 FROM json_each(?) j
    LEFT JOIN event_property_paths p ON p.site_pk = ? AND p.path = json_extract(j.value, '$.path')
    LEFT JOIN event_property_definitions d ON d.site_pk = p.site_pk
      AND d.path_id = p.id AND d.event_name_id = json_extract(j.value, '$.nameId')
      AND d.value_type = json_extract(j.value, '$.type')
    WHERE d.path_id IS NULL OR (d.value_type IN (0,1,3) AND d.enum_state <> 2 AND (
      d.enum_state <> 1 OR json_extract(j.value, '$.overflow') = 1 OR EXISTS (
        SELECT 1 FROM json_each(j.value, '$.values') v WHERE NOT EXISTS (
          SELECT 1 FROM event_property_value_catalog c WHERE c.site_pk = d.site_pk
            AND c.event_name_id = d.event_name_id AND c.path_id = d.path_id
            AND c.value_type = d.value_type AND c.value_json = v.value
        )
      )
    ))`;
  const bindings = [JSON.stringify(page), sitePk];
  return {
    probe: {
      sql: `SELECT 1 AS pending WHERE EXISTS (${pending})`,
      bindings,
      tag: "events.aggregation.catalog_reuse_probe",
    },
    guard: {
      sql: `SELECT CASE WHEN EXISTS (${pending}) THEN json('stale_claim') ELSE 1 END`,
      bindings,
      tag: "events.aggregation.catalog_reuse_guard",
    },
  };
}

async function catalog(
  ctx: StepContext,
  state: StateRow,
  token: string,
): Promise<StepResult> {
  const { sitePk } = ctx;
  const checkpoint = parseCheckpoint(state.checkpoint_json);
  const candidates = catalogCandidates(checkpoint);
  const page = candidates.slice(
    checkpoint.catalogOffset,
    checkpoint.catalogOffset + AGGREGATION_LIMITS.catalogPerStep,
  );
  const finalPage = checkpoint.catalogOffset + page.length >= candidates.length;
  const inlineEligible =
    finalPage &&
    !checkpoint.countOverflow &&
    Object.keys(checkpoint.names).length <= INLINE_PUBLISH_LIMITS.names &&
    new TextEncoder().encode(state.checkpoint_json).byteLength <=
      INLINE_PUBLISH_LIMITS.bytes;
  // Large final pages with established definitions need no per-field writes.
  // Recheck in the publication transaction: a concurrent deletion/reset of
  // catalog data must not silently discard field discovery.
  if (inlineEligible && page.length > INLINE_PUBLISH_LIMITS.fields) {
    const proof = catalogReuseProof(sitePk, page);
    const pending = await ctx.db.all<{ pending: number }>(proof.probe);
    if ((pending.results ?? []).length === 0)
      return publish(ctx, state, token, checkpoint, [proof.guard]);
  }
  const statements: DatabaseStatement[] = [];
  for (const candidate of page) {
    statements.push(
      {
        sql: `INSERT INTO event_property_paths(site_pk, path) VALUES (?, ?)
          ON CONFLICT(site_pk, path) DO NOTHING`,
        bindings: [sitePk, candidate.path],
        tag: "events.aggregation.catalog_path",
      },
      {
        // Site-wide definition cap; existing definitions are untouched.
        sql: `INSERT INTO event_property_definitions(site_pk, event_name_id, path_id, value_type, discovered_at)
          SELECT ?, ?, p.id, ?, ? FROM event_property_paths p
          WHERE p.site_pk = ? AND p.path = ?
            AND (SELECT count(*) FROM event_property_definitions WHERE site_pk = ?) < ?
          ON CONFLICT(site_pk, event_name_id, path_id, value_type) DO NOTHING`,
        bindings: [
          sitePk,
          candidate.nameId,
          candidate.type,
          Math.floor(ctx.now / 1000),
          sitePk,
          candidate.path,
          sitePk,
          AGGREGATION_LIMITS.catalogPerSite,
        ],
        tag: "events.aggregation.catalog_definition",
      },
    );
    if (candidate.type <= 3 && candidate.type !== 2) {
      statements.push({
        sql: `INSERT INTO event_property_value_catalog(site_pk, event_name_id, path_id, value_type, value_json, discovered_at)
          SELECT d.site_pk, d.event_name_id, d.path_id, d.value_type, j.value, ?
          FROM event_property_definitions d
          JOIN event_property_paths p ON p.site_pk = d.site_pk AND p.id = d.path_id
          CROSS JOIN json_each(?) j
          WHERE d.site_pk = ? AND d.event_name_id = ? AND p.path = ? AND d.value_type = ?
            AND d.enum_state <> 2
            AND (SELECT count(*) FROM event_property_value_catalog c WHERE c.site_pk = d.site_pk
              AND c.event_name_id = d.event_name_id AND c.path_id = d.path_id
              AND c.value_type = d.value_type) + j.key < ?
          ON CONFLICT DO NOTHING`,
        bindings: [
          Math.floor(ctx.now / 1000),
          JSON.stringify(candidate.values),
          sitePk,
          candidate.nameId,
          candidate.path,
          candidate.type,
          AGGREGATION_LIMITS.valuesPerField,
        ],
        tag: "events.aggregation.catalog_values",
      });
      statements.push({
        // Overflow when the hour saw too many values, or a value could not be
        // stored because the per-field catalog is full.
        sql: `UPDATE event_property_definitions SET enum_state = CASE
            WHEN ? OR EXISTS (SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (
              SELECT 1 FROM event_property_value_catalog c WHERE c.site_pk = event_property_definitions.site_pk
                AND c.event_name_id = event_property_definitions.event_name_id
                AND c.path_id = event_property_definitions.path_id
                AND c.value_type = event_property_definitions.value_type
                AND c.value_json = j.value)) THEN 2
            ELSE max(enum_state, 1) END
          WHERE site_pk = ? AND event_name_id = ? AND value_type = ?
            AND path_id = (SELECT id FROM event_property_paths WHERE site_pk = ? AND path = ?)
            AND enum_state <> 2`,
        bindings: [
          candidate.overflow ? 1 : 0,
          JSON.stringify(candidate.values),
          sitePk,
          candidate.nameId,
          candidate.type,
          sitePk,
          candidate.path,
        ],
        tag: "events.aggregation.catalog_enum_state",
      });
    }
  }
  checkpoint.catalogOffset += page.length;
  const done = checkpoint.catalogOffset >= candidates.length;
  if (inlineEligible && page.length <= INLINE_PUBLISH_LIMITS.fields) {
    return publish(ctx, state, token, checkpoint, statements);
  }
  await guarded(ctx.db, state, token, [
    ...statements,
    stateUpdate(state, token, ctx.now, {
      phase: done ? "publish" : "catalog",
      checkpoint: JSON.stringify(checkpoint),
      cursor:
        state.cursor_occurred_at === null
          ? null
          : [state.cursor_occurred_at, state.cursor_event_pk ?? 0],
    }),
  ]);
  return "cataloged";
}

function rollupRows(checkpoint: HourCheckpoint) {
  return Object.entries(checkpoint.names).map(([name, entry]) => ({
    n: Number(name),
    c: entry.count,
    f: JSON.stringify(entry.fields),
    fc: entry.fieldsComplete ? 1 : 0,
    s: JSON.stringify(entry.numeric),
    cov: JSON.stringify({
      v: AGGREGATION_SCHEMA_VERSION,
      fingerprint: AGGREGATION_FINGERPRINT,
      fields: entry.fieldsComplete,
      numeric: entry.fieldsComplete,
    }),
  }));
}

async function publish(
  ctx: StepContext,
  state: StateRow,
  token: string,
  checkpoint = parseCheckpoint(state.checkpoint_json),
  catalogStatements: DatabaseStatement[] = [],
): Promise<StepResult> {
  const { sitePk, now } = ctx;
  const hour = state.claim_hour!;
  const rows = rollupRows(checkpoint);
  const statements: DatabaseStatement[] = [
    ...catalogStatements,
    {
      sql: "DELETE FROM event_hourly_rollups WHERE site_pk = ? AND hour_bucket = ?",
      bindings: [sitePk, hour],
      tag: "events.aggregation.publish_clear",
    },
    {
      sql: `INSERT INTO event_hourly_rollups(site_pk, event_name_id, hour_bucket, event_count,
          count_complete, field_stats_json, field_stats_complete, numeric_stats_json,
          coverage_json, input_cutoff_ms, aggregated_at, schema_version)
        SELECT ?, json_extract(j.value, '$.n'), ?, json_extract(j.value, '$.c'), 1,
          json_extract(j.value, '$.f'), json_extract(j.value, '$.fc'),
          json_extract(j.value, '$.s'), json_extract(j.value, '$.cov'), ?, ?, 4
        FROM json_each(?) j`,
      bindings: [
        sitePk,
        hour,
        now,
        Math.floor(now / 1000),
        JSON.stringify(rows),
      ],
      tag: "events.aggregation.publish_rows",
    },
  ];
  if (checkpoint.countOverflow) {
    // Untracked names: exact counts by an independent SQL aggregate.
    statements.push({
      sql: `INSERT INTO event_hourly_rollups(site_pk, event_name_id, hour_bucket, event_count,
          count_complete, field_stats_complete, coverage_json, input_cutoff_ms, aggregated_at, schema_version)
        SELECT site_pk, event_name_id, ?, count(*), 1, 0, ?, ?, ?, 4 FROM events
        WHERE site_pk = ? AND occurred_at >= ? AND occurred_at < ?
        GROUP BY event_name_id
        ON CONFLICT(site_pk, event_name_id, hour_bucket) DO NOTHING`,
      bindings: [
        hour,
        JSON.stringify({
          v: AGGREGATION_SCHEMA_VERSION,
          fingerprint: AGGREGATION_FINGERPRINT,
          fields: false,
          numeric: false,
        }),
        now,
        Math.floor(now / 1000),
        sitePk,
        hour * HOUR_MS,
        (hour + 1) * HOUR_MS,
      ],
      tag: "events.aggregation.publish_counts",
    });
  }
  if (state.claim_mode === "repair") {
    statements.push({
      sql: "DELETE FROM event_dirty_hours WHERE site_pk = ? AND hour_bucket = ?",
      bindings: [sitePk, hour],
      tag: "events.aggregation.publish_repair",
    });
  }
  // Atomically invalidate any already-sealed visit_hourly_rollups row for this
  // hour in the same guarded batch so Visit/team identity aggregation keeps an
  // independent invalidation signal even after event_dirty_hours is cleared.
  // Existing rows preserve visit metrics and overflow-ness via -ABS(schema_version)
  // (-1/-2/-3); previously-empty sealed hours receive a schema_version = 0 marker.
  // Decrementing negative input_cutoff_ms (-1, -2, -3, ...) gives each invalidation
  // a distinct generation so concurrent Visit snapshot writes cannot overwrite a
  // newer invalidation with a stale +2/+3 rollup.
  statements.push({
    sql: `INSERT INTO visit_hourly_rollups (
        site_id, site_pk, hour_bucket, input_cutoff_ms, schema_version
      )
      SELECT site_id, site_pk, ?, -1, ${ROLLUP_STALE_EVENT_SCHEMA_VERSION}
      FROM visit_hourly_aggregation_state
      WHERE site_pk = ? AND aggregated_until_hour >= ?
      ON CONFLICT(site_pk, hour_bucket) DO UPDATE SET
        schema_version = -ABS(visit_hourly_rollups.schema_version),
        input_cutoff_ms = CASE
          WHEN visit_hourly_rollups.input_cutoff_ms < 0
          THEN visit_hourly_rollups.input_cutoff_ms - 1
          ELSE -1
        END`,
    bindings: [hour, sitePk, hour],
    tag: "events.aggregation.invalidate_visit_rollup",
  });
  statements.push({
    sql: `UPDATE event_hourly_aggregation_state SET
        aggregated_until_hour = CASE WHEN claim_mode = 'advance' THEN claim_hour ELSE aggregated_until_hour END,
        claim_hour = NULL, claim_mode = NULL, claim_token = NULL, lease_expires_at = NULL,
        phase = NULL, step = 0, cursor_occurred_at = NULL, cursor_event_pk = NULL,
        checkpoint_json = '{}', last_success_at = ?, last_error = NULL, backoff_until = NULL
      WHERE site_pk = ? AND claim_token = ? AND fact_revision = ? AND step = ?
        AND (claim_mode = 'repair' OR aggregated_until_hour IS claim_hour - 1)`,
    bindings: [now, sitePk, token, state.fact_revision, state.step],
    tag: "events.aggregation.publish_state",
  });
  await guarded(ctx.db, state, token, statements);
  ctx.tokens.delete(sitePk);
  return "published";
}

/** Run one bounded aggregation step for a site. */
export async function runAggregationStep(
  ctx: StepContext,
): Promise<StepResult> {
  try {
    const state = await readState(ctx.db, ctx.sitePk);
    if (!state) return await initialize(ctx);
    if (state.backoff_until !== null && state.backoff_until > ctx.now)
      return "idle";
    if (state.claim_token === null) return await claim(ctx, state);
    let token = ctx.tokens.get(ctx.sitePk);
    if (token !== state.claim_token) {
      if ((state.lease_expires_at ?? 0) > ctx.now) return "idle";
      if (!(await takeOver(ctx, state))) return "stale";
      token = ctx.tokens.get(ctx.sitePk)!;
    }
    if (state.phase === "compute") return await compute(ctx, state, token);
    if (state.phase === "catalog") return await catalog(ctx, state, token);
    return await publish(ctx, state, token);
  } catch (error) {
    if (error instanceof StaleClaimError) return "stale";
    throw error;
  }
}

/** Record a failure with bounded cross-tick exponential backoff; the claim is kept. */
export async function recordAggregationFailure(
  database: DatabaseRuntime,
  sitePk: number,
  now: number,
  error: unknown,
): Promise<void> {
  const message = String(error instanceof Error ? error.message : error).slice(
    0,
    400,
  );
  await database.run({
    sql: `INSERT INTO event_hourly_aggregation_state(site_pk, last_run_at, last_error, backoff_until)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(site_pk) DO UPDATE SET
        backoff_until = excluded.last_run_at + CASE
          WHEN event_hourly_aggregation_state.last_error IS NOT NULL
            AND event_hourly_aggregation_state.backoff_until IS NOT NULL
            AND event_hourly_aggregation_state.last_run_at IS NOT NULL
            AND event_hourly_aggregation_state.backoff_until > event_hourly_aggregation_state.last_run_at
          THEN min(?, max(?, (event_hourly_aggregation_state.backoff_until - event_hourly_aggregation_state.last_run_at) * 2))
          ELSE ?
        END,
        last_run_at = excluded.last_run_at,
        last_error = excluded.last_error`,
    bindings: [
      sitePk,
      now,
      message,
      now + INITIAL_BACKOFF_MS,
      MAX_BACKOFF_MS,
      INITIAL_BACKOFF_MS,
      INITIAL_BACKOFF_MS,
    ],
    tag: "events.aggregation.failure",
  });
}
