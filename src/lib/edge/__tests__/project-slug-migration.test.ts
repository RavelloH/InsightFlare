import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

const MIGRATIONS_DIR = resolve(process.cwd(), "migrations");

function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith(".sql"))
    .sort();
}

function applyMigrations(db: DatabaseSync, files: readonly string[]): void {
  for (const file of files) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
  }
}

describe("Project slug migration", () => {
  let db: DatabaseSync | null = null;

  afterEach(() => {
    db?.close();
    db = null;
  });

  it("backfills stable team-scoped routes without changing site identities or domains", () => {
    db = new DatabaseSync(":memory:");
    const files = migrationFiles();
    const beforeIdentityMigration = files.filter(
      (file) => file <= "0038_drop_remaining_redundant_indexes.sql",
    );
    const afterIdentityMigration = files.filter(
      (file) =>
        file > "0038_drop_remaining_redundant_indexes.sql" &&
        file < "0062_project_model.sql",
    );
    applyMigrations(db, beforeIdentityMigration);

    db.prepare(
      "INSERT INTO users (id, email) VALUES ('user-1', 'owner-1@example.test'), ('user-2', 'owner-2@example.test')",
    ).run();
    db.prepare(
      "INSERT INTO teams (id, name, slug, owner_user_id) VALUES ('team-1', 'Team 1', 'team-1', 'user-1'), ('team-2', 'Team 2', 'team-2', 'user-2')",
    ).run();
    db.prepare(
      `
        INSERT INTO sites (id, team_id, name, domain, created_at) VALUES
          ('legacy-new', 'team-1', 'New docs', 'Docs.Example.com', 20),
          ('legacy-old', 'team-1', 'Old docs', 'docs.example.com', 10),
          ('empty-new', 'team-1', 'New server', '', 30),
          ('abcdefgh-old', 'team-1', 'Old empty', '', 5),
          ('abcdefgh-new', 'team-1', 'New empty', '', 6),
          ('foo-bar', 'team-1', 'ID route', 'other.example', 7),
          ('domain-slug', 'team-1', 'Domain route', 'foo-bar', 8),
          ('cross-team', 'team-2', 'Other team docs', 'docs.example.com', 40),
          ('unicode', 'team-2', 'Unicode domain', '中文.example.com', 41),
          ('kelvin', 'team-2', 'Kelvin', char(8490) || '.example', 42),
          ('dotted-i', 'team-2', 'Dotted I', char(304) || 'abc.example', 43),
          ('long-domain', 'team-2', 'Long domain', replace(hex(zeroblob(127)), '0', 'a') || 'b', 44),
          ('long-domain-duplicate', 'team-2', 'Duplicate', replace(hex(zeroblob(127)), '0', 'a') || 'b', 44),
          ('suffix-owner', 'team-1', 'Suffix owner', 'foo-bar-legacy-domainslug', 45)
      `,
    ).run();

    applyMigrations(db, afterIdentityMigration);
    db.exec(
      "UPDATE sites SET public_enabled=1, public_slug='shared' WHERE id='legacy-new'",
    );
    db.exec(
      "INSERT INTO team_members(team_id,user_id,role) VALUES('team-1','user-1','owner')",
    );
    const identitiesBefore = db
      .prepare(
        "SELECT site_id AS siteId, site_pk AS sitePk FROM site_identities ORDER BY site_id",
      )
      .all();
    const domainsBefore = db
      .prepare("SELECT id, domain FROM sites ORDER BY id")
      .all();

    db.exec(
      readFileSync(join(MIGRATIONS_DIR, "0062_project_model.sql"), "utf8"),
    );

    expect(db.prepare("SELECT DISTINCT project_type FROM sites").all()).toEqual(
      [{ project_type: "web" }],
    );
    expect(
      db
        .prepare(
          "SELECT public_enabled, public_slug FROM sites WHERE id='legacy-new'",
        )
        .get(),
    ).toEqual({ public_enabled: 1, public_slug: "shared" });
    expect(
      db
        .prepare(
          "SELECT role FROM team_members WHERE team_id='team-1' AND user_id='user-1'",
        )
        .get(),
    ).toEqual({ role: "owner" });
    const rows = db
      .prepare(
        "SELECT id, team_id AS teamId, domain, project_slug AS projectSlug FROM sites ORDER BY id",
      )
      .all() as Array<{
      id: string;
      teamId: string;
      domain: string;
      projectSlug: string;
    }>;
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect(byId.get("legacy-new")?.projectSlug).toBe("docs-example-com");
    expect(byId.get("legacy-old")?.projectSlug).toBe(
      "docs-example-com-legacy-legacyold",
    );
    expect(byId.get("empty-new")?.projectSlug).toBe("empty-ne");
    expect(byId.get("abcdefgh-new")?.projectSlug).toBe("abcdefgh");
    expect(byId.get("abcdefgh-old")?.projectSlug).toBe(
      "abcdefgh-legacy-abcdefghold",
    );
    expect(byId.get("domain-slug")?.projectSlug).toBe("domain-slug");
    expect(byId.get("cross-team")?.projectSlug).toBe("docs-example-com");
    expect(byId.get("unicode")?.projectSlug).toBe("example-com");
    expect(byId.get("kelvin")?.projectSlug).toBe("k-example");
    expect(byId.get("dotted-i")?.projectSlug).toBe("i-abc-example");
    expect(byId.get("long-domain")?.projectSlug).toBe("a".repeat(254) + "b");
    expect(byId.get("long-domain-duplicate")?.projectSlug).toBe(
      "a".repeat(200) + "-legacy-longdomainduplicate",
    );
    expect(byId.get("suffix-owner")?.projectSlug).toBe(
      "foo-bar-legacy-domainslug",
    );
    expect(rows.every((row) => row.projectSlug.length > 0)).toBe(true);
    expect(
      db.prepare("SELECT id, domain FROM sites ORDER BY id").all(),
    ).toEqual(domainsBefore);
    expect(
      db
        .prepare(
          "SELECT site_id AS siteId, site_pk AS sitePk FROM site_identities ORDER BY site_id",
        )
        .all(),
    ).toEqual(identitiesBefore);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      db
        .prepare(
          `
            SELECT slug_owner.id
            FROM sites AS slug_owner
            INNER JOIN sites AS id_owner
              ON id_owner.team_id = slug_owner.team_id
              AND id_owner.id = slug_owner.project_slug
              AND id_owner.id <> slug_owner.id
          `,
        )
        .all(),
    ).toEqual([]);
  });

  it("installs fresh with Web defaults and a closed storage type set", () => {
    db = new DatabaseSync(":memory:");
    applyMigrations(db, migrationFiles());
    db.exec(
      "INSERT INTO users(id,email) VALUES('u','u@example.test'); INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u'); INSERT INTO sites(id,team_id,name,domain) VALUES('p','t','Web','example.test')",
    );
    expect(
      db.prepare("SELECT project_type FROM sites WHERE id='p'").get(),
    ).toEqual({ project_type: "web" });
    const update = db.prepare("UPDATE sites SET project_type=? WHERE id='p'");
    for (const type of ["web", "app", "server"])
      expect(() => update.run(type)).not.toThrow();
    for (const type of ["other", "", "WEB", null])
      expect(() => update.run(type)).toThrow(/constraint failed/i);
  });

  it("enforces uniqueness within a team while allowing the same slug in another team", () => {
    db = new DatabaseSync(":memory:");
    const files = migrationFiles();
    applyMigrations(
      db,
      files.filter((file) => file < "0062_project_model.sql"),
    );
    db.prepare(
      "INSERT INTO users (id, email) VALUES ('user-1', 'owner-1@example.test'), ('user-2', 'owner-2@example.test')",
    ).run();
    db.prepare(
      "INSERT INTO teams (id, name, slug, owner_user_id) VALUES ('team-1', 'Team 1', 'team-1', 'user-1'), ('team-2', 'Team 2', 'team-2', 'user-2')",
    ).run();
    db.prepare(
      "INSERT INTO sites (id, team_id, name, domain) VALUES ('site-1', 'team-1', 'One', 'one.example'), ('site-2', 'team-2', 'Two', 'two.example')",
    ).run();
    db.exec(
      readFileSync(join(MIGRATIONS_DIR, "0062_project_model.sql"), "utf8"),
    );

    expect(() =>
      db!
        .prepare(
          "INSERT INTO sites (id, team_id, name, domain, project_slug) VALUES ('duplicate', 'team-1', 'Duplicate', '', 'one-example')",
        )
        .run(),
    ).toThrow(/UNIQUE constraint failed/);
    expect(() =>
      db!
        .prepare(
          "INSERT INTO sites (id, team_id, name, domain, project_slug) VALUES ('other-team', 'team-2', 'Other', '', 'one-example')",
        )
        .run(),
    ).not.toThrow();
  });
});
