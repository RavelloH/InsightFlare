// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

import { AnalyticsExploreResponseSchema } from "@/lib/api-v1/contract/wire";
import { SESSION_COOKIE } from "@/lib/constants";
import { createDatabaseRuntime } from "@/lib/db";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import {
  generateApiKeySecret,
  hashApiKeySecret,
} from "@/lib/edge/auth/api-key-store";
import { createSessionToken } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";
import { privateRoutes } from "@/lib/hono/routes/private";
import { v1Routes } from "@/lib/hono/routes/v1";
import type { AppEnv } from "@/lib/hono/types";
import { toolPayload } from "@/lib/mcp/__tests__/tool-payload";
import { toolsFor } from "@/lib/mcp/analytics";
import { mcp as executeMcpProtocol } from "@/lib/mcp/server";
import { UserOAuthStore } from "@/lib/oauth/user-store";

describe("P3 statistics authorized transports", () => {
  it("returns same genuine paired distributions on all execution paths and prevalidates both projected operands", async () => {
    const db = new DatabaseSync(":memory:");
    const now = Date.parse("2026-12-16T18:00:00Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      db.exec(readFileSync("docs/schema.sql", "utf8"));
      db.exec(`
        INSERT INTO users(id,email,username,system_role) VALUES
          ('owner','owner@example.test','owner','user'),
          ('outside','outside@example.test','outside','user');
        INSERT INTO teams(id,name,slug,owner_user_id)
          VALUES('t','Team','team','owner'),('foreign','Foreign','foreign','outside');
        INSERT INTO sites(id,team_id,name,domain)
          VALUES('s','t','Example','valid-web.test'),('s2','foreign','Foreign','foreign.test');
        INSERT INTO site_identities(site_pk,site_id) VALUES(1,'s'),(2,'s2');
        INSERT INTO event_names(id,site_pk,name) VALUES(1,1,'metric'),(2,2,'metric');
      `);
      const insert =
        db.prepare(`INSERT INTO events(event_id,site_pk,event_name_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes)
        VALUES(?,?,?,?,?,'server',?,3,?)`);
      for (const [id, site, ago, props] of [
        ["paired-1", 1, 1000, { x: 1, y: 9 }],
        ["paired-2", 1, 2000, { x: 9, y: 1 }],
        ["missing-y", 1, 3000, { x: 1 }],
        ["reference", 1, 7000, { x: 1, y: 1 }],
        ["foreign", 2, 1000, { x: 1, y: 1 }],
      ] as const) {
        const json = JSON.stringify(props);
        insert.run(
          id,
          site,
          site,
          now - ago,
          now,
          json,
          Buffer.byteLength(json),
        );
      }
      const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
      const env = {
        DB: createSqliteD1Database(db, trace),
        MAIN_SECRET: "local-p3-stats-only",
      } as Env;
      const session = await createSessionToken(env, {
        id: "owner",
        username: "owner",
        name: "owner",
        systemRole: "user",
        passwordHash: null,
      });
      const key = generateApiKeySecret();
      db.prepare(
        "INSERT INTO api_keys(id,team_id,name,key_prefix,key_hash,scopes_json) VALUES(?,?,?,?,?,?)",
      ).run(
        "k",
        "t",
        "Analytics",
        key.prefix,
        await hashApiKeySecret(env, key.apiKey),
        '["analytics:read"]',
      );
      const app = new Hono<AppEnv>();
      app.route("/api/private", privateRoutes);
      app.route("/api/v1", v1Routes);
      const ctx = {
        waitUntil: () => {},
        passThroughOnException: () => {},
        props: {},
      } as unknown as ExecutionContext;
      const range = (from: number, to: number) => ({
        from: new Date(now - from).toISOString(),
        to: new Date(now - to).toISOString(),
        timeZone: "UTC",
      });
      const timeRange = { kind: "absolute", ...range(5000, 0) };
      const f = (path: string) => ({
        kind: "property",
        path,
        valueType: "number",
      });
      const params = {
        source: "event",
        eventTargets: ["custom:metric"],
        measures: [],
        statistics: [
          {
            id: "joint",
            operation: "histogram_2d",
            field: f("/x"),
            y: f("/y"),
            edges: [0, 5, 10],
            yEdges: [0, 5, 10],
          },
        ],
        comparison: { referenceTimeRange: range(10000, 5000) },
      };
      const body = JSON.stringify({ ...params, timeRange });
      const send = (path: string, headers: Record<string, string>) =>
        app.fetch(
          new Request("https://app.test" + path, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body,
          }),
          env,
          ctx,
        );
      const site = await send("/api/v1/sites/s/analytics/explore", {
        authorization: "Bearer " + key.apiKey,
      });
      expect(site.status).toBe(200);
      const siteResult = AnalyticsExploreResponseSchema.parse(
        await site.json(),
      );
      expect(siteResult.data.rows[0]?.statistics?.joint).toMatchObject({
        pairedValid: 2,
        inRange: 2,
        bins: [{ count: 0 }, { count: 1 }, { count: 1 }, { count: 0 }],
        pairedSample: { valid: 2, missing: 1, null: 0, total: 3 },
      });
      expect(
        siteResult.data.comparison?.rows[0]?.statistics?.joint,
      ).toMatchObject({
        pairedValid: 1,
        bins: [{ count: 1 }, { count: 0 }, { count: 0 }, { count: 0 }],
      });
      const privateResponse = await send("/api/private/explore?siteId=s", {
        origin: "https://app.test",
        cookie: SESSION_COOKIE + "=" + session,
      });
      expect(privateResponse.status).toBe(200);
      await expect(privateResponse.json()).resolves.toMatchObject({
        ok: true,
        data: siteResult.data,
      });
      const denied = await send("/api/v1/sites/s2/analytics/explore", {
        authorization: "Bearer " + key.apiKey,
      });
      expect(denied.status).toBe(404);

      const query = {
        type: "explore",
        subject: { type: "site", id: "s" },
        timeRange,
        params,
      };
      const protocol = await executeMcpProtocol(
        new Request("https://app.test/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: "Bearer " + key.apiKey,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "query", arguments: query },
          }),
        }),
        env,
        new UserOAuthStore(createDatabaseRuntime(env.DB), "local-stats"),
        "https://app.test",
        () => {
          throw Error("MCP transport failure");
        },
      );
      expect(protocol.status).toBe(200);
      const protocolText = await protocol.text();
      const json = protocolText.startsWith("{")
        ? protocolText
        : protocolText
            .split("\n")
            .find((line) => line.startsWith("data: "))
            ?.slice(6);
      expect(toolPayload(JSON.parse(json!).result)).toMatchObject({
        data: siteResult.data,
      });

      const oauth = (scopes: string[]) =>
        toolsFor(
          env,
          {
            kind: "oauth",
            grantId: "g",
            userId: "owner",
            teamId: "t",
            siteIds: ["s"],
            scopes: ["analytics:read", ...scopes],
          },
          new AbortController().signal,
          now,
        );
      for (const mode of ["validate", "explain"] as const) {
        await expect(
          oauth(["event_schema:read"])("query", { ...query, mode }),
        ).rejects.toThrow();
        await expect(
          oauth(["analytics_detail:read"])("query", { ...query, mode }),
        ).rejects.toThrow();
        trace.preparedSql.length = 0;
        await expect(
          oauth(["analytics_detail:read", "event_schema:read"])("query", {
            ...query,
            mode,
          }),
        ).resolves.toMatchObject({
          operation: "explore",
          executed: false,
          params,
        });
        expect(
          trace.preparedSql.filter((sql) =>
            /\b(?:FROM|JOIN)\s+(?:events|visits)\b/i.test(sql),
          ),
        ).toEqual([]);
      }
    } finally {
      clock.mockRestore();
      db.close();
    }
  });
});
