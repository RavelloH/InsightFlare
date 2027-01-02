// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { Env } from "@/lib/edge/types";
import {
  describeMcpTool,
  queryScopes,
  schemas,
  toolsFor,
} from "@/lib/mcp/analytics";
import { mcpBatchWeight } from "@/lib/mcp/batch-policy";
import { describeMcpError } from "@/lib/mcp/errors";
import { queryTypes } from "@/lib/mcp/query-registry";
import { querySignatures } from "@/lib/mcp/query-signatures";

const DAY = 86_400_000;
const FROM = Date.parse("2026-08-10T00:00:00Z");
const days = (from: number, to: number) => ({
  kind: "absolute",
  from: new Date(FROM + from * DAY).toISOString(),
  to: new Date(FROM + to * DAY).toISOString(),
  timeZone: "UTC",
});
const subject = { type: "site", id: "s" };
const SIGNUP = 'event.name eq "signup"';
// Needs the session or visitor scope.
const RELATION =
  'sequence([PAGE { $.path eq "/a" }, PAGE { $.path eq "/b" }]) exists';

let db: DatabaseSync;
const call = (
  scopes: readonly string[] = ["analytics:read"],
  ingest?: Env["INGEST_DO"],
) =>
  toolsFor(
    {
      DB: createSqliteD1Database(db),
      SITE_SETTINGS_KV: { get: async () => null },
      DAILY_SALT_SECRET: "test-secret",
      INGEST_DO: ingest,
    } as unknown as Env,
    {
      kind: "oauth",
      teamId: "t",
      siteIds: ["s"],
      scopes,
      userId: "u",
      grantId: "g",
    },
    new AbortController().signal,
    FROM + 4 * DAY,
  );
const read = async (input: object, scopes?: readonly string[]) =>
  (await call(scopes)("query", {
    subject,
    timeRange: days(2, 4),
    ...input,
  })) as { data: Record<string, any>; meta: Record<string, any> };

function visit(id: string, at: number, country: string, event?: string) {
  db.prepare(
    `INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
      last_activity_at, pathname, hostname, country)
     VALUES (?, 's', 1, ?, ?, 'finalized', ?, ?, '/', 'shop.test', ?)`,
  ).run(id, id, `session-${id}`, at, at + 1000, country);
  if (event)
    db.prepare(
      `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
        visit_id, properties_json, node_count, payload_bytes)
       VALUES (1, ?, ?, ?, ?, 'server', ?, ?, 4, 40)`,
    ).run(
      id,
      event === "signup" ? 7 : -1,
      at + 500,
      at + 500,
      id,
      JSON.stringify(
        event === "signup"
          ? {}
          : { orderId: id, amountMinor: Number(event), currency: "USD" },
      ),
    );
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    INSERT INTO users(id,email,username,name) VALUES('u','u@example.org','u','U');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES('t','Team','team','u');
    INSERT INTO sites(id,team_id,name,domain,created_at)
      VALUES('s','t','Shop','shop.test',${FROM / 1000 - 30_000_000});
    INSERT OR IGNORE INTO site_identities(site_pk, site_id) VALUES (1, 's');
    INSERT INTO event_names(id, site_pk, name) VALUES (7, 1, 'signup');
  `);
  // Two days with one sign-up of two visitors, then two with two of four.
  visit("a", FROM + DAY, "JP", "signup");
  visit("b", FROM + DAY, "US", "1000");
  visit("c", FROM + 3 * DAY, "JP", "signup");
  visit("d", FROM + 3 * DAY, "JP", "signup");
  visit("e", FROM + 3 * DAY, "US", "2500");
  visit("f", FROM + 3 * DAY, "US");
});
afterEach(() => db.close());

const compareTo = { timeRange: days(0, 2) };

describe("an overloaded database", () => {
  const overload = "D1_ERROR: D1 DB is overloaded. Requests queued too long.";
  const refused = (message: string) =>
    toolsFor(
      {
        DB: {
          ...createSqliteD1Database(db),
          // Only the reports are refused. Small reads repeat themselves.
          prepare: (sql: string) => {
            if (/\b(?:visits|events)\b/u.test(sql)) throw new Error(message);
            return createSqliteD1Database(db).prepare(sql);
          },
        },
        SITE_SETTINGS_KV: { get: async () => null },
        DAILY_SALT_SECRET: "test-secret",
      } as unknown as Env,
      {
        kind: "oauth",
        teamId: "t",
        siteIds: ["s"],
        scopes: ["analytics:read"],
        userId: "u",
        grantId: "g",
      },
      new AbortController().signal,
    );
  const input = { subject, timeRange: days(2, 4) };

  it.each([
    { type: "traffic" },
    { type: "traffic", view: "timeseries" },
    { type: "traffic", view: "pages" },
    { type: "events" },
    { type: "performance" },
  ])("can be asked again: $type $view", async (query) => {
    const failure = (message: string) =>
      refused(message)("query", { ...input, ...query }).then(
        () => null,
        (error: unknown) => describeMcpError(error, "query"),
      );
    expect(await failure(overload)).toMatchObject({
      code: "temporarily_unavailable",
      retryable: true,
    });
    expect(await failure("D1_ERROR: no such table")).toMatchObject({
      code: "unavailable",
      retryable: false,
    });
  });

  it("marks each query of a batch", async () => {
    const result = await refused(overload)("query_batch", {
      queries: [{ id: "views", type: "traffic", ...input }],
    });
    expect(JSON.stringify(result)).toContain(
      '"error":"temporarily_unavailable"',
    );
    expect(JSON.stringify(result)).toContain('"retryable":true');
  });
});

describe("the views of the query tool", () => {
  it("samples the newest active visits before deduplicating realtime sessions and visitors", async () => {
    const asOf = FROM + 4 * DAY;
    const details = {
      pathname: "/private",
      hash: "",
      title: "",
      hostname: "shop.test",
      referrerUrl: "",
      referrerHost: "",
      country: "",
      region: "",
      regionCode: "",
      city: "",
      continent: "",
      timezone: "UTC",
      organization: "",
      browser: "",
      osVersion: "",
      deviceType: "",
      language: "",
    };
    const visits = [
      { visitId: "newest", visitorId: "a", sessionId: "1" },
      { visitId: "repeat", visitorId: "a", sessionId: "1" },
      { visitId: "older", visitorId: "b", sessionId: "2" },
    ].map((visit, index) => ({
      ...details,
      ...visit,
      startedAt: asOf - 10_000,
      lastActivityAt: asOf - 1000 * (index + 1),
    }));
    const ingest = {
      idFromName: (siteId: string) => siteId,
      get: () => ({
        fetch: async () => Response.json({ activeNow: 2, visits }),
      }),
    } as unknown as Env["INGEST_DO"];
    const execute = call(
      ["analytics:read", "analytics_detail:read", "journey:read"],
      ingest,
    );
    for (const [view, field] of [
      ["sessions", "sessionId"],
      ["visitors", "visitorId"],
    ] as const) {
      const args = { subject, type: "realtime", view };
      await expect(
        execute("query", { ...args, params: { limit: 2 } }),
      ).resolves.toMatchObject({
        data: {
          asOf,
          items: [{ [field]: visits[0]![field], lastActivityAt: asOf - 1000 }],
        },
      });
      await expect(
        execute("query", { ...args, params: { limit: 3 } }),
      ).resolves.toMatchObject({
        data: {
          items: [
            { [field]: visits[0]![field], lastActivityAt: asOf - 1000 },
            { [field]: visits[2]![field], lastActivityAt: asOf - 3000 },
          ],
        },
      });
    }
  });

  it("uses the first view of a type by default", async () => {
    const summary = await read({ type: "traffic" });
    expect(summary.meta).toMatchObject({
      queryType: "traffic.summary",
      operation: "overview",
    });
    expect(summary.data).toEqual(
      (await read({ type: "traffic", view: "summary" })).data,
    );
    expect(summary.data.current).toMatchObject({ views: 4, visitors: 4 });
  });

  it("names the views of a type when one does not exist", async () => {
    for (const [input, suggestion] of [
      [{ type: "events", view: "pages" }, /types, detail/],
      [{ type: "retention", view: "summary" }, /omit view/],
    ] as const) {
      const error = await read(input).catch((reason: unknown) => reason);
      expect(describeMcpError(error, "query", input)).toMatchObject({
        issues: [
          {
            path: ["view"],
            reason: "invalid_view",
            suggestion: expect.stringMatching(suggestion),
          },
        ],
        help: { topic: "query", item: input.type },
      });
    }
  });

  it("answers a name from before 0.9 with the one that replaced it", () => {
    for (const [tool, args, path] of [
      ["query", { type: "pages", subject }, ["type"]],
      [
        "query_batch",
        { queries: [{ id: "a", type: "pages", subject }] },
        ["queries", 0, "type"],
      ],
    ] as const) {
      const { error } = schemas[tool].safeParse(args);
      // The SDK checks the input first and shows this message.
      expect(error?.issues[0]?.message).toContain("type=traffic, view=pages");
      expect(describeMcpError(error, tool, args).issues).toEqual([
        {
          path,
          reason: "invalid_value",
          suggestion: "This name was replaced. Use type=traffic, view=pages.",
        },
      ]);
    }
    const principal = { kind: "oauth" as const, scopes: ["analytics:read"] };
    expect(() =>
      describeMcpTool(principal, { topic: "query", item: "event_types" }),
    ).toThrow(
      expect.objectContaining({
        issues: [
          expect.objectContaining({
            suggestion: expect.stringContaining("type=events, view=types"),
          }),
        ],
      }),
    );
    const secret = { type: "private-value", subject };
    expect(
      JSON.stringify(
        describeMcpError(
          schemas.query.safeParse(secret).error,
          "query",
          secret,
        ),
      ),
    ).not.toContain("private-value");
  });

  it("lists the views of a type and the parameters of each view", () => {
    const principal = { kind: "oauth" as const, scopes: ["analytics:read"] };
    const help = describeMcpTool(principal, {
      topic: "query",
      item: "goal",
    }) as { views: { id: string }[] };
    expect(help.views.map(({ id }) => id)).toEqual([
      "goal.summary",
      "goal.timeseries",
    ]);
    const lines = querySignatures().split("\n");
    const named = lines.flatMap((line) =>
      line.slice(0, line.indexOf(": ")).split(", "),
    );
    for (const type of queryTypes.options)
      expect(
        named.filter((name) => name === type),
        type,
      ).toHaveLength(1);
    expect(lines).toContain(
      "traffic.breakdown: dimension, limit?; compareTo with metrics?:[views|sessions|visitors], sort?",
    );
    expect(querySignatures()).toContain("{kind:event,eventKey}");
  });
});

describe("compareTo", () => {
  it("compares traffic totals, buckets and groups", async () => {
    const summary = await read({
      type: "traffic",
      compareTo,
      params: { metrics: ["views"] },
    });
    expect(summary.data).toEqual({
      current: { views: 4 },
      reference: { views: 2 },
      change: { views: { absolute: 2, relative: 1 } },
    });
    expect(summary.meta).toMatchObject({
      queryType: "traffic.summary",
      operation: "comparison",
      referenceRange: { from: days(0, 2).from },
    });
    const trend = await read({
      type: "traffic",
      view: "timeseries",
      compareTo,
    });
    expect(trend.data.trend.points).toHaveLength(2);
    const groups = await read({
      type: "traffic",
      view: "breakdown",
      compareTo: { ...compareTo, filter: null },
      filter: { type: "dsl", expression: 'geo.country eq "JP"' },
      params: { dimension: "geo.country", metrics: ["views"] },
    });
    expect(groups.data.items).toEqual([
      expect.objectContaining({
        key: "JP",
        current: { views: 2 },
        reference: { views: 1 },
      }),
      expect.objectContaining({
        key: "US",
        current: { views: 0 },
        reference: { views: 1 },
      }),
    ]);
  });

  it("compares the conversion rate of a condition that is not saved", async () => {
    const goal = { type: "goal", params: { expression: SIGNUP } };
    const alone = await read(goal);
    expect(alone.data).toEqual({
      goal: null,
      summary: {
        sessions: { total: 4, converted: 2, conversionRate: 0.5 },
        visitors: { total: 4, converted: 2, conversionRate: 0.5 },
      },
    });
    const compared = await read({
      ...goal,
      compareTo: {
        ...compareTo,
        filter: { type: "dsl", expression: 'geo.country eq "JP"' },
      },
    });
    expect(compared.data.current).toEqual(alone.data);
    expect(compared.data.reference.summary.visitors).toEqual({
      total: 1,
      converted: 1,
      conversionRate: 1,
    });
    expect(compared.data.change.visitors).toEqual({
      total: { absolute: 3, relative: 3 },
      converted: { absolute: 1, relative: 1 },
      conversionRate: { absolute: -0.5, relative: -0.5 },
    });
    expect(compared.meta).toMatchObject({
      queryType: "goal.summary",
      filterApplied: false,
      referenceRange: { from: days(0, 2).from },
      reference: { filterApplied: true },
    });
    const change = await read({ ...goal, compareTo, resultFields: ["change"] });
    expect(Object.keys(change.data)).toEqual(["change"]);
    const trend = await read({ ...goal, view: "timeseries" });
    expect(
      trend.data.timeseries.map(
        (point: { visitors: { converted: number } }) =>
          point.visitors.converted,
      ),
    ).toEqual([0, 2]);
    // Nobody visited, so there is no rate that could have changed.
    const empty = await read({
      ...goal,
      compareTo: { timeRange: days(-4, -2) },
    });
    expect(empty.data.change.visitors.conversionRate).toEqual({
      absolute: null,
      relative: null,
    });
  });

  it("compares the totals of attributed purchases", async () => {
    const attribution = {
      type: "attribution",
      params: { conversion: { kind: "purchase" } },
    };
    const { data } = await read({ ...attribution, compareTo });
    expect(data.change).toMatchObject({
      visitors: { absolute: 2, relative: 1 },
      groups: [
        {
          currency: "USD",
          conversions: { absolute: 0, relative: 0 },
          netMinor: { absolute: "1500", relative: 1.5 },
        },
      ],
    });
    // A currency without orders in the reference is compared with nothing.
    const first = await read({
      ...attribution,
      compareTo: { timeRange: days(-4, -2) },
    });
    expect(first.data.reference.groups).toEqual([]);
    expect(first.data.change.groups).toEqual([
      expect.objectContaining({
        conversions: { absolute: 1, relative: null },
        netMinor: { absolute: "2500", relative: null },
      }),
    ]);
  });

  it("validates both ranges without reading data", async () => {
    const goal = { type: "goal", params: { expression: SIGNUP }, compareTo };
    expect(await read({ ...goal, mode: "validate" })).toMatchObject({
      executed: false,
      reference: { executed: false, range: { from: days(0, 2).from } },
    });
    await expect(
      read({
        ...goal,
        compareTo: {
          timeRange: { ...compareTo.timeRange, timeZone: "Asia/Tokyo" },
        },
      }),
    ).rejects.toThrow("invalid_range");
    // The error points to the filter that caused it.
    const input = {
      ...goal,
      compareTo: { ...compareTo, filter: { type: "saved", id: "missing" } },
    };
    await expect(read(input)).rejects.toThrow("denied");
    const scoped = {
      type: "attribution",
      params: { conversion: { kind: "purchase" } },
      compareTo: {
        ...compareTo,
        filter: { type: "dsl", expression: RELATION },
      },
    };
    const error = await read(scoped).catch((reason: unknown) => reason);
    expect(describeMcpError(error, "query", scoped)).toMatchObject({
      code: "invalid_filter",
      issues: [{ path: ["compareTo", "filter"] }],
    });
  });

  it("says where it is not supported", async () => {
    for (const input of [
      { type: "retention" },
      { type: "traffic", view: "patterns" },
      { type: "explore" },
    ])
      await expect(read({ ...input, compareTo })).rejects.toMatchObject({
        issues: [
          expect.objectContaining({
            path: ["compareTo"],
            reason: "comparison_not_supported",
          }),
        ],
      });
    await expect(
      read({
        type: "traffic",
        view: "breakdown",
        subject: { type: "team", id: "t" },
        params: { dimension: "geo.country" },
        compareTo,
      }),
    ).rejects.toThrow("unsupported_subject");
    // Its parameters differ from those without a comparison.
    await expect(
      read({ type: "traffic", params: { metrics: ["views"] } }),
    ).rejects.toMatchObject({ issues: [{ code: "unrecognized_keys" }] });
  });

  it("costs what it runs", () => {
    expect(mcpBatchWeight("traffic.summary")).toBe(1);
    expect(mcpBatchWeight("traffic.summary", true)).toBe(4);
    expect(mcpBatchWeight("goal.summary", true)).toBe(4);
    expect(mcpBatchWeight("attribution.report", true)).toBe(8);
  });
});

describe("goals over MCP", () => {
  it("needs analysis:read only for a saved goal", async () => {
    db.prepare(
      "INSERT INTO analysis_definitions(id, site_id, kind, name, config_json, config_version) VALUES ('g','s','goal','Sign-up',?,1)",
    ).run(JSON.stringify({ filterDslVersion: 1, filterDsl: SIGNUP }));
    const saved = { type: "goal", params: { goalId: "g" } };
    const unsaved = { type: "goal", params: { expression: SIGNUP } };
    expect(queryScopes(saved)).toEqual(["analytics:read", "analysis:read"]);
    expect(queryScopes(unsaved)).toEqual(["analytics:read"]);
    expect(
      queryScopes({
        type: "traffic",
        compareTo: { filter: { type: "saved", id: "f" } },
      }),
    ).toContain("analysis:read");
    for (const mode of ["execute", "validate"])
      await expect(read({ ...saved, mode })).rejects.toThrow("denied");
    const { data } = await read(saved, ["analytics:read", "analysis:read"]);
    expect(data.goal).toMatchObject({ name: "Sign-up" });
    expect(data.summary).toEqual((await read(unsaved)).data.summary);
  });

  it("takes either a goal or a condition", async () => {
    for (const params of [{}, { goalId: "g", expression: SIGNUP }])
      await expect(read({ type: "goal", params })).rejects.toMatchObject({
        issues: [expect.objectContaining({ reason: "invalid_goal" })],
      });
    for (const expression of [
      "event.name eq",
      'event.payload("/plan") eq "pro"',
    ])
      await expect(
        read({ type: "goal", params: { expression } }),
      ).rejects.toMatchObject({
        issues: [expect.objectContaining({ path: ["params", "expression"] })],
      });
  });
});
