// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { Hono } from "hono";
import { expect, it } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  generateApiKeySecret,
  hashApiKeySecret,
} from "@/lib/edge/auth/api-key-store";
import { createSessionToken } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";
import { integrations } from "@/lib/hono/routes/integrations";
import { v1Routes } from "@/lib/hono/routes/v1";

import { digest, opaque } from "./core";
import { callback, registered } from "./http";
import { allSupportedScopes, supported } from "./scopes";
import { UserOAuthStore } from "./user-store";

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
        const env = {
          DB: createSqliteD1Database(db),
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
          "analysis:delete",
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
          scope: allSupportedScopes,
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
          scope: "analytics:read analysis:read",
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
        expect(await auth(access_token)).toBeNull();
        db.exec(
          `UPDATE team_members SET site_ids_json='["outside"]' WHERE team_id='t'`,
        );
        expect(await auth(teamToken)).toBeNull();
        db.exec(
          "UPDATE team_members SET site_ids_json='[]'; DELETE FROM oauth_grants WHERE access_mode='teams'; DELETE FROM sites WHERE id='s3'",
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
          );
        expect((await invokeApi(access_token)).status).toBe(401);
        const apiUrl = new URL(origin + url);
        apiUrl.searchParams.set("resource", origin + "/api/v1");
        apiUrl.searchParams.set("scope", "analytics:read");
        const apiHandle = handleOf(
          await send(apiUrl.pathname + apiUrl.search, { headers: { cookie } }),
        );
        const apiCode = await codeOf(
          await submitConsent({
            handle: apiHandle,
            decision: "approve",
            selection: selection(["s"]),
          }),
        );
        expect(
          (
            await post("/oauth/token", {
              ...fields,
              code: apiCode,
              resource: origin + "/mcp",
            })
          ).status,
        ).toBe(400);
        const apiTokens = await post("/oauth/token", {
          ...fields,
          code: apiCode,
        });
        expect(apiTokens.status).toBe(200);
        const apiToken = ((await apiTokens.json()) as { access_token: string })
          .access_token;
        expect((await invokeApi(apiToken)).status).toBe(200);
        expect((await invokeApi(apiToken, "other")).status).toBe(404);
        for (const path of [
          "retention/cohorts",
          "channels",
          "performance/summary",
          "performance/timeseries",
          "events/timeseries",
        ]) {
          expect
            .soft(
              (
                await invokeApi(
                  apiToken,
                  "s",
                  path === "retention/cohorts"
                    ? { granularity: "day" }
                    : path.endsWith("timeseries")
                      ? { interval: "day" }
                      : {},
                  path,
                )
              ).status,
              path,
            )
            .toBe(200);
          expect((await invokeApi(apiToken, "s2", {}, path)).status).toBe(404);
        }
        expect(
          (await invokeApi(apiToken, "s", {}, "events/search")).status,
        ).toBe(403);
        expect(
          (
            await invokeApi(apiToken, "s", {
              filter: { type: "dsl", expression: 'page.query eq "test"' },
            })
          ).status,
        ).not.toBe(200);
        expect(
          (
            await send("/mcp", {
              method: "POST",
              headers: { authorization: "Bearer " + apiToken },
            })
          ).status,
        ).toBe(401);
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
        expect(JSON.parse(await keyList.text()).result.tools.length).toBe(6);
        db.exec(
          "UPDATE configs SET config_key='instance' WHERE config_key='offline'",
        );
        const list = await rpc("tools/list", {});
        const names = await list.text();
        expect(names).toContain("query_batch");
        expect(JSON.parse(names).result.tools.length).toBe(elevated ? 13 : 6);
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
        const brief = await tool("get_help", {});
        const listBytes = Buffer.byteLength(names);
        const helpBytes = Buffer.byteLength(brief);
        expect(listBytes).toBeLessThan(65536);
        expect(helpBytes).toBeLessThan(16384);
        console.info(
          "MCP discovery bytes",
          elevated ? 13 : 6,
          listBytes,
          helpBytes,
        );
        expect(await tool("get_context", {})).toContain("accessMode");
        const subject = { type: "site", id: "s" };
        expect(
          await tool("get_help", { topic: "query", item: "referrers" }),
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
          JSON.parse(await tool(name, args)).result.structuredContent;
        const capabilities = await callResult("discover", {
          type: "capability",
        });
        const allQueries = Object.keys(
          (await callResult("get_context", {})).reauthorization.queryScopes,
        );
        expect(allQueries.length).toBeGreaterThanOrEqual(23);
        for (const item of allQueries) {
          const help = await callResult("get_help", { topic: "query", item });
          const scope =
            item === "event_fields"
              ? "event_schema:read"
              : ["goal_summary", "goal_timeseries", "funnel"].includes(item)
                ? "analysis:read"
                : "analytics:read";
          const allowed = elevated || scope === "analytics:read";
          expect(help.scope, item).toBe(scope);
          expect(help.available, item).toBe(allowed);
          expect(capabilities.queries.includes(item), item).toBe(allowed);
          expect(capabilities.teamQueries.includes(item), item).toBe(
            allowed &&
              [
                "overview",
                "comparison",
                "timeseries",
                "team_sites",
                "breakdown",
              ].includes(item),
          );
          expect(capabilities.siteQueries.includes(item), item).toBe(
            allowed && item !== "team_sites",
          );
          const check = await rpc("tools/call", {
            name: "query",
            arguments: { type: item, mode: "validate", subject },
          });
          expect(check.status, item).toBe(allowed ? 200 : 403);
        }
        if (!elevated) {
          const mixed = await rpc("tools/call", {
            name: "query_batch",
            arguments: {
              queries: [
                { id: "schema", type: "event_fields", subject },
                { id: "goal", type: "goal_summary", subject },
              ],
            },
          });
          expect(mixed.status).toBe(403);
          expect(
            ((await mixed.json()) as { scope: string }).scope.split(" ").sort(),
          ).toEqual(["analysis:read", "analytics:read", "event_schema:read"]);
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
          type: "event_detail",
          subject,
          params: { eventName: "signup" },
        });
        expect(Object.keys(detail.data).sort()).toEqual([
          "eventName",
          "summary",
          "trend",
        ]);
        const fieldsQuery = { type: "event_fields", subject };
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
            expect(denied.headers.get("www-authenticate")).toContain(
              "event_schema:read",
            );
          }
        }
        if (!elevated) {
          for (const [name, data] of [
            ["query_batch", { queries: [{ type: "goal_summary" }] }],
            ["query", { filter: { type: "saved", id: "unknown" } }],
            ["process_filter", { other: { type: "saved", id: "unknown" } }],
          ]) {
            const missing = await rpc("tools/call", { name, arguments: data });
            expect(missing.status).toBe(403);
            expect(missing.headers.get("www-authenticate")).toContain(
              'scope="analytics:read analysis:read"',
            );
          }
          const step = await rpc("tools/call", {
            name: "save_resource",
            arguments: {},
          });
          expect(step.status).toBe(403);
          expect(step.headers.get("www-authenticate")).toContain(
            'scope="analytics:read analysis:read analysis:write"',
          );
          expect(await tool("get_context", {})).toContain("reauthorization");
        }
        if (elevated) {
          const call = async (name: string, args: object) =>
            JSON.parse(await tool(name, args)).result;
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
          expect(normalized[0].structuredContent.fingerprint).toBeTruthy();
          for (const result of normalized)
            expect(result.structuredContent.expression).toEqual(
              normalized[0].structuredContent.expression,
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
            ).structuredContent.expression.kind,
          ).toBe("and");
          expect(
            (
              await call("process_filter", {
                subject,
                action: "explain",
                filter: dsl,
              })
            ).structuredContent.executed,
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
          ).toBe(true);
          for (const type of ["funnel", "saved_filter"]) {
            expect(
              (await call("get_resource", { subject, type, id: "missing" }))
                .isError,
            ).toBe(true);
          }
          const goal = { subject, type: "goal" };
          const create = {
            ...goal,
            action: "create",
            idempotencyKey: "create-goal-01",
            data: { name: "test", filterDsl: 'geo.country eq "US"' },
          };
          expect(
            (await call("save_resource", create)).structuredContent,
          ).toMatchObject({ executed: false });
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
          const item = { ...goal, id: created.structuredContent.data.id };
          expect(
            (await call("save_resource", { ...create, dryRun: false }))
              .structuredContent.data.id,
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
          for (const type of ["goal_summary", "goal_timeseries"])
            expect
              .soft(
                await tool("query", {
                  subject,
                  type,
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
          const read = await call("get_resource", item);
          const version = read.structuredContent.version;
          const update = {
            ...item,
            action: "update",
            dryRun: false,
            data: { name: "updated" },
            expectedVersion: version,
          };
          expect(
            (await call("save_resource", { ...update, dryRun: true }))
              .structuredContent,
          ).toMatchObject({ executed: false });
          expect(
            (await call("save_resource", update)).structuredContent.data.name,
          ).toBe("updated");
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
          expect(preview.structuredContent.preview).toBe(true);
          expect(
            (
              await call("delete_resource", {
                ...item,
                confirmId: item.id,
                expectedVersion: preview.structuredContent.version,
              })
            ).structuredContent.archived,
          ).toBe(true);
          expect((await call("get_resource", item)).isError).toBe(true);
          expect(
            (await call("query_system", { type: "tasks" })).structuredContent
              .data.status,
          ).toBe("no_data");
          db.exec(
            "INSERT INTO scheduled_task_runs(id,invocation_id,task_key,task_name,trigger_type,status,started_at_ms,error_message,expires_at) VALUES('run','i','cleanup','Cleanup','cron','failed',1,'private-error',unixepoch()+60)",
          );
          const task = { type: "task_run", id: "run" };
          expect(
            (await call("get_system_detail", task)).structuredContent.data,
          ).toEqual({
            id: "run",
            task_key: "cleanup",
            status: "failed",
            started_at_ms: 1,
            finished_at_ms: null,
            duration_ms: null,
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
                (await call("search_records", { ...event, type }))
                  .structuredContent?.data,
                type,
              )
              .toEqual([]);
            expect(
              (await call("get_record", { ...event, type, id: "missing" }))
                .isError,
            ).toBe(true);
          }
          expect(
            (await call("search_records", event)).structuredContent.data,
          ).toEqual([]);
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
              INSERT INTO custom_event_names(id,site_id,name,last_seen_at,site_pk) VALUES(${pk},'${site}','signup',${stamp},${pk});
              INSERT INTO custom_events(event_pk,event_id,site_id,visit_id,event_name_id,occurred_at,received_at,node_count,value_count,site_pk) VALUES(${pk},'event${pk}','${site}','v${pk}',${pk},${stamp},${stamp},1,1,${pk});
              INSERT INTO custom_event_json_paths(id,site_id,path,last_seen_at,site_pk) VALUES(${pk},'${site}','/tier${pk}',${stamp},${pk});
              INSERT INTO custom_event_json_nodes(event_pk,node_id,path_id,value_type,depth) VALUES(${pk},1,${pk},1,1);
              INSERT INTO custom_event_json_values(event_pk,node_id,site_id,event_name_id,path_id,occurred_at,value_type,string_value,site_pk) VALUES(${pk},1,'${site}',${pk},${pk},${stamp},1,'private-value',${pk});`);
          }
          const populated = await callResult("query", {
            subject,
            type: "event_detail",
            params: { eventName: "signup" },
          });
          expect(populated.data.summary.events).toBe(1);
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
          "pages",
          "referrers",
          "event_trend",
          "event_types",
          "channels",
          "retention",
          "performance",
          "events",
          "breakdown",
          "cross_breakdown",
        ]) {
          const params =
            type === "breakdown"
              ? { dimension: "geo.country" }
              : type === "cross_breakdown"
                ? {
                    primaryDimension: "geo.country",
                    secondaryDimension: "client.browser",
                  }
                : {};
          expect
            .soft(await tool("query", { type, subject, params }), type)
            .toContain("resolvedRange");
        }
        expect(await tool("query", { subject, type: "realtime" })).toContain(
          "activeNow",
        );
        expect(await tool("discover", { type: "metric" })).toContain("ttfb");
        for (const [type, params] of [
          [
            "performance_breakdown",
            { metric: "lcp", dimension: "geo.country" },
          ],
          [
            "comparison_breakdown",
            {
              dimension: "geo.country",
              reference: { kind: "preset", preset: "last_30_days" },
            },
          ],
        ] as const) {
          expect
            .soft(await tool("query", { subject, type, params }), type)
            .toContain("resolvedRange");
          expect(
            await tool("query", {
              subject,
              type,
              params: { ...params, dimension: "page.path" },
            }),
          ).toContain("isError");
        }
        const team = { type: "team", id: "t" };
        for (const type of [
          "overview",
          "timeseries",
          "team_sites",
          "breakdown",
          "comparison",
        ]) {
          const params =
            type === "breakdown"
              ? { dimension: "geo.country" }
              : type === "comparison"
                ? { reference: { kind: "preset", preset: "last_30_days" } }
                : {};
          expect
            .soft(
              await tool("query", { subject: team, type, params }),
              "team " + type,
            )
            .toContain("resolvedRange");
          if (type === "comparison")
            expect
              .soft(
                await tool("query", { subject, type, params }),
                "site comparison",
              )
              .toContain("resolvedRange");
        }
        expect(
          await tool("query", {
            subject: { ...team, id: "bad" },
            type: "overview",
          }),
        ).toContain("isError");
        expect(await tool("query", { type: "overview", subject })).toContain(
          "resolvedRange",
        );
        expect(await tool("query", { type: "timeseries", subject })).toContain(
          "resolvedRange",
        );
        expect(
          await tool("get_help", { topic: "query", detail: "schema" }),
        ).toContain("schema");
        expect(
          await tool("query_batch", {
            queries: [
              { id: "a", type: "overview", subject },
              {
                id: "b",
                type: "overview",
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
        for (const resourceType of ["mcp", "api"]) {
          const resource =
            origin + (resourceType === "mcp" ? "/mcp" : "/api/v1");
          expect(
            (await grants(cookie, "?resourceType=" + resourceType)).grants,
          ).toEqual(owner.grants.filter((g) => g.resource === resource));
        }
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
        ).toBe(400);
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
            scope: elevated
              ? "analysis:read analytics:read analysis:read"
              : "analytics:read analytics:read",
          })
        ).json()) as { scope: string; refresh_token: string };
        expect(rotated.scope).toBe(
          elevated ? "analytics:read analysis:read" : "analytics:read",
        );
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
                revision: grant.revision + 1,
                ...selection(["s"]),
              })
            ).status,
          ).toBe(200);
          db.exec(
            "UPDATE users SET system_role='admin'; UPDATE team_members SET role='owner'",
          );
          expect(
            JSON.parse(await (await rpc("tools/list", {})).text()).result.tools,
          ).toHaveLength(6);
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
        expect((await grants(cookie)).grants).toHaveLength(2);
        expect(await tool("discover", { type: "site" })).toContain("sites");
        expect(
          await tool("query", {
            type: "overview",
            mode: "validate",
            subject: { type: "site", id: "s" },
          }),
        ).toContain("executed");
        expect(
          await tool("query", {
            type: "overview",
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
