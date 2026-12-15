import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { deleteLegacyEventCopies } from "@/lib/edge/events/deletion";
import {
  EVENT_M3_MIGRATION,
  LEGACY_EVENT_TABLES,
  MAX_TICK_GAP_MS,
  runLegacyEventCleanup,
  RUNTIME_STABLE_MS,
} from "@/lib/edge/events/legacy-cleanup";

import { createMigratedDatabase, loadMigrations } from "./database";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const TICK = 30 * 60 * 1000;

function upgradedDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of loadMigrations()) db.exec(migration.sql);
  db.exec(`
    CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);
    INSERT INTO d1_migrations(name) VALUES ('${EVENT_M3_MIGRATION}');
  `);
  return db;
}

function tables(db: DatabaseSync): string[] {
  return (
    db
      .prepare(
        `SELECT name FROM sqlite_schema WHERE (type = 'table' AND (name LIKE 'custom_event%' OR name LIKE 'event_m3_upgrade%'))
          OR name LIKE 'event_m3_fence_%' ORDER BY name`,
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

/** Scheduled ticks every 30 minutes from `start`; returns the last outcome. */
async function ticks(db: DatabaseSync, start: number, count: number) {
  let outcome = await cleanup(db, start);
  for (let i = 1; i < count; i += 1)
    outcome = await cleanup(db, start + i * TICK);
  return outcome;
}

const STABLE_TICKS = RUNTIME_STABLE_MS / TICK + 1;

describe("Event M3 post-deploy legacy cleanup", () => {
  it("drops the legacy tables after an unbroken day of M3 Worker ticks", async () => {
    const db = upgradedDatabase();
    try {
      expect(tables(db)).toHaveLength(LEGACY_EVENT_TABLES.length + 2 + 12);
      expect(await ticks(db, NOW, STABLE_TICKS - 1)).toEqual({
        status: "waiting",
        reason: "runtime_observation_window",
        detail: RUNTIME_STABLE_MS - TICK,
      });
      expect(await cleanup(db, NOW + RUNTIME_STABLE_MS)).toEqual({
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

  it("restarts the observation window after a gap and ignores retried ticks", async () => {
    const db = upgradedDatabase();
    try {
      await ticks(db, NOW, 10);
      const state = () =>
        db
          .prepare(
            "SELECT runtime_first_seen_at AS f, runtime_last_seen_at AS l, runtime_ticks AS n FROM event_m3_upgrade_state",
          )
          .get();
      expect(state()).toEqual({ f: NOW, l: NOW + 9 * TICK, n: 10 });
      // A retried invocation of the same schedule counts once.
      await cleanup(db, NOW + 9 * TICK + 60_000);
      expect(state()).toEqual({ f: NOW, l: NOW + 9 * TICK, n: 10 });
      // A missing tick beyond the tolerance (an older version may have
      // served it) restarts the chain.
      const resumed = NOW + 9 * TICK + MAX_TICK_GAP_MS + 1;
      expect(await cleanup(db, resumed)).toEqual({
        status: "waiting",
        reason: "runtime_observation_window",
        detail: 0,
      });
      expect(state()).toEqual({ f: resumed, l: resumed, n: 1 });
      expect(await ticks(db, resumed, STABLE_TICKS)).toMatchObject({
        status: "dropped",
      });
    } finally {
      db.close();
    }
  });

  it("honours a maintainer hold and refuses unproven states", async () => {
    const db = upgradedDatabase();
    try {
      db.exec("UPDATE event_m3_upgrade_state SET cleanup_hold = 1");
      expect(await ticks(db, NOW, STABLE_TICKS)).toEqual({
        status: "waiting",
        reason: "operator_hold",
      });
      db.exec("UPDATE event_m3_upgrade_state SET cleanup_hold = 0");
      expect(await cleanup(db, NOW + STABLE_TICKS * TICK)).toMatchObject({
        status: "dropped",
      });
    } finally {
      db.close();
    }
    const unrecorded = upgradedDatabase();
    try {
      unrecorded.exec("DELETE FROM d1_migrations");
      expect(await cleanup(unrecorded)).toEqual({
        status: "blocked",
        reason: "migration_not_recorded",
      });
      unrecorded.exec(
        `INSERT INTO d1_migrations(name) VALUES ('${EVENT_M3_MIGRATION}')`,
      );
      unrecorded.exec("DROP TRIGGER event_m3_fence_custom_events_insert");
      expect(await cleanup(unrecorded)).toEqual({
        status: "blocked",
        reason: "fence_missing",
      });
      expect(
        unrecorded
          .prepare("SELECT runtime_ticks AS n FROM event_m3_upgrade_state")
          .get(),
      ).toEqual({ n: 0 });
      unrecorded.exec("DELETE FROM event_m3_upgrade_state");
      expect(await cleanup(unrecorded)).toEqual({
        status: "blocked",
        reason: "upgrade_state_missing",
      });
      unrecorded.exec("DROP TABLE event_m3_upgrade_guard");
      expect(await cleanup(unrecorded)).toEqual({
        status: "blocked",
        reason: "upgrade_state_missing",
      });
      expect(tables(unrecorded)).toContain("custom_events");
    } finally {
      unrecorded.close();
    }
  });

  it("keeps legacy tables and rolls back repair when a legacy-only tree is invalid", async () => {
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
      await expect(cleanup(db, NOW)).rejects.toThrow("NOT NULL");
      expect(tables(db)).toContain("custom_events");
      expect(db.prepare("SELECT count(*) AS c FROM events").get()).toEqual({
        c: 0,
      });
      expect(
        db.prepare("SELECT count(*) AS c FROM custom_events").get(),
      ).toEqual({ c: 1 });
    } finally {
      db.close();
    }
  });

  it.each([
    ["operator hold", "UPDATE event_m3_upgrade_state SET cleanup_hold = 1"],
    ["unfence", "UPDATE event_m3_upgrade_state SET phase = 'unfenced'"],
    ["missing fence", "DROP TRIGGER event_m3_fence_custom_events_insert"],
    ["missing migration", "DELETE FROM d1_migrations"],
    [
      "reset runtime proof",
      "UPDATE event_m3_upgrade_state SET runtime_first_seen_at = runtime_last_seen_at",
    ],
  ])(
    "keeps every legacy table when %s races the final cleanup transaction",
    async (_name, mutation) => {
      const db = upgradedDatabase();
      try {
        await ticks(db, NOW, STABLE_TICKS - 1);
        const runtime = createDatabaseRuntime(createSqliteD1Database(db));
        let attempted = false;
        const racing = {
          ...runtime,
          batch: (statements: Parameters<typeof runtime.batch>[0]) => {
            attempted = true;
            db.exec(mutation);
            return runtime.batch(statements);
          },
        };
        expect(
          await runLegacyEventCleanup(racing, NOW + RUNTIME_STABLE_MS),
        ).toEqual({
          status: "blocked",
          reason: "cleanup_precondition_changed",
        });
        expect(attempted).toBe(true);
        for (const table of LEGACY_EVENT_TABLES)
          expect(tables(db)).toContain(table);
        expect(tables(db)).toContain("event_m3_upgrade_state");
        expect(
          db.prepare("SELECT count(*) AS c FROM event_m3_upgrade_guard").get(),
        ).toEqual({ c: 0 });
      } finally {
        db.close();
      }
    },
  );

  it("propagates an unexpected database failure without dropping legacy data", async () => {
    const db = upgradedDatabase();
    try {
      await ticks(db, NOW, STABLE_TICKS - 1);
      const runtime = createDatabaseRuntime(createSqliteD1Database(db));
      const failure = new Error("database temporarily unavailable");
      await expect(
        runLegacyEventCleanup(
          {
            ...runtime,
            batch: async () => {
              throw failure;
            },
          },
          NOW + RUNTIME_STABLE_MS,
        ),
      ).rejects.toBe(failure);
      for (const table of LEGACY_EVENT_TABLES)
        expect(tables(db)).toContain(table);
      expect(await cleanup(db, NOW + RUNTIME_STABLE_MS + TICK)).toMatchObject({
        status: "dropped",
      });
    } finally {
      db.close();
    }
  });

  it("is a no-op on the generated steady-state schema and removes stray objects", async () => {
    const db = createMigratedDatabase();
    try {
      expect(tables(db)).toEqual([]);
      expect(await cleanup(db)).toEqual({ status: "absent" });
      db.exec(
        `CREATE TABLE t(x); CREATE TRIGGER event_m3_fence_custom_events_insert BEFORE INSERT ON t BEGIN SELECT 1; END;
         CREATE TABLE event_m3_upgrade_state(id);`,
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
