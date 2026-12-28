// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import { principalCanvasFixedExecutor } from "@/lib/custom-dashboards/server/canvas-principal";
import { readPrivateCanvasCardData } from "@/lib/custom-dashboards/server/canvas-private";
import type {
  CanvasCardRead,
  DashboardQueryInput,
} from "@/lib/custom-dashboards/server/card-data";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type {
  AnalyticsPrincipal,
  OAuthPrincipal,
} from "@/lib/edge/auth/principal";
import type { Env } from "@/lib/edge/types";
import { toolsFor } from "@/lib/mcp/analytics";
import { toolsForUser } from "@/lib/mcp/user-dispatch";
import type { GrantAccessResolver } from "@/lib/oauth/grant-access";

const day = 86_400_000;
const from = Date.UTC(2026, 10, 2);
const nowMs = from + 7 * day;
const timeRange = {
  kind: "absolute",
  from: new Date(from).toISOString(),
  to: new Date(nowMs).toISOString(),
  timeZone: "UTC",
} as const;
const site = { type: "site", siteId: "a" } as const;
const scopes = ["analytics:read", "analysis:read"];
const oauth: OAuthPrincipal = {
  kind: "oauth",
  userId: "owner",
  grantId: "grant",
  teamId: "t",
  siteIds: ["a"],
  scopes,
};
const apiKey: ApiKeyPrincipal = {
  keyId: "key",
  prefix: "ifk",
  teamId: "t",
  siteIds: ["a"],
  scopes: ["analytics:read", "analysis:read"],
};

function fixed(
  definitionId: string,
  shape: string,
  semanticParams: object = {},
  attrs: object = {},
) {
  return {
    id: "q",
    kind: "fixed",
    definitionId,
    shape,
    source: site,
    sourceParams: {},
    semanticParams,
    context: { filterMode: "inherit" },
    ...attrs,
  };
}
const category = (dimension: string, attrs?: object) =>
  fixed("traffic.views", "category-series", { dimension }, attrs);
const explore = (definition: object) => ({
  id: "q",
  kind: "explore",
  source: site,
  context: { filterMode: "inherit" },
  definition,
});
const duration = { kind: "visit", field: "durationMs" };
const pages = [{ id: "page", field: { kind: "visit", field: "pathname" } }];

/** More visits than the API reads one by one, fewer than a dashboard reads in
 * groups. */
const VISITS = 20_400;

describe("dashboard cards read for a connected app or an API key", () => {
  let db: DatabaseSync;
  let env: Env;
  let refuse: string | undefined;

  beforeAll(() => {
    db = new DatabaseSync(":memory:");
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(`
      INSERT INTO users(id,email,username) VALUES ('owner','o@example.test','owner');
      INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('t','Team','team','owner');
      INSERT INTO sites(id,team_id,name,domain,created_at) VALUES
        ('a','t','A','a.test',0), ('b','t','B','b.test',0);
      INSERT INTO site_identities(site_pk,site_id) VALUES (1,'a'),(2,'b');
      INSERT INTO event_names(id,site_pk,name) VALUES (1,1,'open'),(2,1,'play');
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<${VISITS - 1})
      INSERT INTO visits(site_pk,site_id,visit_id,visitor_id,session_id,status,
        started_at,last_activity_at,pathname,hostname,referrer_host,country,city,duration_ms)
      SELECT 1,'a','v'||i,'u'||(i%900),'s'||(i/3),'complete',
        ${from}+i*29000,${from}+i*29000+1000,'/p'||(i*i%7),'a.test',
        CASE i%4 WHEN 0 THEN 'search.test' ELSE '' END,
        CASE i%3 WHEN 0 THEN 'JP' ELSE 'US' END,'City '||(i%5),i%50*100 FROM n;
      INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,node_count,payload_bytes)
      SELECT 1,'e'||visit_id,1+(rowid/900)%2,started_at+500,started_at+500,'browser',visit_id,1,2
        FROM visits WHERE rowid%36<2;
    `);
    const d1 = createSqliteD1Database(db);
    env = {
      DB: new Proxy(d1, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            // Only the reports are refused, as when they caused the overload.
            if (refuse && key === "prepare" && /visits/.test(String(args[0])))
              throw new Error(refuse);
            return value.apply(target, args);
          };
        },
      }),
      MAIN_SECRET: "local-principal-canvas",
      SITE_SETTINGS_KV: { get: async () => null },
    } as unknown as Env;
  });
  afterAll(() => db.close());

  const board = (query: object, filterDsl = "") =>
    dashboardConfigV2Schema.parse({
      version: 2,
      defaults: { comparison: { mode: "previous" }, filterDsl },
      layout: { baseColumns: 6, items: [{ cardId: "card", size: "bigCube" }] },
      cards: [
        {
          id: "card",
          queries: [query],
          transforms: [],
          visualization: {
            mode: "preset",
            presetId: "table",
            presetVersion: 1,
            bindings: {},
          },
        },
      ],
    });
  async function read(
    principal: AnalyticsPrincipal,
    query: object,
    filterDsl?: string,
  ) {
    db.exec("DELETE FROM dashboards");
    db.prepare(
      `INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version)
        VALUES ('d','owner','t','team','D',?,2)`,
    ).run(JSON.stringify(board(query, filterDsl)));
    const { signal } = new AbortController();
    const run =
      "kind" in principal
        ? toolsForUser(
            env,
            {
              kind: "oauth-user",
              grantId: "grant",
              userId: "owner",
              resource: "https://app.test/api/mcp",
              version: 1,
              scopes,
              permissionCeiling: scopes,
              protocolScopes: scopes,
              accessMode: "sites",
              authorizationModel: "dynamic",
            },
            {
              resolveTeam: async (id: string) =>
                id === principal.teamId ? principal : null,
              resolveSite: async (id: string) =>
                principal.siteIds.includes(id) ? principal : null,
              resolveWholeTeam: async () => null,
            } as unknown as GrantAccessResolver,
            signal,
          )
        : toolsFor(env, { ...principal, kind: "apiKey" }, signal, nowMs);
    const { data } = (await run("get_resource", {
      subject: { type: "team", id: "t" },
      type: "dashboard",
      id: "d",
      view: "data",
      cardId: "card",
      timeRange,
    })) as { data: CanvasCardRead };
    return data;
  }
  const page = (query: object, filterDsl?: string) => {
    const config = board(query, filterDsl);
    return readPrivateCanvasCardData(new Request("https://app.test/"), env, {
      session: {
        userId: "owner",
        username: "owner",
        displayName: "owner",
        systemRole: "user",
        exp: 9_999_999_999,
      },
      dashboardTeamId: "t",
      config,
      card: config.cards[0]!,
      timeRange,
      nowMs,
    });
  };
  const values = ({ datasets, referenceDatasets }: CanvasCardRead) =>
    [...datasets, ...referenceDatasets].map(
      ({ metadata: _metadata, ...dataset }) => dataset,
    );

  it.each<[string, object, string?]>([
    ["a number", fixed("traffic.views", "scalar")],
    ["a trend", fixed("traffic.visitors", "time-series")],
    ["pages", category("page.path")],
    ["entry pages", category("page.entry")],
    ["exit pages", category("page.exit")],
    ["channels", category("source.channel")],
    ["referring sites", category("source.domain")],
    ["filtered pages", category("page.path"), 'geo.country eq "JP"'],
    ["events", fixed("event.count", "scalar")],
    [
      "event names",
      fixed("event.count", "category-series", { dimension: "event.name" }),
    ],
    [
      "retention between two events",
      fixed("retention.cohorts", "cohort-matrix", {
        granularity: "day",
        startEvent: "custom:open",
        returnEvent: "custom:play",
      }),
    ],
    [
      "a scatter of pages",
      explore({
        source: "visit",
        grain: "visit",
        measures: [
          { id: "views", operation: "metric", metric: "views" },
          { id: "mean", operation: "avg", field: duration },
        ],
        dimensions: pages,
        sort: { id: "views", direction: "desc" },
      }),
    ],
    [
      "a histogram of durations",
      explore({
        source: "visit",
        grain: "visit",
        measures: [],
        dimensions: [],
        statistics: [
          { id: "d", field: duration, operation: "histogram", bins: 6 },
        ],
      }),
    ],
    [
      "a histogram of sessions",
      explore({
        source: "session",
        grain: "session",
        measures: [],
        dimensions: [],
        statistics: [
          {
            id: "h",
            field: { kind: "session", field: "views" },
            operation: "histogram",
            bins: 4,
          },
        ],
      }),
    ],
  ])("match the dashboard page: %s", async (_, query, filterDsl) => {
    const expected = await page(query, filterDsl);
    expect(expected.status).toBe("ok");
    // Every reading has something to compare.
    expect(JSON.stringify(values(expected))).toMatch(
      /"rows":\[\{|"totals":\{|"periods":\[\{/u,
    );
    for (const principal of [oauth, apiKey]) {
      const data = await read(principal, query, filterDsl);
      expect(data.queries).toMatchObject([{ status: "ok" }]);
      expect(values(data)).toEqual(values(expected));
    }
  });

  it.each<[string, object, string?]>([
    ["cities", category("geo.city")],
    ["full referrer addresses", category("source.link")],
    ["a filter on cities", category("page.path"), 'geo.city eq "City 1"'],
  ])("need an API key: %s", async (_, query, filterDsl) => {
    const denied = await read(oauth, query, filterDsl);
    expect(denied).toMatchObject({
      status: "unavailable",
      datasets: [],
      queries: [{ status: "error", code: "capability-denied" }],
    });
    const allowed = await read(apiKey, query, filterDsl);
    expect(values(allowed)).toEqual(values(await page(query, filterDsl)));
  });

  it("stay within the sites and scopes of the caller", async () => {
    const run = (
      principal: AnalyticsPrincipal | null,
      subject: DashboardQueryInput["subject"] = { type: "site", id: "a" },
    ) =>
      principalCanvasFixedExecutor(
        env,
        async () => principal,
        nowMs,
      )({ type: "overview", subject, timeRange }, new AbortController().signal);
    await expect(run(oauth)).resolves.toBeDefined();
    const denied: Parameters<typeof run>[] = [
      [null],
      [{ ...oauth, scopes: ["analytics:read"] }],
      [{ ...oauth, scopes: ["analysis:read"] }],
      [oauth, { type: "site", id: "b" }],
      [oauth, { type: "team", id: "other" }],
      [{ ...oauth, teamId: "other" }],
    ];
    for (const input of denied)
      await expect(run(...input)).rejects.toThrow("capability-denied");
  });

  it.each<[string, object]>([
    ["a number", fixed("traffic.views", "scalar")],
    ["entry pages", category("page.entry")],
    [
      "an exploration",
      explore({
        source: "visit",
        grain: "visit",
        measures: [{ id: "views", operation: "metric", metric: "views" }],
        dimensions: pages,
      }),
    ],
  ])("say when the database is overloaded: %s", async (_, query) => {
    refuse = "D1_ERROR: D1 DB is overloaded. Requests queued for too long.";
    try {
      await expect(read(oauth, query)).resolves.toMatchObject({
        datasets: [],
        queries: [
          { status: "error", code: "temporarily_unavailable", retryable: true },
        ],
      });
      refuse = "D1_ERROR: no such column";
      const { queries } = await read(oauth, query);
      expect(queries[0]).not.toHaveProperty("retryable");
      expect(queries).not.toMatchObject([{ code: "temporarily_unavailable" }]);
    } finally {
      refuse = undefined;
    }
  });
});
