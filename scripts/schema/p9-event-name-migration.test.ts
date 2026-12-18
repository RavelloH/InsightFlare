import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  legacyDatabase,
  m3Migration,
  writeLegacyEvent,
} from "./event-m3-fixtures";

const migration = readFileSync(
  new URL(
    "../../migrations/0063_generic_negative_event_ids.sql",
    import.meta.url,
  ),
  "utf8",
);

function fixture() {
  const db = legacyDatabase();
  writeLegacyEvent(db, {
    sitePk: 1,
    siteId: "one",
    visitId: "v1",
    eventId: "existing",
    eventName: "ordinary",
    json: "{}",
    occurredAt: 1_700_000_000_000,
  });
  db.exec(m3Migration());
  return db;
}

describe("P9 general negative event identity migration", () => {
  it("keeps existing facts and FK scope while allowing newly registered negative IDs", () => {
    using db = fixture();
    const before = db.prepare("SELECT * FROM events ORDER BY event_pk").all();
    db.exec(migration);
    expect(db.prepare("SELECT * FROM events ORDER BY event_pk").all()).toEqual(
      before,
    );
    db.exec("INSERT INTO event_names(id,name) VALUES(-999,'#future')");
    const fact = db.prepare(`
      INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,node_count,payload_bytes)
      VALUES(1,?, ?,1,1,'server',1,2)
    `);
    expect(() => fact.run("future", -999)).not.toThrow();
    expect(() => fact.run("unregistered", -998)).toThrow();
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("refuses to silently discard existing table-owned triggers", () => {
    using db = fixture();
    db.exec(`
      CREATE TABLE side_effects (event_id TEXT NOT NULL);
      CREATE TRIGGER custom_event_audit AFTER INSERT ON events
      BEGIN INSERT INTO side_effects VALUES (new.event_id); END;
    `);
    expect(() => db.exec("BEGIN;" + migration + "COMMIT;")).toThrow();
    db.exec("ROLLBACK");
    expect(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE name = ?")
        .get("custom_event_audit"),
    ).toMatchObject({ name: "custom_event_audit" });
    expect(db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({
      n: 1,
    });
    expect(
      db.prepare("SELECT id FROM event_names WHERE id = -100").get(),
    ).toBeUndefined();
  });

  it("rejects an external foreign key before it can cascade on table rebuild", () => {
    using db = fixture();
    db.exec(`
      CREATE TABLE custom_event_annotation (
        event_pk INTEGER NOT NULL REFERENCES "EVENTS"(event_pk) ON DELETE CASCADE
      );
      INSERT INTO custom_event_annotation SELECT event_pk FROM events;
    `);
    const before = db.prepare("SELECT * FROM custom_event_annotation").all();
    expect(before).toHaveLength(1);
    expect(() => db.exec("BEGIN;" + migration + "COMMIT;")).toThrow(
      /unsupported_schema_objects/,
    );
    db.exec("ROLLBACK");
    expect(db.prepare("SELECT * FROM custom_event_annotation").all()).toEqual(
      before,
    );
    expect(db.prepare("SELECT event_id FROM events").get()).toEqual({
      event_id: "existing",
    });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("fails closed instead of removing an existing dynamic index", () => {
    using db = fixture();
    db.exec(
      "CREATE INDEX test_dynamic_payload ON events(site_pk, event_name_id)",
    );
    expect(() => db.exec("BEGIN;" + migration + "COMMIT;")).toThrow();
    db.exec("ROLLBACK");
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name = 'test_dynamic_payload'",
        )
        .get(),
    ).toMatchObject({ name: "test_dynamic_payload" });
    expect(db.prepare("SELECT event_id FROM events").get()).toMatchObject({
      event_id: "existing",
    });
  });
});
