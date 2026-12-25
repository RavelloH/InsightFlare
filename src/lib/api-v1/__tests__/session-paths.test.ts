// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { handlePlannedSiteSessionPaths } from "@/lib/api-v1/analytics/session-paths";
import { handlePlannedSiteSessionsSearch } from "@/lib/api-v1/analytics/site-list";
import { AnalyticsSessionPathsResponseSchema } from "@/lib/api-v1/contract/wire";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createEdgeSiteAnalyticsRuntime } from "@/lib/edge/analytics/composition";
import { handleSessionPathsContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/session-paths";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type { Env } from "@/lib/edge/types";
import { toolsFor } from "@/lib/mcp/analytics";
import type { SessionPathReport } from "@/lib/session-paths/report";
import { sessionPathParams } from "@/lib/session-paths/report";
import {
  sessionPathOptions,
  type SessionPathRequest,
} from "@/lib/session-paths/results";

const MINUTE = 60_000;
const DAY = 86_400_000;
const FROM = Date.parse("2026-08-10T00:00:00Z");
const TO = FROM + 3 * DAY;
const range = (from: number, to: number) => ({
  kind: "absolute",
  from: new Date(from).toISOString(),
  to: new Date(to).toISOString(),
  timeZone: "UTC",
});
const timeRange = range(FROM, TO);

let db: DatabaseSync;
let env: Env;
let ids = 0;

/** One step per minute: a page (`/path`) or the event signup. */
function session(id: string, ...names: string[]) {
  names.forEach((name, index) => {
    ids += 1;
    const at = FROM + (index + 1) * MINUTE;
    if (name.startsWith("/"))
      db.prepare(
        `INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status, started_at,
          last_activity_at, pathname, hostname, country)
         VALUES (?, 's', 1, ?, ?, 'finalized', ?, ?, ?, 'shop.test', ?)`,
      ).run(
        `v${ids}`,
        `of-${id}`,
        id,
        at,
        at + 1000,
        name,
        id === "a" ? "JP" : "US",
      );
    else
      db.prepare(
        `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
          session_id, visitor_id, properties_json, node_count, payload_bytes)
         VALUES (1, ?, 7, ?, ?, 'browser', ?, ?, '{}', 4, 40)`,
      ).run(`e${ids}`, at, at, id, `of-${id}`);
  });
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
  env = {
    DB: createSqliteD1Database(db),
    DAILY_SALT_SECRET: "test-secret",
    MAIN_SECRET: "test-secret",
    SITE_SETTINGS_KV: { get: async () => null },
  } as unknown as Env;
  session("a", "/", "/pricing", "/blog/x", "/orders/1", "signup");
  session("b", "/", "/pricing", "/orders/2", "signup");
  session("c", "/pricing", "/blog/y");
  session("d", "/", "/about");
});
afterEach(() => db.close());

const post = (
  body: object,
  handler:
    | typeof handlePlannedSiteSessionPaths
    | typeof handlePlannedSiteSessionsSearch = handlePlannedSiteSessionPaths,
) =>
  handler(
    new Request("https://app.test/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timeRange, ...body }),
    }),
    {
      keyId: "k",
      teamId: "t",
      prefix: "prefix",
      status: "active",
      scopes: ["analytics:read"],
      siteIds: ["s"],
    } as ApiKeyPrincipal,
    "s",
    createEdgeSiteAnalyticsRuntime({ env, siteId: "s" }),
    { paginationSecrets: env, capturedAtMs: TO + DAY },
  );
async function read(body: object = {}) {
  const response = await post(body);
  const value = await response.json();
  expect(response.status, JSON.stringify(value)).toBe(200);
  return AnalyticsSessionPathsResponseSchema.parse(value);
}
const call = (
  name: "query" | "search_records",
  input: object,
  scopes = ["analytics:read"],
) =>
  toolsFor(
    env,
    {
      kind: "oauth",
      teamId: "t",
      siteIds: ["s"],
      scopes,
      userId: "u",
      grantId: "g",
    },
    new AbortController().signal,
    TO + DAY,
  )(name, { subject: { type: "site", id: "s" }, timeRange, ...input });
const query = async (params: object, more: object = {}) =>
  (await call("query", { type: "session_paths", params, ...more })) as {
    data: Record<string, unknown>;
  };

type Sessions = {
  data: { sessionId: string }[];
  pagination: { nextCursor: string | null };
};
/** The sessions behind a path, page by page from API v1 and MCP. */
async function sessions(sessionPath: object, more: object = {}) {
  const pages = async (read: (page: object) => Promise<Sessions>) => {
    const found: string[] = [];
    let cursor: string | null = null;
    do {
      const { data, pagination }: Sessions = await read({
        limit: 2,
        ...(cursor ? { cursor } : {}),
      });
      found.push(...data.map(({ sessionId }) => sessionId));
      cursor = pagination.nextCursor;
    } while (cursor);
    return found.sort();
  };
  const api = await pages(async (page) => {
    const response = await post(
      { sessionPath, page, ...more },
      handlePlannedSiteSessionsSearch,
    );
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    const { items, pagination } = (
      body as { data: { items: Sessions["data"] } & Omit<Sessions, "data"> }
    ).data;
    return { data: items, pagination };
  });
  const mcp = await pages(
    (page) => search({ sessionPath, page, ...more }) as Promise<Sessions>,
  );
  expect(mcp).toEqual(api);
  return api;
}
const search = (input: object, more: string[] = ["journey:read"]) =>
  call("search_records", { type: "session", ...input }, [
    "analytics:read",
    "analytics_detail:read",
    ...more,
  ]);

describe("session paths of API v1 and MCP", () => {
  it("lists paths and flows from a start", async () => {
    const { data, meta } = await read({ start: "page:/pricing", steps: 3 });
    expect(data).toEqual({
      totalSessions: 4,
      startedSessions: 3,
      sessions: 3,
      averageSteps: 7 / 3,
      singleStepSessions: 0,
      twoStepSessions: 2,
      paths: expect.arrayContaining([
        {
          steps: ["page:/pricing", "page:/blog/x", "page:/orders/:id"],
          more: false,
          sessions: 1,
        },
        {
          steps: ["page:/pricing", "page:/orders/:id"],
          more: false,
          sessions: 1,
        },
        { steps: ["page:/pricing", "page:/blog/y"], more: false, sessions: 1 },
      ]),
      other: null,
      flows: expect.arrayContaining([
        {
          step: 2,
          node: "page:/blog/x",
          next: "page:/orders/:id",
          sessions: 1,
        },
        { step: 2, node: "page:/blog/y", next: null, sessions: 1 },
      ]),
    });
    expect(meta.filterScope).toMatchObject({ resolved: "session" });
  });

  it("names the end and what a report leaves out", async () => {
    const end = { start: "page:/", end: "event:custom:signup", steps: 3 };
    const { data } = await read({ ...end, limit: 1 });
    expect(data).toMatchObject({ startedSessions: 3, sessions: 2 });
    // Too long to show, so both sessions have the same path.
    expect(data.paths).toEqual([
      {
        steps: ["page:/", "page:/pricing", "event:custom:signup"],
        more: true,
        sessions: 2,
      },
    ]);
    expect((await read({ limit: 1 })).data.other).toEqual({
      paths: 3,
      sessions: 3,
    });
    expect(data.flows).toEqual([
      { step: 1, node: "page:/", next: "page:/pricing", sessions: 2 },
      { step: 2, node: "page:/pricing", next: "more", sessions: 2 },
    ]);
    const direct = await read({
      start: "page:/orders/9",
      end: "event:custom:signup",
    });
    expect(direct.data.flows).toEqual([
      {
        step: 1,
        node: "page:/orders/:id",
        next: "event:custom:signup",
        sessions: 2,
      },
    ]);
    // The session that never signs up.
    const missed = await read({ ...end, missed: true });
    expect(missed.data.paths).toEqual([
      { steps: ["page:/", "page:/about"], more: false, sessions: 1 },
    ]);
  });

  it("rejects options that do not fit together", async () => {
    for (const [body, path] of [
      [{ start: "/pricing" }, "start"],
      [{ start: "purchase" }, "start"],
      [{ missed: true }, "missed"],
      [{ steps: 4 }, "steps"],
      [{ steps: 3, through: [{ step: 5, node: "page:/" }] }, "through"],
      [{ through: [{ step: 1, node: null }] }, "through"],
      [
        {
          through: [
            { step: 2, node: "page:/" },
            { step: 2, node: null },
          ],
        },
        "through",
      ],
    ] as const) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(JSON.stringify(await response.json())).toContain(path);
      await expect(query(body)).rejects.toMatchObject({
        issues: [
          expect.objectContaining({
            path: expect.arrayContaining(["params", path]),
          }),
        ],
      });
    }
  });

  it.each<Partial<SessionPathRequest>>([
    {},
    { nodes: "both", direction: "backward", end: "event:custom:signup" },
    { directories: 1, start: "page:/pricing" },
    { exclude: ["page:/pricing", "page:/orders/7"], steps: 7 },
    {
      through: [
        { step: 3, node: "page:/orders/8" },
        { step: 2, node: "page:/pricing" },
      ],
    },
    { through: [{ step: 3, node: null }], mergeIds: false },
    { start: "page:/pricing", end: "page:/orders/3", missed: true },
  ])("has the numbers of the page: %j", async (params) => {
    const options = sessionPathOptions({
      nodes: "pages",
      direction: "forward",
      missed: false,
      steps: 5,
      mergeIds: true,
      directories: 0,
      exclude: [],
      through: [],
      ...params,
    });
    const url = new URL("https://app.test/");
    for (const [key, value] of Object.entries({
      from: String(FROM),
      to: String(TO),
      ...sessionPathParams(options),
    }))
      url.searchParams.set(key, value);
    const page = (
      (await (
        await handleSessionPathsContract(env, "s", url, {
          request: new Request(url),
        } as never)
      ).json()) as { data: SessionPathReport }
    ).data;
    const { data } = await read(params);
    expect(data).toMatchObject({
      totalSessions: page.total,
      startedSessions: page.started,
      sessions: page.sessions,
      averageSteps: page.averageSteps,
      singleStepSessions: page.single,
      twoStepSessions: page.direct,
      paths: page.paths,
      other: page.other,
    });
    expect(data.flows.map(({ step, sessions }) => [step, sessions])).toEqual(
      page.flows.map(({ step, sessions }) => [step, sessions]),
    );
    expect(page.sessions).toBeGreaterThan(0);

    const { flows, ...rest } = data;
    expect((await query(params)).data).toEqual(rest);
    expect((await query({ ...params, includeFlows: true })).data).toEqual({
      ...rest,
      flows,
    });
  });

  it.each<Partial<SessionPathRequest>>([
    { steps: 3 },
    { nodes: "both", steps: 3, direction: "backward" },
    { nodes: "both", start: "page:/pricing", directories: 1 },
    { start: "page:/pricing", end: "page:/orders/3", missed: true },
    { through: [{ step: 2, node: "page:/pricing" }] },
  ])("lists the sessions behind every number: %j", async (params) => {
    const { data } = await read(params);
    expect(await sessions(params)).toHaveLength(data.sessions);
    for (const { steps, more, sessions: count } of data.paths)
      expect(await sessions({ ...params, path: { steps, more } })).toHaveLength(
        count,
      );
    const places = new Map<string, number>();
    for (const { step, node, next, sessions: count } of data.flows) {
      const add = (at: object) => {
        const key = JSON.stringify(at);
        places.set(key, (places.get(key) ?? 0) + count);
      };
      add({ step, node });
      if (next === null) add({ step: step + 1, node: null });
    }
    expect(places.size).toBeGreaterThan(0);
    for (const [at, count] of places)
      expect(await sessions({ ...params, at: JSON.parse(at) })).toHaveLength(
        count,
      );
  });

  it("lists the sessions of a filtered report and of a long range", async () => {
    const start = { start: "page:/pricing" };
    expect(await sessions(start)).toEqual(["a", "b", "c"]);
    const filter = { type: "dsl", expression: 'geo.country eq "JP"' };
    expect(await sessions(start, { filter })).toEqual(["a"]);
    // The filter selects whole sessions, as in the report.
    const page = { type: "dsl", expression: 'page.path eq "/blog/y"' };
    expect((await query(start, { filter: page })).data).toMatchObject({
      sessions: 1,
    });
    expect(await sessions(start, { filter: page })).toEqual(["c"]);
    const long = { timeRange: range(TO - 90 * DAY, TO) };
    expect(await sessions(start, long)).toEqual(["a", "b", "c"]);
    await expect(search(long)).rejects.toThrow("invalid_range");
  });

  it("rejects a path or place that the report cannot have", async () => {
    for (const sessionPath of [
      { start: "/pricing" },
      { missed: true },
      { at: { step: 6, node: "page:/" } },
      { at: { step: 1, node: null } },
      { path: { steps: [] } },
      { path: { steps: ["page:/"], more: true } },
      { at: { step: 1, node: "page:/" }, path: { steps: ["page:/"] } },
      { limit: 5 },
    ]) {
      const response = await post(
        { sessionPath },
        handlePlannedSiteSessionsSearch,
      );
      expect(response.status, JSON.stringify(sessionPath)).toBe(400);
      await expect(search({ sessionPath })).rejects.toMatchObject({
        issues: [expect.anything()],
      });
    }
    for (const input of [
      { type: "visitor" },
      { type: "event" },
      { type: "order" },
      { relatedTo: { type: "visitor", id: "of-a" } },
    ])
      await expect(search({ sessionPath: {}, ...input })).rejects.toThrow(
        "invalid_input",
      );
    await expect(search({ sessionPath: {} }, [])).rejects.toThrow("denied");
  });

  it("compares two ranges and selects sessions with a filter", async () => {
    const { data } = await query(
      { start: "page:/pricing" },
      {
        compareTo: {
          timeRange,
          filter: { type: "dsl", expression: 'geo.country eq "JP"' },
        },
      },
    );
    expect(data).toMatchObject({
      current: { sessions: 3 },
      reference: { totalSessions: 1, sessions: 1 },
      change: {
        sessions: { absolute: 2, relative: 2 },
        totalSessions: { absolute: 3, relative: 3 },
      },
    });
    expect(data.change).not.toHaveProperty("paths");
  });
});
