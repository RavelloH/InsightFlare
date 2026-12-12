// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createSessionToken } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";
import { integrations } from "@/lib/hono/routes/integrations";

import { digest, opaque } from "./core";
import { callback, registered } from "./http";

it("checks exact HTTPS and loopback registrations", () => {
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
          MAIN_SECRET: opaque(),
          OAUTH_ISSUER: origin,
        } as Env;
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
        const redirect_uri = "https://client.example.org/callback";
        const registration = await send("/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "<test>",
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
        if (client.client_secret)
          credentials.client_secret = client.client_secret;
        const verifier = opaque();
        const url =
          "/authorize?" +
          new URLSearchParams({
            client_id: client.client_id,
            response_type: "code",
            redirect_uri,
            state: "state",
            code_challenge_method: "S256",
            code_challenge: digest(verifier),
          });
        expect((await send(url)).status).toBe(303);
        const page = await send(url, { headers: { cookie } });
        expect(page.status).toBe(200);
        const html = await page.text();
        expect(html).toContain("&lt;test&gt;");
        const handle = html.match(/name="handle" value="([^"]+)"/)?.[1] ?? "";
        const approval = { handle, site: "s", decision: "approve" };
        expect((await post("/authorize", approval, { cookie })).status).toBe(
          403,
        );
        const result = await post("/authorize", approval, { cookie, origin });
        expect(result.status).toBe(200);
        expect(
          (await post("/authorize", approval, { cookie, origin })).status,
        ).toBe(400);
        const code = (await result.text()).match(/code=([\w-]+)/)?.[1] ?? "";
        expect(code).toHaveLength(43);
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
        const { access_token } = (await tokens.json()) as {
          access_token: string;
        };
        const rpc = (
          method: string,
          params: Record<string, unknown>,
          version = "2026-07-28",
          header = method,
        ) =>
          send("/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "Mcp-Method": header,
              "Mcp-Protocol-Version": version,
              authorization: "Bearer " + access_token,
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
        const list = await rpc("tools/list", {});
        expect(await list.text()).toContain("query_batch");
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
        expect(await tool("get_context", {})).toContain("teamId");
        const subject = { type: "site", id: "s" };
        for (const type of [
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
        const grants = async (cookie: string) =>
          (await (
            await send("/oauth/grants", { headers: { cookie } })
          ).json()) as { grants: { id: string; active: number }[] };
        const owner = await grants(cookie);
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
