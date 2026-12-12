import type { DatabaseRuntime, DatabaseStatement } from "@/lib/db";

/**
 * Post-deploy removal of the pre-M3 custom event tables.
 *
 * Migration 0052 copies legacy facts into `events` and fences legacy writes in
 * one atomic migration, but the drop must not run before the new Worker is
 * live: an old reader would otherwise hit missing tables. The cleanup is
 * therefore executed by the new Worker itself (its scheduled tick proves the
 * new code is deployed) and only after every precondition below holds.
 */

export const EVENT_M3_MIGRATION = "0052_event_m3_foundation.sql";

/** Child-first order: dropping a parent first would cascade row by row. */
export const LEGACY_EVENT_TABLES = [
  "custom_event_json_values",
  "custom_event_json_nodes",
  "custom_events",
  "custom_event_json_keys",
  "custom_event_json_paths",
  "custom_event_names",
] as const;

const FENCED_TABLES = [
  "custom_event_names",
  "custom_event_json_keys",
  "custom_event_json_paths",
  "custom_events",
  "custom_event_json_nodes",
  "custom_event_json_values",
] as const;

export const LEGACY_EVENT_FENCE_TRIGGERS = FENCED_TABLES.flatMap((table) => [
  `event_m3_fence_${table}_insert`,
  `event_m3_fence_${table}_update`,
]);

/** Minimum time between the copy migration and the drop, for in-flight old readers. */
export const LEGACY_CLEANUP_MIN_AGE_MS = 60 * 60 * 1000;

export function legacyCleanupStatements(): DatabaseStatement[] {
  return [
    ...LEGACY_EVENT_FENCE_TRIGGERS.map((name) => ({
      sql: `DROP TRIGGER IF EXISTS ${name}`,
      tag: "events.legacy_cleanup.drop_trigger",
    })),
    ...LEGACY_EVENT_TABLES.map((name) => ({
      sql: `DROP TABLE IF EXISTS ${name}`,
      tag: "events.legacy_cleanup.drop_table",
    })),
  ];
}

export type LegacyCleanupOutcome =
  | { status: "absent" }
  | { status: "waiting"; reason: LegacyCleanupWaitReason }
  | { status: "blocked"; reason: LegacyCleanupBlockReason; detail?: number }
  | { status: "dropped"; tables: number };

export type LegacyCleanupWaitReason = "migration_too_recent";
export type LegacyCleanupBlockReason =
  "migration_not_recorded" | "fence_missing" | "legacy_facts_not_copied";

function parseAppliedAt(value: unknown): number | null {
  if (typeof value !== "string" || !value) return null;
  // D1 stores CURRENT_TIMESTAMP as UTC "YYYY-MM-DD HH:MM:SS".
  const parsed = Date.parse(`${value.replace(" ", "T")}Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Drops the legacy tables once the M3 copy is proven complete. Idempotent: a
 * database without legacy tables (fresh install, earlier cleanup) is "absent".
 */
export async function runLegacyEventCleanup(
  db: DatabaseRuntime,
  now: number,
): Promise<LegacyCleanupOutcome> {
  const present = await db.all<{ name: string }>({
    sql: `SELECT name FROM sqlite_schema
      WHERE (type = 'table' AND name IN (${LEGACY_EVENT_TABLES.map(() => "?").join(",")}))
        OR (type = 'trigger' AND name IN (${LEGACY_EVENT_FENCE_TRIGGERS.map(() => "?").join(",")}))`,
    bindings: [...LEGACY_EVENT_TABLES, ...LEGACY_EVENT_FENCE_TRIGGERS],
    tag: "events.legacy_cleanup.inspect",
  });
  const names = new Set((present.results ?? []).map((row) => row.name));
  const tables = LEGACY_EVENT_TABLES.filter((table) => names.has(table));
  if (!tables.length) {
    if (LEGACY_EVENT_FENCE_TRIGGERS.some((name) => names.has(name))) {
      await db.batch(legacyCleanupStatements());
    }
    return { status: "absent" };
  }

  const migration = await db.first<{ applied_at: string | null }>({
    sql: "SELECT applied_at FROM d1_migrations WHERE name = ?",
    bindings: [EVENT_M3_MIGRATION],
    tag: "events.legacy_cleanup.migration",
  });
  if (!migration)
    return { status: "blocked", reason: "migration_not_recorded" };
  const fenced = FENCED_TABLES.every(
    (table) =>
      !names.has(table) ||
      (names.has(`event_m3_fence_${table}_insert`) &&
        names.has(`event_m3_fence_${table}_update`)),
  );
  if (!fenced) return { status: "blocked", reason: "fence_missing" };
  const appliedAt = parseAppliedAt(migration.applied_at);
  if (appliedAt === null || now - appliedAt < LEGACY_CLEANUP_MIN_AGE_MS) {
    return { status: "waiting", reason: "migration_too_recent" };
  }
  if (names.has("custom_events")) {
    // Proof that no legacy-only fact exists (e.g. a manually lifted fence).
    const missing = await db.first<{ missing: number }>({
      sql: `SELECT count(*) AS missing FROM custom_events c
        WHERE NOT EXISTS (SELECT 1 FROM events e
          WHERE e.event_pk = c.event_pk AND e.site_pk = c.site_pk AND e.event_id = c.event_id)`,
      tag: "events.legacy_cleanup.verify_copy",
    });
    const count = Number(missing?.missing ?? 0);
    if (count > 0) {
      return {
        status: "blocked",
        reason: "legacy_facts_not_copied",
        detail: count,
      };
    }
  }
  await db.batch(legacyCleanupStatements());
  return { status: "dropped", tables: tables.length };
}
