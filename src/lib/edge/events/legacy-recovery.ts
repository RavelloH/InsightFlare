import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";

import {
  LEGACY_COPY_CHUNK_ROWS,
  LEGACY_MIGRATION_COPY_CHUNKS,
  legacyCatchUpCopyStatement,
  legacyMissingSelection,
  legacyRepairConflictExists,
} from "./legacy-copy-sql";

/**
 * Controlled recovery for the window between migration 0059 (copy + fence)
 * and a successful deploy of the M3 Worker.
 *
 * If the new Worker cannot be deployed, the old Worker cannot write custom
 * events (fenced) and its mixed WAL batches stay pending. The preferred fix is
 * to deploy the M3 Worker. When that is impossible, a maintainer can lift the
 * fence (`tsx scripts/db.ts --action events:unfence`) so the old Worker resumes
 * writing the legacy tables. Unfencing is refused, atomically, unless M3 has
 * produced no independent fact: every M3 event and ordinary name must still
 * be a copy of a legacy row. After the first M3-only fact exists the upgrade
 * is forward-only.
 *
 * Once the M3 Worker runs, its scheduled tick sees phase "unfenced" and, in
 * one D1 transaction, re-creates the fence, copies legacy names and every
 * legacy event without an M3 fact (same pure SQL rebuild as 0059), marks
 * already aggregated hours dirty, validates completeness and returns to phase
 * "fenced". Events replayed by both Workers are copied once (by event id).
 */

export const LEGACY_FENCED_TABLES = [
  "custom_event_names",
  "custom_event_json_keys",
  "custom_event_json_paths",
  "custom_events",
  "custom_event_json_nodes",
  "custom_event_json_values",
] as const;

export const LEGACY_EVENT_FENCE_TRIGGERS = LEGACY_FENCED_TABLES.flatMap(
  (table) => [
    `event_m3_fence_${table}_insert`,
    `event_m3_fence_${table}_update`,
  ],
);

/** Fence DDL, identical to migration 0059 apart from IF NOT EXISTS. */
export function legacyFenceStatements(): string[] {
  return LEGACY_FENCED_TABLES.flatMap((table) =>
    (["insert", "update"] as const).map(
      (operation) =>
        `CREATE TRIGGER IF NOT EXISTS event_m3_fence_${table}_${operation} BEFORE ${operation.toUpperCase()} ON ${table}
BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END`,
    ),
  );
}

/** M3 rows that are not copies of a legacy row (independent M3 facts). */
const M3_ONLY_FACTS = `EXISTS (SELECT 1 FROM events e WHERE NOT EXISTS (
    SELECT 1 FROM custom_events c WHERE c.event_id = e.event_id AND c.site_pk = e.site_pk))
  OR EXISTS (SELECT 1 FROM event_names n WHERE n.id > 0 AND NOT EXISTS (
    SELECT 1 FROM custom_event_names o WHERE o.site_pk = n.site_pk AND o.name = n.name))`;

/** Legacy rows without an M3 copy. */
export const LEGACY_ONLY_FACTS = `EXISTS (SELECT 1 FROM custom_events c WHERE NOT EXISTS (
    SELECT 1 FROM events x WHERE x.site_pk = c.site_pk AND x.event_id = c.event_id))
  OR EXISTS (SELECT 1 FROM custom_event_names o WHERE NOT EXISTS (
    SELECT 1 FROM event_names n WHERE n.owner_scope = o.site_pk AND n.name = o.name))`;

/**
 * Pure SQL run by a maintainer as one atomic D1 query. A failed proof aborts
 * with a named CHECK constraint before the fence is touched.
 */
export function legacyUnfenceStatements(): string[] {
  return [
    `INSERT INTO event_m3_upgrade_guard (code)
  SELECT 'event_m3_unfence_requires_fenced_phase'
  WHERE NOT EXISTS (SELECT 1 FROM event_m3_upgrade_state WHERE id = 1 AND phase = 'fenced')`,
    `INSERT INTO event_m3_upgrade_guard (code)
  SELECT 'event_m3_unfence_refused_m3_only_facts' WHERE ${M3_ONLY_FACTS}`,
    `UPDATE event_m3_upgrade_state SET phase = 'unfenced', phase_changed_at = unixepoch() * 1000,
  runtime_first_seen_at = NULL, runtime_last_seen_at = NULL, runtime_ticks = 0,
  verification_cursor = 0,
  recoveries = recoveries + 1 WHERE id = 1`,
    ...LEGACY_EVENT_FENCE_TRIGGERS.map(
      (name) => `DROP TRIGGER IF EXISTS ${name}`,
    ),
  ];
}

/** Single-command form for `wrangler d1 execute --command`. */
export function legacyUnfenceSql(): string {
  return `${legacyUnfenceStatements().join(";\n")};`;
}

export type LegacyCatchUpOutcome =
  | { status: "caught_up"; copied: number }
  | { status: "blocked"; reason: "catch_up_volume_exceeded"; detail: number };

const HOUR_MS = 3_600_000;
const MISSING = `NOT EXISTS (SELECT 1 FROM events x WHERE x.site_pk = c.site_pk AND x.event_id = c.event_id)`;

/**
 * Re-fence and copy every legacy-only fact in one transaction. Throws (the
 * whole batch rolls back, state stays "unfenced") if any legacy tree is
 * invalid or the copy is incomplete; the next tick retries.
 */
export async function runLegacyCatchUp(
  db: DatabaseRuntime,
  now: number,
): Promise<LegacyCatchUpOutcome> {
  const pending = await db.first<{ pending: number }>({
    sql: `SELECT count(*) AS pending FROM custom_events c WHERE ${MISSING}`,
    tag: "events.legacy_recovery.pending",
  });
  const count = Number(pending?.pending ?? 0);
  // One spare chunk absorbs legacy writes racing with this read; anything
  // else fails the completeness guard and is retried.
  const chunks = Math.ceil(count / LEGACY_COPY_CHUNK_ROWS) + 1;
  if (chunks > LEGACY_MIGRATION_COPY_CHUNKS)
    return {
      status: "blocked",
      reason: "catch_up_volume_exceeded",
      detail: count,
    };
  const statements: DatabaseStatement[] = [
    ...legacyFenceStatements().map((sql) => ({
      sql,
      tag: "events.legacy_recovery.fence",
    })),
    {
      sql: `INSERT INTO event_names (site_pk, name, created_at)
        SELECT o.site_pk, o.name, o.created_at FROM custom_event_names o
        WHERE NOT EXISTS (SELECT 1 FROM event_names n WHERE n.owner_scope = o.site_pk AND n.name = o.name)
        ORDER BY o.id`,
      tag: "events.legacy_recovery.names",
    },
    {
      sql: `INSERT INTO event_dirty_hours (site_pk, hour_bucket)
        SELECT DISTINCT c.site_pk, c.occurred_at / ${HOUR_MS} FROM custom_events c
        JOIN event_hourly_aggregation_state s ON s.site_pk = c.site_pk
        WHERE s.aggregated_until_hour >= c.occurred_at / ${HOUR_MS} AND ${MISSING}
        ON CONFLICT (site_pk, hour_bucket) DO NOTHING`,
      tag: "events.legacy_recovery.dirty",
    },
    {
      sql: `UPDATE event_hourly_aggregation_state SET fact_revision = fact_revision + 1, step = 0,
        cursor_occurred_at = NULL, cursor_event_pk = NULL, checkpoint_json = '{}', phase = 'compute'
        WHERE claim_token IS NOT NULL AND EXISTS (SELECT 1 FROM custom_events c
          WHERE c.site_pk = event_hourly_aggregation_state.site_pk
            AND c.occurred_at / ${HOUR_MS} = claim_hour AND ${MISSING})`,
      tag: "events.legacy_recovery.invalidate_claim",
    },
    ...Array.from({ length: chunks }, () => ({
      sql: legacyCatchUpCopyStatement(),
      tag: "events.legacy_recovery.copy",
    })),
    {
      sql: `INSERT INTO event_m3_upgrade_guard (code)
        SELECT 'event_m3_catch_up_incomplete' WHERE ${LEGACY_ONLY_FACTS}`,
      tag: "events.legacy_recovery.verify",
    },
    {
      sql: `UPDATE event_m3_upgrade_state SET phase = 'fenced', phase_changed_at = ?,
        runtime_first_seen_at = NULL, runtime_last_seen_at = NULL, runtime_ticks = 0,
        verification_cursor = 0
        WHERE id = 1 AND phase = 'unfenced'`,
      bindings: [now],
      tag: "events.legacy_recovery.state",
    },
  ];
  await db.batch(statements);
  return { status: "caught_up", copied: count };
}

/** Bounded repair for a fully installed, fenced M3 schema. */
export const LEGACY_REPAIR_ROWS = 200;

export function legacyRepairStatements(
  limit = LEGACY_REPAIR_ROWS,
): DatabaseStatement[] {
  // Snapshot limit + 1 missing keys once inside the transaction. The extra
  // key proves whether more work remains. The scratch list is cleared before
  // commit, so no persisted copy cursor or scratch state is needed to resume.
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > LEGACY_COPY_CHUNK_ROWS
  )
    throw new Error("Invalid legacy repair limit");
  const selection = legacyMissingSelection(limit + 1);
  const chosen = `SELECT c.* FROM json_each(
    (SELECT repair_batch_json FROM event_m3_upgrade_state WHERE id=1)
  ) j CROSS JOIN custom_events c
    WHERE j.key < ${limit} AND c.event_pk = j.value`;
  const fences = LEGACY_EVENT_FENCE_TRIGGERS.map(
    (name) => "'" + name + "'",
  ).join(",");
  const tables = LEGACY_FENCED_TABLES.map((name) => "'" + name + "'").join(",");
  return [
    {
      sql: `INSERT INTO event_m3_upgrade_guard(code)
        SELECT 'event_m3_cleanup_precondition_changed'
        WHERE NOT EXISTS (SELECT 1 FROM d1_migrations WHERE name='0059_event_m3_foundation.sql')
          OR NOT EXISTS (SELECT 1 FROM event_m3_upgrade_state WHERE id=1 AND phase='fenced')
          OR (SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND name IN (${fences})) <> ${LEGACY_EVENT_FENCE_TRIGGERS.length}
          OR (SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN (${tables})) <> ${LEGACY_FENCED_TABLES.length}`,
      tag: "events.legacy_repair.guard",
    },
    {
      sql: `UPDATE event_m3_upgrade_state SET repair_batch_json=(
        SELECT json_group_array(event_pk) FROM (${selection})
      ) WHERE id=1`,
      tag: "events.legacy_repair.select",
    },
    {
      sql: `UPDATE event_m3_upgrade_state SET runtime_first_seen_at=NULL,
        runtime_last_seen_at=NULL,runtime_ticks=0,verification_cursor=0
        WHERE id=1 AND (json_array_length(repair_batch_json)>0
          OR EXISTS(SELECT 1 FROM custom_event_names o WHERE NOT EXISTS (
            SELECT 1 FROM event_names n WHERE n.owner_scope=o.site_pk AND n.name=o.name)))`,
      tag: "events.legacy_repair.reset_observation",
    },
    {
      sql: `WITH chosen AS MATERIALIZED (${chosen}),
        missing_names AS MATERIALIZED (
          SELECT o.id FROM custom_event_names o WHERE NOT EXISTS (
            SELECT 1 FROM event_names n WHERE n.owner_scope=o.site_pk AND n.name=o.name)
          ORDER BY o.id LIMIT ${limit}
        )
        INSERT INTO event_names(site_pk,name,created_at)
        SELECT o.site_pk,o.name,o.created_at FROM custom_event_names o
        WHERE o.id IN (SELECT event_name_id FROM chosen UNION SELECT id FROM missing_names)
          AND NOT EXISTS (SELECT 1 FROM event_names n WHERE n.owner_scope=o.site_pk AND n.name=o.name)
        ORDER BY o.id`,
      tag: "events.legacy_repair.names",
    },
    {
      sql: `WITH chosen AS MATERIALIZED (${chosen})
        INSERT INTO event_dirty_hours(site_pk,hour_bucket)
        SELECT DISTINCT c.site_pk,c.occurred_at / ${HOUR_MS}
        FROM chosen c JOIN event_hourly_aggregation_state s ON s.site_pk=c.site_pk
        WHERE s.aggregated_until_hour>=c.occurred_at / ${HOUR_MS}
        ON CONFLICT(site_pk,hour_bucket) DO NOTHING`,
      tag: "events.legacy_repair.dirty",
    },
    {
      sql: `WITH chosen AS MATERIALIZED (${chosen})
        UPDATE event_hourly_aggregation_state SET fact_revision=fact_revision+1,step=0,
          cursor_occurred_at=NULL,cursor_event_pk=NULL,checkpoint_json='{}',phase='compute'
        WHERE claim_token IS NOT NULL AND EXISTS (
          SELECT 1 FROM chosen c WHERE c.site_pk=event_hourly_aggregation_state.site_pk
            AND c.occurred_at / ${HOUR_MS}=claim_hour)`,
      tag: "events.legacy_repair.invalidate_claim",
    },
    {
      sql: legacyCatchUpCopyStatement(chosen),
      tag: "events.legacy_repair.copy",
    },
    {
      sql: `SELECT changes() AS copied,
        (SELECT json_array_length(repair_batch_json) > ${limit}
          FROM event_m3_upgrade_state WHERE id=1) AS pending_events,
        EXISTS(SELECT 1 FROM custom_event_names o WHERE NOT EXISTS (
          SELECT 1 FROM event_names n WHERE n.owner_scope=o.site_pk AND n.name=o.name)) AS pending_names`,
      tag: "events.legacy_repair.result",
    },
    {
      sql: "UPDATE event_m3_upgrade_state SET repair_batch_json=NULL WHERE id=1",
      tag: "events.legacy_repair.clear_selection",
    },
  ];
}

export async function runLegacyRepair(
  db: DatabaseRuntime,
  limit = LEGACY_REPAIR_ROWS,
) {
  const results = await db.batch(legacyRepairStatements(limit));
  const summary = results.at(-2)?.results?.[0] as
    | { copied: number; pending_events: number; pending_names: number }
    | undefined;
  if (!summary || !Number.isSafeInteger(summary.copied))
    throw new Error("Missing legacy repair result");
  return {
    copied: summary.copied,
    pending: Boolean(summary.pending_events || summary.pending_names),
  };
}

/** Verification progress is cleanup-only, not a copy cursor or a business
 * read/write dependency. Under the fence, old events are immutable except
 * for deletions, and normal M3 ingestion never updates existing facts. */
export function legacyVerificationStatements(): DatabaseStatement[] {
  const chosen = `SELECT c.* FROM custom_events c
    WHERE c.event_pk > (SELECT verification_cursor FROM event_m3_upgrade_state WHERE id=1)
    ORDER BY c.event_pk LIMIT ${LEGACY_REPAIR_ROWS}`;
  const guard = legacyRepairStatements(1)[0]!;
  return [
    guard,
    {
      sql: `INSERT INTO event_m3_upgrade_guard(code)
          SELECT 'event_m3_repair_conflict' WHERE EXISTS (${legacyRepairConflictExists(chosen)})`,
      tag: "events.legacy_repair.verify_semantics",
    },
    {
      sql: `WITH chosen AS MATERIALIZED (${chosen})
          UPDATE event_m3_upgrade_state SET verification_cursor =
            (SELECT CASE WHEN count(*) < ${LEGACY_REPAIR_ROWS} THEN NULL ELSE max(event_pk) END FROM chosen)
          WHERE id=1 AND verification_cursor IS NOT NULL`,
      tag: "events.legacy_repair.verify_advance",
    },
    {
      sql: "SELECT verification_cursor AS cursor FROM event_m3_upgrade_state WHERE id=1",
      tag: "events.legacy_repair.verify_result",
    },
  ];
}

export async function runLegacyVerification(db: DatabaseRuntime) {
  try {
    const result = await db.batch(legacyVerificationStatements());
    const row = result.at(-1)?.results?.[0] as
      { cursor: number | null } | undefined;
    if (!row) throw new Error("Missing legacy verification result");
    return { status: "verified" as const, pending: row.cursor !== null };
  } catch (error) {
    if (String(error).includes("event_m3_repair_conflict"))
      return { status: "conflict" as const };
    throw error;
  }
}
