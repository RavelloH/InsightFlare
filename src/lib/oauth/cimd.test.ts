// @vitest-environment node
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, expect, it, vi } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createSessionToken } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";
import { integrations } from "@/lib/hono/routes/integrations";

import { loadMigrations } from "../../../scripts/schema/database";
import {
  authenticateDocumentClient,
  ensureDocumentClient,
  verifiedClient,
} from "./cimd";
import { digest, opaque } from "./core";
import { supported } from "./scopes";
import { OAuthStore } from "./store";
afterEach(() => vi.unstubAllGlobals());
const id = "https://chatgpt.com/oauth/codex/client.json";
const doc = {
  client_id: id,
  redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};
it("never fetches caller URLs or follows metadata redirects; rejects mismatches, oversized responses and identity drift", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  for (const candidate of [
    "http://localhost/x",
    id + "?x",
    id + "#x",
    "https://127.0.0.1/cb",
    "https://example.org/client.json",
  ])
    expect(await verifiedClient(candidate)).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  fetcher.mockResolvedValueOnce(
    new Response(null, {
      status: 302,
      headers: { Location: "http://127.0.0.1" },
    }),
  );
  await expect(verifiedClient(id)).rejects.toThrow();
  expect(fetcher.mock.calls[0][1]).toMatchObject({
    redirect: "error",
    credentials: "omit",
  });
  fetcher.mockResolvedValueOnce(
    Response.json({ ...doc, pad: "x".repeat(17000) }),
  );
  await expect(verifiedClient(id)).rejects.toThrow();
  for (const invalid of [
    { client_id: id + "/x" },
    { redirect_uris: ["https://example.org/cb"] },
    { token_endpoint_auth_method: "private_key_jwt" },
  ]) {
    fetcher.mockResolvedValueOnce(Response.json({ ...doc, ...invalid }));
    expect(await verifiedClient(id)).toBeNull();
  }
  fetcher.mockImplementation(() =>
    Response.json(doc, { headers: { "cache-control": "no-store" } }),
  );
  expect(await verifiedClient(id)).toMatchObject({ name: "Codex" });
  expect(await verifiedClient(id)).toMatchObject({ name: "Codex" });
  expect(fetcher).toHaveBeenCalledTimes(7);
});
it("honors a short cache lifetime and pins registration to the instance epoch", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(
      `INSERT INTO configs(config_key,value_json) VALUES('instance','{"epoch":"current"}')`,
    );
    const store = new OAuthStore(
      createDatabaseRuntime(createSqliteD1Database(db)),
      "current",
    );
    const client = "https://claude.ai/oauth/claude-code-client-metadata";
    const fetcher = vi.fn(() =>
      Response.json(
        { ...doc, client_id: client },
        { headers: { "cache-control": "public, max-age=300" } },
      ),
    );
    vi.stubGlobal("fetch", fetcher);
    expect(await ensureDocumentClient(store, client)).toBe(true);
    expect(await ensureDocumentClient(store, client)).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT name FROM oauth_clients").get()?.name).toBe(
      "Claude Code",
    );
  } finally {
    db.close();
  }
});
it("upgrades pre-0056 client capabilities concurrently without changing old tokens or trusting drift", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const migrations = loadMigrations();
    for (const m of migrations) if (m.file < "0056") db.exec(m.sql);
    const origin = "https://instance.example.org",
      token = opaque(),
      resource = origin + "/mcp";
    db.exec(`PRAGMA foreign_keys=ON;
 INSERT INTO configs(config_key,value_json) VALUES('instance','{"epoch":"current","publicOrigin":"https://instance.example.org"}');
 INSERT INTO users(id,email,username,system_role) VALUES('u','u@example.org','test','admin');
 INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
 INSERT INTO team_members(team_id,user_id,role) VALUES('t','u','owner');
 INSERT INTO sites(id,team_id,name,domain) VALUES('s','t','Site','a.example.org');
 INSERT INTO oauth_clients(id,name,redirects,registration,expires_at,allowed_scope) VALUES('${id}','Codex','${JSON.stringify([...doc.redirect_uris].reverse())}','manual',253402300799,'analysis:read analytics:read obsolete:read');
 INSERT INTO oauth_grants(id,client_id,user_id,team_id,resource,redirect_uri,scope,expires_at) VALUES('g','${id}','u','t','${resource}','http://localhost/callback','analytics:read',unixepoch()+600);
 INSERT INTO oauth_grant_sites VALUES('g','s');
 INSERT INTO oauth_credentials(hash,grant_id,version,kind,issued_scope,expires_at,purge_at) VALUES('${digest(token)}','g',1,'access','analytics:read',unixepoch()+600,unixepoch()+600);`);
    for (const m of migrations) if (m.file >= "0056") db.exec(m.sql);
    const env = {
      DB: createSqliteD1Database(db),
      MAIN_SECRET: opaque(),
    } as Env;
    const store = new OAuthStore(createDatabaseRuntime(env.DB), "current");
    vi.stubGlobal("fetch", async () => Response.json(doc));
    const sync = () => ensureDocumentClient(store, id);
    expect((await store.authenticate(token, resource))?.scopes).toEqual([
      "analytics:read",
    ]);
    expect(await Promise.all(Array.from({ length: 8 }, sync))).toEqual(
      Array(8).fill(true),
    );
    expect(
      db.prepare("SELECT allowed_scope,cimd_revision FROM oauth_clients").get(),
    ).toEqual({
      allowed_scope: [...supported].sort().join(" "),
      cimd_revision: 1,
    });
    expect((await store.authenticate(token, resource))?.scopes).toEqual([
      "analytics:read",
    ]);
    const cookie =
      "if_session=" +
      (await createSessionToken(env, {
        id: "u",
        name: null,
        username: "test",
        passwordHash: null,
        systemRole: "admin",
      }));
    const headers = { cookie, origin };
    const verifier = opaque(),
      redirect_uri = "http://localhost:1234/callback";
    const params = new URLSearchParams({
      client_id: id,
      redirect_uri,
      response_type: "code",
      scope: "analytics:read event_schema:read",
      code_challenge_method: "S256",
      code_challenge: digest(verifier),
    });
    const page = await integrations.request(
      origin + "/authorize?" + params,
      { headers },
      env,
    );
    const handle =
      (await page.text()).match(/name="handle" value="([^"]+)"/)?.[1] ?? "";
    const callback = await integrations.request(
      origin + "/authorize",
      {
        method: "POST",
        headers,
        body: new URLSearchParams({
          handle,
          decision: "approve",
          site: "s",
          "event_schema:read": "yes",
        }),
      },
      env,
    );
    const code = (await callback.text()).match(/code=([\w-]+)/)?.[1] ?? "";
    const exchanged = await integrations.request(
      origin + "/oauth/token",
      {
        method: "POST",
        body: new URLSearchParams({
          client_id: id,
          grant_type: "authorization_code",
          code,
          redirect_uri,
          code_verifier: verifier,
          resource,
        }),
      },
      env,
    );
    expect(await exchanged.json()).toMatchObject({
      scope: "analytics:read event_schema:read",
    });
    expect((await store.authenticate(token, resource))?.scopes).toEqual([
      "analytics:read",
    ]);
    db.exec("UPDATE oauth_clients SET cimd_binding='stale'");
    expect(await sync()).toBe(false);
    expect(await store.authenticate(token, resource)).toBeNull();
    const admin = (action: string) =>
      integrations.request(
        origin + "/oauth/instance",
        {
          method: "POST",
          headers: {
            ...headers,
            "x-insightflare-action": "instance",
            "content-type": "application/json",
          },
          body: JSON.stringify({ id, action, confirm: true }),
        },
        env,
      );
    expect((await admin("reset_document")).status).toBe(409);
    expect((await admin("disable")).status).toBe(200);
    expect(await sync()).toBe(false);
    expect((await admin("reset_document")).status).toBe(200);
    expect(await sync()).toBe(true);
    expect(await store.authenticate(token, resource)).toBeNull();
    db.exec(
      `UPDATE oauth_clients SET redirects='["https://old.example.org/callback"]'`,
    );
    expect(await sync()).toBe(false);
    expect(
      await ensureDocumentClient(new OAuthStore(store.db, "old"), id),
    ).toBe(false);
  } finally {
    db.close();
  }
});
it("validates signed client assertions and atomically rejects replay, missing assertion and wrong audience", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(
      `INSERT INTO configs(config_key,value_json) VALUES('instance','{"epoch":"current"}')`,
    );
    const store = new OAuthStore(
      createDatabaseRuntime(createSqliteD1Database(db)),
      "current",
    );
    const chat = "https://chatgpt.com/oauth/client.json",
      jwks = "https://chatgpt.com/oauth/jwks.json",
      issuer = "https://example.org";
    const { privateKey, publicKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const key = {
      ...publicKey.export({ format: "jwk" }),
      kid: "a",
      alg: "RS256",
      use: "sig",
    };
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(
        url === jwks
          ? { keys: [key] }
          : {
              ...doc,
              client_id: chat,
              redirect_uris: [
                "https://chatgpt.com/connector_platform_oauth_redirect",
              ],
              jwks_uri: jwks,
              token_endpoint_auth_signing_alg: "RS256",
              token_endpoint_auth_method: "private_key_jwt",
            },
      ),
    );
    const verify = (form: URLSearchParams) =>
      authenticateDocumentClient(
        store,
        chat,
        form,
        issuer,
        issuer + "/oauth/token",
      );
    expect(await verify(new URLSearchParams())).toBe(false);
    const enc = (v: object) =>
      Buffer.from(JSON.stringify(v)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    function assertion(aud: string) {
      const body =
        enc({ alg: "RS256", kid: "a" }) +
        "." +
        enc({
          iss: chat,
          sub: chat,
          iat: now,
          exp: now + 120,
          jti: "once",
          aud,
        });
      const jwt =
        body +
        "." +
        sign("RSA-SHA256", Buffer.from(body), privateKey).toString("base64url");
      return new URLSearchParams({
        client_assertion_type:
          "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: jwt,
      });
    }
    expect(await verify(assertion(issuer + "/other"))).toBe(false);
    const valid = assertion(issuer);
    expect(await verify(valid)).toBe(true);
    expect(await verify(valid)).toBe(false);
  } finally {
    db.close();
  }
});
