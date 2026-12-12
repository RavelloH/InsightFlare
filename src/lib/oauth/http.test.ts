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
