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
import { allSupportedScopes, supported } from "./scopes";
import { UserOAuthStore } from "./user-store";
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
    redirect: "manual",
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
    const store = new UserOAuthStore(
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
it("preserves client registrations across V2 and updates capabilities without trusting drift", async () => {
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
    const store = new UserOAuthStore(createDatabaseRuntime(env.DB), "current");
    vi.stubGlobal("fetch", async () => Response.json(doc));
    const sync = () => ensureDocumentClient(store, id);
    expect(await store.authenticate(token, resource)).toBeNull();
    expect(await Promise.all(Array.from({ length: 8 }, sync))).toEqual(
      Array(8).fill(true),
    );
    expect(
      db.prepare("SELECT allowed_scope,cimd_revision FROM oauth_clients").get(),
    ).toEqual({
      allowed_scope: [...supported].sort().join(" "),
      cimd_revision: 1,
    });
    expect(await store.authenticate(token, resource)).toBeNull();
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
    expect(page.status).toBe(303);
    const handle = new URL(
      page.headers.get("location")!,
      origin,
    ).searchParams.get("handle")!;
    const callback = await integrations.request(
      origin + "/oauth/consent",
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          handle,
          decision: "approve",
          selection: {
            access: { mode: "sites", ids: ["s"] },
            scope: "analytics:read event_schema:read",
          },
        }),
      },
      env,
    );
    expect(callback.status).toBe(200);
    const code = new URL(
      ((await callback.json()) as { redirect: string }).redirect,
    ).searchParams.get("code")!;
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
    const issued = (await exchanged.json()) as {
      access_token: string;
      scope: string;
    };
    expect(issued.scope).toBe("analytics:read event_schema:read");
    expect(
      await store.authenticate(issued.access_token, resource),
    ).not.toBeNull();
    expect(await store.authenticate(token, resource)).toBeNull();
    db.exec("UPDATE oauth_clients SET cimd_binding='stale'");
    expect(await store.authenticate(issued.access_token, resource)).toBeNull();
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
      await ensureDocumentClient(new UserOAuthStore(store.db, "old"), id),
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
    const store = new UserOAuthStore(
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

it("guards and registers generic public metadata, rejecting drift", async () => {
  const client = "https://public-agent.example.org/client.json";
  let data = {
    ...doc,
    client_id: client,
    client_name: "Independent agent",
    redirect_uris: ["https://public-agent.example.org/callback"],
    scope: "analytics:read",
  };
  const fetcher = vi.fn(async () =>
    Response.json(data, { headers: { "cache-control": "no-store" } }),
  );
  vi.stubGlobal("fetch", fetcher);
  expect(await verifiedClient(client)).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  vi.stubGlobal("Cloudflare", {
    compatibilityFlags: { global_fetch_strictly_public: true },
  });
  for (const bad of [
    "https://127.0.0.1/client.json",
    "https://[::1]/client.json",
    "https://foo.internal/client.json",
    "https://public-agent.example.org/",
    "https://user@public-agent.example.org/client.json",
    "https://public-agent.example.org/a/../client.json",
    client + "?x",
  ]) {
    expect(await verifiedClient(bad)).toBeNull();
  }
  expect(fetcher).not.toHaveBeenCalled();
  expect(await verifiedClient(client)).toMatchObject({
    name: "Independent agent",
    allowRefresh: 1,
  });
  fetcher.mockResolvedValueOnce(
    Response.json({ ...data, token_endpoint_auth_method: "private_key_jwt" }),
  );
  expect(await verifiedClient(client)).toBeNull();
  fetcher.mockResolvedValueOnce(
    new Response(null, {
      status: 302,
      headers: { Location: "https://127.0.0.1" },
    }),
  );
  await expect(verifiedClient(client)).rejects.toThrow();
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(
      `INSERT INTO configs(config_key,value_json) VALUES('instance','{"epoch":"current","publicOrigin":"https://instance.example.org"}'); INSERT INTO users(id,email,username,system_role) VALUES('u','u@example.org','test','admin'); INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u'); INSERT INTO team_members(team_id,user_id,role) VALUES('t','u','owner'); INSERT INTO sites(id,team_id,name,domain) VALUES('s','t','Site','a.example.org');`,
    );
    const env = {
      DB: createSqliteD1Database(db),
      MAIN_SECRET: opaque(),
    } as Env;
    const store = new UserOAuthStore(createDatabaseRuntime(env.DB), "current");
    const origin = "https://instance.example.org",
      resource = origin + "/mcp",
      verifier = opaque(),
      redirect = data.redirect_uris[0];
    const params = new URLSearchParams({
      client_id: client,
      redirect_uri: redirect,
      response_type: "code",
      scope: "analytics:read",
      resource,
      code_challenge_method: "S256",
      code_challenge: digest(verifier),
    });
    fetcher.mockClear();
    const before = db.prepare("SELECT total_changes() AS n").get()?.n;
    const anon = await integrations.request(
      origin + "/authorize?" + params,
      {},
      env,
    );
    expect(anon.status).toBe(303);
    expect(db.prepare("SELECT total_changes() AS n").get()?.n).toBe(before);
    expect(anon.headers.get("set-cookie")).toBeNull();
    const next = new URL(anon.headers.get("location")!).searchParams.get(
      "next",
    )!;
    expect(new URL(next, origin).pathname).toBe("/authorize");
    expect(Object.fromEntries(new URL(next, origin).searchParams)).toEqual(
      Object.fromEntries(params),
    );
    expect(fetcher).not.toHaveBeenCalled();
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
    expect(await ensureDocumentClient(store, client)).toBe(true);
    expect(
      db
        .prepare("SELECT allowed_scope FROM oauth_clients WHERE id=?")
        .get(client)?.allowed_scope,
    ).toBe(allSupportedScopes);
    // Emulate a pre-upgrade binding with the old declared scope in its fingerprint.
    db.prepare(
      "UPDATE oauth_clients SET allowed_scope='analytics:read',cimd_binding=? WHERE id=?",
    ).run(
      digest(
        JSON.stringify([2, client, [redirect], "none", "analytics:read", 1]),
      ),
      client,
    );
    const page = await integrations.request(
      origin + "/authorize?" + params,
      { headers },
      env,
    );
    expect(page.status).toBe(303);
    const handle = new URL(
      page.headers.get("location")!,
      origin,
    ).searchParams.get("handle")!;
    const approval = await integrations.request(
      origin + "/oauth/consent",
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          handle,
          decision: "approve",
          selection: {
            access: { mode: "sites", ids: ["s"] },
            scope: "analytics:read analysis:read",
          },
        }),
      },
      env,
    );
    expect(approval.status).toBe(200);
    const code = new URL(
      ((await approval.json()) as { redirect: string }).redirect,
    ).searchParams.get("code")!;
    expect(code).not.toBe("");
    const exchanged = await integrations.request(
      origin + "/oauth/token",
      {
        method: "POST",
        body: new URLSearchParams({
          client_id: client,
          grant_type: "authorization_code",
          code,
          redirect_uri: redirect,
          code_verifier: verifier,
          resource,
        }),
      },
      env,
    );
    expect(exchanged.status).toBe(200);
    const tokens = (await exchanged.json()) as { access_token: string };
    expect(
      (await store.authenticate(tokens.access_token, resource))?.scopes,
    ).toEqual(["analytics:read", "analysis:read"]);
    expect(await verifiedClient(client)).toMatchObject({
      allowedScope: allSupportedScopes,
    });
    data = { ...data, scope: "analytics:read analysis:read" };
    expect(await ensureDocumentClient(store, client)).toBe(true);
    expect(
      await store.authenticate(tokens.access_token, resource),
    ).not.toBeNull();
    expect(
      db.prepare("SELECT cimd_revision FROM oauth_clients").get()
        ?.cimd_revision,
    ).toBe(2);
    data = { ...data, redirect_uris: [redirect + "/changed"] };
    expect(await ensureDocumentClient(store, client)).toBe(false);
    expect(await store.authenticate(tokens.access_token, resource)).toBeNull();
    expect(
      db.prepare("SELECT disabled FROM oauth_clients").get()?.disabled,
    ).toBe(1);
  } finally {
    db.close();
  }
});

it("pins Claude confidential ES256 assertions, rejects replay and algorithm/key drift", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(
      `INSERT INTO configs(config_key,value_json) VALUES('instance','{"epoch":"current"}')`,
    );
    const store = new UserOAuthStore(
      createDatabaseRuntime(createSqliteD1Database(db)),
      "current",
    );
    const client =
      "https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client";
    const jwks = "https://claude.ai/v1/mcp/jwks";
    const issuer = "https://example.org";
    const { privateKey, publicKey } = generateKeyPairSync("ec", {
      namedCurve: "P-256",
    });
    const key = {
      ...publicKey.export({ format: "jwk" }),
      kid: "ec",
      alg: "ES256",
      use: "sig",
    };
    const metadata = {
      ...doc,
      client_id: client,
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      grant_types: [
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:jwt-bearer",
      ],
      token_endpoint_auth_method: "private_key_jwt",
      token_endpoint_auth_signing_alg: "ES256",
      jwks_uri: jwks,
    };
    let remote = metadata;
    let remoteKeys = [key];
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === client) return Response.json(remote);
      if (url === jwks) return Response.json({ keys: remoteKeys });
      throw Error("unexpected URL");
    });
    expect(await ensureDocumentClient(store, client)).toBe(true);
    const verify = (form: URLSearchParams) =>
      authenticateDocumentClient(
        store,
        client,
        form,
        issuer,
        issuer + "/oauth/token",
      );
    const enc = (v: object) =>
      Buffer.from(JSON.stringify(v)).toString("base64url");
    function assertion(
      alg = "ES256",
      aud = issuer,
      jti = "once",
      expOffset = 120,
    ) {
      const now = Math.floor(Date.now() / 1000);
      const body =
        enc({ alg, kid: "ec" }) +
        "." +
        enc({
          iss: client,
          sub: client,
          aud,
          jti,
          iat: now,
          exp: now + expOffset,
        });
      const signature = sign("sha256", Buffer.from(body), {
        key: privateKey,
        dsaEncoding: "ieee-p1363",
      });
      return new URLSearchParams({
        client_assertion_type:
          "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: body + "." + signature.toString("base64url"),
      });
    }
    expect(await verify(new URLSearchParams())).toBe(false);
    expect(await verify(assertion("RS256"))).toBe(false);
    expect(await verify(assertion("ES256", issuer + "/other"))).toBe(false);
    expect(await verify(assertion("ES256", issuer, "expired", -1))).toBe(false);
    remoteKeys = [{ ...key, crv: "P-384" }];
    expect(await verify(assertion())).toBe(false);
    remoteKeys = [key, key];
    expect(await verify(assertion())).toBe(false);
    remoteKeys = [key];
    remote = { ...metadata, jwks_uri: "https://example.org/jwks" };
    expect(await verify(assertion())).toBe(false);
    remote = metadata;
    const valid = assertion();
    expect(await verify(valid)).toBe(true);
    expect(await verify(valid)).toBe(false);
  } finally {
    db.close();
  }
});
