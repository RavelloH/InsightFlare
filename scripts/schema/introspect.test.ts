import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { createMigratedDatabase, loadMigrations } from "./database";
import { generateSchemaSql } from "./generate-sql";
import { generateSchemaTypes } from "./generate-types";
import { introspectSchema } from "./introspect";

describe("SQLite schema introspection", () => {
  it("reads final metadata after rebuilds, ALTERs, and indexes", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE parents (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
        INSERT INTO parents (name) VALUES ('key');
        CREATE TABLE records_old (a TEXT, b INTEGER, name TEXT);
        INSERT INTO records_old VALUES ('key', 1, 'old');
        CREATE TABLE records_new (
          a TEXT NOT NULL,
          b INTEGER NOT NULL,
          name TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          PRIMARY KEY (a, b),
          FOREIGN KEY (a) REFERENCES parents(name) ON DELETE CASCADE
        );
        INSERT INTO records_new (a, b, name) SELECT a, b, name FROM records_old;
        DROP TABLE records_old;
        ALTER TABLE records_new RENAME TO records;
        ALTER TABLE records ADD COLUMN note TEXT DEFAULT 'added';
        CREATE UNIQUE INDEX records_unique_pair ON records(a, b);
        CREATE INDEX records_partial ON records(name, b) WHERE name IS NOT NULL;
        CREATE INDEX records_expression ON records(lower(name));
        CREATE VIEW record_names AS SELECT name, created_at FROM records;
      `);

      const schema = introspectSchema(db);
      const records = schema.find((item) => item.name === "records")!;
      const view = schema.find((item) => item.name === "record_names")!;

      expect(records.kind).toBe("table");
      expect(records.primaryKey).toEqual(["a", "b"]);
      expect(
        records.columns.find((column) => column.sqlName === "a"),
      ).toMatchObject({
        declaredType: "TEXT",
        affinity: "text",
        nullable: false,
        primaryKeyPosition: 1,
      });
      expect(
        records.columns.find((column) => column.sqlName === "name")?.nullable,
      ).toBe(true);
      expect(
        records.columns.find((column) => column.sqlName === "created_at")
          ?.defaultSql,
      ).toBe("unixepoch()");
      expect(
        records.columns.find((column) => column.sqlName === "note")?.defaultSql,
      ).toBe("'added'");
      expect(records.indexes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "records_unique_pair",
            unique: true,
            columns: ["a", "b"],
          }),
          expect.objectContaining({
            name: "records_partial",
            partial: true,
            columns: ["name", "b"],
          }),
          expect.objectContaining({
            name: "records_expression",
            columns: [null],
            rawExpressionSql: expect.stringContaining("lower(name)"),
          }),
        ]),
      );
      expect(records.foreignKeys).toEqual([
        expect.objectContaining({
          from: "a",
          toTable: "parents",
          toColumn: "name",
          onDelete: "CASCADE",
        }),
      ]);
      expect(view).toMatchObject({
        kind: "view",
        columns: [{ sqlName: "name" }, { sqlName: "created_at" }],
        indexes: [],
        foreignKeys: [],
      });
      expect(db.prepare("SELECT name FROM records").get()).toEqual({
        name: "old",
      });
    } finally {
      db.close();
    }
  });

  it("replays the migration source once and emits deterministic outputs", () => {
    const db = createMigratedDatabase();
    try {
      const schema = introspectSchema(db);
      expect(schema.length).toBeGreaterThan(0);
      expect(generateSchemaTypes(schema)).toBe(
        generateSchemaTypes(introspectSchema(db)),
      );
      const names = loadMigrations().map(({ file }) => file);
      const sql = generateSchemaSql(db, schema, names);
      const fresh = createMigratedDatabase();
      const initialized = new DatabaseSync(":memory:");
      try {
        expect(sql).toBe(
          generateSchemaSql(fresh, introspectSchema(fresh), names),
        );
        expect(sql + "\n").toBe(
          readFileSync("docs/schema.sql", "utf8").replaceAll("\r\n", "\n"),
        );
        initialized.exec(sql);
        db.exec(
          "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
        );
        for (const name of names)
          db.prepare("INSERT INTO d1_migrations(name) VALUES (?)").run(name);
        expect(introspectSchema(initialized)).toEqual(introspectSchema(db));
        const objects = (database: DatabaseSync) =>
          database
            .prepare(
              "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
            )
            .all()
            .map((row) => ({
              ...row,
              sql: String(row.sql)
                .replace(/\s+/g, " ")
                .replace(/\s*([(),])\s*/g, "$1")
                .trim(),
            }));
        expect(objects(initialized)).toEqual(objects(db));
        for (const table of introspectSchema(db).filter(
          (item) => item.kind === "table",
        )) {
          const name = '"' + table.name.replaceAll('"', '""') + '"';
          const rows = (database: DatabaseSync) =>
            database
              .prepare(`SELECT * FROM ${name}`)
              .all()
              .map((row) => {
                if (
                  table.name === "scheduled_task_schedule_state" ||
                  table.name === "d1_migrations"
                ) {
                  const field =
                    table.name === "d1_migrations"
                      ? "applied_at"
                      : "updated_at";
                  const value = row[field];
                  const seconds =
                    typeof value === "number"
                      ? value
                      : Date.parse(String(value) + "Z") / 1000;
                  expect(Math.abs(Date.now() / 1000 - seconds)).toBeLessThan(
                    60,
                  );
                  if (table.name === "scheduled_task_schedule_state") {
                    expect(
                      Math.abs(
                        Date.now() / 1000 - Number(row.schedule_anchor_at),
                      ),
                    ).toBeLessThan(60);
                    return {
                      ...row,
                      [field]: "initialization time",
                      schedule_anchor_at: "initialization time",
                      ...(row.task_key === "performance_report"
                        ? (expect(row.next_run_at).toBe(
                            (Math.floor(Number(row.schedule_anchor_at) / 1800) +
                              1) *
                              1800,
                          ),
                          { next_run_at: "next half hour" })
                        : {}),
                    };
                  }
                  return { ...row, [field]: "initialization time" };
                }
                return row;
              })
              .map((row) => JSON.stringify(row))
              .sort();
          expect(rows(initialized)).toEqual(rows(db));
        }
        expect(
          initialized
            .prepare("SELECT * FROM sqlite_sequence ORDER BY name")
            .all(),
        ).toEqual(
          db.prepare("SELECT * FROM sqlite_sequence ORDER BY name").all(),
        );
        expect(initialized.prepare("PRAGMA foreign_key_check").all()).toEqual(
          [],
        );
        expect(initialized.prepare("PRAGMA integrity_check").get()).toEqual({
          integrity_check: "ok",
        });
        for (const database of [db, initialized]) {
          database.exec(
            "ALTER TABLE scheduled_task_schedule_state ADD COLUMN test_revision INTEGER NOT NULL DEFAULT 0",
          );
          database.exec(
            "UPDATE scheduled_task_schedule_state SET test_revision=1 WHERE task_key='notification_tick'",
          );
          database
            .prepare("INSERT INTO d1_migrations(name) VALUES (?)")
            .run("9999_test.sql");
        }
        expect(objects(initialized)).toEqual(objects(db));
        expect(
          initialized
            .prepare("SELECT id,name FROM d1_migrations ORDER BY id")
            .all(),
        ).toEqual(
          db.prepare("SELECT id,name FROM d1_migrations ORDER BY id").all(),
        );
        expect(
          initialized
            .prepare(
              "SELECT task_key,test_revision FROM scheduled_task_schedule_state ORDER BY task_key",
            )
            .all(),
        ).toEqual(
          db
            .prepare(
              "SELECT task_key,test_revision FROM scheduled_task_schedule_state ORDER BY task_key",
            )
            .all(),
        );
      } finally {
        fresh.close();
        initialized.close();
      }
    } finally {
      db.close();
    }
  });
});

describe("Event M3 foundation migration", () => {
  it("keeps system names shared and isolates ordinary names and paths", () => {
    // This is the historical 0059 payload CHECK, not P9's generic schema.
    const db = new DatabaseSync(":memory:");
    try {
      for (const migration of loadMigrations().filter(
        ({ file }) => file <= "0059_event_m3_foundation.sql",
      ))
        db.exec(migration.sql);
      db.exec(
        "INSERT INTO site_identities(site_pk, site_id) VALUES (101, 'm3-one'), (102, 'm3-two')",
      );
      const name = db.prepare(
        "INSERT INTO event_names(site_pk,name) VALUES (?,?)",
      );
      const a = Number(name.run(101, "click").lastInsertRowid);
      const b = Number(name.run(102, "click").lastInsertRowid);
      expect(a).toBeGreaterThan(0);
      expect(b).toBeGreaterThan(a);
      expect(() => name.run(101, "click")).toThrow();
      const insert = db.prepare(`
        INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,
          source,visit_id,session_id,properties_json,node_count,payload_bytes)
        VALUES (?,?,?,1000,1001,'browser',?,?,?,1,2)
      `);
      insert.run(101, "same", a, "not-yet-persisted", null, "{}");
      insert.run(102, "same", b, null, "session", "{}");
      insert.run(
        101,
        "purchase",
        -1,
        null,
        null,
        '{"orderId":"o","currency":"USD","amountMinor":123}',
      );
      insert.run(
        102,
        "purchase",
        -1,
        null,
        null,
        '{"orderId":"o","currency":"USD","amountMinor":5}',
      );
      // System facts need typed business keys; one order per site.
      expect(() => insert.run(102, "untyped", -1, null, null, "{}")).toThrow(
        /CHECK constraint failed/,
      );
      expect(() =>
        insert.run(
          102,
          "same-order",
          -1,
          null,
          null,
          '{"orderId":"o","currency":"USD","amountMinor":5}',
        ),
      ).toThrow(/idx_events_purchase_order/);
      expect(() =>
        insert.run(
          102,
          "refund-without-id",
          -2,
          null,
          null,
          '{"orderId":"o","currency":"USD","amountMinor":5}',
        ),
      ).toThrow(/CHECK constraint failed/);
      expect(() => insert.run(101, "same", a, null, null, "{}")).toThrow();
      expect(() => insert.run(101, "wrong", b, null, null, "{}")).toThrow();
      expect(() => insert.run(101, "unknown", -99, null, null, "{}")).toThrow();
      expect(() => insert.run(101, "zero", 0, null, null, "{}")).toThrow();
      expect(() =>
        insert.run(101, "mixed", a, "visit", "session", "{}"),
      ).toThrow();
      expect(() => insert.run(101, "bad", a, null, null, "[]")).toThrow();
      expect(
        db
          .prepare(
            "SELECT purchase_amount_minor_gen AS amount FROM events WHERE site_pk=101 AND event_name_id=-1",
          )
          .get(),
      ).toEqual({ amount: 123 });
      db.exec(
        "INSERT INTO event_property_paths(id,site_pk,path) VALUES (1001,101,'/status'),(1002,102,'/status')",
      );
      const def = db.prepare(
        "INSERT INTO event_property_definitions(site_pk,event_name_id,path_id,value_type) VALUES (?,?,?,1)",
      );
      def.run(101, a, 1001);
      expect(() => def.run(101, b, 1001)).toThrow();
      expect(() => def.run(101, a, 1002)).toThrow();
      const value = db.prepare(
        "INSERT INTO event_property_value_catalog(site_pk,event_name_id,path_id,value_type,value_json) VALUES (?,?,?,1,?)",
      );
      value.run(101, a, 1001, '"ok"');
      expect(() => value.run(102, b, 1001, '"ok"')).toThrow();
      expect(() => value.run(101, a, 1001, "12")).toThrow();
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("supports stable timestamp keysets and preserves coverage independence", () => {
    const db = createMigratedDatabase();
    try {
      db.exec(`
        INSERT INTO site_identities(site_pk,site_id) VALUES(101,'m3-one');
        INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes)
        VALUES (101,'one',-1,1000,1001,'server','{"orderId":"o1","amountMinor":1,"currency":"USD"}',4,2),
               (101,'two',-1,1000,1002,'server','{"orderId":"o2","amountMinor":1,"currency":"USD"}',4,2),
               (101,'three',-1,1001,1002,'server','{"orderId":"o3","amountMinor":1,"currency":"USD"}',4,2);
        INSERT INTO event_hourly_rollups(site_pk,event_name_id,hour_bucket,event_count,count_complete,input_cutoff_ms)
        VALUES (101,-1,0,3,1,1002);
        INSERT INTO event_hourly_aggregation_state(site_pk) VALUES(101);
        INSERT INTO event_dirty_hours(site_pk,hour_bucket) VALUES(101,0);
      `);
      const query =
        "SELECT event_pk FROM events WHERE site_pk=101 AND event_name_id=-1 AND (occurred_at,event_pk)>(?,?) ORDER BY occurred_at,event_pk LIMIT 2";
      expect(db.prepare(query).all(1000, 1)).toEqual([
        { event_pk: 2 },
        { event_pk: 3 },
      ]);
      const plan = db.prepare("EXPLAIN QUERY PLAN " + query).all(1000, 1);
      expect(plan).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            detail: expect.stringContaining("idx_events_site_name_time"),
          }),
        ]),
      );
      expect(
        plan.some((row) => String(row.detail).includes("TEMP B-TREE")),
      ).toBe(false);
      expect(
        db
          .prepare(
            "SELECT count_complete,field_stats_complete FROM event_hourly_rollups",
          )
          .get(),
      ).toEqual({ count_complete: 1, field_stats_complete: 0 });
      expect(() =>
        db.exec(
          "UPDATE event_hourly_aggregation_state SET claim_token='incomplete' WHERE site_pk=101",
        ),
      ).toThrow();
      expect(() =>
        db.exec(
          "INSERT INTO event_dirty_hours(site_pk,hour_bucket) VALUES(101,0)",
        ),
      ).toThrow();
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("adds the new tables without dropping the legacy schema on upgrade", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const migrations = loadMigrations();
      const m3 = migrations.find(
        (m) => m.file === "0059_event_m3_foundation.sql",
      )!;
      for (const migration of migrations.filter((m) => m.file < m3.file))
        db.exec(migration.sql);
      const before = db
        .prepare(
          "SELECT name,sql FROM sqlite_master WHERE name LIKE 'custom_event%' ORDER BY name",
        )
        .all();
      expect(before.length).toBeGreaterThan(0);
      db.exec(m3.sql);
      expect(
        db
          .prepare(
            "SELECT name,sql FROM sqlite_master WHERE name LIKE 'custom_event%' ORDER BY name",
          )
          .all(),
      ).toEqual(before);
      expect(
        db.prepare("SELECT id,name FROM event_names ORDER BY id").all(),
      ).toEqual([
        { id: -2, name: "@refund" },
        { id: -1, name: "@purchase" },
      ]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
