// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { Hono } from "hono";
import { expect, it, vi } from "vitest";

import { P3_PRESETS } from "@/lib/custom-dashboards/contract/visualization-v2";
import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { insertFixtureEvent } from "@/lib/edge/analytics/providers/d1/internal/__tests__/m3-event-fixture";
import {
  generateApiKeySecret,
  hashApiKeySecret,
} from "@/lib/edge/auth/api-key-store";
import { createSessionToken } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";
import { integrations } from "@/lib/hono/routes/integrations";
import { v1Routes } from "@/lib/hono/routes/v1";
import { toolPayload, withPayload } from "@/lib/mcp/__tests__/tool-payload";
import { queryTypes } from "@/lib/mcp/contract";

import { runAgentKnowledgeWorkflow } from "./__tests__/agent-knowledge-smoke";
import { checkConfiguredSystemEvents } from "./__tests__/configured-system-events";
import { digest, opaque } from "./core";
import { callback, oauthEndpoint, registered, registration } from "./http";
import { connectionScope, supported } from "./scopes";
import { UserOAuthStore } from "./user-store";

/** The type and view of a key such as traffic.pages. */
const queryOf = (key: string) => {
  const [type, view] = key.split(".");
  return { type, ...(view ? { view } : {}) };
};

it("keeps integrations disabled on unconfigured or secondary origins", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  try {
    for (const issuer of [undefined, "https://primary.example.org"]) {
      if (issuer)
        db.prepare(
          "INSERT INTO configs(config_key,value_json) VALUES('instance',?)",
        ).run(JSON.stringify({ publicOrigin: issuer, epoch: opaque() }));
      const response = await integrations.request(
        "https://secondary.example.org/.well-known/oauth-authorization-server",
        { headers: { "X-Forwarded-Host": "primary.example.org" } },
        { DB: createSqliteD1Database(db) } as Env,
      );
      expect(response.status).toBe(404);
    }
  } finally {
    db.close();
  }
});
it("opens demo consent without a preview flag and keeps production consent isolated", async () => {
  const origin = "https://app.example.org";
  const env = {} as Env;
  try {
    vi.stubEnv("VITE_DEMO_MODE", "1");
    for (const [path, target] of [
      ["/authorize", "/en/authorize"],
      ["/authorize?locale=zh", "/zh/authorize"],
      ["/authorize?preview=1&locale=ja", "/ja/authorize"],
      ["/authorize?preview=0&locale=zh-tw", "/zh-tw/authorize"],
      ["/authorize?locale=invalid", "/en/authorize"],
    ]) {
      const response = await integrations.request(origin + path, {}, env);
      expect(response.status).toBe(303);
      expect(response.headers.get("Location")).toBe(target);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(
      (
        await integrations.request(
          origin + "/authorize",
          { method: "POST" },
          env,
        )
      ).status,
    ).toBe(405);
    vi.stubEnv("VITE_DEMO_MODE", "0");
    expect(
      (await integrations.request(origin + "/authorize?preview=1", {}, env))
        .status,
    ).toBe(404);
  } finally {
    vi.unstubAllEnvs();
  }
});
it("checks exact HTTPS and loopback registrations", () => {
  expect(registered("https://[", ["https://["])).toBe(false);
  expect(registered("http://127.0.0.1:456/cb", ["http://127.0.0.1/cb"])).toBe(
    true,
  );
  expect(
    registered("https://example.org:456/cb", ["https://example.org/cb"]),
  ).toBe(false);
  for (const value of [
    "http://example.org",
    "javascript:alert(1)",
    "https://example.org/#",
    "https://u@example.org/",
    "https://example.org/?code=bad",
  ])
    expect(callback(value)).toBeNull();
});
it("rejects malformed protocol bodies and prevents a code-only client from refreshing", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    const origin = "https://app.example.org";
    db.prepare(
      "INSERT INTO configs(config_key,value_json) VALUES('instance',?)",
    ).run(JSON.stringify({ publicOrigin: origin, epoch: opaque() }));
    const env = {
      DB: createSqliteD1Database(db),
      MAIN_SECRET: opaque(),
    } as Env;
    const send = (path: string, init?: RequestInit) =>
      integrations.request(origin + path, init, env);
    const form = (path: string, body: string) =>
      send(path, {
        method: "POST",
        body: new URLSearchParams(body),
        headers: { origin },
      });
    expect(
      await (await send("/.well-known/oauth-protected-resource/mcp")).json(),
    ).toMatchObject({
      resource: origin + "/mcp",
      authorization_servers: [origin],
    });
    expect((await send("/mcp")).status).toBe(405);
    expect((await send("/oauth/token")).status).toBe(400);
    expect((await send("/authorize?state=1&state=2")).status).toBe(400);
    expect((await send("/authorize", { method: "PUT" })).status).toBe(400);
    expect((await form("/authorize", "decision=approve")).status).toBe(400);
    expect((await send("/oauth/grants")).status).toBe(401);
    expect(
      (
        await send("/oauth/grants", {
          headers: { authorization: "Bearer other" },
        })
      ).status,
    ).toBe(403);
    for (const body of ["{", " ".repeat(16385), new Uint8Array([255])]) {
      const result = await send("/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(result.status).toBe(400);
    }
    expect(
      (await send("/oauth/register", { method: "POST", body: "{}" })).status,
    ).toBe(400);
    const registration = await send("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://client.example.org/cb"],
        grant_types: ["authorization_code"],
      }),
    });
    expect(registration.status).toBe(201);
    const { client_id } = (await registration.json()) as { client_id: string };
    for (const [suffix, reason] of [
      ["grant_type=password", "unsupported_grant_type"],
      ["grant_type=refresh_token", "unauthorized_client"],
      ["client_assertion=unexpected", "invalid_client"],
      ["client_id=another", "invalid_request"],
    ]) {
      const result = await form(
        "/oauth/token",
        "client_id=" + client_id + "&" + suffix,
      );
      expect(await result.json()).toEqual({ error: reason });
    }
    expect((await form("/oauth/revoke", "client_id=" + client_id)).status).toBe(
      400,
    );
  } finally {
    db.close();
  }
});
for (const method of ["none", "client_secret_post"]) {
  it(
    "uses a signed session, PKCE and the real MCP SDK with " + method,
    async () => {
      const db = new DatabaseSync(":memory:");
      try {
        db.exec(readFileSync("docs/schema.sql", "utf8"));
        db.exec(`INSERT INTO users(id,email,username) VALUES ('u','user@example.org','test');
 INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
 INSERT INTO team_members(team_id,user_id) VALUES('t','u');
 INSERT INTO sites(id,team_id,name,domain) VALUES('s','t','Site','example.org');`);
        const origin = "https://insight.example.org";
        const settings = new Map<string, string>([
          ["s", JSON.stringify({ siteDomain: "example.org" })],
        ]);
        const env = {
          DB: createSqliteD1Database(db),
          SITE_SETTINGS_KV: {
            get: async (id: string) => settings.get(id) ?? null,
            put: async (id: string, value: string) => {
              settings.set(id, value);
            },
            delete: async (id: string) => {
              settings.delete(id);
            },
          } as unknown as Env["SITE_SETTINGS_KV"],
          INGEST_DO: {
            idFromName: (s: string) => s,
            get: () => ({ fetch: async () => Response.json({ activeNow: 3 }) }),
          } as unknown as Env["INGEST_DO"],
          MAIN_SECRET: opaque(),
        } as Env;
        db.prepare(
          "INSERT INTO configs(config_key,value_json) VALUES('instance',?)",
        ).run(JSON.stringify({ publicOrigin: origin, epoch: opaque() }));
        const elevated = method === "client_secret_post";
        const optional = [
          "analysis:read",
          "analytics_detail:read",
          "event_schema:read",
          "journey:read",
          "system:read",
          "analysis:write",
          "site:read",
          "site:write",
          "tracking:read",
          "tracking:write",
        ];
        if (elevated)
          db.exec(
            "UPDATE users SET system_role='admin';UPDATE team_members SET role='owner'",
          );
        const cookie =
          "if_session=" +
          (await createSessionToken(env, {
            id: "u",
            name: null,
            username: "test",
            passwordHash: null,
            systemRole: "user",
          }));
        const send = async (path: string, init?: RequestInit) =>
          integrations.request(origin + path, init, env);
        const post = (
          path: string,
          fields: Record<string, string>,
          headers: Record<string, string> = {},
        ) =>
          send(path, {
            method: "POST",
            headers,
            body: new URLSearchParams(fields),
          });
        expect((await send("/mcp", { method: "POST" })).status).toBe(401);
        const submitConsent = (
          payload: unknown,
          headers: Record<string, string> = { cookie, origin },
        ) =>
          send("/oauth/consent", {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(payload),
          });
        const handleOf = (page: Response) => {
          expect(page.status).toBe(303);
          const target = new URL(page.headers.get("location")!, origin);
          expect(target.pathname).toMatch(/\/authorize$/);
          return target.searchParams.get("handle")!;
        };
        const codeOf = async (response: Response) => {
          expect(response.status).toBe(200);
          return new URL(
            ((await response.json()) as { redirect: string }).redirect,
          ).searchParams.get("code")!;
        };
        const selection = (
          ids: string[],
          scope = "analytics:read",
          mode: "sites" | "teams" | "all" = "sites",
        ) => ({ access: { mode, ids }, scope });
        const redirect_uri = "https://client.example.org/callback";
        const meta = await send("/.well-known/oauth-authorization-server");
        expect(await meta.json()).toMatchObject({
          authorization_response_iss_parameter_supported: true,
        });
        const register = (data: object) =>
          send("/oauth/register", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(data),
          });
        const native = {
          application_type: "native",
          redirect_uris: ["http://127.0.0.1/cb"],
          grant_types: ["authorization_code"],
          ignored_extension: true,
        };
        expect(
          (await register({ ...native, application_type: "web" })).status,
        ).toBe(400);
        expect(
          (
            await register({
              ...native,
              grant_types: ["authorization_code", "authorization_code"],
            })
          ).status,
        ).toBe(400);
        const publicClient = (await (await register(native)).json()) as {
          client_id: string;
        };
        expect(publicClient).toMatchObject({
          application_type: "native",
          grant_types: ["authorization_code"],
          scope: connectionScope,
        });
        expect(publicClient).not.toHaveProperty("ignored_extension");
        const authParams = new URLSearchParams({
          client_id: publicClient.client_id,
          redirect_uri: "http://127.0.0.1:4000/cb",
          state: "ok",
          response_type: "code",
          code_challenge_method: "S256",
          code_challenge: digest("x".repeat(43)),
        });
        for (const [key, value, error] of [
          ["response_type", "token", "unsupported_response_type"],
          ["code_challenge_method", "plain", "invalid_request"],
          ["resource", origin + "/other", "invalid_target"],
        ]) {
          const invalid = new URLSearchParams(authParams);
          invalid.set(key, value);
          const response = await send("/authorize?" + invalid, {
            headers: { cookie },
          });
          expect(response.status).toBe(303);
          expect(
            new URL(response.headers.get("location")!).searchParams.get(
              "error",
            ),
          ).toBe(error);
        }
        expect(
          (await post("/authorize", { decision: "other" }, { cookie, origin }))
            .status,
        ).toBe(400);
        expect(
          (
            await post(
              "/authorize",
              { decision: "approve", site: "" },
              { cookie, origin },
            )
          ).status,
        ).toBe(400);
        // Old DCR records may still store only the former default scope.
        db.prepare(
          "UPDATE oauth_clients SET allowed_scope='analytics:read' WHERE id=?",
        ).run(publicClient.client_id);
        const hintedPage = await send(
          "/authorize?" +
            authParams +
            "&scope=analytics:read+analysis:read+unknown:scope&scope=analytics:read+analysis:read",
          { headers: { cookie } },
        );
        const unauthenticatedHint = await send(
          "/authorize?" +
            authParams +
            "&scope=analytics:read&scope=analytics:read+analysis:read",
        );
        expect(unauthenticatedHint.status).toBe(303);
        const continuation = new URL(
          unauthenticatedHint.headers.get("location")!,
        ).searchParams.get("next")!;
        expect(
          new URL(continuation, origin).searchParams.getAll("scope"),
        ).toEqual(["analytics:read analysis:read"]);
        expect(
          (
            await send(
              "/authorize?" +
                authParams +
                "&scope=analytics:read&state=duplicate",
              { headers: { cookie } },
            )
          ).status,
        ).toBe(400);
        const requestedHandle = handleOf(hintedPage);
        expect(
          await (
            await send("/oauth/consent?handle=" + requestedHandle, {
              headers: { cookie },
            })
          ).json(),
        ).toMatchObject({
          allowedScopes: supported,
          requestedScopes: ["analytics:read", "analysis:read"],
        });
        expect(
          (await submitConsent({ handle: requestedHandle, decision: "deny" }))
            .status,
        ).toBe(200);
        db.prepare(
          "INSERT INTO oauth_clients(id,name,redirects,registration,expires_at) VALUES('manual:test','test',?,'manual',unixepoch()+3600)",
        ).run(JSON.stringify(native.redirect_uris));
        authParams.set("client_id", "manual:test");
        const manual = () =>
          send("/authorize?" + authParams, { headers: { cookie } });
        const manualHandle = handleOf(await manual());
        const denied = await submitConsent({
          handle: manualHandle,
          decision: "deny",
        });
        expect(denied.status).toBe(200);
        const denial = new URL(
          ((await denied.json()) as { redirect: string }).redirect,
        );
        expect(denial.searchParams.get("error")).toBe("access_denied");
        expect(denial.searchParams.get("iss")).toBe(origin);
        db.exec("UPDATE oauth_clients SET disabled=1 WHERE id='manual:test'");
        expect((await manual()).status).toBe(400);
        authParams.set("client_id", publicClient.client_id);
        const codeOnlyHandle = handleOf(
          await send("/authorize?" + authParams, { headers: { cookie } }),
        );
        const codeOnly = await codeOf(
          await submitConsent({
            handle: codeOnlyHandle,
            decision: "approve",
            selection: selection(["s"], "analytics:read analysis:read"),
          }),
        );
        const accessOnly = await post("/oauth/token", {
          grant_type: "authorization_code",
          client_id: publicClient.client_id,
          redirect_uri: authParams.get("redirect_uri")!,
          code_verifier: "x".repeat(43),
          code: codeOnly,
          scope: "analytics:read analysis:read analysis:write",
        });
        expect(accessOnly.status).toBe(200);
        const accessOnlyResult = await accessOnly.json();
        expect(accessOnlyResult).not.toHaveProperty("refresh_token");
        expect(accessOnlyResult).toMatchObject({
          scope: connectionScope,
        });
        db.prepare("DELETE FROM oauth_clients WHERE id=?").run(
          publicClient.client_id,
        );
        const registration = await send("/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "<test>",
            application_type: "web",
            ...(elevated
              ? { scope: ["analytics:read", ...optional].join(" ") }
              : {}),
            redirect_uris: [redirect_uri],
            token_endpoint_auth_method: method,
          }),
        });
        expect(registration.status).toBe(201);
        const client = (await registration.json()) as {
          client_id: string;
          client_secret?: string;
        };
        const credentials: Record<string, string> = {
          client_id: client.client_id,
        };
        if (client.client_secret) {
          credentials.client_secret = client.client_secret;
          const stored = db
            .prepare("SELECT secret_hash FROM oauth_clients WHERE id=?")
            .get(client.client_id)?.secret_hash;
          expect(stored).toMatch(/^argon2id\$/);
          expect(stored).not.toBe(client.client_secret);
        }
        const verifier = opaque();
        const url =
          "/authorize?" +
          new URLSearchParams({
            client_id: client.client_id,
            response_type: "code",
            redirect_uri,
            state: "state",
            ...(elevated
              ? { scope: ["analytics:read", ...optional].join(" ") }
              : {}),
            code_challenge_method: "S256",
            code_challenge: digest(verifier),
          });
        const before = db.prepare("SELECT total_changes() AS n").get()?.n;
        const login = await send(url + "&ignored=ignored-value");
        expect(db.prepare("SELECT total_changes() AS n").get()?.n).toBe(before);
        expect(login.status).toBe(303);
        expect(login.headers.get("set-cookie")).toBeNull();
        const next = new URL(login.headers.get("location")!).searchParams.get(
          "next",
        )!;
        expect(new URL(next, origin).pathname).toBe("/authorize");
        expect(Object.fromEntries(new URL(next, origin).searchParams)).toEqual(
          Object.fromEntries(new URL(url, origin).searchParams),
        );
        expect(next).not.toContain("ignored-value");
        const page = await send(next, { headers: { cookie } });
        expect((await send(next, { headers: { cookie } })).status).toBe(303);
        expect(page.headers.get("referrer-policy")).toBe("no-referrer");
        const handle = handleOf(page);
        const details = await send("/oauth/consent?handle=" + handle, {
          headers: { cookie },
        });
        expect(await details.json()).toMatchObject({ name: "<test>" });
        const requested = [
          "analytics:read",
          ...(elevated ? optional : []),
        ].join(" ");
        const approval = {
          handle,
          decision: "approve",
          selection: selection(["s"], requested),
        };
        if (!elevated)
          expect(
            (
              await submitConsent({
                ...approval,
                selection: selection(
                  ["s"],
                  "analytics:read analysis:read analysis:write",
                ),
              })
            ).status,
          ).toBe(403);
        expect((await submitConsent(approval, { cookie })).status).toBe(403);
        db.exec(
          "INSERT INTO sites(id,team_id,name,domain) VALUES('s2','t','Second','second.org')",
        );
        db.exec(
          "INSERT INTO teams(id,name,slug,owner_user_id) VALUES('z','Other','other','u');INSERT INTO team_members(team_id,user_id) VALUES('z','u');INSERT INTO sites(id,team_id,name,domain) VALUES('outside','z','Outside','outside.org')",
        );
        const localized = await send(url, {
          headers: { cookie, "accept-language": "ja-JP" },
        });
        expect(
          new URL(localized.headers.get("location")!, origin).pathname,
        ).toBe("/ja/authorize");
        const searched = await send(
          "/oauth/consent?handle=" + handle + "&kind=sites&q=second",
          { headers: { cookie } },
        );
        expect(await searched.json()).toMatchObject({
          items: [{ id: "s2", domain: "second.org" }],
        });
        const secondHandle = handleOf(await send(url, { headers: { cookie } }));
        expect(
          (
            await submitConsent({
              ...approval,
              handle: secondHandle,
              selection: selection(["s", "missing"], requested),
            })
          ).status,
        ).toBe(403);
        expect(
          db.prepare("SELECT COUNT(*) AS n FROM oauth_grants").get()?.n,
        ).toBe(0);
        expect(
          (
            await submitConsent({
              handle,
              decision: "approve",
              selection: selection([], requested),
            })
          ).status,
        ).toBe(400);
        const result = await submitConsent({
          ...approval,
          selection: selection(["s", "s2"], requested),
        });
        expect(result.headers.get("referrer-policy")).toBe("no-referrer");
        const code = await codeOf(result);
        expect(code).toHaveLength(43);
        expect((await submitConsent(approval)).status).toBe(403);
        const fields = {
          ...credentials,
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri,
        };
        expect(
          (await post("/oauth/token", { ...fields, client_secret: "bad" }))
            .status,
        ).toBe(401);
        const tokens = await post("/oauth/token", fields);
        expect(tokens.status).toBe(200);
        const tokenBody = (await tokens.json()) as {
          refresh_token: string;
          access_token: string;
        };
        const { access_token } = tokenBody as {
          access_token: string;
        };

        const teamHandle = handleOf(await send(url, { headers: { cookie } }));
        expect(
          (
            await submitConsent({
              handle: teamHandle,
              decision: "approve",
              selection: selection([], requested, "teams"),
            })
          ).status,
        ).toBe(400);
        const teamCode = await codeOf(
          await submitConsent({
            handle: teamHandle,
            decision: "approve",
            selection: selection(["t"], requested, "teams"),
          }),
        );
        const teamTokens = await post("/oauth/token", {
          ...fields,
          code: teamCode,
        });
        expect(teamTokens.status).toBe(200);
        const teamToken = (
          (await teamTokens.json()) as { access_token: string }
        ).access_token;
        const epoch = JSON.parse(
          String(
            db
              .prepare(
                "SELECT value_json FROM configs WHERE config_key='instance'",
              )
              .get()?.value_json,
          ),
        ).epoch;
        const store = new UserOAuthStore(createDatabaseRuntime(env.DB), epoch);
        const auth = (token: string) =>
          store.authenticate(token, origin + "/mcp");
        const targetSites = async (token: string) => {
          const identity = await auth(token);
          return identity
            ? (await store.resolver(identity).resolveTeam("t"))?.siteIds.sort()
            : undefined;
        };
        db.exec(
          "INSERT INTO sites(id,team_id,name,domain) VALUES('s3','t','Future','future.org')",
        );
        expect(await targetSites(teamToken)).toEqual(["s", "s2", "s3"]);
        expect(await targetSites(access_token)).toEqual(["s", "s2"]);
        db.exec(
          `UPDATE team_members SET site_ids_json='["s3"]' WHERE team_id='t'`,
        );
        expect(await targetSites(teamToken)).toEqual(["s3"]);
        expect(await auth(access_token)).not.toBeNull();
        expect(await targetSites(access_token)).toBeUndefined();
        db.exec(
          `UPDATE team_members SET site_ids_json='["outside"]' WHERE team_id='t'`,
        );
        expect(await auth(teamToken)).not.toBeNull();
        expect(await targetSites(teamToken)).toBeUndefined();
        db.exec(
          "UPDATE team_members SET site_ids_json='[]'; DELETE FROM sites WHERE id='s3'",
        );
        const api = new Hono().route("/api/v1", v1Routes);
        const invokeApi = (
          token: string,
          site = "s",
          extra: object = {},
          path = "overview",
        ) =>
          api.request(
            origin + "/api/v1/sites/" + site + "/analytics/" + path,
            {
              method: "POST",
              headers: {
                authorization: "Bearer " + token,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                timeRange: { kind: "preset", preset: "last_7_days" },
                ...extra,
              }),
            },
            env,
            {
              waitUntil: () => {},
              passThroughOnException: () => {},
              props: {},
            },
          );
        expect((await invokeApi(access_token)).status).toBe(401);
        const apiUrl = new URL(origin + url);
        apiUrl.searchParams.set("resource", origin + "/api/v1");
        apiUrl.searchParams.set("scope", "analytics:read");
        const deniedApiConsent = await send(apiUrl.pathname + apiUrl.search, {
          headers: { cookie },
        });
        expect(deniedApiConsent.status).toBe(303);
        expect(
          new URL(deniedApiConsent.headers.get("location")!).searchParams.get(
            "error",
          ),
        ).toBe("invalid_target");
        const key = generateApiKeySecret();
        db.prepare(
          "INSERT INTO api_keys(id,team_id,name,key_prefix,key_hash,scopes_json) VALUES('k','t','Test',?,?,?)",
        ).run(
          key.prefix,
          await hashApiKeySecret(env, key.apiKey),
          JSON.stringify(["analytics:read"]),
        );
        const malformed = (body: string, type = "application/json") =>
          send("/mcp", {
            method: "POST",
            headers: {
              authorization: "Bearer " + access_token,
              "content-type": type,
            },
            body,
          });
        expect((await malformed("{}", "text/plain")).status).toBe(415);
        for (const [body, status, code] of [
          ["{", 400, -32700],
          ["x".repeat(65537), 413, -32700],
          [JSON.stringify({ id: "界".repeat(200) }), 400, -32600],
        ] as const) {
          const response = await malformed(body);
          expect(response.status).toBe(status);
          expect(await response.json()).toMatchObject({
            id: null,
            error: { code },
          });
        }
        const rpc = (
          method: string,
          params: Record<string, unknown>,
          version = "2026-07-28",
          header = method,
          bearer = access_token,
        ) =>
          send("/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "Mcp-Method": header,
              "Mcp-Protocol-Version": version,
              authorization: "Bearer " + bearer,
              ...(params.name ? { "Mcp-Name": String(params.name) } : {}),
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method,
              params:
                version === "2026-07-28"
                  ? {
                      ...params,
                      _meta: {
                        "io.modelcontextprotocol/protocolVersion": version,
                        "io.modelcontextprotocol/clientCapabilities": {},
                        "io.modelcontextprotocol/clientInfo": {
                          name: "test",
                          version: "1",
                        },
                      },
                    }
                  : params,
            }),
          });
        db.exec(
          "UPDATE configs SET config_key='offline' WHERE config_key='instance'",
        );
        expect((await rpc("tools/list", {})).status).toBe(404);
        const keyList = await rpc(
          "tools/list",
          {},
          "2026-07-28",
          "tools/list",
          key.apiKey,
        );
        expect(
          JSON.parse(await keyList.text())
            .result.tools.map(({ name }: { name: string }) => name)
            .sort(),
        ).toEqual([
          "discover",
          "get_context",
          "get_help",
          "process_filter",
          "query",
          "query_batch",
          "query_scoped_explore",
        ]);
        db.exec(
          "UPDATE configs SET config_key='instance' WHERE config_key='offline'",
        );
        const keyTeam = await rpc(
          "tools/call",
          {
            name: "query",
            arguments: {
              type: "traffic",
              view: "sites",
              subject: { type: "team", id: "t" },
            },
          },
          "2026-07-28",
          "tools/call",
          key.apiKey,
        );
        const keyTeamResult = toolPayload(
          JSON.parse(await keyTeam.text()).result,
        );
        expect(
          keyTeamResult.data.items.map(
            (site: { siteId: string; id: string }) => site.siteId ?? site.id,
          ),
        ).toContain("s");
        const list = await rpc("tools/list", {});
        const names = await list.text();
        expect(names).toContain("query_batch");
        const listResult = JSON.parse(names).result as {
          tools: {
            name: string;
            inputSchema: Record<string, unknown> & {
              properties?: Record<string, any>;
            };
            annotations?: { readOnlyHint?: boolean };
          }[];
        };
        const listedTools = listResult.tools;
        const listed = listedTools.map(({ name }) => name);
        const listedQuerySchema = listedTools.find(
          ({ name }) => name === "query",
        )!.inputSchema.properties!;
        expect(listedQuerySchema.type.enum).toEqual(
          expect.arrayContaining([
            "traffic",
            "revenue",
            "attribution",
            "session_paths",
          ]),
        );
        expect(listedQuerySchema.type.enum).not.toContain("overview");
        expect(listedQuerySchema.view.enum).toContain("patterns");
        expect(listedQuerySchema.compareTo).toBeDefined();
        const listedBatchSchema = listedTools.find(
          ({ name }) => name === "query_batch",
        )!.inputSchema.properties!;
        expect(listedBatchSchema.queries.items.properties.type.enum).toEqual(
          listedQuerySchema.type.enum.filter(
            (type: string) => type !== "explore",
          ),
        );
        if (elevated) {
          const listedRecordsSchema = listedTools.find(
            ({ name }) => name === "search_records",
          )!.inputSchema.properties!;
          expect(listedRecordsSchema.type.enum).toContain("order");
          expect(listedRecordsSchema.sessionPath).toBeDefined();

          const listedSystemSchema = listedTools.find(
            ({ name }) => name === "query_system",
          )!.inputSchema;
          expect(listedSystemSchema).toMatchObject({
            type: "object",
            required: ["type"],
            additionalProperties: false,
            properties: {
              type: { type: "string", enum: ["tasks", "task_runs"] },
              taskKey: { type: "string" },
              status: {
                type: "string",
                enum: ["running", "success", "partial", "failed", "skipped"],
              },
              limit: {
                type: "integer",
                minimum: 1,
                maximum: 100,
              },
              cursor: { type: "string" },
            },
          });
          expect(listedSystemSchema.properties!.limit).not.toHaveProperty(
            "default",
          );

          const listedSettingsSchema = listedTools.find(
            ({ name }) => name === "update_site_settings",
          )!.inputSchema;
          expect(listedSettingsSchema).toMatchObject({
            type: "object",
            required: ["subject", "id", "expectedVersion", "type", "data"],
            additionalProperties: false,
            properties: {
              subject: expect.objectContaining({ type: "object" }),
              id: { type: "string" },
              expectedVersion: { type: "string" },
              dryRun: { type: "boolean", default: true },
              type: {
                type: "string",
                enum: ["tracking", "privacy", "blocking"],
              },
              data: {
                type: "object",
                description: expect.stringContaining("get_help"),
              },
            },
          });
        }
        expect(
          listed.filter((name) => name === "query_scoped_explore"),
        ).toEqual(["query_scoped_explore"]);
        expect(
          listed.filter((name) => name !== "query_scoped_explore"),
        ).toHaveLength(elevated ? 18 : 6);
        for (const entry of listResult.tools) {
          const serializedSchema = JSON.stringify(entry.inputSchema);
          expect(entry.inputSchema.type, entry.name).toBe("object");
          expect(
            typeof entry.inputSchema.properties === "object" &&
              entry.inputSchema.properties !== null &&
              !Array.isArray(entry.inputSchema.properties),
            entry.name,
          ).toBe(true);
          expect(entry.inputSchema, entry.name).not.toHaveProperty("oneOf");
          expect(entry.inputSchema, entry.name).not.toHaveProperty("anyOf");
          expect(entry.inputSchema, entry.name).not.toHaveProperty("allOf");
          expect(serializedSchema, entry.name).not.toContain('"$defs"');
          expect(serializedSchema, entry.name).not.toContain('"$ref"');
        }
        const listResultBytes = Buffer.byteLength(JSON.stringify(listResult));
        expect(listResultBytes).toBeLessThan(24_000);
        expect(
          await (
            await rpc(
              "initialize",
              {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "test", version: "1" },
              },
              "2025-06-18",
            )
          ).text(),
        ).toContain("serverInfo");
        const tool = async (name: string, args: object) =>
          (await rpc("tools/call", { name, arguments: args })).text();
        if (elevated) {
          const listed = JSON.parse(names).result.tools as {
            name: string;
            annotations?: { readOnlyHint?: boolean };
          }[];
          for (const name of [
            "create_site",
            "update_site",
            "update_site_settings",
          ]) {
            expect(
              listed.find((entry) => entry.name === name)?.annotations
                ?.readOnlyHint,
            ).toBe(false);
          }
          const subject = { type: "site", id: "s" };
          const call = async (name: string, args: object) =>
            withPayload(JSON.parse(await tool(name, args)).result);
          const setup = await call("get_tracking_setup", { subject });
          expect(setup.payload).toMatchObject({
            data: { siteId: "s", src: origin + "/script.js?siteId=s" },
          });
          const config = await call("get_resource", {
            subject,
            type: "tracking_settings",
            id: "s",
          });
          expect(config.payload).toMatchObject({
            data: { tracking: { allowedDomains: ["example.org"] } },
            version: expect.any(String),
          });
          const settings = await call("update_site_settings", {
            subject,
            id: "s",
            type: "tracking",
            expectedVersion: config.payload.version,
            dryRun: false,
            data: { trackHash: false },
          });
          expect(settings.payload).toMatchObject({
            data: { trackHash: false },
            version: expect.any(String),
          });
          const mismatchedSettings = await call("update_site_settings", {
            subject,
            id: "s",
            type: "tracking",
            expectedVersion: settings.payload.version,
            data: { euMode: true },
          });
          expect(mismatchedSettings.isError).toBe(true);
          expect(mismatchedSettings.payload).toMatchObject({
            code: "invalid_params",
            issues: expect.arrayContaining([
              { path: ["data"], reason: "unrecognized_keys" },
            ]),
          });
          const forbidden = await call("create_site", {
            teamId: "t",
            dryRun: false,
            idempotencyKey: "explicit-denied-001",
            data: { name: "Denied", domain: "denied.example.org" },
          });
          expect(forbidden.isError).toBe(true);
          const diagnosis = await call("verify_tracking", { subject });
          expect(diagnosis.payload).toMatchObject({
            siteId: "s",
            configuration: "present",
            clientInstallation: "unverified",
            testTrafficSent: false,
            recentAnalyticsStatus: "available",
          });
          const teamCall = async (name: string, args: object) =>
            withPayload(
              JSON.parse(
                await (
                  await rpc(
                    "tools/call",
                    {
                      name,
                      arguments: args,
                    },
                    "2026-07-28",
                    "tools/call",
                    teamToken,
                  )
                ).text(),
              ).result,
            );
          const create = {
            teamId: "t",
            idempotencyKey: "real-http-onboarding-001",
            data: { name: "Onboarding test", domain: "onboarding.example.org" },
          };
          const preview = await teamCall("create_site", {
            ...create,
            dryRun: true,
          });
          expect(preview.payload).toMatchObject({
            valid: true,
            executed: false,
          });
          const created = await teamCall("create_site", {
            ...create,
            dryRun: false,
          });
          expect(created.payload).toMatchObject({
            data: { domain: "onboarding.example.org" },
            version: expect.any(String),
          });
          expect(
            (await teamCall("create_site", { ...create, dryRun: false }))
              .payload,
          ).toEqual(created.payload);
          const newId = created.payload.data.id as string;
          const newSubject = { type: "site", id: newId };
          const renamed = await teamCall("update_site", {
            subject: newSubject,
            id: newId,
            dryRun: false,
            expectedVersion: created.payload.version,
            data: { name: "Onboarding verified" },
          });
          expect(renamed.payload).toMatchObject({
            data: { id: newId, name: "Onboarding verified" },
          });
          const newSetup = await teamCall("get_tracking_setup", {
            subject: newSubject,
          });
          expect(newSetup.payload).toMatchObject({
            data: { siteId: newId, src: origin + "/script.js?siteId=" + newId },
          });
          db.prepare("DELETE FROM sites WHERE id=?").run(newId);
        }
        db.exec("DELETE FROM oauth_grants WHERE access_mode='teams'");
        const brief = await tool("get_help", {});
        const listBytes = Buffer.byteLength(names);
        const helpBytes = Buffer.byteLength(brief);
        expect(listBytes).toBeLessThan(65536);
        expect(helpBytes).toBeLessThan(16384);
        console.info(
          "MCP discovery bytes",
          elevated ? 18 : 6,
          listBytes,
          helpBytes,
        );
        expect(await tool("get_context", {})).toContain("accessMode");
        const subject = { type: "site", id: "s" };
        expect(
          await tool("get_help", { topic: "query", item: "traffic.referrers" }),
        ).toContain("direction");
        expect(await tool("discover", { type: "team" })).toContain("Team");
        expect(
          await tool("query", {
            subject,
            type: "filter_values",
            params: { field: "geo.country" },
          }),
        ).toContain("resolvedRange");
        const callResult = async (name: string, args: object) =>
          toolPayload(JSON.parse(await tool(name, args)).result);
        const capabilities = await callResult("discover", {
          type: "capability",
          limit: 100,
        });
        const targetCapabilities = await callResult("discover", {
          type: "capability",
          subject,
          limit: 100,
        });
        expect(targetCapabilities.subject).toBe("site");
        expect(
          targetCapabilities.items.map((x: { id: string }) => x.id),
        ).not.toContain("traffic.sites");
        expect(targetCapabilities.effectiveScopes).toContain("analytics:read");
        const systemDiscovery = { type: "system_event", subject };
        await checkConfiguredSystemEvents({
          tool,
          keyCall: async (args) =>
            (
              await rpc(
                "tools/call",
                { name: "discover", arguments: args },
                "2026-07-28",
                "tools/call",
                key.apiKey,
              )
            ).text(),
          elevated,
          env,
          settings,
        });
        const registered = await callResult("discover", {
          ...systemDiscovery,
          limit: 100,
        });
        expect(registered.subject).toEqual(subject);
        for (const [name, registryId, schemaVersion] of [
          ["#404", -102, 2],
          ["#site_search", -115, 2],
          ["#print", -125, 2],
        ] as const) {
          expect(registered.items).toContainEqual({
            id: "system:" + name,
            eventKey: "system:" + name,
            name,
            registryId,
            kind: "observation",
            allowedSources: ["browser"],
            schemaVersion,
            target: { system: true, name },
            siteAvailability: "unknown",
            observation: "not_checked",
          });
        }
        expect(registered.availability).toContain(
          "Site configuration and actual delivery are not read",
        );
        const pageOne = await callResult("discover", {
          ...systemDiscovery,
          search: "system:#",
          limit: 1,
        });
        expect(pageOne).toMatchObject({
          items: [expect.anything()],
          hasMore: true,
          cursor: expect.any(String),
        });
        const pageTwo = await callResult("discover", {
          ...systemDiscovery,
          search: "system:#",
          limit: 1,
          cursor: pageOne.cursor,
        });
        expect(pageTwo.items[0].eventKey).not.toBe(pageOne.items[0].eventKey);
        const keyRegistry = await rpc(
          "tools/call",
          {
            name: "discover",
            arguments: {
              ...systemDiscovery,
              search: "system:#site_search",
              limit: 2,
            },
          },
          "2026-07-28",
          "tools/call",
          key.apiKey,
        );
        expect(
          toolPayload(JSON.parse(await keyRegistry.text()).result).items,
        ).toMatchObject([
          {
            eventKey: "system:#site_search",
            siteAvailability: "unknown",
            observation: "not_checked",
          },
        ]);
        for (const [input, code] of [
          [{ type: "system_event" }, "invalid_input"],
          [
            { type: "system_event", subject: { type: "team", id: "t" } },
            "invalid_input",
          ],
          [
            {
              type: "system_event",
              subject: { type: "site", id: "nonexistent-site" },
            },
            "unavailable",
          ],
        ] as const) {
          const response = await rpc("tools/call", {
            name: "discover",
            arguments: input,
          });
          const failure = JSON.parse(await response.text()).result;
          expect(failure.isError).toBe(true);
          expect(JSON.stringify(failure)).toContain(code);
          expect(JSON.stringify(failure)).not.toContain("system:#site_search");
        }
        const catalogHelp = await callResult("get_help", {
          topic: "discover",
          detail: "full",
        });
        expect(JSON.stringify(catalogHelp)).toContain(
          "not evidence of site enablement",
        );

        const unauthorizedDiscovery = await rpc("tools/call", {
          name: "discover",
          arguments: {
            type: "capability",
            subject: { type: "site", id: "nonexistent-site" },
          },
        });
        expect(JSON.stringify(await unauthorizedDiscovery.json())).toContain(
          "unavailable",
        );
        if (elevated) {
          const definitions = await callResult("discover", {
            type: "dashboard_definition",
            subject,
            search: "traffic",
            limit: 2,
          });
          expect(definitions.items).toHaveLength(2);
          expect(definitions.items[0].id).toMatch(/^traffic\./);
        }
        const allQueries = queryTypes.options;
        const { everyCall, furtherScopes } = (
          await callResult("get_context", {})
        ).reauthorization;
        expect(everyCall).toEqual(["analytics:read"]);
        expect(furtherScopes.query).toEqual({
          "events.fields": ["event_schema:read"],
          "events.field_values": ["event_schema:read", "analytics_detail:read"],
          funnel: ["analysis:read"],
          "realtime.events": ["analytics_detail:read"],
          "realtime.visitors": ["analytics_detail:read", "journey:read"],
          "realtime.sessions": ["analytics_detail:read", "journey:read"],
        });
        expect(furtherScopes.savedFilterOrGoal).toEqual(["analysis:read"]);
        expect(furtherScopes.tool.save_resource).toEqual([
          "analysis:read",
          "analysis:write",
        ]);
        for (const item of allQueries) {
          const help = await callResult("get_help", { topic: "query", item });
          const scopes: Record<string, string> = {
            "events.fields": "event_schema:read",
            "events.field_values": "event_schema:read",
            "realtime.events": "analytics_detail:read",
            "realtime.sessions": "journey:read",
            "realtime.visitors": "journey:read",
            funnel: "analysis:read",
          };
          const scope = scopes[item] ?? "analytics:read";
          const allowed = elevated || scope === "analytics:read";
          expect(help.scope, item).toBe(scope);
          expect(help.available, item).toBe(allowed);
          const entry = capabilities.items.find(
            (x: { id: string }) => x.id === item,
          );
          expect(Boolean(entry), item).toBe(allowed);
          if (entry) {
            expect(
              entry.subject === "team" || entry.subject === "both",
              item,
            ).toBe(
              [
                "traffic.summary",
                "traffic.timeseries",
                "traffic.sites",
                "traffic.breakdown",
              ].includes(item),
            );
            expect(
              entry.subject === "site" || entry.subject === "both",
              item,
            ).toBe(item !== "traffic.sites");
          }
          const check = await rpc("tools/call", {
            name: "query",
            arguments: { ...queryOf(item), mode: "validate", subject },
          });
          expect(check.status, item).toBe(allowed ? 200 : 403);
        }
        if (!elevated) {
          const mixed = await rpc("tools/call", {
            name: "query_batch",
            arguments: {
              queries: [
                { id: "schema", type: "events", view: "fields", subject },
                { id: "goal", type: "goal", params: { goalId: "g" }, subject },
              ],
            },
          });
          expect(mixed.status).toBe(403);
          expect(await mixed.json()).toMatchObject({
            error: "permission_denied",
            requiredPermissions: expect.arrayContaining([
              "analysis:read",
              "event_schema:read",
            ]),
          });
          expect(mixed.headers.get("www-authenticate")).toBeNull();
        } else {
          const site = { type: "site", id: "s", view: "both", subject };
          const data = await callResult("get_resource", site);
          expect(data.definition.data).toMatchObject({
            id: "s",
            domain: "example.org",
          });
          expect(data.definition.data).not.toHaveProperty("sharing");
          expect(data.meta.resolvedRange).toBeTruthy();
          expect(
            await tool("get_resource", { ...site, id: "outside" }),
          ).toContain("isError");
        }
        const detail = await callResult("query", {
          type: "events",
          view: "detail",
          subject,
          params: { eventName: "signup" },
        });
        expect(Object.keys(detail.data).sort()).toEqual([
          "eventName",
          "summary",
          "trend",
        ]);
        expect(detail.meta).toMatchObject({
          queryType: "events.detail",
          subject,
          requestedScope: "auto",
          filterApplied: false,
        });
        const selected = await callResult("query", {
          type: "events",
          view: "detail",
          subject,
          params: { eventName: "signup" },
          resultFields: ["summary"],
        });
        expect(selected.data).toEqual({ summary: detail.data.summary });
        expect(selected.meta).toMatchObject({
          resultFields: ["summary"],
          queryType: "events.detail",
          subject,
        });
        expect(
          await tool("query", {
            type: "events",
            view: "detail",
            subject,
            params: { eventName: "signup" },
            resultFields: ["not_a_field"],
          }),
        ).toContain("isError");

        const fieldsQuery = { type: "events", view: "fields", subject };
        if (elevated) {
          const response = await tool("query", fieldsQuery);
          expect(response).toContain("resolvedRange");
          expect(response).not.toContain("exampleValue");
        } else {
          for (const [name, args] of [
            ["query", fieldsQuery],
            ["query_batch", { queries: [{ ...fieldsQuery, id: "a" }] }],
          ] as const) {
            const denied = await rpc("tools/call", { name, arguments: args });
            expect(denied.status).toBe(403);
            expect(denied.headers.get("www-authenticate")).toBeNull();
            expect(await denied.json()).toMatchObject({
              error: "permission_denied",
              requiredPermissions: expect.arrayContaining([
                "event_schema:read",
              ]),
            });
          }
        }
        if (!elevated) {
          for (const [name, data] of [
            [
              "query_batch",
              { queries: [{ type: "goal", params: { goalId: "g" } }] },
            ],
            ["query", { filter: { type: "saved", id: "unknown" } }],
            ["process_filter", { other: { type: "saved", id: "unknown" } }],
          ]) {
            const missing = await rpc("tools/call", { name, arguments: data });
            expect(missing.status).toBe(403);
            expect(missing.headers.get("www-authenticate")).toBeNull();
            expect(await missing.json()).toMatchObject({
              error: "permission_denied",
              requiredPermissions: expect.arrayContaining(["analysis:read"]),
            });
          }
          const step = await rpc("tools/call", {
            name: "save_resource",
            arguments: {},
          });
          expect(step.status).toBe(403);
          expect(step.headers.get("www-authenticate")).toBeNull();
          expect(await step.json()).toMatchObject({
            error: "permission_denied",
            requiredPermissions: expect.arrayContaining(["analysis:write"]),
          });
          expect(await tool("get_context", {})).toContain("reauthorization");
        }
        if (elevated) {
          const call = async (name: string, args: object) =>
            withPayload(JSON.parse(await tool(name, args)).result);
          db.prepare(
            "INSERT INTO saved_filters(id,site_id,owner_user_id,visibility,name,filter_dsl) VALUES('us','s','u','team','US',?)",
          ).run('geo.country eq "US"');
          expect(
            await tool("discover", {
              type: "resource",
              resourceType: "saved_filter",
              subject,
            }),
          ).toContain("US");
          expect(
            await tool("get_resource", {
              type: "saved_filter",
              id: "us",
              subject,
            }),
          ).toContain("geo.country");
          const pageFilter = { type: "dsl", expression: 'page.path eq "/"' };
          expect(
            (
              await call("process_filter", {
                subject,
                action: "normalize",
                filter: pageFilter,
              })
            ).isError,
          ).not.toBe(true);
          expect(
            (
              await call("query", {
                subject,
                type: "traffic",
                filter: pageFilter,
              })
            ).isError,
          ).not.toBe(true);
          expect(
            (
              await call("process_filter", {
                subject,
                action: "normalize",
                filter: { type: "dsl", expression: 'user.id eq "secret"' },
              })
            ).isError,
          ).toBe(true);
          expect(
            (
              await call("discover", {
                type: "filter_field",
                search: "page.path",
              })
            ).payload.items.map((item: { id: string }) => item.id),
          ).toContain("page.path");
          const saved = { type: "saved", id: "us" };
          const dsl = { type: "dsl", expression: 'geo.country eq "US"' };
          const inline = {
            type: "inline",
            expression: {
              kind: "condition",
              target: { kind: "field", field: "geo.country" },
              operator: "eq",
              value: "US",
            },
          };
          const normalized = await Promise.all(
            [saved, dsl, inline].map((filter) =>
              call("process_filter", { subject, action: "normalize", filter }),
            ),
          );
          expect(normalized[0].payload.fingerprint).toBeTruthy();
          for (const result of normalized)
            expect(result.payload.expression).toEqual(
              normalized[0].payload.expression,
            );
          expect(
            (
              await call("process_filter", {
                subject,
                action: "combine",
                filter: saved,
                other: {
                  type: "dsl",
                  expression: 'client.browser eq "Firefox"',
                },
                operator: "and",
              })
            ).payload.expression.kind,
          ).toBe("and");
          expect(
            (
              await call("process_filter", {
                subject,
                action: "explain",
                filter: dsl,
              })
            ).payload.executed,
          ).toBe(false);
          db.exec("UPDATE saved_filters SET visibility='private'");
          expect(
            (
              await call("process_filter", {
                subject,
                action: "normalize",
                filter: saved,
              })
            ).isError,
          ).not.toBe(true);
          expect(
            await tool("discover", {
              type: "resource",
              resourceType: "saved_filter",
              subject,
            }),
          ).toContain("US");
          expect(
            (
              await call("get_resource", {
                subject,
                type: "saved_filter",
                id: "us",
              })
            ).isError,
          ).not.toBe(true);
          db.exec(
            "INSERT INTO users(id,email,username) VALUES('filter-other','filter@example.org','filter-other'); UPDATE saved_filters SET owner_user_id='filter-other' WHERE id='us'",
          );
          expect(
            (
              await call("process_filter", {
                subject,
                action: "normalize",
                filter: saved,
              })
            ).isError,
          ).toBe(true);
          expect(
            (
              await call("get_resource", {
                subject,
                type: "saved_filter",
                id: "us",
              })
            ).isError,
          ).toBe(true);
          for (const type of ["funnel", "saved_filter"]) {
            expect(
              (await call("get_resource", { subject, type, id: "missing" }))
                .isError,
            ).toBe(true);
          }
          for (const [name, args] of [
            [
              "discover",
              { type: "resource", resourceType: "dashboard", subject },
            ],
            [
              "discover",
              {
                type: "resource",
                resourceType: "goal",
                subject: { type: "personal" },
              },
            ],
            ["discover", { type: "resource", resourceType: "goal" }],
            ["get_resource", { subject, type: "dashboard", id: "missing" }],
            [
              "get_resource",
              { subject: { type: "personal" }, type: "goal", id: "missing" },
            ],
          ] as const) {
            expect((await call(name, args)).isError, name).toBe(true);
          }
          const filterCreate = {
            subject,
            type: "saved_filter",
            action: "create",
            idempotencyKey: "create-filter-01",
            data: { name: "Personal filter", filterDsl: 'geo.country eq "JP"' },
          };
          expect(
            (await callResult("save_resource", filterCreate)).executed,
          ).toBe(false);
          const personal = await callResult("save_resource", {
            ...filterCreate,
            dryRun: false,
          });
          expect(personal.data).toMatchObject({
            visibility: "private",
            isOwner: true,
            canEdit: true,
          });
          const filterItem = {
            subject,
            type: "saved_filter",
            id: personal.data.id,
          };
          expect(
            (
              await callResult("save_resource", {
                ...filterCreate,
                dryRun: false,
              })
            ).data.id,
          ).toBe(filterItem.id);
          expect(
            (
              await call("save_resource", {
                ...filterCreate,
                dryRun: false,
                data: { ...filterCreate.data, name: "Different" },
              })
            ).isError,
          ).toBe(true);
          expect((await callResult("get_resource", filterItem)).version).toBe(
            personal.version,
          );
          const patchFilter = {
            ...filterItem,
            action: "update",
            data: { name: "Shared filter", visibility: "team" },
            expectedVersion: personal.version,
          };
          expect(
            (await callResult("save_resource", patchFilter)).executed,
          ).toBe(false);
          const shared = await callResult("save_resource", {
            ...patchFilter,
            dryRun: false,
          });
          expect(shared.data.visibility).toBe("team");
          expect(
            (await call("save_resource", { ...patchFilter, dryRun: false }))
              .isError,
          ).toBe(true);
          const previewFilter = await callResult("delete_resource", filterItem);
          expect(previewFilter.version).toBe(shared.version);
          expect(
            (
              await call("delete_resource", {
                ...filterItem,
                confirmId: filterItem.id,
                expectedVersion: personal.version,
              })
            ).isError,
          ).toBe(true);
          expect(
            (
              await callResult("delete_resource", {
                ...filterItem,
                confirmId: filterItem.id,
                expectedVersion: shared.version,
              })
            ).deleted,
          ).toBe(true);
          expect((await call("get_resource", filterItem)).isError).toBe(true);
          expect(
            (await call("save_resource", { ...filterCreate, dryRun: false }))
              .isError,
          ).toBe(true);
          db.exec("UPDATE saved_filters SET visibility='team' WHERE id='us'");
          const otherFilter = await callResult("get_resource", {
            subject,
            type: "saved_filter",
            id: "us",
          });
          expect(otherFilter.data).toMatchObject({
            isOwner: false,
            canEdit: false,
            canDelete: true,
          });
          expect(
            (
              await call("save_resource", {
                subject,
                type: "saved_filter",
                id: "us",
                action: "update",
                expectedVersion: otherFilter.version,
                data: { name: "Forbidden" },
                dryRun: false,
              })
            ).isError,
          ).toBe(true);
          const duplicateBase = {
            ...filterCreate,
            idempotencyKey: "duplicate-base",
            data: { name: "Duplicate base", filterDsl: 'geo.country eq "DE"' },
            dryRun: false,
          };
          await callResult("save_resource", duplicateBase);
          const duplicateTry = {
            ...duplicateBase,
            idempotencyKey: "duplicate-retry",
            data: { ...duplicateBase.data, name: "Duplicate rejected" },
          };
          expect((await call("save_resource", duplicateTry)).isError).toBe(
            true,
          );
          const corrected = await callResult("save_resource", {
            ...duplicateTry,
            data: { ...duplicateTry.data, filterDsl: 'geo.country eq "FR"' },
          });
          expect(corrected.data.name).toBe("Duplicate rejected");
          const annotationCreate = {
            subject,
            type: "annotation",
            action: "create",
            idempotencyKey: "annotation-create-01",
            data: {
              title: "Release",
              occurredAt: 1797250000000,
              description: "Release note",
            },
          };
          expect(
            (await callResult("save_resource", annotationCreate)).executed,
          ).toBe(false);
          const annotation = await callResult("save_resource", {
            ...annotationCreate,
            dryRun: false,
          });
          const annotationItem = {
            subject,
            type: "annotation",
            id: annotation.data.id,
          };
          expect(
            db
              .prepare("SELECT created_by_user_id FROM annotations WHERE id=?")
              .get(annotation.data.id),
          ).toMatchObject({ created_by_user_id: "u" });
          expect(
            (
              await callResult("save_resource", {
                ...annotationCreate,
                dryRun: false,
              })
            ).data.id,
          ).toBe(annotationItem.id);
          expect(
            await tool("discover", {
              type: "resource",
              resourceType: "annotation",
              subject,
            }),
          ).toContain(annotationItem.id);
          expect(
            (await callResult("get_resource", annotationItem)).version,
          ).toBe(annotation.version);
          const updatedAnnotation = await callResult("save_resource", {
            ...annotationItem,
            action: "update",
            dryRun: false,
            expectedVersion: annotation.version,
            data: { title: "Updated release" },
          });
          expect(updatedAnnotation.data.title).toBe("Updated release");
          expect(
            (
              await call("delete_resource", {
                ...annotationItem,
                confirmId: annotationItem.id,
                expectedVersion: annotation.version,
              })
            ).isError,
          ).toBe(true);
          const annotationPreview = await callResult(
            "delete_resource",
            annotationItem,
          );
          expect(annotationPreview.version).toBe(updatedAnnotation.version);
          expect(
            (
              await callResult("delete_resource", {
                ...annotationItem,
                confirmId: annotationItem.id,
                expectedVersion: annotationPreview.version,
              })
            ).deleted,
          ).toBe(true);
          expect((await call("get_resource", annotationItem)).isError).toBe(
            true,
          );
          expect(
            (
              await call("save_resource", {
                ...annotationCreate,
                dryRun: false,
              })
            ).isError,
          ).toBe(true);
          const dashboardConfig = (source: object) => ({
            defaults: {},
            cards: [
              {
                id: "views",
                title: "Views",
                visualization: { type: "metric", options: {} },
                slots: {
                  value: {
                    type: {
                      definitionId: "traffic.views",
                      shape: "scalar",
                      semanticParams: {},
                    },
                    bindings: [
                      {
                        id: "views-binding",
                        source,
                        context: { filterMode: "inherit" },
                      },
                    ],
                  },
                },
              },
            ],
            layout: {
              baseColumns: 6,
              items: [{ cardId: "views", size: "cube" }],
              overrides: {},
            },
          });
          const dashboardCreate = {
            subject: { type: "personal" },
            type: "dashboard",
            action: "create",
            idempotencyKey: "create-dashboard-01",
            data: {
              name: "Personal overview",
              config: dashboardConfig({ type: "site", siteId: "s" }),
            },
          };
          const dashboardHelpResult = await call("get_help", {
            topic: "save_resource",
            item: "dashboard",
            detail: "schema",
          });
          expect(dashboardHelpResult.isError).not.toBe(true);
          const dashboardHelp = dashboardHelpResult.payload;
          expect(dashboardHelp.dataSchemas.create).toBeTruthy();
          expect(dashboardHelp.dataSchemas.update).toBeTruthy();
          expect(dashboardHelp.dataSchemas.cardEdits).toBeTruthy();
          const modules: { id: string; help: object }[] =
            dashboardHelp.schemaModules;
          const refs = (value: unknown) =>
            JSON.stringify(value).match(
              /urn:insightflare:dashboard:canvas-v2:\w+/g,
            ) ?? [];
          const rootRefs = refs(dashboardHelp.dataSchemas);
          expect(rootRefs).toEqual(
            expect.arrayContaining([
              "urn:insightflare:dashboard:canvas-v2:config",
              "urn:insightflare:dashboard:canvas-v2:card_edits",
            ]),
          );
          // Every reference leads to a document, however deep it is.
          const seen = new Set<string>();
          for (const { id, help } of modules) {
            if (seen.has(id)) continue;
            seen.add(id);
            const module = await call("get_help", help);
            expect(module.isError).not.toBe(true);
            const { schema, schemaModules } = module.payload;
            expect(schema.$id).toBe(id);
            const linked = schemaModules.map(
              (entry: { id: string }) => entry.id,
            );
            for (const ref of refs(schema))
              expect([id, ...linked]).toContain(ref);
            modules.push(...schemaModules);
          }
          expect(seen).toContain("urn:insightflare:dashboard:canvas-v2:card");
          expect(seen).toContain(
            "urn:insightflare:dashboard:canvas-v2:explore_visit",
          );
          expect(
            (await callResult("save_resource", dashboardCreate)).executed,
          ).toBe(false);
          expect(
            (
              await call("save_resource", {
                ...dashboardCreate,
                data: {
                  ...dashboardCreate.data,
                  config: dashboardConfig({ type: "site", siteId: "outside" }),
                },
              })
            ).isError,
          ).toBe(true);
          expect(
            (
              await call("save_resource", {
                ...dashboardCreate,
                data: {
                  ...dashboardCreate.data,
                  config: dashboardConfig({ type: "team", teamId: "t" }),
                },
              })
            ).isError,
          ).toBe(true);
          const dashboard = await callResult("save_resource", {
            ...dashboardCreate,
            dryRun: false,
          });
          const dashboardItem = {
            subject: dashboardCreate.subject,
            type: "dashboard",
            id: dashboard.data.id,
          };
          expect(dashboard.data).toMatchObject({
            visibility: "private",
            teamId: null,
            cardCount: 1,
            isOwner: true,
            revision: 1,
            configVersion: 2,
          });
          expect(dashboard.data).not.toHaveProperty("config");
          expect(
            (
              await callResult("save_resource", {
                ...dashboardCreate,
                dryRun: false,
              })
            ).data.id,
          ).toBe(dashboardItem.id);
          expect(
            (
              await callResult("get_resource", {
                ...dashboardItem,
                includeConfig: true,
              })
            ).data.config.cards[0].id,
          ).toBe("views");
          expect(
            (
              await callResult("get_resource", {
                ...dashboardItem,
                cardId: "views",
              })
            ).data.card.id,
          ).toBe("views");
          expect(
            (
              await callResult("discover", {
                type: "resource",
                resourceType: "dashboard",
                subject: dashboardCreate.subject,
              })
            ).items,
          ).toEqual([expect.objectContaining({ id: dashboardItem.id })]);
          const dashboardWindow = {
            kind: "preset",
            preset: "last_7_days",
            timeZone: "UTC",
          } as const;
          const comparisonOverview = await callResult("query", {
            subject,
            type: "traffic",
            timeRange: dashboardWindow,
          });
          const dayMs = 86_400_000;
          const utcToday = Math.floor(Date.now() / dayMs) * dayMs;
          const trendDays = [utcToday - 2 * dayMs, utcToday - dayMs] as const;
          const visitIds = [
            "v1-trend-first",
            "v1-trend-second",
            "v1-trend-third",
          ];
          db.prepare("INSERT INTO site_identities(site_id) VALUES ('s')").run();
          const insertVisit = db.prepare(
            `INSERT INTO visits(visit_id,site_id,visitor_id,session_id,status,started_at,last_activity_at,pathname,hostname,site_pk)
            VALUES(?, 's', 'v1-trend-visitor', 'v1-trend-session', 'complete', ?, ?, '/trend-fixture', 'example.org',
              (SELECT site_pk FROM site_identities WHERE site_id='s'))`,
          );
          for (const [index, id] of visitIds.entries()) {
            const stamp = trendDays[index === 0 ? 0 : 1] + dayMs / 2 + index;
            insertVisit.run(id, stamp, stamp);
          }
          const migratedTile = {
            queries: [
              {
                id: "views-binding",
                kind: "fixed",
                definitionId: "traffic.views",
                shape: "scalar",
              },
              {
                id: "views-binding-trend",
                kind: "fixed",
                definitionId: "traffic.views",
                shape: "time-series",
              },
            ],
            visualization: {
              bindings: {
                trend: [{ datasetId: "views-binding-trend", fieldId: "value" }],
              },
            },
          };
          const migratedRead = {
            cardId: "views",
            status: "ok",
            queriesExecuted: 2,
            datasetEncoding: "typed-dataset-refs-v1",
            queries: [
              {
                queryId: "views-binding",
                status: "ok",
                datasetId: "views-binding",
              },
              {
                queryId: "views-binding-trend",
                status: "ok",
                datasetId: "views-binding-trend",
              },
            ],
          };
          const cardData = await callResult("get_resource", {
            ...dashboardItem,
            view: "both",
            cardId: "views",
            timeRange: dashboardWindow,
          });
          expect(cardData.definition.data).toMatchObject({
            configVersion: 2,
            card: { id: "views", ...migratedTile },
          });
          expect(cardData.data).toMatchObject(migratedRead);
          const metricOverview = await callResult("query", {
            subject,
            type: "traffic",
            timeRange: dashboardWindow,
          });
          const actualViews = metricOverview.data.current.views;
          expect(actualViews).toBe(3);
          // Compare both outputs to the regular analytics queries for the
          // same scope/range, not to another converted Canvas card.
          const comparisonTrend = await callResult("query", {
            subject,
            type: "traffic",
            view: "timeseries",
            timeRange: dashboardWindow,
            params: { interval: "day" },
          });
          const points = comparisonTrend.data.points as {
            timestampMs: number;
            views: number;
          }[];
          expect(comparisonTrend.data.interval).toBe("day");
          expect(
            points
              .filter(({ views }) => views > 0)
              .map(({ timestampMs, views }) => ({ timestampMs, views })),
          ).toEqual([
            { timestampMs: trendDays[0], views: 1 },
            { timestampMs: trendDays[1], views: 2 },
          ]);
          const migratedDatasets = [
            {
              id: "views-binding",
              totals: { value: { kind: "value", value: actualViews } },
            },
            {
              id: "views-binding-trend",
              kind: "table",
              rows: points.map(({ timestampMs, views }) => ({
                values: {
                  time: { kind: "value", value: timestampMs },
                  value: { kind: "value", value: views },
                },
              })),
            },
          ];
          expect(cardData.data.datasets).toMatchObject(migratedDatasets);
          for (const query of cardData.data.queries)
            expect(query).not.toHaveProperty("current");
          // An actual V1 row, not a newly created canvas which accepted a V1
          // write payload.
          const legacyDashboardId = "p3-stored-v1";
          const legacyConfig = JSON.stringify(dashboardCreate.data.config);
          db.prepare(
            "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,'u',NULL,'private','Historical dashboard',?,1,1)",
          ).run(legacyDashboardId, legacyConfig);
          const legacyItem = { ...dashboardItem, id: legacyDashboardId };
          const legacyData = await callResult("get_resource", {
            ...legacyItem,
            view: "both",
            cardId: "views",
            timeRange: dashboardWindow,
          });
          const compatibleRead = {
            version: "1",
            definition: {
              data: {
                configVersion: 2,
                storedConfigVersion: 1,
                card: { id: "views", ...migratedTile },
              },
            },
            data: { ...migratedRead, datasets: migratedDatasets },
          };
          expect(legacyData).toMatchObject(compatibleRead);
          expect(legacyData.data).not.toHaveProperty("bindings");
          const normalizedLegacyData = await callResult("get_resource", {
            ...legacyItem,
            configVersion: 2,
            view: "both",
            cardId: "views",
            timeRange: dashboardWindow,
          });
          expect(normalizedLegacyData).toMatchObject(compatibleRead);
          expect(
            db
              .prepare(
                "SELECT config_json,config_version,revision FROM dashboards WHERE id=?",
              )
              .get(legacyDashboardId),
          ).toEqual({
            config_json: legacyConfig,
            config_version: 1,
            revision: 1,
          });
          db.prepare("DELETE FROM dashboards WHERE id=?").run(
            legacyDashboardId,
          );
          // Its two copies do not fit in a response, a single one does.
          const longId = "long-dashboard";
          const source = dashboardConfig({ type: "site", siteId: "s" });
          const longIds = Array.from({ length: 60 }, (_, i) => "views-" + i);
          db.prepare(
            "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,'u',NULL,'private','Long dashboard',?,1,1)",
          ).run(
            longId,
            JSON.stringify({
              ...source,
              layout: {
                ...source.layout,
                items: longIds.map((cardId) => ({ cardId, size: "cube" })),
              },
              cards: longIds.map((id) => {
                const { value } = source.cards[0]!.slots;
                return {
                  ...source.cards[0],
                  id,
                  title: "Views ".repeat(20).trim(),
                  slots: {
                    value: {
                      ...value,
                      bindings: [{ ...value.bindings[0], id: id + "-binding" }],
                    },
                  },
                };
              }),
            }),
          );
          const long = await call("get_resource", {
            ...dashboardItem,
            id: longId,
            includeConfig: true,
          });
          expect(long.isError).not.toBe(true);
          expect(JSON.parse(long.content[0].text)).toEqual({
            type: "dashboard_reference",
            resultAt: "structuredContent",
          });
          expect(long.payload.data.config.cards).toHaveLength(60);
          db.prepare("DELETE FROM dashboards WHERE id=?").run(longId);
          db.prepare("DELETE FROM visits WHERE visit_id IN (?,?,?)").run(
            ...visitIds,
          );
          db.prepare("DELETE FROM site_identities WHERE site_id='s'").run();
          expect(
            (
              await call("save_resource", {
                ...dashboardItem,
                action: "update",
                expectedVersion: dashboard.version,
                dryRun: false,
                data: { config: dashboardCreate.data.config },
              })
            ).isError,
          ).toBe(true);
          expect(
            (await call("get_resource", { ...dashboardItem, view: "data" }))
              .isError,
          ).toBe(true);
          const card = (
            await callResult("get_resource", {
              ...dashboardItem,
              cardId: "views",
            })
          ).data.card;
          const cardEdit = {
            ...dashboardItem,
            action: "update",
            expectedVersion: dashboard.version,
            data: {
              cardEdits: [
                { action: "upsert", card: { ...card, title: "Traffic views" } },
              ],
            },
          };
          expect((await callResult("save_resource", cardEdit)).executed).toBe(
            false,
          );
          expect(
            (
              await callResult("get_resource", {
                ...dashboardItem,
                cardId: "views",
              })
            ).data.card.title,
          ).toBe("Views");
          const edited = await callResult("save_resource", {
            ...cardEdit,
            dryRun: false,
          });
          expect(edited.version).toBe("2");
          expect(
            (
              await callResult("get_resource", {
                ...dashboardItem,
                cardId: "views",
              })
            ).data.card.title,
          ).toBe("Traffic views");
          expect(
            await call("save_resource", { ...cardEdit, dryRun: false }),
          ).toMatchObject({
            isError: true,
            payload: {
              code: "conflict",
              recovery: expect.stringContaining("latest version"),
            },
          });
          const removed = await callResult("save_resource", {
            ...dashboardItem,
            action: "update",
            expectedVersion: edited.version,
            dryRun: false,
            data: { cardEdits: [{ action: "remove", cardId: "views" }] },
          });
          expect(removed.data.cardCount).toBe(0);
          const added = await callResult("save_resource", {
            ...dashboardItem,
            action: "update",
            expectedVersion: removed.version,
            dryRun: false,
            data: { cardEdits: [{ action: "upsert", card, size: "cube" }] },
          });
          expect(added.data.cardCount).toBe(1);
          const changedDashboard = await callResult("save_resource", {
            ...dashboardItem,
            action: "update",
            expectedVersion: added.version,
            data: { name: "Renamed" },
            dryRun: false,
          });
          expect(changedDashboard.version).toBe("5");
          expect(
            (
              await call("save_resource", {
                ...dashboardItem,
                action: "update",
                expectedVersion: dashboard.version,
                data: { name: "Stale" },
                dryRun: false,
              })
            ).isError,
          ).toBe(true);
          expect(
            (
              await call("delete_resource", {
                ...dashboardItem,
                confirmId: dashboardItem.id,
                expectedVersion: dashboard.version,
              })
            ).isError,
          ).toBe(true);
          expect(
            (await callResult("delete_resource", dashboardItem)).version,
          ).toBe(changedDashboard.version);
          expect(
            (
              await callResult("delete_resource", {
                ...dashboardItem,
                confirmId: dashboardItem.id,
                expectedVersion: changedDashboard.version,
              })
            ).deleted,
          ).toBe(true);
          expect(
            (await call("save_resource", { ...dashboardCreate, dryRun: false }))
              .isError,
          ).toBe(true);
          const teamDashboardCreate = {
            ...dashboardCreate,
            subject: { type: "team", id: "t" },
            idempotencyKey: "team-dashboard-create",
            data: {
              ...dashboardCreate.data,
              visibility: "team",
              name: "Team overview",
            },
          };
          const teamDashboard = await callResult("save_resource", {
            ...teamDashboardCreate,
            dryRun: false,
          });
          expect(teamDashboard.data).toMatchObject({
            teamId: "t",
            visibility: "team",
          });
          expect(
            (
              await call("get_resource", {
                ...dashboardItem,
                id: teamDashboard.data.id,
              })
            ).isError,
          ).toBe(true);
          db.prepare("UPDATE api_keys SET scopes_json=? WHERE id='k'").run(
            JSON.stringify(["analytics:read", "analysis:read"]),
          );
          const keyDashboard = await rpc(
            "tools/call",
            {
              name: "get_resource",
              arguments: {
                subject: teamDashboardCreate.subject,
                type: "dashboard",
                id: teamDashboard.data.id,
              },
            },
            "2026-07-28",
            "tools/call",
            key.apiKey,
          );
          expect(
            toolPayload(JSON.parse(await keyDashboard.text()).result).data.id,
          ).toBe(teamDashboard.data.id);
          const restDashboard = (path: string, method = "GET") =>
            v1Routes.request(
              "https://insight.example.org" + path,
              { method, headers: { authorization: "Bearer " + key.apiKey } },
              env,
              {
                waitUntil: () => {},
                passThroughOnException: () => {},
                props: {},
              },
            );
          const restList = await restDashboard("/team/dashboards");
          expect(restList.status).toBe(200);
          expect(((await restList.json()) as any).data.items).toEqual([
            expect.objectContaining({ id: teamDashboard.data.id }),
          ]);
          const restGet = await restDashboard(
            "/team/dashboards/" + teamDashboard.data.id + "?includeConfig=true",
          );
          expect(restGet.status).toBe(200);
          expect(((await restGet.json()) as any).data.config.cards[0].id).toBe(
            "views",
          );
          expect(
            (
              await restDashboard(
                "/team/dashboards/" + teamDashboard.data.id,
                "PATCH",
              )
            ).status,
          ).toBe(405);
          expect(
            (await restDashboard("/team/dashboards/" + dashboardItem.id))
              .status,
          ).toBe(404);
          // Exercise the native Explore card through the actual OAuth and
          // API-key dispatchers, not only the fixed legacy binding above.
          const nativeTeamDashboard = await callResult("save_resource", {
            subject: teamDashboardCreate.subject,
            type: "dashboard",
            id: teamDashboard.data.id,
            action: "update",
            expectedVersion: teamDashboard.version,
            dryRun: false,
            data: {
              cardEdits: [
                {
                  action: "upsert",
                  card: {
                    id: "views",
                    title: "Visit Explore views",
                    queries: [
                      {
                        kind: "explore",
                        id: "native-views",
                        source: { type: "site", siteId: "s" },
                        context: { filterMode: "inherit" },
                        definition: {
                          source: "visit",
                          measures: [
                            {
                              id: "views",
                              operation: "metric",
                              metric: "views",
                            },
                          ],
                        },
                      },
                    ],
                    transforms: [],
                    visualization: {
                      mode: "preset",
                      presetId: "metric",
                      presetVersion: 1,
                      bindings: {
                        value: [
                          { datasetId: "native-views", fieldId: "views" },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          });
          expect(nativeTeamDashboard.version).toBe("2");
          // A draft is read with the same permissions, and stays a draft.
          const draft = await callResult("save_resource", {
            subject: teamDashboardCreate.subject,
            type: "dashboard",
            id: teamDashboard.data.id,
            action: "update",
            expectedVersion: nativeTeamDashboard.version,
            data: {
              cardEdits: [
                {
                  action: "add_preset",
                  preset: "traffic-summary",
                  answers: { source: { type: "site", siteId: "s" } },
                },
              ],
              previewCard: {
                cardId: "traffic-summary",
                timeRange: dashboardWindow,
              },
            },
          });
          expect(draft).toMatchObject({
            executed: false,
            preview: {
              cardsAdded: ["traffic-summary"],
              dataExecution: "one_card",
              cardData: {
                status: "ok",
                datasetEncoding: "typed-dataset-refs-v1",
                queries: [{ status: "ok", datasetId: "summary" }],
                datasets: [
                  {
                    id: "summary",
                    totals: {
                      views: {
                        kind: "value",
                        value: comparisonOverview.data.current.views,
                      },
                    },
                  },
                ],
              },
            },
          });
          const nativeCardRead = {
            subject: teamDashboardCreate.subject,
            type: "dashboard",
            id: teamDashboard.data.id,
            cardId: "views",
            view: "both",
            configVersion: 2,
            timeRange: dashboardWindow,
          };
          const nativeCard = await callResult("get_resource", nativeCardRead);
          expect(nativeCard.data).toMatchObject({
            status: "ok",
            queriesExecuted: 1,
            datasetEncoding: "typed-dataset-refs-v1",
            queries: [
              {
                queryId: "native-views",
                status: "ok",
                datasetId: "native-views",
              },
            ],
            datasets: [
              {
                id: "native-views",
                metadata: { factSource: "visit", precision: "exact" },
                totals: {
                  views: {
                    kind: "value",
                    value: comparisonOverview.data.current.views,
                  },
                },
              },
            ],
          });
          const keyNativeResponse = await rpc(
            "tools/call",
            { name: "get_resource", arguments: nativeCardRead },
            "2026-07-28",
            "tools/call",
            key.apiKey,
          );
          const keyNative = withPayload(
            JSON.parse(await keyNativeResponse.text()).result,
          );
          expect(keyNative.isError).not.toBe(true);
          expect(keyNative.payload.data.datasets[0].totals).toEqual(
            nativeCard.data.datasets[0].totals,
          );
          expect(
            (
              await call("get_resource", {
                type: "site",
                subject,
                id: subject.id,
                configVersion: 2,
              })
            ).isError,
          ).toBe(true);
          expect(
            (
              await call("discover", {
                type: "resource",
                resourceType: "dashboard",
                subject,
              })
            ).isError,
          ).toBe(true);
          // A shared dashboard does not override the key's current site restriction.
          db.prepare("UPDATE api_keys SET site_ids_json=? WHERE id='k'").run(
            JSON.stringify(["s2"]),
          );
          expect(
            (await restDashboard("/team/dashboards/" + teamDashboard.data.id))
              .status,
          ).toBe(404);
          const restrictedNativeResponse = await rpc(
            "tools/call",
            { name: "get_resource", arguments: nativeCardRead },
            "2026-07-28",
            "tools/call",
            key.apiKey,
          );
          const restrictedNative = JSON.parse(
            await restrictedNativeResponse.text(),
          ).result;
          expect(restrictedNative.isError).toBe(true);
          expect(restrictedNative).not.toHaveProperty("structuredContent");
          const hiddenList = await restDashboard("/team/dashboards");
          expect(hiddenList.status).toBe(200);
          expect(
            ((await hiddenList.json()) as { data: { items: unknown[] } }).data
              .items,
          ).toEqual([]);
          db.prepare("UPDATE api_keys SET site_ids_json=? WHERE id='k'").run(
            "[]",
          );
          db.prepare(
            "UPDATE dashboards SET config_json=?,config_version=1 WHERE id=?",
          ).run(
            JSON.stringify(
              dashboardConfig({ type: "site", siteId: "outside" }),
            ),
            teamDashboard.data.id,
          );
          expect(
            (
              await call("get_resource", {
                subject: teamDashboardCreate.subject,
                type: "dashboard",
                id: teamDashboard.data.id,
              })
            ).isError,
          ).toBe(true);
          const funnelCreate = {
            subject,
            type: "funnel",
            action: "create",
            idempotencyKey: "create-funnel-01",
            data: {
              name: "Signup funnel",
              filterDslVersion: 1,
              progressionScope: "session",
              conversionWindowMs: null,
              steps: [
                { id: "first", filterDsl: 'page.path eq "/first"' },
                { id: "second", filterDsl: 'page.path eq "/second"' },
              ],
            },
          };
          expect(
            (await call("save_resource", funnelCreate)).payload,
          ).toMatchObject({ executed: false });
          expect(
            (
              await call("save_resource", {
                ...funnelCreate,
                data: { ...funnelCreate.data, steps: [] },
              })
            ).isError,
          ).toBe(true);
          const funnelCreated = await callResult("save_resource", {
            ...funnelCreate,
            dryRun: false,
          });
          expect(funnelCreated.version).toMatch(/^[a-f0-9]{64}$/);
          const funnelItem = {
            subject,
            type: "funnel",
            id: funnelCreated.data.id,
          };
          expect(
            (
              await callResult("save_resource", {
                ...funnelCreate,
                dryRun: false,
              })
            ).data.id,
          ).toBe(funnelItem.id);
          expect(
            (
              await call("save_resource", {
                ...funnelCreate,
                dryRun: false,
                data: { ...funnelCreate.data, name: "Changed" },
              })
            ).isError,
          ).toBe(true);
          async function verifyDashboardBinding(
            definitionId: string,
            shape: string,
            visualization: string,
            slotId: string,
            sourceParams: Record<string, string>,
            key: string,
            semanticParams: Record<string, unknown> = {},
            comparison: "off" | "previous" = "off",
            source: object = { type: "site", siteId: "s" },
          ) {
            const config = dashboardConfig(source);
            const oldCard = config.cards[0];
            const card = {
              ...oldCard,
              visualization: { type: visualization, options: {} },
              slots: {
                [slotId]: {
                  type: { definitionId, shape, semanticParams },
                  bindings: [
                    { ...oldCard.slots.value.bindings[0], sourceParams },
                  ],
                },
              },
            };
            const fixtureConfig = {
              ...config,
              defaults: {
                ...config.defaults,
                comparison: { mode: comparison },
              },
              cards: [card],
              layout: {
                ...config.layout,
                items: [
                  {
                    cardId: "views",
                    size: shape === "scalar" ? "cube" : "bigCube",
                  },
                ],
              },
            };
            const created = await callResult("save_resource", {
              ...dashboardCreate,
              idempotencyKey: key,
              dryRun: false,
              data: { name: key, config: fixtureConfig },
            });
            expect(created.data.configVersion).toBe(2);
            const target = {
              subject: dashboardCreate.subject,
              type: "dashboard",
              id: created.data.id,
            };
            const selection = {
              view: "data",
              cardId: "views",
              timeRange: {
                kind: "preset",
                preset: shape === "matrix" ? "yesterday" : "last_7_days",
                timeZone: "UTC",
              },
            };
            const result = await call("get_resource", {
              ...target,
              ...selection,
            });
            expect(
              result.isError,
              `${key}: ${result.content[0].text.slice(0, 240)}`,
            ).not.toBe(true);
            const v2 = result.payload.data;
            expect(v2).toMatchObject({
              status: "ok",
              datasetEncoding: "typed-dataset-refs-v1",
              datasets: expect.arrayContaining([
                expect.objectContaining({ id: "views-binding" }),
              ]),
            });
            if (sourceParams.goalId || sourceParams.funnelId) {
              const referenced = {
                subject,
                type: sourceParams.goalId ? "goal" : "funnel",
                id: sourceParams.goalId ?? sourceParams.funnelId,
              };
              const definition = await callResult("get_resource", {
                ...referenced,
                includeReferences: true,
              });
              expect(definition.references).toMatchObject({
                complete: false,
                items: expect.arrayContaining([
                  expect.objectContaining({
                    dashboardId: target.id,
                    cardId: "views",
                    // References name the V2 role the stored slot became.
                    slotId: expect.any(String),
                    bindingId: "views-binding",
                  }),
                ]),
              });
              const impact = await callResult("delete_resource", referenced);
              expect(impact.references).toEqual(definition.references);
            }
            const preview = await callResult("delete_resource", target);
            expect(
              (
                await callResult("delete_resource", {
                  ...target,
                  confirmId: target.id,
                  expectedVersion: preview.version,
                })
              ).deleted,
            ).toBe(true);
            // A real historical row must read just like its V2 replacement.
            const historicalId = target.id + "-v1";
            db.prepare(
              "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,'u',NULL,'private',?,?,1,1)",
            ).run(historicalId, key, JSON.stringify(fixtureConfig));
            try {
              const legacy = (
                await callResult("get_resource", {
                  ...target,
                  ...selection,
                  id: historicalId,
                })
              ).data;
              // Requests capture different clocks. Compare the typed values, not timestamps in provider metadata.
              const datasets = (read: {
                datasets: {
                  id: string;
                  kind: string;
                  columns: unknown;
                  rows: unknown;
                  totals?: unknown;
                }[];
              }) =>
                read.datasets.map(({ id, kind, columns, rows, totals }) => ({
                  id,
                  kind,
                  columns,
                  rows,
                  totals,
                }));
              expect(legacy.status).toEqual(v2.status);
              expect(datasets(legacy)).toEqual(datasets(v2));
              if (shape === "matrix") {
                const matrix = v2.datasets[0];
                expect(v2.queries[0].datasetId).toBe(matrix.id);
                expect(matrix.rows).toHaveLength(168);
                expect(matrix.rows[0].values).toMatchObject({
                  x: { value: 0 },
                  y: { value: 0 },
                  value: { kind: expect.any(String) },
                });
                const textMirror = JSON.parse(result.content[0].text);
                if (textMirror.type === "canvas_card_data_reference") {
                  expect(textMirror).toMatchObject({
                    cardId: "views",
                    status: "ok",
                    datasetEncoding: "typed-dataset-refs-v1",
                    dataAt: "structuredContent.data",
                  });
                } else {
                  expect(result).not.toHaveProperty("structuredContent");
                }
              }
              return legacy;
            } finally {
              db.prepare("DELETE FROM dashboards WHERE id=?").run(historicalId);
            }
          }
          const funnelCardData = await verifyDashboardBinding(
            "funnel.steps",
            "ordered-steps",
            "funnel",
            "steps",
            { funnelId: funnelItem.id },
            "card-funnel-test",
          );
          expect(funnelCardData).toMatchObject({
            status: "ok",
            datasets: [
              {
                kind: "funnel",
                business: {
                  steps: expect.arrayContaining([
                    expect.objectContaining({ stepId: "first" }),
                    expect.objectContaining({ stepId: "second" }),
                  ]),
                },
              },
            ],
          });

          const calculatedCard = await verifyDashboardBinding(
            "calculated",
            "scalar",
            "metric",
            "value",
            {},
            "card-formula-test",
            {
              operands: {
                A: { definitionId: "traffic.views" },
                B: { definitionId: "traffic.views" },
              },
              formula: "A+B",
            },
            "previous",
          );
          expect(calculatedCard).toMatchObject({
            status: "ok",
            referenceDatasets: expect.arrayContaining([
              expect.objectContaining({
                id: "views-binding",
                totals: { value: { kind: "value", value: expect.any(Number) } },
              }),
            ]),
          });

          expect(
            calculatedCard.datasets.find(
              ({ id }: { id: string }) => id === "views-binding",
            ).totals.value.value,
          ).toBe(comparisonOverview.data.current.views * 2);
          const multiSiteCard = await verifyDashboardBinding(
            "traffic.views",
            "scalar",
            "metric",
            "value",
            {},
            "card-sites-test",
            {},
            "off",
            { type: "sites", siteIds: ["s", "s2"] },
          );
          const secondOverview = await callResult("query", {
            subject: { type: "site", id: "s2" },
            type: "traffic",
            timeRange: {
              kind: "preset",
              preset: "last_7_days",
              timeZone: "UTC",
            },
          });
          expect(multiSiteCard).toMatchObject({
            status: "ok",
            datasets: expect.arrayContaining([
              expect.objectContaining({
                id: "views-binding",
                totals: { value: { kind: "value", value: expect.any(Number) } },
              }),
            ]),
          });

          expect(multiSiteCard.datasets[0].totals.value.value).toBe(
            comparisonOverview.data.current.views +
              secondOverview.data.current.views,
          );
          expect(
            (
              await call("save_resource", {
                ...dashboardCreate,
                data: {
                  ...dashboardCreate.data,
                  config: dashboardConfig({
                    type: "sites",
                    siteIds: ["s", "outside"],
                  }),
                },
              })
            ).isError,
          ).toBe(true);
          const geoCard = await verifyDashboardBinding(
            "traffic.visitors",
            "geo-series",
            "geo-map",
            "geo",
            {},
            "card-geo-test",
          );
          expect(geoCard).toMatchObject({
            status: "ok",
            queriesExecuted: 1,
            datasets: [
              {
                metadata: { truncated: expect.any(Boolean) },
                columns: expect.arrayContaining([
                  expect.objectContaining({ id: "location" }),
                ]),
                rows: expect.any(Array),
              },
            ],
          });

          const heatmapCard = await verifyDashboardBinding(
            "traffic.views",
            "matrix",
            "heatmap",
            "cells",
            {},
            "card-heatmap-test",
          );
          expect(heatmapCard).toMatchObject({
            status: "ok",
            queriesExecuted: 1,
            datasets: [{ metadata: { grain: "day-of-week/hour" } }],
          });

          expect(heatmapCard.datasets[0].rows).toHaveLength(168);
          const categoryData = await verifyDashboardBinding(
            "traffic.views",
            "category-series",
            "category-bar",
            "series",
            {},
            "card-category-test",
            { dimension: "geo.country" },
          );
          expect(categoryData).toMatchObject({
            status: "ok",
            datasets: [
              {
                metadata: {
                  truncated: expect.any(Boolean),
                  provider: { shareBasis: "returned-counts" },
                },
                rows: expect.any(Array),
              },
            ],
          });

          const performanceData = await verifyDashboardBinding(
            "performance.lcp",
            "scalar",
            "metric",
            "value",
            {},
            "card-performance-test",
            { statistic: "p75" },
          );
          expect(performanceData).toMatchObject({
            status: "ok",
            datasets: expect.arrayContaining([
              expect.objectContaining({
                id: "views-binding",
                totals: expect.objectContaining({
                  value: expect.objectContaining({ kind: expect.any(String) }),
                }),
              }),
            ]),
          });

          const performanceTrend = await verifyDashboardBinding(
            "performance.lcp",
            "time-series",
            "time-series",
            "series",
            {},
            "card-performance-trend-test",
            { statistic: "p75" },
          );
          expect(performanceTrend).toMatchObject({
            status: "ok",
            datasets: [
              {
                rows: expect.any(Array),
                columns: expect.arrayContaining([
                  expect.objectContaining({ id: "time" }),
                ]),
              },
            ],
          });

          const retentionData = await verifyDashboardBinding(
            "retention.cohorts",
            "cohort-matrix",
            "retention",
            "cohorts",
            {},
            "card-retention-test",
            { granularity: "day" },
          );
          expect(retentionData).toMatchObject({
            status: "ok",
            datasets: [
              {
                kind: "cohort",
                business: { granularity: "day", cohorts: expect.any(Array) },
              },
            ],
          });

          const eventCategoryData = await verifyDashboardBinding(
            "event.count",
            "category-series",
            "category-bar",
            "series",
            {},
            "card-event-category-test",
            { dimension: "event.name" },
          );
          expect(eventCategoryData).toMatchObject({
            status: "ok",
            datasets: [
              {
                rows: expect.any(Array),
                columns: expect.arrayContaining([
                  expect.objectContaining({ id: "category" }),
                ]),
              },
            ],
          });

          const realtimeData = await verifyDashboardBinding(
            "realtime.active-visitors",
            "scalar",
            "metric",
            "value",
            {},
            "card-realtime-test",
          );
          expect(realtimeData).toMatchObject({
            status: "ok",
            datasets: [
              {
                metadata: { factSource: "realtime" },
                totals: { value: { value: expect.any(Number) } },
              },
            ],
          });

          const funnelRead = await callResult("get_resource", funnelItem);
          expect(funnelRead.version).toBe(funnelCreated.version);
          const funnelUpdate = {
            ...funnelItem,
            action: "update",
            expectedVersion: funnelRead.version,
            data: { name: "Updated funnel" },
          };
          expect(
            (await callResult("save_resource", funnelUpdate)).executed,
          ).toBe(false);
          const updatedFunnel = await callResult("save_resource", {
            ...funnelUpdate,
            dryRun: false,
          });
          expect(updatedFunnel.data.name).toBe("Updated funnel");
          expect(updatedFunnel.version).not.toBe(funnelRead.version);
          expect(
            (await call("save_resource", { ...funnelUpdate, dryRun: false }))
              .isError,
          ).toBe(true);
          const funnelPreview = await callResult("delete_resource", funnelItem);
          expect(funnelPreview).toMatchObject({
            preview: true,
            version: updatedFunnel.version,
          });
          expect(
            (
              await call("delete_resource", {
                ...funnelItem,
                confirmId: funnelItem.id,
                expectedVersion: funnelRead.version,
              })
            ).isError,
          ).toBe(true);
          expect(
            (
              await callResult("delete_resource", {
                ...funnelItem,
                confirmId: funnelItem.id,
                expectedVersion: funnelPreview.version,
              })
            ).archived,
          ).toBe(true);
          expect((await call("get_resource", funnelItem)).isError).toBe(true);
          expect(
            (await call("save_resource", { ...funnelCreate, dryRun: false }))
              .isError,
          ).toBe(true);
          const goal = { subject, type: "goal" };
          const create = {
            ...goal,
            action: "create",
            idempotencyKey: "create-goal-01",
            data: { name: "test", filterDsl: 'geo.country eq "US"' },
          };
          expect((await call("save_resource", create)).payload).toMatchObject({
            executed: false,
            preview: {
              action: "create",
              type: "goal",
              versionReserved: false,
              changes: expect.arrayContaining([
                expect.objectContaining({ field: "name", after: "test" }),
              ]),
            },
          });
          expect(
            (await call("save_resource", { ...create, id: "already-set" }))
              .isError,
          ).toBe(true);
          expect(
            (
              await call("save_resource", {
                ...create,
                dryRun: false,
                idempotencyKey: undefined,
              })
            ).isError,
          ).toBe(true);
          const created = await call("save_resource", {
            ...create,
            dryRun: false,
          });
          expect(created.isError).not.toBe(true);
          const item = { ...goal, id: created.payload.data.id };
          expect(
            (await call("save_resource", { ...create, dryRun: false })).payload
              .data.id,
          ).toBe(item.id);
          expect(
            (
              await call("save_resource", {
                ...create,
                dryRun: false,
                data: { ...create.data, name: "changed" },
              })
            ).isError,
          ).toBe(true);
          expect(
            await tool("discover", {
              type: "resource",
              resourceType: "goal",
              subject,
            }),
          ).toContain(item.id);
          for (const type of ["goal.summary", "goal.timeseries"])
            expect
              .soft(
                await tool("query", {
                  subject,
                  ...queryOf(type),
                  params: { goalId: item.id },
                }),
                type,
              )
              .toContain("resolvedRange");
          for (const view of ["data", "both"]) {
            const result = await tool("get_resource", {
              ...item,
              view,
              timeRange: { kind: "preset", preset: "last_30_days" },
            });
            expect(result).toContain("resolvedRange");
            if (view === "both") expect(result).toContain("definition");
          }
          const goalCardData = await verifyDashboardBinding(
            "goal.converted",
            "scalar",
            "metric",
            "value",
            { goalId: item.id },
            "card-goal-test",
          );
          expect(goalCardData).toMatchObject({
            status: "ok",
            datasets: expect.arrayContaining([
              expect.objectContaining({
                id: "views-binding",
                totals: { value: { kind: "value", value: expect.any(Number) } },
              }),
            ]),
          });

          const eventCardData = await verifyDashboardBinding(
            "event.count",
            "time-series",
            "time-series",
            "series",
            {},
            "card-event-test",
          );
          expect(eventCardData).toMatchObject({
            status: "ok",
            datasets: [
              {
                rows: expect.any(Array),
                columns: expect.arrayContaining([
                  expect.objectContaining({ id: "time" }),
                ]),
              },
            ],
          });

          const read = await call("get_resource", item);
          const version = read.payload.version;
          const update = {
            ...item,
            action: "update",
            dryRun: false,
            data: { name: "updated" },
            expectedVersion: version,
          };
          expect(
            (await call("save_resource", { ...update, dryRun: true })).payload,
          ).toMatchObject({
            executed: false,
            version,
            preview: {
              action: "update",
              type: "goal",
              changes: [{ field: "name", before: "test", after: "updated" }],
              versionReserved: false,
            },
          });
          expect((await call("save_resource", update)).payload.data.name).toBe(
            "updated",
          );
          expect((await call("save_resource", update)).isError).toBe(true);
          expect(
            (
              await call("delete_resource", {
                ...item,
                confirmId: item.id,
                expectedVersion: version,
              })
            ).isError,
          ).toBe(true);
          const preview = await call("delete_resource", item);
          expect(preview.payload.preview).toBe(true);
          expect(
            (
              await call("delete_resource", {
                ...item,
                confirmId: item.id,
                expectedVersion: preview.payload.version,
              })
            ).payload.archived,
          ).toBe(true);
          expect((await call("get_resource", item)).isError).toBe(true);
          expect(
            (await call("query_system", { type: "tasks" })).payload.data.status,
          ).toBe("no_data");
          for (const invalidSystemArgs of [
            { type: "tasks", limit: 1 },
            { type: "tasks", status: "failed" },
            { type: "tasks", extra: true },
          ]) {
            const invalidSystem = await call("query_system", invalidSystemArgs);
            expect(invalidSystem.isError).toBe(true);
            expect(invalidSystem.payload).toMatchObject({
              code: "invalid_params",
              issues: [{ path: [], reason: "unrecognized_keys" }],
            });
          }
          db.exec(
            "INSERT INTO scheduled_task_runs(id,invocation_id,task_key,task_name,trigger_type,status,started_at_ms,error_message,expires_at) VALUES('run','i','cleanup','Cleanup','cron','failed',1,'private-error',unixepoch()+60)",
          );
          const runs = await callResult("query_system", {
            type: "task_runs",
            taskKey: "cleanup",
          });
          expect(runs.data).toEqual([
            expect.objectContaining({ id: "run", task_key: "cleanup" }),
          ]);
          expect(JSON.stringify(runs)).not.toContain("private-error");
          const systemHelp = await callResult("get_help", {
            topic: "query_system",
            detail: "full",
          });
          expect(systemHelp.example).toMatchObject({ type: "task_runs" });
          const taskHelpWire = await tool("get_help", {
            topic: "system",
            detail: "full",
          });
          expect(Buffer.byteLength(taskHelpWire, "utf8")).toBeLessThan(
            64 * 1024,
          );
          const { result: taskHelpResult } = JSON.parse(taskHelpWire);
          expect(taskHelpResult.isError).not.toBe(true);
          const taskHelp = toolPayload(taskHelpResult);
          expect(taskHelp.tasks).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                key: "event_hourly_rollup",
                ifFailing: expect.any(String),
              }),
              expect.objectContaining({
                key: "performance_report",
                ifFailing: expect.stringContaining("site analytics are not"),
              }),
            ]),
          );
          expect(taskHelp.failureDetails).toContain("status and duration");

          const writeHelp = await callResult("get_help", {
            topic: "save_resource",
            detail: "schema",
          });
          expect(writeHelp.dataSchemas.create.properties).toHaveProperty(
            "filterDsl",
          );
          const task = { type: "task_run", id: "run" };
          expect((await call("get_system_detail", task)).payload.data).toEqual({
            id: "run",
            task_key: "cleanup",
            status: "failed",
            started_at_ms: 1,
            finished_at_ms: null,
            duration_ms: null,
            reason_category: "not_reported",
          });
          db.exec(
            "UPDATE scheduled_task_runs SET scope_type='team',scope_id='t'",
          );
          expect((await call("get_system_detail", task)).isError).toBe(true);
          const event = {
            type: "event",
            subject,
            timeRange: { kind: "preset", preset: "today" },
          };
          for (const type of ["visitor", "session"]) {
            expect
              .soft(
                (await call("search_records", { ...event, type })).payload
                  ?.data,
                type,
              )
              .toEqual([]);
            expect(
              (await call("get_record", { ...event, type, id: "missing" }))
                .isError,
            ).toBe(true);
          }
          expect((await call("search_records", event)).payload.data).toEqual(
            [],
          );
          expect(
            (await call("get_record", { ...event, id: "missing" })).isError,
          ).toBe(true);
          const stamp = Date.now() - 2000;
          for (const [pk, site] of [
            [101, "s"],
            [102, "outside"],
          ] as const) {
            db.exec(`INSERT INTO site_identities(site_pk,site_id) VALUES(${pk},'${site}');
              INSERT INTO visits(visit_id,site_id,visitor_id,session_id,status,started_at,last_activity_at,pathname,query_string,hostname,site_pk) VALUES('v${pk}','${site}','person${pk}','session${pk}','complete',${stamp},${stamp},'/shop','private-query','example.org',${pk});
              INSERT INTO event_names(id,site_pk,name) VALUES(${pk},${pk},'signup');`);
            insertFixtureEvent(db, {
              sitePk: pk,
              eventNameId: pk,
              eventId: `event${pk}`,
              visitId: `v${pk}`,
              occurredAt: stamp,
              properties: { [`tier${pk}`]: "private-value" },
            });
          }
          const populated = await callResult("query", {
            subject,
            type: "events",
            view: "detail",
            params: { eventName: "signup" },
          });
          expect(populated.data.summary.events).toBe(1);
          const values = await callResult("query", {
            subject,
            type: "events",
            view: "field_values",
            params: {
              eventName: "signup",
              fieldPath: "/tier101",
              fieldValueType: "string",
            },
          });
          expect(values.data.items).toEqual([
            expect.objectContaining({ value: "private-value", events: 1 }),
          ]);
          const independent = await callResult("query", {
            subject,
            type: "traffic",
            view: "timeseries",
            timeRange: { kind: "preset", preset: "today" },
            filter: { type: "dsl", expression: 'geo.country eq "ZZ"' },
            compareTo: {
              timeRange: { kind: "preset", preset: "today" },
              filter: null,
            },
            params: { interval: "day" },
          });
          expect(independent.data).toHaveProperty("trend");
          expect(independent.data.current).toMatchObject({ views: 0 });
          expect(independent.data.reference).toMatchObject({ views: 1 });
          const schemaPage = await callResult("query", fieldsQuery);
          expect(schemaPage.data.items).toEqual([
            {
              path: "/tier101",
              valueType: "string",
              events: 1,
              occurrences: 1,
            },
          ]);
          expect(JSON.stringify(schemaPage)).not.toContain("private-value");
          const outside = { type: "site", id: "outside" };
          expect(
            await tool("query", { ...fieldsQuery, subject: outside }),
          ).toContain("isError");
          for (const [type, key, expected] of [
            ["event", "eventId", "event101"],
            ["session", "sessionId", "session101"],
            ["visitor", "visitorId", "person101"],
          ] as const) {
            const request = {
              subject,
              type,
              timeRange: { kind: "preset", preset: "last_7_days" },
            };
            const detail = await callResult("get_record", {
              ...request,
              id: expected,
            });
            expect(detail.data[key]).toBe(expected);
            expect(JSON.stringify(detail)).not.toMatch(
              /private-query|private-value/,
            );
            if (type !== "event") {
              const related = await callResult("search_records", {
                ...request,
                type: "event",
                relatedTo: { type, id: expected },
              });
              expect(related.data.length).toBeGreaterThan(0);
              expect(JSON.stringify(related)).not.toMatch(
                /private-query|private-value|event102/,
              );
            }
            const page = await callResult("search_records", request);
            expect(
              page.data.map((row: Record<string, string>) => row[key]),
            ).toEqual([expected]);
            expect(JSON.stringify(page)).not.toMatch(
              /private-query|private-value|person102|session102|event102/,
            );
            expect(
              await tool("search_records", { ...request, subject: outside }),
            ).toContain("isError");
          }
          // A later page must use the first page's resolved calendar range.
          db.exec(`INSERT INTO visits(visit_id,site_id,visitor_id,session_id,status,started_at,last_activity_at,pathname,query_string,hostname,site_pk) VALUES('v103','s','person103','session103','complete',${stamp - 1000},${stamp - 1000},'/second','','example.org',101);
            INSERT INTO events(event_pk,event_id,site_pk,visit_id,event_name_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes) VALUES(103,'event103',101,'v103',101,${stamp - 1000},${stamp - 1000},'browser','{}',1,2);`);
          const timeRange = { kind: "preset", preset: "last_7_days" };
          const pagesRequest = {
            subject,
            type: "traffic",
            view: "pages",
            timeRange,
          };
          const p1 = await callResult("query", {
            ...pagesRequest,
            params: { limit: 1 },
          });
          expect(p1.data.pagination.hasMore).toBe(true);
          const projectedPage = await callResult("query", {
            ...pagesRequest,
            params: { limit: 1 },
            resultFields: [],
          });
          expect(projectedPage.data).not.toHaveProperty("items");
          expect(projectedPage.data.pagination.hasMore).toBe(true);
          expect(projectedPage.data.pagination.nextCursor).toBeTruthy();
          expect(
            (
              await callResult("query", {
                ...pagesRequest,
                params: {
                  limit: 1,
                  cursor: projectedPage.data.pagination.nextCursor,
                },
              })
            ).data.items,
          ).toHaveLength(1);

          const p2 = await callResult("query", {
            ...pagesRequest,
            params: { limit: 1, cursor: p1.data.pagination.nextCursor },
          });
          expect(p2.meta.resolvedRange).toEqual(p1.meta.resolvedRange);
          expect(p2.data.items[0]).not.toEqual(p1.data.items[0]);
          expect(p2.data.pagination.hasMore).toBe(false);
          db.exec(
            "UPDATE visits SET country='JP',perf_lcp_ms=100 WHERE visit_id='v101'; UPDATE visits SET country='US',perf_lcp_ms=200 WHERE visit_id='v103'",
          );
          // Exercise raw JSON-RPC tools/call results against the SQLite provider.
          const relation = {
            type: "dsl",
            expression:
              'sequence([PAGE { $.path eq "/shop" }, PAGE { $.path eq "/second" }]) exists',
          };
          const referenceStamp = stamp - 10 * 86400000;
          db.exec(
            `INSERT INTO visits(visit_id,site_id,visitor_id,session_id,status,started_at,last_activity_at,pathname,query_string,hostname,site_pk,country) VALUES('scope-reference','s','ref-person','ref-session','complete',${referenceStamp},${referenceStamp},'/reference','','example.org',101,'GB');`,
          );
          db.prepare(
            "INSERT INTO saved_filters(id,site_id,owner_user_id,visibility,name,filter_dsl,scope_preference) VALUES('scope-ref','s','u','team','Reference',?,'session'),('scope-current','s','u','team','Current',?,'visitor')",
          ).run('geo.country eq "GB"', 'geo.country eq "JP"');
          const absolute = (start: number, end: number) => ({
            kind: "absolute",
            from: new Date(start).toISOString(),
            to: new Date(end).toISOString(),
          });
          const currentRange = absolute(stamp - 10000, stamp + 2000);
          const referenceRange = absolute(
            referenceStamp - 10000,
            referenceStamp + 2000,
          );
          const jp = { type: "dsl", expression: 'geo.country eq "JP"' };
          const gb = { type: "dsl", expression: 'geo.country eq "GB"' };
          const savedReference = { type: "saved", id: "scope-ref" };
          const modes = ["validate", "explain", "execute"];
          async function expectScopeIssue(
            query: object,
            path: string[],
            reason = "relation_requires_session_or_visitor_scope",
          ) {
            const result = await call("query", query);
            expect(result).toMatchObject({
              isError: true,
              payload: {
                code: "invalid_filter",
                retryable: false,
                issues: [{ path, reason }],
                recovery: expect.any(String),
              },
            });
            expect(result).not.toHaveProperty("structuredContent");
            expect(result.content[0].text).not.toMatch(
              /private-query|SELECT\s+.+\s+FROM|resource identifier|permissions/i,
            );
          }
          for (const view of ["summary", "breakdown"]) {
            const compareTo = { timeRange: referenceRange, filter: gb };
            const input = {
              type: "traffic",
              view,
              subject,
              timeRange: currentRange,
              filter: jp,
              compareTo,
              params: {
                ...(view === "breakdown" ? { dimension: "geo.country" } : {}),
                metrics: ["views"],
              },
            };
            for (const mode of modes) {
              for (const scope of ["auto", "event"]) {
                await expectScopeIssue(
                  { ...input, mode, scope, filter: relation },
                  ["filter"],
                );
                await expectScopeIssue(
                  {
                    ...input,
                    mode,
                    scope,
                    compareTo: { ...compareTo, filter: relation },
                  },
                  ["compareTo", "filter"],
                );
              }
              await expectScopeIssue(
                {
                  ...input,
                  mode,
                  filter: { type: "saved", id: "scope-current" },
                  compareTo: { ...compareTo, filter: savedReference },
                },
                ["compareTo", "filter"],
                "scope_conflict",
              );
              for (const [scope, resolved, filter] of [
                ["auto", "session", savedReference],
                ["event", "event", gb],
                ["session", "session", gb],
                ["visitor", "visitor", gb],
              ] as const) {
                const data = await callResult("query", {
                  ...input,
                  mode,
                  scope,
                  compareTo: { ...compareTo, filter },
                });
                if (mode !== "execute") {
                  expect(data).toMatchObject({
                    scope: resolved,
                    executed: false,
                  });
                  if (mode === "explain")
                    expect(data.explanation.effectiveScope).toBe(resolved);
                } else {
                  expect(data.meta.plannedScope).toBe(resolved);
                  if (view === "summary")
                    expect(data.data).toMatchObject({
                      current: { views: 1 },
                      reference: { views: 1 },
                    });
                  else
                    expect(data.data.items).toEqual(
                      expect.arrayContaining([
                        expect.objectContaining({
                          key: "JP",
                          current: { views: 1 },
                          reference: { views: 0 },
                        }),
                        expect.objectContaining({
                          key: "GB",
                          current: { views: 0 },
                          reference: { views: 1 },
                        }),
                      ]),
                    );
                }
              }
            }
          }
          for (const mode of modes) {
            const request = {
              type: "explore",
              subject,
              mode,
              timeRange: currentRange,
              filter: relation,
              params: {
                source: "visit",
                measures: [
                  { id: "views", operation: "metric", metric: "views" },
                ],
              },
            };
            for (const scope of ["auto", "event"])
              await expectScopeIssue({ ...request, scope }, ["filter"]);
            for (const scope of ["session", "visitor"]) {
              const data = await callResult("query", { ...request, scope });
              if (mode === "execute") {
                expect(data.meta.plannedScope).toBe(scope);
                expect(data.data.source).toBe("visit");
              } else {
                expect(data).toMatchObject({ scope, executed: false });
                if (mode === "explain")
                  expect(data.explanation.effectiveScope).toBe(scope);
              }
            }
          }
          for (const [type, params, compareTo] of [
            ["filter_values", { field: "geo.country" }],
            ["traffic.breakdown", { dimension: "geo.country" }],
            [
              "performance.breakdown",
              { dimension: "geo.country", metric: "lcp" },
            ],
            [
              "traffic.breakdown",
              { dimension: "geo.country" },
              { timeRange: { kind: "preset", preset: "yesterday" } },
            ],
          ] as const) {
            const input = {
              subject,
              ...queryOf(type),
              ...(compareTo ? { compareTo } : {}),
              timeRange,
              params: { ...params, limit: 1 },
            };
            const a = await callResult("query", input);
            const p = type === "filter_values" ? a.data.data : a.data;
            expect(p.pagination.hasMore, type).toBe(true);
            const b = await callResult("query", {
              ...input,
              params: { ...input.params, cursor: p.pagination.nextCursor },
            });
            const q = type === "filter_values" ? b.data.data : b.data;
            expect(q.items[0], type).not.toEqual(p.items[0]);
            expect(q.pagination.hasMore, type).toBe(false);
            expect(b.meta.resolvedRange).toEqual(a.meta.resolvedRange);
          }
          const recordRequest = { subject, type: "event", timeRange };
          const e1 = await callResult("search_records", {
            ...recordRequest,
            page: { limit: 1 },
          });
          expect(e1.pagination.hasMore).toBe(true);
          const e2 = await callResult("search_records", {
            ...recordRequest,
            page: { limit: 1, cursor: e1.pagination.nextCursor },
          });
          expect(e2.range).toEqual(e1.range);
          expect(e2.data[0].eventId).not.toBe(e1.data[0].eventId);
          expect(e2.pagination.hasMore).toBe(false);
          const misuse = await tool("query", {
            ...pagesRequest,
            view: "referrers",
            params: { limit: 1, cursor: p1.data.pagination.nextCursor },
          });
          expect(misuse).toContain("invalid_cursor");
          const tampered = await tool("search_records", {
            ...recordRequest,
            page: { limit: 1, cursor: e1.pagination.nextCursor + "x" },
          });
          expect(tampered).toContain("invalid_cursor");
          await runAgentKnowledgeWorkflow(call);
          db.exec(
            "UPDATE users SET system_role='user';UPDATE team_members SET role='member'",
          );
          const reduced = JSON.parse(
            await (await rpc("tools/list", {})).text(),
          ).result.tools.map((v: { name: string }) => v.name);
          expect(reduced).not.toContain("query_system");
          // User tokens expose the granted ceiling; execution checks the target role.
          expect(reduced).toContain("save_resource");
          expect(reduced).toContain("search_records");
          expect(
            await tool("save_resource", {
              subject,
              type: "goal",
              action: "create",
              data: { name: "Denied", filterDsl: 'geo.country eq "US"' },
            }),
          ).toContain("isError");
          expect(
            await tool("search_records", { subject, type: "visitor" }),
          ).toContain("isError");
        }
        for (const type of [
          "traffic.pages",
          "traffic.referrers",
          "events.timeseries",
          "events.types",
          "traffic.channels",
          "retention",
          "performance.summary",
          "performance.timeseries",
          "events.summary",
          "traffic.breakdown",
          "traffic.cross_breakdown",
        ]) {
          const params =
            type === "traffic.breakdown"
              ? { dimension: "geo.country" }
              : type === "traffic.cross_breakdown"
                ? {
                    primaryDimension: "geo.country",
                    secondaryDimension: "client.browser",
                  }
                : {};
          expect
            .soft(
              await tool("query", { ...queryOf(type), subject, params }),
              type,
            )
            .toContain("resolvedRange");
        }
        expect(await tool("query", { subject, type: "realtime" })).toContain(
          "activeNow",
        );
        expect(await tool("discover", { type: "metric" })).toContain("ttfb");
        const compareTo = {
          timeRange: { kind: "preset", preset: "last_30_days" },
        };
        for (const [type, params, target] of [
          [
            "performance.breakdown",
            { metric: "lcp", dimension: "geo.country" },
            queryOf("performance.breakdown"),
          ],
          [
            "traffic.breakdown",
            { dimension: "geo.country" },
            { ...queryOf("traffic.breakdown"), compareTo },
          ],
        ] as const) {
          expect
            .soft(await tool("query", { subject, ...target, params }), type)
            .toContain("resolvedRange");
          const byPath = await tool("query", {
            subject,
            ...target,
            params: { ...params, dimension: "page.path" },
          });
          if (type === "performance.breakdown") {
            expect(byPath).toContain("resolvedRange");
            expect(byPath).not.toContain("isError");
            expect(
              await tool("query", {
                subject,
                ...target,
                params: { ...params, dimension: "client.browser" },
              }),
            ).toContain("isError");
          } else {
            expect(byPath).toContain("isError");
          }
        }
        const team = { type: "team", id: "t" };
        for (const type of [
          "traffic.summary",
          "traffic.timeseries",
          "traffic.sites",
          "traffic.breakdown",
          "comparison",
        ]) {
          const params =
            type === "traffic.breakdown" ? { dimension: "geo.country" } : {};
          const target =
            type === "comparison"
              ? { type: "traffic", compareTo }
              : queryOf(type);
          expect
            .soft(
              await tool("query", { subject: team, ...target, params }),
              "team " + type,
            )
            .toContain("resolvedRange");
          if (type === "comparison")
            expect
              .soft(
                await tool("query", { subject, ...target, params }),
                "site comparison",
              )
              .toContain("resolvedRange");
        }
        expect(
          await tool("query", {
            subject: { ...team, id: "bad" },
            type: "traffic",
          }),
        ).toContain("isError");
        expect(await tool("query", { type: "traffic", subject })).toContain(
          "resolvedRange",
        );
        expect(
          await tool("query", { type: "traffic", view: "timeseries", subject }),
        ).toContain("resolvedRange");
        // Both Help pagination policies must coexist on the SDK transport.
        const helpWithinBudget = async (args: object) => {
          const wire = await tool("get_help", args);
          expect(Buffer.byteLength(wire, "utf8")).toBeLessThan(64 * 1024);
          const { result } = JSON.parse(wire);
          expect(result.isError, JSON.stringify(result)).not.toBe(true);
          expect(result).not.toHaveProperty("structuredContent");
          return JSON.parse(result.content[0].text);
        };
        const skillArgs = { topic: "skills", search: "bounce", limit: 1 };
        const firstSkill = (await helpWithinBudget(skillArgs)).skills;
        expect(firstSkill.items).toHaveLength(1);
        expect(firstSkill.hasMore).toBe(true);
        const remainingSkills = (
          await helpWithinBudget({
            ...skillArgs,
            limit: 100,
            cursor: firstSkill.cursor,
          })
        ).skills;
        const skills = [...firstSkill.items, ...remainingSkills.items].map(
          ({ id }: { id: string }) => id,
        );
        expect(new Set(skills).size).toBe(skills.length);
        expect(skills).toEqual(
          expect.arrayContaining([
            "data_quality_diagnostics",
            "traffic_investigation",
          ]),
        );
        expect(
          await tool("get_help", {
            ...skillArgs,
            search: "dashboard_creation",
            cursor: firstSkill.cursor,
          }),
        ).toContain("invalid_cursor");

        const canvasDirectory = await helpWithinBudget({ search: "canvas v2" });
        expect(
          canvasDirectory.topics.items.some(
            ({ id }: { id: string }) => id === "dashboard",
          ),
        ).toBe(elevated);
        const systemDirectory = await helpWithinBudget({
          search: "scheduled task failure",
        });
        expect(systemDirectory.matches.skills.items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: "system_diagnostics" }),
          ]),
        );

        if (elevated) {
          const canvasArgs = {
            topic: "dashboard",
            item: "canvas_v2",
            detail: "full",
            limit: 100,
          };
          const presetIds: string[] = [];
          let presetCursor: string | undefined;
          const canonical = P3_PRESETS.map(({ id }) => id);
          // The frozen registry is asserted independently in canvas-v2-help.
          // This transport must return the same ordered catalog in capped pages.
          expect(canonical).toHaveLength(47);
          for (const offset of [0, 20, 40]) {
            const page = (
              await helpWithinBudget({ ...canvasArgs, cursor: presetCursor })
            ).presets;
            const pageIds = page.items.map(({ id }: { id: string }) => id);
            expect(pageIds).toEqual(canonical.slice(offset, offset + 20));
            expect(page.hasMore).toBe(offset < 40);
            expect(Boolean(page.cursor)).toBe(offset < 40);
            presetIds.push(...pageIds);
            presetCursor = page.cursor ?? undefined;
          }
          expect(presetIds).toEqual(canonical);
          expect(new Set(presetIds).size).toBe(presetIds.length);
          expect(presetCursor).toBeUndefined();
          const filteredCanvas = await helpWithinBudget({
            ...canvasArgs,
            search: "histogram 2d",
          });
          expect(filteredCanvas.searchIgnored).toBeUndefined();
          expect(filteredCanvas.presets).toMatchObject({
            items: [expect.objectContaining({ id: "histogram-2d" })],
            hasMore: false,
            cursor: null,
          });
        } else {
          expect(
            await tool("get_help", { topic: "dashboard", item: "canvas_v2" }),
          ).toContain("invalid_topic");
        }
        expect(await tool("get_help", { topic: "system" })).toContain(
          "invalid_topic",
        );

        const rootQuerySchema = await helpWithinBudget({
          topic: "query",
          detail: "schema",
        });
        expect(rootQuerySchema.schema.properties).toHaveProperty("params");
        expect(rootQuerySchema).not.toHaveProperty("params");
        const querySchema = await helpWithinBudget({
          topic: "query",
          detail: "schema",
          limit: 3,
        });
        expect(querySchema.schema).toEqual(rootQuerySchema.schema);
        expect(querySchema.queries.items).toHaveLength(3);
        expect(querySchema.queries.hasMore).toBe(true);
        const nextQuerySchema = await helpWithinBudget({
          topic: "query",
          detail: "schema",
          limit: 3,
          cursor: querySchema.queries.cursor,
        });
        expect(nextQuerySchema.queries.items[0].id).not.toBe(
          querySchema.queries.items[0].id,
        );
        const exploreSchema = await helpWithinBudget({
          topic: "query",
          item: "explore",
          detail: "schema",
        });
        expect(exploreSchema.params).toBeTruthy();
        expect(
          await tool("query_batch", {
            queries: [
              { id: "a", type: "traffic", subject },
              {
                id: "b",
                type: "traffic",
                subject: { type: "site", id: "other" },
              },
            ],
          }),
        ).toContain("partial");
        expect(
          await tool("process_filter", {
            action: "normalize",
            subject,
            filter: {
              type: "inline",
              expression: {
                kind: "condition",
                target: { kind: "field", field: "geo.country" },
                operator: "eq",
                value: "US",
              },
            },
          }),
        ).toContain("geo.country");
        const grants = async (cookie: string, query = "") =>
          (await (
            await send("/oauth/grants" + query, { headers: { cookie } })
          ).json()) as {
            grants: {
              id: string;
              resource: string;
              clientType: string;
              active: number;
              revision: number;
              scope: string;
              name: string;
              revoked: number;
            }[];
          };
        expect(
          (await send("/oauth/grants?offset=-1", { headers: { cookie } }))
            .status,
        ).toBe(400);
        expect(
          (await post("/oauth/grants", { mode: "grant" }, { cookie })).status,
        ).toBe(403);
        expect(
          (await post("/oauth/grants", { mode: "grant" }, { cookie, origin }))
            .status,
        ).toBe(400);
        const editGrant = (payload: unknown) =>
          send("/oauth/grant", {
            method: "POST",
            headers: { cookie, origin, "content-type": "application/json" },
            body: JSON.stringify(payload),
          });
        expect(
          (await editGrant({ id: "missing", revision: 1, ...selection(["s"]) }))
            .status,
        ).toBe(404);
        const owner = await grants(cookie);
        expect((await grants(cookie, "?resourceType=mcp")).grants).toEqual(
          owner.grants,
        );
        expect(owner.grants.every((g) => g.resource === origin + "/mcp")).toBe(
          true,
        );
        expect(
          (
            await send("/oauth/grants?resourceType=api", {
              headers: { cookie },
            })
          ).status,
        ).toBe(400);
        expect(
          (
            await send("/oauth/grants?resourceType=unknown", {
              headers: { cookie },
            })
          ).status,
        ).toBe(400);
        expect(owner.grants.every((g) => g.clientType === "other")).toBe(true);
        const first = owner.grants.find((g) => g.active)!;
        expect(first.revoked).toBe(0);
        expect(
          (
            await grants(
              cookie,
              "?" +
                new URLSearchParams({
                  team: "t",
                  status: "active",
                  q: first.name,
                }),
            )
          ).grants,
        ).toContainEqual(first);
        for (const filter of [
          "?team=not-a-team",
          "?q=not-a-client",
          "?status=inactive",
        ]) {
          expect((await grants(cookie, filter)).grants).not.toContainEqual(
            first,
          );
        }
        expect(
          (await send("/oauth/grants?status=unknown", { headers: { cookie } }))
            .status,
        ).toBe(400);
        const mcpGrant = owner.grants.find(
          (g) => g.resource === origin + "/mcp",
        )!;
        expect(await tool("discover", { type: "site" })).toContain(
          "second.org",
        );
        expect(
          (
            await editGrant({
              id: mcpGrant.id,
              revision: mcpGrant.revision,
              ...selection(["s"], mcpGrant.scope),
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await editGrant({
              id: mcpGrant.id,
              revision: mcpGrant.revision + 1,
              ...selection([], mcpGrant.scope),
            })
          ).status,
        ).toBe(200);
        expect(await auth(access_token)).not.toBeNull();
        expect(await tool("discover", { type: "site" })).not.toContain(
          "example.org",
        );
        const restoreSite = {
          id: mcpGrant.id,
          revision: mcpGrant.revision + 2,
          confirmExpansion: true,
        };
        if (elevated) {
          // The user was demoted earlier: a new resource must not be granted
          // elevated permissions until the owner's role allows them again.
          expect(
            (
              await editGrant({
                ...restoreSite,
                ...selection(["s"], mcpGrant.scope),
              })
            ).status,
          ).toBe(400);
        }
        expect(
          (
            await editGrant({
              ...restoreSite,
              ...selection(["s"], "analytics:read"),
            })
          ).status,
        ).toBe(200);
        expect(await tool("discover", { type: "site" })).not.toContain(
          "second.org",
        );
        const refresh = {
          ...credentials,
          grant_type: "refresh_token",
          refresh_token: tokenBody.refresh_token,
        };
        for (const scope of ["", "analytics:read unknown"]) {
          expect(
            await (await post("/oauth/token", { ...refresh, scope })).json(),
          ).toMatchObject({ error: "invalid_scope" });
        }
        const rotated = (await (
          await post("/oauth/token", {
            ...refresh,
            scope: connectionScope + " " + connectionScope,
          })
        ).json()) as { scope: string; refresh_token: string };
        expect(rotated.scope).toBe(connectionScope);
        expect(
          (
            await post("/oauth/token", {
              ...refresh,
              refresh_token: rotated.refresh_token,
              scope: "analytics:read analysis:read analysis:write",
            })
          ).status,
        ).toBe(400);
        if (elevated) {
          const grant = owner.grants.find(
            (g) => g.resource === origin + "/mcp",
          )!;
          expect(
            (
              await editGrant({
                id: grant.id,
                revision: grant.revision + 3,
                ...selection(["s"]),
              })
            ).status,
          ).toBe(200);
          db.exec(
            "UPDATE users SET system_role='admin'; UPDATE team_members SET role='owner'",
          );
          const restrictedTools = JSON.parse(
            await (await rpc("tools/list", {})).text(),
          ).result.tools.map(({ name }: { name: string }) => name);
          expect(restrictedTools.sort()).toEqual([
            "discover",
            "get_context",
            "get_help",
            "process_filter",
            "query",
            "query_batch",
            "query_scoped_explore",
          ]);

          const expanded = await editGrant({
            id: grant.id,
            revision: grant.revision + 4,
            ...selection(["s"], "analytics:read analysis:read analysis:write"),
            confirmExpansion: true,
          });
          expect(expanded.status).toBe(200);
          expect(await expanded.json()).toMatchObject({
            reconnect: false,
          });
          const currentTools = await rpc("tools/list", {});
          expect(currentTools.status).toBe(200);
          expect(await currentTools.text()).toContain('"name":"save_resource"');
          const stillConnected = await post("/oauth/token", {
            ...refresh,
            refresh_token: rotated.refresh_token,
          });
          expect(stillConnected.status).toBe(200);
          expect(await stillConnected.json()).toMatchObject({
            scope: connectionScope,
          });
        }
        expect(owner.grants[0].active).toBe(1);
        db.exec(
          "INSERT INTO users(id,email,username) VALUES ('v','other@example.org','other')",
        );
        const other =
          "if_session=" +
          (await createSessionToken(env, {
            id: "v",
            name: null,
            username: "other",
            passwordHash: null,
            systemRole: "user",
          }));
        expect((await grants(other)).grants).toHaveLength(0);
        const revoke = { mode: "client", id: owner.grants[0].id };
        expect(
          (await post("/oauth/grants", revoke, { cookie: other, origin }))
            .status,
        ).toBe(204);
        expect((await grants(cookie)).grants[0].active).toBe(1);
        expect((await grants(cookie)).grants).toHaveLength(1);
        expect(await tool("discover", { type: "site" })).toContain("sites");
        expect(
          await tool("query", {
            type: "traffic",
            mode: "validate",
            subject: { type: "site", id: "s" },
          }),
        ).toContain("executed");
        expect(
          await tool("query", {
            type: "traffic",
            subject: { type: "site", id: "other" },
          }),
        ).toContain("isError");
        expect(
          await (
            await rpc("tools/list", {}, "2026-07-28", "tools/call")
          ).text(),
        ).not.toContain("query_batch");
        if (method === "none") {
          expect(
            (await post("/oauth/grants", revoke, { cookie, origin })).status,
          ).toBe(204);
          expect((await rpc("tools/list", {})).status).toBe(401);
        }
        expect(
          (await post("/oauth/revoke", { ...credentials, token: access_token }))
            .status,
        ).toBe(200);
        expect((await rpc("tools/list", {})).status).toBe(401);
      } finally {
        db.close();
      }
    },
    30000,
  );
}

it("negotiates Claude's extra JWT bearer grant without enabling that grant", () => {
  const input = {
    client_name: "Claude",
    redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
    grant_types: [
      "authorization_code",
      "refresh_token",
      "urn:ietf:params:oauth:grant-type:jwt-bearer",
    ],
  };
  expect(registration.parse(input).grant_types).toEqual([
    "authorization_code",
    "refresh_token",
  ]);
  expect(
    registration.safeParse({
      ...input,
      grant_types: ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
    }).success,
  ).toBe(false);
  expect(
    registration.safeParse({
      ...input,
      grant_types: ["authorization_code", "password"],
    }).success,
  ).toBe(false);
});

it("registers the Claude DCR grant set while refusing unsupported JWT bearer exchanges", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    const issuer = "https://example.org";
    db.exec(
      `INSERT INTO configs(config_key,value_json) VALUES('instance','{"epoch":"current"}')`,
    );
    const store = new UserOAuthStore(
      createDatabaseRuntime(createSqliteD1Database(db)),
      "current",
    );
    const redirect = "https://claude.ai/api/mcp/auth_callback";
    const grant = "urn:ietf:params:oauth:grant-type:jwt-bearer";
    const r = await oauthEndpoint(
      new Request(issuer + "/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Claude",
          redirect_uris: [redirect],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token", grant],
        }),
      }),
      store,
      issuer,
    );
    expect(r.status).toBe(201);
    const client = (await r.json()) as {
      client_id: string;
      grant_types: string[];
    };
    expect(client.grant_types).toEqual(["authorization_code", "refresh_token"]);
    const exchange = (grant_type: string) =>
      oauthEndpoint(
        new Request(issuer + "/oauth/token", {
          method: "POST",
          body: new URLSearchParams({
            client_id: client.client_id,
            grant_type,
            code: "invalid",
            redirect_uri: redirect,
            code_verifier: opaque(),
            resource: issuer + "/mcp",
          }),
        }),
        store,
        issuer,
      );
    expect(await (await exchange(grant)).json()).toEqual({
      error: "unsupported_grant_type",
    });
    expect(await (await exchange("authorization_code")).json()).toEqual({
      error: "invalid_grant",
    });
  } finally {
    db.close();
  }
});
