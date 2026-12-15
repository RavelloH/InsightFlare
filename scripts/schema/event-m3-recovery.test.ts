import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  EVENT_M3_MIGRATION,
  runLegacyEventCleanup,
} from "@/lib/edge/events/legacy-cleanup";
import {
  LEGACY_MIGRATION_COPY_CHUNKS,
  legacyMigrationCopyView,
} from "@/lib/edge/events/legacy-copy-sql";
import {
  LEGACY_EVENT_FENCE_TRIGGERS,
  legacyFenceStatements,
  legacyUnfenceSql,
  runLegacyCatchUp,
} from "@/lib/edge/events/legacy-recovery";
import { systemEventRegistry } from "@/lib/events/registry";

import { createMigratedDatabase } from "./database";
import {
  legacyDatabase,
  m3Migration,
  writeLegacyEvent,
} from "./event-m3-fixtures";

const NOW = Date.parse("2026-12-13T00:00:00Z");
const HOUR = 3_600_000;
const dbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

/** Fenced database right after 0059, with two migrated legacy events. */
function upgraded(): DatabaseSync {
  const db = legacyDatabase();
  dbs.push(db);
  for (const [index, json] of ['{"a":1}', '{"b":[true,null]}'].entries())
    writeLegacyEvent(db, {
      sitePk: 1,
      siteId: "one",
      visitId: "v1",
      eventId: `before-${index}`,
      eventName: "signup",
      json,
      occurredAt: NOW - 10 * HOUR + index,
    });
  db.exec(m3Migration());
  db.exec(`
    CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);
    INSERT INTO d1_migrations(name) VALUES ('${EVENT_M3_MIGRATION}');
  `);
  return db;
}

/** One atomic D1 query: all statements commit or none. */
function atomic(db: DatabaseSync, sql: string): void {
  db.exec("BEGIN");
  try {
    db.exec(sql);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const tick = (db: DatabaseSync, now = NOW) =>
  runLegacyEventCleanup(createDatabaseRuntime(createSqliteD1Database(db)), now);

const fences = (db: DatabaseSync) =>
  (
    db
      .prepare(
        "SELECT count(*) AS c FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'event_m3_fence_%'",
      )
      .get() as { c: number }
  ).c;

const phase = (db: DatabaseSync) =>
  db.prepare("SELECT phase, recoveries FROM event_m3_upgrade_state").get() as {
    phase: string;
    recoveries: number;
  };

describe("Event M3 controlled recovery", () => {
  it("keeps the migration copy statements identical to the shared rebuild", () => {
    const migration = readFileSync(
      resolve(import.meta.dirname, "../../migrations", EVENT_M3_MIGRATION),
      "utf8",
    ).replaceAll("\r\n", "\n");
    expect(migration.split(legacyMigrationCopyView()).length - 1).toBe(1);
    expect(
      migration.split("SELECT * FROM event_m3_copy_batch;").length - 1,
    ).toBe(LEGACY_MIGRATION_COPY_CHUNKS);
    for (const statement of legacyFenceStatements())
      expect(migration).toContain(
        `${statement.replace("CREATE TRIGGER IF NOT EXISTS", "CREATE TRIGGER")};`,
      );
  });

  it("seeds every registered system event in the schema", () => {
    const db = createMigratedDatabase();
    dbs.push(db);
    const rows = db
      .prepare("SELECT id, name FROM event_names WHERE id < 0 ORDER BY id DESC")
      .all();
    expect(rows).toEqual(
      systemEventRegistry.definitions.map(({ id, name }) => ({ id, name })),
    );
  });

  it("unfences, lets the old writer resume and catches up on the next M3 tick", async () => {
    const db = upgraded();
    expect(() =>
      writeLegacyEvent(db, {
        sitePk: 1,
        siteId: "one",
        visitId: "v1",
        eventId: "blocked",
        eventName: "signup",
        json: "{}",
        occurredAt: NOW,
      }),
    ).toThrow("event_m3_legacy_writer_fenced");

    atomic(db, legacyUnfenceSql());
    expect(fences(db)).toBe(0);
    expect(phase(db)).toEqual({ phase: "unfenced", recoveries: 1 });
    // Old Worker resumes: a new name, a nested payload, and one event that the
    // M3 Worker also replays from its WAL before the catch-up tick.
    writeLegacyEvent(db, {
      sitePk: 1,
      siteId: "one",
      visitId: "v1",
      eventId: "after-0",
      eventName: "checkout",
      json: '{"items":[{"sku":"a","qty":2}],"total":9.5}',
      occurredAt: NOW - 2 * HOUR,
    });
    writeLegacyEvent(db, {
      sitePk: 2,
      siteId: "two",
      visitId: "v2",
      eventId: "after-1",
      eventName: "signup",
      json: '{"plan":"pro"}',
      occurredAt: NOW - HOUR,
    });
    db.exec(`
      INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour) VALUES (1, ${Math.floor(NOW / HOUR)});
      INSERT INTO event_names(site_pk, name) VALUES (2, 'signup');
      INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source, visit_id,
        properties_json, node_count, payload_bytes)
      VALUES (2, 'after-1', (SELECT id FROM event_names WHERE site_pk = 2 AND name = 'signup'),
        ${NOW - HOUR}, ${NOW}, 'browser', 'v2', '{"plan":"pro"}', 2, 14);
    `);

    expect(await tick(db)).toEqual({ status: "recovered", copied: 1 });
    expect(fences(db)).toBe(LEGACY_EVENT_FENCE_TRIGGERS.length);
    expect(phase(db)).toEqual({ phase: "fenced", recoveries: 1 });
    expect(
      db
        .prepare(
          `SELECT e.event_id, n.name, e.properties_json, e.source FROM events e
            JOIN event_names n ON n.id = e.event_name_id ORDER BY e.event_id`,
        )
        .all(),
    ).toEqual([
      {
        event_id: "after-0",
        name: "checkout",
        properties_json: '{"items":[{"sku":"a","qty":2}],"total":9.5}',
        source: "unknown",
      },
      {
        event_id: "after-1",
        name: "signup",
        properties_json: '{"plan":"pro"}',
        source: "browser",
      },
      {
        event_id: "before-0",
        name: "signup",
        properties_json: '{"a":1}',
        source: "unknown",
      },
      {
        event_id: "before-1",
        name: "signup",
        properties_json: '{"b":[true,null]}',
        source: "unknown",
      },
    ]);
    expect(
      db.prepare("SELECT site_pk, hour_bucket FROM event_dirty_hours").all(),
    ).toEqual([
      { site_pk: 1, hour_bucket: Math.floor((NOW - 2 * HOUR) / HOUR) },
    ]);
    // Fenced again; the regular cleanup path resumes from a fresh window.
    expect(await tick(db, NOW + HOUR)).toEqual({
      status: "waiting",
      reason: "runtime_observation_window",
      detail: 0,
    });
  });

  it("refuses to unfence once M3 has an independent fact, atomically", () => {
    const db = upgraded();
    db.exec(`
      INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
        session_id, properties_json, node_count, payload_bytes, user_id)
      VALUES (1, 'server-1', -1, ${NOW}, ${NOW}, 'server', NULL,
        '{"orderId":"o","amountMinor":1,"currency":"USD"}', 4, 46, NULL);
    `);
    expect(() => atomic(db, legacyUnfenceSql())).toThrow(
      "event_m3_unfence_refused_m3_only_facts",
    );
    expect(fences(db)).toBe(LEGACY_EVENT_FENCE_TRIGGERS.length);
    expect(phase(db)).toEqual({ phase: "fenced", recoveries: 0 });

    const named = upgraded();
    named.exec("INSERT INTO event_names(site_pk, name) VALUES (1, 'm3-only')");
    expect(() => atomic(named, legacyUnfenceSql())).toThrow(
      "event_m3_unfence_refused_m3_only_facts",
    );
  });

  it("refuses a second unfence and an unfence after the cleanup", async () => {
    const db = upgraded();
    atomic(db, legacyUnfenceSql());
    expect(() => atomic(db, legacyUnfenceSql())).toThrow(
      "event_m3_unfence_requires_fenced_phase",
    );
    const dropped = createMigratedDatabase();
    dbs.push(dropped);
    expect(() => atomic(dropped, legacyUnfenceSql())).toThrow(/no such table/);
  });

  it("refuses an oversized recovery before attempting any copy or fence", async () => {
    const db = upgraded();
    atomic(db, legacyUnfenceSql());
    const runtime = createDatabaseRuntime(createSqliteD1Database(db));
    const pending = 200_001;
    const limited = {
      ...runtime,
      first: async <T>() => ({ pending }) as T,
      batch: async () => {
        throw new Error("unexpected recovery write");
      },
    };
    expect(await runLegacyCatchUp(limited, NOW)).toEqual({
      status: "blocked",
      reason: "catch_up_volume_exceeded",
      detail: pending,
    });
    expect(phase(db)).toEqual({ phase: "unfenced", recoveries: 1 });
    expect(fences(db)).toBe(0);
  });

  it("rolls the catch-up back and stays unfenced when a legacy tree is invalid", async () => {
    const db = upgraded();
    atomic(db, legacyUnfenceSql());
    writeLegacyEvent(db, {
      sitePk: 1,
      siteId: "one",
      visitId: "v1",
      eventId: "broken",
      eventName: "signup",
      json: '{"x":1}',
      occurredAt: NOW,
    });
    db.exec(
      "DELETE FROM custom_event_json_values WHERE event_pk = (SELECT event_pk FROM custom_events WHERE event_id = 'broken')",
    );
    await expect(tick(db)).rejects.toThrow();
    expect(phase(db)).toEqual({ phase: "unfenced", recoveries: 1 });
    expect(fences(db)).toBe(0);
    expect(
      db
        .prepare("SELECT count(*) AS c FROM events WHERE event_id = 'broken'")
        .get(),
    ).toEqual({ c: 0 });
  });
});
