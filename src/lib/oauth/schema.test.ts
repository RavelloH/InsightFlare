// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { expect, it } from "vitest";

import { loadMigrations } from "../../../scripts/schema/database";

for (const mode of ["install", "upgrade"]) {
  it("preserves membership and isolates grant sites on " + mode, () => {
    const db = new DatabaseSync(":memory:");
    try {
      const migrations = loadMigrations();
      if (mode === "install") db.exec(readFileSync("docs/schema.sql", "utf8"));
      else
        for (const migration of migrations)
          if (migration.file < "0052") db.exec(migration.sql);
      db.exec(`PRAGMA foreign_keys=ON;
 INSERT INTO users(id,email) VALUES('u','u@example.org');
 INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
 INSERT INTO team_members(team_id,user_id) VALUES('t','u');
 INSERT INTO sites(id,team_id,name,domain) VALUES('s','t','Site','example.org');`);
      if (mode === "upgrade")
        for (const migration of migrations)
          if (migration.file >= "0052") db.exec(migration.sql);
      db.exec(`INSERT INTO oauth_clients(id,name,redirects,registration,expires_at) VALUES('c','client','[]','manual',1);
 INSERT INTO oauth_grants(id,client_id,user_id,access_mode,resource,redirect_uri,scope,expires_at) VALUES('g','c','u','sites','https://example.org/mcp','https://example.org','analytics:read',1);
 INSERT INTO oauth_grant_sites VALUES('g','s','t');
 DELETE FROM sites WHERE id='s';`);
      expect(db.prepare("SELECT * FROM oauth_grant_sites").all()).toEqual([]);
      expect(db.prepare("SELECT id FROM oauth_grants").get()).toEqual({
        id: "g",
      });
      db.exec("DELETE FROM team_members");
      expect(db.prepare("SELECT id FROM oauth_grants").get()).toEqual({
        id: "g",
      });
      db.exec("DELETE FROM teams WHERE id='t'; DELETE FROM users WHERE id='u'");
      expect(db.prepare("SELECT * FROM oauth_grants").all()).toEqual([]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });
}
