import { describe, expect, it } from "vitest";

import { createMigratedDatabase } from "./database";

describe("site annotations migration", () => {
  it("supports indexed half-open ranges, scoped ordering and lifecycle cleanup", () => {
    const db = createMigratedDatabase();
    try {
      db.exec(`
        INSERT INTO users (id, email) VALUES
          ('owner', 'owner@example.test'), ('author', 'author@example.test');
        INSERT INTO teams (id, name, slug, owner_user_id)
          VALUES ('team', 'Team', 'team', 'owner');
        INSERT INTO sites (id, team_id, name, domain) VALUES
          ('site', 'team', 'Site', 'example.test'),
          ('other', 'team', 'Other', 'other.test');
      `);
      const insert = db.prepare(`
        INSERT INTO annotations
          (id, site_id, occurred_at, title, source, external_id, created_by_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      insert.run("a", "site", 1000, "A", "manual", null, "author");
      insert.run("b", "site", 1000, "B", "manual", null, null);
      insert.run("c", "site", 2000, "C", "github", "deploy-1", null);
      insert.run("d", "other", 1000, "D", "github", "deploy-1", null);
      expect(() =>
        insert.run("e", "site", 3000, "E", "github", "deploy-1", null),
      ).toThrow();
      expect(() =>
        insert.run("e", "site", 3000, " ", "manual", null, null),
      ).toThrow();

      const query = `
        SELECT id FROM annotations
        WHERE site_id = ? AND occurred_at >= ? AND occurred_at < ?
        ORDER BY occurred_at, id
      `;
      expect(db.prepare(query).all("site", 1000, 2000)).toEqual([
        { id: "a" },
        { id: "b" },
      ]);
      expect(
        db.prepare("EXPLAIN QUERY PLAN " + query).all("site", 1000, 2000),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            detail: expect.stringContaining("idx_annotations_site_time"),
          }),
        ]),
      );

      db.exec("DELETE FROM users WHERE id = 'author'");
      expect(
        db
          .prepare("SELECT created_by_user_id FROM annotations WHERE id = 'a'")
          .get(),
      ).toEqual({ created_by_user_id: null });
      db.exec("DELETE FROM sites WHERE id = 'site'");
      expect(
        db.prepare("SELECT id FROM annotations ORDER BY id").all(),
      ).toEqual([{ id: "d" }]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
