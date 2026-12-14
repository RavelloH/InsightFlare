// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createSessionToken } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";
import { integrations } from "@/lib/hono/routes/integrations";
import { canonicalOrigin } from "@/lib/instance-origin";

import { opaque } from "./core";
import { readInstance } from "./instance";
it("requires exact HTTPS origins", () => {
  for (const value of [
    "https://[",
    "https://EXAMPLE.org",
    "https://a.org/",
    "https://a.org:443",
    "http://a.org",
    "https://user@example.org",
    "https://a.org?x",
    "https://a.org#",
    "https://a.org/path",
  ])
    expect(canonicalOrigin(value)).toBe(false);
  expect(canonicalOrigin("https://example.workers.dev:8443")).toBe(true);
});
it("fails closed when an existing instance has no epoch", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.prepare(
      "INSERT INTO configs(config_key,value_json) VALUES('instance',?)",
    ).run(JSON.stringify({ publicOrigin: "https://primary.example.org" }));
    await expect(
      readInstance({ DB: createSqliteD1Database(db) } as Env),
    ).rejects.toThrow("invalid_instance");
  } finally {
    db.close();
  }
});
it("requires admin confirmation, serializes initialization and invalidates old authority across ABA", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(
      "INSERT INTO users(id,email,username) VALUES('u','test@example.org','test')",
    );
    const env = {
      DB: createSqliteD1Database(db),
      MAIN_SECRET: opaque(),
    } as Env;
    const cookie =
      "if_session=" +
      (await createSessionToken(env, {
        id: "u",
        username: "test",
        passwordHash: null,
        name: null,
        systemRole: "user",
      }));
    const a = "https://primary.example.org",
      b = "https://secondary.example.org";
    const post = (
      origin: string,
      payload: object,
      override: Record<string, string> = {},
    ) =>
      integrations.request(
        origin + "/oauth/instance",
        {
          method: "POST",
          headers: {
            cookie,
            origin,
            "x-insightflare-action": "instance",
            "content-type": "application/json",
            ...override,
          },
          body: JSON.stringify(payload),
        },
        env,
      );
    const change = (publicOrigin: string, previous: string | null) => ({
      action: "origin",
      publicOrigin,
      previous,
      confirm: true,
    });
    const settings = (origin: string) =>
      integrations.request(
        origin + "/oauth/instance",
        { headers: { cookie } },
        env,
      );
    const first = change(a, null);
    expect((await settings(a)).status).toBe(403);
    expect((await post(a, first)).status).toBe(403);
    db.exec("UPDATE users SET system_role='admin'");
    expect((await post(a, first, { cookie: "" })).status).toBe(403);
    expect((await post(a, first, { origin: b })).status).toBe(403);
    expect(
      (
        await post(a, change(b, null), {
          "x-forwarded-host": "secondary.example.org",
        })
      ).status,
    ).toBe(409);
    expect(
      (await post(a, first, { authorization: "Bearer other" })).status,
    ).toBe(403);
    expect(
      (await post(a, first, { "content-type": "text/plain" })).status,
    ).toBe(400);
    expect((await post(a, { ...first, confirm: false })).status).toBe(400);
    expect(await readInstance(env)).toBeNull();
    expect(await (await settings(a)).json()).toEqual({
      candidate: a,
      publicOrigin: null,
      epoch: null,
      clients: [],
    });
    expect(
      (await Promise.all([post(a, first), post(a, first)]))
        .map((r) => r.status)
        .sort(),
    ).toEqual([200, 409]);
    const initial = (await readInstance(env))!;
    const client = {
      client_id: "manual:test",
      client_name: "test",
      redirect_uris: ["https://app.example.org/cb"],
    };
    expect((await post(b, { action: "register", client })).status).toBe(409);
    expect((await post(a, { action: "register", client })).status).toBe(200);
    const snapshot = await settings(b);
    expect(snapshot.headers.get("cache-control")).toBe("no-store");
    expect(await snapshot.json()).toMatchObject({
      candidate: b,
      publicOrigin: a,
      epoch: initial.epoch,
      clients: [{ id: client.client_id, name: client.client_name }],
    });
    expect((await post(a, { action: "register", client })).status).toBe(409);
    db.exec(`INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','T','team','u');
 INSERT INTO team_members(team_id,user_id) VALUES('t','u');
 INSERT INTO oauth_grants(id,client_id,user_id,team_id,resource,redirect_uri,scope,expires_at) VALUES('g','manual:test','u','t','https://primary.example.org/mcp','https://app.example.org/cb','analytics:read',unixepoch()+600);
 INSERT INTO oauth_consents(hash,client_id,user_id,session_hash,request_json,expires_at) VALUES('p','manual:test','u','x','{}',unixepoch()+600);
 INSERT INTO oauth_login_requests(hash,client_id,request_params,expires_at) VALUES('l','manual:test','a',unixepoch()+600);
 CREATE TRIGGER fail_switch BEFORE DELETE ON oauth_consents BEGIN SELECT RAISE(ABORT,'rollback');END;`);
    const switchTo = change(b, initial.epoch);
    expect((await post(b, switchTo)).status).toBe(503);
    expect(await readInstance(env)).toEqual(initial);
    expect(
      db.prepare("SELECT revoked_at FROM oauth_grants").get()?.revoked_at,
    ).toBeNull();
    db.exec("DROP TRIGGER fail_switch");
    expect((await post(b, switchTo)).status).toBe(200);
    expect(
      (await post(a, change(a, (await readInstance(env))!.epoch))).status,
    ).toBe(200);
    expect((await readInstance(env))!.epoch).not.toBe(initial.epoch);
    expect((await post(b, switchTo)).status).toBe(409);
    expect(
      db.prepare("SELECT revoked_at FROM oauth_grants").get()?.revoked_at,
    ).toBeTruthy();
    for (const table of ["oauth_consents", "oauth_login_requests"])
      expect(db.prepare("SELECT count(*) AS n FROM " + table).get()?.n).toBe(0);
    expect(
      (
        await post(a, {
          action: "disable",
          id: client.client_id,
          confirm: true,
        })
      ).status,
    ).toBe(200);
    expect((await post(a, { action: "register", client })).status).toBe(409);
  } finally {
    db.close();
  }
});
