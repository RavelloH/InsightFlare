// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

import { SiteExploreQueryDtoSchema } from "@/lib/api-v1/contract/dto/explore";
import {
  AnalyticsExploreResponseSchema,
  ScopedExploreResponseSchema,
} from "@/lib/api-v1/contract/wire";
import { createApiV1GeneratedClient } from "@/lib/api-v1/generated-client";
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
import { toolsFor } from "@/lib/mcp/analytics";
import { mcp as executeMcpProtocol } from "@/lib/mcp/server";
import { UserOAuthStore } from "@/lib/oauth/user-store";

describe("Unified Explore HTTP and MCP to real D1-compatible SQLite", () => {
  it("shares typed query semantics, signed request clock, session/site ACL and same-origin guard", async () => {
    const db = new DatabaseSync(":memory:");
    const firstClock = Date.parse("2026-12-14T23:59:59Z");
    let now = firstClock;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      db.exec(readFileSync("docs/schema.sql", "utf8"));
      db.exec(`INSERT INTO users(id,email,username,system_role) VALUES
        ('owner','owner@example.test','owner','user'),
        ('outside','outside@example.test','outside','user'),
        ('admin','admin@example.test','admin','admin');
        INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','owner'),('other','Other','other','outside');
        INSERT INTO sites(id,team_id,name,domain) VALUES('s','t','Website','valid-web.test'),('s2','other','Foreign','other.test');
        INSERT INTO site_identities(site_pk,site_id) VALUES(1,'s'),(2,'s2');
        INSERT INTO event_names(id,site_pk,name) VALUES(1,1,'score'),(2,2,'score');`);
      const visitInsert = db.prepare(
        "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,duration_ms,device_type,status,last_activity_at,hostname) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,'complete',?7,'valid-web.test')",
      );
      visitInsert.run(
        1,
        "s",
        "v1",
        "s1",
        "u1",
        "/home",
        firstClock - 5000,
        100,
        "desktop",
      );
      visitInsert.run(
        1,
        "s",
        "v2",
        "s1",
        "u1",
        "/next",
        firstClock - 4000,
        null,
        "mobile",
      );
      visitInsert.run(
        1,
        "s",
        "v3",
        "s2",
        "u1",
        "/home",
        firstClock - 3000,
        300,
        "desktop",
      );
      visitInsert.run(
        2,
        "s2",
        "foreign-v",
        "s1",
        "u1",
        "/other",
        firstClock - 5000,
        900,
        "desktop",
      );
      const insert =
        db.prepare(`INSERT INTO events(event_id,site_pk,event_name_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes)
        VALUES(?,?,?,?,?,'server',?,3,?)`);
      for (const [i, category, score] of [
        [1, "a", 2],
        [2, "b", 3],
        [3, "c", 2],
      ] as const) {
        const props = JSON.stringify({ category, score });
        insert.run(
          "e" + i,
          1,
          1,
          firstClock - i * 1000,
          firstClock,
          props,
          Buffer.byteLength(props),
        );
      }
      db.prepare(
        "UPDATE events SET visit_id=? WHERE site_pk=1 AND event_id=?",
      ).run("v1", "e1");
      db.prepare(
        "UPDATE events SET visit_id=? WHERE site_pk=1 AND event_id=?",
      ).run("v2", "e2");
      const props = JSON.stringify({ category: "foreign", score: 100 });
      insert.run(
        "foreign",
        2,
        2,
        firstClock - 1000,
        firstClock,
        props,
        Buffer.byteLength(props),
      );
      const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
      const env = {
        DB: createSqliteD1Database(db, trace),
        MAIN_SECRET: "local-private-event-explore-test",
      } as Env;
      const token = async (id: string, systemRole: "admin" | "user") =>
        createSessionToken(env, {
          id,
          username: id,
          name: id,
          systemRole,
          passwordHash: null,
        });
      const owner = await token("owner", "user");
      const outside = await token("outside", "user");
      const admin = await token("admin", "admin");
      const app = new Hono<AppEnv>();
      app.route("/api/private", privateRoutes);
      app.route("/api/v1", v1Routes);
      const ctx = {
        waitUntil: () => {},
        passThroughOnException: () => {},
        props: {},
      } as unknown as ExecutionContext;
      const input = {
        source: "event",
        timeRange: { kind: "preset", preset: "today", timeZone: "UTC" },
        filter: { type: "dsl", expression: 'event.payload("/score") eq 2' },
        eventTargets: ["custom:score"],
        measures: [{ id: "count", operation: "count", entity: "event" }],
        dimensions: [
          {
            id: "category",
            field: { kind: "property", path: "/category", valueType: "string" },
          },
        ],
        page: { limit: 1 },
      };
      expect(SiteExploreQueryDtoSchema.safeParse(input).success).toBe(true);
      const send = (
        body: unknown,
        credential: string | null = owner,
        origin = "https://app.test",
        siteId = "s",
      ) =>
        app.fetch(
          new Request("https://app.test/api/private/explore?siteId=" + siteId, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin,
              ...(credential
                ? { cookie: SESSION_COOKIE + "=" + credential }
                : {}),
            },
            body: JSON.stringify(body),
          }),
          env,
          ctx,
        );
      const first = await send(input);
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe("private, no-store");
      const value = (await first.json()) as {
        data: {
          rows: unknown[];
          pagination: { nextCursor: string; hasMore: boolean };
        };
        meta: { time: { capturedAtMs: number }; source: string };
      };
      expect(value).toMatchObject({
        ok: true,
        data: {
          rows: [
            {
              dimensions: { category: { kind: "value", value: "a" } },
              measures: { count: 1 },
            },
          ],
          pagination: { hasMore: true },
        },
        meta: { source: "raw", time: { capturedAtMs: firstClock } },
      });
      expect(value.data.pagination.nextCursor).toEqual(expect.any(String));
      const privateBody = (path: string, body: BodyInit, headers = {}) =>
        app.fetch(
          new Request("https://app.test/api/private/explore" + path, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: "https://app.test",
              cookie: SESSION_COOKIE + "=" + owner,
              ...headers,
            },
            body,
          }),
          env,
          ctx,
        );
      for (const [path, body, headers, status, issuePath, code] of [
        ["?siteId=s&siteId=s", "{}", {}, 400, "siteId", "invalid_site_id"],
        [
          "?siteId=s",
          "{}",
          { "content-type": "text/plain" },
          415,
          "body",
          "unsupported_media_type",
        ],
        [
          "?siteId=s",
          "{}",
          { "content-encoding": "br" },
          415,
          "body",
          "unsupported_media_type",
        ],
        ["?siteId=s", "{", {}, 400, "body", "invalid_json"],
        [
          "?siteId=s",
          JSON.stringify({ padding: "x".repeat(48 * 1024) }),
          {},
          413,
          "body",
          "body_too_large",
        ],
      ] as const) {
        const rejected = await privateBody(path, body, headers);
        expect(rejected.status, code).toBe(status);
        expect(rejected.headers.get("cache-control")).toBe("private, no-store");
        await expect(rejected.json()).resolves.toMatchObject({
          ok: false,
          error: { kind: "invalid-input", issues: [{ path: issuePath, code }] },
        });
      }
      const invalidFilter = await send({
        ...input,
        filter: { type: "dsl", expression: "INVALID (" },
      });
      expect(invalidFilter.status).toBe(400);
      await expect(invalidFilter.json()).resolves.toMatchObject({
        ok: false,
        error: {
          kind: "invalid-input",
          issues: [{ path: "filter", code: "invalid_filter" }],
        },
      });

      const inline = await send({
        ...input,
        filter: {
          type: "inline",
          expression: {
            kind: "condition",
            target: { kind: "field", field: "event.source" },
            operator: "eq",
            value: "server",
          },
        },
        page: { limit: 20 },
      });
      expect(inline.status).toBe(200);
      await expect(inline.json()).resolves.toMatchObject({
        ok: true,
        data: {
          rows: ["a", "b", "c"].map((category) => ({
            dimensions: { category: { kind: "value", value: category } },
          })),
        },
      });

      db.prepare(
        "INSERT INTO saved_filters(id,site_id,owner_user_id,name,filter_dsl) VALUES(?,?,?,?,?)",
      ).run(
        "saved-owner",
        "s",
        "owner",
        "Stored score filter",
        input.filter.expression,
      );
      const saved = await send({
        ...input,
        filter: { type: "saved", id: "saved-owner" },
      });
      expect(saved.status).toBe(200);
      await expect(saved.json()).resolves.toMatchObject({
        ok: true,
        data: { rows: value.data.rows },
      });
      const missingSaved = await send({
        ...input,
        filter: { type: "saved", id: "absent" },
      });
      expect(missingSaved.status).toBe(404);

      const key = generateApiKeySecret();
      const otherKey = generateApiKeySecret();
      const insertKey = db.prepare(
        "INSERT INTO api_keys(id,team_id,name,key_prefix,key_hash,scopes_json) VALUES(?,?,?,?,?,?)",
      );
      insertKey.run(
        "k",
        "t",
        "Analytics",
        key.prefix,
        await hashApiKeySecret(env, key.apiKey),
        JSON.stringify(["analytics:read"]),
      );
      insertKey.run(
        "other-k",
        "other",
        "Foreign",
        otherKey.prefix,
        await hashApiKeySecret(env, otherKey.apiKey),
        JSON.stringify(["analytics:read"]),
      );
      const publicSend = (body: unknown, secret = key.apiKey, siteId = "s") =>
        app.fetch(
          new Request(
            "https://app.test/api/v1/sites/" + siteId + "/analytics/explore",
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: "Bearer " + secret,
              },
              body: JSON.stringify(body),
            },
          ),
          env,
          ctx,
        );
      const response = await publicSend(input);
      expect(response.status).toBe(200);
      const publicData = AnalyticsExploreResponseSchema.parse(
        await response.json(),
      );
      expect(publicData.data.rows).toEqual(value.data.rows);
      expect(publicData.meta.source).toBe("raw");
      const mcp = toolsFor(
        env,
        {
          kind: "apiKey",
          keyId: "k",
          teamId: "t",
          siteIds: [],
          scopes: ["analytics:read"],
        },
        new AbortController().signal,
        now,
      );
      const { timeRange, filter, ...params } = input;
      const mcpInput = {
        type: "explore",
        subject: { type: "site", id: "s" },
        timeRange,
        filter,
        params,
      };
      await expect(
        mcp("query_batch", { queries: [{ id: "explore", ...mcpInput }] }),
      ).rejects.toThrow();
      const mcpResult = (await mcp("query", mcpInput)) as {
        data: typeof publicData.data;
      };
      expect(mcpResult.data).toEqual(publicData.data);
      const visit = {
        source: "visit",
        timeRange,
        measures: [
          { id: "views", operation: "metric", metric: "views" },
          { id: "visitors", operation: "metric", metric: "visitors" },
          { id: "sessions", operation: "metric", metric: "sessions" },
          { id: "avg", operation: "metric", metric: "avgDurationMs" },
          { id: "bounces", operation: "metric", metric: "bounces" },
        ],
      };
      const visitResponse = await publicSend(visit);
      expect(visitResponse.status).toBe(200);
      const visitData = AnalyticsExploreResponseSchema.parse(
        await visitResponse.json(),
      );
      expect(visitData.data).toMatchObject({
        source: "visit",
        rows: [
          {
            measures: {
              views: 3,
              visitors: 1,
              sessions: 2,
              avg: 200,
              bounces: 1,
            },
          },
        ],
      });
      const client = createApiV1GeneratedClient({
        baseUrl: "https://app.test",
        bearer: () => key.apiKey,
        fetch: (request, init) =>
          Promise.resolve(app.fetch(new Request(request, init), env, ctx)),
      });
      expect(
        await client.siteAnalyticsExplore(
          "s",
          SiteExploreQueryDtoSchema.parse(visit),
        ),
      ).toMatchObject({
        ok: true,
        data: visitData.data,
      });
      const privateVisit = await send(visit);
      expect(privateVisit.status).toBe(200);
      expect(await privateVisit.json()).toMatchObject({
        ok: true,
        data: visitData.data,
      });
      const { timeRange: visitRange, ...visitParams } = visit;
      expect(
        await mcp("query", {
          type: "explore",
          subject: { type: "site", id: "s" },
          timeRange: visitRange,
          params: visitParams,
        }),
      ).toMatchObject({ data: visitData.data });
      const protocolQuery = async (args: unknown) => {
        const response = await executeMcpProtocol(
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
              params: { name: "query", arguments: args },
            }),
          }),
          env,
          new UserOAuthStore(createDatabaseRuntime(env.DB), "local-test"),
          "https://app.test",
          () => {
            throw new Error("MCP transport failure");
          },
        );
        expect(response.status).toBe(200);
        const body = await response.text();
        const record = body.startsWith("{")
          ? body
          : body
              .split("\n")
              .find((line) => line.startsWith("data: "))
              ?.slice(6);
        expect(record).toBeTruthy();
        return JSON.parse(record!);
      };
      expect(await protocolQuery(mcpInput)).toMatchObject({
        jsonrpc: "2.0",
        result: {
          structuredContent: {
            data: { source: "event", rows: publicData.data.rows },
          },
        },
      });
      expect(
        await protocolQuery({
          type: "explore",
          subject: { type: "site", id: "s" },
          timeRange: visitRange,
          params: visitParams,
        }),
      ).toMatchObject({
        jsonrpc: "2.0",
        result: { structuredContent: { data: visitData.data } },
      });
      const grouped = await publicSend({
        ...visit,
        dimensions: [
          { id: "path", field: { kind: "visit", field: "pathname" } },
          { id: "device", field: { kind: "visit", field: "deviceType" } },
        ],
      });
      expect(grouped.status).toBe(200);
      const groupedData = AnalyticsExploreResponseSchema.parse(
        await grouped.json(),
      );
      expect(groupedData.data.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            dimensions: {
              path: { kind: "value", value: "/home" },
              device: { kind: "value", value: "desktop" },
            },
            measures: {
              views: 2,
              visitors: 1,
              sessions: 2,
              avg: 200,
              bounces: 1,
            },
          }),
          expect.objectContaining({
            dimensions: {
              path: { kind: "value", value: "/next" },
              device: { kind: "value", value: "mobile" },
            },
            measures: {
              views: 1,
              visitors: 1,
              sessions: 1,
              avg: 0,
              bounces: 0,
            },
          }),
        ]),
      );
      const linked = await publicSend({
        source: "event",
        grain: "visit",
        timeRange,
        eventTargets: ["custom:score"],
        measures: [{ id: "n", operation: "count", entity: "visit" }],
      });
      expect(linked.status).toBe(200);
      expect(await linked.json()).toMatchObject({
        data: { source: "event", rows: [{ measures: { n: 2 } }] },
      });
      const reusedEventCursor = await publicSend({
        ...visit,
        page: { limit: 1, cursor: publicData.data.pagination.nextCursor },
      });
      expect(reusedEventCursor.status).toBe(400);
      expect(await reusedEventCursor.json()).toMatchObject({
        error: { code: "invalid_cursor" },
      });
      expect((await publicSend(input, otherKey.apiKey)).status).toBe(404);
      expect((await publicSend(input, key.apiKey, "s2")).status).toBe(404);
      const oauth = toolsFor(
        env,
        {
          kind: "oauth",
          grantId: "g",
          userId: "owner",
          teamId: "t",
          siteIds: ["s"],
          scopes: ["analytics:read"],
        },
        new AbortController().signal,
        now,
      );
      await expect(oauth("query", mcpInput)).rejects.toThrow();
      await expect(
        oauth("query", { ...mcpInput, filter: undefined, mode: "validate" }),
      ).rejects.toThrow();
      await expect(
        oauth("query", { ...mcpInput, filter: undefined, mode: "explain" }),
      ).rejects.toThrow();
      const aggregateOnly = {
        ...mcpInput,
        filter: undefined,
        params: {
          source: "event",
          eventTargets: ["custom:score"],
          measures: [{ id: "n", operation: "count", entity: "event" }],
        },
      };
      expect(await oauth("query", aggregateOnly)).toMatchObject({
        data: { rows: [{ measures: { n: 3 } }] },
      });
      const asOAuth = (scopes: string[]) =>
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
        const onlyDetail = asOAuth(["analytics_detail:read"]);
        const onlySchema = asOAuth(["event_schema:read"]);
        await expect(
          onlyDetail("query", { ...mcpInput, mode, filter: undefined }),
        ).rejects.toThrow();
        await expect(
          onlySchema("query", { ...mcpInput, mode, filter: undefined }),
        ).rejects.toThrow();
        trace.preparedSql.length = 0;
        const both = asOAuth(["analytics_detail:read", "event_schema:read"]);
        expect(await both("query", { ...mcpInput, mode })).toMatchObject({
          operation: "explore",
          executed: false,
        });
        expect(
          trace.preparedSql.filter((sql) =>
            /(?:FROM|JOIN)\s+["`]?\b(?:events|visits)\b/i.test(sql),
          ),
        ).toEqual([]);
      }
      const payloadOAuth = asOAuth([
        "analytics_detail:read",
        "event_schema:read",
      ]);
      expect(await payloadOAuth("query", mcpInput)).toMatchObject({
        data: { source: "event", rows: value.data.rows },
      });
      expect(
        await oauth("query", {
          ...aggregateOnly,
          filter: {
            type: "dsl",
            expression:
              'EVENT { $.key eq "custom:score" AND $.source eq "server" } exists',
          },
        }),
      ).toMatchObject({
        data: { source: "event", rows: [{ measures: { n: 3 } }] },
      });
      now += 2000; // calendar boundary; continuation must keep the original captured clock.
      const next = {
        ...input,
        page: { limit: 1, cursor: value.data.pagination.nextCursor },
      };
      const publicNext = {
        ...input,
        page: { limit: 1, cursor: publicData.data.pagination.nextCursor },
      };
      const publicSecond = await publicSend(publicNext);
      expect(publicSecond.status).toBe(200);
      expect(
        AnalyticsExploreResponseSchema.parse(await publicSecond.json()).data
          .rows,
      ).toEqual([
        {
          key: expect.any(String),
          dimensions: { category: { kind: "value", value: "c" } },
          measures: { count: 1 },
        },
      ]);
      const nextMcp = toolsFor(
        env,
        {
          kind: "apiKey",
          keyId: "k",
          teamId: "t",
          siteIds: [],
          scopes: ["analytics:read"],
        },
        new AbortController().signal,
        now,
      );
      expect(
        await nextMcp("query", {
          ...mcpInput,
          params: { ...params, page: publicNext.page },
        }),
      ).toMatchObject({
        data: {
          rows: [
            {
              dimensions: { category: { kind: "value", value: "c" } },
              measures: { count: 1 },
            },
          ],
        },
      });
      const second = await send(next);
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({
        ok: true,
        data: {
          rows: [
            {
              dimensions: { category: { kind: "value", value: "c" } },
              measures: { count: 1 },
            },
          ],
          pagination: { hasMore: false, nextCursor: null },
        },
        meta: { time: { capturedAtMs: firstClock } },
      });
      const stolen = await send(next, admin);
      expect(stolen.status).toBe(400);
      expect(await stolen.json()).toMatchObject({
        ok: false,
        error: { kind: "invalid-cursor" },
      });
      expect((await send(input, outside)).status).toBe(404);
      expect((await send(input, null)).status).toBe(401);
      expect((await send(input, owner, "https://evil.test")).status).toBe(403);
      expect((await send(input, owner, "https://app.test", "s2")).status).toBe(
        404,
      );
      expect(
        (await send({ ...input, authorizationFingerprint: "spoofed" })).status,
      ).toBe(400);
      expect(
        (
          await send({
            ...input,
            eventTargets: [{ system: true, name: "@unknown" }],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await send({
            ...input,
            filter: { type: "saved", id: "other-definition" },
          })
        ).status,
      ).toBe(404);
    } finally {
      clock.mockRestore();
      db.close();
    }
  });
});

describe("Subject-aware Visit Explore REST using real Hono, API key ACL, and SQLite", () => {
  it("shares exact raw capability and static admission across discover, validate, explain and execute", async () => {
    const db = new DatabaseSync(":memory:");
    const from = Date.parse("2026-12-13T12:00:00Z");
    const to = from + 60_000;
    try {
      db.exec(readFileSync("docs/schema.sql", "utf8"));
      db.exec(`INSERT INTO users(id,email,username,system_role) VALUES ('owner','owner@example.test','owner','user');
        INSERT INTO teams(id,name,slug,owner_user_id) VALUES
        ('tenant','Tenant','tenant','owner'),('foreign','Foreign','foreign','owner'),('empty','Empty','empty','owner');
        INSERT INTO sites(id,team_id,name,domain) VALUES ('foreign-site','foreign','Foreign','foreign.example.test');
        INSERT INTO site_identities(site_pk,site_id) VALUES (2000,'foreign-site');
        WITH RECURSIVE sites_to_add(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM sites_to_add WHERE n<99)
        INSERT INTO sites(id,team_id,name,domain) SELECT 's'||n,'tenant','Same name','n'||n||'.example.test' FROM sites_to_add;
        WITH RECURSIVE ids_to_add(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM ids_to_add WHERE n<99)
        INSERT INTO site_identities(site_pk,site_id) SELECT n,'s'||n FROM ids_to_add;`);
      const seed = db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname
      ) VALUES (?,?,?,?,?,'/',?,?,'complete','fixture.example.test')`);
      // Independent expected sums: one in-window visit per site. Local
      // session/visitor IDs repeat, while Visit IDs must be unique.
      for (let i = 1; i <= 99; i++)
        seed.run(i, "s" + i, "fixture-visit-" + i, "s", "u", from, from);
      seed.run(
        2000,
        "foreign-site",
        "same-local",
        "s",
        "u",
        from + 1,
        from + 1,
      );
      seed.run(1, "s1", "before", "s", "u", from - 1, from - 1);
      seed.run(1, "s1", "exclusive", "s", "u", to, to);
      seed.run(2, "s2", "a-second-b", "s", "u", to - 1, to - 1);

      const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
      const env = {
        DB: createSqliteD1Database(db, trace),
        MAIN_SECRET: "test-local-bounded-explore",
      } as Env;
      const insertKey = db.prepare(`INSERT INTO api_keys(
        id,team_id,name,key_prefix,key_hash,scopes_json,site_ids_json
      ) VALUES(?,?,'Fixture',?,?,?,?)`);
      const keyFor = async (
        id: string,
        team: string,
        sites: string[],
        scopes = ["analytics:read"],
      ) => {
        const key = generateApiKeySecret();
        insertKey.run(
          id,
          team,
          key.prefix,
          await hashApiKeySecret(env, key.apiKey),
          JSON.stringify(scopes),
          JSON.stringify(sites),
        );
        return key.apiKey;
      };
      const restricted = await keyFor("restricted", "tenant", ["s1", "s2"]);
      const whole = await keyFor("whole", "tenant", []);
      const other = await keyFor("other", "foreign", []);
      const empty = await keyFor("empty", "empty", []);
      const noScope = await keyFor("no-scope", "tenant", [], ["site:read"]);
      const app = new Hono<AppEnv>();
      app.route("/api/v1", v1Routes);
      const ctx = {
        waitUntil: () => {},
        passThroughOnException: () => {},
        props: {},
      } as unknown as ExecutionContext;
      const endpoint = "https://app.test/api/v1/team/analytics/explore";
      const inputRange = {
        kind: "absolute",
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        timeZone: "UTC",
      };
      const call = (
        body: object,
        token: string | null = restricted,
        url = endpoint,
        method = "POST",
      ) =>
        app.fetch(
          new Request(url, {
            method,
            headers: {
              "content-type": "application/json",
              ...(token ? { authorization: "Bearer " + token } : {}),
            },
            ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
          }),
          env,
          ctx,
        );
      const read = async (body: object, token?: string) => {
        const response = await call(body, token);
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        return ScopedExploreResponseSchema.parse(await response.json()).data;
      };
      const factStatements = () =>
        trace.preparedSql.filter((sql) =>
          /\b(?:FROM|JOIN)\s+"?(?:visits|events|visit_hourly_rollups)\b/i.test(
            sql,
          ),
        ).length;
      const query = { capability: "visit.views", timeRange: inputRange };
      const site = { type: "site", siteId: "s1" } as const;
      const sites = { type: "sites", siteIds: ["s2", "s1"] } as const;
      const team = { type: "team" } as const;
      const capability = {
        capability: "visit.views",
        source: "visit",
        grain: "visit",
        metric: "views",
        shape: "scalar",
        provenance: "raw",
        precision: "exact",
      };
      const noReads = factStatements();
      expect(noReads).toBe(0);
      for (const [subject, key, planned] of [
        [site, restricted, 2],
        [sites, restricted, 2],
        [team, restricted, 2],
        [team, whole, 4],
        [team, empty, 0],
      ] as const) {
        expect(await read({ mode: "discover", subject }, key)).toEqual({
          ...capability,
          mode: "discover",
          subjectType: subject.type,
          filters: false,
          comparison: false,
        });
        const { kind: _kind, ...returnedRange } = inputRange;
        expect(await read({ mode: "validate", subject, query }, key)).toEqual({
          ...capability,
          mode: "validate",
          subjectType: subject.type,
          timeRange: returnedRange,
          valid: true,
        });
        expect(await read({ mode: "explain", subject, query }, key)).toEqual({
          ...capability,
          mode: "explain",
          subjectType: subject.type,
          timeRange: returnedRange,
          plannedFactStatements: planned,
          checksFactVolumeAtExecution: true,
        });
      }
      expect(factStatements()).toBe(noReads);

      for (const [subject, token, value, reads] of [
        [site, restricted, 1, 2],
        [sites, restricted, 3, 2],
        [team, restricted, 3, 2],
        [
          {
            type: "sites",
            siteIds: Array.from({ length: 50 }, (_, i) => "s" + (i + 1)),
          },
          whole,
          51,
          2,
        ],
        [team, whole, 100, 4],
        [team, empty, null, 0],
      ] as const) {
        const before = factStatements();
        expect(
          await read({ mode: "execute", subject, query }, token),
        ).toMatchObject({
          ...capability,
          mode: "execute",
          subjectType: subject.type,
          value,
        });
        expect(factStatements() - before).toBe(reads);
      }
      const emptyWindow = {
        ...inputRange,
        from: new Date(to + 1).toISOString(),
        to: new Date(to + 1001).toISOString(),
      };
      expect(
        await read({
          mode: "execute",
          subject: sites,
          query: { ...query, timeRange: emptyWindow },
        }),
      ).toMatchObject({ value: 0 });
      const observed = factStatements();
      const denied = async (
        body: object,
        key: string,
        code: number,
        reason: string,
      ) => {
        const response = await call(body, key);
        expect(response.status).toBe(code);
        const value = await response.json();
        expect(value).toMatchObject({ error: { code: reason } });
        expect(JSON.stringify(value)).not.toContain("foreign-site");
      };
      expect(
        (await call({ mode: "discover", subject: team }, null)).status,
      ).toBe(401);
      expect((await call({}, whole, endpoint, "GET")).status).toBe(405);
      await denied(
        { mode: "discover", subject: team },
        noScope,
        403,
        "missing_scope",
      );
      for (const mode of ["discover", "validate", "explain", "execute"]) {
        for (const [subject, key] of [
          [{ type: "site", siteId: "foreign-site" }, whole],
          [{ type: "sites", siteIds: ["s1", "foreign-site"] }, whole],
          [{ type: "sites", siteIds: ["s1", "s3"] }, restricted],
          [site, other],
        ] as const) {
          await denied(
            { mode, subject, ...(mode === "discover" ? {} : { query }) },
            key,
            404,
            "resource_not_found",
          );
        }
      }
      for (const mode of ["validate", "explain", "execute"]) {
        for (const request of [
          {
            mode,
            subject: sites,
            query: { ...query, filter: 'page.path eq "/"' },
          },
          {
            mode,
            subject: sites,
            query: { ...query, capability: "event.count" },
          },
          { mode, subject: { type: "sites", siteIds: ["s1", "s1"] }, query },
          {
            mode,
            subject: {
              type: "sites",
              siteIds: Array.from({ length: 51 }, (_, i) => "s" + i),
            },
            query,
          },
          { mode, subject: { type: "team", teamId: "foreign" }, query },
          {
            mode,
            subject: team,
            query: {
              ...query,
              timeRange: { ...inputRange, timeZone: "Not/A_Zone" },
            },
          },
        ])
          await denied(request, whole, 400, "validation_failed");
        await denied(
          {
            mode,
            subject: team,
            query: {
              ...query,
              timeRange: { ...inputRange, from: "2025-01-01T00:00:00Z" },
            },
          },
          whole,
          422,
          "query_too_expensive",
        );
      }
      expect(factStatements()).toBe(observed);

      // Changing the stored credential grant affects its next request, not just
      // the next token. A failed explicit grant must do no fact reads.
      db.prepare(
        "UPDATE api_keys SET site_ids_json=? WHERE id='restricted'",
      ).run('["s2"]');
      await denied(
        { mode: "execute", subject: sites, query },
        restricted,
        404,
        "resource_not_found",
      );
      expect(factStatements()).toBe(observed);
      expect(
        await read({ mode: "execute", subject: team, query }, restricted),
      ).toMatchObject({ value: 2 });

      const legacy = await call(
        {
          timeRange: inputRange,
          source: "visit",
          measures: [{ id: "views", operation: "metric", metric: "views" }],
          dimensions: [
            { id: "path", field: { kind: "visit", field: "pathname" } },
          ],
        },
        whole,
        "https://app.test/api/v1/sites/s1/analytics/explore",
      );
      expect(legacy.status).toBe(200);
      expect(
        AnalyticsExploreResponseSchema.parse(await legacy.json()).data.rows,
      ).toMatchObject([
        {
          dimensions: { path: { kind: "value", value: "/" } },
          measures: { views: 1 },
        },
      ]);

      const catalog = await call(
        {},
        whole,
        "https://app.test/api/v1/team/analytics/schema",
        "GET",
      );
      expect(catalog.status).toBe(200);
      expect(await catalog.json()).toMatchObject({
        data: {
          operations: expect.arrayContaining([
            {
              id: "team.analytics.explore",
              method: "POST",
              path: "/api/v1/team/analytics/explore",
            },
          ]),
        },
      });

      // More than the existing statement cap must reject before any facts in
      // every compute mode. Test the actual live directory, not a mock count.
      db.exec(`WITH RECURSIVE sites_to_add(n) AS (VALUES (100) UNION ALL SELECT n+1 FROM sites_to_add WHERE n<1176)
        INSERT INTO sites(id,team_id,name,domain) SELECT 's'||n,'tenant','Same name','n'||n||'.example.test' FROM sites_to_add;`);
      const beforeLimit = factStatements();
      expect(
        await read({ mode: "explain", subject: team, query }, whole),
      ).toMatchObject({ plannedFactStatements: 24 });
      expect(factStatements()).toBe(beforeLimit);
      expect(
        await read({ mode: "execute", subject: team, query }, whole),
      ).toMatchObject({ value: 100 });
      expect(factStatements() - beforeLimit).toBe(24);
      db.exec(
        "INSERT INTO sites(id,team_id,name,domain) VALUES ('s1177','tenant','Same name','n1177.example.test')",
      );
      const beforeOver = factStatements();
      for (const mode of ["validate", "explain", "execute"])
        await denied(
          { mode, subject: team, query },
          whole,
          422,
          "query_too_expensive",
        );
      expect(factStatements()).toBe(beforeOver);
      db.prepare(
        `WITH RECURSIVE bulk(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM bulk WHERE n<20000)
        INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname)
        SELECT 2,'s2','extra-'||n,'s','u','/',?1,?1,'complete','fixture.example.test' FROM bulk`,
      ).run(from);
      const beforeRows = factStatements();
      expect(
        await read({ mode: "validate", subject: team, query }, restricted),
      ).toMatchObject({ valid: true });
      expect(factStatements()).toBe(beforeRows);
      await denied(
        { mode: "execute", subject: team, query },
        restricted,
        422,
        "query_too_expensive",
      );
      expect(factStatements() - beforeRows).toBe(1);
      expect(
        Math.max(...trace.bindings.map((binding) => binding.length)),
      ).toBeLessThanOrEqual(100);
    } finally {
      db.close();
    }
  });
});
