import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";

import {
  LEGACY_EVENT_FENCE_TRIGGERS,
  LEGACY_FENCED_TABLES,
  LEGACY_ONLY_FACTS,
  runLegacyCatchUp,
  runLegacyRepair,
  runLegacyVerification,
} from "./legacy-recovery";

export { LEGACY_EVENT_FENCE_TRIGGERS } from "./legacy-recovery";

/**
 * Post-deploy removal of the pre-M3 custom event tables, run by the M3 Worker
 * on every scheduled tick (an install channel only applies migrations before
 * deploy, so the drop cannot live in a migration).
 *
 * Dropping is the point of no return: afterwards neither a rollback to the old
 * Worker nor the controlled unfence recovery is possible. A Worker cannot ask
 * the platform which versions are still live, so the drop requires positive
 * evidence instead of a fixed delay after the migration:
 *
 * 1. 0059 is recorded, the upgrade state is "fenced" (no recovery pending)
 *    and every fence trigger exists, so no legacy writer can add facts;
 * 2. the M3 Worker itself observed an unbroken chain of scheduled ticks
 *    (no gap above MAX_TICK_GAP_MS) spanning at least RUNTIME_STABLE_MS. A
 *    version that keeps receiving every cron invocation for a day is strong
 *    (not absolute) evidence that no older version still serves scheduled
 *    work; any gap restarts the window;
 * 3. no maintainer hold is set (`tsx scripts/db.ts --action events:hold`);
 * 4. every legacy event and name has an M3 copy.
 *
 * Any failed condition keeps the tables. The final proof and drop share one
 * transaction so a concurrent hold, unfence or missing copy cannot race it.
 */

export const EVENT_M3_MIGRATION = "0059_event_m3_foundation.sql";

/** Child-first order: dropping a parent first would cascade row by row. */
export const LEGACY_EVENT_TABLES = [
  "custom_event_json_values",
  "custom_event_json_nodes",
  "custom_events",
  "custom_event_json_keys",
  "custom_event_json_paths",
  "custom_event_names",
] as const;

export const UPGRADE_TABLES = [
  "event_m3_upgrade_state",
  "event_m3_upgrade_guard",
] as const;

/** Production cron interval is 30 minutes; gaps over 45 minutes reset proof. */
export const MAX_TICK_GAP_MS = 45 * 60 * 1000;
/** Ticks closer than this (retries, manual triggers) count once. */
export const MIN_TICK_SPACING_MS = 10 * 60 * 1000;
export const RUNTIME_STABLE_MS = 24 * 60 * 60 * 1000;

export function legacyCleanupStatements(): DatabaseStatement[] {
  return [
    ...LEGACY_EVENT_FENCE_TRIGGERS.map((name) => ({
      sql: `DROP TRIGGER IF EXISTS ${name}`,
      tag: "events.legacy_cleanup.drop_trigger",
    })),
    ...[...LEGACY_EVENT_TABLES, ...UPGRADE_TABLES].map((name) => ({
      sql: `DROP TABLE IF EXISTS ${name}`,
      tag: "events.legacy_cleanup.drop_table",
    })),
  ];
}

export type LegacyCleanupOutcome =
  | { status: "absent" }
  | { status: "waiting"; reason: LegacyCleanupWaitReason; detail?: number }
  | { status: "blocked"; reason: LegacyCleanupBlockReason; detail?: number }
  | { status: "recovered"; copied: number }
  | { status: "repairing"; copied: number; pending: boolean }
  | { status: "verifying"; pending: boolean }
  | { status: "dropped"; tables: number };

export type LegacyCleanupWaitReason =
  "runtime_observation_window" | "operator_hold";
export type LegacyCleanupBlockReason =
  | "migration_not_recorded"
  | "upgrade_state_missing"
  | "fence_missing"
  | "legacy_facts_not_copied"
  | "cleanup_precondition_changed"
  | "catch_up_volume_exceeded"
  | "legacy_fact_conflict";

interface UpgradeState {
  phase: "fenced" | "unfenced";
  runtime_first_seen_at: number | null;
  runtime_last_seen_at: number | null;
  runtime_ticks: number;
  cleanup_hold: number;
  verification_cursor: number | null;
}

async function readState(db: DatabaseRuntime): Promise<UpgradeState | null> {
  return db.first<UpgradeState>({
    sql: `SELECT phase, runtime_first_seen_at, runtime_last_seen_at, runtime_ticks, cleanup_hold, verification_cursor
      FROM event_m3_upgrade_state WHERE id = 1`,
    tag: "events.legacy_cleanup.state",
  });
}

/** Extends the tick chain, or restarts it after a gap. */
async function recordTick(db: DatabaseRuntime, now: number): Promise<void> {
  await db.run({
    sql: `UPDATE event_m3_upgrade_state SET
        runtime_first_seen_at = CASE WHEN runtime_last_seen_at IS NULL OR ?1 - runtime_last_seen_at > ?2
          THEN ?1 ELSE runtime_first_seen_at END,
        runtime_ticks = CASE WHEN runtime_last_seen_at IS NULL OR ?1 - runtime_last_seen_at > ?2
          THEN 1 ELSE runtime_ticks + 1 END,
        runtime_last_seen_at = ?1
      WHERE id = 1 AND phase = 'fenced'
        AND (runtime_last_seen_at IS NULL OR ?1 - runtime_last_seen_at >= ?3)`,
    bindings: [now, MAX_TICK_GAP_MS, MIN_TICK_SPACING_MS],
    tag: "events.legacy_cleanup.tick",
  });
}

/**
 * Converges the legacy event tables for this tick. Idempotent: a database
 * without legacy tables (fresh install, earlier cleanup) is "absent".
 */
export async function runLegacyEventCleanup(
  db: DatabaseRuntime,
  now: number,
): Promise<LegacyCleanupOutcome> {
  const objects = [
    ...LEGACY_EVENT_TABLES,
    ...UPGRADE_TABLES,
    ...LEGACY_EVENT_FENCE_TRIGGERS,
  ];
  const present = await db.all<{ name: string }>({
    sql: `SELECT name FROM sqlite_schema
      WHERE type IN ('table', 'trigger') AND name IN (${objects.map(() => "?").join(",")})`,
    bindings: objects,
    tag: "events.legacy_cleanup.inspect",
  });
  const names = new Set((present.results ?? []).map((row) => row.name));
  const tables = LEGACY_EVENT_TABLES.filter((table) => names.has(table));
  if (!tables.length) {
    if (objects.some((name) => names.has(name)))
      await db.batch(legacyCleanupStatements());
    return { status: "absent" };
  }

  const migration = await db.first<{ name: string }>({
    sql: "SELECT name FROM d1_migrations WHERE name = ?",
    bindings: [EVENT_M3_MIGRATION],
    tag: "events.legacy_cleanup.migration",
  });
  if (!migration)
    return { status: "blocked", reason: "migration_not_recorded" };
  if (
    !names.has("event_m3_upgrade_state") ||
    !names.has("event_m3_upgrade_guard")
  )
    return { status: "blocked", reason: "upgrade_state_missing" };
  let state = await readState(db);
  if (!state) return { status: "blocked", reason: "upgrade_state_missing" };

  if (state.phase === "unfenced") {
    const outcome = await runLegacyCatchUp(db, now);
    return outcome.status === "caught_up"
      ? { status: "recovered", copied: outcome.copied }
      : outcome;
  }

  const fenced = LEGACY_FENCED_TABLES.every(
    (table) =>
      names.has(table) &&
      names.has(`event_m3_fence_${table}_insert`) &&
      names.has(`event_m3_fence_${table}_update`),
  );
  if (!fenced) return { status: "blocked", reason: "fence_missing" };

  // Probe on entry to the observation window. A normal atomic migration
  // need not scan all historical facts every half-hour. A successful repair
  // resets the window, so the next scheduled run probes again.
  if (
    state.runtime_first_seen_at === null &&
    state.verification_cursor === null
  ) {
    const missing = await db.first<{ pending: number }>({
      sql: `SELECT 1 AS pending WHERE ${LEGACY_ONLY_FACTS}`,
      tag: "events.legacy_repair.pending",
    });
    if (missing) {
      const result = await runLegacyRepair(db);
      return { status: "repairing", ...result };
    }
  }

  // At the start of exceptional verification, the repair batch itself
  // determines whether missing facts remain. Don't repeat its history scan
  // with a separate EXISTS probe on every repair tick.
  if (state.verification_cursor === 0) {
    const result = await runLegacyRepair(db);
    if (result.copied > 0 || result.pending)
      return { status: "repairing", ...result };
  }

  if (state.verification_cursor !== null) {
    const verification = await runLegacyVerification(db);
    if (verification.status === "conflict")
      return { status: "blocked", reason: "legacy_fact_conflict" };
    return { status: "verifying", pending: verification.pending };
  }

  await recordTick(db, now);
  state = (await readState(db)) ?? state;
  if (state.cleanup_hold === 1)
    return { status: "waiting", reason: "operator_hold" };
  const observed =
    state.runtime_first_seen_at === null || state.runtime_last_seen_at === null
      ? 0
      : state.runtime_last_seen_at - state.runtime_first_seen_at;
  if (observed < RUNTIME_STABLE_MS)
    return {
      status: "waiting",
      reason: "runtime_observation_window",
      detail: observed,
    };

  // Recheck all mutable conditions under the same transaction as the DROP.
  // The named CHECK failures abort the entire D1 batch, including every DROP.
  // Avoid a duplicate unbounded history scan outside the transaction.
  const fences = LEGACY_EVENT_FENCE_TRIGGERS;
  try {
    await db.batch([
      {
        sql: `INSERT INTO event_m3_upgrade_guard (code)
          SELECT 'event_m3_cleanup_precondition_changed'
          WHERE NOT EXISTS (
            SELECT 1 FROM d1_migrations WHERE name = ?1
          ) OR NOT EXISTS (
            SELECT 1 FROM event_m3_upgrade_state WHERE id = 1
              AND phase = 'fenced' AND cleanup_hold = 0 AND verification_cursor IS NULL
              AND runtime_last_seen_at BETWEEN ?2 - ?3 AND ?2
              AND runtime_last_seen_at - runtime_first_seen_at >= ?4
          ) OR (SELECT count(*) FROM sqlite_schema
            WHERE type = 'trigger' AND name IN (${fences.map(() => "?").join(",")})) <> ?
          OR (SELECT count(*) FROM sqlite_schema
            WHERE type = 'table' AND name IN (${LEGACY_EVENT_TABLES.map(() => "?").join(",")})) <> ?`,
        bindings: [
          EVENT_M3_MIGRATION,
          now,
          MAX_TICK_GAP_MS,
          RUNTIME_STABLE_MS,
          ...fences,
          fences.length,
          ...LEGACY_EVENT_TABLES,
          LEGACY_EVENT_TABLES.length,
        ],
        tag: "events.legacy_cleanup.guard",
      },
      {
        sql: `INSERT INTO event_m3_upgrade_guard (code)
          SELECT 'event_m3_cleanup_incomplete' WHERE ${LEGACY_ONLY_FACTS}`,
        tag: "events.legacy_cleanup.verify_copy",
      },
      ...legacyCleanupStatements(),
    ]);
  } catch (error) {
    const message = String(error);
    if (message.includes("event_m3_cleanup_precondition_changed"))
      return { status: "blocked", reason: "cleanup_precondition_changed" };
    if (message.includes("event_m3_cleanup_incomplete")) {
      // The DROP transaction rolled back. Repair only through the fenced
      // batch guard, never by weakening the final completeness check.
      const result = await runLegacyRepair(db);
      return { status: "repairing", ...result };
    }
    throw error;
  }
  return { status: "dropped", tables: tables.length };
}
