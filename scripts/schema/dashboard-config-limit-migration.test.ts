import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { createFreshSchemaDatabase, loadMigrations } from "./database";

const MIGRATION_FILE = "0070_expand_dashboard_config_limit.sql";
const PREVIOUS_LIMIT = 262_144;
const NEW_LIMIT = 1_048_576;

const migration = readFileSync(
  new URL(`../../migrations/${MIGRATION_FILE}`, import.meta.url),
  "utf8",
);

function seedOwnerAndTeam(db: DatabaseSync) {
  db.exec(`
    INSERT INTO users (id, email, username, name) VALUES
      ('owner-1', 'owner1@example.test', 'owner1', 'Owner 1'),
      ('owner-2', 'owner2@example.test', 'owner2', 'Owner 2');
    INSERT INTO teams (id, name, slug, owner_user_id) VALUES
      ('team-1', 'Team 1', 'team-1', 'owner-1');
  `);
}

function pre0070Database() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  for (const item of loadMigrations().filter(
    ({ file }) => file < MIGRATION_FILE,
  )) {
    db.exec(item.sql);
  }
  seedOwnerAndTeam(db);
  return db;
}

function exactUtf8Payload(char: string, targetBytes: number): string {
  const charBytes = Buffer.byteLength(char, "utf8");
  const repeatCount = Math.floor(targetBytes / charBytes);
  const remainderBytes = targetBytes - repeatCount * charBytes;
  const payload = char.repeat(repeatCount) + "a".repeat(remainderBytes);
  expect(Buffer.byteLength(payload, "utf8")).toBe(targetBytes);
  return payload;
}

describe("0070 expand dashboard config_json CHECK limit migration", () => {
  it("preserves existing v0.8.0-compatible rows (including multibyte rows), constraints, and indexes while allowing up to 1 MiB UTF-8 configs", () => {
    using db = pre0070Database();

    const nearPreviousCap = JSON.stringify({
      version: 1,
      pad: "a".repeat(PREVIOUS_LIMIT - 30),
    });
    expect(nearPreviousCap.length).toBeLessThanOrEqual(PREVIOUS_LIMIT);

    // Worst-case pre-existing valid row under the old 262,144 code-point CHECK:
    // 262,144 4-byte UTF-8 code points = exactly 1,048,576 UTF-8 bytes.
    const maxLegacyMultibyte = "😀".repeat(PREVIOUS_LIMIT);
    expect(Array.from(maxLegacyMultibyte).length).toBe(PREVIOUS_LIMIT);
    expect(Buffer.byteLength(maxLegacyMultibyte, "utf8")).toBe(NEW_LIMIT);

    const seedRow = db.prepare(
      `
      INSERT INTO dashboards (
        id, owner_user_id, team_id, visibility, name, description, icon,
        config_json, config_version, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    );
    seedRow.run(
      "dash-personal",
      "owner-1",
      null,
      "private",
      "Personal Dashboard",
      "Legacy v0.8.0 row",
      "chart",
      nearPreviousCap,
      1,
      3,
      1_700_000_000,
      1_700_000_100,
    );
    seedRow.run(
      "dash-team",
      "owner-1",
      "team-1",
      "team",
      "Team Dashboard",
      "Shared row",
      "grid",
      '{"version":1,"cards":[]}',
      1,
      1,
      1_700_000_200,
      1_700_000_300,
    );
    seedRow.run(
      "dash-legacy-multibyte",
      "owner-1",
      null,
      "private",
      "Legacy Multibyte",
      "Max 4-byte UTF-8 legacy row",
      "sparkles",
      maxLegacyMultibyte,
      1,
      2,
      1_700_000_400,
      1_700_000_500,
    );

    const overOldLimit = "x".repeat(PREVIOUS_LIMIT + 1);
    expect(() =>
      db
        .prepare(
          "INSERT INTO dashboards (id, owner_user_id, name, config_json) VALUES (?, ?, ?, ?)",
        )
        .run("dash-too-big-pre", "owner-1", "Too big pre", overOldLimit),
    ).toThrow(/CHECK constraint failed/);

    const beforeRows = db.prepare("SELECT * FROM dashboards ORDER BY id").all();

    db.exec(migration);

    expect(db.prepare("SELECT * FROM dashboards ORDER BY id").all()).toEqual(
      beforeRows,
    );
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({
      integrity_check: "ok",
    });

    const indexes = db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'dashboards' AND sql IS NOT NULL ORDER BY name",
      )
      .all();
    expect(indexes).toEqual([
      { name: "idx_dashboards_owner_team_updated" },
      { name: "idx_dashboards_team_visibility_updated" },
    ]);

    // INSERT and UPDATE above 262,144 up to 1,048,576 bytes succeed.
    const mediumPayload = "m".repeat(300_000);
    const exactNewCap = "n".repeat(NEW_LIMIT);
    const overNewCap = "o".repeat(NEW_LIMIT + 1);

    const insert = db.prepare(
      "INSERT INTO dashboards (id, owner_user_id, team_id, visibility, name, config_json, config_version) VALUES (?, ?, ?, ?, ?, ?, 2)",
    );
    expect(() =>
      insert.run(
        "dash-large-insert",
        "owner-1",
        "team-1",
        "team",
        "Large Insert",
        mediumPayload,
      ),
    ).not.toThrow();
    expect(() =>
      insert.run(
        "dash-max-insert",
        "owner-1",
        null,
        "private",
        "Exact 1 MiB",
        exactNewCap,
      ),
    ).not.toThrow();
    expect(() =>
      insert.run(
        "dash-over-insert",
        "owner-1",
        null,
        "private",
        "Over 1 MiB",
        overNewCap,
      ),
    ).toThrow(/CHECK constraint failed/);

    const update = db.prepare(
      "UPDATE dashboards SET config_json = ?, config_version = 2, revision = revision + 1 WHERE id = ?",
    );
    expect(() => update.run(exactNewCap, "dash-personal")).not.toThrow();
    expect(() => update.run(overNewCap, "dash-personal")).toThrow(
      /CHECK constraint failed/,
    );

    // Existing table constraints remain intact.
    expect(() =>
      insert.run(
        "dash-invalid-visibility",
        "owner-1",
        null,
        "team",
        "Invalid personal team visibility",
        "{}",
      ),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      db.prepare("DELETE FROM users WHERE id = ?").run("owner-1"),
    ).toThrow(/FOREIGN KEY constraint failed/);

    // Deleting a team still cascades to team dashboards while preserving personal ones.
    db.prepare("DELETE FROM teams WHERE id = ?").run("team-1");
    expect(
      db
        .prepare("SELECT id FROM dashboards ORDER BY id")
        .all()
        .map((row) => row.id),
    ).toEqual(["dash-legacy-multibyte", "dash-max-insert", "dash-personal"]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it.each([
    [
      "migrated",
      () => {
        const db = pre0070Database();
        db.exec(migration);
        return db;
      },
    ],
    [
      "fresh",
      () => {
        const db = createFreshSchemaDatabase();
        seedOwnerAndTeam(db);
        return db;
      },
    ],
  ])(
    "enforces exact 1,048,576 UTF-8 byte boundary for multibyte characters on %s databases",
    (_mode, createDb) => {
      using db = createDb();

      const insert = db.prepare(
        "INSERT INTO dashboards (id, owner_user_id, name, config_json, config_version) VALUES (?, ?, ?, ?, 2)",
      );
      const update = db.prepare(
        "UPDATE dashboards SET config_json = ?, revision = revision + 1 WHERE id = ?",
      );

      insert.run("dash-target", "owner-1", "Update target", "{}");

      const boundaryCases = [
        { label: "ascii-1b", char: "a" },
        { label: "latin-2b", char: "é" },
        { label: "cjk-3b", char: "中" },
        { label: "emoji-4b", char: "😀" },
      ] as const;

      for (const { label, char } of boundaryCases) {
        const exactBytes = exactUtf8Payload(char, NEW_LIMIT);
        const oneByteOver = exactBytes + "a";
        expect(Buffer.byteLength(oneByteOver, "utf8")).toBe(NEW_LIMIT + 1);

        expect(() =>
          insert.run(
            `dash-ok-${label}`,
            "owner-1",
            `Exact ${label}`,
            exactBytes,
          ),
        ).not.toThrow();
        expect(() =>
          insert.run(
            `dash-over-${label}`,
            "owner-1",
            `Over ${label}`,
            oneByteOver,
          ),
        ).toThrow(/CHECK constraint failed/);

        expect(() => update.run(exactBytes, "dash-target")).not.toThrow();
        expect(() => update.run(oneByteOver, "dash-target")).toThrow(
          /CHECK constraint failed/,
        );
      }

      // 350,000 Chinese characters are 350,000 Unicode code points (< 1,048,576)
      // but 1,050,000 UTF-8 bytes (> 1,048,576) and must be rejected.
      const cjkOverBytes = "中".repeat(350_000);
      expect(cjkOverBytes.length).toBe(350_000);
      expect(Buffer.byteLength(cjkOverBytes, "utf8")).toBe(1_050_000);
      expect(() =>
        insert.run("dash-cjk-350k", "owner-1", "CJK 350k", cjkOverBytes),
      ).toThrow(/CHECK constraint failed/);
      expect(() => update.run(cjkOverBytes, "dash-target")).toThrow(
        /CHECK constraint failed/,
      );

      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({
        integrity_check: "ok",
      });
    },
  );

  it("refuses to silently discard existing triggers, unexpected indexes, or incoming foreign keys", () => {
    {
      using db = pre0070Database();
      db.exec(`
        CREATE TABLE audit_log (dashboard_id TEXT NOT NULL);
        CREATE TRIGGER custom_dashboard_audit AFTER INSERT ON dashboards
        BEGIN INSERT INTO audit_log VALUES (new.id); END;
      `);
      expect(() => db.exec("BEGIN;" + migration + "COMMIT;")).toThrow(
        /unsupported_schema_objects/,
      );
      db.exec("ROLLBACK");
    }

    {
      using db = pre0070Database();
      db.exec("CREATE INDEX custom_dashboard_idx ON dashboards(name)");
      expect(() => db.exec("BEGIN;" + migration + "COMMIT;")).toThrow(
        /unsupported_schema_objects/,
      );
      db.exec("ROLLBACK");
    }

    {
      using db = pre0070Database();
      db.exec(`
        CREATE TABLE custom_dashboard_child (
          dashboard_id TEXT NOT NULL REFERENCES "DASHBOARDS"(id) ON DELETE CASCADE
        );
      `);
      expect(() => db.exec("BEGIN;" + migration + "COMMIT;")).toThrow(
        /unsupported_schema_objects/,
      );
      db.exec("ROLLBACK");
    }
  });

  it("never inspects D1 internal _cf_ tables", () => {
    using db = pre0070Database();
    db.exec(
      "CREATE TABLE _cf_KV (dashboard_id TEXT REFERENCES dashboards(id))",
    );
    expect(() => db.exec(migration)).not.toThrow();
  });
});
