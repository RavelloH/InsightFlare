import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { deleteLegacyEventCopies } from "@/lib/edge/events/deletion";
import {
  EVENT_M3_MIGRATION,
  LEGACY_CLEANUP_MIN_AGE_MS,
  LEGACY_EVENT_TABLES,
  runLegacyEventCleanup,
} from "@/lib/edge/events/legacy-cleanup";

import { createMigratedDatabase, loadMigrations } from "./database";

const NOW = Date.parse("2026-12-12T12:00:00Z");

function upgradedDatabase(appliedAt = "2026-12-12 10:00:00"): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of loadMigrations()) db.exec(migration.sql);
  db.exec(`
    CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);
    INSERT INTO d1_migrations(name, applied_at) VALUES ('${EVENT_M3_MIGRATION}', '${appliedAt}');
  `);
  return db;
}

function tables(db: DatabaseSync): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE (type = 'table' AND name LIKE 'custom_event%') OR name LIKE 'event_m3_fence_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function cleanup(db: DatabaseSync, now = NOW) {
  return runLegacyEventCleanup(
    createDatabaseRuntime(createSqliteD1Database(db)),
    now,
  );
}

describe("Event M3 post-deploy legacy cleanup", () => {
  it("drops fenced legacy tables once the copy is old enough and verified", async () => {
    const db = upgradedDatabase();
    try {
      expect(tables(db)).toHaveLength(LEGACY_EVENT_TABLES.length + 12);
      expect(await cleanup(db)).toEqual({
        status: "dropped",
        tables: LEGACY_EVENT_TABLES.length,
      });
      expect(tables(db)).toEqual([]);
      expect(await cleanup(db)).toEqual({ status: "absent" });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("waits for the minimum age and refuses unproven states", async () => {
    const db = upgradedDatabase("2026-12-12 11:30:00");
    try {
      expect(await cleanup(db)).toEqual({
        status: "waiting",
        reason: "migration_too_recent",
      });
      expect(await cleanup(db, NOW + LEGACY_CLEANUP_MIN_AGE_MS)).toMatchObject({
        status: "dropped",
      });
    } finally {
      db.close();
    }
    const invalid = upgradedDatabase("not-a-date");
    try {
      expect(await cleanup(invalid)).toEqual({
        status: "waiting",
        reason: "migration_too_recent",
      });
    } finally {
      invalid.close();
    }
    const unrecorded = upgradedDatabase();
    try {
      unrecorded.exec("DELETE FROM d1_migrations");
      expect(await cleanup(unrecorded)).toEqual({
        status: "blocked",
        reason: "migration_not_recorded",
      });
      unrecorded.exec(
        `INSERT INTO d1_migrations(name, applied_at) VALUES ('${EVENT_M3_MIGRATION}', '2026-12-12 10:00:00')`,
      );
      unrecorded.exec("DROP TRIGGER event_m3_fence_custom_events_insert");
      expect(await cleanup(unrecorded)).toEqual({
        status: "blocked",
        reason: "fence_missing",
      });
      expect(tables(unrecorded)).toContain("custom_events");
    } finally {
      unrecorded.close();
    }
  });

  it("keeps legacy tables when a legacy-only fact exists", async () => {
    const db = upgradedDatabase();
    try {
      db.exec(`
        INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'one');
        INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status,
          started_at, last_activity_at, pathname, hostname)
        VALUES ('v1', 'one', 1, 'a', 'b', 'closed', 1, 1, '/', 'h');
        DROP TRIGGER event_m3_fence_custom_event_names_insert;
        DROP TRIGGER event_m3_fence_custom_events_insert;
        INSERT INTO custom_event_names(id, site_id, site_pk, name, last_seen_at) VALUES (1, 'one', 1, 'x', 1);
        INSERT INTO custom_events(event_id, site_id, site_pk, visit_id, event_name_id, occurred_at,
          received_at, sequence, node_count, value_count) VALUES ('late', 'one', 1, 'v1', 1, 1, 1, 0, 1, 0);
        CREATE TRIGGER event_m3_fence_custom_event_names_insert BEFORE INSERT ON custom_event_names
          BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
        CREATE TRIGGER event_m3_fence_custom_events_insert BEFORE INSERT ON custom_events
          BEGIN SELECT RAISE(ABORT, 'event_m3_legacy_writer_fenced'); END;
      `);
      expect(await cleanup(db)).toEqual({
        status: "blocked",
        reason: "legacy_facts_not_copied",
        detail: 1,
      });
    } finally {
      db.close();
    }
  });

  it("is a no-op on the generated steady-state schema and removes stray fences", async () => {
    const db = createMigratedDatabase();
    try {
      expect(tables(db)).toEqual([]);
      expect(await cleanup(db)).toEqual({ status: "absent" });
      db.exec(
        "CREATE TABLE t(x); CREATE TRIGGER event_m3_fence_custom_events_insert BEFORE INSERT ON t BEGIN SELECT 1; END;",
      );
      expect(await cleanup(db)).toEqual({ status: "absent" });
      expect(tables(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("deletes legacy copies of deleted sites during the post-deploy window", async () => {
    const db = upgradedDatabase();
    try {
      db.exec(`
        INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'one'), (2, 'two');
        INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status,
          started_at, last_activity_at, pathname, hostname)
        VALUES ('v1', 'one', 1, 'a', 'b', 'closed', 1, 1, '/', 'h'),
               ('v2', 'two', 2, 'a', 'b', 'closed', 1, 1, '/', 'h');
      `);
      for (const trigger of db
        .prepare(
          "SELECT name, sql FROM sqlite_schema WHERE name LIKE 'event_m3_fence_%_insert'",
        )
        .all() as Array<{ name: string; sql: string }>)
        db.exec(`DROP TRIGGER ${trigger.name}`);
      db.exec(`
        INSERT INTO custom_event_names(id, site_id, site_pk, name, last_seen_at) VALUES (1, 'one', 1, 'x', 1), (2, 'two', 2, 'x', 1);
        INSERT INTO custom_event_json_keys(id, site_id, site_pk, key, last_seen_at) VALUES (1, 'one', 1, 'k', 1), (2, 'two', 2, 'k', 1);
        INSERT INTO custom_event_json_paths(id, site_id, site_pk, path, last_seen_at) VALUES (1, 'one', 1, '/k', 1), (2, 'two', 2, '/k', 1);
        INSERT INTO custom_events(event_pk, event_id, site_id, site_pk, visit_id, event_name_id, occurred_at,
          received_at, sequence, node_count, value_count) VALUES (1, 'a', 'one', 1, 'v1', 1, 1, 1, 0, 2, 1),
          (2, 'b', 'two', 2, 'v2', 2, 1, 1, 0, 2, 1);
        INSERT INTO custom_event_json_nodes(event_pk, node_id, path_id, value_type, depth) VALUES (1, 1, 1, 4, 0), (2, 1, 2, 4, 0);
        INSERT INTO custom_event_json_values(event_pk, node_id, site_id, event_name_id, path_id, occurred_at, value_type, string_value, site_pk)
          VALUES (1, 1, 'one', 1, 1, 1, 1, 'x', 1), (2, 1, 'two', 2, 2, 1, 1, 'x', 2);
      `);
      const runtime = createDatabaseRuntime(createSqliteD1Database(db));
      expect(await deleteLegacyEventCopies(runtime, [])).toBe(0);
      expect(await deleteLegacyEventCopies(runtime, ["one", "missing"])).toBe(
        LEGACY_EVENT_TABLES.length,
      );
      for (const table of LEGACY_EVENT_TABLES) {
        expect(db.prepare(`SELECT count(*) AS c FROM ${table}`).get()).toEqual({
          c: 1,
        });
      }
      expect(await cleanup(db)).toEqual({
        status: "blocked",
        reason: "fence_missing",
      });
      expect(await deleteLegacyEventCopies(runtime, ["two"])).toBe(
        LEGACY_EVENT_TABLES.length,
      );
      expect(
        db.prepare("SELECT count(*) AS c FROM custom_events").get(),
      ).toEqual({ c: 0 });
    } finally {
      db.close();
    }
  });
});
