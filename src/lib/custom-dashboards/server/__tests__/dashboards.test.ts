// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";

import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createFreshSchemaDatabase,
  createMigratedDatabase,
} from "@/../scripts/schema/database";
import { dispatchApiV1CoreRoute } from "@/lib/api-v1/application/core-dispatcher";
import {
  canvasDashboardDetailQueryOptions,
  createCanvasDashboard,
  getCanvasDashboard,
  readCanvasCard,
  updateCanvasDashboard,
} from "@/lib/custom-dashboards/client/api";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/contract/canvas-http";
import {
  DASHBOARD_CONFIG_VERSION,
  dashboardConfigSchema,
  type DataSource,
} from "@/lib/custom-dashboards/contract/config";
import {
  dashboardConfigV2Schema,
  migrateDashboardConfigV1,
} from "@/lib/custom-dashboards/contract/config-v2";
import { demoOverviewConfig } from "@/lib/custom-dashboards/presets/__tests__/answers";
import { handleDashboards } from "@/lib/custom-dashboards/server/dashboards";
import {
  dashboardReferences,
  scanVisibleDashboardReferences,
} from "@/lib/custom-dashboards/server/references";
import {
  type DashboardAccess,
  runDashboardResource,
} from "@/lib/custom-dashboards/server/resource-service";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";

const databases = new Set<DatabaseSync>();
afterEach(() => {
  for (const database of databases) database.close();
  databases.clear();
});

function session(userId: string): EdgeSessionClaims {
  return {
    userId,
    username: userId,
    displayName: userId,
    systemRole: "user",
    exp: 9_999_999_999,
  };
}

function fixture(schemaSource: "migrated" | "fresh" = "migrated") {
  const database =
    schemaSource === "fresh"
      ? createFreshSchemaDatabase()
      : createMigratedDatabase();
  databases.add(database);
  const user = database.prepare(
    "INSERT INTO users (id,email,username,name) VALUES (?,?,?,?)",
  );
  for (const id of ["owner", "admin", "member", "limited", "outsider"])
    user.run(id, `${id}@example.test`, id, id.toUpperCase());
  const team = database.prepare(
    "INSERT INTO teams (id,name,slug,owner_user_id) VALUES (?,?,?,?)",
  );
  team.run("team-a", "A", "a", "owner");
  team.run("team-b", "B", "b", "outsider");
  const member = database.prepare(
    "INSERT INTO team_members (team_id,user_id,role,site_ids_json) VALUES (?,?,?,?)",
  );
  member.run("team-a", "owner", "owner", "[]");
  member.run("team-a", "admin", "admin", "[]");
  member.run("team-a", "member", "member", "[]");
  member.run("team-a", "limited", "member", '["site-a1"]');
  member.run("team-b", "outsider", "owner", "[]");
  const site = database.prepare(
    "INSERT INTO sites (id,team_id,name,domain) VALUES (?,?,?,?)",
  );
  site.run("site-a1", "team-a", "A1", "a1.test");
  site.run("site-a2", "team-a", "A2", "a2.test");
  site.run("site-b1", "team-b", "B1", "b1.test");
  const env = { DB: createSqliteD1Database(database) } as unknown as Env;
  return { database, env };
}

function configFor(siteId: string) {
  const config = demoOverviewConfig();
  return {
    ...config,
    cards: config.cards.map((card) => ({
      ...card,
      slots: Object.fromEntries(
        Object.entries(card.slots).map(([key, slot]) => [
          key,
          {
            ...slot,
            bindings: slot.bindings.map((binding) => ({
              ...binding,
              source: { type: "site", siteId },
            })),
          },
        ]),
      ),
    })),
  };
}

async function call(
  env: Env,
  userId: string,
  method: string,
  options: { id?: string; body?: unknown; query?: string } = {},
) {
  const response = await handleDashboards(
    new Request(
      `https://app.test/api/private/dashboards${options.id ? `/${options.id}` : ""}${options.query ?? ""}`,
      {
        method,
        ...(options.body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(options.body),
            }),
      },
    ),
    env,
    { session: session(userId), dashboardId: options.id },
  );
  return {
    status: response.status,
    json: (await response.json()) as Record<string, any>,
  };
}

async function createTeamDashboard(
  env: Env,
  userId: string,
  visibility: "private" | "team",
  siteId = "site-a1",
) {
  const created = await call(env, userId, "POST", {
    body: {
      teamId: "team-a",
      name: `${userId} ${visibility}`,
      visibility,
      config: configFor(siteId),
    },
  });
  expect(created.status).toBe(201);
  return created.json.dashboard as { id: string; revision: number };
}

function persistedScopedConfig(
  source: Exclude<DataSource, { type: "site" }>,
  cardIds: readonly string[],
) {
  return dashboardConfigV2Schema.parse({
    version: 2,
    defaults: {},
    layout: {
      baseColumns: 6,
      items: cardIds.map((cardId) => ({ cardId, size: "cube" })),
    },
    cards: cardIds.map((id) => ({
      id,
      queries: [
        {
          kind: "explore",
          id: "visit-count",
          source,
          context: { filterMode: "inherit" },
          definition: {
            source: "visit",
            measures: [{ id: "views", operation: "metric", metric: "views" }],
          },
        },
      ],
      transforms: [],
      visualization: {
        mode: "preset",
        presetId: "metric",
        presetVersion: 1,
        bindings: { value: [{ datasetId: "visit-count", fieldId: "views" }] },
      },
    })),
  });
}

function insertScopedDashboard(
  database: DatabaseSync,
  id: string,
  ownerId: string,
  teamId: string,
  source: Exclude<DataSource, { type: "site" }>,
  cardIds: readonly string[] = ["scoped-card"],
) {
  const config = persistedScopedConfig(source, cardIds);
  database
    .prepare(
      "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,?,?,'private','Scoped',?,?,1)",
    )
    .run(id, ownerId, teamId, JSON.stringify(config), config.version);
  return config;
}

const factStatement =
  /\b(?:visits|events|visit_hourly_rollups|event_hourly_rollups)\b/i;

describe("dashboard resource API", () => {
  it("reads a persisted scoped card alone and in a batch with its exact current scope", async () => {
    const { database, env } = fixture();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const instrumented = {
      ...env,
      DB: createSqliteD1Database(database, trace),
    };
    const id = "12345678-1234-4123-8123-123456789abc";
    const config = insertScopedDashboard(
      database,
      id,
      "member",
      "team-a",
      {
        type: "sites",
        siteIds: ["site-a2", "site-a1"],
      },
      ["scoped-card", "same-query-card"],
    );
    insertScopedDashboard(
      database,
      "12345678-1234-4123-8123-123456789abe",
      "admin",
      "team-a",
      { type: "team", teamId: "team-a" },
      ["another-private-card"],
    );
    const saved = () =>
      database
        .prepare(
          "SELECT config_json,config_version,revision FROM dashboards WHERE id=?",
        )
        .get(id);
    const before = saved();
    database.exec(
      "INSERT INTO site_identities(site_id) VALUES ('site-a1'), ('site-a2'), ('site-b1')",
    );
    const now = Date.now();
    const insert = database.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,?1,?1,?1,?2,?3,?3,'complete','fixture.test' FROM site_identities WHERE site_id=?4",
    );
    expect(
      insert.run("a1-current", "/match", now - 1000, "site-a1").changes,
    ).toBe(1);
    expect(
      insert.run("a2-current", "/other", now - 2500, "site-a2").changes,
    ).toBe(1);
    expect(
      insert.run("a2-previous", "/match", now - 12500, "site-a2").changes,
    ).toBe(1);
    expect(
      insert.run("separate-team", "/match", now - 1500, "site-b1").changes,
    ).toBe(1);
    const get = (query: string, who = "member") =>
      handleDashboards(
        new Request("https://app.test/api/private/dashboards/" + id + query),
        instrumented,
        { dashboardId: id, session: session(who) },
      );
    const listing = await call(instrumented, "member", "GET", {
      query: "?teamId=team-a",
    });
    expect(listing.status).toBe(200);
    expect(listing.json.items).toEqual([
      expect.objectContaining({
        id,
        canEdit: true,
        canDelete: true,
      }),
    ]);
    expect(listing.json.items[0]).not.toHaveProperty("config");
    const detail = await get("?configVersion=2");
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({
      dashboard: { id, configVersion: 2, config, canEdit: true },
    });
    const selection = {
      timeRange: {
        kind: "absolute",
        from: new Date(now - 10000).toISOString(),
        to: new Date(now).toISOString(),
        timeZone: "UTC",
      },
      reference: { mode: "previous", filterDsl: 'page.path eq "/match"' },
    } as const;
    const query =
      "?" +
      new URLSearchParams({
        configVersion: "2",
        view: "data",
        cardId: "scoped-card",
        timeRange: JSON.stringify(selection.timeRange),
        reference: JSON.stringify(selection.reference),
      });
    const countFacts = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql)).length;
    expect(countFacts()).toBe(0);
    const read = await get(query);
    expect(read.status).toBe(200);
    const values = (value: number) => ({
      rows: [{ values: { views: { kind: "value", value } } }],
    });
    expect(await read.json()).toMatchObject({
      data: {
        status: "ok",
        queries: [
          {
            status: "ok",
            current: values(2),
            reference: values(1),
          },
        ],
      },
    });
    const singleFactReads = countFacts();
    expect(singleFactReads).toBeGreaterThan(0);
    const batchQuery = (ids: readonly string[]) => {
      const params = new URLSearchParams(query);
      params.set("view", "data-batch");
      params.delete("cardId");
      for (const requested of ids) params.append("cardId", requested);
      return "?" + params;
    };
    const requestedIds = [
      "same-query-card",
      "does-not-exist",
      "another-private-card",
      "scoped-card",
    ];
    const readsBeforeBatch = countFacts();
    const batch = await get(batchQuery(requestedIds));
    expect(batch.status).toBe(200);
    expect(batch.headers.get("content-type")).toContain("application/json");
    const result = (await batch.json()) as {
      cards: { cardId: string; data?: unknown; error?: unknown }[];
    };
    expect(result.cards.map(({ cardId }) => cardId)).toEqual(requestedIds);
    for (const index of [0, 3])
      expect(result.cards[index]).toMatchObject({
        data: {
          status: "ok",
          queryLimit: 8,
          queries: [
            {
              status: "ok",
              current: values(2),
              reference: values(1),
            },
          ],
        },
      });
    for (const index of [1, 2])
      expect(result.cards[index]).toEqual({
        cardId: requestedIds[index],
        error: { status: 404, code: "dashboard_not_found" },
      });
    // Identical current/reference reads are shared across both cards. A
    // nonexistent or other-dashboard ID cannot trigger additional fact reads.
    expect(countFacts() - readsBeforeBatch).toBe(singleFactReads);

    const readsBeforeInvalid = countFacts();
    for (const invalidIds of [
      [],
      ["scoped-card", "scoped-card"],
      Array.from({ length: 13 }, (_, index) => "card-" + index),
    ])
      expect((await get(batchQuery(invalidIds))).status).toBe(400);
    expect((await get(batchQuery(requestedIds), "owner")).status).toBe(404);
    expect(countFacts()).toBe(readsBeforeInvalid);

    const foreign = await get(query, "owner");
    expect(foreign.status).toBe(404);
    expect(JSON.stringify(await foreign.json())).not.toContain("site-a2");

    database
      .prepare(
        "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
      )
      .run('["site-a1"]');
    trace.preparedSql.length = 0;
    const revoked = await get(query);
    expect(await revoked.json()).toMatchObject({
      data: { status: "unavailable", datasets: [] },
    });
    const revokedBatch = await get(batchQuery(["scoped-card"]));
    expect(await revokedBatch.json()).toMatchObject({
      cards: [{ data: { status: "unavailable", datasets: [] } }],
    });
    expect(
      trace.preparedSql.some((statement) => factStatement.test(statement)),
    ).toBe(false);
    expect(saved()).toEqual(before);
  });

  it("uses one grouped read only for proven raw fixed views, preserving legacy rollup and filters", async () => {
    const { database, env } = fixture();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const traced = { ...env, DB: createSqliteD1Database(database, trace) };
    const sites = Array.from({ length: 51 }, (_, i) => "site-a" + (i + 1));
    const insertSite = database.prepare(
      "INSERT INTO sites(id,team_id,name,domain) VALUES(?,'team-a',?,?)",
    );
    const identity = database.prepare(
      "INSERT INTO site_identities(site_id) VALUES(?)",
    );
    database.exec("BEGIN");
    for (const [index, site] of sites.entries()) {
      if (index >= 2) insertSite.run(site, site, site + ".test");
      identity.run(site);
    }
    identity.run("site-b1");
    database.exec("COMMIT");
    const membership = database.prepare(
      "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
    );
    membership.run(JSON.stringify(sites));

    const hour = 3_600_000;
    const h = Math.floor((Date.now() - 10 * hour) / hour);
    const start = h * hour + 15 * 60_000;
    const end = start + 2 * hour;
    const current = (h + 1) * hour + 60_000;
    const reference = start - hour;
    const visit = database.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,?1,'same-local-session','same-local-visitor',?2,?3,?3,'complete','fixture.test' FROM site_identities WHERE site_id=?4",
    );
    for (const site of sites) visit.run("now-" + site, "/shown", current, site);
    visit.run("excluded-start", "/shown", end, sites[0]);
    visit.run("excluded-prior-boundary", "/ref", start - 1, sites[0]);
    visit.run("foreign", "/shown", start, "site-b1");
    visit.run("true-reference", "/ref", reference, sites[1]);
    visit.run("false-reference-a", "/shown", reference, sites[0]);
    visit.run("false-reference-b", "/shown", reference, sites[1]);

    const id = "12345678-1234-4123-8123-123456789ad1";
    const cardId = "fixed-views";
    const config = (source: DataSource) => ({
      version: 2,
      defaults: {},
      layout: { baseColumns: 6, items: [{ cardId, size: "cube" }] },
      cards: [
        {
          id: cardId,
          queries: [
            {
              id: "q",
              kind: "fixed",
              source,
              context: { filterMode: "inherit" },
              definitionId: "traffic.views",
              shape: "scalar",
            },
          ],
          transforms: [],
          visualization: {
            mode: "preset",
            presetId: "metric",
            presetVersion: 1,
            bindings: { value: [{ datasetId: "q", fieldId: "value" }] },
          },
        },
      ],
    });
    const insertDashboard = database.prepare(
      "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,'member','team-a','private','Fixed views',?,2,1)",
    );
    const rawSource = (count: number): DataSource => ({
      type: "sites",
      siteIds: sites.slice(0, count).reverse(),
    });
    insertDashboard.run(
      id,
      JSON.stringify(dashboardConfigV2Schema.parse(config(rawSource(2)))),
    );
    const update = database.prepare(
      "UPDATE dashboards SET config_json=? WHERE id=?",
    );
    const use = (source: DataSource) =>
      update.run(JSON.stringify(config(source)), id);
    const timeRange = (from: number, to: number) => ({
      kind: "absolute",
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      timeZone: "Asia/Kathmandu",
    });
    const read = (other: Record<string, string> = {}) => {
      trace.preparedSql.length = 0;
      trace.bindings.length = 0;
      return call(traced, "member", "GET", {
        id,
        query:
          "?" +
          new URLSearchParams({
            configVersion: "2",
            view: "data",
            cardId,
            timeRange: JSON.stringify(timeRange(start, end)),
            ...other,
          }),
      });
    };
    const refs = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql));
    const snapshot = (value: number, from = start, to = end) => ({
      rows: [{ values: { value: { kind: "value", value } } }],
      totals: { value: { kind: "value", value } },
      columns: [{ id: "value", unit: "count" }],
      metadata: {
        factSource: "fixed",
        completeness: "complete",
        precision: "exact",
        window: { fromMs: from, toMs: to, timeZone: "Asia/Kathmandu" },
      },
    });
    const oracle = (ids: string[]) =>
      database
        .prepare(
          "SELECT count(*) AS n FROM visits WHERE site_id IN (" +
            ids.map(() => "?").join(",") +
            ") AND started_at>=? AND started_at<?",
        )
        .get(...ids, start, end)?.n;

    use({ type: "site", siteId: sites[0]! });
    const single = await read();
    expect(single.status).toBe(200);
    expect(single.json.data).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      queryLimit: 8,
      datasets: [snapshot(1)],
    });
    expect(refs()).toHaveLength(1);
    expect(refs()[0]).not.toContain("overview_raw_admission");

    for (const count of [2, 9, 50]) {
      use(rawSource(count));
      const raw = await read();
      expect(oracle(sites.slice(0, count))).toBe(count);
      expect(raw.status).toBe(200);
      expect(raw.json.data).toMatchObject({
        status: "ok",
        queriesExecuted: 1,
        queryLimit: 8,
        datasets: [
          {
            ...snapshot(count),
            metadata: {
              ...snapshot(count).metadata,
              provenance: "fixed",
              provider: {
                approximateVisitors: true,
                sources: Array.from({ length: count }, () => ({
                  source: "raw",
                  filterScope: { resolved: "event" },
                })),
              },
            },
          },
        ],
      });
      expect(refs()).toHaveLength(1);
      expect(refs()[0]).toContain("overview_raw_admission");
      expect(refs()[0]).toContain("CROSS JOIN visits");
      expect(trace.bindings.every((binding) => binding.length <= 100)).toBe(
        true,
      );
      expect(
        trace.preparedSql.every(
          (sql) => Buffer.byteLength(sql, "utf8") <= 100000,
        ),
      ).toBe(true);
    }

    const rawCompare = await read({
      reference: JSON.stringify({ mode: "previous" }),
    });
    expect(rawCompare.json.data).toMatchObject({
      status: "ok",
      queriesExecuted: 2,
      queryLimit: 8,
      datasets: [snapshot(50)],
      referenceDatasets: [snapshot(3, start - (end - start) - 1, start - 1)],
    });
    expect(refs()).toHaveLength(2);
    expect(refs().every((sql) => sql.includes("overview_raw_admission"))).toBe(
      true,
    );

    use(rawSource(9));
    const unavailableReference = await read({
      reference: JSON.stringify({
        mode: "previous",
        filterDsl: 'page.path eq "/ref"',
      }),
    });
    expect(unavailableReference.json.data).toMatchObject({
      status: "partial",
      queriesExecuted: 1,
      datasets: [snapshot(9)],
      referenceDatasets: [],
      queries: [
        { status: "partial", referenceReason: "query_budget_exceeded" },
      ],
    });
    expect(refs()).toHaveLength(1);

    use(rawSource(2));
    const comparison = await read({
      filterDsl: 'page.path eq "/shown"',
      reference: JSON.stringify({
        mode: "previous",
        filterDsl: 'page.path eq "/ref"',
      }),
    });
    expect(comparison.json.data).toMatchObject({
      status: "ok",
      queriesExecuted: 4,
      queryLimit: 8,
      datasets: [snapshot(2)],
      referenceDatasets: [snapshot(1, start - (end - start) - 1, start - 1)],
    });
    expect(refs()).toHaveLength(4);
    expect(refs().some((sql) => sql.includes("overview_raw_admission"))).toBe(
      false,
    );

    const emptyStart = end + 1000;
    const emptyEnd = emptyStart + 1000;
    const empty = await read({
      timeRange: JSON.stringify(timeRange(emptyStart, emptyEnd)),
    });
    expect(empty.json.data).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      datasets: [snapshot(0, emptyStart, emptyEnd)],
    });
    expect(refs()).toHaveLength(1);

    // Half-open raw edges and an authoritative complete hour must never be
    // counted together with the raw shadow Visit inside that covered hour.
    visit.run("prefix-a", "/shown", start, sites[0]);
    visit.run("suffix-a", "/shown", (h + 2) * hour + 1000, sites[0]);
    database
      .prepare(
        "INSERT INTO visit_hourly_aggregation_state(site_id,site_pk,aggregated_until_hour) SELECT site_id,site_pk,?1 FROM site_identities WHERE site_id=?2",
      )
      .run(h + 1, sites[0]);
    database
      .prepare(
        "INSERT INTO visit_hourly_rollups(site_id,site_pk,hour_bucket,views,input_cutoff_ms) SELECT site_id,site_pk,?1,4,?2 FROM site_identities WHERE site_id=?3",
      )
      .run(h + 1, (h + 2) * hour, sites[0]);
    use({ type: "site", siteId: sites[0]! });
    expect((await read()).json.data.datasets).toMatchObject([snapshot(6)]);
    use(rawSource(2));
    const mixed = await read();
    expect(oracle(sites.slice(0, 2))).toBe(4);
    expect(mixed.json.data).toMatchObject({
      status: "ok",
      queriesExecuted: 2,
      datasets: [
        {
          ...snapshot(7),
          metadata: {
            ...snapshot(7).metadata,
            provider: { sources: [{ source: "raw" }, { source: "rollup" }] },
          },
        },
      ],
    });
    expect(refs().some((sql) => sql.includes("visit_hourly_rollups"))).toBe(
      true,
    );
    expect(refs().some((sql) => sql.includes("overview_raw_admission"))).toBe(
      false,
    );
    use(rawSource(8));
    expect((await read()).json.data).toMatchObject({
      status: "ok",
      queriesExecuted: 8,
      queryLimit: 8,
      datasets: [snapshot(13)],
    });
    expect(refs().some((sql) => sql.includes("overview_raw_admission"))).toBe(
      false,
    );
    use(rawSource(9));
    expect((await read()).json.data).toMatchObject({
      status: "unavailable",
      queriesExecuted: 0,
      queries: [{ status: "error", code: "query_budget_exceeded" }],
      datasets: [],
    });
    expect(refs()).toHaveLength(0);

    use(rawSource(51));
    expect((await read()).status).toBe(422);
    expect(refs()).toHaveLength(0);

    use({ type: "sites", siteIds: [sites[0]!, "site-b1"] });
    const foreign = await read();
    expect(foreign.json.data).toMatchObject({
      datasets: [],
      queries: [{ status: "error", code: "capability-denied" }],
    });
    expect(refs()).toHaveLength(0);
    use(rawSource(2));
    membership.run(JSON.stringify([sites[0]]));
    const revoked = await read();
    expect(revoked.json.data).toMatchObject({
      datasets: [],
      queries: [{ status: "error", code: "capability-denied" }],
    });
    expect(refs()).toHaveLength(0);
  });

  it("schedules an authorized existing private metric-list draft without changing full card results or saving", async () => {
    const { database, env } = fixture();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const binding = createSqliteD1Database(database, trace);
    const traced = { ...env, DB: binding };
    const now = Date.parse("2026-12-17T00:30:00Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const membership = database.prepare(
      "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='limited'",
    );
    membership.run('["site-a1","site-a2"]');
    database.exec(
      "INSERT INTO sites(id,team_id,name,domain) VALUES('site-a3','team-a','A3','a3.test')",
    );
    database.exec(
      "INSERT INTO site_identities(site_id) VALUES('site-a1'),('site-a2'),('site-b1')",
    );
    const insert = database.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,?1,?1,?1,'/',?2,?2,'complete','fixture.test' FROM site_identities WHERE site_id=?3",
    );
    for (const [siteId, keys] of [
      ["site-a1", ["a1", "a2", "a3"]],
      ["site-a2", ["b1"]],
      ["site-b1", ["foreign"]],
    ] as const)
      for (const key of keys) insert.run(key, now - 60_000, siteId);
    insert.run("exclusive", now, "site-a2");
    const scalar = (id: string, siteId: string, measureId = "Views") => ({
      kind: "explore",
      id,
      source: { type: "site", siteId },
      context: { filterMode: "inherit" },
      definition: {
        source: "visit",
        measures: [{ id: measureId, operation: "metric", metric: "views" }],
      },
    });
    const cardId = "native-metric-draft";
    const config = dashboardConfigV2Schema.parse({
      version: 2,
      defaults: { comparison: { mode: "off" } },
      layout: { baseColumns: 6, items: [{ cardId, size: "fat" }] },
      cards: [
        {
          id: cardId,
          queries: [scalar("First", "site-a1"), scalar("Second", "site-a2")],
          transforms: [
            {
              kind: "project",
              id: "Left",
              inputs: ["First"],
              params: {
                fields: [{ fieldId: "Views", as: "SiteA", label: "Site A" }],
              },
            },
            {
              kind: "align",
              id: "Both",
              inputs: ["Left", "Second"],
              params: {
                mode: "inner",
                matchAbsent: "never",
                broadcast: "right",
                keys: [],
                rightFields: [{ fieldId: "Views", as: "SiteB" }],
              },
            },
          ],
          visualization: {
            mode: "preset",
            presetId: "metric-list",
            presetVersion: 1,
            bindings: {
              values: [
                { datasetId: "Both", fieldId: "SiteA" },
                { datasetId: "Both", fieldId: "SiteB" },
              ],
            },
          },
        },
      ],
    });
    const timeRange = {
      kind: "absolute",
      from: new Date(now - 600_000).toISOString(),
      to: new Date(now).toISOString(),
      timeZone: "UTC",
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstEntered!: () => void;
    const startedFirst = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    let finishedFirst = false;
    const seen: string[] = [];
    const prepare = binding.prepare.bind(binding);
    const intercepted = vi.spyOn(binding, "prepare");
    try {
      const created = await call(traced, "limited", "POST", {
        body: {
          teamId: "team-a",
          name: "Private metric draft",
          visibility: "private",
          config,
        },
      });
      expect(created.status).toBe(201);
      const id = created.json.dashboard.id as string;
      const readRow = database.prepare(
        "SELECT config_json,config_version,revision FROM dashboards WHERE id=?",
      );
      const before = readRow.get(id);
      const query = "?configVersion=2&view=data&cardId=" + cardId;
      const snapshotRead =
        query + "&timeRange=" + encodeURIComponent(JSON.stringify(timeRange));
      trace.preparedSql.length = 0;
      const saved = await call(traced, "limited", "GET", {
        id,
        query: snapshotRead,
      });
      expect(saved.status).toBe(200);
      expect(
        trace.preparedSql.filter((sql) => factStatement.test(sql)),
      ).toHaveLength(4);

      trace.preparedSql.length = 0;
      intercepted.mockImplementation((sql) => {
        const statement = prepare(sql);
        if (!/SELECT count\(\*\) AS n FROM \(SELECT 1 FROM visits/i.test(sql))
          return statement;
        const bind = statement.bind.bind(statement);
        const all = statement.all.bind(statement);
        let site = "";
        statement.bind = (...args: unknown[]) => {
          site = String(args[0]);
          return bind(...args);
        };
        statement.all = async function <T>() {
          // Sequence the trace, not the scheduler: both reads must enter
          // while the first cannot finish. SQLite preparation order may vary.
          if (site === "site-a2") await startedFirst;
          seen.push(site);
          if (site === "site-a1") {
            firstEntered();
            await gate;
            finishedFirst = true;
          }
          return all<T>();
        };
        return statement;
      });
      const pending = call(traced, "limited", "POST", {
        id,
        query,
        body: { config, timeRange },
      });
      try {
        await vi.waitFor(() => expect(seen).toEqual(["site-a1", "site-a2"]));
        expect(finishedFirst).toBe(false);
      } finally {
        firstEntered();
        release();
      }
      const preview = await pending;
      intercepted.mockRestore();
      expect(preview.status).toBe(200);
      expect(preview.json.data).toEqual(saved.json.data);
      expect(
        preview.json.data.datasets.map(({ id }: { id: string }) => id),
      ).toEqual(["First", "Second", "Left", "Both"]);
      expect(preview.json.data.datasets[3]?.rows).toEqual([
        {
          key: [],
          values: {
            SiteA: { kind: "value", value: 3 },
            SiteB: { kind: "value", value: 1 },
          },
        },
      ]);
      expect(
        trace.preparedSql.filter((sql) => factStatement.test(sql)),
      ).toHaveLength(4);
      expect(readRow.get(id)).toEqual(before);

      // Pruning would remove an editor-visible dataset in this other,
      // otherwise legal draft. Keep the existing full-card read instead.
      const fallback = structuredClone(config);
      fallback.cards[0]!.queries.push(
        dashboardConfigV2Schema.parse({
          ...config,
          cards: [
            {
              ...config.cards[0]!,
              queries: [
                ...config.cards[0]!.queries,
                scalar("Extra", "site-a2", "UnusedViews"),
              ],
            },
          ],
        }).cards[0]!.queries[2]!,
      );
      trace.preparedSql.length = 0;
      const full = await call(traced, "limited", "POST", {
        id,
        query,
        body: { config: fallback, timeRange },
      });
      expect(full.status).toBe(200);
      expect(
        full.json.data.datasets.map(({ id }: { id: string }) => id),
      ).toEqual(["First", "Second", "Extra", "Left", "Both"]);
      expect(
        trace.preparedSql.filter((sql) => factStatement.test(sql)),
      ).toHaveLength(6);
      expect(readRow.get(id)).toEqual(before);

      trace.preparedSql.length = 0;
      expect(
        (
          await call(traced, "member", "POST", {
            id,
            query,
            body: { config, timeRange },
          })
        ).status,
      ).toBe(404);
      expect(
        trace.preparedSql.filter((sql) => factStatement.test(sql)),
      ).toHaveLength(0);
      membership.run('["site-a3"]');
      trace.preparedSql.length = 0;
      const revoked = await call(traced, "limited", "POST", {
        id,
        query,
        body: { config, timeRange },
      });
      expect(revoked.status).toBe(200);
      expect(revoked.json.data).toMatchObject({
        status: "unavailable",
        queriesExecuted: 0,
        datasets: [],
        queries: [
          { queryId: "First", status: "error", code: "capability-denied" },
          { queryId: "Second", status: "error", code: "capability-denied" },
        ],
      });
      expect(
        trace.preparedSql.filter((sql) => factStatement.test(sql)),
      ).toHaveLength(0);
      expect(readRow.get(id)).toEqual(before);
    } finally {
      release();
      intercepted.mockRestore();
      clock.mockRestore();
    }
  });

  it.each([
    ["sessions", "site-local-distinct-session-count-sum", 4],
    ["visitors", "site-local-distinct-visitor-count-sum", 3],
  ] as const)(
    "reads exact scoped %s across disjoint site identities, not across time",
    async (metric, semanticType, teamValue) => {
      const { database, env } = fixture();
      const addSite = database.prepare(
        "INSERT INTO sites(id,team_id,name,domain) VALUES (?,'team-a','Same name',?)",
      );
      for (let i = 3; i <= 100; i++)
        addSite.run("site-a" + i, "p" + i + ".test");
      database.exec(
        "INSERT INTO site_identities(site_id) SELECT id FROM sites",
      );
      const put = database.prepare(
        "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,?,?,?,'/count',?,?,'complete','fixture.test' FROM site_identities WHERE site_id=?",
      );
      const now = Date.now();
      for (const [site, id, when, sessionId, visitorId] of [
        ["site-a1", "a-early", -8000, "s", "v"],
        ["site-a1", "a-late", -2000, "s", "v"],
        ["site-a2", "b-now", -4000, "s", "v"],
        ["site-a99", "last-now", -3000, "s", "v"],
        ["site-a99", "last-second-session", -2000, "s2", "v"],
        ["site-a3", "blank", -5000, " ", " "],
        ["site-a2", "b-reference", -15000, "s", "v"],
        ["site-a1", "a-end-is-exclusive", 0, "skip", "skip"],
        ["site-b1", "outside", -4000, "s", "v"],
      ] as const) {
        expect(
          put.run(id, sessionId, visitorId, now + when, now + when, site)
            .changes,
        ).toBe(1);
      }
      const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
      const traced = { ...env, DB: createSqliteD1Database(database, trace) };
      const cardId = "identity";
      const definition = {
        source: "visit" as const,
        measures: [{ id: "views", operation: "metric" as const, metric }],
      };
      const stored = (source: Exclude<DataSource, { type: "site" }>) => {
        const config = persistedScopedConfig(source, [cardId]);
        const [card] = config.cards;
        return JSON.stringify(
          dashboardConfigV2Schema.parse({
            ...config,
            cards: [
              { ...card, queries: [{ ...card!.queries[0], definition }] },
            ],
          }),
        );
      };
      const storedId = "12345678-1234-4123-8123-123456789ae4";
      database
        .prepare(
          "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES (?,'member','team-a','private','Identity',?,2,1)",
        )
        .run(storedId, stored({ type: "team", teamId: "team-a" }));

      const updateTime = (from: number, to: number) => ({
        kind: "absolute",
        from: new Date(now + from).toISOString(),
        to: new Date(now + to).toISOString(),
        timeZone: "UTC",
      });
      const read = (from: number, to: number, compare = false) =>
        call(traced, "member", "GET", {
          id: storedId,
          query:
            "?" +
            new URLSearchParams({
              configVersion: "2",
              view: "data",
              cardId,
              timeRange: JSON.stringify(updateTime(from, to)),
              ...(compare
                ? { reference: JSON.stringify({ mode: "previous" }) }
                : {}),
            }),
        });
      const dataset = (value: number) =>
        expect.objectContaining({
          rows: [{ key: [], values: { views: { kind: "value", value } } }],
          columns: [
            expect.objectContaining({
              id: "views",
              aggregation: metric,
              unit: null,
              additivity: "non-additive",
              semanticType,
            }),
          ],
          metadata: expect.objectContaining({
            precision: "exact",
            totalBasis: "scalar",
            grain: "visit",
          }),
        });
      trace.preparedSql.length = 0;
      const empty = await read(-10000, 0);
      expect(empty.json.data.datasets).toEqual([
        expect.objectContaining({ rows: [] }),
      ]);
      expect(trace.preparedSql.some((sql) => factStatement.test(sql))).toBe(
        false,
      );
      database
        .prepare(
          "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
        )
        .run(
          JSON.stringify(
            Array.from({ length: 100 }, (_, i) => "site-a" + (i + 1)),
          ),
        );
      trace.preparedSql.length = 0;
      const whole = await read(-10000, 0, true);
      expect(whole.status).toBe(200);
      expect(whole.json.data).toMatchObject({
        status: "ok",
        datasets: [dataset(teamValue)],
        referenceDatasets: [dataset(1)],
      });
      for (const d of [
        ...whole.json.data.datasets,
        ...whole.json.data.referenceDatasets,
      ])
        expect(d.metadata).not.toHaveProperty("additivePartitionFields");
      // 100 sites cross the binding limit in each window; there are exactly
      // four set-based fact statements per side, not a statement per site.
      expect(
        trace.preparedSql.filter((sql) => factStatement.test(sql)),
      ).toHaveLength(8);
      expect(trace.bindings.every((values) => values.length <= 100)).toBe(true);
      expect((await read(-10000, -5000)).json.data.datasets).toEqual([
        dataset(1),
      ]);
      expect((await read(-5000, 0)).json.data.datasets).toEqual([
        dataset(teamValue),
      ]);

      const change = (siteIds: string[]) =>
        database
          .prepare("UPDATE dashboards SET config_json=? WHERE id=?")
          .run(stored({ type: "sites", siteIds }), storedId);
      const explicit = Array.from(
        { length: 49 },
        (_, i) => "site-a" + (i + 1),
      ).concat("site-a99");
      change(explicit);
      trace.preparedSql.length = 0;
      expect((await read(-10000, 0)).json.data.datasets).toEqual([
        dataset(teamValue),
      ]);
      expect(
        trace.preparedSql.filter((sql) => factStatement.test(sql)),
      ).toHaveLength(2);
      change(["site-a1", "site-a2"]);
      expect((await read(-10000, 0)).json.data.datasets).toEqual([dataset(2)]);
      expect((await read(-30000, -20000)).json.data.datasets).toEqual([
        dataset(0),
      ]);
    },
  );

  it("returns typed empty for a readable persisted team source with no sites", async () => {
    const { database, env } = fixture();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const instrumented = {
      ...env,
      DB: createSqliteD1Database(database, trace),
    };
    database.exec(
      "INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('empty-team','Empty','empty-team','owner'); INSERT INTO team_members(team_id,user_id,role,site_ids_json) VALUES ('empty-team','owner','owner','[]')",
    );
    const id = "12345678-1234-4123-8123-123456789abd";
    insertScopedDashboard(database, id, "owner", "empty-team", {
      type: "team",
      teamId: "empty-team",
    });
    const response = await call(instrumented, "owner", "GET", {
      id,
      query: "?configVersion=2&view=data&cardId=scoped-card",
    });
    expect(response.status).toBe(200);
    expect(response.json.data).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      datasets: [{ columns: [{ id: "views" }], rows: [] }],
    });
    expect(
      trace.preparedSql.some((statement) => factStatement.test(statement)),
    ).toBe(false);
  });

  it("carries portable Canvas ownership, persisted revisions and legacy SSR definitions through the real client", async () => {
    const { database, env } = fixture();
    const legacy = dashboardConfigSchema.parse(configFor("site-a1"));
    const config = migrateDashboardConfigV1(legacy);
    const client = new QueryClient();
    let actor = "owner";
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url, init) => {
        const request = new Request(
          new URL(String(url), "https://app.test"),
          init,
        );
        const path = new URL(request.url);
        expect(path.searchParams.get("configVersion")).toBe("2");
        const dashboardId = path.pathname.split("/")[4];
        return handleDashboards(request, env, {
          session: session(actor),
          ...(dashboardId ? { dashboardId } : {}),
        });
      });
    try {
      const { dashboard } = await createCanvasDashboard({
        teamId: "team-a",
        visibility: "private",
        name: "Portable",
        config,
      });
      expect(dashboard).toMatchObject({
        revision: 1,
        configVersion: 2,
        storedConfigVersion: 2,
        config,
      });
      const { id } = dashboard;
      const options = canvasDashboardDetailQueryOptions(
        "owner",
        id,
        Promise.resolve({
          dashboard: { ...dashboard, configVersion: 1, config: legacy },
        }),
      );
      const before = fetch.mock.calls.length;
      await expect(client.fetchQuery(options)).resolves.toMatchObject({
        dashboard: { id, configVersion: 2, storedConfigVersion: 1, config },
      });
      expect(fetch.mock.calls).toHaveLength(before);
      client.removeQueries({ queryKey: options.queryKey });
      await expect(client.fetchQuery(options)).resolves.toEqual({ dashboard });
      expect(fetch.mock.calls).toHaveLength(before + 1);
      const changed = await updateCanvasDashboard(id, {
        expectedRevision: 1,
        name: "Renamed",
      });
      expect(changed.dashboard).toMatchObject({
        id,
        revision: 2,
        name: "Renamed",
        storedConfigVersion: 2,
      });
      await expect(
        updateCanvasDashboard(id, {
          expectedRevision: 1,
          name: "Losing change",
        }),
      ).rejects.toMatchObject({ status: 409, currentRevision: 2 });
      await expect(getCanvasDashboard(id)).resolves.toEqual(changed);
      actor = "outsider";
      client.removeQueries({ queryKey: options.queryKey });
      const callsBeforeDenied = fetch.mock.calls.length;
      await expect(client.fetchQuery(options)).rejects.toMatchObject({
        status: 404,
      });
      expect(fetch.mock.calls).toHaveLength(callsBeforeDenied + 1);
      expect(
        database
          .prepare("SELECT name,revision FROM dashboards WHERE id=?")
          .get(id),
      ).toEqual({ name: "Renamed", revision: 2 });
    } finally {
      fetch.mockRestore();
      client.clear();
    }
  });

  it("normalizes stored V1 without writes and atomically upgrades only on a configuration edit", async () => {
    const { env, database } = fixture();
    const id = "00000000-0000-4000-8000-000000000050";
    const old = dashboardConfigSchema.parse(configFor("site-a1"));
    const json = JSON.stringify(old);
    database
      .prepare(
        "INSERT INTO dashboards(id,owner_user_id,name,config_json,config_version) VALUES (?,?,?,?,1)",
      )
      .run(id, "owner", "Legacy fixture", json);
    const row = () =>
      database
        .prepare(
          "SELECT config_json, config_version, revision FROM dashboards WHERE id=?",
        )
        .get(id);
    const read = await call(env, "owner", "GET", {
      id,
      query: "?configVersion=2",
    });
    expect(read.status).toBe(200);
    expect(read.json.dashboard).toMatchObject({
      configVersion: 2,
      storedConfigVersion: 1,
      revision: 1,
    });
    expect(row()).toMatchObject({
      config_json: json,
      config_version: 1,
      revision: 1,
    });
    expect(
      (await call(env, "owner", "GET", { id })).json.dashboard,
    ).toMatchObject({
      configVersion: 2,
      storedConfigVersion: 1,
      config: read.json.dashboard.config,
    });
    const metadata = await call(env, "owner", "PATCH", {
      id,
      body: { expectedRevision: 1, name: "New title" },
    });
    expect(metadata.status).toBe(200);
    expect(row()).toMatchObject({
      config_json: json,
      config_version: 1,
      revision: 2,
    });
    const write = await call(env, "owner", "PATCH", {
      id,
      body: { expectedRevision: 2, config: read.json.dashboard.config },
    });
    expect(write.status).toBe(200);
    expect(row()).toMatchObject({ config_version: 2, revision: 3 });
    expect(write.json.dashboard).toMatchObject({
      configVersion: 2,
      storedConfigVersion: 2,
      revision: 3,
    });
    const stored = row();
    const downgrade = await call(env, "owner", "PATCH", {
      id,
      body: { expectedRevision: 3, config: old },
    });
    expect(downgrade.status).toBe(409);
    const stale = await call(env, "owner", "PATCH", {
      id,
      body: { expectedRevision: 2, config: read.json.dashboard.config },
    });
    expect(stale.status).toBe(409);
    expect(row()).toEqual(stored);
  });

  it("upgrades an exact-cap V1 to V2 on edit without the options V2 does not use", async () => {
    const { env, database } = fixture();
    const id = "00000000-0000-4000-8000-000000000051";
    const config = dashboardConfigSchema.parse(configFor("site-a1"));
    const card = config.cards[0]!;
    card.visualization.options["opaque"] = "";
    const length = new TextEncoder().encode(JSON.stringify(config)).byteLength;
    card.visualization.options["opaque"] = "x".repeat(262144 - length);
    database
      .prepare(
        "INSERT INTO dashboards(id,owner_user_id,name,config_json,config_version) VALUES (?,?,?,?,1)",
      )
      .run(id, "owner", "Boundary fixture", JSON.stringify(config));
    const read = await call(env, "owner", "GET", {
      id,
      query: "?configVersion=2",
    });
    expect(read.status).toBe(200);
    const response = await call(env, "owner", "PATCH", {
      id,
      body: { expectedRevision: 1, config: read.json.dashboard.config },
    });
    expect(response.status).toBe(200);
    const stored = database
      .prepare("SELECT config_json,config_version FROM dashboards WHERE id=?")
      .get(id) as { config_json: string; config_version: number };
    expect(stored.config_version).toBe(2);
    expect(stored.config_json).not.toContain("xxxx");
  });

  it.each(["migrated", "fresh"] as const)(
    "persists and updates a Canvas V2 dashboard above 262,144 bytes on a %s database",
    async (schemaSource) => {
      const { env, database } = fixture(schemaSource);
      const buildLargeCanvasV2 = (prefix: string) => {
        const cards = Array.from({ length: 240 }, (_, index) => ({
          id: `card-${index}`,
          title: `${prefix} card ${index} ${"t".repeat(90)}`,
          description: `${prefix}-${"d".repeat(480)}`,
          queries: [
            {
              id: `q-${index}`,
              kind: "explore" as const,
              source: { type: "site" as const, siteId: "site-a1" },
              context: { filterMode: "inherit" as const },
              definition: {
                source: "visit" as const,
                measures: [
                  {
                    id: "views",
                    operation: "metric" as const,
                    metric: "views" as const,
                  },
                ],
              },
            },
          ],
          transforms: [],
          visualization: {
            mode: "preset" as const,
            presetId: "metric" as const,
            presetVersion: 1 as const,
            bindings: {
              value: [{ datasetId: `q-${index}`, fieldId: "views" }],
            },
          },
        }));
        return dashboardConfigV2Schema.parse({
          version: 2,
          defaults: {},
          layout: {
            baseColumns: 6,
            items: cards.map((card) => ({
              cardId: card.id,
              size: "cube" as const,
            })),
          },
          cards,
        });
      };

      const initialConfig = buildLargeCanvasV2("initial");
      expect(
        new TextEncoder().encode(JSON.stringify(initialConfig)).byteLength,
      ).toBeGreaterThan(262_144);

      const created = await call(env, "owner", "POST", {
        body: {
          name: "Large Canvas V2",
          teamId: "team-a",
          visibility: "team",
          config: initialConfig,
        },
      });
      expect(created.status).toBe(201);
      const id = created.json.dashboard.id as string;
      const inserted = database
        .prepare(
          "SELECT config_json, config_version, revision FROM dashboards WHERE id = ?",
        )
        .get(id) as {
        config_json: string;
        config_version: number;
        revision: number;
      };
      expect(inserted.config_version).toBe(2);
      expect(inserted.revision).toBe(1);
      expect(inserted.config_json.length).toBeGreaterThan(262_144);

      const updatedConfig = buildLargeCanvasV2("updated");
      expect(
        new TextEncoder().encode(JSON.stringify(updatedConfig)).byteLength,
      ).toBeGreaterThan(262_144);

      const patched = await call(env, "owner", "PATCH", {
        id,
        body: { expectedRevision: 1, config: updatedConfig },
      });
      expect(patched.status).toBe(200);
      const persisted = database
        .prepare(
          "SELECT config_json, config_version, revision FROM dashboards WHERE id = ?",
        )
        .get(id) as {
        config_json: string;
        config_version: number;
        revision: number;
      };
      expect(persisted.config_version).toBe(2);
      expect(persisted.revision).toBe(2);
      expect(persisted.config_json.length).toBeGreaterThan(262_144);
      expect(persisted.config_json).toContain("updated card 0");
    },
  );
  it("rehearses selective SQLite rollback of backed-up V1 config without resetting the revision", async () => {
    const { database, env } = fixture();
    const id = "00000000-0000-4000-8000-000000000180";
    const legacy = dashboardConfigSchema.parse(configFor("site-a1"));
    const backup = { json: JSON.stringify(legacy), version: 1, revision: 1 };
    database
      .prepare(
        "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,'owner','team-a','team','Rollback fixture',?,?,?)",
      )
      .run(id, backup.json, backup.version, backup.revision);

    const canvas = migrateDashboardConfigV1(legacy);
    canvas.cards[0]!.title = "Edited on Canvas";
    const updated = await call(env, "owner", "PATCH", {
      id,
      body: { expectedRevision: backup.revision, config: canvas },
    });
    expect(updated.status).toBe(200);
    expect(updated.json.dashboard).toMatchObject({
      configVersion: 2,
      revision: 2,
    });

    // Offline/isolated operator rehearsal only: never downgrade a newer
    // writer or refund the monotonic revision. No product rollback API.
    const restore = database.prepare(
      "UPDATE dashboards SET config_json=?, config_version=?, revision=revision+1 WHERE id=? AND config_version=2 AND revision=?",
    );
    expect(
      restore.run(backup.json, backup.version, id, backup.revision).changes,
    ).toBe(0);
    expect(restore.run(backup.json, backup.version, id, 2).changes).toBe(1);

    const original = await call(env, "owner", "GET", { id });
    expect(original.status).toBe(200);
    expect(original.json.dashboard).toMatchObject({
      configVersion: 2,
      storedConfigVersion: 1,
      revision: 3,
      config: migrateDashboardConfigV1(legacy),
    });
    expect(
      (
        await call(env, "owner", "PATCH", {
          id,
          body: { expectedRevision: 2, config: canvas },
        })
      ).status,
    ).toBe(409);
    expect(
      database
        .prepare(
          "SELECT config_json,config_version,revision FROM dashboards WHERE id=?",
        )
        .get(id),
    ).toEqual({
      config_json: backup.json,
      config_version: backup.version,
      revision: 3,
    });
  });

  it("applies the header reference to inherited filters only, replacing just the global part", async () => {
    const { database, env } = fixture();
    database.exec(
      "INSERT OR IGNORE INTO site_identities(site_id) VALUES ('site-a1')",
    );
    const sitePk = database
      .prepare("SELECT site_pk FROM site_identities WHERE site_id='site-a1'")
      .get()?.site_pk;
    if (typeof sitePk !== "number") throw Error("Missing site");
    const now = Date.now();
    const hour = 3600000;
    const insert = database.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) VALUES (?,'site-a1',?,?,?,?,?,?,'complete','fixture.test')",
    );
    for (const [id, path, at] of [
      ["current-a", "/current", now - 10000],
      ["current-b", "/current", now - 9000],
      ["reference", "/reference", now - 8000],
      ["past-a", "/current", now - 3 * hour],
      ["past-b", "/reference", now - 3 * hour + 1000],
      ["past-c", "/reference", now - 3 * hour + 2000],
    ] as const)
      insert.run(sitePk, id, id, id, path, at, at);

    const timeRange = {
      kind: "absolute",
      from: new Date(now - 2 * hour).toISOString(),
      to: new Date(now).toISOString(),
      timeZone: "UTC",
    };
    for (const filterMode of ["inherit", "independent"] as const) {
      const config = dashboardConfigSchema.parse({
        defaults: { filterDsl: 'page.path neq "/reference"' },
        layout: {
          baseColumns: 6,
          items: [{ cardId: "kpi", size: "cube" }],
        },
        cards: [
          {
            id: "kpi",
            visualization: { type: "metric", options: { trend: "off" } },
            slots: {
              value: {
                type: { shape: "scalar", definitionId: "traffic.views" },
                bindings: [
                  {
                    id: "views",
                    source: { type: "site", siteId: "site-a1" },
                    context: {
                      filterMode,
                      filterDsl: 'page.path eq "/current"',
                    },
                  },
                ],
              },
            },
          },
        ],
      });
      const created = await call(env, "owner", "POST", {
        body: { teamId: "team-a", name: "Classic " + filterMode, config },
      });
      expect(created.status).toBe(201);
      const id = created.json.dashboard.id as string;
      const params = new URLSearchParams({
        configVersion: "2",
        view: "data",
        cardId: "kpi",
        timeRange: JSON.stringify(timeRange),
      });
      // The card's own filter always holds. A header reference filter
      // replaces only the inherited global part, so "/reference" and
      // "/current" together match nothing; a card with independent filters
      // keeps to its own comparison and takes no header reference.
      const inherited = filterMode === "inherit";
      for (const [comparison, reference, value] of [
        ["previous", undefined, 1],
        ["off", { mode: "previous" }, inherited ? 1 : null],
        [
          "off",
          { mode: "same", filterDsl: 'page.path eq "/reference"' },
          inherited ? 0 : null,
        ],
        [
          "off",
          { mode: "previous", filterDsl: 'page.path eq "/reference"' },
          inherited ? 0 : null,
        ],
      ] as const) {
        params.set("comparison", comparison);
        if (reference) params.set("reference", JSON.stringify(reference));
        const response = await call(env, "owner", "GET", {
          id,
          query: "?" + params,
        });
        expect(response.status).toBe(200);
        const rows = (n: number) => ({
          rows: [{ values: { value: { kind: "value", value: n } } }],
        });
        expect(response.json.data.queries).toMatchObject([
          {
            queryId: "views",
            status: "ok",
            current: rows(2),
            ...(value === null ? {} : { reference: rows(value) }),
          },
        ]);
        if (value === null)
          expect(response.json.data.queries[0].reference).toBeUndefined();
      }
    }
  });

  it("executes scoped SQLite Visit data for saved cards and authorized drafts without writes", async () => {
    const { env, database } = fixture();
    database.exec(
      "INSERT OR IGNORE INTO site_identities(site_id) VALUES ('site-a1'), ('site-a2'), ('site-b1')",
    );
    const first = database
      .prepare("SELECT site_pk FROM site_identities WHERE site_id='site-a1'")
      .get()?.site_pk;
    const outside = database
      .prepare("SELECT site_pk FROM site_identities WHERE site_id='site-b1'")
      .get()?.site_pk;
    const second = database
      .prepare("SELECT site_pk FROM site_identities WHERE site_id='site-a2'")
      .get()?.site_pk;
    if (
      typeof first !== "number" ||
      typeof second !== "number" ||
      typeof outside !== "number"
    )
      throw Error("Missing fixture sites");
    const now = Date.now();
    const insert = database.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) VALUES (?,?,?,?,?,?,?,?, 'complete','fixture.test')",
    );
    insert.run(
      first,
      "site-a1",
      "v1",
      "existing-session",
      "visitor",
      "/yes",
      now - 1000,
      now - 1000,
    );
    insert.run(
      first,
      "site-a1",
      "v2",
      "existing-session",
      "visitor",
      "/no",
      now - 950,
      now - 950,
    );
    insert.run(
      first,
      "site-a1",
      "old-v1",
      "previous-session",
      "visitor",
      "/old",
      now - 15000,
      now - 15000,
    );
    insert.run(
      outside,
      "site-b1",
      "not-mine",
      "somebody",
      "another-visitor",
      "/yes",
      now - 900,
      now - 900,
    );
    insert.run(
      second,
      "site-a2",
      "site-a2-v1",
      "existing-session",
      "visitor",
      "/yes",
      now - 800,
      now - 800,
    );
    const config = {
      version: 2,
      defaults: {},
      layout: {
        baseColumns: 6,
        items: [{ cardId: "canvas-card", size: "cube" }],
      },
      cards: [
        {
          id: "canvas-card",
          queries: [
            {
              kind: "explore",
              id: "visit-query",
              source: { type: "site", siteId: "site-a1" },
              context: { filterMode: "inherit" },
              definition: {
                source: "visit",
                grain: "visit",
                measures: [
                  { id: "count", operation: "metric", metric: "views" },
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
              value: [{ datasetId: "visit-query", fieldId: "count" }],
            },
          },
        },
      ],
    };
    const created = await call(env, "owner", "POST", {
      body: {
        teamId: "team-a",
        name: "Canvas real query",
        visibility: "team",
        config,
      },
    });
    expect(created.status).toBe(201);
    const id = created.json.dashboard.id as string;
    const reportTime = {
      kind: "absolute",
      from: new Date(now - 10000).toISOString(),
      to: new Date(now).toISOString(),
      timeZone: "UTC",
    };
    const query = "?configVersion=2&view=data&cardId=canvas-card";
    const before = database
      .prepare(
        "SELECT config_json,config_version,revision FROM dashboards WHERE id=?",
      )
      .get(id);
    const saved = await call(env, "owner", "GET", {
      id,
      query:
        query + "&timeRange=" + encodeURIComponent(JSON.stringify(reportTime)),
    });
    expect(saved.status).toBe(200);
    expect(saved.json.data.queries).toMatchObject([
      {
        status: "ok",
        current: { rows: [{ values: { count: { kind: "value", value: 2 } } }] },
      },
    ]);
    for (const [range, code] of [
      [
        { ...reportTime, from: reportTime.to, to: reportTime.from },
        "invalid_range",
      ],
      [
        { ...reportTime, from: new Date(now - 367 * 86400000).toISOString() },
        "invalid_range",
      ],
      [{ ...reportTime, timeZone: "Not/A-Time-Zone" }, "invalid_time_zone"],
    ] as const) {
      const savedInvalid = await call(env, "owner", "GET", {
        id,
        query:
          query + "&timeRange=" + encodeURIComponent(JSON.stringify(range)),
      });
      const draftInvalid = await call(env, "owner", "POST", {
        id,
        query,
        body: { config, timeRange: range },
      });
      for (const invalid of [savedInvalid, draftInvalid]) {
        expect(invalid.status).toBe(400);
        expect(invalid.json.error.code).toBe(code);
      }
    }

    const reference = { mode: "same", filterDsl: 'page.path eq "/yes"' };
    const savedRange =
      query + "&timeRange=" + encodeURIComponent(JSON.stringify(reportTime));
    const withReference = (value: unknown) =>
      "&reference=" + encodeURIComponent(JSON.stringify(value));
    const compared = await call(env, "owner", "GET", {
      id,
      query: savedRange + "&comparison=off" + withReference(reference),
    });
    const values = (value: number) => ({
      rows: [{ values: { count: { kind: "value", value } } }],
    });
    expect(compared.status).toBe(200);
    expect(compared.json.data.queries).toMatchObject([
      { status: "ok", current: values(2), reference: values(1) },
    ]);
    const previous = await call(env, "owner", "GET", {
      id,
      query: savedRange + withReference({ mode: "previous" }),
    });
    expect(previous.status).toBe(200);
    expect(previous.json.data.queries).toMatchObject([
      { status: "ok", current: values(2), reference: values(1) },
    ]);
    const alternateDraft = await call(env, "owner", "POST", {
      id,
      query,
      body: { config, timeRange: reportTime, reference },
    });
    expect(alternateDraft.status).toBe(200);
    expect(alternateDraft.json.data.queries).toMatchObject([
      { status: "ok", current: values(2), reference: values(1) },
    ]);
    for (const invalid of [
      { mode: "same" },
      { mode: "same", filterDsl: "  " },
      { mode: "same", filterDsl: "not-a-valid-filter" },
      { ...reference, from: reportTime.from },
      { ...reference, scopePreference: "visitor" },
    ]) {
      expect(
        (
          await call(env, "owner", "GET", {
            id,
            query: savedRange + withReference(invalid),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call(env, "owner", "POST", {
            id,
            query,
            body: { config, timeRange: reportTime, reference: invalid },
          })
        ).status,
      ).toBe(400);
    }
    expect(
      (
        await call(env, "owner", "GET", {
          id,
          query:
            savedRange + withReference(reference) + withReference(reference),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(env, "member", "POST", {
          id,
          query,
          body: { config, timeRange: reportTime, reference },
        })
      ).status,
    ).toBe(403);
    const buildScopedDraft = (
      source:
        { type: "team"; teamId: string } | { type: "sites"; siteIds: string[] },
    ) => {
      const base = config.cards[0]!;
      return {
        ...base,
        queries: [{ ...base.queries[0]!, source }],
      };
    };
    const scopedDraft = buildScopedDraft({
      type: "sites",
      siteIds: ["site-a2", "site-a1"],
    });
    const scopedBody = {
      config: { ...config, cards: [scopedDraft] },
      timeRange: reportTime,
      reference,
    };
    const scoped = await call(env, "owner", "POST", {
      id,
      query,
      body: scopedBody,
    });
    expect(scoped.status).toBe(200);
    expect(scoped.json.data.queries).toMatchObject([
      { status: "ok", current: values(3), reference: values(2) },
    ]);
    const teamDraft = await call(env, "owner", "POST", {
      id,
      query,
      body: {
        ...scopedBody,
        config: {
          ...config,
          cards: [buildScopedDraft({ type: "team", teamId: "team-a" })],
        },
      },
    });
    expect(teamDraft.status).toBe(200);
    expect(teamDraft.json.data.queries).toMatchObject([
      { status: "ok", current: values(3), reference: values(2) },
    ]);
    expect(
      (await call(env, "member", "POST", { id, query, body: scopedBody }))
        .status,
    ).toBe(403);
    const deniedDraft = await call(env, "owner", "POST", {
      id,
      query,
      body: {
        ...scopedBody,
        config: {
          ...config,
          cards: [
            buildScopedDraft({
              type: "sites",
              siteIds: ["site-a1", "site-b1"],
            }),
          ],
        },
      },
    });
    expect(deniedDraft.status).toBe(400);
    expect(deniedDraft.json.error.code).toBe("dashboard_source_out_of_scope");
    const draft = structuredClone(config);
    draft.cards[0]!.queries[0]!.definition.measures[0]!.metric = "sessions";
    // Query-before-mapping is supported, while saving an incomplete chart is not.
    draft.cards[0]!.visualization.bindings.value = [];
    const payload = { config: draft, timeRange: reportTime };
    const preview = await call(env, "owner", "POST", {
      id,
      query,
      body: payload,
    });
    expect(preview.status).toBe(200);
    expect(preview.json.data.queries).toMatchObject([
      {
        status: "ok",
        current: { rows: [{ values: { count: { kind: "value", value: 1 } } }] },
      },
    ]);
    expect(
      (await call(env, "member", "POST", { id, query, body: payload })).status,
    ).toBe(403);
    expect((await call(env, "outsider", "GET", { id, query })).status).toBe(
      404,
    );
    // Exercise the browser adapter on the same authenticated Worker and SQLite
    // facts. Stored cards may use the private read handoff; draft statistics
    // must bypass it and POST their own graph without changing the record.
    const clientClock = vi.spyOn(Date, "now").mockReturnValue(now);
    const transportFetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url, init) =>
        handleDashboards(
          new Request(new URL(String(url), "https://app.test"), init),
          env,
          { session: session("owner"), dashboardId: id },
        ),
      );
    try {
      const usable: CanvasCardSelection = {
        timeRange: { ...reportTime, kind: "absolute" },
        reference: { ...reference, mode: "same" },
      };
      const controller = new AbortController();
      const handoff: PrivateReadTransport = async <T>(
        path: string,
        params?: Record<string, string | number>,
        options?: { signal?: AbortSignal },
      ) => {
        const address = new URL(path, "https://app.test");
        for (const [key, value] of Object.entries(params ?? {}))
          address.searchParams.set(key, String(value));
        const response = await handleDashboards(
          new Request(address, { signal: options?.signal }),
          env,
          { session: session("owner"), dashboardId: id },
        );
        expect(response.status).toBe(200);
        return (await response.json()) as T;
      };
      const ordinary = await readCanvasCard(
        id,
        "canvas-card",
        usable,
        controller.signal,
      );
      expect(ordinary.queries).toMatchObject([
        { status: "ok", current: values(2), reference: values(1) },
      ]);
      await expect(
        readCanvasCard(
          id,
          "canvas-card",
          usable,
          controller.signal,
          undefined,
          handoff,
        ),
      ).resolves.toEqual(ordinary);
      expect(transportFetch).toHaveBeenCalledTimes(1);
      const candidate = dashboardConfigV2Schema.parse(draft);
      const changed = await readCanvasCard(
        id,
        "canvas-card",
        usable,
        controller.signal,
        candidate,
        handoff,
      );
      expect(changed.queries).toMatchObject([
        { status: "ok", current: values(1), reference: values(1) },
      ]);
      expect(transportFetch).toHaveBeenCalledTimes(2);
      expect(transportFetch.mock.calls[1]?.[1]?.method).toBe("POST");
    } finally {
      transportFetch.mockRestore();
      clientClock.mockRestore();
    }
    draft.cards[0]!.queries[0]!.source.siteId = "site-b1";
    expect(
      (await call(env, "owner", "POST", { id, query, body: payload })).json
        .error.code,
    ).toBe("dashboard_source_out_of_scope");
    expect(
      database
        .prepare(
          "SELECT config_json,config_version,revision FROM dashboards WHERE id=?",
        )
        .get(id),
    ).toEqual(before);
  });

  it("validates more than 100 distinct sites without exceeding the D1 parameter limit", async () => {
    const { env, database } = fixture();
    const insert = database.prepare(
      "INSERT INTO sites (id,team_id,name,domain) VALUES (?,?,?,?)",
    );
    const siteIds = Array.from({ length: 105 }, (_, i) => `bulk-${i}`);
    for (const id of siteIds) insert.run(id, "team-a", id, `${id}.test`);
    const config = configFor("site-a1");
    const cards = config.cards.slice(0, 3).map((card, i) => ({
      ...card,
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
              id: `bulk-b${i}`,
              source: {
                type: "sites",
                siteIds: siteIds.slice(i * 35, (i + 1) * 35),
              },
              context: { filterMode: "inherit" },
            },
          ],
        },
      },
    }));
    const result = await call(env, "owner", "POST", {
      body: {
        teamId: "team-a",
        name: "Large source",
        config: {
          ...config,
          cards,
          layout: {
            baseColumns: 6,
            items: cards.map((card) => ({ cardId: card.id, size: "cube" })),
          },
        },
      },
    });
    expect(result.status).toBe(201);
  });

  it("rejects unknown definitions and invalid default filters on direct writes", async () => {
    const { env } = fixture();
    const config = configFor("site-a1");
    const unknown = {
      ...config,
      cards: config.cards.map((card, i) =>
        i === 0
          ? {
              ...card,
              slots: {
                value: {
                  ...card.slots.value,
                  type: {
                    ...card.slots.value?.type,
                    definitionId: "traffic.unknown",
                  },
                },
              },
            }
          : card,
      ),
    };
    const badFilter = {
      ...config,
      defaults: { ...config.defaults, filterDsl: "((" },
    };
    for (const candidate of [unknown, badFilter]) {
      const result = await call(env, "owner", "POST", {
        body: { teamId: "team-a", name: "Invalid", config: candidate },
      });
      expect(result.status).toBe(400);
      expect(result.json.error.code).toBe("invalid_dashboard");
    }
  });

  it("keeps personal dashboards private to their owner", async () => {
    const { env } = fixture();
    const created = await call(env, "member", "POST", {
      body: { teamId: null, name: "Mine", config: configFor("site-a2") },
    });
    expect(created.status).toBe(201);
    expect(created.json.dashboard).toMatchObject({
      teamId: null,
      visibility: "private",
      isOwner: true,
      revision: 1,
    });
    const id = created.json.dashboard.id as string;
    expect((await call(env, "member", "GET")).json.items).toHaveLength(1);
    expect((await call(env, "owner", "GET")).json.items).toHaveLength(0);
    expect((await call(env, "owner", "GET", { id })).status).toBe(404);
    const shared = await call(env, "member", "POST", {
      body: {
        teamId: null,
        name: "Shared?",
        visibility: "team",
        config: configFor("site-a2"),
      },
    });
    expect(shared.status).toBe(400);
  });

  it("lists shared team dashboards to members but not private ones", async () => {
    const { env } = fixture();
    await createTeamDashboard(env, "member", "private");
    const shared = await createTeamDashboard(env, "member", "team");
    const seen = await call(env, "admin", "GET", { query: "?teamId=team-a" });
    expect(seen.json.items.map((item: { id: string }) => item.id)).toEqual([
      shared.id,
    ]);
    expect(seen.json.items[0]).toMatchObject({
      isOwner: false,
      canEdit: false,
      canDelete: true,
      ownerName: "MEMBER",
    });
    expect(seen.json.items[0].config).toBeUndefined();
    expect(
      (await call(env, "outsider", "GET", { query: "?teamId=team-a" })).status,
    ).toBe(404);
    expect((await call(env, "outsider", "GET", { id: shared.id })).status).toBe(
      404,
    );
  });

  it("rejects new sources outside the dashboard scope or the author's access", async () => {
    const { env } = fixture();
    const otherTeamSite = await call(env, "member", "POST", {
      body: { teamId: "team-a", name: "x", config: configFor("site-b1") },
    });
    const restricted = await call(env, "limited", "POST", {
      body: { teamId: "team-a", name: "x", config: configFor("site-a2") },
    });
    const personalForeign = await call(env, "member", "POST", {
      body: { teamId: null, name: "x", config: configFor("site-b1") },
    });
    const missing = await call(env, "member", "POST", {
      body: { teamId: "team-a", name: "x", config: configFor("ghost") },
    });
    for (const result of [otherTeamSite, restricted, personalForeign, missing])
      expect(result.json.error.code).toBe("dashboard_source_out_of_scope");
    expect(
      (
        await call(env, "limited", "POST", {
          body: { teamId: "team-a", name: "x", config: configFor("site-a1") },
        })
      ).status,
    ).toBe(201);
  });

  it("drops retired V1 archives on create and edit instead of storing or checking them", async () => {
    const { database, env } = fixture();
    const base = migrateDashboardConfigV1(
      dashboardConfigSchema.parse(configFor("site-a1")),
    );
    // An earlier client may still send the V1 archive, here with a source
    // the author cannot read. It carries no meaning and is not kept.
    const config = {
      ...base,
      cards: base.cards.map((card) => ({
        ...card,
        legacy: {
          slots: {
            archived: {
              unprojected: [
                {
                  id: "archived",
                  source: { type: "site", siteId: "site-a2" },
                  context: { filterMode: "inherit" },
                },
              ],
            },
          },
        },
      })),
    };
    const select = database.prepare(
      "SELECT config_json,config_version FROM dashboards WHERE id=?",
    );
    const create = await call(env, "limited", "POST", {
      body: { teamId: "team-a", name: "Retired archive", config },
    });
    expect(create.status).toBe(201);
    const id = create.json.dashboard.id as string;
    const stored = select.get(id) as {
      config_json: string;
      config_version: number;
    };
    expect(stored.config_version).toBe(2);
    expect(stored.config_json).not.toContain('"legacy"');
    expect(stored.config_json).not.toContain("site-a2");
    const edit = await call(env, "limited", "PATCH", {
      id,
      body: { expectedRevision: 1, config },
    });
    expect(edit.status).toBe(200);
    expect(
      (select.get(id) as { config_json: string }).config_json,
    ).not.toContain('"legacy"');
  });

  it("keeps already-saved sources editable after access is revoked", async () => {
    const { database, env } = fixture();
    const dashboard = await createTeamDashboard(
      env,
      "member",
      "private",
      "site-a2",
    );
    database
      .prepare(
        "UPDATE team_members SET site_ids_json = ? WHERE team_id = ? AND user_id = ?",
      )
      .run('["site-a1"]', "team-a", "member");
    const renamed = await call(env, "member", "PATCH", {
      id: dashboard.id,
      body: {
        expectedRevision: 1,
        name: "Renamed",
        config: migrateDashboardConfigV1(
          dashboardConfigSchema.parse(configFor("site-a2")),
        ),
      },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.json.dashboard.revision).toBe(2);
    const existing = renamed.json.dashboard.config;
    const copy = structuredClone(existing.cards[0]);
    copy.id = "stale-copy";
    existing.cards.push(copy);
    existing.layout.items.push({
      cardId: copy.id,
      size: existing.layout.items[0].size,
    });
    const added = await call(env, "member", "PATCH", {
      id: dashboard.id,
      body: { expectedRevision: 2, config: existing },
    });
    expect(added.json.error.code).toBe("dashboard_source_out_of_scope");
  });

  it("refuses to read or change the withdrawn storage version 3 and lets its owner delete it", async () => {
    const { database, env } = fixture();
    const id = "12345678-1234-4123-8123-123456789abf";
    insertScopedDashboard(database, id, "member", "team-a", {
      type: "sites",
      siteIds: ["site-a1", "site-a2"],
    });
    database
      .prepare(
        "UPDATE dashboards SET config_version=3, config_json=json_set(config_json,'$.version',3) WHERE id=?",
      )
      .run(id);
    const saved = () =>
      database
        .prepare(
          "SELECT config_json,config_version,revision FROM dashboards WHERE id=?",
        )
        .get(id);
    const before = saved();
    const listing = await call(env, "member", "GET", {
      query: "?teamId=team-a",
    });
    expect(listing.status).toBe(200);
    expect(listing.json.items).toEqual([
      expect.objectContaining({ id, canDelete: true }),
    ]);
    expect(JSON.stringify(listing.json)).not.toContain("site-a1");
    for (const query of [
      "",
      "?configVersion=3",
      "?configVersion=2",
      "?configVersion=2&view=data&cardId=scoped-card",
    ]) {
      const read = await call(env, "member", "GET", { id, query });
      expect(read.status).toBe(422);
      expect(read.json).not.toHaveProperty("dashboard");
    }
    expect(
      (
        await call(env, "member", "PATCH", {
          id,
          body: { expectedRevision: 1, name: "Renamed" },
        })
      ).status,
    ).toBe(422);
    expect((await call(env, "admin", "DELETE", { id })).status).toBe(404);
    expect(saved()).toEqual(before);
    expect((await call(env, "member", "DELETE", { id })).status).toBe(200);
    expect(saved()).toBeUndefined();
  });

  it("rejects future config versions on read and update without changing the row", async () => {
    const { database, env } = fixture();
    const dashboard = await createTeamDashboard(env, "member", "private");
    database
      .prepare("UPDATE dashboards SET config_version = 999 WHERE id = ?")
      .run(dashboard.id);
    expect(
      (await call(env, "member", "GET", { id: dashboard.id })).status,
    ).toBe(422);
    expect(
      (
        await call(env, "member", "PATCH", {
          id: dashboard.id,
          body: { expectedRevision: 1, config: configFor("site-a1") },
        })
      ).status,
    ).toBe(422);
    expect(
      database
        .prepare("SELECT config_version,revision FROM dashboards WHERE id = ?")
        .get(dashboard.id),
    ).toMatchObject({ config_version: 999, revision: 1 });
  });

  it("refuses incomplete cards and unsupported sizes", async () => {
    const { env } = fixture();
    const config = configFor("site-a1");
    const incomplete = {
      ...config,
      cards: config.cards.map((card, index) =>
        index === 0
          ? { ...card, slots: { value: { type: null, bindings: [] } } }
          : card,
      ),
    };
    const badSize = {
      ...config,
      layout: {
        ...config.layout,
        items: config.layout.items.map((item, index) =>
          index === 0 ? { ...item, size: "tall" } : item,
        ),
      },
    };
    const first = await call(env, "member", "POST", {
      body: { teamId: "team-a", name: "x", config: incomplete },
    });
    const second = await call(env, "member", "POST", {
      body: { teamId: "team-a", name: "x", config: badSize },
    });
    expect(first.json.error.code).toBe("dashboard_incomplete_card");
    expect(second.json.error.code).toBe("invalid_dashboard");
    const empty = await call(env, "member", "POST", {
      body: {
        teamId: "team-a",
        name: "Empty",
        config: {
          defaults: {},
          cards: [],
          layout: { baseColumns: 6, items: [] },
        },
      },
    });
    expect(empty.status).toBe(201);
  });

  it("uses optimistic revisions and owner-only edits", async () => {
    const { env } = fixture();
    const dashboard = await createTeamDashboard(env, "member", "team");
    const first = await call(env, "member", "PATCH", {
      id: dashboard.id,
      body: { expectedRevision: 1, name: "One" },
    });
    const stale = await call(env, "member", "PATCH", {
      id: dashboard.id,
      body: { expectedRevision: 1, name: "Two" },
    });
    const byManager = await call(env, "owner", "PATCH", {
      id: dashboard.id,
      body: { expectedRevision: 2, name: "Hijack" },
    });
    expect(first.status).toBe(200);
    expect(stale.status).toBe(409);
    expect(stale.json.error).toMatchObject({
      code: "dashboard_revision_conflict",
      currentRevision: 2,
    });
    expect(byManager.status).toBe(403);
    expect(
      (await call(env, "member", "GET", { id: dashboard.id })).json.dashboard
        .name,
    ).toBe("One");
  });

  it.each(["PATCH", "DELETE"] as const)(
    "does not let a stale portable %s change an explicitly converted dashboard",
    async (method) => {
      const { database, env } = fixture();
      const dashboard = await createTeamDashboard(env, "member", "private");
      const converted = JSON.stringify(
        persistedScopedConfig({ type: "team", teamId: "team-a" }, [
          "converted-card",
        ]),
      );
      const convert = database.prepare(
        "UPDATE dashboards SET config_version=3, config_json=?, revision=revision+1 WHERE id=?",
      );
      const racing = {
        ...env,
        DB: {
          ...env.DB,
          prepare(sql: string) {
            if (/^(UPDATE|DELETE)\b/i.test(sql))
              convert.run(converted, dashboard.id);
            return env.DB.prepare(sql);
          },
        } as typeof env.DB,
      };
      const result = await call(racing, "member", method, {
        id: dashboard.id,
        ...(method === "PATCH"
          ? { body: { expectedRevision: 2, name: "stale metadata" } }
          : {}),
      });
      expect(result.status).toBe(409);
      expect(result.json.error).not.toHaveProperty("currentRevision");
      expect(
        database
          .prepare(
            "SELECT config_version,config_json,revision,name FROM dashboards WHERE id=?",
          )
          .get(dashboard.id),
      ).toEqual({
        config_version: 3,
        config_json: converted,
        revision: 2,
        name: "member private",
      });
    },
  );

  it("lets managers delete shared dashboards but not edit or see private ones", async () => {
    const { env } = fixture();
    const shared = await createTeamDashboard(env, "member", "team");
    const privateOne = await createTeamDashboard(env, "member", "private");
    expect(
      (await call(env, "limited", "DELETE", { id: shared.id })).status,
    ).toBe(403);
    expect(
      (await call(env, "admin", "DELETE", { id: privateOne.id })).status,
    ).toBe(404);
    expect((await call(env, "admin", "DELETE", { id: shared.id })).status).toBe(
      200,
    );
    expect((await call(env, "member", "GET", { id: shared.id })).status).toBe(
      404,
    );
    expect(
      (await call(env, "member", "DELETE", { id: privateOne.id })).status,
    ).toBe(200);
  });

  it("answers malformed ids and bodies without touching storage", async () => {
    const { env } = fixture();
    expect((await call(env, "member", "GET", { id: "nope" })).status).toBe(404);
    expect(
      (await call(env, "member", "POST", { body: { teamId: null } })).status,
    ).toBe(400);
    expect((await call(env, "member", "PUT")).status).toBe(405);
  });

  it("scopes team and multi-site sources", async () => {
    const { env } = fixture();
    const withSource = (source: object) => {
      const config = configFor("site-a1");
      return {
        ...config,
        cards: config.cards.map((card) => ({
          ...card,
          slots: Object.fromEntries(
            Object.entries(card.slots).map(([key, slot]) => [
              key,
              {
                ...slot,
                bindings: slot.bindings.map((binding) => ({
                  ...binding,
                  source,
                })),
              },
            ]),
          ),
        })),
      };
    };
    const post = (userId: string, teamId: string | null, source: object) =>
      call(env, userId, "POST", {
        body: { teamId, name: "x", config: withSource(source) },
      });
    expect(
      (await post("member", "team-a", { type: "team", teamId: "team-a" }))
        .status,
    ).toBe(201);
    expect(
      (await post("member", "team-a", { type: "team", teamId: "team-b" })).json
        .error.code,
    ).toBe("dashboard_source_out_of_scope");
    expect(
      (
        await post("member", null, {
          type: "sites",
          siteIds: ["site-a1", "site-a2"],
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await post("limited", null, {
          type: "sites",
          siteIds: ["site-a1", "site-a2"],
        })
      ).json.error.code,
    ).toBe("dashboard_source_out_of_scope");
    expect(
      (await post("member", null, { type: "team", teamId: "team-b" })).json
        .error.code,
    ).toBe("dashboard_source_out_of_scope");
  });

  it("validates updates: sharing, sources, completeness and bodies", async () => {
    const { env } = fixture();
    const personal = await call(env, "member", "POST", {
      body: { teamId: null, name: "Mine", config: configFor("site-a1") },
    });
    const id = personal.json.dashboard.id as string;
    const patch = (body: unknown) => call(env, "member", "PATCH", { id, body });
    const canvas = (config: unknown) =>
      migrateDashboardConfigV1(dashboardConfigSchema.parse(config));
    expect(
      (await patch({ expectedRevision: 1, visibility: "team" })).status,
    ).toBe(400);
    expect(
      (
        await patch({
          expectedRevision: 1,
          config: canvas(configFor("site-b1")),
        })
      ).json.error.code,
    ).toBe("dashboard_source_out_of_scope");
    const config = configFor("site-a1");
    expect(
      (
        await patch({
          expectedRevision: 1,
          config: canvas({
            ...config,
            cards: config.cards.map((card, index) =>
              index
                ? card
                : { ...card, slots: { value: { type: null, bindings: [] } } },
            ),
          }),
        })
      ).json.error.code,
    ).toBe("dashboard_incomplete_card");
    expect((await patch({ expectedRevision: 0 })).status).toBe(400);
    // Revision-only updates would bump the revision without a change.
    expect((await patch({ expectedRevision: 1 })).status).toBe(400);
    // Fixed operand sources are scope-checked like binding sources.
    const calculated = (operandSiteId: string) => ({
      ...config,
      cards: config.cards.map((card, index) =>
        index
          ? card
          : {
              ...card,
              slots: {
                value: {
                  type: {
                    definitionId: "calculated",
                    shape: "scalar",
                    semanticParams: {
                      operands: {
                        A: { definitionId: "traffic.views" },
                        B: {
                          definitionId: "traffic.visitors",
                          source: { type: "site", siteId: operandSiteId },
                        },
                      },
                      formula: "A / B",
                    },
                  },
                  bindings: card.slots.value?.bindings ?? [],
                },
              },
            },
      ),
    });
    expect(
      (
        await patch({
          expectedRevision: 1,
          config: canvas(calculated("site-b1")),
        })
      ).json.error.code,
    ).toBe("dashboard_source_out_of_scope");
    expect(
      (
        await patch({
          expectedRevision: 1,
          config: canvas(calculated("site-a1")),
        })
      ).status,
    ).toBe(200);
    const team = await createTeamDashboard(env, "member", "private");
    const shared = await call(env, "member", "PATCH", {
      id: team.id,
      body: {
        expectedRevision: 1,
        visibility: "team",
        description: "d",
        icon: "chart",
      },
    });
    expect(shared.json.dashboard).toMatchObject({
      visibility: "team",
      description: "d",
      icon: "chart",
    });

    const raw = (body: string, headers: Record<string, string> = {}) =>
      handleDashboards(
        new Request("https://app.test/api/private/dashboards", {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        }),
        env,
        { session: session("member") },
      );
    expect((await raw("{not json")).status).toBe(400);
    expect((await raw("x".repeat(1100 * 1024))).status).toBe(413);
  });

  it("reports corrupted stored configs instead of crashing", async () => {
    const { database, env } = fixture();
    const dashboard = await createTeamDashboard(env, "member", "private");
    database
      .prepare("UPDATE dashboards SET config_json = ? WHERE id = ?")
      .run('{"cards":1}', dashboard.id);
    expect(
      (await call(env, "member", "GET", { id: dashboard.id })).status,
    ).toBe(422);
    expect(
      (await call(env, "member", "GET", { query: "?teamId=team-a" })).json
        .items,
    ).toHaveLength(1);
  });
});

describe("shared dashboard application service", () => {
  const personal = { type: "personal" } as const;
  const team = { type: "team", id: "team-a" } as const;
  const scopes = ["analysis:read", "analysis:write"];
  const access: DashboardAccess = {
    userId: "owner",
    grantId: "grant",
    scopes,
    allowWholeTeam: true,
    resolveTeam: async (id) =>
      id === "team-a" ? { siteIds: ["site-a1", "site-a2"], scopes } : null,
  };
  function metricConfig(teamIds: string[]) {
    return dashboardConfigSchema.parse({
      defaults: {},
      cards: teamIds.map((teamId, i) => ({
        id: "card-" + i,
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
                id: "binding-" + i,
                source: { type: "team", teamId },
                context: { filterMode: "inherit" },
              },
            ],
          },
        },
      })),
      layout: {
        baseColumns: 6,
        items: teamIds.map((_, i) => ({ cardId: "card-" + i, size: "cube" })),
        overrides: {},
      },
    });
  }
  it("authorizes the persisted graph before projecting a V1 definition and only returns drawn bindings in Canvas", async () => {
    const { database, env } = fixture();
    const config = metricConfig(["team-a"]);
    const slot = config.cards[0]!.slots.value;
    slot.bindings[0]!.source = { type: "site", siteId: "site-a1" };
    const visible = structuredClone(config);
    // A metric tile drew only its first binding; the second is not carried.
    slot.bindings.push({
      ...slot.bindings[0]!,
      id: "hidden",
      source: { type: "site", siteId: "site-a2" },
    });
    expect(JSON.stringify(migrateDashboardConfigV1(config))).not.toContain(
      "site-a2",
    );
    const denied = structuredClone(config);
    denied.cards[0]!.slots.value.bindings = [
      {
        ...slot.bindings[0]!,
        source: { type: "site", siteId: "site-a2" },
      },
    ];
    const insert = database.prepare(
      "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,'owner','team-a','team',?,?,?,1)",
    );
    const rows = [
      ["a-hidden", config, 1, false],
      ["a-visible", visible, 1, true],
      ["b-denied-v1", denied, 1, false],
      ["c-denied-v2", migrateDashboardConfigV1(denied), 2, false],
    ] as const;
    const limitedAccess: DashboardAccess = {
      ...access,
      allowWholeTeam: false,
      resolveTeam: async (id) =>
        id === "team-a" ? { siteIds: ["site-a1"], scopes } : null,
    };
    const read = (who: DashboardAccess, id: string, configVersion?: 2) =>
      runDashboardResource(env, who, "get_resource", {
        subject: team,
        id,
        view: "definition",
        includeConfig: true,
        ...(configVersion === undefined ? {} : { configVersion }),
      });
    for (const [id, body, storedVersion, readable] of rows) {
      insert.run(id, id, JSON.stringify(body), storedVersion);
      for (const requested of [undefined, 2] as const) {
        if (readable) {
          const result = await read(limitedAccess, id, requested);
          expect(result).toMatchObject({
            version: "1",
            data: { id, configVersion: 2 },
          });
          expect(JSON.stringify(result)).not.toContain("site-a2");
        } else {
          await expect(read(limitedAccess, id, requested)).rejects.toThrow(
            "unavailable",
          );
        }
        await expect(read(access, id, requested)).resolves.toMatchObject({
          version: "1",
          data: { id, configVersion: 2 },
        });
      }
    }
    await expect(read(access, "a-hidden")).resolves.toMatchObject({
      data: {
        configVersion: 2,
        storedConfigVersion: 1,
        config: migrateDashboardConfigV1(config),
      },
    });
    const projected = await read(access, "a-hidden", 2);
    expect(projected).toMatchObject({
      data: {
        configVersion: 2,
        storedConfigVersion: 1,
        config: migrateDashboardConfigV1(config),
      },
    });
    expect(JSON.stringify(projected)).not.toContain("site-a2");
    const list = await runDashboardResource(env, limitedAccess, "discover", {
      subject: team,
    });
    expect(list).toMatchObject({ items: [{ id: "a-visible" }] });
    expect(
      database
        .prepare(
          "SELECT config_version,revision,config_json FROM dashboards ORDER BY id",
        )
        .all(),
    ).toEqual(
      rows.map(([, body, version]) => ({
        config_version: version,
        revision: 1,
        config_json: JSON.stringify(body),
      })),
    );
  });

  it("reports goal references of a converted card by the queries that read them", () => {
    const config = metricConfig(["team-a"]);
    const slot = config.cards[0]!.slots.value;
    slot.type!.definitionId = "goal.converted";
    slot.bindings[0]!.source = { type: "site", siteId: "site-a1" };
    slot.bindings[0]!.sourceParams = { goalId: "goal-test" };
    const canvas = migrateDashboardConfigV1(config);
    const card = canvas.cards[0]!;
    const target = {
      type: "goal",
      siteId: "site-a1",
      id: "goal-test",
    } as const;
    expect(dashboardReferences(canvas, target)).toEqual([
      { cardId: card.id, slotId: "value", bindingId: "binding-0" },
      { cardId: card.id, slotId: "trend", bindingId: "binding-0-trend" },
    ]);
    expect(
      dashboardReferences(canvas, { ...target, id: "another-goal" }),
    ).toEqual([]);
  });

  it("limits reference scans to visible dashboards and independently authorized sources", async () => {
    const { env, database } = fixture();
    const config = metricConfig(["team-a"]);
    const slot = config.cards[0].slots.value;
    slot.type!.definitionId = "goal.converted";
    slot.bindings[0].source = { type: "site", siteId: "site-a1" };
    slot.bindings[0].sourceParams = { goalId: "target" };
    const insert = database.prepare(
      "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,?,?,?,?,?,?,1)",
    );
    const add = (
      id: string,
      user: string,
      teamId: string | null,
      visibility: string,
      body = config,
    ) =>
      insert.run(
        id,
        user,
        teamId,
        visibility,
        id,
        JSON.stringify(body),
        DASHBOARD_CONFIG_VERSION,
      );
    add("a-personal", "owner", null, "private");
    add("b-private-other", "member", "team-a", "private");
    add("c-visible-team", "member", "team-a", "team");
    const inaccessible = structuredClone(config);
    const extra = structuredClone(config.cards[0]);
    extra.id = "outside-card";
    extra.slots.value.bindings[0].id = "outside-binding";
    extra.slots.value.bindings[0].source = { type: "site", siteId: "site-a2" };
    inaccessible.cards.push(extra);
    inaccessible.layout.items.push({ cardId: extra.id, size: "cube" });
    add("d-hidden-source", "owner", "team-a", "team", inaccessible);
    add("e-private-other", "member", null, "private");
    const limitedAccess = {
      ...access,
      allowWholeTeam: false,
      resolveTeam: async (id: string) =>
        id === "team-a" ? { siteIds: ["site-a1"], scopes } : null,
    };
    const target = { type: "goal" as const, siteId: "site-a1", id: "target" };
    const result = await scanVisibleDashboardReferences(
      env,
      limitedAccess,
      "team-a",
      target,
      new AbortController().signal,
    );
    expect(result.complete).toBe(false);
    // A tile reads the goal for its figure and for its history.
    expect(
      [...new Set(result.items.map((item) => item.dashboardId))].sort(),
    ).toEqual(["a-personal", "c-visible-team"]);
    expect(JSON.stringify(result)).not.toMatch(
      /private-other|hidden-source|outside-card/,
    );
    const controller = new AbortController();
    controller.abort();
    await expect(
      scanVisibleDashboardReferences(
        env,
        limitedAccess,
        "team-a",
        target,
        controller.signal,
      ),
    ).rejects.toThrow("request_cancelled");
  });
  it("previews the maximum supported dashboard without writing any resources", async () => {
    const { env, database } = fixture();
    const before = database
      .prepare("SELECT count(*) AS count FROM dashboards")
      .get();
    const config = metricConfig(Array(48).fill("team-a"));
    config.layout.overrides["2"] = {
      order: ["card-47"],
      sizes: { "card-47": "fat" },
    };
    const result = await runDashboardResource(env, access, "save_resource", {
      subject: personal,
      action: "create",
      dryRun: true,
      data: { name: "Layout test", config },
    });
    expect(result).toMatchObject({
      valid: true,
      executed: false,
      preview: { cardCount: 48, dataExecution: "not_run" },
    });
    if (
      !("preview" in result) ||
      typeof result.preview !== "object" ||
      !result.preview
    )
      throw Error("missing preview");
    for (const layout of result.preview.layouts) {
      expect(layout.placements).toHaveLength(48);
      const occupied = new Set();
      for (const card of layout.placements) {
        expect(card.x + card.columns).toBeLessThanOrEqual(layout.columns);
        for (let y = card.y; y < card.y + card.rows; y++)
          for (let x = card.x; x < card.x + card.columns; x++) {
            const key = x + ":" + y;
            expect(occupied.has(key)).toBe(false);
            occupied.add(key);
          }
      }
    }
    expect(
      result.preview.layouts.find((x) => x.columns === 2)?.placements[0],
    ).toMatchObject({ cardId: "card-47", size: "fat" });
    expect(
      database.prepare("SELECT count(*) AS count FROM dashboards").get(),
    ).toEqual(before);
    expect(
      JSON.stringify({
        structuredContent: result,
        content: [{ type: "text", text: JSON.stringify(result) }],
      }).length,
    ).toBeLessThan(60000);
    config.layout.overrides["2"] = { sizes: { "card-0": "tall" } };
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: personal,
        action: "create",
        dryRun: true,
        data: { name: "Invalid layout", config },
      }),
    ).rejects.toMatchObject({
      issues: expect.arrayContaining([
        {
          path: [
            "data",
            "config",
            "layout",
            "overrides",
            "2",
            "sizes",
            "card-0",
          ],
          reason: "unsupported-card-size",
        },
      ]),
    });
  });
  it("requires the correct principal, resource subject and explicit detail selection", async () => {
    const { env } = fixture();
    const shared = await createTeamDashboard(env, "owner", "team");
    const read = { subject: team, id: shared.id, view: "definition" } as const;
    await expect(
      runDashboardResource(env, access, "get_resource", {}),
    ).rejects.toThrow("unsupported_subject");
    await expect(
      runDashboardResource(
        env,
        { ...access, scopes: [] },
        "get_resource",
        read,
      ),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(
        env,
        { ...access, resolveTeam: async () => null },
        "get_resource",
        read,
      ),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(env, { ...access, userId: undefined }, "discover", {
        subject: personal,
      }),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(
        env,
        { ...access, scopes: ["analysis:read"] },
        "save_resource",
        { subject: team, action: "create" },
      ),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(env, access, "get_resource", {
        ...read,
        cardId: "missing",
      }),
    ).rejects.toThrow("unavailable");
    await expect(
      runDashboardResource(env, access, "get_resource", {
        ...read,
        includeConfig: true,
        cardId: "missing",
      }),
    ).rejects.toThrow("invalid_input");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: personal,
        action: "create",
        data: { teamId: "team-a" },
      }),
    ).rejects.toThrow("invalid_input");
    const config = metricConfig(["team-a"]);
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: personal,
        action: "create",
        data: { name: "Test", config },
      }),
    ).rejects.toThrow("invalid_input");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: team,
        action: "create",
        dryRun: true,
        data: { name: "Test", config: metricConfig(["team-b"]) },
      }),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(
        env,
        {
          ...access,
          resolveTeam: async () => ({ scopes, siteIds: ["site-a1"] }),
        },
        "save_resource",
        {
          subject: personal,
          action: "create",
          dryRun: true,
          data: { name: "Test", config },
        },
      ),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: personal,
        action: "create",
        dryRun: true,
        data: { name: "Test", config },
      }),
    ).resolves.toMatchObject({
      valid: true,
      executed: false,
      preview: {
        configuration: "validated",
        dataExecution: "not_run",
        versionReserved: false,
        layouts: expect.arrayContaining([
          expect.objectContaining({ columns: 2 }),
          expect.objectContaining({ columns: 4 }),
          expect.objectContaining({ columns: 6 }),
        ]),
      },
    });
    await expect(
      runDashboardResource(
        env,
        { ...access, userId: "admin" },
        "save_resource",
        {
          subject: team,
          id: shared.id,
          action: "update",
          expectedVersion: "1",
          data: { name: "Not owner" },
        },
      ),
    ).rejects.toThrow("denied");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: team,
        id: shared.id,
        action: "update",
        expectedVersion: "1",
        data: { expectedRevision: 1 },
      }),
    ).rejects.toThrow("invalid_input");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        subject: team,
        id: shared.id,
        action: "update",
        expectedVersion: "1",
        data: { config, cardEdits: [] },
      }),
    ).rejects.toThrow("invalid_input");
  });
  it("checks whole-team sources and advances discovery on a per-request budget", async () => {
    const { env, database } = fixture();
    const ids = Array.from({ length: 17 }, (_, i) => "budget-" + i);
    const insertTeam = database.prepare(
      "INSERT INTO teams(id,name,slug,owner_user_id) VALUES(?,?,?,'owner')",
    );
    for (const id of ids) insertTeam.run(id, id, id);
    const insertDashboard = database.prepare(
      "INSERT INTO dashboards(id,owner_user_id,visibility,name,config_json) VALUES(?,'owner','private',?,?)",
    );
    insertDashboard.run(
      "a-budget",
      "Budget A",
      JSON.stringify(metricConfig(ids.slice(0, 16))),
    );
    insertDashboard.run(
      "b-budget",
      "Budget B",
      JSON.stringify(metricConfig(ids.slice(16))),
    );
    insertDashboard.run(
      "c-budget",
      "Budget C",
      JSON.stringify(metricConfig(ids)),
    );
    const full = {
      ...access,
      resolveTeam: async (id: string) =>
        ids.includes(id) ? { scopes, siteIds: [] } : null,
    };
    const page = await runDashboardResource(env, full, "discover", {
      subject: personal,
      limit: 20,
    });
    expect(page).toMatchObject({
      items: [{ id: "a-budget" }],
      hasMore: true,
      cursor: "a-budget",
    });
    const next = await runDashboardResource(env, full, "discover", {
      subject: personal,
      cursor: "a-budget",
      limit: 1,
    });
    expect(next).toMatchObject({
      items: [{ id: "b-budget" }],
      hasMore: true,
      cursor: "b-budget",
    });
    await expect(
      runDashboardResource(env, full, "discover", {
        subject: personal,
        cursor: "b-budget",
      }),
    ).rejects.toThrow("query_too_expensive");
    await expect(
      runDashboardResource(env, full, "get_resource", {
        subject: personal,
        id: "c-budget",
        view: "definition",
      }),
    ).rejects.toThrow("query_too_expensive");
    await expect(
      runDashboardResource(
        env,
        { ...full, resolveTeam: async () => null },
        "get_resource",
        { subject: personal, id: "b-budget", view: "definition" },
      ),
    ).rejects.toThrow("unavailable");
    database
      .prepare("UPDATE dashboards SET config_version=999 WHERE id='b-budget'")
      .run();
    await expect(
      runDashboardResource(env, full, "get_resource", {
        subject: personal,
        id: "b-budget",
        view: "definition",
      }),
    ).rejects.toThrow("unavailable");
  });
  it("edits responsive layouts without leaving stale card references", async () => {
    const { env, database } = fixture();
    const config = metricConfig(["team-a", "team-a"]);
    config.layout.overrides = {
      "2": { order: ["card-1", "card-0"], sizes: { "card-0": "cube" } },
    };
    database
      .prepare(
        "INSERT INTO dashboards(id,owner_user_id,visibility,name,config_json) VALUES('layout','owner','private','Layout',?)",
      )
      .run(JSON.stringify(config));
    const base = {
      subject: personal,
      id: "layout",
      action: "update",
      expectedVersion: "1",
    } as const;
    await expect(
      runDashboardResource(env, access, "save_resource", {
        ...base,
        data: { cardEdits: [{ action: "remove", cardId: "missing" }] },
      }),
    ).rejects.toThrow("invalid_input");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        ...base,
        data: {
          cardEdits: [
            { action: "remove", cardId: "card-0" },
            { action: "remove", cardId: "card-0" },
          ],
        },
      }),
    ).rejects.toThrow("invalid_input");
    await expect(
      runDashboardResource(env, access, "save_resource", {
        ...base,
        data: {
          cardEdits: [
            { action: "upsert", card: { ...config.cards[0], id: "new" } },
          ],
        },
      }),
    ).rejects.toThrow("invalid_input");
    const updated = await runDashboardResource(env, access, "save_resource", {
      ...base,
      data: {
        cardEdits: [
          { action: "remove", cardId: "card-0" },
          { action: "upsert", card: config.cards[1], size: "fat" },
        ],
      },
    });
    expect(updated).toMatchObject({ version: "2", data: { cardCount: 1 } });
    const detail = await runDashboardResource(env, access, "get_resource", {
      subject: personal,
      id: "layout",
      view: "definition",
      includeConfig: true,
    });
    expect(detail).toMatchObject({
      data: {
        config: {
          layout: {
            items: [{ cardId: "card-1", size: "fat" }],
            overrides: { "2": { order: ["card-1"], sizes: {} } },
          },
        },
      },
    });
  });
  it("maps failed database reads to safe REST errors and rejects lost revisions", async () => {
    const { env, database } = fixture();
    const dashboard = await createTeamDashboard(env, "owner", "team");
    const base = {
      subject: team,
      id: dashboard.id,
      expectedVersion: String(dashboard.revision),
    };
    database.exec(
      "CREATE TRIGGER ignore_dashboard_update BEFORE UPDATE ON dashboards BEGIN SELECT RAISE(IGNORE); END; CREATE TRIGGER ignore_dashboard_delete BEFORE DELETE ON dashboards BEGIN SELECT RAISE(IGNORE); END;",
    );
    await expect(
      runDashboardResource(env, access, "save_resource", {
        ...base,
        action: "update",
        data: { name: "Lost" },
      }),
    ).rejects.toThrow("conflict");
    await expect(
      runDashboardResource(env, access, "delete_resource", {
        ...base,
        confirmId: dashboard.id,
      }),
    ).rejects.toThrow("conflict");
    const key: ApiKeyPrincipal = {
      keyId: "key",
      teamId: "team-a",
      prefix: "prefix",
      name: "Key",
      scopes: ["analysis:read"],
      siteIds: ["site-a1"],
      status: "active",
    };
    const failEnv = {
      ...env,
      MAIN_SECRET: "test-secret",
      DB: {
        prepare() {
          throw Error("private database diagnostic");
        },
      } as unknown as D1Database,
    };
    for (const routeId of [
      "core.team.dashboards.list",
      "core.team.dashboards.get",
    ] as const) {
      const response = await dispatchApiV1CoreRoute({
        routeId,
        request: new Request("https://app.test/api/v1/team/dashboards"),
        env: failEnv,
        principal: key,
        dashboardId: dashboard.id,
      });
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(body).toContain("internal_error");
      expect(body).not.toContain("private database diagnostic");
    }
  });
  it("enforces REST query validation, signed pagination, and key-bound cursors", async () => {
    const { env: baseEnv } = fixture();
    const env = {
      ...baseEnv,
      MAIN_SECRET: "dashboard-cursor-test-secret",
    } as Env;
    await createTeamDashboard(env, "owner", "team");
    await createTeamDashboard(env, "member", "team");
    const key: ApiKeyPrincipal = {
      keyId: "key",
      teamId: "team-a",
      prefix: "prefix",
      name: "Key",
      scopes: ["analysis:read"],
      siteIds: ["site-a1"],
      status: "active",
    };
    const rest = (query: string, principal = key, id?: string) =>
      dispatchApiV1CoreRoute({
        routeId: id ? "core.team.dashboards.get" : "core.team.dashboards.list",
        request: new Request(
          "https://app.test/api/v1/team/dashboards" +
            (id ? "/" + id : "") +
            query,
        ),
        env,
        principal,
        dashboardId: id,
      });
    expect(
      (await rest("", { ...key, scopes: ["analytics:read"] })).status,
    ).toBe(403);
    expect((await rest("?limit=1&limit=2")).status).toBe(400);
    expect((await rest("?limit=0")).status).toBe(400);
    expect((await rest("?cursor=malformed")).status).toBe(400);
    expect(
      (await rest("?includeConfig=true&cardId=card", key, "missing")).status,
    ).toBe(400);
    const first = await rest("?limit=1");
    expect(first.status).toBe(200);
    const p = (await first.json()) as {
      data: { items: { id: string }[]; pagination: { nextCursor: string } };
    };
    expect(p.data.pagination.nextCursor).toBeTruthy();
    const q =
      "?limit=1&cursor=" + encodeURIComponent(p.data.pagination.nextCursor);
    expect((await rest(q, { ...key, keyId: "other" })).status).toBe(400);
    const second = await rest(q);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      data: {
        pagination: { hasMore: false, nextCursor: null },
        items: [{ id: expect.not.stringMatching(p.data.items[0].id) }],
      },
    });
  });
});
