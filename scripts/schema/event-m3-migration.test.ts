import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { expandCustomEventDataJson } from "@/lib/edge/ingest/custom-event-json";
import { prepareAtomicCustomEventStatements } from "@/lib/edge/ingest/legacy-event-statement-builder";

import { loadMigrations } from "./database";
import { EVENT_M3_AUDIT_SQL } from "./event-m3-audit";

type Binding = string | number | null;

const M3_MIGRATION = "0052_event_m3_foundation.sql";

function legacyDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const migration of loadMigrations()) {
    if (migration.file >= M3_MIGRATION) break;
    db.exec(migration.sql);
  }
  db.exec(`
    INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'one'), (2, 'two');
    INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status,
      started_at, last_activity_at, pathname, hostname)
    VALUES ('v1', 'one', 1, 'vis1', 's1', 'closed', 1, 1, '/', 'a.test'),
           ('v2', 'two', 2, 'vis2', 's2', 'closed', 1, 1, '/', 'b.test');
  `);
  return db;
}

function m3Migration(): string {
  const migration = loadMigrations().find((item) => item.file === M3_MIGRATION);
  if (!migration) throw new Error("missing M3 migration");
  return migration.sql;
}

interface LegacyFixture {
  sitePk: number;
  siteId: string;
  visitId: string;
  eventId: string;
  eventName: string;
  json: string;
  occurredAt: number;
  sequence?: number;
  userId?: string;
}

function writeLegacyEvent(db: DatabaseSync, fixture: LegacyFixture): void {
  const expanded = expandCustomEventDataJson(fixture.json);
  if (!expanded.ok) throw new Error(expanded.error);
  const statements = prepareAtomicCustomEventStatements(
    {
      eventId: fixture.eventId,
      siteId: fixture.siteId,
      visitId: fixture.visitId,
      eventName: fixture.eventName,
      occurredAt: fixture.occurredAt,
      receivedAt: fixture.occurredAt + 5,
      sequence: fixture.sequence ?? 0,
      userId: fixture.userId ?? "",
      createdAt: Math.floor(fixture.occurredAt / 1000),
    },
    expanded.data,
    fixture.sitePk,
  );
  for (const statement of statements) {
    db.prepare(statement.sql).run(...((statement.bindings ?? []) as Binding[]));
  }
}

const SPECIAL_PAYLOADS = [
  "{}",
  '{"empty":{},"list":[],"nil":null,"yes":true,"no":false}',
  '{"nested":[[1,[2,{"deep":[]}]],{"a":[null,"x"]}],"z":0}',
  '{"__proto__":{"x":1},"constructor":"c","":"blank","/":"slash","~2":"tilde","*":"star","q\\"uote":1,"a.b":2}',
  '{"zh":"测试","emoji":"🚀","nul":"a\\u0000b","line":"x\\ny"}',
  '{"f":0.1,"g":1.2345678901234567,"tiny":5e-324,"big":9007199254740991,"neg":-42}',
  '{"2":"numeric-key-order","1":"one","b":"bee","a":"ay"}',
];

describe("Event M3 standard history migration", () => {
  it("rebuilds every legacy payload, name, identity and ordering exactly", () => {
    const db = legacyDatabase();
    try {
      SPECIAL_PAYLOADS.forEach((json, index) =>
        writeLegacyEvent(db, {
          sitePk: 1,
          siteId: "one",
          visitId: "v1",
          eventId: `special-${index}`,
          eventName: index === 3 ? "@purchase" : "special",
          json,
          occurredAt: 1_700_000_000_000 + index,
          sequence: index === 2 ? 9 : 0,
          userId: index === 1 ? "snapshot-user" : "",
        }),
      );
      writeLegacyEvent(db, {
        sitePk: 2,
        siteId: "two",
        visitId: "v2",
        eventId: "site-two-0",
        eventName: "special",
        json: '{"site":"two"}',
        occurredAt: 1_700_000_000_000,
      });
      const legacy = db
        .prepare(
          "SELECT event_pk, site_pk, event_id, occurred_at, received_at FROM custom_events ORDER BY event_pk",
        )
        .all() as Array<Record<string, number | string>>;

      db.exec(m3Migration());

      const rows = db
        .prepare(
          `SELECT e.event_pk, e.site_pk, e.event_id, e.event_name_id, n.name, e.occurred_at,
             e.received_at, e.sequence, e.source, e.visit_id, e.session_id, e.visitor_id,
             e.user_id, e.properties_json, e.node_count, e.payload_bytes
           FROM events e JOIN event_names n ON n.id = e.event_name_id ORDER BY e.event_pk`,
        )
        .all() as Array<Record<string, number | string | null>>;
      expect(
        rows.map((row) => [row.event_pk, row.site_pk, row.event_id]),
      ).toEqual(legacy.map((row) => [row.event_pk, row.site_pk, row.event_id]));
      SPECIAL_PAYLOADS.forEach((json, index) => {
        const row = rows[index]!;
        expect(JSON.parse(String(row.properties_json))).toEqual(
          JSON.parse(json),
        );
        expect(Object.keys(JSON.parse(String(row.properties_json)))).toEqual(
          Object.keys(JSON.parse(json)),
        );
        expect(row.payload_bytes).toBe(
          new TextEncoder().encode(String(row.properties_json)).byteLength,
        );
        expect(row).toMatchObject({
          source: "unknown",
          visit_id: "v1",
          session_id: null,
          visitor_id: null,
          user_id: null,
          sequence: index === 2 ? 9 : null,
          received_at: 1_700_000_000_005 + index,
        });
      });
      const purchase = rows[3]!;
      expect(purchase.name).toBe("@purchase");
      expect(Number(purchase.event_name_id)).toBeGreaterThan(0);
      const proto = JSON.parse(String(purchase.properties_json)) as object;
      expect(Object.prototype.hasOwnProperty.call(proto, "__proto__")).toBe(
        true,
      );
      expect(rows[7]).toMatchObject({ site_pk: 2, event_id: "site-two-0" });
      expect(rows[7]!.event_name_id).not.toBe(rows[0]!.event_name_id);
      expect(
        db
          .prepare("SELECT count(*) AS c FROM events WHERE event_name_id < 0")
          .get(),
      ).toEqual({ c: 0 });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("fits the Deploy planner and write adapter limit as one atomic file", () => {
    const sql = m3Migration();
    expect(Buffer.byteLength(sql.replaceAll("\n", "\r\n"))).toBeLessThanOrEqual(
      90_000,
    );
    const db = legacyDatabase();
    try {
      db.exec(sql);
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_schema WHERE name = 'event_m3_copy_batch'",
          )
          .get(),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("copies beyond one keyset batch and assigns new ids after migrated ones", () => {
    const db = legacyDatabase();
    try {
      writeLegacyEvent(db, {
        sitePk: 1,
        siteId: "one",
        visitId: "v1",
        eventId: "seed",
        eventName: "bulk",
        json: '{"n":0}',
        occurredAt: 1_000,
      });
      // Clone the seed tree to cross the 5,000-row statement boundary cheaply.
      db.exec(`
        WITH RECURSIVE seq(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM seq WHERE i < 5003)
        INSERT INTO custom_events(event_pk, event_id, site_id, site_pk, visit_id, event_name_id,
          occurred_at, received_at, sequence, node_count, value_count, user_id, ae_synced_at, created_at)
        SELECT i, 'bulk-' || i, site_id, site_pk, visit_id, event_name_id, occurred_at + i,
          received_at + i, 0, node_count, value_count, NULL, NULL, created_at
        FROM seq CROSS JOIN custom_events WHERE event_pk = 1;
        INSERT INTO custom_event_json_nodes
        SELECT c.event_pk, n.node_id, n.parent_node_id, n.key_id, n.path_id, n.value_type,
          n.member_order, n.array_index, n.depth
        FROM custom_events c CROSS JOIN custom_event_json_nodes n WHERE n.event_pk = 1 AND c.event_pk > 1;
        INSERT INTO custom_event_json_values
        SELECT c.event_pk, v.node_id, v.site_id, v.event_name_id, v.path_id, c.occurred_at,
          v.scope_node_id, v.value_type, v.string_value, v.string_hash, c.event_pk, v.boolean_value, v.site_pk
        FROM custom_events c CROSS JOIN custom_event_json_values v WHERE v.event_pk = 1 AND c.event_pk > 1;
      `);
      db.exec(m3Migration());
      expect(
        db
          .prepare(
            "SELECT count(*) AS c, sum(json_extract(properties_json, '$.n')) AS total, max(event_pk) AS last FROM events",
          )
          .get(),
      ).toEqual({ c: 5003, total: (5003 * 5004) / 2 - 1, last: 5003 });
      const id = Number(
        db
          .prepare(
            `INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,
              properties_json,node_count,payload_bytes) VALUES (1,'new',-1,1,1,'server','{"orderId":"o","amountMinor":0,"currency":"JPY"}',4,2)`,
          )
          .run().lastInsertRowid,
      );
      expect(id).toBe(5004);
    } finally {
      db.close();
    }
  });

  it("fences legacy inserts and updates but keeps deletes and cascades", () => {
    const db = legacyDatabase();
    try {
      writeLegacyEvent(db, {
        sitePk: 1,
        siteId: "one",
        visitId: "v1",
        eventId: "a",
        eventName: "click",
        json: '{"k":"v"}',
        occurredAt: 10,
      });
      db.exec(m3Migration());
      expect(() =>
        writeLegacyEvent(db, {
          sitePk: 1,
          siteId: "one",
          visitId: "v1",
          eventId: "late",
          eventName: "click",
          json: "{}",
          occurredAt: 20,
        }),
      ).toThrow(/event_m3_legacy_writer_fenced/);
      for (const sql of [
        "UPDATE custom_events SET ae_synced_at = 1",
        "UPDATE custom_event_names SET last_seen_at = 1",
        "UPDATE custom_event_json_values SET string_hash = 'x'",
        "INSERT INTO custom_event_json_keys(site_id, site_pk, key, last_seen_at) VALUES ('one', 1, 'n', 1)",
      ]) {
        expect(() => db.exec(sql)).toThrow(/event_m3_legacy_writer_fenced/);
      }
      db.exec("DELETE FROM visits WHERE visit_id = 'v1'");
      expect(
        db.prepare("SELECT count(*) AS c FROM custom_events").get(),
      ).toEqual({
        c: 0,
      });
      expect(db.prepare("SELECT count(*) AS c FROM events").get()).toEqual({
        c: 1,
      });
    } finally {
      db.close();
    }
  });

  it.each([
    [
      "declared node count",
      "UPDATE custom_events SET node_count = node_count + 1",
      /NOT NULL constraint failed: events.properties_json/,
    ],
    [
      "parent node",
      "UPDATE custom_event_json_nodes SET parent_node_id = 1 WHERE node_id = 4",
      /NOT NULL constraint failed: events.properties_json/,
    ],
    [
      "member order",
      "UPDATE custom_event_json_nodes SET member_order = 5 WHERE node_id = 2",
      /NOT NULL constraint failed: events.properties_json/,
    ],
    [
      "missing scalar",
      "DELETE FROM custom_event_json_values WHERE node_id = 2",
      /NOT NULL constraint failed: events.properties_json/,
    ],
    [
      "value type",
      "UPDATE custom_event_json_nodes SET value_type = 9 WHERE node_id = 2",
      /NOT NULL constraint failed: events.properties_json/,
    ],
  ])("rolls back atomically on corrupted %s", (_label, corrupt, error) => {
    const db = legacyDatabase();
    try {
      writeLegacyEvent(db, {
        sitePk: 1,
        siteId: "one",
        visitId: "v1",
        eventId: "a",
        eventName: "click",
        json: '{"a":"x","b":{"c":1}}',
        occurredAt: 10,
      });
      db.exec(corrupt);
      db.exec("BEGIN");
      expect(() => db.exec(m3Migration())).toThrow(error);
      db.exec("ROLLBACK");
      expect(
        db
          .prepare(
            "SELECT count(*) AS c FROM sqlite_schema WHERE name IN ('events', 'event_names') OR name LIKE 'event_m3_fence_%'",
          )
          .get(),
      ).toEqual({ c: 0 });
      expect(
        db.prepare("SELECT count(*) AS c FROM custom_events").get(),
      ).toEqual({ c: 1 });
    } finally {
      db.close();
    }
  });

  it.each([
    [
      "long visit id",
      "UPDATE custom_events SET visit_id = printf('%0129d', 1)",
      /legacy_event_row_invalid/,
    ],
    [
      "name owner",
      "UPDATE custom_event_names SET site_pk = 2",
      /legacy_event_row_invalid/,
    ],
    [
      "long name",
      "UPDATE custom_event_names SET name = printf('%0121d', 1)",
      /legacy_event_name_invalid/,
    ],
  ])(
    "diagnoses invalid legacy rows before copying: %s",
    (_label, corrupt, error) => {
      const db = legacyDatabase();
      try {
        writeLegacyEvent(db, {
          sitePk: 1,
          siteId: "one",
          visitId: "v1",
          eventId: "a",
          eventName: "click",
          json: '{"a":1}',
          occurredAt: 10,
        });
        db.exec("PRAGMA foreign_keys = OFF");
        db.exec(corrupt);
        db.exec("PRAGMA foreign_keys = ON");
        expect(() => db.exec(m3Migration())).toThrow(error);
      } finally {
        db.close();
      }
    },
  );

  it("audits identity snapshots, reserved names and cost before upgrading", () => {
    const db = legacyDatabase();
    try {
      db.exec("UPDATE visits SET user_id = 'current' WHERE visit_id = 'v1'");
      const base = {
        sitePk: 1,
        siteId: "one",
        visitId: "v1",
        eventName: "click",
        json: '{"a":1}',
        occurredAt: 10,
      };
      writeLegacyEvent(db, { ...base, eventId: "same", userId: "current" });
      writeLegacyEvent(db, {
        ...base,
        eventId: "old-user",
        userId: "previous",
      });
      writeLegacyEvent(db, { ...base, eventId: "anon" });
      writeLegacyEvent(db, {
        ...base,
        visitId: "v2",
        sitePk: 2,
        siteId: "two",
        eventId: "orphan-user",
        userId: "only-snapshot",
      });
      writeLegacyEvent(db, {
        ...base,
        eventId: "legacy-purchase",
        eventName: "@purchase",
        sequence: 3,
      });
      writeLegacyEvent(db, { ...base, eventId: "at-name", eventName: "@x" });
      expect(db.prepare(EVENT_M3_AUDIT_SQL).get()).toEqual({
        events: 6,
        nodes: 12,
        userSnapshotMismatches: 2,
        userSnapshotOnly: 1,
        missingVisit: 0,
        reservedNameEvents: 2,
        systemNameEvents: 1,
        nonZeroSequence: 1,
        aeSynced: 0,
        invalidNames: 0,
        invalidRows: 0,
        exceedsStandardMigration: 0,
        estimatedRowsRead: 6 * 150 + 12 * 20,
      });
    } finally {
      db.close();
    }
  });
});
