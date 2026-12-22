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

  it("still rejects purchases and refunds without their typed business keys", () => {
    using db = fixture();
    db.exec(migration);
    const fact = db.prepare(`
      INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,node_count,payload_bytes,properties_json)
      VALUES(1,?,?,1,1,'server',1,2,?)
    `);
    const purchase = { orderId: "o1", amountMinor: 100, currency: "USD" };
    const refund = { ...purchase, refundId: "r1" };
    for (const [id, valid] of [
      [-1, purchase],
      [-2, refund],
    ] as const) {
      expect(() => fact.run("empty" + id, id, "{}")).toThrow(/CHECK/);
      for (const key of Object.keys(valid)) {
        const { [key as keyof typeof valid]: _, ...missing } = valid;
        expect(() => fact.run(key + id, id, JSON.stringify(missing))).toThrow(
          /CHECK/,
        );
      }
      expect(() =>
        fact.run("ok" + id, id, JSON.stringify(valid)),
      ).not.toThrow();
      expect(() => fact.run("dup" + id, id, JSON.stringify(valid))).toThrow(
        /UNIQUE/,
      );
    }
  });

  it("adds a browser 404 identity without rewriting any existing event facts", () => {
    using db = fixture();
    db.exec(migration);
    const before = db.prepare("SELECT * FROM events ORDER BY event_pk").all();
    const seed = readFileSync(
      new URL(
        "../../migrations/0064_seed_not_found_observation.sql",
        import.meta.url,
      ),
      "utf8",
    );
    db.exec(seed);
    expect(
      db
        .prepare(
          "SELECT id, site_pk, name FROM event_names WHERE id < 0 ORDER BY id",
        )
        .all(),
    ).toEqual([
      { id: -102, site_pk: null, name: "#404" },
      { id: -100, site_pk: null, name: "#outbound_click" },
      { id: -2, site_pk: null, name: "@refund" },
      { id: -1, site_pk: null, name: "@purchase" },
    ]);
    expect(db.prepare("SELECT * FROM events ORDER BY event_pk").all()).toEqual(
      before,
    );
    const browserFact = db.prepare(
      "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,node_count,payload_bytes) VALUES (1,'404',-102,1,1,'browser',1,2)",
    );
    expect(() => browserFact.run()).not.toThrow();
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("seeds first-batch browser observations without changing existing identities or facts", () => {
    using db = fixture();
    db.exec(migration);
    db.exec(
      readFileSync(
        new URL(
          "../../migrations/0064_seed_not_found_observation.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const existing = db
      .prepare(
        "SELECT id, site_pk, name, created_at FROM event_names ORDER BY id",
      )
      .all();
    const facts = db.prepare("SELECT * FROM events ORDER BY event_pk").all();
    db.exec(
      readFileSync(
        new URL(
          "../../migrations/0065_seed_tracker_expansion_batch1.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const added = db
      .prepare(
        "SELECT id, site_pk, name, created_at FROM event_names WHERE id BETWEEN -109 AND -103 ORDER BY id DESC",
      )
      .all();
    expect(added).toEqual([
      { id: -103, site_pk: null, name: "#file_download", created_at: 0 },
      { id: -104, site_pk: null, name: "#element_click", created_at: 0 },
      { id: -105, site_pk: null, name: "#element_impression", created_at: 0 },
      { id: -106, site_pk: null, name: "#form_start", created_at: 0 },
      { id: -107, site_pk: null, name: "#form_submit", created_at: 0 },
      { id: -108, site_pk: null, name: "#copy", created_at: 0 },
      { id: -109, site_pk: null, name: "#webmcp_call", created_at: 0 },
    ]);
    expect(
      db
        .prepare(
          "SELECT id, site_pk, name, created_at FROM event_names WHERE id NOT BETWEEN -109 AND -103 ORDER BY id",
        )
        .all(),
    ).toEqual(existing);
    expect(db.prepare("SELECT * FROM events ORDER BY event_pk").all()).toEqual(
      facts,
    );
    const write = db.prepare(
      "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,node_count,payload_bytes) VALUES(1, ?, ?,1,1,'browser',1,2)",
    );
    for (const id of [-103, -104, -105, -106, -107, -108, -109])
      write.run("observation-" + id, id);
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
