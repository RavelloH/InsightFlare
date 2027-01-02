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
import { toolPayload, withPayload } from "@/lib/mcp/__tests__/tool-payload";
import { toolsFor } from "@/lib/mcp/analytics";
import { mcp as executeMcpProtocol } from "@/lib/mcp/server";
import { digest, opaque } from "@/lib/oauth/core";
import { connectionScope } from "@/lib/oauth/scopes";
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
        const reply = JSON.parse(record!);
        return { ...reply, result: withPayload(reply.result) };
      };
      expect(await protocolQuery(mcpInput)).toMatchObject({
        jsonrpc: "2.0",
        result: {
          payload: {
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
        result: { payload: { data: visitData.data } },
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

describe("Subject-aware Explore REST and MCP using real ACL and SQLite", () => {
  const commonCapability = {
    source: "visit",
    grain: "visit",
    shape: "scalar",
    provenance: "raw",
    precision: "exact",
    filters: false,
    comparison: false,
  } as const;
  const observedSessionDepth = {
    ...commonCapability,
    id: "session.observed_views_histogram",
    shape: "histogram",
    grain: "session",
    metric: "observedViews",
    label: "Observed views per session",
    semanticType: "observed-view-distribution-by-site-local-session",
    additiveAcrossTime: false,
    evidence: "report-only",
    outsideReport: "unknown",
    pageObservations: {
      field: "page.path",
      operator: "eq",
      normalization: "trim",
      comparison: "case-sensitive",
      stage: "before-entity-grouping",
      candidateBudget: "all-report-pages",
    },
    bands: {
      one: { min: 1, max: 1 },
      two: { min: 2, max: 2 },
      threeToFive: { min: 3, max: 5 },
      sixPlus: { min: 6, max: null },
    },
  } as const;
  const observedVisitorSessions = {
    ...observedSessionDepth,
    id: "visitor.observed_sessions_histogram",
    grain: "visitor",
    metric: "observedDistinctSessions",
    label: "Observed distinct session keys per visitor",
    semanticType:
      "observed-session-membership-distribution-by-site-local-visitor",
    additiveAcrossVisitors: false,
    bands: {
      zero: { min: 0, max: 0 },
      one: { min: 1, max: 1 },
      two: { min: 2, max: 2 },
      threePlus: { min: 3, max: null },
    },
  } as const;
  const pageEventConversion = {
    ...commonCapability,
    id: "visitor.page_event_conversion",
    source: "visit+event",
    shape: "conversion",
    grain: "visitor",
    metric: "convertedPageVisitors",
    label: "Observed Page visitors with the selected event",
    semanticType: "site-local-page-event-visitor-intersection",
    additiveAcrossTime: false,
    eventKeyRequired: true,
    evidence: "report-only",
    sequence: "not-required",
  } as const;
  const set50 = Array.from({ length: 50 }, (_, i) => "s" + (i + 1));

  async function seedSubjectTransport(
    db: DatabaseSync,
    from: number,
    to: number,
  ) {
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
    seed.run(2000, "foreign-site", "same-local", "s", "u", from + 1, from + 1);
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
        /\b(?:FROM|JOIN)\s+"?(?:visits|events|(?:visit|event)_hourly_rollups)\b/i.test(
          sql,
        ),
      ).length;
    const query = { capability: "visit.views", timeRange: inputRange };
    const site = { type: "site", siteId: "s1" } as const;
    const sites = { type: "sites", siteIds: ["s2", "s1"] } as const;
    const team = { type: "team" } as const;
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
      return value;
    };
    return {
      seed,
      trace,
      env,
      keyFor,
      restricted,
      whole,
      other,
      empty,
      noScope,
      app,
      ctx,
      endpoint,
      call,
      inputRange,
      read,
      factStatements,
      query,
      site,
      sites,
      team,
      denied,
    };
  }

  function subjectMcpTransport(db: DatabaseSync, env: Env, whole: string) {
    // Existing MCP protocol transport: actual bearer credentials, resolver,
    // SQLite and provider. No mocked OAuth or widened tenant principal.
    const issuer = "https://app.test";
    const store = new UserOAuthStore(
      createDatabaseRuntime(env.DB),
      "scoped-explore-fixture",
    );
    db.prepare(
      "INSERT INTO configs(config_key,value_json) VALUES ('instance',?)",
    ).run(
      JSON.stringify({
        publicOrigin: issuer,
        epoch: "scoped-explore-fixture",
      }),
    );
    db.exec(`INSERT OR IGNORE INTO team_members(team_id,user_id,role) VALUES
        ('tenant','owner','owner'),('foreign','owner','owner'),('empty','owner','owner');
      INSERT INTO oauth_clients(id,name,redirects,registration,expires_at)
        VALUES('scoped-client','Fixture','["https://client.example.test/cb"]','manual',unixepoch()+3600);`);
    const grant = db.prepare(`INSERT INTO oauth_grants(
      id,client_id,user_id,resource,redirect_uri,scope,access_mode,expires_at,authorization_model
    ) VALUES(?,'scoped-client','owner',?,'https://client.example.test/cb','analytics:read',?,unixepoch()+3600,'dynamic')`);
    const grantSite = db.prepare(
      "INSERT INTO oauth_grant_sites(grant_id,site_id,team_id) VALUES (?,?,?)",
    );
    const tokenFor = (
      id: string,
      allowed: readonly (readonly [string, string])[],
      authorizedTeam?: string,
    ) => {
      grant.run(id, issuer + "/mcp", authorizedTeam ? "teams" : "sites");
      if (authorizedTeam)
        db.prepare(
          "INSERT INTO oauth_grant_teams(grant_id,team_id) VALUES (?,?)",
        ).run(id, authorizedTeam);
      for (const [site, tenant] of allowed) grantSite.run(id, site, tenant);
      const bearer = opaque();
      db.prepare(
        `INSERT INTO oauth_credentials(hash,grant_id,version,kind,issued_scope,permission_ceiling,expires_at,purge_at)
        VALUES (?, ?, 1, 'access', ?, 'analytics:read', unixepoch()+900, unixepoch()+900)`,
      ).run(digest(bearer), id, connectionScope);
      return bearer;
    };
    const protocol = async (name: string, args: unknown, secret = whole) => {
      const response = await executeMcpProtocol(
        new Request(issuer + "/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: "Bearer " + secret,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        env,
        store,
        issuer,
        () => {},
      );
      expect(response.status).toBe(200);
      const text = await response.text();
      const record = text.startsWith("{")
        ? text
        : text
            .split("\n")
            .find((line) => line.startsWith("data: "))
            ?.slice(6);
      expect(record).toBeTruthy();
      return JSON.parse(record!) as {
        error?: { code: number };
        result?: {
          isError?: boolean;
          content?: readonly { text?: string }[];
        };
      };
    };
    const payload = async (name: string, args: object, secret?: string) => {
      const reply = await protocol(name, args, secret);
      expect(reply.error).toBeUndefined();
      expect(reply.result?.isError, reply.result?.content?.[0]?.text).not.toBe(
        true,
      );
      return toolPayload(reply.result);
    };
    const mcpRead = async (request: object, secret: string, teamId?: string) =>
      ScopedExploreResponseSchema.shape.data.parse(
        (
          (await payload(
            "query_scoped_explore",
            {
              request,
              ...(teamId === undefined ? {} : { teamId }),
            },
            secret,
          )) as { data: unknown }
        ).data,
      );
    const mcpError = async (
      name: string,
      args: object,
      secret: string,
      code?: string,
    ) => {
      const reply = await protocol(name, args, secret);
      if (code) {
        expect(reply.result?.isError).toBe(true);
        expect(toolPayload(reply.result)).toMatchObject({ code });
      } else {
        expect(Boolean(reply.error || reply.result?.isError)).toBe(true);
      }
      expect(JSON.stringify(reply)).not.toContain("foreign-site");
      expect(toolPayload(reply.result)).not.toHaveProperty("data");
      return reply;
    };
    return { issuer, store, tokenFor, protocol, payload, mcpRead, mcpError };
  }

  function seedDensePageBudget(db: DatabaseSync, from: number, pages: number) {
    db.prepare(
      `WITH RECURSIVE bulk(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM bulk WHERE n<${pages})
      INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname)
      SELECT 2,'s2','extra-'||n,'s','u','/',?1,?1,'complete','fixture.example.test' FROM bulk`,
    ).run(from);
  }

  it("shares exact raw capability and static admission across discover, validate, explain and execute", async () => {
    const db = new DatabaseSync(":memory:");
    const from = Date.parse("2026-12-13T12:00:00Z");
    const to = from + 60_000;
    try {
      const {
        seed,
        trace,
        env,
        keyFor,
        restricted,
        whole,
        other,
        empty,
        noScope,
        app,
        ctx,
        endpoint,
        call,
        inputRange,
        read,
        factStatements,
        query,
        site,
        sites,
        team,
        denied,
      } = await seedSubjectTransport(db, from, to);
      const viewing = {
        ...commonCapability,
        id: "visit.views",
        metric: "views",
        label: "Views",
        semanticType: "visit-count",
        additiveAcrossTime: true,
      } as const;
      const sessions = {
        ...commonCapability,
        id: "visit.sessions",
        metric: "sessions",
        label: "Sum of unique sessions per site",
        semanticType: "site-local-distinct-session-count-sum",
        additiveAcrossTime: false,
      } as const;
      const visitors = {
        ...commonCapability,
        id: "visit.site_local_visitors",
        metric: "visitors",
        label: "Sum of unique visitors per site",
        semanticType: "site-local-distinct-visitor-count-sum",
        additiveAcrossTime: false,
      } as const;
      const namedEvent = {
        ...commonCapability,
        source: "event",
        grain: "event",
        id: "event.count",
        metric: "events",
        label: "Occurrences of one named event",
        semanticType: "named-event-observation-count",
        additiveAcrossTime: true,
        eventKeyRequired: true,
      } as const;
      const visitCapabilities = [viewing, sessions, visitors];
      const scalars = [...visitCapabilities, namedEvent];
      const ranking = {
        ...commonCapability,
        id: "visit.views_by_site",
        shape: "ranking",
        metric: "views",
        dimension: "site",
        order: "views-desc-site-id-asc",
        label: "Views ranked by site",
        semanticType: "visit-count-by-stable-site",
        additiveAcrossTime: false,
        maxSites: 50,
        zeroCountRows: false,
      } as const;
      const hourly = {
        ...commonCapability,
        id: "visit.views_by_hour",
        shape: "series",
        metric: "views",
        dimension: "visitedAt",
        granularity: "hour",
        bucketKey: "utc",
        timeZoneRequired: true,
        missingBuckets: "omitted",
        maxBuckets: 100,
        label: "Views by reporting hour",
        semanticType: "visit-count-by-reporting-hour",
        additiveAcrossTime: true,
      } as const;
      const eventHourly = {
        ...hourly,
        ...namedEvent,
        id: "event.count_by_hour",
        shape: "series",
        dimension: "occurredAt",
        label: "Occurrences of one named event by reporting hour",
        semanticType: "named-event-observation-count-by-reporting-hour",
      } as const;
      const eventRanking = {
        ...namedEvent,
        id: "event.count_by_site",
        shape: "ranking",
        dimension: "site",
        order: "events-desc-site-id-asc",
        label: "Occurrences of one named event ranked by site",
        semanticType: "named-event-observation-count-by-stable-site",
        additiveAcrossTime: false,
        maxSites: 50,
        zeroCountRows: false,
      } as const;
      const capabilities = [
        ...scalars,
        ranking,
        hourly,
        eventHourly,
        eventRanking,
        observedSessionDepth,
        observedVisitorSessions,
        pageEventConversion,
      ];
      const noRanking = [
        ...scalars,
        hourly,
        eventHourly,
        observedSessionDepth,
        observedVisitorSessions,
        pageEventConversion,
      ];
      const noReads = factStatements();
      expect(noReads).toBe(0);
      for (const [subject, key, planned, canRank] of [
        [site, restricted, 2, true],
        [sites, restricted, 2, true],
        [team, restricted, 2, true],
        [team, whole, 4, false],
        [team, empty, 0, false],
      ] as const) {
        expect(await read({ mode: "discover", subject }, key)).toEqual({
          capabilities: canRank ? capabilities : noRanking,
          mode: "discover",
          subjectType: subject.type,
        });
        const { kind: _kind, ...returnedRange } = inputRange;
        expect(await read({ mode: "validate", subject, query }, key)).toEqual({
          capability: viewing,
          mode: "validate",
          subjectType: subject.type,
          timeRange: returnedRange,
          valid: true,
        });
        expect(await read({ mode: "explain", subject, query }, key)).toEqual({
          capability: viewing,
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
          capability: viewing,
          mode: "execute",
          subjectType: subject.type,
          value,
        });
        expect(factStatements() - before).toBe(reads);
      }
      {
        const valid = JSON.stringify({
          mode: "execute",
          subject: sites,
          query,
        });
        const sendBody = (
          body: BodyInit,
          media: HeadersInit,
          signal?: AbortSignal,
        ) => {
          const headers = new Headers(media);
          headers.set("authorization", "Bearer " + restricted);
          const init: RequestInit & { duplex?: "half" } = {
            method: "POST",
            headers,
            body,
            signal,
            ...(body instanceof ReadableStream
              ? { duplex: "half" as const }
              : {}),
          };
          return app.fetch(new Request(endpoint, init), env, ctx);
        };
        const jsonMedia = { "content-type": "application/json" };
        const before = factStatements();
        for (const [headers, body, status, code, issue] of [
          [
            { "content-type": "text/plain" },
            valid,
            415,
            "unsupported_media_type",
            null,
          ],
          [
            { ...jsonMedia, "content-encoding": "gzip" },
            valid,
            415,
            "unsupported_media_type",
            null,
          ],
          [
            { ...jsonMedia, accept: "text/html, text/plain" },
            valid,
            406,
            "not_acceptable",
            null,
          ],
          [jsonMedia, "{", 400, "validation_failed", "invalid_json"],
          [
            jsonMedia,
            " ".repeat(64 * 1024 + 1),
            413,
            "payload_too_large",
            "body_too_large",
          ],
        ] as const) {
          const response = await sendBody(body, headers);
          expect(response.status, code).toBe(status);
          expect(response.headers.get("cache-control")).toBe(
            "private, no-store",
          );
          const error = await response.json();
          expect(error).toMatchObject({
            error: {
              code,
              ...(issue ? { issues: [{ path: "", code: issue }] } : {}),
            },
          });
          expect(error).not.toHaveProperty("data");
          expect(factStatements()).toBe(before);
        }

        // One request arrives already cancelled; the other disconnects while
        // the real handler is consuming its body, after auth and media checks.
        const duringUpload = new AbortController();
        let pulls = 0;
        const interruptedBody = new ReadableStream<Uint8Array>(
          {
            pull(stream) {
              pulls++;
              duringUpload.abort();
              stream.error(duringUpload.signal.reason);
            },
          },
          { highWaterMark: 0 },
        );
        for (const [body, signal] of [
          [valid, AbortSignal.abort()],
          [interruptedBody, duringUpload.signal],
        ] as const) {
          const cancelled = await sendBody(body, jsonMedia, signal);
          expect(cancelled.status).toBe(499);
          expect(cancelled.headers.get("cache-control")).toBe(
            "private, no-store",
          );
          const result = await cancelled.json();
          expect(result).toMatchObject({
            error: { code: "request_cancelled" },
          });
          expect(result).not.toHaveProperty("data");
          expect(factStatements()).toBe(before);
        }
        expect(pulls).toBe(1);

        const accepted = await sendBody(valid, {
          "content-type": "Application/JSON; charset=UTF-8",
          accept: "text/plain, application/*",
        });
        expect(accepted.status).toBe(200);
        expect(accepted.headers.get("cache-control")).toBe("private, no-store");
        expect(
          ScopedExploreResponseSchema.parse(await accepted.json()).data,
        ).toMatchObject({ mode: "execute", subjectType: "sites", value: 3 });
        expect(factStatements() - before).toBe(2);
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

      const { issuer, store, tokenFor, protocol, payload, mcpRead, mcpError } =
        subjectMcpTransport(db, env, whole);
      const oauth = tokenFor("selected", [
        ["s1", "tenant"],
        ["s2", "tenant"],
        ["foreign-site", "foreign"],
      ]);
      const emptyOAuth = tokenFor("empty-sites", []);
      const emptyTeamOAuth = tokenFor("empty-team", [], "empty");
      expect(await store.authenticate(oauth, issuer + "/mcp")).toMatchObject({
        kind: "oauth-user",
        accessMode: "sites",
        scopes: ["analytics:read"],
      });
      // A live connected token can have no site grants. This is not an API
      // key wildcard and must never cause the same tenant's totals to appear.
      expect(
        await store.authenticate(emptyOAuth, issuer + "/mcp"),
      ).toMatchObject({ accessMode: "sites" });

      const resolvedEmpty = await store.authenticate(
        emptyTeamOAuth,
        issuer + "/mcp",
      );
      expect(resolvedEmpty).not.toBeNull();
      expect(
        await store.resolver(resolvedEmpty!).resolveTeam("empty"),
      ).toMatchObject({
        kind: "oauth",
        teamId: "empty",
        siteIds: [],
      });
      const beforeDiscovery = factStatements();
      const cap = await payload(
        "discover",
        {
          type: "capability",
          scopedExplore: { subject: sites },
        },
        oauth,
      );
      expect(await read({ mode: "discover", subject: sites }, whole)).toEqual({
        mode: "discover",
        subjectType: "sites",
        capabilities,
      });
      expect(cap).toEqual({
        items: capabilities.map((capability) => ({
          ...capability,
          subjectType: "sites",
          operation: "query_scoped_explore",
          requiredScopes: ["analytics:read"],
          help: { topic: "query_scoped_explore", detail: "schema" },
        })),
        cursor: null,
        hasMore: false,
      });
      const capJson = JSON.stringify(cap);
      for (const prohibited of [
        "s1",
        "s2",
        "foreign-site",
        "SELECT ",
        "siteIds",
        "plannedFactStatements",
      ])
        expect(capJson).not.toContain(prohibited);
      const scopedHelp = await payload(
        "get_help",
        { topic: "query_scoped_explore", detail: "schema" },
        oauth,
      );
      expect(scopedHelp).toMatchObject({
        schema: {
          properties: {
            request: {
              properties: {
                mode: { enum: ["validate", "explain", "execute"] },
                query: {
                  oneOf: expect.arrayContaining([
                    expect.objectContaining({
                      properties: expect.objectContaining({
                        capability: expect.objectContaining({
                          const: "event.count_by_hour",
                        }),
                        eventKey: expect.objectContaining({ type: "string" }),
                        timeRange: expect.objectContaining({
                          type: "object",
                          required: expect.arrayContaining(["timeZone"]),
                        }),
                      }),
                      required: ["capability", "eventKey", "timeRange"],
                    }),
                    expect.objectContaining({
                      properties: expect.objectContaining({
                        capability: {
                          type: "string",
                          enum: [
                            "event.count",
                            "event.count_by_site",
                            "visitor.page_event_conversion",
                          ],
                        },
                        eventKey: expect.objectContaining({ type: "string" }),
                      }),
                      required: ["capability", "eventKey", "timeRange"],
                    }),
                  ]),
                },
              },
            },
            teamId: expect.any(Object),
          },
        },
      });
      expect(
        await payload(
          "get_help",
          { topic: "query", item: "explore", detail: "full" },
          oauth,
        ),
      ).toMatchObject({
        subject: "site",
      });
      const oldCatalog = await payload(
        "discover",
        {
          type: "capability",
          queryType: "explore",
          subject: { type: "team", id: "tenant" },
        },
        oauth,
      );
      expect(oldCatalog).toMatchObject({ items: [] });
      for (const mode of ["validate", "explain"] as const) {
        const prepared = await mcpRead({ mode, subject: sites, query }, oauth);
        expect(prepared).toEqual(
          await read({ mode, subject: sites, query }, whole),
        );
        const text = JSON.stringify(prepared);
        for (const prohibited of [
          "s1",
          "s2",
          "foreign-site",
          "SELECT ",
          "siteIds",
        ])
          expect(text).not.toContain(prohibited);
      }
      expect(factStatements()).toBe(beforeDiscovery);
      expect(
        await mcpRead({ mode: "execute", subject: sites, query }, oauth),
      ).toMatchObject({ value: 3 });
      expect(factStatements() - beforeDiscovery).toBe(2);
      expect(
        await mcpRead(
          { mode: "execute", subject: team, query },
          oauth,
          "tenant",
        ),
      ).toMatchObject({ value: 3 });
      expect(
        await mcpRead({ mode: "execute", subject: team, query }, whole),
      ).toMatchObject({ value: 100 });
      expect(
        await mcpRead({ mode: "execute", subject: team, query }, empty),
      ).toMatchObject({ value: null });
      expect(
        await mcpRead(
          {
            mode: "execute",
            subject: { type: "site", siteId: "foreign-site" },
            query,
          },
          oauth,
        ),
      ).toMatchObject({ value: 1 });

      // Independent fixture: the same local IDs are reused on A and B.
      // Duplicate visits, blank IDs, cross-window identities, unauthorized
      // sites and both half-open boundaries distinguish every counting rule.
      const offset = from + 120_000;
      for (const [pk, siteId, id, sessionId, visitorId, ms] of [
        [1, "s1", "outside-before", "previous", "previous", -1],
        [1, "s1", "a-start", "x", "u", 0],
        [1, "s1", "a-second-session", "y", "u", 11000],
        [1, "s1", "a-visitor-only", " ", "v", 23000],
        [1, "s1", "a-no-id", "", " ", 24000],
        [1, "s1", "a-repeated", "x", "u", 35000],
        [1, "s1", "outside-end", "after", "after", 60000],
        [2, "s2", "b-start", "x", "u", 1000],
        [2, "s2", "b-repeated", "x", "u", 49000],
        [2, "s2", "b-second-visitor", "x", "z", 50000],
        [3, "s3", "ungranted", "private", "private", 1000],
        [2000, "foreign-site", "outside-tenant", "foreign", "foreign", 1000],
      ] as const)
        seed.run(
          pk,
          siteId,
          "distinct-" + id,
          sessionId,
          visitorId,
          offset + ms,
          offset + ms,
        );

      const distinctGrant = await keyFor("distinct-restricted", "tenant", [
        "s1",
        "s2",
      ]);
      const range = (start: number, end: number) => ({
        ...inputRange,
        from: new Date(offset + start).toISOString(),
        to: new Date(offset + end).toISOString(),
      });
      for (const [capability, exact, onA, left, right] of [
        [sessions, 3, 2, 3, 2],
        [visitors, 4, 2, 3, 3],
      ] as const) {
        const chosen = {
          capability: capability.id,
          timeRange: range(0, 60000),
        };
        const noDistinctFacts = factStatements();
        for (const mode of ["validate", "explain"] as const) {
          const request = { mode, subject: sites, query: chosen };
          const rest = await read(request, whole);
          expect(rest).toMatchObject(
            mode === "validate"
              ? { mode, capability, valid: true }
              : { mode, capability, plannedFactStatements: 2 },
          );
          expect(await mcpRead(request, oauth)).toEqual(rest);
        }
        for (const mode of ["validate", "explain", "execute"]) {
          const deniedRequest = {
            mode,
            subject: { type: "sites", siteIds: ["s1", "s3"] },
            query: chosen,
          };
          await denied(deniedRequest, distinctGrant, 404, "resource_not_found");
          await mcpError(
            "query_scoped_explore",
            { request: deniedRequest },
            oauth,
            "unavailable",
          );
          for (const extra of [
            { comparison: true },
            { dimensions: ["site"] },
            { grain: capability.metric },
          ]) {
            const invalid = {
              mode,
              subject: sites,
              query: { ...chosen, ...extra },
            };
            await denied(invalid, whole, 400, "validation_failed");
            await mcpError("query_scoped_explore", { request: invalid }, oauth);
          }
        }
        expect(factStatements()).toBe(noDistinctFacts);

        const pair = { mode: "execute", subject: sites, query: chosen };
        const real = await read(pair, distinctGrant);
        expect(real).toMatchObject({ capability, value: exact });
        expect(factStatements() - noDistinctFacts).toBe(2);
        expect(await mcpRead(pair, oauth)).toEqual(real);
        expect(factStatements() - noDistinctFacts).toBe(4);
        // One absolute 60s window is not the sum of the adjacent windows.
        for (const [timeRange, value] of [
          [range(0, 30000), left],
          [range(30000, 60000), right],
        ] as const)
          expect(
            await mcpRead({ ...pair, query: { ...chosen, timeRange } }, oauth),
          ).toMatchObject({ capability, value });
        expect(left + right).toBeGreaterThan(exact);
        expect(
          await read({ ...pair, subject: site }, distinctGrant),
        ).toMatchObject({
          capability,
          value: onA,
        });
        expect(
          await mcpRead({ ...pair, subject: team }, oauth, "tenant"),
        ).toMatchObject({
          capability,
          value: exact,
        });
        expect(await read({ ...pair, subject: team }, empty)).toMatchObject({
          capability,
          value: null,
        });
        // Facts exist but every identity is empty in this slice.
        const onlyBlank = {
          ...pair,
          subject: site,
          query: { ...chosen, timeRange: range(24000, 24001) },
        };
        expect(await mcpRead(onlyBlank, oauth)).toMatchObject({ value: 0 });
        // The first window has 100 visits, but exactly one same-named local
        // session/visitor per site, even when the tenant requires two shards.
        const beforeShards = factStatements();
        expect(
          await read(
            {
              ...pair,
              subject: team,
              query: { ...chosen, timeRange: inputRange },
            },
            whole,
          ),
        ).toMatchObject({ capability, value: 99 });
        expect(factStatements() - beforeShards).toBe(4);
      }

      const rankStart = from + 600_000;
      const rankTime = {
        ...inputRange,
        from: new Date(rankStart).toISOString(),
        to: new Date(rankStart + 60_000).toISOString(),
      };
      const rankQuery = {
        capability: "visit.views_by_site",
        timeRange: rankTime,
      };
      for (const [pk, declaredSiteId, id, ms] of [
        [1, "s2", "stale-to-other-authorized-site", 0],
        [1, "foreign-site", "stale-other-tenant-label", 1000],
        [2, "s2", "b-first", 1000],
        [2, "s2", "b-last", 59_999],
        [2, "s2", "before", -1],
        [2, "s2", "exclusive", 60_000],
        [3, "s3", "c-first", 1000],
        [3, "s3", "c-second", 2000],
        [3, "s3", "c-third", 3000],
        [50, "s50", "fifty", 1000],
        [2000, "foreign-site", "foreign", 1000],
      ] as const)
        seed.run(
          pk,
          declaredSiteId,
          "rank-" + id,
          "u",
          "s",
          rankStart + ms,
          rankStart + ms,
        );

      const set50Subject = { type: "sites", siteIds: [...set50].reverse() };
      const exact50 = await keyFor("rank-50", "tenant", set50);
      const over50 = await keyFor("rank-51", "tenant", [...set50, "s51"]);
      const expectedPair = [
        { siteId: "s1", views: 2 },
        { siteId: "s2", views: 2 },
      ];
      const expected50 = [
        { siteId: "s3", views: 3 },
        ...expectedPair,
        { siteId: "s50", views: 1 },
      ];
      const rankBefore = factStatements();
      for (const mode of ["validate", "explain"] as const)
        for (const [subject, token] of [
          [site, distinctGrant],
          [sites, distinctGrant],
          [team, exact50],
          [set50Subject, exact50],
        ] as const) {
          const request = { mode, subject, query: rankQuery };
          const rest = await read(request, token);
          expect(rest).toMatchObject({
            capability: ranking,
            ...(mode === "validate"
              ? { valid: true }
              : { plannedFactStatements: 2 }),
          });
          expect(await mcpRead(request, token)).toEqual(rest);
        }
      for (const [key, allowed] of [
        [exact50, true],
        [over50, false],
        [empty, false],
      ] as const) {
        expect(
          await read({ mode: "discover", subject: team }, key),
        ).toMatchObject({
          capabilities: allowed ? capabilities : noRanking,
        });
        const result = await payload(
          "discover",
          { type: "capability", scopedExplore: { subject: team } },
          key,
        );
        expect(
          (result as { items: readonly { id: string }[] }).items.map(
            ({ id }) => id,
          ),
        ).toEqual((allowed ? capabilities : noRanking).map(({ id }) => id));
      }
      for (const mode of ["validate", "explain", "execute"]) {
        const selectedRank = { mode, subject: sites, query: rankQuery };
        const teamRank = { ...selectedRank, subject: team };
        await denied(teamRank, empty, 400, "validation_failed");
        await mcpError(
          "query_scoped_explore",
          { request: teamRank },
          empty,
          "invalid_input",
        );
        await denied(teamRank, over50, 422, "query_too_expensive");
        await mcpError(
          "query_scoped_explore",
          { request: teamRank },
          over50,
          "query_too_expensive",
        );
        await denied(teamRank, noScope, 403, "missing_scope");
        const foreignRank = {
          ...selectedRank,
          subject: { type: "sites", siteIds: ["s1", "foreign-site"] },
        };
        await denied(foreignRank, whole, 404, "resource_not_found");
        await mcpError(
          "query_scoped_explore",
          { request: foreignRank },
          oauth,
          "unavailable",
        );
        for (const extra of [
          { dimensions: ["site"] },
          { sort: "asc" },
          { comparison: true },
          { page: { limit: 2 } },
          { filter: 'page.path eq "/"' },
        ]) {
          const invalidRank = {
            ...selectedRank,
            query: { ...rankQuery, ...extra },
          };
          await denied(invalidRank, distinctGrant, 400, "validation_failed");
          await mcpError(
            "query_scoped_explore",
            { request: invalidRank },
            oauth,
          );
        }
      }
      expect(factStatements()).toBe(rankBefore);
      for (const [subject, key, rows] of [
        [site, distinctGrant, expectedPair.slice(0, 1)],
        [sites, distinctGrant, expectedPair],
        [team, distinctGrant, expectedPair],
        [team, exact50, expected50],
        [set50Subject, exact50, expected50],
        [{ type: "site", siteId: "s4" }, whole, []],
      ] as const) {
        const request = { mode: "execute", subject, query: rankQuery };
        const before = factStatements();
        const result = await read(request, key);
        expect(result).toEqual({
          mode: "execute",
          capability: ranking,
          subjectType: subject.type,
          timeRange: {
            from: rankTime.from,
            to: rankTime.to,
            timeZone: rankTime.timeZone,
          },
          rows,
        });
        expect(await mcpRead(request, key)).toEqual(result);
        expect(factStatements() - before).toBe(4);
      }
      const denseSiteStart = rankStart + 120_000;
      for (let i = 0; i < set50.length; i++)
        seed.run(
          i + 1,
          set50[i]!,
          "rank-all-" + i,
          "s",
          "u",
          denseSiteStart,
          denseSiteStart,
        );
      const all50 = {
        mode: "execute",
        subject: team,
        query: {
          ...rankQuery,
          timeRange: {
            ...rankTime,
            from: new Date(denseSiteStart).toISOString(),
            to: new Date(denseSiteStart + 1).toISOString(),
          },
        },
      };
      const all50Before = factStatements();
      const fullRank = await mcpRead(all50, exact50);
      expect(fullRank).toMatchObject({
        capability: ranking,
        rows: [...set50].sort().map((siteId) => ({ siteId, views: 1 })),
      });
      expect(
        Object.hasOwn(fullRank, "cursor") ||
          Object.hasOwn(fullRank, "pagination"),
      ).toBe(false);
      expect(factStatements() - all50Before).toBe(2);

      // The effective OAuth subject and rename must not affect identity, or
      // make these analytics-only grants fetch or return display names.
      const oauthRank = { mode: "execute", subject: sites, query: rankQuery };
      const rankBeforeRename = await mcpRead(oauthRank, oauth);
      db.exec(
        "UPDATE sites SET name='different private display name' WHERE id='s1'",
      );
      expect(await mcpRead(oauthRank, oauth)).toEqual(rankBeforeRename);
      expect(rankBeforeRename).toMatchObject({
        capability: ranking,
        rows: expectedPair,
      });
      expect(JSON.stringify(rankBeforeRename)).not.toMatch(
        /display name|Same name|fixture.example.test|foreign-site/,
      );

      const hourMs = 3600_000;
      const fold = Date.parse("2026-11-01T05:00:00Z");
      const foldWindow = {
        kind: "absolute",
        from: "2026-11-01T01:00:00-04:00",
        to: "2026-11-01T04:00:00-05:00",
        timeZone: "America/New_York",
      };
      const hourQuery = {
        capability: "visit.views_by_hour",
        timeRange: foldWindow,
      };
      for (const [pk, siteId, id, start] of [
        [1, "s1", "start", fold],
        [1, "s1", "first", fold + 1800_000],
        [1, "s1", "second", fold + 2 * hourMs - 1],
        [2, "s2", "second-site", fold + hourMs],
        [3, "s3", "ungranted-gap", fold + 2 * hourMs],
        [2000, "foreign-site", "foreign-gap", fold + 2 * hourMs],
        [1, "s1", "after-gap", fold + 3 * hourMs],
        [2, "s2", "after-gap-b", fold + 4 * hourMs - 1],
        [1, "s1", "before", fold - 1],
        [1, "s1", "exclusive", fold + 4 * hourMs],
      ] as const)
        seed.run(pk, siteId, "hour-" + id, "s", "u", start, start);
      const plannedHours = factStatements();
      for (const mode of ["validate", "explain"] as const) {
        const request = { mode, subject: sites, query: hourQuery };
        const result = await read(request, distinctGrant);
        expect(result).toMatchObject({
          capability: hourly,
          possibleBuckets: 4,
          timeRange: {
            from: "2026-11-01T05:00:00.000Z",
            to: "2026-11-01T09:00:00.000Z",
            timeZone: foldWindow.timeZone,
          },
          ...(mode === "explain"
            ? { plannedFactStatements: 2 }
            : { valid: true }),
        });
        expect(await mcpRead(request, oauth)).toEqual(result);
      }
      for (const mode of ["validate", "explain", "execute"]) {
        const deniedHour = {
          mode,
          subject: { type: "sites", siteIds: ["s1", "foreign-site"] },
          query: hourQuery,
        };
        await denied(deniedHour, whole, 404, "resource_not_found");
        await mcpError(
          "query_scoped_explore",
          { request: deniedHour },
          oauth,
          "unavailable",
        );
        for (const edge of [
          { from: "2026-11-01T05:30:00Z" },
          { to: "2026-11-01T08:30:00Z" },
        ]) {
          const clipped = {
            mode,
            subject: sites,
            query: {
              ...hourQuery,
              timeRange: { ...foldWindow, ...edge },
            },
          };
          await denied(clipped, distinctGrant, 400, "validation_failed");
          await mcpError(
            "query_scoped_explore",
            { request: clipped },
            oauth,
            "invalid_input",
          );
        }
        for (const invalidQuery of [
          { ...hourQuery, timeRange: { ...foldWindow, timeZone: undefined } },
          { ...hourQuery, timeRange: { ...foldWindow, timeZone: "+05:30" } },
          {
            ...hourQuery,
            timeRange: { ...foldWindow, timeZone: "Not/A_Zone" },
          },
          {
            ...hourQuery,
            timeRange: { kind: "preset", preset: "yesterday", timeZone: "UTC" },
          },
          { ...hourQuery, comparison: true },
          { ...hourQuery, interval: "minute" },
          { ...hourQuery, filter: 'page.path eq "/"' },
          { ...hourQuery, page: { limit: 1 } },
        ]) {
          const invalidHour = { mode, subject: sites, query: invalidQuery };
          await denied(invalidHour, distinctGrant, 400, "validation_failed");
          await mcpError(
            "query_scoped_explore",
            { request: invalidHour },
            oauth,
          );
        }
      }
      expect(factStatements()).toBe(plannedHours);
      const foldRequest = { mode: "execute", subject: sites, query: hourQuery };
      const expectedFold = [
        {
          bucketStart: "2026-11-01T05:00:00.000Z",
          bucketEndExclusive: "2026-11-01T06:00:00.000Z",
          utcOffsetSeconds: -14400,
          views: 2,
        },
        {
          bucketStart: "2026-11-01T06:00:00.000Z",
          bucketEndExclusive: "2026-11-01T07:00:00.000Z",
          utcOffsetSeconds: -18000,
          views: 2,
        },
        {
          bucketStart: "2026-11-01T08:00:00.000Z",
          bucketEndExclusive: "2026-11-01T09:00:00.000Z",
          utcOffsetSeconds: -18000,
          views: 2,
        },
      ];
      const sqlStart = trace.preparedSql.length;
      const foldResult = await read(foldRequest, distinctGrant);
      expect(foldResult).toMatchObject({
        capability: hourly,
        rows: expectedFold,
        possibleBuckets: 4,
      });
      expect(await mcpRead(foldRequest, oauth)).toEqual(foldResult);
      expect(factStatements() - plannedHours).toBe(4);
      expect(trace.preparedSql.slice(sqlStart).join("\n")).not.toMatch(
        /\b(?:event|visit)_hourly_rollups\b/,
      );
      expect(
        await mcpRead({ ...foldRequest, subject: team }, oauth, "tenant"),
      ).toEqual({
        ...foldResult,
        subjectType: "team",
      });
      expect(
        await read({ ...foldRequest, subject: team }, empty),
      ).toMatchObject({
        possibleBuckets: 4,
        rows: null,
      });
      expect(
        await read(
          { ...foldRequest, subject: { type: "site", siteId: "s4" } },
          whole,
        ),
      ).toMatchObject({
        possibleBuckets: 4,
        rows: [],
      });

      const spring = Date.parse("2026-03-08T06:00:00Z");
      seed.run(1, "s1", "hour-spring-first", "s", "u", spring, spring);
      seed.run(
        1,
        "s1",
        "hour-spring-next",
        "s",
        "u",
        spring + hourMs,
        spring + hourMs,
      );
      expect(
        await mcpRead(
          {
            ...foldRequest,
            subject: site,
            query: {
              ...hourQuery,
              timeRange: {
                ...foldWindow,
                from: "2026-03-08T01:00:00-05:00",
                to: "2026-03-08T04:00:00-04:00",
              },
            },
          },
          oauth,
        ),
      ).toMatchObject({
        possibleBuckets: 2,
        rows: [
          {
            bucketStart: "2026-03-08T06:00:00.000Z",
            bucketEndExclusive: "2026-03-08T07:00:00.000Z",
            utcOffsetSeconds: -18000,
            views: 1,
          },
          {
            bucketStart: "2026-03-08T07:00:00.000Z",
            bucketEndExclusive: "2026-03-08T08:00:00.000Z",
            utcOffsetSeconds: -14400,
            views: 1,
          },
        ],
      });

      const kathmandu = Date.parse("2026-08-01T00:15:00Z");
      for (let i = 0; i < 101; i++) {
        const timestamp = kathmandu + i * hourMs;
        seed.run(1, "s1", "hour-limit-" + i, "s", "u", timestamp, timestamp);
      }
      const localHours = (count: number) => ({
        kind: "absolute",
        from: new Date(kathmandu).toISOString(),
        to: new Date(kathmandu + count * hourMs).toISOString(),
        timeZone: "Asia/Kathmandu",
      });
      const exactHours = { ...hourQuery, timeRange: localHours(100) };
      const before100 = factStatements();
      expect(
        await read(
          { mode: "explain", subject: sites, query: exactHours },
          distinctGrant,
        ),
      ).toMatchObject({
        possibleBuckets: 100,
        plannedFactStatements: 2,
      });
      expect(factStatements()).toBe(before100);
      const allHours = await mcpRead(
        { ...foldRequest, query: exactHours },
        oauth,
      );
      expect(allHours).toMatchObject({
        possibleBuckets: 100,
        rows: Array.from({ length: 100 }, (_, i) => ({
          bucketStart: new Date(kathmandu + i * hourMs).toISOString(),
          bucketEndExclusive: new Date(
            kathmandu + (i + 1) * hourMs,
          ).toISOString(),
          utcOffsetSeconds: 20700,
          views: 1,
        })),
      });
      expect(factStatements() - before100).toBe(2);
      const before101 = factStatements();
      for (const mode of ["validate", "explain", "execute"]) {
        const request = {
          mode,
          subject: sites,
          query: { ...hourQuery, timeRange: localHours(101) },
        };
        await denied(request, distinctGrant, 422, "query_too_expensive");
        await mcpError(
          "query_scoped_explore",
          { request },
          oauth,
          "query_too_expensive",
        );
      }
      expect(factStatements()).toBe(before101);

      const eventFrom = from + 3 * 3600_000;
      const eventTo = eventFrom + 3600_000;
      const eventRange = {
        ...inputRange,
        from: new Date(eventFrom).toISOString(),
        to: new Date(eventTo).toISOString(),
      };
      const eventQuery = {
        capability: "event.count",
        eventKey: "custom:@purchase",
        timeRange: eventRange,
      };
      db.exec(`INSERT OR IGNORE INTO event_names(id,site_pk,name) VALUES(-1,NULL,'@purchase');
        INSERT INTO event_names(id,site_pk,name) VALUES
          (1,1,'@purchase'),(2,2,'@purchase'),(3,3,'@purchase'),(4,2000,'@purchase'),(5,1,'custom:literal');`);
      seed.run(
        1,
        "foreign-site",
        "linked-old",
        "old-s",
        "old-u",
        eventFrom - 1,
        eventFrom - 1,
      );
      const eventSeed = db.prepare(`INSERT INTO events(
        site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,
        properties_json,node_count,payload_bytes
      ) VALUES (?,?,?,?,?,?,?,?,?,?)`);
      for (const [eventSite, eventId, target, dt, source, link] of [
        [1, "linked-start", 1, 0, "browser", "linked-old"],
        [1, "same-local", 1, 100, "server", null],
        [2, "same-local", 2, 150, "server", null],
        [2, "b-last", 2, 3600_000 - 1, "internal", null],
        [1, "before", 1, -1, "server", null],
        [1, "exclusive", 1, 3600_000, "server", null],
        [1, "literal-colon", 5, 150, "server", null],
        [1, "a-system", -1, 300, "internal", null],
        [2, "b-system-one", -1, 500, "server", null],
        [2, "b-system-two", -1, 510, "internal", null],
        [3, "same-tenant-ungranted", 3, 300, "server", null],
        [2000, "foreign-with-own-grant", 4, 600, "server", null],
      ] as const) {
        const properties =
          target < 0
            ? JSON.stringify({
                orderId: eventId,
                amountMinor: 100,
                currency: "USD",
              })
            : JSON.stringify({ secretFixture: "NOT_IN_COUNT_CONTENT" });
        eventSeed.run(
          eventSite,
          eventId,
          target,
          eventFrom + dt,
          eventFrom + dt,
          source,
          link,
          properties,
          target < 0 ? 4 : 2,
          Buffer.byteLength(properties),
        );
      }
      const hour = eventFrom / 3600_000;
      db.prepare(
        "INSERT INTO event_hourly_aggregation_state(site_pk,aggregated_until_hour) VALUES (1,?)",
      ).run(hour);
      db.prepare(
        `INSERT INTO event_hourly_rollups(
        site_pk,event_name_id,hour_bucket,event_count,count_complete,input_cutoff_ms
      ) VALUES(1,1,?,41,1,?)`,
      ).run(hour, eventTo);

      const eventBefore = factStatements();
      for (const mode of ["validate", "explain"] as const) {
        const request = { mode, subject: sites, query: eventQuery };
        const result = await read(request, distinctGrant);
        expect(result).toMatchObject({
          capability: namedEvent,
          eventKey: eventQuery.eventKey,
          ...(mode === "explain"
            ? { plannedFactStatements: 2 }
            : { valid: true }),
        });
        expect(await mcpRead(request, oauth)).toEqual(result);
      }
      for (const [siteCount, statements] of [
        [47, 2],
        [48, 4],
        [50, 4],
      ] as const) {
        const subject = {
          type: "sites",
          siteIds: Array.from({ length: siteCount }, (_, i) => "s" + (i + 1)),
        };
        expect(
          await read({ mode: "explain", subject, query: eventQuery }, whole),
        ).toMatchObject({
          plannedFactStatements: statements,
        });
      }
      expect(
        await mcpRead(
          { mode: "explain", subject: team, query: eventQuery },
          whole,
        ),
      ).toMatchObject({
        plannedFactStatements: 6,
      });
      const badEventKey = {
        mode: "validate",
        subject: sites,
        query: { ...eventQuery, eventKey: "system:@not-registered" },
      };
      const badKeyResponse = await call(badEventKey, distinctGrant);
      expect(badKeyResponse.status).toBe(400);
      expect(await badKeyResponse.json()).toMatchObject({
        error: {
          code: "validation_failed",
          issues: [
            expect.objectContaining({
              path: "/query/eventKey",
              message: "Use one custom:<name> or system:<registered name> key.",
            }),
          ],
        },
      });
      const badMcpKey = await protocol(
        "query_scoped_explore",
        { request: badEventKey },
        oauth,
      );
      expect(Boolean(badMcpKey.error || badMcpKey.result?.isError)).toBe(true);
      expect(JSON.stringify(badMcpKey)).toContain("eventKey");
      expect(toolPayload(badMcpKey.result)).not.toHaveProperty("data");
      for (const mode of ["validate", "explain", "execute"]) {
        for (const invalidQuery of [
          { ...eventQuery, eventKey: "@purchase" },
          { ...eventQuery, eventKey: "system:@not-registered" },
          { ...eventQuery, eventKey: "custom:" },
          { ...eventQuery, eventKey: ["custom:@purchase", "system:@purchase"] },
          { ...eventQuery, eventKey: undefined },
          { ...eventQuery, comparison: { mode: "previous" } },
          { ...eventQuery, filter: 'event.key eq "custom:@purchase"' },
          { ...eventQuery, dimensions: ["event.payload"] },
        ]) {
          const request = { mode, subject: sites, query: invalidQuery };
          await denied(request, distinctGrant, 400, "validation_failed");
          await mcpError("query_scoped_explore", { request }, oauth);
        }
        const request = {
          mode,
          subject: { type: "sites", siteIds: ["s1", "foreign-site"] },
          query: eventQuery,
        };
        await denied(request, whole, 404, "resource_not_found");
        await mcpError(
          "query_scoped_explore",
          { request },
          oauth,
          "unavailable",
        );
        await denied(
          { mode, subject: team, query: eventQuery },
          noScope,
          403,
          "missing_scope",
        );
      }
      expect(factStatements()).toBe(eventBefore);
      for (const [eventKey, siteCount, setCount] of [
        ["custom:@purchase", 2, 4],
        ["system:@purchase", 1, 3],
        ["custom:custom:literal", 1, 1],
        ["custom:unknown-ordinary", 0, 0],
      ] as const) {
        const spec = {
          mode: "execute",
          subject: sites,
          query: { ...eventQuery, eventKey },
        };
        const before = factStatements();
        const actual = await read(spec, distinctGrant);
        expect(actual).toMatchObject({
          capability: namedEvent,
          eventKey,
          value: setCount,
        });
        expect(JSON.stringify(actual)).not.toContain("NOT_IN_COUNT_CONTENT");
        expect(await mcpRead(spec, oauth)).toEqual(actual);
        expect(factStatements() - before).toBe(4);
        expect(
          await read({ ...spec, subject: site }, distinctGrant),
        ).toMatchObject({ value: siteCount });
        expect(
          await mcpRead({ ...spec, subject: team }, oauth, "tenant"),
        ).toMatchObject({ value: setCount });
        expect(await read({ ...spec, subject: team }, empty)).toMatchObject({
          value: null,
        });
      }
      // A replay received on a different day still belongs to its occurred_at hour. Both repeated local 01:00 hours are separate UTC keys.
      for (const [sitePk, nameId, id, delta] of [
        [1, 1, "fold-early", -1],
        [1, 1, "fold-a", 0],
        [2, 2, "fold-b", hourMs],
        [1, 1, "fold-b2", hourMs + 600],
        [1, -1, "fold-system", 0],
        [3, 3, "fold-ungranted", 0],
        [1, 1, "fold-far", 3 * hourMs],
        [1, 1, "fold-exclusive", 4 * hourMs],
      ] as const) {
        const properties =
          nameId === -1
            ? JSON.stringify({ orderId: id, amountMinor: 100, currency: "USD" })
            : "{}";
        eventSeed.run(
          sitePk,
          id,
          nameId,
          fold + delta,
          fold + 5 * hourMs,
          "server",
          null,
          properties,
          nameId === -1 ? 4 : 1,
          Buffer.byteLength(properties),
        );
      }
      const eventHourQuery = {
        ...eventQuery,
        capability: "event.count_by_hour",
        timeRange: foldWindow,
      };
      db.exec(
        "INSERT INTO event_names(id,site_pk,name) VALUES (7100,1,'no-matches'),(7101,2000,'foreign-only-hour')",
      );
      const hbefore = factStatements();
      for (const mode of ["validate", "explain", "execute"] as const) {
        for (const key of ["custom:foreign-only-hour", "custom:unknown-hour"]) {
          const request = {
            mode,
            subject: sites,
            query: { ...eventHourQuery, eventKey: key },
          };
          const unknown = await denied(
            request,
            distinctGrant,
            400,
            "validation_failed",
          );
          expect(unknown).toMatchObject({
            error: {
              issues: expect.arrayContaining([
                expect.objectContaining({
                  path: "/query/eventKey",
                  code: "unknown_event_target",
                }),
              ]),
            },
          });
          await mcpError("query_scoped_explore", { request }, oauth);
        }
      }
      for (const mode of ["validate", "explain"] as const) {
        const request = { mode, subject: sites, query: eventHourQuery };
        expect(await read(request, distinctGrant)).toMatchObject({
          possibleBuckets: 4,
          ...(mode === "explain"
            ? { plannedFactStatements: 2 }
            : { valid: true }),
        });
        for (const query of [
          { ...eventHourQuery, eventKey: "system:@not-registered" },
          { ...eventHourQuery, dimensions: ["event.key"] },
          { ...eventHourQuery, page: { limit: 1 } },
          {
            ...eventHourQuery,
            timeRange: {
              ...foldWindow,
              from: new Date(fold + 1).toISOString(),
            },
          },
        ])
          await denied(
            { mode, subject: sites, query },
            distinctGrant,
            400,
            "validation_failed",
          );
        await denied(
          {
            mode,
            subject: sites,
            query: { ...eventHourQuery, timeRange: localHours(101) },
          },
          distinctGrant,
          422,
          "query_too_expensive",
        );
      }
      expect(factStatements()).toBe(hbefore);
      const sqlHour = db.prepare(
        "SELECT CAST((occurred_at-?1)/3600000 AS INTEGER) AS hour, COUNT(*) AS events FROM events WHERE site_pk IN (1,2) AND event_name_id IN (1,2) AND occurred_at>=?1 AND occurred_at<?2 GROUP BY hour ORDER BY hour",
      );
      const expectedHours = sqlHour.all(fold, fold + 4 * hourMs).map((r) => ({
        bucketStart: new Date(fold + Number(r.hour) * hourMs).toISOString(),
        bucketEndExclusive: new Date(
          fold + (Number(r.hour) + 1) * hourMs,
        ).toISOString(),
        utcOffsetSeconds: r.hour === 0 ? -4 * 3600 : -5 * 3600,
        events: r.events,
      }));
      expect(expectedHours.map((r) => r.events)).toEqual([1, 2, 1]);
      const hourRead = {
        mode: "execute",
        subject: sites,
        query: eventHourQuery,
      };
      const measured = await read(hourRead, distinctGrant);
      expect(measured).toMatchObject({
        capability: eventHourly,
        possibleBuckets: 4,
        rows: expectedHours,
      });
      expect(await mcpRead(hourRead, oauth)).toEqual(measured);
      expect(factStatements() - hbefore).toBe(4);
      expect(
        await read(
          {
            ...hourRead,
            query: { ...eventHourQuery, eventKey: "custom:no-matches" },
          },
          distinctGrant,
        ),
      ).toMatchObject({ rows: [] });
      const beforeEmptyHour = factStatements();
      expect(await read({ ...hourRead, subject: team }, empty)).toMatchObject({
        rows: null,
        possibleBuckets: 4,
      });
      await denied(
        {
          ...hourRead,
          subject: { type: "sites", siteIds: ["s1", "foreign-site"] },
        },
        whole,
        404,
        "resource_not_found",
      );
      expect(factStatements()).toBe(beforeEmptyHour);

      const eventRankQuery = {
        ...eventQuery,
        capability: "event.count_by_site",
      };
      const eventRank = {
        mode: "execute",
        subject: sites,
        query: eventRankQuery,
      };
      const eventRankBefore = factStatements();
      for (const mode of ["validate", "explain"] as const)
        for (const [subject, key, statements] of [
          [site, distinctGrant, 2],
          [sites, distinctGrant, 2],
          [set50Subject, exact50, 4],
          [team, exact50, 4],
        ] as const) {
          const request = { mode, subject, query: eventRankQuery };
          const result = await read(request, key);
          expect(result).toMatchObject({
            capability: eventRanking,
            eventKey: "custom:@purchase",
            ...(mode === "explain"
              ? { plannedFactStatements: statements }
              : { valid: true }),
          });
          expect(await mcpRead(request, key)).toEqual(result);
        }
      for (const mode of ["validate", "explain", "execute"]) {
        const request = { ...eventRank, mode };
        await denied(
          { ...request, subject: team },
          over50,
          422,
          "query_too_expensive",
        );
        await mcpError(
          "query_scoped_explore",
          { request: { ...request, subject: team } },
          over50,
          "query_too_expensive",
        );
        await denied(
          { ...request, subject: team },
          empty,
          400,
          "validation_failed",
        );
        await mcpError(
          "query_scoped_explore",
          { request: { ...request, subject: team } },
          empty,
          "invalid_input",
        );
        const mixed = {
          ...request,
          subject: { type: "sites", siteIds: ["s1", "foreign-site"] },
        };
        await denied(mixed, whole, 404, "resource_not_found");
        await mcpError(
          "query_scoped_explore",
          { request: mixed },
          oauth,
          "unavailable",
        );
        await denied(request, noScope, 403, "missing_scope");
        for (const extra of [
          { eventKey: undefined },
          { eventKey: "@purchase" },
          { eventKey: "system:@unregistered" },
          { dimensions: ["event.site"] },
          { property: "/orderId" },
          { page: { limit: 1 } },
          { comparison: true },
          { interval: "hour" },
        ]) {
          const invalidRequest = {
            ...request,
            query: { ...eventRankQuery, ...extra },
          };
          await denied(invalidRequest, distinctGrant, 400, "validation_failed");
          await mcpError(
            "query_scoped_explore",
            { request: invalidRequest },
            oauth,
          );
        }
      }
      expect(factStatements()).toBe(eventRankBefore);
      const customRank = [
        { siteId: "s1", events: 2 },
        { siteId: "s2", events: 2 },
      ];
      const systemRank = [
        { siteId: "s2", events: 2 },
        { siteId: "s1", events: 1 },
      ];
      for (const [eventKey, rows] of [
        ["custom:@purchase", customRank],
        ["system:@purchase", systemRank],
        ["custom:custom:literal", [{ siteId: "s1", events: 1 }]],
        ["custom:unknown-ordinary", []],
      ] as const) {
        const request = {
          ...eventRank,
          query: { ...eventRankQuery, eventKey },
        };
        const sqlBefore = factStatements();
        const result = await read(request, distinctGrant);
        expect(result).toEqual({
          mode: "execute",
          capability: eventRanking,
          eventKey,
          subjectType: "sites",
          timeRange: {
            from: eventRange.from,
            to: eventRange.to,
            timeZone: "UTC",
          },
          rows,
        });
        expect(await mcpRead(request, oauth)).toEqual(result);
        expect(factStatements() - sqlBefore).toBe(4);
        expect(JSON.stringify(result)).not.toMatch(
          /display name|fixture.example.test|NOT_IN_COUNT_CONTENT|foreign-site/,
        );
      }
      db.prepare("UPDATE sites SET name=? WHERE id='s2'").run(
        "renamed Event site",
      );
      expect(await mcpRead(eventRank, oauth)).toMatchObject({
        rows: customRank,
      });
      expect(
        await read(
          { ...eventRank, subject: { type: "site", siteId: "s1" } },
          distinctGrant,
        ),
      ).toMatchObject({
        rows: customRank.slice(0, 1),
      });
      const newEventName = db.prepare(
        "INSERT INTO event_names(id,site_pk,name) VALUES(?,?,'rank-complete')",
      );
      for (let i = 1; i <= 50; i++) {
        newEventName.run(100 + i, i);
        eventSeed.run(
          i,
          "identical-local-id",
          100 + i,
          eventFrom + 1,
          eventFrom + 1,
          "server",
          null,
          "{}",
          1,
          2,
        );
      }
      const allEventRanks = factStatements();
      const named50 = await mcpRead(
        {
          ...eventRank,
          subject: team,
          query: { ...eventRankQuery, eventKey: "custom:rank-complete" },
        },
        exact50,
      );
      expect(named50).toMatchObject({
        capability: eventRanking,
        rows: [...set50].sort().map((siteId) => ({ siteId, events: 1 })),
      });
      expect(
        Object.hasOwn(named50, "cursor") ||
          Object.hasOwn(named50, "pagination"),
      ).toBe(false);
      expect(factStatements() - allEventRanks).toBe(4);

      const s1All = await call(
        {
          timeRange: eventRange,
          source: "event",
          grain: "event",
          measures: [{ id: "n", operation: "count", entity: "event" }],
          dimensions: [],
        },
        whole,
        "https://app.test/api/v1/sites/s1/analytics/explore",
      );
      expect(s1All.status).toBe(200);
      expect(
        AnalyticsExploreResponseSchema.parse(await s1All.json()),
      ).toMatchObject({
        data: { rows: [{ measures: { n: 41 } }] },
        meta: { source: "rollup" },
      });

      const beforeRejected = factStatements();
      for (const mode of ["validate", "explain", "execute"]) {
        await mcpError(
          "query_scoped_explore",
          {
            request: {
              mode,
              subject: { type: "sites", siteIds: ["s1", "foreign-site"] },
              query,
            },
          },
          oauth,
          "unavailable",
        );
        await mcpError(
          "query_scoped_explore",
          {
            request: {
              mode,
              subject: { type: "sites", siteIds: ["s1", "s3"] },
              query,
            },
          },
          oauth,
          "unavailable",
        );
        await mcpError(
          "query_scoped_explore",
          {
            request: { mode, subject: team, query },
            teamId: "tenant",
          },
          emptyOAuth,
          "unavailable",
        );
        await mcpError(
          "query_scoped_explore",
          {
            request: { mode, subject: sites, query },
            teamId: "foreign",
          },
          whole,
          "unavailable",
        );
        await mcpError(
          "query_scoped_explore",
          {
            request: {
              mode,
              subject: sites,
              query: { ...query, filter: 'event.key eq "noise"' },
            },
          },
          oauth,
        );
      }
      await mcpError(
        "query_scoped_explore",
        { request: { mode: "execute", subject: team, query } },
        oauth,
        "unavailable",
      );
      await mcpError(
        "discover",
        {
          type: "capability",
          scopedExplore: { subject: team, teamId: "tenant" },
        },
        emptyOAuth,
        "unavailable",
      );
      await mcpError(
        "discover",
        {
          type: "resource",
          scopedExplore: { subject: team, teamId: "tenant" },
        },
        whole,
        "invalid_input",
      );
      await mcpError(
        "query_scoped_explore",
        { request: { mode: "execute", subject: team, query }, teamId: "empty" },
        emptyTeamOAuth,
        "unavailable",
      );
      await mcpError(
        "query_batch",
        {
          queries: [{ id: "x", type: "scoped_explore", subject: sites, query }],
        },
        oauth,
      );
      expect(factStatements()).toBe(beforeRejected);

      // Keep the same bearer and change the live grant, then prove both new
      // discovery and compute use its current set instead of a previous plan.
      db.exec(
        "DELETE FROM oauth_grant_sites WHERE grant_id='selected' AND site_id='s2'",
      );
      await mcpError(
        "discover",
        { type: "capability", scopedExplore: { subject: sites } },
        oauth,
        "unavailable",
      );
      await mcpError(
        "query_scoped_explore",
        { request: { mode: "execute", subject: sites, query } },
        oauth,
        "unavailable",
      );
      expect(factStatements()).toBe(beforeRejected);
      expect(
        await mcpRead(
          { mode: "execute", subject: team, query },
          oauth,
          "tenant",
        ),
      ).toMatchObject({ value: 1 });
      expect(factStatements() - beforeRejected).toBe(2);
      const beforeRankRecheck = factStatements();
      await mcpError(
        "query_scoped_explore",
        { request: oauthRank },
        oauth,
        "unavailable",
      );
      expect(factStatements()).toBe(beforeRankRecheck);
      expect(
        await mcpRead({ ...oauthRank, subject: team }, oauth, "tenant"),
      ).toMatchObject({
        rows: [{ siteId: "s1", views: 2 }],
      });
      const beforeHourRecheck = factStatements();
      await mcpError(
        "query_scoped_explore",
        { request: foldRequest },
        oauth,
        "unavailable",
      );
      expect(factStatements()).toBe(beforeHourRecheck);
      expect(
        await mcpRead({ ...foldRequest, subject: team }, oauth, "tenant"),
      ).toMatchObject({
        rows: expectedFold.map((bucket, index) => ({
          ...bucket,
          views: index === 0 ? 2 : 1,
        })),
      });
      const eventRankRecheck = factStatements();
      await mcpError(
        "query_scoped_explore",
        { request: eventRank },
        oauth,
        "unavailable",
      );
      expect(factStatements()).toBe(eventRankRecheck);
      expect(
        await mcpRead({ ...eventRank, subject: team }, oauth, "tenant"),
      ).toMatchObject({
        rows: [{ siteId: "s1", events: 2 }],
      });
      const beforeEventRecheck = factStatements();
      await mcpError(
        "query_scoped_explore",
        { request: { mode: "execute", subject: sites, query: eventQuery } },
        oauth,
        "unavailable",
      );
      expect(factStatements()).toBe(beforeEventRecheck);
      expect(
        await mcpRead(
          { mode: "execute", subject: team, query: eventQuery },
          oauth,
          "tenant",
        ),
      ).toMatchObject({ value: 2 });

      // Exact named-event cap: 47 sites per shard, at most 12 shards.
      db.exec(`WITH RECURSIVE sites_to_add(n) AS (VALUES (100) UNION ALL SELECT n+1 FROM sites_to_add WHERE n<564)
        INSERT INTO sites(id,team_id,name,domain) SELECT 's'||n,'tenant','Same name','n'||n||'.example.test' FROM sites_to_add;`);
      const namedLimit = factStatements();
      expect(
        await read(
          { mode: "explain", subject: team, query: eventQuery },
          whole,
        ),
      ).toMatchObject({
        plannedFactStatements: 24,
      });
      expect(factStatements()).toBe(namedLimit);
      expect(
        await mcpRead(
          { mode: "execute", subject: team, query: eventQuery },
          whole,
        ),
      ).toMatchObject({
        value: 5,
      });
      expect(factStatements() - namedLimit).toBe(24);
      db.exec(
        "INSERT INTO sites(id,team_id,name,domain) VALUES ('s565','tenant','Same name','n565.example.test')",
      );
      const namedOver = factStatements();
      for (const mode of ["validate", "explain", "execute"]) {
        const request = { mode, subject: team, query: eventQuery };
        await denied(request, whole, 422, "query_too_expensive");
        await mcpError(
          "query_scoped_explore",
          { request },
          whole,
          "query_too_expensive",
        );
      }
      expect(factStatements()).toBe(namedOver);
      db.prepare(
        `WITH RECURSIVE bulk(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM bulk WHERE n<50000)
        INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,node_count,payload_bytes)
        SELECT 2,'event-volume-'||n,2,?1,?1,'server',1,2 FROM bulk`,
      ).run(eventFrom);
      const namedRows = factStatements();
      expect(
        await mcpRead(
          { mode: "validate", subject: sites, query: eventQuery },
          distinctGrant,
        ),
      ).toMatchObject({ valid: true });
      expect(factStatements()).toBe(namedRows);
      const namedBulk = { mode: "execute", subject: sites, query: eventQuery };
      await denied(namedBulk, distinctGrant, 422, "query_too_expensive");
      // Each refusal counts once more, to tell the size.
      expect(factStatements() - namedRows).toBe(2);
      await mcpError(
        "query_scoped_explore",
        { request: namedBulk },
        distinctGrant,
        "query_too_expensive",
      );
      expect(factStatements() - namedRows).toBe(4);
      await denied(eventRank, distinctGrant, 422, "query_too_expensive");
      expect(factStatements() - namedRows).toBe(6);
      await mcpError(
        "query_scoped_explore",
        { request: eventRank },
        distinctGrant,
        "query_too_expensive",
      );
      expect(factStatements() - namedRows).toBe(8);

      // More than the existing Visit statement cap must reject before any facts.
      db.exec(`WITH RECURSIVE sites_to_add(n) AS (VALUES (566) UNION ALL SELECT n+1 FROM sites_to_add WHERE n<1176)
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
      const beforeHourPhysical = factStatements();
      expect(
        await read({ mode: "explain", subject: team, query: hourQuery }, whole),
      ).toMatchObject({
        possibleBuckets: 4,
        plannedFactStatements: 24,
      });
      expect(factStatements()).toBe(beforeHourPhysical);
      expect(
        await mcpRead({ ...foldRequest, subject: team }, whole),
      ).toMatchObject({
        possibleBuckets: 4,
        rows: [
          ...expectedFold.slice(0, 2),
          {
            bucketStart: "2026-11-01T07:00:00.000Z",
            bucketEndExclusive: "2026-11-01T08:00:00.000Z",
            utcOffsetSeconds: -18000,
            views: 1,
          },
          expectedFold[2],
        ],
      });
      expect(factStatements() - beforeHourPhysical).toBe(24);
      db.exec(
        "INSERT INTO sites(id,team_id,name,domain) VALUES ('s1177','tenant','Same name','n1177.example.test')",
      );
      const beforeOver = factStatements();
      for (const { id } of visitCapabilities)
        for (const mode of ["validate", "explain", "execute"]) {
          const request = {
            mode,
            subject: team,
            query: { ...query, capability: id },
          };
          await denied(request, whole, 422, "query_too_expensive");
          await mcpError(
            "query_scoped_explore",
            { request },
            whole,
            "query_too_expensive",
          );
        }
      for (const mode of ["validate", "explain", "execute"]) {
        const request = { mode, subject: team, query: hourQuery };
        await denied(request, whole, 422, "query_too_expensive");
        await mcpError(
          "query_scoped_explore",
          { request },
          whole,
          "query_too_expensive",
        );
      }
      expect(factStatements()).toBe(beforeOver);
      seedDensePageBudget(db, from, 50_000);
      for (const { id } of visitCapabilities) {
        const beforeRows = factStatements();
        const bounded = { ...query, capability: id };
        expect(
          await read(
            { mode: "validate", subject: team, query: bounded },
            restricted,
          ),
        ).toMatchObject({ valid: true });
        expect(factStatements()).toBe(beforeRows);
        const execute = { mode: "execute", subject: team, query: bounded };
        await denied(execute, restricted, 422, "query_too_expensive");
        // Each refusal counts once more, to tell the size.
        expect(factStatements() - beforeRows).toBe(2);
        await mcpError(
          "query_scoped_explore",
          { request: execute },
          restricted,
          "query_too_expensive",
        );
        expect(factStatements() - beforeRows).toBe(4);
      }
      const denseRank = {
        mode: "execute",
        subject: sites,
        query: { ...rankQuery, timeRange: inputRange },
      };
      const beforeDenseRank = factStatements();
      const visitsOverLimit =
        /^The query has 50,00\d visits to read; the limit is 50,000\.$/u;
      expect(
        await denied(denseRank, distinctGrant, 422, "query_too_expensive"),
      ).toMatchObject({
        error: {
          issues: [
            {
              path: "/query/timeRange",
              message: expect.stringMatching(
                /^The query has 50,00\d visits to read; .* Fewer sites help too\.$/u,
              ),
            },
          ],
        },
      });
      expect(factStatements() - beforeDenseRank).toBe(2);
      expect(
        toolPayload(
          (
            await mcpError(
              "query_scoped_explore",
              { request: denseRank },
              distinctGrant,
              "query_too_expensive",
            )
          ).result,
        ),
      ).toMatchObject({
        message: expect.stringMatching(visitsOverLimit),
        recovery: expect.stringMatching(/Fewer sites help too\.$/u),
      });
      expect(factStatements() - beforeDenseRank).toBe(4);
      const denseHourBefore = factStatements();
      const denseHour = {
        mode: "execute",
        subject: sites,
        query: {
          ...hourQuery,
          timeRange: {
            ...inputRange,
            to: new Date(from + hourMs).toISOString(),
          },
        },
      };
      await denied(denseHour, distinctGrant, 422, "query_too_expensive");
      expect(factStatements() - denseHourBefore).toBe(2);
      await mcpError(
        "query_scoped_explore",
        { request: denseHour },
        distinctGrant,
        "query_too_expensive",
      );
      expect(factStatements() - denseHourBefore).toBe(4);
      expect(
        Math.max(...trace.bindings.map((binding) => binding.length)),
      ).toBeLessThanOrEqual(100);
    } finally {
      db.close();
    }
  }, 30_000);

  it("measures one Page/Event visitor intersection over real REST and MCP without implying event order", async () => {
    const db = new DatabaseSync(":memory:");
    const initial = Date.parse("2026-12-13T12:00:00Z");
    const from = initial + 86_400_000,
      to = from + 60_000;
    try {
      const {
        seed,
        env,
        whole,
        empty,
        restricted,
        noScope,
        sites,
        team,
        read,
        call,
        denied,
        inputRange,
        factStatements,
      } = await seedSubjectTransport(db, initial, initial + 60_000);
      const { tokenFor, payload, mcpRead, mcpError } = subjectMcpTransport(
        db,
        env,
        whole,
      );
      const oauth = tokenFor("conversion-sites", [
        ["s1", "tenant"],
        ["s2", "tenant"],
      ]);
      const query = {
        capability: "visitor.page_event_conversion",
        eventKey: "custom:@purchase",
        timeRange: {
          ...inputRange,
          from: new Date(from).toISOString(),
          to: new Date(to).toISOString(),
        },
      };
      // Denominator: s1/A, s1/B, s2/A, s2/Z, including duplicate pages for s1/A.
      for (const [pk, siteId, id, visitor] of [
        [1, "s1", "s1a", "A"],
        [1, "s1", "s1a-repeat", "A"],
        [1, "s1", "s1b", "B"],
        [2, "s2", "s2a", "A"],
        [2, "s2", "s2z", "Z"],
        [2000, "foreign-site", "outside", "A"],
      ] as const)
        seed.run(pk, siteId, id, "session", visitor, from + 50, from + 50);
      db.exec(`INSERT OR IGNORE INTO event_names(id,site_pk,name) VALUES(-1,NULL,'@purchase');
        INSERT INTO event_names(id,site_pk,name) VALUES(1,1,'@purchase'),(2,2,'@purchase'),(3,2000,'@purchase');`);
      const insert =
        db.prepare(`INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,visitor_id,properties_json,node_count,payload_bytes)
        VALUES(?,?,?,?,?,'server',?,?,?,1,?)`);
      for (const [pk, id, target, dt, link, visitor] of [
        [1, "a-early", 1, 0, null, "A"],
        [1, "a-repeat", 1, 1, null, "A"],
        [1, "anonymous", 1, 2, null, null],
        [1, "linked", 1, 3, "s1a", null],
        [2, "wrong-local", 2, 4, null, "B"],
        [2, "foreign-link", 2, 5, "s1a", null],
        [2, "system", -1, 6, null, "A"],
        [1, "after", 1, 60_000, null, "B"],
        [2000, "foreign", 3, 1, null, "A"],
        [2, "later-event-only", 2, 80_000, null, "A"],
      ] as const) {
        const props =
          target < 0
            ? JSON.stringify({
                orderId: "one",
                amountMinor: 10,
                currency: "USD",
              })
            : "{}";
        insert.run(
          pk,
          id,
          target,
          from + dt,
          from + dt,
          link,
          visitor,
          props,
          Buffer.byteLength(props),
        );
      }
      // Only one accessible site has registered this custom name, with no facts in this period.
      db.exec(
        "INSERT INTO event_names(id,site_pk,name) VALUES(4,2,'not-seen'),(5,2000,'external-only')",
      );
      const before = factStatements();
      const discovery = await read({ mode: "discover", subject: sites });
      expect(discovery.mode).toBe("discover");
      if (discovery.mode !== "discover") throw new Error("Expected discovery");
      expect(discovery.capabilities).toContainEqual(pageEventConversion);
      expect(
        await payload(
          "discover",
          { type: "capability", scopedExplore: { subject: sites } },
          oauth,
        ),
      ).toEqual({
        items: discovery.capabilities.map((capability) => ({
          ...capability,
          subjectType: "sites",
          operation: "query_scoped_explore",
          requiredScopes: ["analytics:read"],
          help: { topic: "query_scoped_explore", detail: "schema" },
        })),
        cursor: null,
        hasMore: false,
      });
      for (const mode of ["validate", "explain"] as const) {
        const request = { mode, subject: sites, query };
        const response = await read(request);
        expect(await mcpRead(request, oauth)).toEqual(response);
        if (response.mode === "explain")
          expect(response.plannedFactStatements).toBeGreaterThan(0);
        else
          expect(response).toMatchObject({
            mode: "validate",
            valid: true,
            capability: pageEventConversion,
            eventKey: query.eventKey,
          });
      }
      const forbidden = {
        mode: "execute",
        subject: { type: "sites", siteIds: ["s1", "foreign-site"] },
        query,
      };
      await denied(forbidden, restricted, 404, "resource_not_found");
      await mcpError(
        "query_scoped_explore",
        { request: forbidden },
        oauth,
        "unavailable",
      );
      await denied(
        { mode: "execute", subject: sites, query },
        noScope,
        403,
        "missing_scope",
      );
      for (const delta of [
        { eventKey: "@purchase" },
        { eventKey: "system:@unregistered" },
        { eventTargets: ["custom:@purchase"] },
        {
          pageObservations: { field: "page.path", operator: "eq", value: "/" },
        },
      ]) {
        const bad = {
          mode: "validate",
          subject: sites,
          query: { ...query, ...delta },
        };
        expect((await call(bad)).status).toBe(400);
        await mcpError("query_scoped_explore", { request: bad }, oauth);
      }
      for (const mode of ["validate", "explain", "execute"] as const)
        for (const name of ["never-defined", "external-only"]) {
          const invalid = {
            mode,
            subject: sites,
            query: { ...query, eventKey: "custom:" + name },
          };
          const response = await call(invalid);
          expect(response.status).toBe(400);
          expect(await response.json()).toMatchObject({
            error: {
              code: "validation_failed",
              issues: expect.arrayContaining([
                expect.objectContaining({
                  path: "/query/eventKey",
                  code: "unknown_event_target",
                }),
              ]),
            },
          });
          await mcpError("query_scoped_explore", { request: invalid }, oauth);
        }
      expect(factStatements()).toBe(before);

      for (const [eventKey, E, D, N, rate] of [
        ["custom:@purchase", 6, 4, 1, 0.25],
        ["system:@purchase", 1, 4, 1, 0.25],
        ["custom:not-seen", 0, 4, 0, 0],
      ] as const) {
        const request = {
          mode: "execute",
          subject: sites,
          query: { ...query, eventKey },
        };
        const response = await read(request);
        expect(response).toMatchObject({
          status: "observed",
          eventKey,
          eventCount: E,
          observedPageVisitors: D,
          convertedPageVisitors: N,
          conversionRate: rate,
          countsPrecision: "exact",
          ratePrecision: "exact",
        });
        expect(await mcpRead(request, oauth)).toEqual(response);
        expect(JSON.stringify(response)).not.toMatch(
          /foreign-link|s1a|amountMinor|visitor_id/,
        );
      }
      const later = {
        ...query,
        timeRange: {
          ...query.timeRange,
          from: new Date(to + 1).toISOString(),
          to: new Date(to + 30_000).toISOString(),
        },
      };
      // A fifth site-local page visitor changes the same observed intersection from 1/4 to 1/5.
      seed.run(
        2,
        "s2",
        "rounding-only",
        "session",
        "rounding-only",
        from + 50,
        from + 50,
      );
      const roundedRequest = { mode: "execute", subject: sites, query };
      const rounded = await read(roundedRequest);
      expect(rounded).toMatchObject({
        eventCount: 6,
        observedPageVisitors: 5,
        convertedPageVisitors: 1,
        conversionRate: 1 / 5,
        countsPrecision: "exact",
        ratePrecision: "binary64",
      });
      expect(await mcpRead(roundedRequest, oauth)).toEqual(rounded);
      const eventOnly = { mode: "execute", subject: sites, query: later };
      const noPage = await read(eventOnly);
      expect(noPage).toMatchObject({
        status: "observed",
        countsPrecision: "exact",
        ratePrecision: "not-applicable",
        eventCount: 1,
        observedPageVisitors: 0,
        convertedPageVisitors: 0,
        conversionRate: null,
      });
      expect(await mcpRead(eventOnly, oauth)).toEqual(noPage);
      const cost = factStatements();
      expect(
        await read({ mode: "execute", subject: team, query }, empty),
      ).toMatchObject({
        status: "empty-subject",
        countsPrecision: "exact",
        ratePrecision: "not-applicable",
        eventCount: 0,
        observedPageVisitors: 0,
        convertedPageVisitors: 0,
        conversionRate: null,
      });
      expect(factStatements()).toBe(cost);
    } finally {
      db.close();
    }
  });

  it("checks session and visitor histogram evidence, scope and page budgets over real REST and MCP", async () => {
    const db = new DatabaseSync(":memory:");
    const from = Date.parse("2026-12-13T12:00:00Z");
    try {
      const {
        seed,
        trace,
        env,
        keyFor,
        whole,
        empty,
        inputRange,
        read,
        factStatements,
        query,
        sites,
        team,
        denied,
      } = await seedSubjectTransport(db, from, from + 60_000);
      const { tokenFor, mcpRead, mcpError } = subjectMcpTransport(
        db,
        env,
        whole,
      );
      const emptyOAuth = tokenFor("empty-sites", []);
      const distinctGrant = await keyFor("distinct-restricted", "tenant", [
        "s1",
        "s2",
      ]);
      // This case owns its SQLite database. Start with the same 1,177
      // authorized sites (99 with site identities) and the same 20,000 dense
      // s2 observations as the scalar budget fixture, without running it.
      db.exec(`WITH RECURSIVE ids(n) AS (VALUES(100) UNION ALL SELECT n+1 FROM ids WHERE n<1177)
        INSERT INTO sites(id,team_id,name,domain)
        SELECT 's'||n,'tenant','Same name','n'||n||'.example.test' FROM ids;`);
      seedDensePageBudget(db, from, 20_000);

      // Independent oracle in a disjoint window. Same Session keys on sites
      // 1, 2 and 99 have depths 1, 2, 6; merge buckets, not their identities.
      const histFrom = Date.parse("2026-12-15T05:00:00Z");
      const histTo = histFrom + 86_400_000;
      const histRange = {
        ...inputRange,
        from: new Date(histFrom).toISOString(),
        to: new Date(histTo).toISOString(),
      };
      const hist = {
        capability: "session.observed_views_histogram",
        timeRange: histRange,
      };
      for (const [sitePk, siteId, session, views] of [
        [1, "s1", "hist-private-same", 1],
        [1, "s1", "hist-private-three", 3],
        [1, "s1", "hist-private-two", 2],
        [1, "s1", "hist-private-five", 5],
        [1, "s1", "hist-private-six", 6],
        [2, "s2", "hist-private-same", 2],
        [99, "s99", "hist-private-same", 6],
        [2000, "foreign-site", "hist-private-foreign", 6],
        [1, "s1", "  \t\u00a0", 6],
      ] as const)
        for (let i = 0; i < views; i++)
          seed.run(
            sitePk,
            siteId,
            "h-" + siteId + "-" + session + "-" + i,
            session,
            "hist-visitor",
            histFrom + i,
            histFrom + i,
          );
      seed.run(
        1,
        "s1",
        "hist-left",
        "hist-private-same",
        "hist-visitor",
        histFrom - 1,
        histFrom + 100,
      );
      seed.run(
        1,
        "s1",
        "hist-exclusive",
        "hist-private-same",
        "hist-visitor",
        histTo,
        histTo,
      );

      const histBefore = factStatements();
      for (const mode of ["validate", "explain"] as const) {
        const request = { mode, subject: sites, query: hist };
        const typed = await read(request, distinctGrant);
        expect(typed).toMatchObject({
          mode,
          capability: observedSessionDepth,
          ...(mode === "validate"
            ? { valid: true }
            : { plannedFactStatements: 1 }),
        });
        expect(await mcpRead(request, distinctGrant)).toEqual(typed);
      }
      expect(factStatements()).toBe(histBefore);
      const histRequest = { mode: "execute", subject: sites, query: hist };
      const both = await read(histRequest, distinctGrant);
      expect(both).toMatchObject({
        capability: observedSessionDepth,
        status: "observed",
        observedSessionCount: 6,
        buckets: { one: 1, two: 2, threeToFive: 2, sixPlus: 1 },
      });
      expect(JSON.stringify(both)).not.toMatch(
        /hist-private|session_id|site_pk|candidate_pages/,
      );
      expect(await mcpRead(histRequest, distinctGrant)).toEqual(both);
      expect(factStatements() - histBefore).toBe(2);
      const numericStatement = trace.preparedSql
        .filter((sql) => sql.includes('"threeToFive"'))
        .at(-1);
      expect(numericStatement).toBeDefined();
      expect(
        db
          .prepare(numericStatement!)
          .columns()
          .map((column) => column.name)
          .sort(),
      ).toEqual(["candidate_pages", "one", "sixPlus", "threeToFive", "two"]);
      expect(
        await read(
          { ...histRequest, subject: { type: "site", siteId: "s2" } },
          distinctGrant,
        ),
      ).toMatchObject({
        status: "observed",
        observedSessionCount: 1,
        buckets: { one: 0, two: 1, threeToFive: 0, sixPlus: 0 },
      });
      expect(
        await read(
          { ...histRequest, subject: { type: "sites", siteIds: set50 } },
          whole,
        ),
      ).toMatchObject({
        status: "observed",
        observedSessionCount: 6,
      });

      const shardBefore = factStatements();
      const explainAll = await read(
        { ...histRequest, mode: "explain", subject: team },
        whole,
      );
      expect(explainAll.mode).toBe("explain");
      if (explainAll.mode !== "explain")
        throw new Error("Histogram explain shape");
      expect(explainAll.plannedFactStatements).toBeGreaterThan(1);
      expect(explainAll.plannedFactStatements).toBeLessThanOrEqual(24);
      expect(factStatements()).toBe(shardBefore);
      expect(
        await mcpRead({ ...histRequest, subject: team }, whole),
      ).toMatchObject({
        status: "observed",
        observedSessionCount: 7,
        buckets: { one: 1, two: 2, threeToFive: 2, sixPlus: 2 },
      });
      expect(factStatements() - shardBefore).toBe(
        explainAll.plannedFactStatements,
      );
      expect(
        await read({ ...histRequest, subject: team }, empty),
      ).toMatchObject({
        status: "empty",
        reason: "empty_subject",
        observedSessionCount: 0,
        buckets: null,
      });
      expect(
        await mcpRead(
          {
            ...histRequest,
            query: {
              ...hist,
              timeRange: {
                ...histRange,
                from: new Date(histTo + 1).toISOString(),
                to: new Date(histTo + 1001).toISOString(),
              },
            },
          },
          distinctGrant,
        ),
      ).toMatchObject({
        status: "empty",
        reason: "no_observed_sessions",
        observedSessionCount: 0,
        buckets: null,
      });

      const deniedHistBefore = factStatements();
      const foreignHistogram = {
        ...histRequest,
        subject: { type: "sites", siteIds: ["s1", "foreign-site"] },
      };
      const extraFilter = { ...histRequest, query: { ...hist, filters: {} } };
      const longHistogram = {
        ...histRequest,
        query: {
          ...hist,
          timeRange: { ...histRange, from: "2025-01-01T00:00:00Z" },
        },
      };
      for (const mode of ["validate", "explain", "execute"] as const) {
        await denied(
          { ...foreignHistogram, mode },
          whole,
          404,
          "resource_not_found",
        );
        await mcpError(
          "query_scoped_explore",
          { request: { ...foreignHistogram, mode } },
          whole,
          "unavailable",
        );
        await denied({ ...extraFilter, mode }, whole, 400, "validation_failed");
        await denied(
          { ...longHistogram, mode },
          whole,
          422,
          "query_too_expensive",
        );
        await mcpError(
          "query_scoped_explore",
          { request: { ...longHistogram, mode } },
          whole,
          "query_too_expensive",
        );
      }
      await mcpError(
        "query_scoped_explore",
        { request: histRequest },
        emptyOAuth,
        "unavailable",
      );
      expect(factStatements()).toBe(deniedHistBefore);
      // Blank memberships do not contribute a band, but still consume the
      // physical Page budget; make this Execute proof independent of counts.
      db.exec(
        "UPDATE visits SET session_id='' WHERE site_pk=2 AND visit_id LIKE 'extra-%'",
      );
      const denseHistogram = {
        ...histRequest,
        query: { ...hist, timeRange: inputRange },
      };
      await denied(denseHistogram, distinctGrant, 422, "query_too_expensive");
      await mcpError(
        "query_scoped_explore",
        { request: denseHistogram },
        distinctGrant,
        "query_too_expensive",
      );
      expect(factStatements() - deniedHistBefore).toBe(2);

      db.exec(`
        WITH RECURSIVE ids(n) AS (VALUES(1178) UNION ALL SELECT n+1 FROM ids WHERE n<1968)
        INSERT INTO sites(id,team_id,name,domain)
        SELECT 's'||n,'tenant','Same name','n'||n||'.example.test' FROM ids;
      `);
      const beforeMaxHistogram = factStatements();
      expect(
        await read({ ...histRequest, mode: "explain", subject: team }, whole),
      ).toMatchObject({
        plannedFactStatements: 24,
      });
      expect(factStatements()).toBe(beforeMaxHistogram);
      expect(
        await mcpRead({ ...histRequest, subject: team }, whole),
      ).toMatchObject({
        observedSessionCount: 7,
        buckets: { one: 1, two: 2, threeToFive: 2, sixPlus: 2 },
      });
      expect(factStatements() - beforeMaxHistogram).toBe(24);
      db.exec(
        "INSERT INTO sites(id,team_id,name,domain) VALUES ('s1969','tenant','Same name','n1969.example.test')",
      );
      const beforeHugeHistogram = factStatements();
      for (const mode of ["validate", "explain", "execute"] as const) {
        const request = { ...histRequest, mode, subject: team };
        await denied(request, whole, 422, "query_too_expensive");
        await mcpError(
          "query_scoped_explore",
          { request },
          whole,
          "query_too_expensive",
        );
      }
      expect(factStatements()).toBe(beforeHugeHistogram);
      expect(
        Math.max(...trace.bindings.map((bindings) => bindings.length)),
      ).toBeLessThanOrEqual(100);

      const visitorFrom = Date.parse("2026-12-17T00:00:00Z");
      const visitorTo = visitorFrom + 86_400_000;
      const visitorRange = {
        ...inputRange,
        from: new Date(visitorFrom).toISOString(),
        to: new Date(visitorTo).toISOString(),
      };
      const visitorHistogram = {
        capability: "visitor.observed_sessions_histogram",
        timeRange: visitorRange,
      };
      const visitorRequest = {
        mode: "execute",
        subject: sites,
        query: visitorHistogram,
      };
      for (const [sitePk, siteId, visitor, sessions] of [
        [1, "s1", "private-shared-visitor", ["pA", "pA", "pB", " \t\u00a0"]],
        [1, "s1", "private-visitor-no-session", ["", " \t\u00a0"]],
        [1, "s1", "private-visitor-one-session", ["pA", "pA"]],
        [1, "s1", "private-visitor-three-sessions", ["pA", "pB", "pC"]],
        [1, "s1", "private-visitor-four-sessions", ["pA", "pB", "pC", "pD"]],
        [1, "s1", " \t\u00a0", ["no-visitor-membership"]],
        [2, "s2", "private-shared-visitor", ["", ""]],
        [99, "s99", "private-shared-visitor", ["pA"]],
        [2000, "foreign-site", "private-foreign-visitor", ["foreign-session"]],
      ] as const) {
        sessions.forEach((session, index) =>
          seed.run(
            sitePk,
            siteId,
            "visitor-hist-" + siteId + "-" + visitor + "-" + index,
            session,
            visitor,
            visitorFrom + index,
            visitorFrom + index,
          ),
        );
      }
      seed.run(
        1,
        "s1",
        "visitor-before",
        "not-in-range-1",
        "private-shared-visitor",
        visitorFrom - 1,
        visitorFrom + 200,
      );
      seed.run(
        1,
        "s1",
        "visitor-exclusive",
        "not-in-range-2",
        "private-shared-visitor",
        visitorTo,
        visitorTo,
      );
      const visitorOauth = tokenFor("visitor-depth", [
        ["s1", "tenant"],
        ["s2", "tenant"],
      ]);
      const beforeVisitorDescribe = factStatements();
      for (const mode of ["validate", "explain"] as const) {
        const request = { ...visitorRequest, mode };
        const result = await read(request, distinctGrant);
        expect(result).toMatchObject({
          mode,
          capability: observedVisitorSessions,
          ...(mode === "validate"
            ? { valid: true }
            : { plannedFactStatements: 1 }),
        });
        expect(await mcpRead(request, visitorOauth)).toEqual(result);
      }
      expect(factStatements()).toBe(beforeVisitorDescribe);

      const visitorBoth = await read(visitorRequest, distinctGrant);
      expect(visitorBoth).toMatchObject({
        capability: observedVisitorSessions,
        status: "observed",
        observedVisitorCount: 6,
        buckets: { zero: 2, one: 1, two: 1, threePlus: 2 },
      });
      expect(await mcpRead(visitorRequest, visitorOauth)).toEqual(visitorBoth);
      expect(JSON.stringify(visitorBoth)).not.toMatch(
        /private-(?:shared|visitor|foreign)|session_id|visitor_id|site_pk|candidate_pages/,
      );
      expect(factStatements() - beforeVisitorDescribe).toBe(2);
      const visitorStatement = trace.preparedSql
        .filter((sql) => sql.includes('"threePlus"'))
        .at(-1);
      expect(visitorStatement).toBeDefined();
      expect(
        db
          .prepare(visitorStatement!)
          .columns()
          .map((column) => column.name)
          .sort(),
      ).toEqual(["candidate_pages", "one", "threePlus", "two", "zero"]);

      expect(
        await read(
          { ...visitorRequest, subject: { type: "site", siteId: "s2" } },
          distinctGrant,
        ),
      ).toMatchObject({
        status: "observed",
        observedVisitorCount: 1,
        buckets: { zero: 1, one: 0, two: 0, threePlus: 0 },
      });
      expect(
        await read(
          { ...visitorRequest, subject: { type: "sites", siteIds: set50 } },
          whole,
        ),
      ).toMatchObject({
        status: "observed",
        observedVisitorCount: 6,
      });
      expect(
        await read({ ...visitorRequest, subject: team }, empty),
      ).toMatchObject({
        status: "empty",
        reason: "empty_subject",
        observedVisitorCount: 0,
        buckets: null,
      });
      expect(
        await mcpRead(
          {
            ...visitorRequest,
            query: {
              ...visitorHistogram,
              timeRange: {
                ...visitorRange,
                from: new Date(visitorTo + 1).toISOString(),
                to: new Date(visitorTo + 1001).toISOString(),
              },
            },
          },
          distinctGrant,
        ),
      ).toMatchObject({
        status: "empty",
        reason: "no_observed_visitors",
        observedVisitorCount: 0,
        buckets: null,
      });

      const beforeVisitorDenied = factStatements();
      db.prepare(
        "DELETE FROM oauth_grant_sites WHERE grant_id='visitor-depth' AND site_id='s2'",
      ).run();
      await mcpError(
        "query_scoped_explore",
        { request: visitorRequest },
        visitorOauth,
        "unavailable",
      );
      const foreignVisitor = {
        ...visitorRequest,
        subject: { type: "sites", siteIds: ["s1", "foreign-site"] },
      };
      const invalidVisitor = {
        ...visitorRequest,
        query: { ...visitorHistogram, comparison: {} },
      };
      for (const mode of ["validate", "explain", "execute"] as const) {
        await denied(
          { ...foreignVisitor, mode },
          whole,
          404,
          "resource_not_found",
        );
        await mcpError(
          "query_scoped_explore",
          { request: { ...foreignVisitor, mode } },
          whole,
          "unavailable",
        );
        await denied(
          { ...invalidVisitor, mode },
          whole,
          400,
          "validation_failed",
        );
        await mcpError(
          "query_scoped_explore",
          { request: { ...invalidVisitor, mode } },
          whole,
        );
        const over = { ...visitorRequest, mode, subject: team };
        await denied(over, whole, 422, "query_too_expensive");
        await mcpError(
          "query_scoped_explore",
          { request: over },
          whole,
          "query_too_expensive",
        );
      }
      expect(factStatements()).toBe(beforeVisitorDenied);

      // The preceding numeric preflight saw 1969 sites. Removing the last
      // no-fact site leaves 24 shards, not partial results for 25 shards.
      db.prepare("DELETE FROM sites WHERE id='s1969'").run();
      expect(
        await read(
          { ...visitorRequest, mode: "explain", subject: team },
          whole,
        ),
      ).toMatchObject({
        plannedFactStatements: 24,
      });
      expect(factStatements()).toBe(beforeVisitorDenied);
      expect(
        await mcpRead({ ...visitorRequest, subject: team }, whole),
      ).toMatchObject({
        status: "observed",
        observedVisitorCount: 7,
        buckets: { zero: 2, one: 2, two: 1, threePlus: 2 },
      });
      expect(factStatements() - beforeVisitorDenied).toBe(24);

      // Missing Visitor keys still charge the raw Page bound.
      db.exec(
        "UPDATE visits SET visitor_id='' WHERE site_pk=2 AND visit_id LIKE 'extra-%'",
      );
      const beforeVisitorDense = factStatements();
      const denseVisitor = {
        ...visitorRequest,
        query: { ...visitorHistogram, timeRange: inputRange },
      };
      await denied(denseVisitor, distinctGrant, 422, "query_too_expensive");
      await mcpError(
        "query_scoped_explore",
        { request: denseVisitor },
        distinctGrant,
        "query_too_expensive",
      );
      expect(factStatements() - beforeVisitorDense).toBe(2);
      expect(
        Math.max(...trace.bindings.map((bindings) => bindings.length)),
      ).toBeLessThanOrEqual(100);

      // Same hand-counted Page populations as the migrated SQLite oracle:
      // matching Pages never bring the other Pages of a qualifying entity.
      const pageStart = Date.parse("2026-12-19T15:00:00Z");
      const pageEnd = pageStart + 60_000;
      const pageRange = {
        ...inputRange,
        from: new Date(pageStart).toISOString(),
        to: new Date(pageEnd).toISOString(),
      };
      const exactPath = "/a2-private-qualifier";
      const pageObservations = {
        field: "page.path",
        operator: "eq",
        value: " " + exactPath + " ",
      };
      const insertObservation = db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname
      ) SELECT site_pk,site_id,?1,?2,?3,?4,?5,?5,'complete','fixture.example.test'
        FROM site_identities WHERE site_id=?6`);
      for (const [id, session, visitor, path, when, siteId] of [
        [
          "one-start",
          "site-local-a2-session",
          "site-local-a2-visitor",
          exactPath,
          pageStart,
          "s1",
        ],
        [
          "one-repeat",
          "site-local-a2-session",
          "site-local-a2-visitor",
          " " + exactPath + " ",
          pageStart + 1,
          "s1",
        ],
        [
          "one-case",
          "site-local-a2-session",
          "site-local-a2-visitor",
          exactPath.toUpperCase(),
          pageStart + 2,
          "s1",
        ],
        [
          "one-other-session",
          "site-local-a2-other",
          "site-local-a2-visitor",
          "/other",
          pageStart,
          "s1",
        ],
        [
          "no-qualifying-page",
          "site-local-a2-no-match",
          "site-local-a2-no-match",
          exactPath + "-suffix",
          pageStart,
          "s1",
        ],
        ["no-session", " ", "site-local-a2-zero", exactPath, pageStart, "s1"],
        ["neither", "", "", exactPath, pageStart, "s1"],
        [
          "left-outside",
          "site-local-a2-left",
          "site-local-a2-left",
          exactPath,
          pageStart - 1,
          "s1",
        ],
        [
          "right-exclusive",
          "site-local-a2-right",
          "site-local-a2-right",
          exactPath,
          pageEnd,
          "s1",
        ],
        [
          "local-twin",
          "site-local-a2-session",
          "site-local-a2-visitor",
          exactPath,
          pageEnd - 1,
          "s2",
        ],
        [
          "foreign",
          "site-local-a2-foreign",
          "site-local-a2-foreign",
          exactPath,
          pageStart,
          "foreign-site",
        ],
      ] as const)
        insertObservation.run(
          "a2-qualified-" + id,
          session,
          visitor,
          path,
          when,
          siteId,
        );

      const observationsOAuth = tokenFor("a2-page-evidence", [
        ["s1", "tenant"],
        ["s2", "tenant"],
      ]);
      const withoutPrivateInputs = (wire: unknown) =>
        expect(JSON.stringify(wire)).not.toMatch(
          /a2-private-qualifier|site-local-a2-|candidate_pages|session_id|visitor_id|site_pk|select .*visits/i,
        );
      const qualifiedSession = {
        capability: observedSessionDepth.id,
        timeRange: pageRange,
        pageObservations,
      };
      const qualifiedVisitor = {
        ...qualifiedSession,
        capability: observedVisitorSessions.id,
      };
      for (const [qualified, capability, expected, budgetColumns] of [
        [
          qualifiedSession,
          observedSessionDepth,
          {
            observedSessionCount: 2,
            buckets: { one: 1, two: 1, threeToFive: 0, sixPlus: 0 },
          },
          ["candidate_pages", "one", "sixPlus", "threeToFive", "two"],
        ],
        [
          qualifiedVisitor,
          observedVisitorSessions,
          {
            observedVisitorCount: 3,
            buckets: { zero: 1, one: 2, two: 0, threePlus: 0 },
          },
          ["candidate_pages", "one", "threePlus", "two", "zero"],
        ],
      ] as const) {
        const before = factStatements();
        for (const mode of ["validate", "explain"] as const) {
          const request = { mode, subject: sites, query: qualified };
          const http = await read(request, distinctGrant);
          expect(http).toMatchObject({
            mode,
            capability,
            observationScope: "matching-report-pages",
            ...(mode === "validate"
              ? { valid: true }
              : {
                  plannedFactStatements: 1,
                  checksFactVolumeAtExecution: true,
                }),
          });
          withoutPrivateInputs(http);
          expect(await mcpRead(request, observationsOAuth)).toEqual(http);
        }
        expect(factStatements()).toBe(before);
        const execute = { mode: "execute", subject: sites, query: qualified };
        const http = await read(execute, distinctGrant);
        expect(http).toMatchObject({
          capability,
          observationScope: "matching-report-pages",
          status: "observed",
          ...expected,
        });
        withoutPrivateInputs(http);
        expect(await mcpRead(execute, observationsOAuth)).toEqual(http);
        expect(factStatements() - before).toBe(2);
        const sql = trace.preparedSql
          .filter((statement) => /\bFROM\s+"visits"/i.test(statement))
          .at(-1)!;
        expect(
          db
            .prepare(sql)
            .columns()
            .map(({ name }) => name)
            .sort(),
        ).toEqual(budgetColumns);
      }

      const missingFilteredPages = {
        mode: "execute",
        subject: sites,
        query: {
          ...qualifiedVisitor,
          pageObservations: {
            ...pageObservations,
            value: "/no-matching-observation",
          },
        },
      };
      const none = await read(missingFilteredPages, distinctGrant);
      expect(none).toMatchObject({
        observationScope: "matching-report-pages",
        status: "empty",
        reason: "no_observed_visitors",
        observedVisitorCount: 0,
        buckets: null,
      });
      expect(await mcpRead(missingFilteredPages, observationsOAuth)).toEqual(
        none,
      );

      const beforeQualifiedDenied = factStatements();
      db.prepare(
        "DELETE FROM oauth_grant_sites WHERE grant_id='a2-page-evidence' AND site_id='s2'",
      ).run();
      for (const mode of ["validate", "explain", "execute"] as const) {
        const scoped = { mode, subject: sites, query: qualifiedVisitor };
        withoutPrivateInputs(
          await mcpError(
            "query_scoped_explore",
            { request: scoped },
            observationsOAuth,
            "unavailable",
          ),
        );
        const foreignSubject = {
          ...scoped,
          subject: { type: "sites", siteIds: ["s1", "foreign-site"] },
        };
        withoutPrivateInputs(
          await denied(foreignSubject, whole, 404, "resource_not_found"),
        );
        withoutPrivateInputs(
          await mcpError(
            "query_scoped_explore",
            { request: foreignSubject },
            whole,
            "unavailable",
          ),
        );
        const tooWide = { ...scoped, subject: team };
        withoutPrivateInputs(
          await denied(tooWide, whole, 422, "query_too_expensive"),
        );
        withoutPrivateInputs(
          await mcpError(
            "query_scoped_explore",
            { request: tooWide },
            whole,
            "query_too_expensive",
          ),
        );
        for (const invalid of [
          {
            ...qualifiedVisitor,
            pageObservations: {
              ...pageObservations,
              field: "session.entryPath",
            },
          },
          {
            ...qualifiedVisitor,
            pageObservations: { ...pageObservations, operator: "contains" },
          },
          {
            ...qualifiedVisitor,
            pageObservations: {
              ...pageObservations,
              extra: { field: "page.path" },
            },
          },
          {
            ...qualifiedVisitor,
            pageObservations: { ...pageObservations, value: ["/one", "/two"] },
          },
          { ...qualifiedSession, filters: { pageObservations } },
          { ...qualifiedSession, scopePreference: "session" },
          { ...qualifiedSession, comparison: "previous" },
          { ...query, pageObservations },
        ]) {
          const request = { ...scoped, query: invalid };
          withoutPrivateInputs(
            await denied(request, distinctGrant, 400, "validation_failed"),
          );
          withoutPrivateInputs(
            await mcpError("query_scoped_explore", { request }, distinctGrant),
          );
        }
      }
      expect(factStatements()).toBe(beforeQualifiedDenied);
      const denseNonmatching = {
        ...missingFilteredPages,
        query: { ...missingFilteredPages.query, timeRange: inputRange },
      };
      await denied(denseNonmatching, distinctGrant, 422, "query_too_expensive");
      await mcpError(
        "query_scoped_explore",
        { request: denseNonmatching },
        distinctGrant,
        "query_too_expensive",
      );
      expect(factStatements() - beforeQualifiedDenied).toBe(2);
    } finally {
      db.close();
    }
  }, 30_000);
});
