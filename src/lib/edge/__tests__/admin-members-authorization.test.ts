import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { SESSION_COOKIE } from "@/lib/constants";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createSessionToken } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";
import { privateAdminRoutes } from "@/lib/hono/routes/private/admin";

describe("POST /api/private/admin/members authorization (SQLite integration)", () => {
  it("blocks non-admin team owners from directly adding arbitrary users or disclosing emails", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(readFileSync("./docs/schema.sql", "utf8"));
      const insertUser = db.prepare(
        "INSERT INTO users (id,email,name,username,system_role,preferences_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
      );
      insertUser.run(
        "user-alice",
        "alice@example.test",
        "Alice",
        "alice",
        "user",
        '{"timeZone":"UTC"}',
        10,
        10,
      );
      insertUser.run(
        "user-bob",
        "bob-canary@example.test",
        "Bob",
        "bob",
        "user",
        '{"timeZone":"UTC"}',
        20,
        20,
      );
      insertUser.run(
        "user-admin",
        "admin@example.test",
        "Admin",
        "admin",
        "admin",
        '{"timeZone":"UTC"}',
        5,
        5,
      );

      const env = {
        MAIN_SECRET: "local-repro-secret-1234567890123456",
        DB: createSqliteD1Database(db),
      } as Env;

      const aliceToken = await createSessionToken(env, {
        id: "user-alice",
        username: "alice",
        name: "Alice",
        systemRole: "user",
        passwordHash: null,
      });
      const adminToken = await createSessionToken(env, {
        id: "user-admin",
        username: "admin",
        name: "Admin",
        systemRole: "admin",
        passwordHash: null,
      });

      const createTeamRes = await privateAdminRoutes.fetch(
        new Request("https://app.test/teams", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `${SESSION_COOKIE}=${aliceToken}`,
          },
          body: JSON.stringify({ name: "Alice Team" }),
        }),
        env,
      );
      expect(createTeamRes.status).toBe(200);
      const createTeamJson = (await createTeamRes.json()) as {
        ok: boolean;
        data: { id: string };
      };
      const teamId = createTeamJson.data.id;

      for (const payload of [
        { teamId, identifier: "bob", role: "member" },
        { teamId, email: "bob-canary@example.test", role: "member" },
        { teamId, userId: "user-bob", role: "member" },
        { teamId, identifier: "nonexistent-user", role: "member" },
      ]) {
        const res = await privateAdminRoutes.fetch(
          new Request("https://app.test/members", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              cookie: `${SESSION_COOKIE}=${aliceToken}`,
            },
            body: JSON.stringify(payload),
          }),
          env,
        );
        const text = await res.text();
        expect(res.status).toBe(403);
        expect(text).not.toContain("bob-canary@example.test");
        expect(text).not.toContain("User not found");
      }

      const bobRow = db
        .prepare("SELECT * FROM team_members WHERE team_id=? AND user_id=?")
        .get(teamId, "user-bob");
      expect(bobRow).toBeUndefined();

      const selfEnsureRes = await privateAdminRoutes.fetch(
        new Request("https://app.test/members", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `${SESSION_COOKIE}=${aliceToken}`,
          },
          body: JSON.stringify({ teamId, userId: "user-alice" }),
        }),
        env,
      );
      expect(selfEnsureRes.status).toBe(200);

      const adminAddRes = await privateAdminRoutes.fetch(
        new Request("https://app.test/members", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `${SESSION_COOKIE}=${adminToken}`,
          },
          body: JSON.stringify({ teamId, identifier: "bob", role: "member" }),
        }),
        env,
      );
      expect(adminAddRes.status).toBe(200);
      const bobRowAfterAdmin = db
        .prepare("SELECT role FROM team_members WHERE team_id=? AND user_id=?")
        .get(teamId, "user-bob");
      expect(bobRowAfterAdmin).toEqual({ role: "member" });
    } finally {
      db.close();
    }
  });
});
