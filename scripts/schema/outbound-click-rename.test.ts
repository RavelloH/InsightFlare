import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  OUTBOUND_RENAME_STATE_KEY,
  runOutboundRename,
} from "@/lib/edge/events/outbound-rename";

import { loadMigrations } from "./database";

const HOUR = 3_600_000;
const FIRST_HOUR = 400_000;
const OLD = 10;

function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of loadMigrations()) db.exec(migration.sql);
  db.exec(`
    PRAGMA foreign_keys = OFF;
    INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'site');
    PRAGMA foreign_keys = ON;
    INSERT INTO event_names(id, site_pk, name, created_at) VALUES (${OLD}, 1, 'outbound_click', 0);
  `);
  return db;
}

let sequence = 0;

function addEvent(
  db: DatabaseSync,
  hour: number,
  properties: Record<string, unknown> = {
    url: "https://example.com/a",
    domain: "example.com",
  },
  source = "browser",
  receivedAt?: number,
): number {
  sequence += 1;
  const at = (FIRST_HOUR + hour) * HOUR + sequence;
  return Number(
    db
      .prepare(
        `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
          properties_json, node_count, payload_bytes) VALUES (1, ?, ${OLD}, ?, ?, ?, ?, 3, 2)`,
      )
      .run(
        `e${sequence}`,
        at,
        receivedAt ?? at,
        source,
        JSON.stringify(properties),
      ).lastInsertRowid,
  );
}

function addRollup(db: DatabaseSync, hour: number, nameId: number, n: number) {
  db.prepare(
    `INSERT INTO event_hourly_rollups(site_pk, event_name_id, hour_bucket, event_count, input_cutoff_ms)
      VALUES (1, ?, ?, ?, 0)`,
  ).run(nameId, FIRST_HOUR + hour, n);
}

const run = (db: DatabaseSync, batch?: number) =>
  runOutboundRename(createDatabaseRuntime(createSqliteD1Database(db)), batch);

async function finish(db: DatabaseSync, batch?: number) {
  for (let i = 0; i < 20; i += 1)
    if ((await run(db, batch))?.done !== false) return;
  throw new Error("rename did not finish");
}

const nameOf = (db: DatabaseSync, eventPk: number) =>
  db
    .prepare("SELECT event_name_id AS id FROM events WHERE event_pk = ?")
    .get(eventPk)?.id;

const rows = (db: DatabaseSync, sql: string) =>
  db
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));

describe("outbound click history rename", () => {
  it("moves only what the old tracker sent", async () => {
    const db = database();
    try {
      const moved = [
        addEvent(db, 0),
        addEvent(
          db,
          0,
          { url: "http://example.com:8080/", domain: "example.com" },
          "unknown",
        ),
      ];
      const kept = [
        addEvent(db, 0, {
          url: "https://example.com/",
          domain: "example.com",
          label: "mine",
        }),
        addEvent(db, 0, { url: "https://example.com/" }),
        addEvent(db, 0, {
          url: "https://example.com.evil.test/",
          domain: "example.com",
        }),
        addEvent(db, 0, undefined, "server"),
        addEvent(db, 0, {
          url: "https://example.com:pw@evil.test/",
          domain: "example.com",
        }),
      ];
      await finish(db);
      for (const pk of moved) expect(nameOf(db, pk)).toBe(-100);
      for (const pk of kept) expect(nameOf(db, pk)).toBe(OLD);
    } finally {
      db.close();
    }
  });

  it("works in batches of whole hours and leaves later events alone", async () => {
    const db = database();
    try {
      const events = [0, 0, 0, 1, 2].map((hour) => addEvent(db, hour));
      expect(await run(db, 2)).toEqual({ renamed: 3, done: false });
      const later = addEvent(db, 2, undefined, "browser", Date.now() + HOUR);
      expect(await run(db, 2)).toEqual({ renamed: 2, done: false });
      await finish(db, 2);
      for (const pk of events) expect(nameOf(db, pk)).toBe(-100);
      expect(nameOf(db, later)).toBe(OLD);
      expect(await run(db)).toBeNull();
      expect(
        db
          .prepare("SELECT count(*) AS n FROM configs WHERE config_key = ?")
          .get(OUTBOUND_RENAME_STATE_KEY)?.n,
      ).toBe(1);
    } finally {
      db.close();
    }
  });

  it("renames exact hourly aggregates and recomputes mixed hours", async () => {
    const db = database();
    try {
      addEvent(db, 0);
      addRollup(db, 0, OLD, 1);
      addEvent(db, 1);
      addEvent(db, 1, { url: "https://example.com/" });
      addRollup(db, 1, OLD, 2);
      addRollup(db, 2, -100, 4);
      addEvent(db, 2);
      addRollup(db, 2, OLD, 1);
      await finish(db);
      expect(
        rows(
          db,
          `SELECT hour_bucket - ${FIRST_HOUR} AS hour, event_name_id AS name, event_count AS n
            FROM event_hourly_rollups ORDER BY hour, name`,
        ),
      ).toEqual([
        { hour: 0, name: -100, n: 1 },
        { hour: 1, name: OLD, n: 2 },
        { hour: 2, name: -100, n: 4 },
        { hour: 2, name: OLD, n: 1 },
      ]);
      expect(
        rows(
          db,
          `SELECT hour_bucket - ${FIRST_HOUR} AS hour FROM event_dirty_hours ORDER BY hour`,
        ),
      ).toEqual([{ hour: 1 }, { hour: 2 }]);
    } finally {
      db.close();
    }
  });

  it("copies the field catalog of the moved fields only", async () => {
    const db = database();
    try {
      addEvent(db, 0);
      db.exec(`
        INSERT INTO event_property_paths(id, site_pk, path) VALUES (1, 1, '/url'), (2, 1, '/domain'), (3, 1, '/label');
        INSERT INTO event_property_definitions(site_pk, event_name_id, path_id, value_type, enum_state)
          VALUES (1, ${OLD}, 1, 1, 2), (1, ${OLD}, 2, 1, 1), (1, ${OLD}, 3, 1, 1);
        INSERT INTO event_property_value_catalog(site_pk, event_name_id, path_id, value_type, value_json)
          VALUES (1, ${OLD}, 2, 1, '"example.com"'), (1, ${OLD}, 3, 1, '"mine"');
      `);
      await finish(db);
      expect(
        rows(
          db,
          "SELECT path_id AS path, enum_state AS state FROM event_property_definitions WHERE event_name_id = -100 ORDER BY path_id",
        ),
      ).toEqual([
        { path: 1, state: 2 },
        { path: 2, state: 1 },
      ]);
      expect(
        rows(
          db,
          "SELECT value_json AS value FROM event_property_value_catalog WHERE event_name_id = -100",
        ),
      ).toEqual([{ value: '"example.com"' }]);
    } finally {
      db.close();
    }
  });
});
