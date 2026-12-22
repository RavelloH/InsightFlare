import type { DatabaseSync } from "node:sqlite";

import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import {
  canvasTransformSchema,
  executeCanvasTransforms,
  executeInternalScopedMetricDag,
} from "@/lib/analytics/canvas-transforms";
import { datasetValue, RawVisitPeriodPair } from "@/lib/analytics/dataset";
import { dispatchApiV1CoreRoute } from "@/lib/api-v1/application/core-dispatcher";
import {
  canvasDashboardDetailQueryOptions,
  createCanvasDashboard,
  getCanvasDashboard,
  getPrivateScopedCanvasDashboard,
  previewPrivateCanvasCardSource,
  previewPrivateCanvasObservedActivity,
  readCanvasCard,
  readPrivateScopedCanvasCard,
  readPrivateScopedCanvasCardBatch,
  savePrivateCanvasCardSource,
  updateCanvasDashboard,
} from "@/lib/custom-dashboards/client/api";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/contract/canvas-http";
import {
  DASHBOARD_CONFIG_VERSION,
  DASHBOARD_LIMITS,
  dashboardConfigSchema,
  type DataSource,
} from "@/lib/custom-dashboards/contract/config";
import {
  buildPrivateCanvasObservedCard,
  buildPrivateCanvasPageEventConversionCard,
  buildPrivateCanvasTimeCard,
  buildPrivateCanvasVisitCard,
  dashboardConfigV2Schema,
  migrateDashboardConfigV1,
  PRIVATE_HOURLY_VISIT_MAX_POINTS,
  PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
  privateScopedDashboardConfigSchema,
} from "@/lib/custom-dashboards/contract/config-v2";
import { demoOverviewConfig } from "@/lib/custom-dashboards/demo/store";
import { createCanvasRequestScheduler } from "@/lib/custom-dashboards/query/canvas-query-scheduler";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import type { ResolvedCanvasScopedExplore } from "@/lib/custom-dashboards/server/canvas-host";
import {
  readPrivateCanvasCardData,
  readPrivateCanvasFusedVisitMetricDemandProof,
  readPrivateCanvasMeteredScopedCard,
  readPrivateCanvasMeteredVisitViewsProof,
  readPrivateCanvasPairedDemandProof,
  readPrivateCanvasVisitAlignmentProof,
} from "@/lib/custom-dashboards/server/canvas-private";
import {
  planPrivateVisitScalarBatch,
  readCanvasCardData,
  readInternalFusedVisitMetricDemand,
} from "@/lib/custom-dashboards/server/card-data";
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
import { createQueryTime } from "@/lib/edge/analytics/contract";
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

function fixture() {
  const database = createMigratedDatabase();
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
  return privateScopedDashboardConfigSchema.parse({
    version: PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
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

function insertReadOnlyScopedDashboard(
  database: DatabaseSync,
  id: string,
  ownerId: string,
  teamId: string,
  source: Exclude<DataSource, { type: "site" }>,
  cardIds: readonly string[] = ["read-only-card"],
) {
  const config = persistedScopedConfig(source, cardIds);
  database
    .prepare(
      "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,?,?,'private','Scoped read only',?,?,1)",
    )
    .run(id, ownerId, teamId, JSON.stringify(config), config.version);
  return config;
}

const factStatement =
  /\b(?:visits|events|visit_hourly_rollups|event_hourly_rollups)\b/i;

describe("dashboard resource API", () => {
  it("saves covered hourly and local-day Views through the owner graph without certifying a filtered or partial day", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      const { database, env } = fixture();
      const id = "e7aedd17-936e-41bd-9f25-d22c91bc51d7",
        team = { type: "team", teamId: "team-a" } as const;
      const ids = ["hours", "days", "means"] as const;
      const cfg = insertReadOnlyScopedDashboard(
        database,
        id,
        "owner",
        "team-a",
        team,
        ids,
      );
      const originals = ids.map((k) =>
        buildPrivateCanvasVisitCard(k, k, team)!,
      );
      database
        .prepare("UPDATE dashboards SET config_json=? WHERE id=?")
        .run(JSON.stringify({ ...cfg, cards: originals }), id);
      database.exec(
        "UPDATE sites SET created_at=1; INSERT INTO site_identities(site_id) SELECT id FROM sites",
      );
      const h = 3_600_000,
        from = Date.UTC(2024, 10, 3, 4),
        to = Date.UTC(2024, 10, 4, 5);
      const put =
        database.prepare(`INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname)
      SELECT site_pk,site_id,?,'s','v','/',?,?,'complete','oracle.test' FROM site_identities WHERE site_id=?`);
      // Two distinct 01:xx hours in New York; one contains two stored views.
      for (const [i, [site, at]] of (
        [
          ["site-a1", from],
          ["site-a1", from + h + 600],
          ["site-a2", from + 2 * h + 600],
          ["site-a1", from + 2 * h + 900],
          ["site-b1", from + h],
          ["site-a1", to],
          ["site-a2", from - 1],
        ] as const
      ).entries())
        put.run("time-oracle-" + i, at, at, site);
      const count = database.prepare(
        "SELECT COUNT(*) n FROM visits WHERE site_id IN ('site-a1','site-a2') AND started_at>=? AND started_at<?",
      );
      const sample = (s: number, e: number) => Number(count.get(s, e)!.n);
      const grid = Array.from({ length: 25 }, (_, i) => [
        from + i * h,
        from + (i + 1) * h,
        sample(from + i * h, from + (i + 1) * h),
      ]);
      expect(grid.slice(0, 3).map((x) => x[2])).toEqual([1, 1, 2]);
      const daily = [[from, to, sample(from, to)]];
      expect(daily[0]![2]).toBe(4);
      const range = {
        kind: "absolute",
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        timeZone: "America/New_York",
      };
      const rangeArg = (v: typeof range) =>
        "&timeRange=" + encodeURIComponent(JSON.stringify(v));
      const http = "?configVersion=3&view=data&cardId=";
      const trace: SqliteD1Trace = { preparedSql: [], bindings: [] },
        traced = { ...env, DB: createSqliteD1Database(database, trace) } as Env;
      const fact = () => trace.preparedSql.filter((s) => factStatement.test(s));
      type Row = { values: Record<string, { value: unknown }> };
      const tuples = (rows: Row[]) =>
        rows.map(({ values: v }) => [
          v.bucketStart!.value,
          v.bucketEndExclusive!.value,
          v.views!.value,
        ]);
      for (const [i, mode] of (
        ["fillTimeGaps", "resampleTime", "runningHourlyMean"] as const
      ).entries()) {
        const draftCard = buildPrivateCanvasTimeCard(originals[i]!, mode)!;
        expect(draftCard).not.toBeNull();
        const query = http + ids[i]!,
          body = { draftCard, expectedRevision: i + 1 };
        trace.preparedSql.length = 0;
        const preview = await call(traced, "owner", "POST", {
          id,
          query,
          body: { ...body, timeRange: range },
        });
        expect(preview.status).toBe(200);
        expect(preview.json.data.status).toBe("ok");
        const data = preview.json.data.datasets[1];
        expect(tuples(data.rows)).toEqual(
          mode === "resampleTime" ? daily : grid,
        );
        if (mode === "runningHourlyMean") {
          expect(
            data.rows.map(({ values }: Row) => [
              values.prefixViews!.value,
              values.prefixBuckets!.value,
              values.prefixMeanViews!.value,
            ]),
          ).toEqual(
            grid.map((bucket, j) => {
              const total = sample(from, bucket[1]!);
              return [total, j + 1, total / (j + 1)];
            }),
          );
          expect(data.metadata).toMatchObject({
            precision: "approximate",
            prefixMean: { kind: "stored-visit-hour-prefix" },
          });
        }
        if (i === 0) {
          expect(
            data.rows
              .slice(0, 3)
              .map((r: Row) => r.values.utcOffsetSeconds!.value),
          ).toEqual([-14400, -14400, -18000]);
          expect(data.rows[3].values.observation.value).toBe(
            "confirmed-absent",
          );
        }
        expect(fact()).toHaveLength(2);
        expect(
          trace.preparedSql.filter((s) => /^UPDATE/i.test(s)),
        ).toHaveLength(0);
        trace.preparedSql.length = 0;
        expect(
          (await call(traced, "owner", "PATCH", { id, query, body })).status,
        ).toBe(200);
        expect(fact()).toHaveLength(0);
        expect(
          (await call(traced, "owner", "PATCH", { id, query, body })).status,
        ).toBe(409);
        const reload = await call(traced, "owner", "GET", {
          id,
          query: query + rangeArg(range),
        });
        expect(reload.json.data.datasets).toEqual(preview.json.data.datasets);
      }
      trace.preparedSql.length = 0;
      const batch = await call(traced, "owner", "GET", {
        id,
        query:
          "?configVersion=3&view=data-batch&cardId=hours&cardId=days&cardId=means" +
          rangeArg(range),
      });
      expect(
        batch.json.cards.map(
          (x: { data: { status: string } }) => x.data.status,
        ),
      ).toEqual(["ok", "ok", "ok"]);
      expect(fact()).toHaveLength(2); // one shared protected leaf across two registered calculations
      for (const [user, suffix] of [
        ["member", ""],
        ["owner", "&filterDsl=" + encodeURIComponent('page.path eq "/hidden"')],
      ]) {
        trace.preparedSql.length = 0;
        const response = await call(traced, user!, "GET", {
          id,
          query: http + "days" + rangeArg(range) + suffix,
        });
        if (user === "member") expect(response.status).toBe(404);
        else
          expect(response.json.data).toMatchObject({
            status: "unavailable",
            datasets: [],
          });
        expect(fact()).toHaveLength(0);
      }
      const notDay = await call(traced, "owner", "GET", {
        id,
        query:
          http +
          "days" +
          rangeArg({ ...range, to: new Date(to - h).toISOString() }),
      });
      expect(notDay.json.data).toMatchObject({
        status: "partial",
        queries: [{ status: "ok" }],
        transformIssues: [
          {
            side: "current",
            issue: {
              code: "incomplete_data",
              path: ["transforms", 0, "inputs"],
            },
          },
        ],
      });
      expect(
        notDay.json.data.datasets.map((x: { id: string }) => x.id),
      ).toEqual(["visit-views"]);
      // A different capability: actual authorized scalar pairs, not a period inferred
      // from the hourly grid. Existing previous rule excludes the 1 ms gap at from-1.
      const pEnd = from - 1,
        pStart = pEnd - (to - from),
        qPeriod = http + "means";
      for (const [j, at] of [pStart, pStart + 5, pEnd - 1].entries())
        put.run("earlier-" + j, at, at, j === 2 ? "site-a2" : "site-a1");
      const compare = buildPrivateCanvasTimeCard(
        originals[2]!,
        "compareStoredPeriods",
      )!;
      const periodBody = { expectedRevision: 4, draftCard: compare };
      const ratio = (current: number, previous: number) => [
        current,
        previous,
        current - previous,
        previous ? (current - previous) / previous : null,
        previous ? (100 * current) / previous : null,
      ];
      const prior = sample(pStart, pEnd),
        thisWindow = sample(from, to);
      expect([thisWindow, prior]).toEqual([4, 3]);
      trace.preparedSql.length = 0;
      const comparison = await call(traced, "owner", "POST", {
        id,
        query: qPeriod,
        body: { ...periodBody, timeRange: range },
      });
      expect(comparison.status).toBe(200);
      expect(comparison.json.data.status).toBe("ok");
      const compRows = (ds: { rows: { values: Record<string, unknown> }[] }) =>
        [
          "currentViews",
          "previousViews",
          "deltaViews",
          "relativeChange",
          "baselineIndex",
        ].map((k) => ds.rows[0]!.values[k]);
      const output = comparison.json.data.datasets[1];
      expect(compRows(output)).toEqual(
        ratio(thisWindow, prior).map(datasetValue),
      );
      expect(output.metadata).toMatchObject({
        precision: "approximate",
        visitPeriodComparison: {
          kind: "stored-visit-equal-elapsed",
          current: { fromMs: from, toMs: to },
          previous: { fromMs: pStart, toMs: pEnd },
          baseline: "positive",
        },
      });
      expect(fact()).toHaveLength(4);
      trace.preparedSql.length = 0;
      const savedPair = await call(traced, "owner", "PATCH", {
        id,
        query: qPeriod,
        body: periodBody,
      });
      expect(savedPair.json.revision).toBe(5);
      expect(fact()).toHaveLength(0);
      const savedRead = await call(traced, "owner", "GET", {
        id,
        query: qPeriod + rangeArg(range),
      });
      expect(savedRead.json.data.datasets).toEqual(
        comparison.json.data.datasets,
      );
      const referenceOnly = await call(traced, "owner", "GET", {
        id,
        query:
          qPeriod +
          rangeArg({
            ...range,
            from: new Date(pStart).toISOString(),
            to: new Date(pEnd).toISOString(),
          }),
      });
      expect(compRows(referenceOnly.json.data.datasets[1])).toEqual(
        ratio(prior, 0).map(datasetValue),
      );
      expect(
        referenceOnly.json.data.datasets[1].metadata.visitPeriodComparison
          .baseline,
      ).toBe("zero");
      trace.preparedSql.length = 0;
      expect(
        (
          await call(traced, "member", "GET", {
            id,
            query: qPeriod + rangeArg(range),
          })
        ).status,
      ).toBe(404);
      expect(fact()).toHaveLength(0);
      database
        .prepare("UPDATE sites SET created_at=? WHERE id='site-a2'")
        .run(Math.floor(from / 1000) + 1);
      const newSite = await call(traced, "owner", "GET", {
        id,
        query: http + "hours" + rangeArg(range),
      });
      expect(newSite.json.data).toMatchObject({
        status: "unavailable",
        datasets: [],
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("previews and saves the Page visitor conversion without changing its cohort or spending a separate fact read per sibling", async () => {
    const { database, env } = fixture(),
      team = { type: "team", teamId: "team-a" } as const;
    const id = "0ed4cd3e-4d82-4da2-bf5c-a22883ec0033",
      q = "visit-views",
      keys = [
        "editable",
        "twin",
        "other-event",
        "depth",
        "membership",
        "views",
      ] as const;
    insertReadOnlyScopedDashboard(database, id, "owner", "team-a", team, keys);
    const initial = persistedScopedConfig(team, keys);
    const source = buildPrivateCanvasVisitCard(keys[0], keys[0], team)!;
    const conversion = (id: string, target: string) =>
      buildPrivateCanvasPageEventConversionCard(id, id, team, target, q)!;
    const draft = conversion(keys[0], "custom:signup");
    const cards = [
      source,
      conversion(keys[1], "custom:signup"),
      conversion(keys[2], "custom:other"),
      buildPrivateCanvasObservedCard(
        keys[3],
        keys[3],
        team,
        "session.observed_views_histogram",
        "table",
        q,
      )!,
      buildPrivateCanvasObservedCard(
        keys[4],
        keys[4],
        team,
        "visitor.observed_sessions_histogram",
        "table",
        q,
      )!,
      buildPrivateCanvasVisitCard(keys[5], keys[5], team)!,
    ];
    database
      .prepare("UPDATE dashboards SET config_json=? WHERE id=?")
      .run(JSON.stringify({ ...initial, cards }), id);
    database.exec("INSERT INTO site_identities(site_id) SELECT id FROM sites");
    const from = Date.parse("2026-12-16T06:00:00Z"),
      to = from + 3600000;
    const page = database.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,?1,?2,?2,'/',?3,?3,'complete','fixture.test' FROM site_identities WHERE site_id=?4",
    );
    for (const [site, i, v, at] of [
      ["site-a1", "p1", "x", from],
      ["site-a1", "p2", "y", from + 10],
      ["site-a2", "p3", "x", to - 1],
      ["site-b1", "private", "x", from],
    ] as const)
      page.run(i, v, at, site);
    database.exec(
      "INSERT INTO event_names(site_pk,name) SELECT site_pk,'signup' FROM site_identities",
    );
    // Team A recognizes "other" on one authorized site, but has no such fact
    // in the reporting window. A registration exclusively on team B must not
    // supply either a zero or evidence that a foreign event name exists.
    database.exec(
      "INSERT INTO event_names(site_pk,name) SELECT site_pk,'other' FROM site_identities WHERE site_id='site-a2'",
    );
    database.exec(
      "INSERT INTO event_names(site_pk,name) SELECT site_pk,'foreign-only' FROM site_identities WHERE site_id='site-b1'",
    );
    const ev = database.prepare(
      "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,visitor_id,node_count,payload_bytes) SELECT s.site_pk,?1,n.id,?2,?2,'browser',?3,?4,1,2 FROM site_identities s JOIN event_names n ON n.site_pk=s.site_pk AND n.name='signup' WHERE s.site_id=?5",
    );
    for (const [site, key, at, p, v] of [
      ["site-a1", "e1", from, "p1", null],
      ["site-a1", "e2", from + 1, "p1", null],
      ["site-a2", "e1", from + 2, null, "x"],
      ["site-a1", "empty", from + 3, null, null],
      ["site-a1", "late", to + 1, null, "y"],
      ["site-b1", "private", from, null, "x"],
    ] as const)
      ev.run(key, at, p, v, site);
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] },
      traced = { ...env, DB: createSqliteD1Database(database, trace) } as Env;
    const timeRange = {
        kind: "absolute",
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        timeZone: "UTC",
      },
      range = "&timeRange=" + encodeURIComponent(JSON.stringify(timeRange)),
      query = "?configVersion=3&view=data&cardId=editable",
      body = { expectedRevision: 1, draftCard: draft },
      facts = () => trace.preparedSql.filter((sql) => factStatement.test(sql)),
      writes = () => trace.preparedSql.filter((sql) => /^UPDATE\b/i.test(sql));
    const expected = {
      eventCount: { kind: "value", value: 4 },
      observedPageVisitors: { kind: "value", value: 3 },
      convertedPageVisitors: { kind: "value", value: 2 },
      conversionRate: { kind: "value", value: 2 / 3 },
    };
    const preview = await call(traced, "owner", "POST", {
      id,
      query,
      body: { ...body, timeRange },
    });
    expect(preview.json.data).toMatchObject({
      status: "ok",
      datasets: [
        {
          rows: [{ values: expected }],
          metadata: {
            precision: "approximate",
            provider: {
              basis: "page-event-site-local-intersection",
              countsPrecision: "exact",
              ratePrecision: "binary64",
            },
          },
        },
      ],
    });
    expect(facts()).toHaveLength(1);
    expect(writes()).toHaveLength(0);
    trace.preparedSql.length = 0;
    expect(
      (await call(traced, "owner", "PATCH", { id, query, body })).json.revision,
    ).toBe(2);
    expect(facts()).toHaveLength(0);
    expect(writes()).toHaveLength(1);
    expect(
      (await call(traced, "owner", "PATCH", { id, query, body })).status,
    ).toBe(409);
    const stored = JSON.parse(
      String(
        database
          .prepare("SELECT config_json FROM dashboards WHERE id=?")
          .get(id)!.config_json,
      ),
    );
    expect(stored.cards).toEqual([draft, ...cards.slice(1)]);
    expect(stored.layout).toEqual(initial.layout);
    const single = await call(traced, "owner", "GET", {
      id,
      query: query + range,
    });
    expect(single.json.data.datasets).toEqual(preview.json.data.datasets);
    const noPeople = await call(traced, "owner", "GET", {
      id,
      query:
        query +
        "&timeRange=" +
        encodeURIComponent(
          JSON.stringify({
            ...timeRange,
            from: new Date(to).toISOString(),
            to: new Date(to + 1000).toISOString(),
          }),
        ),
    });
    expect(noPeople.json.data.datasets[0].metadata).toMatchObject({
      precision: "exact",
      provider: { countsPrecision: "exact", ratePrecision: "not-applicable" },
    });
    expect(noPeople.json.data.datasets[0].rows[0].values).toMatchObject({
      eventCount: datasetValue(1),
      observedPageVisitors: datasetValue(0),
      convertedPageVisitors: datasetValue(0),
      conversionRate: datasetValue(null),
    });
    trace.preparedSql.length = 0;
    const many = await call(traced, "owner", "GET", {
      id,
      query:
        "?configVersion=3&view=data-batch" +
        keys.map((k) => "&cardId=" + k).join("") +
        range,
    });
    expect(
      many.json.cards.map(
        (item: { data: { status: string } }) => item.data.status,
      ),
    ).toEqual(keys.map(() => "ok"));
    expect(many.json.cards[0].data.datasets[0].rows).toEqual(
      many.json.cards[1].data.datasets[0].rows,
    );
    expect(many.json.cards[2].data.datasets[0].rows[0].values).toMatchObject({
      eventCount: datasetValue(0),
      observedPageVisitors: datasetValue(3),
      convertedPageVisitors: datasetValue(0),
      conversionRate: datasetValue(0),
    });
    expect(facts().filter((s) => s.includes("converted AS ("))).toHaveLength(2);
    expect(facts()).toHaveLength(6); // distinct selectors 2 + Session/Visitor histograms 2 + Views 2.
    expect(writes()).toHaveLength(0);
    trace.preparedSql.length = 0;
    for (const key of ["custom:foreign-only", "custom:never-defined"]) {
      const before = database
        .prepare("SELECT revision,config_json FROM dashboards WHERE id=?")
        .get(id);
      const rejected = await call(traced, "owner", "POST", {
        id,
        query,
        body: {
          expectedRevision: 2,
          timeRange,
          draftCard: conversion(keys[0], key),
        },
      });
      expect(rejected.status).toBe(200);
      expect(rejected.json.data).toMatchObject({
        status: "unavailable",
        datasets: [],
        queries: [
          { queryId: q, status: "error", code: "unknown_event_target" },
        ],
      });
      expect(
        database
          .prepare("SELECT revision,config_json FROM dashboards WHERE id=?")
          .get(id),
      ).toEqual(before);
      expect(writes()).toHaveLength(0);
    }
    trace.preparedSql.length = 0;
    expect(
      (await call(traced, "member", "GET", { id, query: query + range }))
        .status,
    ).toBe(404);
    expect(facts()).toHaveLength(0);
  });

  it("preserves unrelated saved card families when a valid owner tries an otherwise valid dual-Views transition", async () => {
    const { database, env } = fixture(),
      team = { type: "team", teamId: "team-a" } as const;
    const subset = { type: "sites" as const, siteIds: ["site-a1", "site-a3"] };
    // The explicit-sites selector accepts 2+ sites; this third team site
    // is authorized but has no observations (team=2, chosen A1+A3=1).
    database.exec(
      "INSERT INTO sites (id,team_id,name,domain) VALUES ('site-a3','team-a','A3','a3.test')",
    );
    const id = "70dda6d9-86c7-4978-ad47-709de5c8edec",
      keys = ["conversion", "histogram", "time", "permitted"] as const;
    const config = insertReadOnlyScopedDashboard(
      database,
      id,
      "owner",
      "team-a",
      team,
      keys,
    );
    const views = (key: string) => buildPrivateCanvasVisitCard(key, key, team)!;
    const cards = [
      buildPrivateCanvasPageEventConversionCard(
        keys[0],
        keys[0],
        team,
        "custom:signup",
        "visit-views",
      )!,
      buildPrivateCanvasObservedCard(
        keys[1],
        keys[1],
        team,
        "session.observed_views_histogram",
        "table",
        "visit-views",
      )!,
      buildPrivateCanvasTimeCard(views(keys[2]), "fillTimeGaps")!,
      views(keys[3]),
    ];
    database
      .prepare("UPDATE dashboards SET config_json=? WHERE id=?")
      .run(JSON.stringify({ ...config, cards }), id);
    database.exec(
      "UPDATE sites SET created_at=1;INSERT INTO site_identities(site_id) SELECT id FROM sites;",
    );
    const t = Date.UTC(2024, 10, 3, 4),
      r = {
        kind: "absolute",
        from: new Date(t).toISOString(),
        to: new Date(t + 3600000).toISOString(),
        timeZone: "UTC",
      };
    database
      .prepare(
        `INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname)
      SELECT site_pk,site_id,'family-'||site_id,'session','visitor','/',?1,?1,'complete','a.test' FROM site_identities WHERE site_id IN('site-a1','site-a2')`,
      )
      .run(t);
    database.exec(
      "INSERT INTO event_names(site_pk,name) SELECT site_pk,'signup' FROM site_identities WHERE site_id='site-a1'",
    );
    database
      .prepare(
        `INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,visitor_id,node_count,payload_bytes)
      SELECT site_pk,'family-signup',id,?1,?1,'browser','family-site-a1',NULL,1,2 FROM event_names WHERE name='signup'`,
      )
      .run(t);
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] },
      traced = { ...env, DB: createSqliteD1Database(database, trace) } as Env;
    const queries = (key: string) => "?configVersion=3&view=data&cardId=" + key,
      range = "&timeRange=" + encodeURIComponent(JSON.stringify(r));
    const record = () =>
      database
        .prepare("SELECT config_json,revision FROM dashboards WHERE id=?")
        .get(id);
    const original = record();
    // Same legal dual graph, same+authorized left source, same card/query ID
    // and title as each old card. Only the before/after family differs.
    const dual = (key: string) => {
      const v = views(key),
        q = v.queries[0]!;
      return {
        ...v,
        queries: [q, { ...q, id: "other", source: subset }],
        transforms: [
          {
            kind: "align",
            id: "both",
            inputs: [q.id, "other"],
            params: {
              mode: "inner",
              broadcast: "right",
              keys: [],
              matchAbsent: "never",
              rightFields: [{ fieldId: "views", as: "rightViews" }],
            },
          },
          {
            kind: "formula",
            id: "delta",
            inputs: ["both"],
            params: {
              dialect: "expr-v1",
              outputs: [
                {
                  fieldId: "delta",
                  expression: "a - b",
                  variables: [
                    { name: "a", ref: { datasetId: "both", fieldId: "views" } },
                    {
                      name: "b",
                      ref: { datasetId: "both", fieldId: "rightViews" },
                    },
                  ],
                },
              ],
            },
          },
        ],
        visualization: {
          mode: "preset",
          presetId: "metric",
          presetVersion: 1,
          bindings: { value: [{ datasetId: "delta", fieldId: "delta" }] },
        },
      };
    };
    // Different HTTP requests normally capture different as-of instants.
    // Compare complete payloads at one instant without mocking facts or timers.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      for (const name of keys.slice(0, 3)) {
        const query = queries(name),
          first = await call(traced, "owner", "GET", {
            id,
            query: query + range,
          });
        expect(first.status).toBe(200);
        expect(first.json.data.status).toBe("ok");
        for (const method of ["POST", "PATCH"] as const) {
          trace.preparedSql.length = 0;
          const result = await call(traced, "owner", method, {
            id,
            query,
            body: {
              expectedRevision: 1,
              draftCard: dual(name),
              ...(method === "POST" ? { timeRange: r } : {}),
            },
          });
          expect(result.status).toBe(422);
          expect(
            trace.preparedSql.filter(
              (s) =>
                factStatement.test(s) ||
                /^\s*(UPDATE|DELETE|INSERT)\b/i.test(s),
            ),
          ).toHaveLength(0);
          expect(record()).toEqual(original);
        }
        expect(
          (await call(traced, "owner", "GET", { id, query: query + range }))
            .json.data,
        ).toEqual(first.json.data);
      }
      // Not a blanket failure: independent Views -> exact same graph is accepted and CAS-saved.
      const query = queries(keys[3]),
        body = { expectedRevision: 1, draftCard: dual(keys[3]) };
      const yes = await call(traced, "owner", "POST", {
        id,
        query,
        body: { ...body, timeRange: r },
      });
      expect(yes.status).toBe(200);
      expect(yes.json.data.status).toBe("ok");
      const delta = yes.json.data.datasets.find(
        (d: { id: string }) => d.id === "delta",
      );
      expect(delta).not.toHaveProperty("totals");
      expect(delta.metadata.provider.query.filterScope).toEqual({
        requested: "auto",
        resolved: "event",
      });
      expect(
        yes.json.data.datasets.find((d: { id: string }) => d.id === "delta")
          .rows[0].values.delta,
      ).toEqual(datasetValue(1));
      expect(
        (await call(traced, "owner", "PATCH", { id, query, body })).json
          .revision,
      ).toBe(2);
      const saved = record()!;
      expect(JSON.parse(String(saved.config_json)).cards.slice(0, 3)).toEqual(
        cards.slice(0, 3),
      );
      expect(
        (await call(traced, "owner", "GET", { id, query: query + range })).json
          .data.datasets,
      ).toEqual(yes.json.data.datasets);
    } finally {
      clock.mockRestore();
    }
  });

  it("previews, CAS-saves and reloads both raw observed distributions on the ordinary owner card path", async () => {
    const { database, env } = fixture();
    const id = "4317dcb9-6ab3-461a-a582-1a176a5b0dac",
      team = { type: "team", teamId: "team-a" } as const;
    const keys = ["session-card", "visitor-card", "sibling"] as const,
      q = "visit-views";
    insertReadOnlyScopedDashboard(database, id, "owner", "team-a", team, keys);
    const config = persistedScopedConfig(team, keys);
    const cards = keys.map((key) =>
      buildPrivateCanvasVisitCard(key, key, team)!,
    );
    database
      .prepare("UPDATE dashboards SET config_json=? WHERE id=?")
      .run(JSON.stringify({ ...config, cards }), id);
    database.exec("INSERT INTO site_identities(site_id) SELECT id FROM sites");
    const from = Date.parse("2026-12-15T05:00:00Z"),
      to = from + 3600000;
    const insert =
      database.prepare(`INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname)
     SELECT site_pk,site_id,?,?,?,'/',?,?,'complete','fixture.test' FROM site_identities WHERE site_id=?`);
    for (const [i, [site, session, visitor, at]] of (
      [
        ["site-a1", "overlap", "v", from],
        ["site-a1", "overlap", "v", from + 1],
        ["site-a1", "  ", "w", from + 2],
        ["site-a2", "overlap", "v", to - 1],
        ["site-a2", "exclusive", "v2", to],
        ["site-a2", "earlier", "old", from - 1],
        ["site-b1", "foreign", "foreign", from],
      ] as const
    ).entries())
      insert.run("golden-page-" + i, session, visitor, at, at, site);
    database.exec(`INSERT INTO event_names(site_pk,name,created_at) SELECT site_pk,'never-a-page',1 FROM site_identities WHERE site_id='site-a1';
        INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,visitor_id,session_id,node_count,payload_bytes)
        SELECT site_pk,'standalone-only',id,${from},${from},'server','only-event-v','only-event-s',1,2 FROM event_names WHERE name='never-a-page'`);
    // Independent SQL population: first form site-local observed entities, not facts or global identities.
    const sessionCounts = database
      .prepare(
        "SELECT COUNT(*) n FROM visits WHERE site_id IN ('site-a1','site-a2') AND started_at>=? AND started_at<? AND TRIM(session_id)<>'' GROUP BY site_pk,session_id ORDER BY n",
      )
      .all(from, to)
      .map((x) => x.n);
    const visitorCounts = database
      .prepare(
        "SELECT COUNT(DISTINCT CASE WHEN TRIM(session_id)<>'' THEN session_id END) n FROM visits WHERE site_id IN ('site-a1','site-a2') AND started_at>=? AND started_at<? AND TRIM(visitor_id)<>'' GROUP BY site_pk,visitor_id ORDER BY n",
      )
      .all(from, to)
      .map((x) => x.n);
    expect(sessionCounts).toEqual([1, 2]);
    expect(visitorCounts).toEqual([0, 1, 1]);
    const spec = [
      ["session.observed_views_histogram", "observedSessions", [1, 1, 0, 0]],
      ["visitor.observed_sessions_histogram", "observedVisitors", [1, 2, 0, 0]],
    ] as const;
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] },
      traced = { ...env, DB: createSqliteD1Database(database, trace) } as Env;
    const facts = () => trace.preparedSql.filter((s) => factStatement.test(s)),
      writes = () => trace.preparedSql.filter((s) => /^UPDATE\b/i.test(s));
    const timeRange = {
      kind: "absolute",
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      timeZone: "America/New_York",
    };
    const base = "?configVersion=3&view=data&cardId=",
      readRange = "&timeRange=" + encodeURIComponent(JSON.stringify(timeRange));
    const row = () =>
      database
        .prepare("SELECT config_json, revision FROM dashboards WHERE id=?")
        .get(id)!;
    for (const [index, [cap, field, expected]] of spec.entries()) {
      const cardId = keys[index]!,
        draftCard = buildPrivateCanvasObservedCard(
          cardId,
          cardId,
          team,
          cap,
          "table",
          q,
        );
      expect(draftCard).not.toBeNull();
      const expectedRevision = index + 1,
        body = { expectedRevision, draftCard },
        query = base + cardId;
      const before = row();
      trace.preparedSql.length = 0;
      const preview = await call(traced, "owner", "POST", {
        id,
        query,
        body: { ...body, timeRange },
      });
      expect(preview.status).toBe(200);
      expect(preview.json.data.status).toBe("ok");
      const ds = preview.json.data.datasets[0];
      expect(
        ds.rows.map(
          (r: { values: Record<string, { value: number }> }) =>
            r.values[field]!.value,
        ),
      ).toEqual(expected);
      expect(ds.metadata).toMatchObject({
        provenance: "raw",
        factSource: "visit",
        precision: "exact",
        provider: { status: "observed", basis: "report-only" },
      });
      expect(facts()).toHaveLength(1);
      expect(writes()).toHaveLength(0);
      expect(row()).toEqual(before);
      trace.preparedSql.length = 0;
      expect(
        (await call(traced, "owner", "PATCH", { id, query, body })).json
          .revision,
      ).toBe(expectedRevision + 1);
      expect(writes()).toHaveLength(1);
      expect(facts()).toHaveLength(0);
      expect(
        (await call(traced, "owner", "PATCH", { id, query, body })).status,
      ).toBe(409);
      expect(
        (await call(traced, "owner", "GET", { id, query: query + readRange }))
          .json.data.datasets,
      ).toEqual([ds]);
      const empty = {
        ...timeRange,
        from: new Date(to + 2000).toISOString(),
        to: new Date(to + 4000).toISOString(),
      };
      const e = await call(traced, "owner", "GET", {
        id,
        query:
          query + "&timeRange=" + encodeURIComponent(JSON.stringify(empty)),
      });
      expect(e.json.data.datasets[0]).toMatchObject({
        rows: [],
        metadata: { provider: { status: "empty" } },
      });
      const denied = await call(traced, "owner", "GET", {
        id,
        query:
          query +
          readRange +
          "&filterDsl=" +
          encodeURIComponent('page.path eq "/nonexistent"'),
      });
      expect(denied.json.data).toMatchObject({
        status: "unavailable",
        datasets: [],
      });
    }
    trace.preparedSql.length = 0;
    const batch = await call(traced, "owner", "GET", {
      id,
      query:
        "?configVersion=3&view=data-batch&cardId=session-card&cardId=visitor-card" +
        readRange,
    });
    expect(
      batch.json.cards.map(
        (item: { data: { status: string } }) => item.data.status,
      ),
    ).toEqual(["ok", "ok"]);
    expect(facts()).toHaveLength(2);
    expect(facts().some((s) => /\bevents\b/i.test(s))).toBe(false);
    expect(JSON.stringify(batch.json)).not.toMatch(
      /only-event|foreign-site|golden-page|session_id|visitor_id/,
    );
    trace.preparedSql.length = 0;
    expect(
      (
        await call(traced, "member", "GET", {
          id,
          query: base + keys[0] + readRange,
        })
      ).status,
    ).toBe(404);
    expect(facts()).toHaveLength(0);
    const durable = JSON.parse(String(row().config_json));
    expect(durable.cards[2]).toEqual(cards[2]);
    expect(durable.layout).toEqual(config.layout);
  });

  it("saves an observed card only if its preset works in every saved layout, without touching sibling placements or reading analytics", async () => {
    const { database, env } = fixture();
    const id = "f8bb1182-0c76-4037-a131-000000000002";
    const team = { type: "team", teamId: "team-a" } as const,
      keys = ["editable", "sibling"] as const;
    const shared = persistedScopedConfig(team, keys);
    const cards = keys.map((key) =>
      buildPrivateCanvasVisitCard(key, key, team)!,
    );
    const layout = {
      baseColumns: 6,
      items: keys.map((cardId) => ({ cardId, size: "fat" })),
      overrides: {
        "2": { sizes: { editable: "cube" }, order: ["sibling", "editable"] },
        "4": { sizes: { sibling: "bigCube" } },
      },
    };
    const saved = privateScopedDashboardConfigSchema.parse({
      ...shared,
      cards,
      layout,
    });
    database
      .prepare(
        "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,'owner','team-a','private','Responsive board',?,3,1)",
      )
      .run(id, JSON.stringify(saved));
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const traced = {
      ...env,
      DB: createSqliteD1Database(database, trace),
    } as Env;
    const row = () =>
      database
        .prepare("SELECT config_json,revision FROM dashboards WHERE id=?")
        .get(id)!;
    const original = row(),
      query = "?configVersion=3&view=data&cardId=editable";
    const send = (draftCard: unknown) =>
      call(traced, "owner", "PATCH", {
        id,
        query,
        body: { expectedRevision: 1, draftCard },
      });
    const mk = (preset: "table" | "category-bar") =>
      buildPrivateCanvasObservedCard(
        "editable",
        "editable",
        team,
        "session.observed_views_histogram",
        preset,
        cards[0]!.queries[0]!.id,
      )!;
    // Both presets support this card's base 'fat' placement, but the owner's small-screen override only permits the table.
    const refused = await send(mk("category-bar"));
    expect(refused.status).toBe(422);
    expect(refused.json.error.code).toBe("dashboard_incomplete_card");
    expect(row()).toEqual(original);
    const table = mk("table");
    const renamed = await send({ ...table, title: "Other card" });
    expect(renamed.status).toBe(422);
    expect(renamed.json.error.code).toBe("invalid_dashboard");
    expect(row()).toEqual(original);
    expect(trace.preparedSql.some((s) => /^UPDATE\b/i.test(s))).toBe(false);
    const kept = await send(table);
    expect(kept.status).toBe(200);
    const after = row();
    expect(after.revision).toBe(2);
    const actual = JSON.parse(String(after.config_json));
    expect(actual.layout).toEqual(saved.layout);
    expect(actual.cards).toEqual([table, cards[1]]);
    expect(trace.preparedSql.filter((s) => /^UPDATE\b/i.test(s))).toHaveLength(
      1,
    );
    expect(trace.preparedSql.filter((s) => factStatement.test(s))).toEqual([]);
  });

  it("charges observed fixed-band reads against the same request limit as ordinary scoped Views, without treating them as scalar cache hits", async () => {
    const { database, env } = fixture(),
      team = { type: "team", teamId: "team-a" } as const;
    const v = buildPrivateCanvasVisitCard("v", "Views", team),
      h = buildPrivateCanvasObservedCard(
        "s",
        "Session depth",
        team,
        "session.observed_views_histogram",
        "table",
      );
    if (!v || !h) throw new Error("Expected two private card definitions");
    const config = privateScopedDashboardConfigSchema.parse({
      ...persistedScopedConfig(team, ["v", "s"]),
      cards: [v, h],
    });
    database.exec("INSERT INTO site_identities(site_id) SELECT id FROM sites");
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] },
      actual = { ...env, DB: createSqliteD1Database(database, trace) } as Env;
    const nowMs = Date.parse("2026-12-16T00:00:00Z"),
      req = new Request("https://app.test/private-saved");
    const factCount = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql)).length;
    database
      .prepare(
        "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,'budget-v','budget-s','budget-u','/',?1,?1,'complete','fixture.test' FROM site_identities WHERE site_id='site-a1'",
      )
      .run(nowMs - 5_400_000);
    const select = (offset: number) => ({
      kind: "absolute" as const,
      from: new Date(nowMs - 7_200_000 + offset * 1000).toISOString(),
      to: new Date(nowMs - 3_600_000 + offset * 1000).toISOString(),
      timeZone: "UTC",
    });
    const read = (
      request: Request,
      card: NonNullable<typeof v>,
      offset: number,
    ) =>
      readPrivateCanvasCardData(request, actual, {
        session: session("owner"),
        dashboardTeamId: "team-a",
        allowScopedExplore: true,
        shareScopedBudget: true,
        nowMs,
        config,
        card,
        timeRange: select(offset),
      });
    const views = await read(req, v, 0);
    expect(views.status).toBe("ok");
    expect(factCount()).toBe(2);
    for (let i = 0; i < 22; i++)
      expect((await read(req, h, i)).status).toBe("ok");
    expect(factCount()).toBe(24);
    // A repeated completed and authorized operation is not a new read.
    expect((await read(req, h, 1)).status).toBe("ok");
    const blocked = await read(req, h, 22);
    expect(blocked).toMatchObject({
      status: "unavailable",
      queries: [{ queryId: "observed", code: "query-cost-exceeded" }],
      datasets: [],
    });
    expect(factCount()).toBe(24);
    expect(
      (await read(new Request("https://app.test/new-read"), h, 22)).status,
    ).toBe("ok");
    expect(factCount()).toBe(25);
  });

  it("previews observed Session and Visitor histograms only for a live private Canvas owner without saving", async () => {
    const { database, env } = fixture();
    const id = "4317dcb9-6ab3-461a-a582-1a176a5b0db1";
    const limitedId = "4317dcb9-6ab3-461a-a582-1a176a5b0db2";
    const team = { type: "team", teamId: "team-a" } as const;
    insertReadOnlyScopedDashboard(database, id, "owner", "team-a", team);
    insertReadOnlyScopedDashboard(
      database,
      limitedId,
      "limited",
      "team-a",
      team,
    );
    database.exec("INSERT INTO site_identities(site_id) SELECT id FROM sites");
    const record = () =>
      database
        .prepare(
          "SELECT config_json, config_version, revision FROM dashboards WHERE id=?",
        )
        .get(id);
    const original = record();
    const from = Date.parse("2026-12-15T05:00:00.000Z");
    const to = from + 3_600_000;
    const timeRange = {
      kind: "absolute",
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      timeZone: "America/New_York",
    } as const;
    const seed = database.prepare(`INSERT INTO visits(
      site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname
    ) SELECT site_pk,site_id,?1,?2,?3,'/',?4,?4,'complete','fixture.test'
      FROM site_identities WHERE site_id=?5`);
    for (const [site, id, session, visitor, at] of [
      [
        "site-a1",
        "first",
        "protected-local-session",
        "protected-local-visitor",
        from,
      ],
      [
        "site-a1",
        "second",
        "protected-local-session",
        "protected-local-visitor",
        from + 1,
      ],
      [
        "site-a1",
        "only-visitor",
        " \t\u00a0",
        "protected-blank-session-visitor",
        from,
      ],
      [
        "site-a2",
        "third",
        "protected-local-session",
        "protected-local-visitor",
        from,
      ],
      [
        "site-a2",
        "exclusive",
        "protected-local-session",
        "protected-local-visitor",
        to,
      ],
      [
        "site-b1",
        "foreign",
        "protected-foreign-session",
        "protected-foreign-visitor",
        from,
      ],
    ] as const)
      seed.run(id, session, visitor, at, site);
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const traced = {
      ...env,
      DB: createSqliteD1Database(database, trace),
    } as Env;
    const action = "?configVersion=3&view=entity-observation-preview";
    const sessionHist = {
      source: team,
      capability: "session.observed_views_histogram",
      timeRange,
    } as const;
    const visitorHist = {
      ...sessionHist,
      capability: "visitor.observed_sessions_histogram",
    } as const;
    const run = (
      body: unknown,
      userId = "owner",
      dashboardId = id,
      query = action,
    ) => call(traced, userId, "POST", { id: dashboardId, query, body });
    const count = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql)).length;

    const left = await run(sessionHist);
    expect(left.status).toBe(200);
    expect(left.json.data).toMatchObject({
      source: team,
      result: {
        status: "observed",
        observedSessionCount: 2,
        buckets: { one: 1, two: 1, threeToFive: 0, sixPlus: 0 },
        capability: {
          grain: "session",
          evidence: "report-only",
          provenance: "raw",
          outsideReport: "unknown",
        },
        timeRange: {
          from: timeRange.from,
          to: timeRange.to,
          timeZone: timeRange.timeZone,
        },
      },
    });
    const chosenSites = {
      type: "sites",
      siteIds: ["site-a2", "site-a1"],
    } as const;
    const right = await run({ ...visitorHist, source: chosenSites });
    expect(right.status).toBe(200);
    expect(right.json.data).toMatchObject({
      source: { type: "sites", siteIds: ["site-a1", "site-a2"] },
      result: {
        status: "observed",
        observedVisitorCount: 3,
        buckets: { zero: 1, one: 2, two: 0, threePlus: 0 },
        capability: {
          grain: "visitor",
          evidence: "report-only",
          provenance: "raw",
          outsideReport: "unknown",
        },
      },
    });
    expect(JSON.stringify(right.json.data)).not.toMatch(
      /protected-|candidate_pages|session_id|visitor_id/,
    );
    expect(count()).toBe(2);
    expect(
      (
        await run({
          ...visitorHist,
          timeRange: {
            ...timeRange,
            from: new Date(to + 1).toISOString(),
            to: new Date(to + 1000).toISOString(),
          },
        })
      ).json.data.result,
    ).toMatchObject({
      status: "empty",
      reason: "no_observed_visitors",
      observedVisitorCount: 0,
      buckets: null,
    });
    expect(
      (await run(visitorHist, "limited", limitedId)).json.data.result,
    ).toMatchObject({
      status: "observed",
      observedVisitorCount: 2,
      buckets: { zero: 1, one: 1, two: 0, threePlus: 0 },
    });
    expect(
      (
        await run({
          ...sessionHist,
          source: { type: "site", siteId: "site-a1" },
        })
      ).json.data.result,
    ).toMatchObject({
      status: "observed",
      observedSessionCount: 1,
      buckets: { one: 0, two: 1, threeToFive: 0, sixPlus: 0 },
    });
    expect(record()).toEqual(original);

    const admitted = count();
    for (const user of ["admin", "member", "outsider"])
      expect((await run(sessionHist, user)).status).toBe(404);
    expect(
      (
        await run({
          ...sessionHist,
          source: { type: "sites", siteIds: ["site-a1", "site-b1"] },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await run(
          { ...sessionHist, source: { type: "site", siteId: "site-a2" } },
          "limited",
          limitedId,
        )
      ).status,
    ).toBe(404);
    const revocable = {
      ...visitorHist,
      source: { type: "site", siteId: "site-a1" },
    };
    database
      .prepare(
        "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='limited'",
      )
      .run(JSON.stringify(["site-a2"]));
    expect((await run(revocable, "limited", limitedId)).status).toBe(404);
    for (const change of [
      { filterDsl: 'page.path eq "/"' },
      { scopePreference: "visitor" },
      { comparison: "previous" },
      { reference: { mode: "previous" } },
    ]) {
      const blocked = await run({ ...sessionHist, ...change });
      expect(blocked.status).toBe(422);
      expect(blocked.json.error.code).toBe(
        "dashboard_observed_preview_incompatible",
      );
    }
    for (const change of [
      { factBrush: { kind: "site" } },
      { capability: "visit.sessions" },
      { interval: "day" },
    ])
      expect((await run({ ...sessionHist, ...change })).status).toBe(400);
    expect(
      (await run(sessionHist, "owner", id, action + "&cardId=read-only-card"))
        .status,
    ).toBe(400);
    expect(
      (
        await run(
          sessionHist,
          "owner",
          id,
          "?configVersion=2&view=entity-observation-preview",
        )
      ).status,
    ).toBe(422);
    const overBudget = await run({
      ...sessionHist,
      timeRange: {
        ...timeRange,
        from: new Date(from - 91 * 86_400_000).toISOString(),
      },
    });
    expect(overBudget.status).toBe(422);
    expect(overBudget.json.error.code).toBe(
      "dashboard_observed_preview_out_of_budget",
    );
    expect(count()).toBe(admitted);
    expect(record()).toEqual(original);

    const saved = persistedScopedConfig(team, ["read-only-card"]);
    database.prepare("UPDATE dashboards SET config_json=? WHERE id=?").run(
      JSON.stringify({
        ...saved,
        defaults: { ...saved.defaults, filterDsl: 'page.path eq "/"' },
      }),
      id,
    );
    for (const input of [
      sessionHist,
      { ...sessionHist, filterDsl: "", scopePreference: "auto" },
    ]) {
      const blockedDefault = await run(input);
      expect(blockedDefault.status).toBe(422);
      expect(blockedDefault.json.error.code).toBe(
        "dashboard_observed_preview_incompatible",
      );
    }
    expect(count()).toBe(admitted);
  });

  it("does not accept an observed preview response from another source or window", async () => {
    const { database, env } = fixture();
    const id = "4317dcb9-6ab3-461a-a582-1a176a5b0db3";
    insertReadOnlyScopedDashboard(database, id, "owner", "team-a", {
      type: "team",
      teamId: "team-a",
    });
    const timeRange = {
      kind: "absolute",
      from: "2026-12-15T05:00:00.000Z",
      to: "2026-12-15T06:00:00.000Z",
      timeZone: "UTC",
    } as const;
    const input = {
      source: { type: "site", siteId: "site-a1" },
      capability: "session.observed_views_histogram",
      timeRange,
    } as const;
    const originalFetch = globalThis.fetch;
    const route = (url: string, init: RequestInit | undefined) =>
      handleDashboards(
        new Request(new URL(url, "https://app.test"), init),
        env,
        { session: session("owner"), dashboardId: id },
      );
    try {
      globalThis.fetch = vi.fn(async (url, init) => route(String(url), init));
      expect(
        await previewPrivateCanvasObservedActivity(id, input),
      ).toMatchObject({
        status: "empty",
        reason: "no_observed_sessions",
      });
      const mutate = (change: "window" | "source") =>
        vi.fn(async (url, init) => {
          const actual = await route(String(url), init);
          const body = (await actual.json()) as {
            data: { source: DataSource; result: { timeRange: { to: string } } };
          };
          if (change === "window")
            body.data.result.timeRange.to = "2026-12-15T07:00:00.000Z";
          else body.data.source = { type: "site", siteId: "site-a2" };
          return Response.json(body);
        });
      for (const change of ["source", "window"] as const) {
        globalThis.fetch = mutate(change);
        await expect(
          previewPrivateCanvasObservedActivity(id, input),
        ).rejects.toMatchObject({
          status: 502,
          code: "request_failed",
        });
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("reads a persisted private team card with its exact current scope and leaves old clients read-only", async () => {
    const { database, env } = fixture();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const instrumented = {
      ...env,
      DB: createSqliteD1Database(database, trace),
    };
    const id = "12345678-1234-4123-8123-123456789abc";
    const config = insertReadOnlyScopedDashboard(
      database,
      id,
      "member",
      "team-a",
      {
        type: "sites",
        siteIds: ["site-a2", "site-a1"],
      },
      ["read-only-card", "same-query-card"],
    );
    insertReadOnlyScopedDashboard(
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
        canEdit: false,
        canDelete: false,
        privateScopedConfigVersion: 3,
      }),
    ]);
    expect(listing.json.items[0]).not.toHaveProperty("config");
    const detail = await get("?configVersion=3");
    expect(detail.status).toBe(200);
    expect(detail.headers.get("cache-control")).toBe("no-store");
    expect(await detail.json()).toMatchObject({
      dashboard: {
        id,
        configVersion: 3,
        config,
        canEdit: false,
        canDelete: false,
      },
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
        configVersion: "3",
        view: "data",
        cardId: "read-only-card",
        timeRange: JSON.stringify(selection.timeRange),
        reference: JSON.stringify(selection.reference),
      });
    const countFacts = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql)).length;
    expect(countFacts()).toBe(0);
    const read = await get(query);
    expect(read.status).toBe(200);
    expect(read.headers.get("cache-control")).toBe("no-store");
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
    const batchQuery = (ids: readonly string[], version = "3") => {
      const params = new URLSearchParams(query);
      params.set("view", "data-batch");
      params.set("configVersion", version);
      params.delete("cardId");
      for (const requested of ids) params.append("cardId", requested);
      return "?" + params;
    };
    const requestedIds = [
      "same-query-card",
      "does-not-exist",
      "another-private-card",
      "read-only-card",
    ];
    const readsBeforeBatch = countFacts();
    const batch = await get(batchQuery(requestedIds));
    expect(batch.status).toBe(200);
    expect(batch.headers.get("cache-control")).toBe("no-store");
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
      ["read-only-card", "read-only-card"],
      Array.from({ length: 13 }, (_, index) => "card-" + index),
    ])
      expect((await get(batchQuery(invalidIds))).status).toBe(400);
    expect((await get(batchQuery(requestedIds), "owner")).status).toBe(404);
    expect(countFacts()).toBe(readsBeforeInvalid);

    for (const oldQuery of [
      "",
      "?configVersion=2",
      batchQuery(requestedIds, "2"),
    ]) {
      const old = await get(oldQuery);
      expect(old.status).toBe(422);
      expect(await old.json()).not.toHaveProperty("dashboard");
    }
    for (const method of ["PATCH", "DELETE", "POST"])
      expect(
        (
          await call(instrumented, "member", method, {
            id,
            query,
            body: { config, expectedRevision: 1 },
          })
        ).status,
      ).toBe(422);
    expect(countFacts()).toBe(readsBeforeInvalid);
    expect(saved()).toEqual(before);
    const foreign = await get(query, "owner");
    expect(foreign.status).toBe(404);
    expect(JSON.stringify(await foreign.json())).not.toContain("site-a2");

    // Wire the actual browser request adapter to the real private backend;
    // responses still come from the migrated SQLite database in this test.
    const transport = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (path, init) =>
        handleDashboards(
          new Request(new URL(String(path), "https://app.test"), init),
          instrumented,
          { dashboardId: id, session: session("member") },
        ),
      );
    try {
      await expect(getPrivateScopedCanvasDashboard(id)).resolves.toEqual({
        dashboard: expect.objectContaining({
          configVersion: 3,
          storedConfigVersion: 3,
          config,
          canEdit: false,
        }),
      });
      await expect(
        readPrivateScopedCanvasCard(id, "read-only-card", selection),
      ).resolves.toMatchObject({
        status: "ok",
        queries: [{ status: "ok", current: values(2), reference: values(1) }],
      });
      await expect(
        readPrivateScopedCanvasCardBatch(
          id,
          ["same-query-card", "does-not-exist", "read-only-card"],
          selection,
        ),
      ).resolves.toEqual([
        expect.objectContaining({
          cardId: "same-query-card",
          data: expect.anything(),
        }),
        {
          cardId: "does-not-exist",
          error: { status: 404, code: "dashboard_not_found" },
        },
        expect.objectContaining({
          cardId: "read-only-card",
          data: expect.anything(),
        }),
      ]);
      expect(transport.mock.calls).toHaveLength(3);
      for (const [path, init] of transport.mock.calls) {
        expect(
          new URL(String(path), "https://app.test").searchParams.getAll(
            "configVersion",
          ),
        ).toEqual(["3"]);
        expect(init?.method ?? "GET").toBe("GET");
        expect(init?.cache).toBe("no-store");
      }
    } finally {
      transport.mockRestore();
    }

    database
      .prepare(
        "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
      )
      .run('["site-a1"]');
    trace.preparedSql.length = 0;
    for (const revokedQuery of [
      "?configVersion=3",
      query,
      batchQuery(requestedIds),
    ]) {
      const revoked = await get(revokedQuery);
      expect(revoked.status).toBe(404);
      const body = await revoked.json();
      expect(body).toMatchObject({ error: { code: "dashboard_not_found" } });
      expect(JSON.stringify(body)).not.toContain("site-a2");
    }
    expect(
      trace.preparedSql.some((statement) => factStatement.test(statement)),
    ).toBe(false);
    expect(saved()).toEqual(before);
  });

  it("previews only an authorized source of a saved private Visit card and never mutates its config", async () => {
    const { database, env } = fixture();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const instrumented = {
      ...env,
      DB: createSqliteD1Database(database, trace),
    };
    const memberScope = database.prepare(
      "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
    );
    memberScope.run('["site-a1","site-a2"]');
    const id = "12345678-1234-4123-8123-123456789ac0";
    const config = insertReadOnlyScopedDashboard(
      database,
      id,
      "member",
      "team-a",
      {
        type: "team",
        teamId: "team-a",
      },
    );
    const foreignId = "12345678-1234-4123-8123-123456789ac1";
    insertReadOnlyScopedDashboard(
      database,
      foreignId,
      "owner",
      "team-a",
      {
        type: "team",
        teamId: "team-a",
      },
      ["foreign-card"],
    );
    const readSaved = () =>
      database
        .prepare(
          "SELECT config_json,config_version,revision,updated_at FROM dashboards WHERE id=?",
        )
        .get(id);
    const savedBefore = readSaved();

    database.exec(
      "INSERT INTO site_identities(site_id) VALUES ('site-a1'), ('site-a2'), ('site-b1')",
    );
    const now = Date.now();
    const visit = database.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,?1,?1,?1,'/match',?2,?2,'complete','fixture.test' FROM site_identities WHERE site_id=?3",
    );
    visit.run("a1-today", now - 2000, "site-a1");
    visit.run("a2-today", now - 4000, "site-a2");
    visit.run("a2-prior", now - 15000, "site-a2");
    visit.run("foreign-today", now - 2000, "site-b1");

    const selection = {
      timeRange: {
        kind: "absolute",
        from: new Date(now - 10000).toISOString(),
        to: new Date(now).toISOString(),
        timeZone: "UTC",
      },
      reference: { mode: "previous" },
    } as const;
    const transport = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (path, init) =>
        handleDashboards(
          new Request(new URL(String(path), "https://app.test"), init),
          instrumented,
          { dashboardId: id, session: session("member") },
        ),
      );
    const views = (value: number) => ({
      rows: [{ values: { views: { kind: "value", value } } }],
    });
    try {
      const cases: [DataSource, number, number][] = [
        [{ type: "team", teamId: "team-a" }, 2, 1],
        [{ type: "sites", siteIds: ["site-a2", "site-a1"] }, 2, 1],
        [{ type: "site", siteId: "site-a2" }, 1, 1],
      ];
      for (const [source, current, previous] of cases) {
        // Same browser call used by the scoped renderer, and the actual
        // backend reads the SQLite fixture through normal authorization.
        await expect(
          previewPrivateCanvasCardSource(
            id,
            "read-only-card",
            source,
            selection,
          ),
        ).resolves.toMatchObject({
          cardId: "read-only-card",
          status: "ok",
          queries: [
            {
              status: "ok",
              current: views(current),
              reference: views(previous),
            },
          ],
        });
      }
      expect(transport.mock.calls).toHaveLength(3);
      for (const [path, init] of transport.mock.calls) {
        expect(new URL(String(path), "https://app.test").searchParams).toEqual(
          new URLSearchParams({
            configVersion: "3",
            view: "source-preview",
            cardId: "read-only-card",
          }),
        );
        expect(init).toMatchObject({ method: "POST", cache: "no-store" });
        expect(Object.keys(JSON.parse(String(init?.body))).sort()).toEqual([
          "reference",
          "source",
          "timeRange",
        ]);
      }
    } finally {
      transport.mockRestore();
    }
    expect(readSaved()).toEqual(savedBefore);
    expect(
      (
        await call(instrumented, "member", "GET", {
          id,
          query: "?configVersion=3",
        })
      ).json.dashboard.config,
    ).toEqual(config);

    const base = "?configVersion=3&view=source-preview";
    const body = { ...selection, source: { type: "site", siteId: "site-a2" } };
    const preview = (
      changes: {
        query?: string;
        input?: unknown;
        user?: string;
        method?: string;
      } = {},
    ) =>
      call(instrumented, changes.user ?? "member", changes.method ?? "POST", {
        id,
        body:
          changes.input ??
          ((changes.method ?? "POST") === "GET" ? undefined : body),
        query: changes.query ?? base + "&cardId=read-only-card",
      });
    trace.preparedSql.length = 0;
    for (const source of [
      { type: "team", teamId: "team-b" },
      { type: "sites", siteIds: ["site-a1", "site-b1"] },
      { type: "site", siteId: "site-b1" },
      { type: "site", siteId: "nonexistent" },
    ]) {
      const result = await preview({ input: { ...selection, source } });
      expect(result.status).toBe(400);
      expect(result.json).toMatchObject({
        error: { code: "dashboard_source_out_of_scope" },
      });
      expect(JSON.stringify(result.json)).not.toContain("site-b1");
    }
    for (const input of [
      { ...body, config },
      { ...body, draftCard: config.cards[0] },
      { ...body, expectedRevision: 1 },
      { ...body, source: { type: "sites", siteIds: ["site-a2", "site-a2"] } },
    ])
      expect((await preview({ input })).status).toBe(400);
    expect((await preview({ user: "owner" })).status).toBe(404);
    expect(
      (await preview({ query: base + "&cardId=foreign-card" })).status,
    ).toBe(404);
    expect((await preview({ query: base + "&cardId=missing" })).status).toBe(
      404,
    );
    expect(
      (
        await preview({
          query: "?configVersion=2&view=source-preview&cardId=read-only-card",
        })
      ).status,
    ).toBe(422);
    expect((await preview({ method: "GET" })).status).toBe(422);
    expect((await preview({ method: "PATCH" })).status).toBe(422);
    expect(trace.preparedSql.some((sql) => factStatement.test(sql))).toBe(
      false,
    );

    // Team reporting preserves the existing explicit empty scope instead of
    // converting it into unrestricted access, even with Visit facts present.
    memberScope.run("[]");
    trace.preparedSql.length = 0;
    const empty = await preview({
      input: { ...selection, source: { type: "team", teamId: "team-a" } },
    });
    expect(empty.status).toBe(200);
    expect(empty.json.data).toMatchObject({
      status: "ok",
      queries: [{ current: { rows: [] }, reference: { rows: [] } }],
    });
    expect(trace.preparedSql.some((sql) => factStatement.test(sql))).toBe(
      false,
    );

    memberScope.run('["site-a1"]');
    trace.preparedSql.length = 0;
    const denied = await preview();
    expect(denied.status).toBe(400);
    expect(denied.json).toMatchObject({
      error: { code: "dashboard_source_out_of_scope" },
    });
    expect(JSON.stringify(denied.json)).not.toContain("site-a2");
    expect(trace.preparedSql.some((sql) => factStatement.test(sql))).toBe(
      false,
    );
    expect(readSaved()).toEqual(savedBefore);

    // A saved restricted site cannot be replaced in memory to get around
    // the reauthorization of the persisted V3 dashboard itself.
    database
      .prepare("UPDATE dashboards SET config_json=? WHERE id=?")
      .run(
        JSON.stringify(
          persistedScopedConfig(
            { type: "sites", siteIds: ["site-a1", "site-a2"] },
            ["read-only-card"],
          ),
        ),
        id,
      );
    const hidden = await preview({
      input: { ...body, source: { type: "site", siteId: "site-a1" } },
    });
    expect(hidden.status).toBe(404);
    expect(hidden.json).toMatchObject({
      error: { code: "dashboard_not_found" },
    });
    expect(trace.preparedSql.some((sql) => factStatement.test(sql))).toBe(
      false,
    );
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

  it("plans both private scalar Visit header windows in one bounded fact budget", async () => {
    const { database, env } = fixture();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const traced = { ...env, DB: createSqliteD1Database(database, trace) };
    const insertSite = database.prepare(
      "INSERT INTO sites(id,team_id,name,domain) VALUES(?,'team-a',?,?)",
    );
    const identity = database.prepare(
      "INSERT INTO site_identities(site_id) VALUES(?)",
    );
    const sites = Array.from({ length: 589 }, (_, i) => "site-a" + (i + 1));
    database.exec("BEGIN");
    for (const [index, site] of sites.entries()) {
      if (index >= 2) insertSite.run(site, site, site + ".test");
      identity.run(site);
    }
    identity.run("site-b1");
    database.exec("COMMIT");

    const id = "12345678-1234-4123-8123-123456789ad0";
    const cardId = "read-only-card";
    const config = insertReadOnlyScopedDashboard(
      database,
      id,
      "member",
      "team-a",
      {
        type: "team",
        teamId: "team-a",
      },
    );
    const membership = database.prepare(
      "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
    );
    const authorize = (size: number) =>
      membership.run(JSON.stringify(sites.slice(0, size)));
    const now = Date.now();
    const visit = database.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,?1,?1,?1,?2,?3,?3,'complete','fixture.test' FROM site_identities WHERE site_id=?4",
    );
    for (const [site, key, path, offset] of [
      ["site-a1", "current-a", "/current", -2500],
      ["site-a99", "current-z", "/current", -4000],
      ["site-a99", "reference-z", "/reference", -15000],
      ["site-a99", "not-current", "/reference", -2000],
      ["site-a2", "not-reference", "/current", -16000],
      ["site-a100", "ungranted", "/current", -4000],
      ["site-b1", "foreign", "/reference", -15000],
    ] as const)
      visit.run(key, path, now + offset, site);

    function read(extra: Record<string, string> = {}) {
      trace.preparedSql.length = 0;
      trace.bindings.length = 0;
      return call(traced, "member", "GET", {
        id,
        query:
          "?" +
          new URLSearchParams({
            configVersion: "3",
            view: "data",
            cardId,
            timeRange: JSON.stringify({
              kind: "absolute",
              from: new Date(now - 10000).toISOString(),
              to: new Date(now).toISOString(),
              timeZone: "UTC",
            }),
            reference: JSON.stringify({ mode: "previous" }),
            ...extra,
          }),
      });
    }
    const factReads = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql));
    const scalar = (value: number) => ({
      rows: [{ values: { views: { kind: "value", value } } }],
    });

    const absolute = {
      kind: "absolute",
      from: new Date(now - 10_000).toISOString(),
      to: new Date(now).toISOString(),
      timeZone: "UTC",
    };
    let selectedConfig = config;
    async function demanded(
      mode: "same" | "previous",
      currentDsl: string,
      referenceDsl: string,
      target = traced,
      signal?: AbortSignal,
      range = absolute,
      ownedRequest?: Request,
      includePeriodComparison?: true,
    ) {
      trace.preparedSql.length = 0;
      trace.bindings.length = 0;
      return readPrivateCanvasPairedDemandProof(
        ownedRequest ??
          new Request("https://app.test/api/private/dashboards/" + id, {
            signal,
          }),
        target,
        {
          config: {
            ...selectedConfig,
            defaults: { ...selectedConfig.defaults, filterDsl: currentDsl },
          },
          cardId,
          session: session("member"),
          dashboardTeamId: "team-a",
          timeRange: range,
          nowMs: now,
          reference: { mode, filters: parseBindingFilter(referenceDsl)! },
          includePeriodComparison,
        },
      );
    }

    function pairedRoots(current: number, reference: number) {
      return [
        {
          side: "current",
          ref: { datasetId: "visit-count", fieldId: "views" },
          outcome: { status: "success", dataset: scalar(current) },
        },
        {
          side: "reference",
          ref: { datasetId: "visit-count", fieldId: "views" },
          outcome: { status: "success", dataset: scalar(reference) },
        },
      ];
    }

    authorize(99);
    const independent = await read({
      filterDsl: 'page.path eq "/current"',
      reference: JSON.stringify({
        mode: "previous",
        filterDsl: 'page.path eq "/reference"',
      }),
    });
    expect(independent.status).toBe(200);
    expect(independent.json.data).toMatchObject({
      status: "ok",
      queriesExecuted: 2,
      queries: [{ current: scalar(2), reference: scalar(1) }],
    });
    expect(factReads()).toHaveLength(8);
    expect(trace.bindings.every((binding) => binding.length <= 100)).toBe(true);
    await expect(
      demanded(
        "previous",
        'page.path eq "/current"',
        'page.path eq "/reference"',
      ),
    ).resolves.toMatchObject({
      ok: true,
      queriesExecuted: 2,
      roots: pairedRoots(2, 1),
    });
    expect(factReads()).toHaveLength(8);
    expect(trace.bindings.every((binding) => binding.length <= 100)).toBe(true);

    // The normal previous window retains the existing 1ms header gap.
    expect(trace.bindings.some((args) => args.includes(now - 20_001))).toBe(
      true,
    );

    const same = await read({
      filterDsl: 'page.path eq "/current"',
      reference: JSON.stringify({
        mode: "same",
        filterDsl: 'page.path eq "/current"',
      }),
    });
    expect(same.json.data).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      queries: [{ current: scalar(2), reference: scalar(2) }],
    });
    expect(factReads()).toHaveLength(4);
    await expect(
      demanded("same", 'page.path eq "/current"', 'page.path eq "/current"'),
    ).resolves.toMatchObject({
      ok: true,
      queriesExecuted: 1,
      roots: pairedRoots(2, 2),
    });
    expect(factReads()).toHaveLength(4);

    const ownedRequest = new Request(
      "https://app.test/api/private/dashboards/" + id,
    );
    await expect(
      demanded("previous", "", "", traced, undefined, absolute, ownedRequest),
    ).resolves.toMatchObject({ ok: true, queriesExecuted: 2 });
    expect(factReads()).toHaveLength(8);
    await expect(
      demanded("same", "", "", traced, undefined, absolute, ownedRequest),
    ).resolves.toEqual({ ok: false, code: "demand_pair_request_limit" });
    expect(factReads()).toHaveLength(0);

    const invalidScopeFilter = "sequence([EVENT,EVENT]) exists";
    const badReference = await read({
      filterDsl: 'page.path eq "/current"',
      reference: JSON.stringify({
        mode: "previous",
        filterDsl: invalidScopeFilter,
      }),
    });
    expect(badReference.json.data).toMatchObject({
      status: "partial",
      queries: [
        {
          status: "partial",
          current: scalar(2),
          referenceReason:
            "Relation expressions require visitor or session scope.",
        },
      ],
      referenceDatasets: [],
    });
    expect(factReads()).toHaveLength(4);
    await expect(
      demanded("previous", 'page.path eq "/current"', invalidScopeFilter),
    ).resolves.toMatchObject({
      roots: [
        { side: "current", outcome: { status: "success", dataset: scalar(2) } },
        {
          side: "reference",
          outcome: {
            status: "failed",
            code: "Relation expressions require visitor or session scope.",
          },
        },
      ],
    });
    expect(factReads()).toHaveLength(4);
    const badCurrent = await read({
      filterDsl: invalidScopeFilter,
      reference: JSON.stringify({
        mode: "previous",
        filterDsl: 'page.path eq "/reference"',
      }),
    });
    expect(badCurrent.json.data).toMatchObject({
      status: "unavailable",
      queries: [
        {
          status: "error",
          code: "Relation expressions require visitor or session scope.",
          path: "scope",
        },
      ],
      referenceDatasets: [],
    });
    expect(factReads()).toHaveLength(0);

    await expect(
      demanded("previous", invalidScopeFilter, 'page.path eq "/reference"'),
    ).resolves.toMatchObject({
      roots: [
        { side: "current", outcome: { status: "failed" } },
        {
          side: "reference",
          outcome: { status: "blocked", dependencyId: "current" },
        },
      ],
    });
    expect(factReads()).toHaveLength(0);
    await expect(
      demanded("previous", "", "", traced, undefined, {
        ...absolute,
        from: "1970-01-01T00:00:01.000Z",
        to: "1970-01-01T00:00:11.000Z",
      }),
    ).resolves.toMatchObject({
      roots: [
        {
          side: "current",
          outcome: { status: "failed", code: "invalid_reference_range" },
        },
        { side: "reference", outcome: { status: "blocked" } },
      ],
    });
    expect(factReads()).toHaveLength(0);

    // The first physical candidate scan is held while both side reservations
    // exist. Cancel the owning Request; never admit a reference fact scan.
    const held = createSqliteD1Database(database, trace);
    const prepare = held.prepare.bind(held);
    let opened = false;
    let reached!: () => void;
    let release!: () => void;
    let finished!: () => void;
    const first = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const drained = new Promise<void>((resolve) => {
      finished = resolve;
    });
    vi.spyOn(held, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!opened && factStatement.test(sql)) {
        opened = true;
        const all = statement.all.bind(statement);
        statement.all = async function <T>() {
          reached();
          await gate;
          try {
            return await all<T>();
          } finally {
            finished();
          }
        };
      }
      return statement;
    });
    const controller = new AbortController();
    const cancelled = demanded(
      "previous",
      "",
      "",
      { ...traced, DB: held },
      controller.signal,
    );
    try {
      await first;
      controller.abort();
      await expect(cancelled).resolves.toMatchObject({
        roots: [
          {
            side: "current",
            outcome: { status: "failed", code: "request-cancelled" },
          },
          { side: "reference", outcome: { status: "blocked" } },
        ],
      });
    } finally {
      release();
    }
    await drained;
    expect(factReads()).toHaveLength(1);
    expect(trace.bindings.some((args) => args.includes(now - 20_001))).toBe(
      false,
    );

    authorize(588);
    const boundary = await read();
    expect(boundary.json.data).toMatchObject({
      status: "ok",
      queries: [{ current: scalar(4), reference: scalar(2) }],
    });
    expect(factReads()).toHaveLength(24);
    await expect(demanded("previous", "", "")).resolves.toMatchObject({
      ok: true,
      queriesExecuted: 2,
      roots: pairedRoots(4, 2),
    });
    expect(factReads()).toHaveLength(24);
    await expect(
      demanded(
        "previous",
        "",
        "",
        traced,
        undefined,
        absolute,
        undefined,
        true,
      ),
    ).resolves.toMatchObject({
      queriesExecuted: 2,
      periodComparison: {
        ok: true,
        dataset: {
          rows: [
            {
              values: {
                currentViews: datasetValue(4),
                previousViews: datasetValue(2),
                deltaViews: datasetValue(2),
                relativeChange: datasetValue(1),
                baselineIndex: datasetValue(200),
              },
            },
          ],
        },
      },
    });
    expect(factReads()).toHaveLength(24);

    const scalarCard = buildPrivateCanvasVisitCard("metered-views", "", {
      type: "sites",
      siteIds: ["site-a1", "site-a2"],
    });
    if (!scalarCard) throw new Error("Missing scoped Views fixture");
    const portfolio = privateScopedDashboardConfigSchema.parse({
      ...config,
      layout: {
        ...config.layout,
        items: [
          ...config.layout.items,
          { cardId: scalarCard.id, size: "cube" },
        ],
      },
      cards: [...config.cards, scalarCard],
    });
    const fixtureConfig = database.prepare(
      "UPDATE dashboards SET config_json=? WHERE id=?",
    );
    fixtureConfig.run(JSON.stringify(portfolio), id);
    selectedConfig = portfolio;
    const ordinary = (request: Request, offset = 0) =>
      readPrivateCanvasMeteredVisitViewsProof(request, traced, {
        config: portfolio,
        cardId: scalarCard.id,
        session: session("member"),
        dashboardTeamId: "team-a",
        timeRange: {
          ...absolute,
          from: new Date(now - 10_000 - offset * 1_000).toISOString(),
        },
        nowMs: now,
      });
    const boundedPair = (
      request: Request,
      mode: "same" | "previous" = "previous",
    ) => demanded(mode, "", "", traced, undefined, absolute, request);
    try {
      trace.preparedSql.length = 0;
      const twoSpent = new Request(
        "https://app.test/api/private/dashboards/" + id,
      );
      expect(await ordinary(twoSpent)).toMatchObject({ status: "ok" });
      expect(factReads()).toHaveLength(2);
      expect(await boundedPair(twoSpent)).toMatchObject({
        roots: [
          {
            side: "current",
            outcome: { status: "failed", code: "query-cost-exceeded" },
          },
          { side: "reference", outcome: { status: "blocked" } },
        ],
      });
      expect(factReads()).toHaveLength(0);
      // Invalid pair admission does not leave a current-side reservation.
      for (let i = 1; i <= 11; i++) {
        expect(await ordinary(twoSpent, i)).toMatchObject({ status: "ok" });
      }
      expect(factReads()).toHaveLength(22);
      expect(await ordinary(twoSpent, 12)).toMatchObject({
        status: "unavailable",
        queries: [{ status: "error", code: "query-cost-exceeded" }],
      });
      expect(factReads()).toHaveLength(22);

      const pairFirst = new Request(
        "https://app.test/api/private/dashboards/" + id,
      );
      expect(await boundedPair(pairFirst)).toMatchObject({
        ok: true,
        roots: pairedRoots(4, 2),
      });
      expect(factReads()).toHaveLength(24);
      expect(await ordinary(pairFirst)).toMatchObject({
        status: "unavailable",
        queries: [{ status: "error", code: "query-cost-exceeded" }],
      });
      expect(factReads()).toHaveLength(24);

      // Equal windows use one ordinary canonical reader, not the provider
      // pair. It must still obey the same request's remaining 10 statements.
      trace.preparedSql.length = 0;
      const sameWindow = new Request(
        "https://app.test/api/private/dashboards/" + id,
      );
      for (let i = 0; i < 7; i++) {
        expect(await ordinary(sameWindow, i)).toMatchObject({ status: "ok" });
      }
      expect(factReads()).toHaveLength(14);
      expect(await boundedPair(sameWindow, "same")).toMatchObject({
        roots: [
          {
            side: "current",
            outcome: { status: "failed", code: "query-cost-exceeded" },
          },
          { side: "reference", outcome: { status: "blocked" } },
        ],
      });
      expect(factReads()).toHaveLength(0);
      expect(await ordinary(sameWindow, 7)).toMatchObject({ status: "ok" });
      expect(factReads()).toHaveLength(2);
    } finally {
      selectedConfig = config;
      fixtureConfig.run(JSON.stringify(config), id);
    }

    authorize(589);
    const expensive = await read();
    expect(expensive.status).toBe(200);
    expect(expensive.json.data).toMatchObject({
      status: "unavailable",
      queries: [{ status: "error", code: "query-cost-exceeded" }],
      datasets: [],
      referenceDatasets: [],
    });
    expect(factReads()).toHaveLength(0);

    await expect(demanded("previous", "", "")).resolves.toMatchObject({
      roots: [
        {
          side: "current",
          outcome: { status: "failed", code: "query-cost-exceeded" },
        },
        { side: "reference", outcome: { status: "blocked" } },
      ],
    });
    expect(factReads()).toHaveLength(0);
    await expect(
      demanded(
        "previous",
        "",
        "",
        traced,
        undefined,
        absolute,
        undefined,
        true,
      ),
    ).resolves.toMatchObject({
      periodComparison: { ok: false, code: "query-cost-exceeded" },
    });
    expect(factReads()).toHaveLength(0);

    authorize(0);
    const empty = await read();
    expect(empty.json.data).toMatchObject({
      status: "ok",
      queries: [{ current: { rows: [] }, reference: { rows: [] } }],
    });
    expect(factReads()).toHaveLength(0);
    await expect(demanded("previous", "", "")).resolves.toMatchObject({
      roots: [
        {
          side: "current",
          outcome: { status: "success", dataset: { rows: [] } },
        },
        {
          side: "reference",
          outcome: { status: "success", dataset: { rows: [] } },
        },
      ],
    });
    expect(factReads()).toHaveLength(0);
    database
      .prepare(
        "DELETE FROM team_members WHERE team_id='team-a' AND user_id='member'",
      )
      .run();
    expect((await read()).status).toBe(404);
    expect(factReads()).toHaveLength(0);
    await expect(demanded("previous", "", "")).resolves.toMatchObject({
      queriesExecuted: 0,
      roots: [
        {
          side: "current",
          outcome: { status: "failed", code: "capability-denied" },
        },
        { side: "reference", outcome: { status: "blocked" } },
      ],
    });
    expect(factReads()).toHaveLength(0);
  });

  it("computes private raw Visit period changes from the one authorized paired read", async () => {
    const { database, env } = fixture();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const traced = { ...env, DB: createSqliteD1Database(database, trace) };
    const id = "12345678-1234-4123-8123-123456789adc",
      cardId = "read-only-card";
    const config = insertReadOnlyScopedDashboard(
      database,
      id,
      "member",
      "team-a",
      { type: "team", teamId: "team-a" },
    );
    database.exec(
      `INSERT INTO site_identities(site_id) VALUES ('site-a1'),('site-a2'),('site-b1');`,
    );
    const grant = database.prepare(
      "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
    );
    grant.run('["site-a1","site-a2"]');
    const put =
      database.prepare(`INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname)
      SELECT site_pk,site_id,?1,?1,?1,'/',?2,?2,'complete','fixture.test'
      FROM site_identities WHERE site_id=?3`);
    const currentStart = Date.UTC(2026, 10, 1, 5),
      currentEnd = Date.UTC(2026, 10, 1, 7);
    // Existing previous-window contract keeps 1ms between the two explicit
    // half-open requests. Independent UTC endpoints include both current 01:xx.
    const previousEnd = Date.UTC(2026, 10, 1, 4, 59, 59, 999);
    const previousStart = Date.UTC(2026, 10, 1, 2, 59, 59, 999);
    const timeZone = "America/New_York";
    const now = currentEnd + 60_000;
    const absolute = {
      kind: "absolute",
      from: new Date(currentStart).toISOString(),
      to: new Date(currentEnd).toISOString(),
      timeZone,
    };
    const cold = {
      current: { fromMs: currentStart, toMs: currentEnd, timeZone },
      previous: { fromMs: previousStart, toMs: previousEnd, timeZone },
    };
    for (const [key, at, site] of [
      ["current-start", currentStart, "site-a1"],
      ["current-01-edt", Date.UTC(2026, 10, 1, 5, 30), "site-a1"],
      ["current-fold", Date.UTC(2026, 10, 1, 6), "site-a2"],
      ["current-01-est", Date.UTC(2026, 10, 1, 6, 30), "site-a2"],
      ["current-last", currentEnd - 1, "site-a2"],
      ["previous-start", previousStart, "site-a1"],
      ["previous-middle", Date.UTC(2026, 10, 1, 4), "site-a1"],
      ["previous-last", previousEnd - 1, "site-a2"],
      ["gap", previousEnd, "site-a1"],
      ["excluded-end", currentEnd, "site-a1"],
      ["foreign-previous", previousStart, "site-b1"],
      ["foreign-current", currentStart, "site-b1"],
    ] as const)
      put.run(key, at, site);
    const direct = database.prepare(`SELECT COUNT(*) AS n FROM visits v
      JOIN site_identities i ON v.site_pk=i.site_pk JOIN sites s ON s.id=i.site_id
      WHERE s.team_id='team-a' AND s.id IN ('site-a1','site-a2')
        AND v.started_at>=? AND v.started_at<?`);
    const factReads = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql));
    async function run(
      opts: {
        source?: typeof traced;
        signal?: AbortSignal;
        request?: Request;
        range?: typeof absolute;
        mode?: "previous" | "same";
        referenceDsl?: string;
        period?: true;
      } = {},
    ) {
      trace.preparedSql.length = 0;
      trace.bindings.length = 0;
      return readPrivateCanvasPairedDemandProof(
        opts.request ??
          new Request("https://app.test/api/private/dashboards/" + id, {
            signal: opts.signal,
          }),
        opts.source ?? traced,
        {
          config,
          cardId,
          session: session("member"),
          dashboardTeamId: "team-a",
          timeRange: opts.range ?? absolute,
          nowMs: now,
          reference: {
            mode: opts.mode ?? "previous",
            filters: parseBindingFilter(opts.referenceDsl ?? "")!,
          },
          ...(opts.period ? { includePeriodComparison: opts.period } : {}),
        },
      );
    }
    const pure = {
      id: "relative",
      kind: "compareVisitPeriod" as const,
      inputs: ["pairedRawVisitViews"],
      params: { basis: "equal-elapsed" as const },
    };
    const wire: unknown = JSON.parse(JSON.stringify(pure));
    expect(canvasTransformSchema.safeParse(wire).success).toBe(false);
    expect(direct.get(currentStart, currentEnd)?.n).toBe(5);
    expect(direct.get(previousStart, previousEnd)?.n).toBe(3);

    const old = await run();
    expect(old).toMatchObject({ ok: true, queriesExecuted: 2 });
    expect(old).not.toHaveProperty("periodComparison");
    expect(factReads()).toHaveLength(4);

    const req = new Request("https://app.test/api/private/dashboards/" + id);
    const withComparison = await run({ period: true, request: req });
    expect(withComparison).toMatchObject({
      ok: true,
      queriesExecuted: 2,
      periodComparison: {
        ok: true,
        dataset: {
          columns: expect.arrayContaining([
            expect.objectContaining({
              id: "deltaViews",
              type: "integer",
              unit: "count",
              additivity: "non-additive",
            }),
            expect.objectContaining({
              id: "relativeChange",
              unit: "ratio",
              nullable: true,
            }),
            expect.objectContaining({
              id: "baselineIndex",
              unit: "index",
              nullable: true,
            }),
          ]),
          rows: [
            {
              key: [],
              values: {
                currentViews: datasetValue(5),
                previousViews: datasetValue(3),
                deltaViews: datasetValue(2),
                relativeChange: datasetValue(2 / 3),
                baselineIndex: datasetValue(500 / 3),
              },
            },
          ],
          metadata: {
            provenance: "derived",
            precision: "approximate",
            visitPeriodComparison: {
              kind: "stored-visit-equal-elapsed",
              ...cold,
              baseline: "positive",
              roundedQuotients: 2,
            },
          },
        },
      },
    });
    expect(factReads()).toHaveLength(4);
    expect(trace.bindings.some((values) => values.includes(previousEnd))).toBe(
      true,
    );
    if (!withComparison.ok || !withComparison.periodComparison?.ok)
      throw new Error(JSON.stringify(withComparison));
    expect(
      withComparison.periodComparison.dataset.metadata.totalBasis,
    ).toBeUndefined();
    expect(withComparison.periodComparison.dataset.totals).toBeUndefined();
    await expect(run({ period: true, request: req })).resolves.toEqual({
      ok: false,
      code: "demand_pair_request_limit",
    });
    expect(factReads()).toHaveLength(0);

    database
      .prepare(
        "DELETE FROM visits WHERE site_id IN ('site-a1','site-a2') AND started_at>=? AND started_at<?",
      )
      .run(previousStart, previousEnd);
    expect(direct.get(previousStart, previousEnd)?.n).toBe(0);
    await expect(run({ period: true })).resolves.toMatchObject({
      periodComparison: {
        ok: true,
        dataset: {
          rows: [
            {
              values: {
                currentViews: datasetValue(5),
                previousViews: datasetValue(0),
                deltaViews: datasetValue(5),
                relativeChange: datasetValue(null),
                baselineIndex: datasetValue(null),
              },
            },
          ],
          metadata: {
            precision: "exact",
            visitPeriodComparison: { baseline: "zero", roundedQuotients: 0 },
          },
        },
      },
    });
    expect(factReads()).toHaveLength(4);

    put.run("nonzero-previous", previousStart, "site-a1");
    database
      .prepare(
        "DELETE FROM visits WHERE site_id IN ('site-a1','site-a2') AND started_at>=? AND started_at<?",
      )
      .run(currentStart, currentEnd);
    await expect(run({ period: true })).resolves.toMatchObject({
      periodComparison: {
        ok: true,
        dataset: {
          rows: [
            {
              values: {
                currentViews: datasetValue(0),
                previousViews: datasetValue(1),
                deltaViews: datasetValue(-1),
                relativeChange: datasetValue(-1),
                baselineIndex: datasetValue(0),
              },
            },
          ],
        },
      },
    });
    expect(factReads()).toHaveLength(4);

    for (const [input, code] of [
      [{ mode: "same" as const }, "period_comparison_window_unsupported"],
      [
        { referenceDsl: 'page.path eq "/other"' },
        "period_comparison_unfiltered_only",
      ],
      [
        {
          range: {
            ...absolute,
            from: "1970-01-01T00:00:01.000Z",
            to: "1970-01-01T00:00:03.000Z",
          },
        },
        "invalid_reference_range",
      ],
    ] as const) {
      await expect(run({ period: true, ...input })).resolves.toMatchObject({
        queriesExecuted: 0,
        periodComparison: { ok: false, code },
      });
      expect(factReads()).toHaveLength(0);
    }
    grant.run("[]");
    await expect(run({ period: true })).resolves.toMatchObject({
      roots: [
        { outcome: { dataset: { rows: [] } } },
        { outcome: { dataset: { rows: [] } } },
      ],
      periodComparison: { ok: false, code: "period_comparison_incomplete" },
    });
    expect(factReads()).toHaveLength(0);
    grant.run('["site-a1","site-a2"]');

    // Existing true SQL admission: cancellation during the first dispatched
    // statement prevents reference dispatch and does not mint a pair.
    const DB = createSqliteD1Database(database, trace);
    const prepare = DB.prepare.bind(DB);
    let held = false;
    let reached!: () => void, release!: () => void, drained!: () => void;
    const first = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const done = new Promise<void>((resolve) => {
      drained = resolve;
    });
    vi.spyOn(DB, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!held && factStatement.test(sql)) {
        held = true;
        const original = statement.all.bind(statement);
        statement.all = async function <T>() {
          reached();
          await gate;
          try {
            return await original<T>();
          } finally {
            drained();
          }
        };
      }
      return statement;
    });
    const abort = new AbortController();
    const pending = run({
      period: true,
      source: { ...traced, DB },
      signal: abort.signal,
    });
    // If the pair is rejected before facts, fail immediately instead of
    // hanging the test waiting for a barrier that was never eligible.
    try {
      expect(
        await Promise.race([
          first.then(() => "first"),
          pending.then(() => "finished"),
        ]),
      ).toBe("first");
      abort.abort();
      await expect(pending).resolves.toMatchObject({
        roots: [
          { outcome: { status: "failed", code: "request-cancelled" } },
          { outcome: { status: "blocked" } },
        ],
        periodComparison: { ok: false, code: "request-cancelled" },
      });
    } finally {
      release();
    }
    if (held) await done;
    expect(factReads()).toHaveLength(1);
    expect(
      trace.bindings.some((values) => values.includes(previousStart)),
    ).toBe(false);

    database.exec(
      "DELETE FROM team_members WHERE team_id='team-a' AND user_id='member'",
    );
    await expect(run({ period: true })).resolves.toMatchObject({
      queriesExecuted: 0,
      periodComparison: { ok: false, code: "capability-denied" },
    });
    expect(factReads()).toHaveLength(0);
    const synthetic = RawVisitPeriodPair.fromAuthorizedRawPair(
      { window: cold.current, views: Number.MAX_SAFE_INTEGER },
      { window: cold.previous, views: 1 },
    )!;
    expect(executeInternalScopedMetricDag(synthetic, [pure])).toMatchObject({
      ok: false,
      issue: { code: "precision", path: ["transforms", 0, "params", "basis"] },
    });
    expect(
      executeInternalScopedMetricDag(synthetic, [
        {
          id: "copy",
          kind: "project",
          inputs: [synthetic.table.id],
          params: {
            fields: [{ fieldId: "currentViews" }, { fieldId: "previousViews" }],
          },
        },
        { ...pure, inputs: ["copy"] },
      ]),
    ).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape", path: ["transforms", 1, "inputs"] },
    });
    expect(
      RawVisitPeriodPair.fromAuthorizedRawPair(
        { window: cold.current, views: 1 },
        { window: { ...cold.previous, timeZone: "UTC" }, views: 1 },
      ),
    ).toBe(null);
    expect(
      RawVisitPeriodPair.fromAuthorizedRawPair(
        { window: cold.current, views: 1 },
        {
          window: { ...cold.previous, fromMs: cold.previous.fromMs + 1 },
          views: 1,
        },
      ),
    ).toBe(null);
  });

  it("fuses only three truly identical private Visit report inputs and preserves their separate results", async () => {
    const { database, env } = fixture();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const factBindCounts: number[] = [];
    const factBindWindows: number[] = [];
    const candidates: number[] = [];
    const DB = createSqliteD1Database(database, trace);
    const prepare = DB.prepare.bind(DB);
    vi.spyOn(DB, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!factStatement.test(sql)) return statement;
      const bind = statement.bind.bind(statement);
      statement.bind = (...values: Parameters<typeof bind>) => {
        factBindCounts.push(values.length);
        factBindWindows.push(Number(values.at(-2)));
        return bind(...values);
      };
      if (/SELECT count\(\*\) AS n FROM \(SELECT 1 FROM visits/.test(sql)) {
        const all = statement.all.bind(statement);
        statement.all = async function <T>() {
          const outcome = await all<T>();
          const count = (outcome.results[0] as { n?: number } | undefined)?.n;
          if (typeof count === "number") candidates.push(count);
          return outcome;
        };
      }
      return statement;
    });
    const traced = { ...env, DB };
    const id = "12345678-1234-4123-8123-123456789add";
    const siteIds = Array.from({ length: 99 }, (_, i) => "site-a" + (i + 1));
    const putSite = database.prepare(
      "INSERT INTO sites(id,team_id,name,domain) VALUES(?,'team-a',?,?)",
    );
    const identity = database.prepare(
      "INSERT INTO site_identities(site_id) VALUES(?)",
    );
    for (const [i, site] of siteIds.entries()) {
      if (i >= 2) putSite.run(site, site, site + ".example.test");
      identity.run(site);
    }
    identity.run("site-b1");
    const specs = [
      ["views-card", "views", "viewsField", "visit.views"],
      [
        "sessions-card",
        "sessions",
        "sessionsField",
        "site-local-distinct-session-count-sum",
      ],
      [
        "visitors-card",
        "visitors",
        "visitorsField",
        "site-local-distinct-visitor-count-sum",
      ],
    ] as const;
    const cardIds = specs.map(([id]) => id);
    const template = persistedScopedConfig(
      { type: "team", teamId: "team-a" },
      cardIds,
    );
    const config = privateScopedDashboardConfigSchema.parse({
      ...template,
      cards: template.cards.map((card, i) => {
        const [query] = card.queries;
        if (query?.kind !== "explore" || query.definition.source !== "visit")
          throw new Error("Bad test template");
        const [, , fieldId] = specs[i]!;
        return {
          ...card,
          queries: [
            {
              ...query,
              definition: {
                ...query.definition,
                measures: [
                  { operation: "metric", id: fieldId, metric: specs[i]![1] },
                ],
              },
            },
          ],
          visualization: {
            ...card.visualization,
            bindings: { value: [{ datasetId: query.id, fieldId }] },
          },
        };
      }),
    });
    database
      .prepare(
        `INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision)
      VALUES(?,'member','team-a','private','Fused proof fixture',?,3,1)`,
      )
      .run(id, JSON.stringify(config));
    const grant = database.prepare(
      "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
    );
    const start = Date.UTC(2026, 10, 1, 5),
      end = Date.UTC(2026, 10, 1, 7);
    const timeRange = {
      kind: "absolute",
      from: new Date(start).toISOString(),
      to: new Date(end).toISOString(),
      timeZone: "America/New_York",
    };
    const put =
      database.prepare(`INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,
      pathname,started_at,last_activity_at,status,hostname)
      SELECT site_pk,site_id,?1,?2,?3,'/',?4,?4,'complete','fixture.test'
      FROM site_identities WHERE site_id=?5`);
    const seed = [
      ["site-a1", "s1", "u1"],
      ["site-a1", "s1", "u1"],
      ["site-a1", "s2", "u2"],
      ["site-a1", " ", " "],
      ["site-a1", "", "u1"],
      ["site-a2", "s1", "u1"],
      ["site-a2", "s1", "u3"],
      ["site-a2", "s3", ""],
      ["site-a99", "s99", "u99"],
      ["site-a99", "s1", "u1"],
      ["site-a99", "s1", " "],
    ] as const;
    for (const [i, [site, ss, uv]] of seed.entries())
      put.run(
        "inside-" + i,
        ss,
        uv,
        (i % 2 === 0 ? start : start + 3_600_000) + i,
        site,
      );
    put.run("foreign", "outside-s", "outside-v", start, "site-b1");
    put.run("before", "outside-s", "outside-v", start - 1, "site-a1");
    put.run("after", "outside-s", "outside-v", end, "site-a1");
    const opts = {
      config,
      cardIds,
      session: session("member"),
      dashboardTeamId: "team-a",
      timeRange,
      nowMs: end + 60_000,
    };
    const actualRead = async (cardId: string) => {
      // Compare the existing route under the identical captured request clock.
      const clock = vi.spyOn(Date, "now").mockReturnValue(opts.nowMs);
      try {
        return await call(traced, "member", "GET", {
          id,
          query:
            "?" +
            new URLSearchParams({
              cardId,
              view: "data",
              configVersion: "3",
              timeRange: JSON.stringify(timeRange),
            }),
        });
      } finally {
        clock.mockRestore();
      }
    };
    // Same current authenticated private dashboard route that the real batch client uses.
    const actualBatch = async (ids: string[], actor = "member") => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(opts.nowMs);
      try {
        const params = new URLSearchParams({
          view: "data-batch",
          configVersion: "3",
          timeRange: JSON.stringify(timeRange),
        });
        for (const cardId of ids) params.append("cardId", cardId);
        return await call(traced, actor, "GET", { id, query: "?" + params });
      } finally {
        clock.mockRestore();
      }
    };
    const request = () =>
      new Request("https://app.test/api/private/dashboards/" + id);
    const optimized = (r = request(), patch: Partial<typeof opts> = {}) =>
      readPrivateCanvasFusedVisitMetricDemandProof(r, traced, {
        ...opts,
        ...patch,
      });
    const clear = () => {
      trace.preparedSql.length = 0;
      trace.bindings.length = 0;
      factBindCounts.length = 0;
      factBindWindows.length = 0;
      candidates.length = 0;
    };
    const factSql = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql));
    const rawGraphProjection = (
      refId: string,
      inputId: string,
      fieldId: string,
    ) => ({
      id: refId,
      kind: "project" as const,
      inputs: [inputId],
      params: { fields: [{ fieldId }] },
    });

    for (const [sites, distinct, selected, shards] of [
      [1, 2, 5, 1],
      [2, 4, 8, 1],
      [99, 6, 11, 2],
    ] as const) {
      const granted = siteIds.slice(0, sites);
      grant.run(JSON.stringify(granted));
      const reference = database
        .prepare(
          `WITH accepted AS (
        SELECT v.site_pk,v.session_id,v.visitor_id FROM visits v
        JOIN site_identities i ON i.site_pk=v.site_pk JOIN sites s ON s.id=i.site_id
        WHERE s.team_id='team-a' AND i.site_id IN (${granted.map(() => "?").join(",")})
          AND v.started_at>=? AND v.started_at<?
      ) SELECT
        (SELECT COUNT(*) FROM accepted) AS views,
        (SELECT COUNT(*) FROM (SELECT DISTINCT site_pk,session_id FROM accepted WHERE trim(coalesce(session_id,''))<>'')) AS sessions,
        (SELECT COUNT(*) FROM (SELECT DISTINCT site_pk,visitor_id FROM accepted WHERE trim(coalesce(visitor_id,''))<>'')) AS visitors`,
        )
        .get(...granted, start, end);
      expect([
        reference?.views,
        reference?.sessions,
        reference?.visitors,
      ]).toEqual([selected, distinct, distinct]);

      clear();
      const expectedCards = [];
      const baseline = [];
      for (const [cardId, metric, fieldId] of specs) {
        const separate = await actualRead(cardId);
        expect(separate.status).toBe(200);
        expect(separate.json.data).toMatchObject({
          status: "ok",
          queriesExecuted: 1,
          datasets: [
            {
              rows: [
                {
                  values: {
                    [fieldId]: datasetValue(Number(reference?.[metric])),
                  },
                },
              ],
            },
          ],
        });
        expectedCards.push({ cardId, data: separate.json.data });
        const old = separate.json.data.datasets[0]!;
        baseline.push({ ...old, id: cardId });
      }
      expect(factSql()).toHaveLength(shards * 6);
      expect(factBindCounts).toHaveLength(shards * 6);
      expect(candidates).toHaveLength(shards * 3);
      expect(candidates.reduce((sum, n) => sum + n, 0)).toBe(selected * 3);
      expect(
        factSql().filter(
          (sql) => /AS sessions/.test(sql) && /AS visitors/.test(sql),
        ),
      ).toHaveLength(0);
      // Compare each ENTIRE ordinary envelope in actual client-request order, not a
      // renamed proof dataset. Even though all three cards reuse the query id
      // "visit-count", their card IDs and metric semantics differ.
      clear();
      const reversed = [...cardIds].reverse();
      const normalBatch = await actualBatch(reversed);
      expect(normalBatch.status).toBe(200);
      expect(normalBatch.json.cards).toEqual([...expectedCards].reverse());
      expect(factSql()).toHaveLength(shards * 2);
      expect(candidates.reduce((sum, n) => sum + n, 0)).toBe(selected);
      expect(
        factSql().filter(
          (sql) => /AS sessions/.test(sql) && /AS visitors/.test(sql),
        ),
      ).toHaveLength(shards);
      clear();
      expect((await actualBatch(reversed, "outsider")).status).toBe(404);
      expect(factSql()).toEqual([]);
      const comparison = executeCanvasTransforms(
        baseline,
        specs.map(([id, metric, fieldId]) =>
          rawGraphProjection("fused_" + metric, id, fieldId),
        ),
      );
      if (!comparison.ok) throw new Error(JSON.stringify(comparison.issue));

      clear();
      const owned = request();
      const fusion = await optimized(owned);
      if (!fusion.ok) throw new Error(JSON.stringify(fusion));
      expect(fusion.queriesExecuted).toBe(1);
      expect(factSql()).toHaveLength(shards * 2);
      expect(factBindCounts).toEqual(
        shards === 1 ? [sites + 2, sites + 2] : [100, 100, 3, 3],
      );
      expect(candidates).toHaveLength(shards);
      expect(candidates.reduce((sum, n) => sum + n, 0)).toBe(selected);
      expect(
        factSql().filter(
          (sql) => /AS sessions/.test(sql) && /AS visitors/.test(sql),
        ),
      ).toHaveLength(shards);
      for (const [i, entry] of fusion.leaves.entries()) {
        const [savedId, metric, fieldId, semantic] = specs[i]!;
        expect(entry.metric).toBe(metric);
        const expectedDataset = baseline[i]!;
        // Compare the actual normal wire fields/rows and coverage metadata.
        // Undefined vs absent internal optional metadata is not an observable difference.
        expect(JSON.parse(JSON.stringify(entry.dataset))).toEqual(
          expectedDataset,
        );
        expect(entry.dataset.id).toBe(savedId);
        if (metric !== "views")
          expect(entry.dataset.columns[0]).toMatchObject({
            id: fieldId,
            type: "integer",
            semanticType: semantic,
            additivity: "non-additive",
          });
        expect(
          JSON.parse(JSON.stringify(fusion.outputs.get("fused_" + metric))),
        ).toEqual(
          JSON.parse(
            JSON.stringify(comparison.datasets.get("fused_" + metric)),
          ),
        );
      }
      clear();
      const memoized = await optimized(owned, {
        cardIds: [...cardIds].reverse(),
      });
      expect(
        memoized.ok && memoized.leaves.map(({ metric }) => metric),
      ).toEqual(["visitors", "sessions", "views"]);
      expect(factSql()).toHaveLength(0);
      expect(candidates).toHaveLength(0);
    }
    clear();
    // An unavailable explicit site is a denied dashboard, never an allowed
    // empty source. The private definition is authorized before ANY dataset.
    const withExplicit = privateScopedDashboardConfigSchema.parse({
      ...config,
      cards: config.cards.map((card) => ({
        ...card,
        queries: card.queries.map((q) => ({
          ...q,
          source: { type: "sites", siteIds: ["site-a1", "site-a2"] },
        })),
      })),
    });
    const replace = database.prepare(
      "UPDATE dashboards SET config_json=? WHERE id=?",
    );
    replace.run(JSON.stringify(withExplicit), id);
    grant.run(JSON.stringify(["site-a1"]));
    clear();
    try {
      expect((await actualBatch(cardIds)).status).toBe(404);
      expect(factSql()).toEqual([]);
    } finally {
      replace.run(JSON.stringify(config), id);
      grant.run(JSON.stringify(siteIds));
    }

    // At 99 sites a logical raw plan requires four real statements, across
    // two shards. Sibling windows must compete for ONE 24-statement budget.
    // Each denied window must have zero fact reads, even if two partitions
    // might individually fit under a standalone fresh planner.
    const others = Array.from({ length: 9 }, (_, i) => {
      const base = config.cards[0]!;
      return {
        ...base,
        id: "window-" + i,
        queries: base.queries.map((query) => ({
          ...query,
          context: {
            ...query.context,
            range: {
              preset: "custom",
              from: start + 10_000 * (i + 1),
              to: end,
            },
          },
        })),
      };
    });
    const large = privateScopedDashboardConfigSchema.parse({
      ...config,
      cards: [...config.cards, ...others],
      layout: {
        ...config.layout,
        items: [
          ...config.layout.items,
          ...others.map(({ id: cardId }) => ({ cardId, size: "cube" })),
        ],
      },
    });
    replace.run(JSON.stringify(large), id);
    clear();
    try {
      const budgeted = await actualBatch([
        ...cardIds,
        ...others.map((card) => card.id),
      ]);
      expect(budgeted.status).toBe(200);
      expect(budgeted.json.cards).toHaveLength(12);
      expect(factSql()).toHaveLength(24);
      const plans = factBindWindows.reduce(
        (counts, fromMs) => counts.set(fromMs, (counts.get(fromMs) ?? 0) + 1),
        new Map<number, number>(),
      );
      // Do not prescribe admission order. Every admitted physical window was
      // completely scanned, and every denied window issued no fact queries.
      expect(plans.size).toBe(6);
      expect([...plans.values()]).toEqual(Array(6).fill(4));
      for (const item of budgeted.json.cards.slice(0, 3)) {
        if (plans.has(start))
          expect(item.data).toMatchObject({ status: "ok", queriesExecuted: 1 });
        else
          expect(item.data).toMatchObject({
            status: "unavailable",
            datasets: [],
            queries: [{ status: "error", code: "query-cost-exceeded" }],
          });
      }
      for (const [i, item] of budgeted.json.cards.slice(3).entries()) {
        const dispatched = plans.get(start + 10_000 * (i + 1));
        if (dispatched) {
          expect(dispatched).toBe(4);
          expect(item.data).toMatchObject({
            status: "ok",
            queries: [{ status: "ok" }],
          });
        } else {
          expect(item.data).toMatchObject({
            status: "unavailable",
            datasets: [],
            queries: [{ status: "error", code: "query-cost-exceeded" }],
          });
        }
      }
    } finally {
      replace.run(JSON.stringify(config), id);
      clear();
    }
    const sameRequest = request();
    const initial = await optimized(sameRequest);
    expect(initial.ok).toBe(true);
    expect(factSql()).toHaveLength(4);
    clear();
    // The successful D1 result above establishes the three actual scalar
    // values. Probe receipt failures separately: incomplete provider replies
    // must never become a successful zero, or a partial pair of metrics.
    if (!initial.ok) throw Error("Expected the real scoped read");
    const scalarValues: Record<string, number> = {};
    for (const leaf of initial.leaves) {
      const value = Object.values(leaf.dataset.rows[0]!.values)[0];
      if (value?.kind !== "value" || typeof value.value !== "number")
        throw Error("Expected observed count");
      scalarValues[leaf.metric] = value.value;
    }
    type Receipt = Awaited<ReturnType<ResolvedCanvasScopedExplore["execute"]>>;
    const page: Extract<Receipt, { ok: true }> = {
      ok: true,
      meta: {
        source: "raw",
        approximateVisitors: false,
        time: createQueryTime(start, end, timeRange.timeZone, opts.nowMs),
      },
      data: {
        source: "visit",
        columns: ["views", "sessions", "visitors"].map((id) => ({
          id,
          role: "measure",
          operation: "metric",
          valueType: "integer",
          unit: null,
          nullable: false,
        })),
        rows: [{ key: "[]", dimensions: {}, measures: scalarValues }],
        pagination: {
          limit: 100,
          returned: 1,
          hasMore: false,
          nextCursor: null,
        },
      },
    };
    const resolveReceipt = (
      execute: ResolvedCanvasScopedExplore["execute"],
      signal?: AbortSignal,
    ) =>
      readInternalFusedVisitMetricDemand(config, config.cards, {
        timeRange,
        nowMs: opts.nowMs,
        privateDashboard: true,
        signal,
        authorize: async () => ["held-grant"],
        executeFixed: async () => {
          throw Error("unexpected fixed query");
        },
        resolveScopedExplore: async () => ({
          identity: ["held-grant"],
          execute,
        }),
      });
    // Provider fault injection is separate from the SQLite oracle above:
    // one corrupt metric in a shared receipt must not discard unrelated facts
    // or trigger an unmetered second round of queries.
    const failOne = vi.fn<ResolvedCanvasScopedExplore["execute"]>(
      async (input) => {
        expect(
          input.source === "visit" && input.measures.map(({ id }) => id),
        ).toEqual(["views", "sessions", "visitors"]);
        return {
          ...page,
          data: {
            ...page.data,
            rows: [
              {
                ...page.data.rows[0]!,
                measures: { ...scalarValues, sessions: -1 },
              },
            ],
          },
        };
      },
    );
    const scope = { identity: ["this-grant"], execute: failOne };
    const options = {
      privateDashboard: true,
      timeRange,
      nowMs: opts.nowMs,
      signal: new AbortController().signal,
      authorize: async () => ["this-grant"],
      executeFixed: async () => {
        throw Error("unexpected fixed read");
      },
      resolveScopedExplore: async () => scope,
    };
    const hooks = planPrivateVisitScalarBatch(config, config.cards, options);
    expect(hooks.size).toBe(3);
    const nativeReads = await Promise.all(
      config.cards.map((card) =>
        readCanvasCardData(config, card, {
          ...options,
          resolveScopedExplore: async () => ({
            ...scope,
            execute: (...args) => hooks.get(card.id)!(scope, ...args),
          }),
        }),
      ),
    );
    expect(failOne).toHaveBeenCalledTimes(1);
    expect(nativeReads[0]).toMatchObject({
      status: "ok",
      datasets: [
        {
          rows: [{ values: { viewsField: datasetValue(scalarValues.views!) } }],
        },
      ],
    });
    expect(nativeReads[1]).toMatchObject({
      status: "unavailable",
      datasets: [],
      queries: [{ status: "error", code: "data-unavailable" }],
    });
    expect(nativeReads[2]).toMatchObject({
      status: "ok",
      datasets: [
        {
          rows: [
            { values: { visitorsField: datasetValue(scalarValues.visitors!) } },
          ],
        },
      ],
    });
    const good = await resolveReceipt(async () => page);
    expect(
      good.ok && good.leaves.map((l) => l.dataset.rows[0]!.values),
    ).toEqual(initial.leaves.map((l) => l.dataset.rows[0]!.values));
    const receipt = (data: Partial<typeof page.data>) =>
      resolveReceipt(async () => ({
        ...page,
        data: { ...page.data, ...data },
      }));
    await expect(
      receipt({
        rows: [],
        pagination: { ...page.data.pagination, returned: 0 },
      }),
    ).resolves.toEqual({ ok: false, code: "data-unavailable" });
    for (const invalid of [
      {
        pagination: {
          ...page.data.pagination,
          hasMore: true,
          nextCursor: "next",
        },
      },
      { rows: [{ ...page.data.rows[0]!, key: "unexpected-group" }] },
      ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((views) => ({
        rows: [{ ...page.data.rows[0]!, measures: { ...scalarValues, views } }],
      })),
    ])
      await expect(receipt(invalid)).resolves.toEqual({
        ok: false,
        code: "visit_fusion_incomplete",
      });
    const controller = new AbortController();
    const aborted = vi.fn<ResolvedCanvasScopedExplore["execute"]>(async () => {
      controller.abort();
      throw new DOMException("Cancelled", "AbortError");
    });
    await expect(resolveReceipt(aborted, controller.signal)).resolves.toEqual({
      ok: false,
      code: "request-cancelled",
    });
    expect(aborted).toHaveBeenCalledOnce();
    const never = vi.fn<ResolvedCanvasScopedExplore["execute"]>();
    await expect(resolveReceipt(never, controller.signal)).resolves.toEqual({
      ok: false,
      code: "request-cancelled",
    });
    expect(never).not.toHaveBeenCalled();

    const later = await optimized(sameRequest, {
      timeRange: {
        ...timeRange,
        from: new Date(end + 1).toISOString(),
        to: new Date(end + 3).toISOString(),
      },
    });
    expect(
      later.ok && later.leaves.map(({ dataset }) => dataset.rows[0]?.values),
    ).toEqual([
      { viewsField: datasetValue(0) },
      { sessionsField: datasetValue(0) },
      { visitorsField: datasetValue(0) },
    ]);
    expect(factSql()).toHaveLength(4); // Different prepared windows never share this result.

    for (const incompatible of [
      privateScopedDashboardConfigSchema.parse({
        ...config,
        defaults: { ...config.defaults, filterDsl: 'page.path eq "/"' },
      }),
      privateScopedDashboardConfigSchema.parse({
        ...config,
        cards: config.cards.map((card, i) =>
          i !== 1
            ? card
            : {
                ...card,
                queries: card.queries.map((q) => ({
                  ...q,
                  context: {
                    ...q.context,
                    range: { preset: "custom", from: start + 1, to: end },
                  },
                })),
              },
        ),
      }),
      privateScopedDashboardConfigSchema.parse({
        ...config,
        cards: config.cards.map((card, i) =>
          i !== 1
            ? card
            : {
                ...card,
                queries: card.queries.map((q) => ({
                  ...q,
                  source: { type: "sites", siteIds: ["site-a1", "site-a2"] },
                })),
              },
        ),
      }),
    ]) {
      clear();
      await expect(
        optimized(request(), { config: incompatible }),
      ).resolves.toEqual({ ok: false, code: "visit_fusion_incompatible" });
      expect(factSql()).toHaveLength(0);
    }
    grant.run("[]");
    clear();
    // An owner with an empty allowed set still has the ordinary per-card GET
    // semantics. Do not invent a zero or a group-wide failure at the renderer.
    const ordinaryEmpty = [];
    for (const cardId of cardIds) {
      const ordinary = await actualRead(cardId);
      expect(ordinary.status).toBe(200);
      ordinaryEmpty.push({ cardId, data: ordinary.json.data });
    }
    const emptyBatch = await actualBatch(cardIds);
    expect(emptyBatch.status).toBe(200);
    expect(emptyBatch.json.cards).toEqual(ordinaryEmpty);
    expect(factSql()).toEqual([]);

    await expect(optimized()).resolves.toEqual({
      ok: false,
      code: "data-unavailable",
    });
    expect(factSql()).toHaveLength(0);
    database.exec(
      "DELETE FROM team_members WHERE team_id='team-a' AND user_id='member'",
    );
    clear();
    await expect(optimized()).resolves.toEqual({
      ok: false,
      code: "capability-denied",
    });
    expect(factSql()).toHaveLength(0);
  });

  it("keeps two authorised scoped Visits values separate in the staged raw Project and Align read", async () => {
    const { database, env } = fixture();
    const dashboardId = "12345678-1234-4123-8123-123456789ae3";
    const team = { type: "team", teamId: "team-a" } as const;
    const subset = { type: "sites", siteIds: ["site-a1", "site-a2"] } as const;
    const fresh = { type: "sites" as const, siteIds: ["site-a4", "site-a5"] };
    const from = Date.UTC(2026, 10, 1, 5);
    const to = from + 2 * 3_600_000;
    const timeRange = {
      kind: "absolute",
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      timeZone: "America/New_York",
    };
    const addSite = database.prepare(
      "INSERT INTO sites(id,team_id,name,domain) VALUES(?,'team-a','Shared name',?)",
    );
    for (const site of ["site-a3", "site-a4", "site-a5"])
      addSite.run(site, site + ".test");
    database.exec(`
      INSERT INTO site_identities(site_id)
      SELECT id FROM sites WHERE id NOT IN ('site-a4', 'site-a5')
    `);
    const grant = database.prepare(
      "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
    );
    const allowed = ["site-a1", "site-a2", "site-a3", "site-a4", "site-a5"];
    grant.run(JSON.stringify(allowed));
    const seed = database.prepare(`
      INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,
        started_at,last_activity_at,status,hostname)
      SELECT site_pk,site_id,?1,?1,?1,'/alignment',?2,?2,'complete','fixture.test'
      FROM site_identities WHERE site_id=?3
    `);
    for (const [site, n] of [
      ["site-a1", 2],
      ["site-a2", 3],
      ["site-a3", 4],
      ["site-b1", 7],
    ] as const)
      for (let i = 0; i < n; i++)
        seed.run(site + "-" + i, from + i * 1_800_000, site);
    seed.run("before", from - 1, "site-a1");
    seed.run("exclusive", to, "site-a2");
    const oracle = database.prepare(`
      SELECT
        count(*) FILTER (WHERE s.team_id = 'team-a') AS team_views,
        count(*) FILTER (WHERE s.id IN ('site-a1', 'site-a2')) AS subset_views,
        count(*) FILTER (WHERE s.id IN ('site-a4', 'site-a5')) AS fresh_views
      FROM visits v JOIN site_identities i USING (site_pk) JOIN sites s ON s.id = i.site_id
      WHERE v.started_at >= ? AND v.started_at < ?
    `);
    const expected = oracle.get(from, to);
    expect(expected).toEqual({
      team_views: 9,
      subset_views: 5,
      fresh_views: 0,
    });

    const existing = insertReadOnlyScopedDashboard(
      database,
      dashboardId,
      "member",
      "team-a",
      team,
    );
    const chart = buildPrivateCanvasVisitCard(
      "aligned-card",
      "Independent totals",
      team,
    );
    const chosen = buildPrivateCanvasVisitCard("subset-card", "", {
      ...subset,
      siteIds: [...subset.siteIds],
    });
    if (!chart || !chosen)
      throw new Error("Expected the existing authored Views shape");
    const chartId = chart.id;
    type ExplicitScope = {
      readonly type: "sites";
      readonly siteIds: readonly string[];
    };
    const configForSubset = (
      source: ExplicitScope,
      rightField = "views",
      leftSource: typeof team | ExplicitScope = team,
    ) =>
      privateScopedDashboardConfigSchema.parse({
        ...existing,
        layout: {
          ...existing.layout,
          items: [...existing.layout.items, { cardId: chart.id, size: "fat" }],
        },
        cards: [
          ...existing.cards,
          {
            ...chart,
            queries: [
              { ...chart.queries[0], source: leftSource },
              {
                ...chosen.queries[0],
                id: "chosen-views",
                source,
              },
            ],
            transforms: [
              {
                id: "named-team",
                kind: "project",
                inputs: ["visit-views"],
                params: {
                  fields: [
                    { fieldId: "views", as: "team-views", label: "Team Views" },
                  ],
                },
              },
              {
                id: "aligned",
                kind: "align",
                inputs: ["named-team", "chosen-views"],
                params: {
                  mode: "inner",
                  broadcast: "right",
                  keys: [],
                  matchAbsent: "never",
                  rightFields: [{ fieldId: rightField, as: "subset-views" }],
                },
              },
            ],
            visualization: {
              mode: "preset",
              presetId: "metric-list",
              presetVersion: 1,
              bindings: {
                values: [
                  { datasetId: "aligned", fieldId: "team-views" },
                  { datasetId: "aligned", fieldId: "subset-views" },
                ],
              },
            },
          },
        ],
      });
    const saveFixture = database.prepare(
      "UPDATE dashboards SET config_json=? WHERE id=?",
    );
    async function load(config: ReturnType<typeof configForSubset>) {
      saveFixture.run(JSON.stringify(config), dashboardId);
      const allowedView = await call(env, "member", "GET", {
        id: dashboardId,
        query: "?configVersion=3",
      });
      expect(allowedView.status).toBe(200);
      return privateScopedDashboardConfigSchema.parse(
        allowedView.json.dashboard.config,
      );
    }
    const saved = await load(configForSubset(subset));
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const actual = { ...env, DB: createSqliteD1Database(database, trace) };
    const facts = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql));
    const read = (
      config = saved,
      request = new Request("https://app.test/dag-proof"),
      overrides?: Partial<
        Pick<
          Parameters<typeof readPrivateCanvasVisitAlignmentProof>[2],
          "cardId" | "timeRange" | "session" | "nowMs" | "scheduler"
        >
      >,
    ) =>
      readPrivateCanvasVisitAlignmentProof(request, actual, {
        config,
        cardId: chart.id,
        dashboardTeamId: "team-a",
        session: session("member"),
        timeRange,
        nowMs: to + 1,
        ...overrides,
      });
    const request = new Request("https://app.test/dag-proof");
    const paired = await read(saved, request);
    if (!paired.ok) throw new Error(JSON.stringify(paired));
    expect(paired).toMatchObject({
      window: { fromMs: from, toMs: to, timeZone: "America/New_York" },
      queriesAdmitted: 2,
      plannedFactStatements: 4,
      roots: [
        { datasetId: "aligned", fieldId: "team-views" },
        { datasetId: "aligned", fieldId: "subset-views" },
      ],
    });
    expect(paired.datasets.find(({ id }) => id === "aligned")).toMatchObject({
      rows: [
        {
          key: [],
          values: {
            "team-views": datasetValue(9),
            "subset-views": datasetValue(5),
          },
        },
      ],
    });
    for (const id of ["visit-views", "chosen-views"]) {
      expect(
        paired.datasets.find((dataset) => dataset.id === id)?.metadata,
      ).toMatchObject({
        completeness: "complete",
        provenance: "raw",
        provider: {
          query: {
            time: {
              range: { startMs: from, endExclusiveMs: to },
              reportingTimeZone: "America/New_York",
              capturedAtMs: to + 1,
            },
          },
        },
      });
    }
    expect(
      trace.preparedSql.some((statement) =>
        /^UPDATE "dashboards"/.test(statement),
      ),
    ).toBe(false);
    expect(facts()).toHaveLength(4);
    expect(facts().every((sql) => /authorized_visit_sites/.test(sql))).toBe(
      true,
    );
    expect(
      trace.bindings.filter(
        (values) => values.includes(from) && values.includes(to),
      ),
    ).toHaveLength(4);
    expect(
      Math.max(...trace.bindings.map(({ length }) => length)),
    ).toBeLessThanOrEqual(100);
    expect(await read(saved, request)).toMatchObject({
      ok: true,
      queriesAdmitted: 0,
      plannedFactStatements: 0,
    });
    expect(facts()).toHaveLength(4);

    trace.preparedSql.length = 0;
    const actualZero = await read(await load(configForSubset(fresh)));
    expect(actualZero).toMatchObject({ ok: true, plannedFactStatements: 4 });
    if (!actualZero.ok) throw new Error(JSON.stringify(actualZero));
    expect(
      actualZero.datasets.find(({ id }) => id === "aligned"),
    ).toMatchObject({
      rows: [
        {
          key: [],
          values: {
            "team-views": datasetValue(9),
            "subset-views": datasetValue(0),
          },
        },
      ],
    });
    expect(facts()).toHaveLength(4);

    function differenceConfig(
      config: typeof saved,
      a = "team-views",
      b = "subset-views",
      expression = "a - b",
    ) {
      return privateScopedDashboardConfigSchema.parse({
        ...config,
        cards: config.cards.map((card) =>
          card.id !== chartId
            ? card
            : {
                ...card,
                transforms: [
                  ...card.transforms,
                  {
                    id: "difference",
                    kind: "formula",
                    inputs: ["aligned"],
                    params: {
                      dialect: "expr-v1",
                      outputs: [
                        {
                          fieldId: "views-difference",
                          label: "Difference in views",
                          expression,
                          variables: [
                            {
                              name: "a",
                              ref: { datasetId: "aligned", fieldId: a },
                            },
                            {
                              name: "b",
                              ref: { datasetId: "aligned", fieldId: b },
                            },
                          ],
                        },
                      ],
                    },
                  },
                ],
                visualization: {
                  mode: "preset",
                  presetId: "metric",
                  presetVersion: 1,
                  bindings: {
                    value: [
                      { datasetId: "difference", fieldId: "views-difference" },
                    ],
                  },
                },
              },
        ),
      });
    }
    for (const [config, delta] of [
      [differenceConfig(saved), 4],
      [differenceConfig(saved, "subset-views", "team-views"), -4],
      [differenceConfig(configForSubset(fresh)), 9],
    ] as const) {
      trace.preparedSql.length = 0;
      const calculated = await read(config);
      if (!calculated.ok) throw new Error(JSON.stringify(calculated));
      expect(calculated).toMatchObject({
        roots: [{ datasetId: "difference", fieldId: "views-difference" }],
        queriesAdmitted: 2,
        plannedFactStatements: 4,
        window: { fromMs: from, toMs: to, timeZone: "America/New_York" },
      });
      const terminal = calculated.datasets.find(
        ({ id }) => id === "difference",
      );
      expect(terminal).toMatchObject({
        metadata: {
          completeness: "complete",
          precision: "exact",
          provenance: "derived",
        },
        rows: [
          { key: [], values: { "views-difference": datasetValue(delta) } },
        ],
        columns: expect.arrayContaining([
          expect.objectContaining({
            id: "views-difference",
            aggregation: "formula",
            unit: null,
            type: "number",
            additivity: "non-additive",
          }),
        ]),
      });
      expect(terminal).not.toHaveProperty("totals");
      expect(terminal?.metadata).not.toHaveProperty("analysis");
      expect(terminal?.metadata).not.toHaveProperty("totalBasis");
      expect(terminal?.metadata).not.toHaveProperty("additivePartitionFields");
      expect(facts()).toHaveLength(4);
    }
    // Two separately authored cards loaded from one authenticated dashboard.
    // Their different graph-local aliases must not trigger duplicate SQL.
    const second = differenceConfig(saved).cards.find(
      ({ id }) => id === chart.id,
    )!;
    const twin = await load(
      privateScopedDashboardConfigSchema.parse({
        ...saved,
        layout: {
          ...saved.layout,
          items: [
            ...saved.layout.items,
            { cardId: "difference-card", size: "fat" },
          ],
        },
        cards: [
          ...saved.cards,
          {
            ...second,
            id: "difference-card",
            queries: second.queries.map((query) =>
              query.kind === "explore" && query.id === "chosen-views"
                ? {
                    ...query,
                    id: "alternate-query",
                    definition: {
                      ...query.definition,
                      measures: [
                        {
                          id: "alternate_field",
                          operation: "metric",
                          metric: "views",
                        },
                      ],
                    },
                  }
                : query,
            ),
            transforms: second.transforms.map((node) =>
              node.kind === "align"
                ? {
                    ...node,
                    inputs: ["named-team", "alternate-query"],
                    params: {
                      ...node.params,
                      rightFields: [
                        { fieldId: "alternate_field", as: "subset-views" },
                      ],
                    },
                  }
                : node,
            ),
          },
        ],
      }),
    );
    trace.preparedSql.length = 0;
    const onExecute = vi.fn();
    const scheduler = createCanvasRequestScheduler({
      retainSettled: true,
      onExecute,
    });
    const shared = new Request("https://app.test/dag-proof");
    const cards = await Promise.all([
      read(twin, shared, { scheduler }),
      read(twin, shared, { scheduler, cardId: "difference-card" }),
    ]);
    if (!cards[0].ok || !cards[1].ok) throw new Error(JSON.stringify(cards));
    expect(
      [cards[0].plannedFactStatements, cards[1].plannedFactStatements].sort(),
    ).toEqual([0, 4]);
    expect(
      cards[1].datasets.find(({ id }) => id === "alternate-query"),
    ).toMatchObject({
      rows: [{ key: [], values: { alternate_field: datasetValue(5) } }],
    });
    expect(
      cards[1].datasets.find(({ id }) => id === "difference"),
    ).toMatchObject({
      rows: [{ key: [], values: { "views-difference": datasetValue(4) } }],
    });
    expect(onExecute).toHaveBeenCalledTimes(2);
    expect(facts()).toHaveLength(4);

    // A different partition adds only its own two statements; a changed
    // reporting zone re-plans both leaves even for identical epoch bounds.
    const disjoint = await read(configForSubset(fresh), shared, { scheduler });
    expect(disjoint).toMatchObject({ ok: true, plannedFactStatements: 2 });
    expect(facts()).toHaveLength(6);
    expect(
      await read(twin, shared, {
        scheduler,
        timeRange: { ...timeRange, timeZone: "UTC" },
      }),
    ).toMatchObject({
      ok: true,
      plannedFactStatements: 4,
      window: { timeZone: "UTC" },
    });
    expect(facts()).toHaveLength(10);

    const filtered = privateScopedDashboardConfigSchema.parse({
      ...saved,
      cards: saved.cards.map((card) =>
        card.id !== chart.id
          ? card
          : {
              ...card,
              queries: card.queries.map((query) =>
                query.id !== "chosen-views"
                  ? query
                  : {
                      ...query,
                      context: {
                        ...query.context,
                        filterDsl: 'page.path eq "/different"',
                      },
                    },
              ),
            },
      ),
    });
    expect(await read(filtered, shared, { scheduler })).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape" },
    });
    expect(
      await read(twin, shared, { scheduler, session: session("outsider") }),
    ).toEqual({
      ok: false,
      code: "capability-denied",
    });
    expect(await read(twin, shared, { scheduler, nowMs: to + 2 })).toEqual({
      ok: false,
      code: "scoped_alignment_unavailable",
    });
    expect(facts()).toHaveLength(10);

    const ordinaryCard = buildPrivateCanvasVisitCard(
      "ordinary-views",
      "",
      team,
    );
    const zeroCard = buildPrivateCanvasVisitCard("empty-views", "", fresh);
    if (!ordinaryCard || !zeroCard)
      throw new Error("Expected ordinary Views cards");
    const mixed = await load(
      privateScopedDashboardConfigSchema.parse({
        ...twin,
        layout: {
          ...twin.layout,
          items: [
            ...twin.layout.items,
            { cardId: ordinaryCard.id, size: "cube" },
            { cardId: zeroCard.id, size: "cube" },
          ],
        },
        cards: [...twin.cards, ordinaryCard, zeroCard],
      }),
    );
    const normalInput = {
      session: session("member"),
      dashboardTeamId: "team-a",
      timeRange,
      nowMs: to + 1,
      config: mixed,
    };
    const normal = (
      request: Request,
      selectedWindow = timeRange,
      cardId = ordinaryCard.id,
    ) =>
      readPrivateCanvasMeteredVisitViewsProof(request, actual, {
        ...normalInput,
        timeRange: selectedWindow,
        cardId,
      });
    const teamSavedCard = mixed.cards.find(({ id }) => id === ordinaryCard.id)!;
    const baseline = await readPrivateCanvasCardData(
      new Request("https://app.test/dag-proof"),
      actual,
      { ...normalInput, card: teamSavedCard, allowScopedExplore: true },
    );
    expect(baseline).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      datasets: expect.arrayContaining([
        expect.objectContaining({
          rows: [{ key: [], values: { views: datasetValue(9) } }],
        }),
      ]),
    });
    for (const order of ["normal-first", "graph-first", "concurrent"]) {
      trace.preparedSql.length = 0;
      const mixedRequest = new Request("https://app.test/dag-proof");
      const graph = () =>
        read(mixed, mixedRequest, { cardId: "difference-card" });
      const results =
        order === "normal-first"
          ? ([await normal(mixedRequest), await graph()] as const)
          : order === "graph-first"
            ? await (async () => {
                const computed = await graph();
                return [await normal(mixedRequest), computed] as const;
              })()
            : await Promise.all([normal(mixedRequest), graph()]);
      expect(results[0]).toEqual(baseline);
      if (!results[1].ok) throw new Error(JSON.stringify(results[1]));
      expect(
        results[1].datasets.find(({ id }) => id === "difference"),
      ).toMatchObject({
        rows: [{ key: [], values: { "views-difference": datasetValue(4) } }],
      });
      expect(facts()).toHaveLength(4);
    }
    trace.preparedSql.length = 0;
    expect(
      await normal(
        new Request("https://app.test/dag-proof"),
        timeRange,
        zeroCard.id,
      ),
    ).toMatchObject({
      status: "ok",
      datasets: expect.arrayContaining([
        expect.objectContaining({
          rows: [{ key: [], values: { views: datasetValue(0) } }],
        }),
      ]),
    });
    expect(facts()).toHaveLength(2);

    // The owner may preview a closed draft using the existing V3 card-data
    // action without replacing the stored card or touching a sibling.
    const record = database.prepare(
      "SELECT config_json, config_version, revision, updated_at FROM dashboards WHERE id=?",
    );
    const original = record.get(dashboardId);
    const path = "https://app.test/api/private/dashboards/" + dashboardId;
    async function preview(body: unknown, viewer = "member", id = chartId) {
      const response = await handleDashboards(
        new Request(path + "?configVersion=3&view=data&cardId=" + id, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        actual,
        { session: session(viewer), dashboardId },
      );
      return {
        status: response.status,
        cacheControl: response.headers.get("cache-control"),
        json: await response.json(),
      };
    }
    const getSavedCards = async (
      ids: string[],
      selection: Record<string, string> = {},
      actor = "member",
    ) => {
      const params = new URLSearchParams({
        configVersion: "3",
        view: ids.length === 1 ? "data" : "data-batch",
        timeRange: JSON.stringify(timeRange),
        ...selection,
      });
      for (const id of ids) params.append("cardId", id);
      trace.preparedSql.length = 0;
      const clock = vi.spyOn(Date, "now").mockReturnValue(to + 1);
      const response = await handleDashboards(
        new Request(path + "?" + params),
        actual,
        { session: session(actor), dashboardId },
      ).finally(() => clock.mockRestore());
      const json = (await response.json()) as {
        data?: Awaited<ReturnType<typeof readPrivateCanvasCardData>>;
        cards?: {
          cardId: string;
          data?: Awaited<ReturnType<typeof readPrivateCanvasCardData>>;
        }[];
      };
      return {
        status: response.status,
        json,
        facts: facts().length,
        writes: trace.preparedSql.filter((s) =>
          /^\s*(?:UPDATE|INSERT|DELETE)\b/i.test(s),
        ),
        cache: response.headers.get("cache-control"),
      };
    };
    const deltaValue = (
      read: Awaited<ReturnType<typeof readPrivateCanvasCardData>> | undefined,
    ) =>
      read?.datasets.find((d) => d.id === "difference")?.rows[0]?.values[
        "views-difference"
      ];
    const originalDual = await readPrivateCanvasCardData(
      new Request(path),
      actual,
      {
        ...normalInput,
        card: mixed.cards.find((c) => c.id === "difference-card")!,
        allowScopedExplore: true,
      },
    );
    const storedSingle = await getSavedCards(["difference-card"]);
    expect(storedSingle.json.data).toEqual(originalDual);
    expect(storedSingle).toMatchObject({
      status: 200,
      cache: "no-store",
      facts: 4,
      writes: [],
    });
    expect(deltaValue(storedSingle.json.data)).toEqual(datasetValue(4));
    for (const selection of [
      {},
      { reference: JSON.stringify({ mode: "previous" }) },
      {
        filterDsl: `time(PAGE) gte "${timeRange.from}" AND time(PAGE) lt "${new Date(from + 600_000).toISOString()}"`,
      },
    ] as Record<string, string>[]) {
      const served = await getSavedCards(
        ["difference-card", ordinaryCard.id],
        selection,
      );
      expect(served).toMatchObject({
        status: 200,
        cache: "no-store",
        facts: 4,
        writes: [],
      });
      expect(served.json.cards?.map((c) => c.cardId)).toEqual([
        "difference-card",
        ordinaryCard.id,
      ]);
      expect(served.json.cards?.[0]?.data).toEqual(originalDual);
      expect(served.json.cards?.[1]?.data).toEqual(baseline);
    }
    expect(
      await getSavedCards(["difference-card"], {}, "outsider"),
    ).toMatchObject({ status: 404, facts: 0, writes: [] });
    expect(record.get(dashboardId)).toEqual(original);

    // Exercise the real saved route on more disjoint fact requests than its
    // one shared permit can admit. The fixture insert is not a product save.
    const chosenSets: string[][] = [];
    for (let mask = 1; mask < 1 << allowed.length; mask++) {
      const set = allowed.filter((_, i) => mask & (1 << i));
      if (
        set.length >= 2 &&
        set.length < allowed.length &&
        set.some((s) => ["site-a1", "site-a2", "site-a3"].includes(s))
      )
        chosenSets.push(set);
    }
    const graph = mixed.cards.find((c) => c.id === "difference-card")!;
    const varied = Array.from({ length: 8 }, (_, i) => ({
      ...graph,
      id: "variant-" + i,
      queries: graph.queries.map((q, j) => ({
        ...q,
        source: { type: "sites", siteIds: chosenSets[i * 2 + j] },
      })),
    }));
    const fixed = {
      id: "legacy-site-views",
      queries: [
        {
          id: "q",
          kind: "fixed",
          source: { type: "site", siteId: "site-a1" },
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
    };
    const event = {
      id: "target-event",
      queries: [
        {
          id: "q",
          kind: "explore",
          source: team,
          context: { filterMode: "inherit", comparison: "never" },
          definition: {
            source: "event",
            grain: "event",
            eventTargets: ["custom:unobserved"],
            measures: [{ id: "events", operation: "count", entity: "event" }],
          },
        },
      ],
      transforms: [],
      visualization: {
        mode: "preset",
        presetId: "metric",
        presetVersion: 1,
        bindings: { value: [{ datasetId: "q", fieldId: "events" }] },
      },
    };
    const many = [fixed, event, ...varied];
    const storedPortfolio = privateScopedDashboardConfigSchema.parse({
      ...mixed,
      layout: {
        ...mixed.layout,
        items: many.map((c) => ({ cardId: c.id, size: "fat" })),
      },
      cards: many,
    });
    try {
      saveFixture.run(JSON.stringify(storedPortfolio), dashboardId);
      const storedBeforeRead = record.get(dashboardId);
      const ordinaryRows = await getSavedCards([fixed.id, event.id]);
      expect(ordinaryRows.json.cards?.map((c) => c.data?.status)).toEqual([
        "ok",
        "ok",
      ]);
      const ordinaryCount = ordinaryRows.facts;
      const together = await getSavedCards([fixed.id, event.id, varied[0]!.id]);
      expect(together.json.cards?.slice(0, 2)).toEqual(ordinaryRows.json.cards);
      expect(
        together.json.cards?.[0]?.data?.datasets[0]?.totals?.value,
      ).toEqual(datasetValue(2));
      expect(
        together.json.cards?.[1]?.data?.datasets[0]?.totals?.events,
      ).toEqual(datasetValue(0));
      expect(together).toMatchObject({
        status: 200,
        writes: [],
        facts: ordinaryCount + 4,
      });
      const fixedAlone = await getSavedCards([fixed.id]);
      const ids = [...varied.map((c) => c.id), fixed.id];
      const limit = await getSavedCards(ids);
      expect(limit).toMatchObject({
        status: 200,
        writes: [],
        facts: fixedAlone.facts + 24,
      });
      expect(limit.json.cards?.map((c) => c.cardId)).toEqual(ids);
      expect(
        limit.json.cards?.at(-1)?.data?.datasets[0]?.totals?.value,
      ).toEqual(datasetValue(2));
      const failed = limit.json.cards?.filter((c) =>
        c.data?.queries.some(
          (q) => q.status === "error" && q.code === "query-cost-exceeded",
        ),
      );
      expect(failed?.length).toBeGreaterThan(0);
      for (const entry of failed ?? [])
        expect(deltaValue(entry.data)).toBeUndefined();
      expect(record.get(dashboardId)).toEqual(storedBeforeRead);
    } finally {
      saveFixture.run(JSON.stringify(mixed), dashboardId);
    }
    expect(record.get(dashboardId)).toEqual(original);
    const draftIn = (config: typeof saved) =>
      config.cards.find(({ id }) => id === chart.id)!;
    const body = {
      expectedRevision: 1,
      draftCard: draftIn(differenceConfig(saved)),
      timeRange,
    };
    // A real ordinary stored card is the edit target. Previewing a dual
    // draft with its ID must neither replace that card nor persist its graph.
    expect(teamSavedCard.queries).toHaveLength(1);
    expect(teamSavedCard.transforms).toEqual([]);
    const dualDraft = {
      ...body.draftCard,
      id: teamSavedCard.id,
      title: teamSavedCard.title,
      description: teamSavedCard.description,
    };
    expect(dualDraft.queries[0]).toEqual(teamSavedCard.queries[0]);
    trace.preparedSql.length = 0;
    const authored = await preview(
      { ...body, draftCard: dualDraft },
      "member",
      teamSavedCard.id,
    );
    expect(authored).toMatchObject({
      status: 200,
      cacheControl: "no-store",
      json: {
        data: {
          cardId: teamSavedCard.id,
          status: "ok",
          queriesExecuted: 2,
          queries: [
            {
              queryId: "visit-views",
              status: "ok",
              current: { rows: [{ values: { views: datasetValue(9) } }] },
            },
            {
              queryId: "chosen-views",
              status: "ok",
              current: { rows: [{ values: { views: datasetValue(5) } }] },
            },
          ],
          referenceDatasets: [],
          transformIssues: [],
        },
      },
    });
    const authoredData = (
      authored.json as {
        data: Awaited<ReturnType<typeof readPrivateCanvasCardData>>;
      }
    ).data;
    expect(deltaValue(authoredData)).toEqual(datasetValue(4));
    expect(facts()).toHaveLength(4);
    expect(
      trace.preparedSql.some((sql) =>
        /^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(sql),
      ),
    ).toBe(false);
    expect(record.get(dashboardId)).toEqual(original);
    const reloaded = await getSavedCards([teamSavedCard.id]);
    expect(reloaded.json.data).toEqual(baseline);
    expect(reloaded).toMatchObject({
      status: 200,
      cache: "no-store",
      facts: 2,
      writes: [],
    });
    expect(record.get(dashboardId)).toEqual(original);
    // Store through the ordinary owner resource, not the fixture SQL used
    // above to build test vectors, and reload through the unchanged GETs.
    const writeSql = /^\s*UPDATE\s+"?dashboards"?\s/i;
    const saveAuthored = async (
      payload: unknown,
      actor = session("member"),
      candidateEnv = actual,
    ) => {
      trace.preparedSql.length = 0;
      const response = await handleDashboards(
        new Request(
          path + "?configVersion=3&view=data&cardId=" + teamSavedCard.id,
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
          },
        ),
        candidateEnv,
        { session: actor, dashboardId },
      );
      return {
        status: response.status,
        cache: response.headers.get("cache-control"),
        json: await response.json(),
        writes: trace.preparedSql.filter((sql) => writeSql.test(sql)),
        facts: facts().length,
      };
    };
    const payload = { expectedRevision: 1, draftCard: dualDraft };
    const restoreGrant = () => grant.run(JSON.stringify(allowed));
    expect(
      await saveAuthored({ ...payload, expectedRevision: 2 }),
    ).toMatchObject({ status: 409, writes: [], facts: 0 });
    expect(await saveAuthored({ ...payload, timeRange })).toMatchObject({
      status: 400,
      writes: [],
      facts: 0,
    });
    expect(
      await saveAuthored({
        ...payload,
        draftCard: { ...dualDraft, title: "changed" },
      }),
    ).toMatchObject({ status: 422, writes: [], facts: 0 });
    expect(await saveAuthored(payload, session("outsider"))).toMatchObject({
      status: 404,
      writes: [],
      facts: 0,
    });
    grant.run(JSON.stringify(["site-a1"]));
    try {
      expect(await saveAuthored(payload)).toMatchObject({
        status: 404,
        writes: [],
        facts: 0,
      });
    } finally {
      restoreGrant();
    }
    const role = database.prepare(
      "UPDATE users SET system_role=? WHERE id='member'",
    );
    const move = database.prepare(
      "UPDATE sites SET team_id=? WHERE id='site-a2'",
    );
    const actor = session("member");
    const transferOwnership = database.prepare(
      "UPDATE teams SET owner_user_id=? WHERE id='team-a'",
    );
    for (const change of [
      // A team owner may also retain a narrower member grant. An edit
      // authorized as owner must not commit under a different grant.
      {
        before: () => transferOwnership.run("member"),
        mutate: () => transferOwnership.run("owner"),
        after: () => transferOwnership.run("owner"),
        actor,
      },
      {
        before: () => {},
        mutate: () => grant.run(JSON.stringify(["site-a1"])),
        after: restoreGrant,
        actor,
      },
      {
        before: () => {},
        mutate: () => move.run("team-b"),
        after: () => move.run("team-a"),
        actor,
      },
      {
        before: () => role.run("admin"),
        mutate: () => role.run("user"),
        after: () => role.run("user"),
        actor: { ...actor, systemRole: "admin" as const },
      },
    ]) {
      change.before();
      let candidateChanges: number | undefined;
      const dbBinding = createSqliteD1Database(database, trace);
      const prepare = dbBinding.prepare.bind(dbBinding);
      dbBinding.prepare = (sql: string) => {
        const stmt = prepare(sql);
        if (!writeSql.test(sql)) return stmt;
        change.mutate();
        const run = stmt.run.bind(stmt);
        stmt.run = async <T>() => {
          const output = await run<T>();
          candidateChanges = output.meta.changes;
          return output;
        };
        return stmt;
      };
      const raceEnv = { ...actual, DB: dbBinding };
      try {
        expect(
          await saveAuthored(payload, change.actor, raceEnv),
        ).toMatchObject({
          status: 409,
          cache: "no-store",
          writes: [expect.stringMatching(writeSql)],
          facts: 0,
        });
        expect(candidateChanges).toBe(0);
        expect(record.get(dashboardId)).toEqual(original);
      } finally {
        change.after();
      }
    }
    const restoreOriginal = database.prepare(
      "UPDATE dashboards SET config_json=?,revision=?,updated_at=? WHERE id=?",
    );
    const originalRow = original as {
      config_json: string;
      revision: number;
      updated_at: number;
    };
    try {
      expect(await saveAuthored(payload)).toMatchObject({
        status: 200,
        cache: "no-store",
        writes: [expect.stringMatching(writeSql)],
        facts: 0,
        json: { revision: 2 },
      });
      const persisted = record.get(dashboardId) as {
        config_json: string;
        revision: number;
        config_version: number;
      };
      expect(persisted).toMatchObject({ revision: 2, config_version: 3 });
      const originalJson = JSON.parse(originalRow.config_json);
      const persistedJson = JSON.parse(persisted.config_json);
      const index = mixed.cards.findIndex((c) => c.id === teamSavedCard.id);
      expect(persistedJson).toEqual({
        ...originalJson,
        cards: originalJson.cards.map((raw: object, i: number) =>
          i === index
            ? {
                ...raw,
                queries: dualDraft.queries,
                transforms: dualDraft.transforms,
                visualization: dualDraft.visualization,
              }
            : raw,
        ),
      });
      const savedDual = await getSavedCards([teamSavedCard.id]);
      expect(savedDual).toMatchObject({
        status: 200,
        cache: "no-store",
        facts: 4,
        writes: [],
      });
      expect(deltaValue(savedDual.json.data)).toEqual(datasetValue(4));
      const storedPair = await getSavedCards([teamSavedCard.id, chart.id]);
      expect(storedPair).toMatchObject({
        status: 200,
        cache: "no-store",
        facts: 4,
        writes: [],
      });
      expect(deltaValue(storedPair.json.cards?.[0]?.data)).toEqual(
        datasetValue(4),
      );
      const alignedSibling = storedPair.json.cards?.[1]?.data;
      expect(alignedSibling?.status).toBe("ok");
      expect(
        alignedSibling?.datasets.find((d) => d.id === "aligned")?.rows[0]
          ?.values,
      ).toEqual({
        "team-views": datasetValue(9),
        "subset-views": datasetValue(5),
      });

      // The ordinary reader still treats distinct field aliases as distinct
      // read identities. Only the common Team leaf is reused in this pair.
      const aliasedPair = await getSavedCards([
        teamSavedCard.id,
        "difference-card",
      ]);
      expect(aliasedPair).toMatchObject({
        status: 200,
        cache: "no-store",
        facts: 6,
        writes: [],
      });
      expect(aliasedPair.json.cards?.map((c) => deltaValue(c.data))).toEqual([
        datasetValue(4),
        datasetValue(4),
      ]);
      expect(await saveAuthored(payload)).toMatchObject({
        status: 409,
        writes: [],
        facts: 0,
      });
      expect(record.get(dashboardId)).toEqual(persisted);
    } finally {
      restoreOriginal.run(
        originalRow.config_json,
        originalRow.revision,
        originalRow.updated_at,
        dashboardId,
      );
    }

    const equal = configForSubset({
      type: "sites",
      siteIds: ["site-a1", "site-a2", "site-a3"],
    });
    for (const [draft, delta] of [
      [body.draftCard, 4],
      [draftIn(differenceConfig(saved, "subset-views", "team-views")), -4],
      [draftIn(differenceConfig(equal)), 0],
    ] as const) {
      trace.preparedSql.length = 0;
      const response = await preview({ ...body, draftCard: draft });
      expect(response).toMatchObject({
        status: 200,
        cacheControl: "no-store",
        json: {
          data: {
            cardId: chart.id,
            status: "ok",
            queriesExecuted: 2,
            referenceDatasets: [],
            transformIssues: [],
          },
        },
      });
      const wire = response.json as {
        data: Awaited<ReturnType<typeof readPrivateCanvasCardData>>;
      };
      expect(
        wire.data.datasets.find(({ id }) => id === "difference"),
      ).toMatchObject({
        rows: [
          { key: [], values: { "views-difference": datasetValue(delta) } },
        ],
      });
      expect(wire.data).not.toHaveProperty("plannedFactStatements");
      expect(facts()).toHaveLength(4);
      expect(trace.preparedSql.some((sql) => /^UPDATE\b/i.test(sql))).toBe(
        false,
      );
      expect(record.get(dashboardId)).toEqual(original);
    }
    const outside = configForSubset({
      type: "sites",
      siteIds: ["site-a1", "site-b1"],
    });
    for (const [invalidBody, actor, id, status, code] of [
      [
        { ...body, expectedRevision: 2 },
        "member",
        chart.id,
        409,
        "dashboard_revision_conflict",
      ],
      [
        { ...body, draftCard: { ...body.draftCard, id: "different-card" } },
        "member",
        chart.id,
        400,
        "invalid_dashboard",
      ],
      [
        { ...body, internalMode: true },
        "member",
        chart.id,
        400,
        "invalid_dashboard",
      ],
      [
        {
          ...body,
          draftCard: draftIn(
            differenceConfig(saved, "team-views", "subset-views", "a + b"),
          ),
        },
        "member",
        chart.id,
        422,
        "invalid_dashboard",
      ],
      [
        { ...body, draftCard: draftIn(outside) },
        "member",
        chart.id,
        400,
        "dashboard_source_out_of_scope",
      ],
      [
        { ...body, draftCard: ordinaryCard },
        "member",
        ordinaryCard.id,
        422,
        "invalid_dashboard",
      ],
      [body, "admin", chart.id, 404, "dashboard_not_found"],
      [body, "member", "absent", 404, "dashboard_not_found"],
    ] as const) {
      trace.preparedSql.length = 0;
      const failed = await preview(invalidBody, actor, id);
      expect(failed).toMatchObject({ status, json: { error: { code } } });
      expect(failed.json).not.toHaveProperty("data");
      expect(facts()).toHaveLength(0);
      expect(trace.preparedSql.some((sql) => /^UPDATE\b/i.test(sql))).toBe(
        false,
      );
      expect(record.get(dashboardId)).toEqual(original);
    }
    // A revision that changes during real fact execution invalidates the
    // evidence before it is sent, although admitted D1 work may finish.
    trace.preparedSql.length = 0;
    const revision = database.prepare(
      "UPDATE dashboards SET revision=? WHERE id=?",
    );
    let edited = false;
    const routePrepare = actual.DB.prepare.bind(actual.DB);
    const concurrentEdit = vi
      .spyOn(actual.DB, "prepare")
      .mockImplementation((sql) => {
        if (!edited && factStatement.test(sql)) {
          edited = true;
          revision.run(2, dashboardId);
        }
        return routePrepare(sql);
      });
    try {
      const stale = await preview(body);
      expect(stale).toMatchObject({
        status: 409,
        cacheControl: "no-store",
        json: {
          error: { code: "dashboard_revision_conflict", currentRevision: 2 },
        },
      });
      expect(stale.json).not.toHaveProperty("data");
      expect(facts()).toHaveLength(4);
      expect(trace.preparedSql.some((sql) => /^UPDATE\b/i.test(sql))).toBe(
        false,
      );
    } finally {
      concurrentEdit.mockRestore();
      revision.run(1, dashboardId);
    }
    expect(record.get(dashboardId)).toEqual(original);

    // One logical request can spend 24 real statements in total. Trying to
    // spend four with two remaining must neither run nor strand those two.
    trace.preparedSql.length = 0;
    const budgeted = new Request("https://app.test/dag-proof");
    const windowAt = (offset: number) => ({
      ...timeRange,
      from: new Date(from - offset * 60_000).toISOString(),
    });
    for (let i = 0; i < 5; i++)
      expect(
        await read(saved, budgeted, { timeRange: windowAt(i) }),
      ).toMatchObject({
        ok: true,
        plannedFactStatements: 4,
      });
    expect(facts()).toHaveLength(20);
    expect(await read(configForSubset(fresh), budgeted)).toMatchObject({
      ok: true,
      plannedFactStatements: 2,
    });
    expect(facts()).toHaveLength(22);
    expect(await read(saved, budgeted, { timeRange: windowAt(5) })).toEqual({
      ok: false,
      code: "query-cost-exceeded",
    });
    expect(facts()).toHaveLength(22);
    expect(await normal(budgeted, windowAt(5))).toMatchObject({ status: "ok" });
    expect(facts()).toHaveLength(24);
    expect(await read(saved, budgeted, { timeRange: windowAt(5) })).toEqual({
      ok: false,
      code: "query-cost-exceeded",
    });
    expect(facts()).toHaveLength(24);
    expect(await read(saved, budgeted)).toMatchObject({
      ok: true,
      plannedFactStatements: 0,
    });
    expect(facts()).toHaveLength(24);

    // Reassign one site after admission but before SQLite checks the actual
    // grant. Its stale partition must not be published as an authorized zero
    // or invalidate a separately authorized, reusable sibling.
    trace.preparedSql.length = 0;
    const unavailable = new Request("https://app.test/dag-proof");
    const moveSite = database.prepare(
      "UPDATE sites SET team_id=? WHERE id='site-a4'",
    );
    const prepare = actual.DB.prepare.bind(actual.DB);
    const fault = vi.spyOn(actual.DB, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!factStatement.test(sql)) return statement;
      const bind = statement.bind.bind(statement);
      statement.bind = (...values: Parameters<typeof bind>) => {
        if (values.includes("site-a4")) moveSite.run("team-b");
        return bind(...values);
      };
      return statement;
    });
    try {
      expect(
        await read(configForSubset(fresh, "views", subset), unavailable),
      ).toEqual({
        ok: false,
        code: "not-found",
      });
      expect(facts()).toHaveLength(3);
      expect(await normal(unavailable, timeRange, zeroCard.id)).toMatchObject({
        status: "unavailable",
        queries: [{ status: "error", code: "not-found" }],
        datasets: [],
      });
      expect(facts()).toHaveLength(3);
      const alternate = {
        type: "sites",
        siteIds: ["site-a1", "site-a3"],
      } as const;
      expect(
        await read(configForSubset(alternate, "views", subset), unavailable),
      ).toMatchObject({
        ok: true,
        plannedFactStatements: 2,
        datasets: expect.arrayContaining([
          expect.objectContaining({
            id: "aligned",
            rows: [
              {
                key: [],
                values: {
                  "team-views": datasetValue(5),
                  "subset-views": datasetValue(6),
                },
              },
            ],
          }),
        ]),
      });
      expect(facts()).toHaveLength(5);
    } finally {
      fault.mockRestore();
      moveSite.run("team-a");
    }

    trace.preparedSql.length = 0;
    const abort = new AbortController();
    const cancelled = new Request("https://app.test/dag-proof", {
      signal: abort.signal,
    });
    const cancel = vi.spyOn(actual.DB, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (factStatement.test(sql)) abort.abort();
      return statement;
    });
    try {
      expect(await read(saved, cancelled)).toEqual({
        ok: false,
        code: "request-cancelled",
      });
      const cancelledDispatch = facts().length;
      expect(cancelledDispatch).toBe(1);
      expect(await read(configForSubset(fresh), cancelled)).toEqual({
        ok: false,
        code: "request-cancelled",
      });
      expect(await normal(cancelled)).toMatchObject({
        status: "unavailable",
        datasets: [],
      });
      expect(facts()).toHaveLength(cancelledDispatch);
    } finally {
      cancel.mockRestore();
    }
    expect(await read(saved)).toMatchObject({
      ok: true,
      plannedFactStatements: 4,
    });
    expect(facts()).toHaveLength(5);

    trace.preparedSql.length = 0;
    await expect(
      read(differenceConfig(saved, "absent")),
    ).resolves.toMatchObject({
      ok: false,
      issue: {
        code: "unknown_field",
        path: ["transforms", 2, "params", "outputs", 0, "variables", 0, "ref"],
      },
    });
    await expect(
      read(differenceConfig(saved, "team-views", "subset-views", "a + b")),
    ).resolves.toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape" },
    });
    expect(facts()).toHaveLength(0);

    trace.preparedSql.length = 0;
    await expect(
      read(configForSubset(subset, "missing")),
    ).resolves.toMatchObject({
      ok: false,
      issue: {
        code: "unknown_field",
        path: ["transforms", 1, "params", "rightFields", 0, "fieldId"],
      },
    });
    expect(facts()).toEqual([]);
    await expect(
      read(
        saved,
        new Request("https://app.test/dag-proof", {
          signal: AbortSignal.abort(),
        }),
      ),
    ).resolves.toEqual({ ok: false, code: "request-cancelled" });
    expect(facts()).toEqual([]);
    grant.run(JSON.stringify(allowed.filter((siteId) => siteId !== "site-a2")));
    await expect(read(differenceConfig(saved))).resolves.toEqual({
      ok: false,
      code: "capability-denied",
    });
    await expect(read()).resolves.toEqual({
      ok: false,
      code: "capability-denied",
    });
    expect(facts()).toEqual([]);

    for (let i = 0; i < 46; i++) {
      const site = "over-limit-" + i;
      addSite.run(site, site + ".test");
      allowed.push(site);
    }
    grant.run(JSON.stringify(allowed));
    await expect(read()).resolves.toEqual({
      ok: false,
      code: "query-cost-exceeded",
    });
    expect(facts()).toEqual([]);
  });

  it("previews and CAS-saves only one named scalar Views Project through the private owner route", async () => {
    const { database, env } = fixture();
    const id = "12345678-1234-4123-8123-123456789aef";
    insertReadOnlyScopedDashboard(database, id, "member", "team-a", {
      type: "team",
      teamId: "team-a",
    });
    const grant = database.prepare(
      "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
    );
    grant.run('["site-a1","site-a2"]');
    database.exec("INSERT INTO site_identities(site_id) SELECT id FROM sites");
    const source = { type: "sites", siteIds: ["site-a1", "site-a2"] };
    const add = (metric: "views" | "visitors", expectedRevision: number) =>
      call(env, "member", "PATCH", {
        id,
        query: "?configVersion=3&view=add-visit-card",
        body: { metric, expectedRevision, source, title: metric },
      });
    const views = await add("views", 1);
    expect(views.status).toBe(200);
    const cardId = String(views.json.cardId);
    const visitors = await add("visitors", 2);
    expect(visitors.status).toBe(200);
    const visitorCardId = String(visitors.json.cardId);
    const readRow = database.prepare(
      "SELECT config_json,revision,config_version FROM dashboards WHERE id=?",
    );
    const original = readRow.get(id)!;
    const originalConfig = JSON.parse(String(original.config_json));
    const rawCard = originalConfig.cards.find(
      (card: { id: string }) => card.id === cardId,
    );
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const traced = { ...env, DB: createSqliteD1Database(database, trace) };
    const facts = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql));
    const from = Date.UTC(2026, 10, 1);
    const to = from + 60000;
    const put = database.prepare(
      "INSERT INTO visits(site_pk, site_id, visit_id, session_id, visitor_id, pathname, started_at, last_activity_at, status, hostname) SELECT site_pk,site_id,?1,?1,?1,'/count',?2,?2,'complete','fixture.test' FROM site_identities WHERE site_id=?3",
    );
    put.run("a", from, "site-a1");
    put.run("b", from + 1, "site-a2");
    put.run("c", from + 2, "site-a2");
    put.run("excluded-site", from + 2, "site-b1");
    put.run("exclusive", to, "site-a2");
    const selection = {
      timeRange: {
        kind: "absolute",
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        timeZone: "UTC",
      },
      filterDsl: 'page.path eq "/not-a-counted-page"',
      reference: { mode: "previous" },
    };
    const project = {
      id: "named-project",
      as: "projected-views",
      label: "Reviewed visits",
    };
    const makePath = (view: string, target = cardId) =>
      "?configVersion=3&view=" + view + "&cardId=" + target;
    const preview = (bodyInput: unknown, user = "member", target = cardId) =>
      call(traced, user, "POST", {
        id,
        query: makePath("visit-project-preview", target),
        body: bodyInput,
      });
    const payload = { ...selection, expectedRevision: 3, project };

    for (const invalid of [
      { body: { ...payload, expectedRevision: 2 }, status: 409 },
      {
        body: { ...payload, project: { ...project, as: "views" } },
        status: 422,
      },
      {
        body: { ...payload, project: { ...project, id: "visit-views" } },
        status: 422,
      },
      { body: { ...payload, project: { ...project, label: "" } }, status: 400 },
      {
        body: {
          ...payload,
          project: { ...project, fields: ["views", "visitors"] },
        },
        status: 400,
      },
      { body: { ...payload, source }, status: 400 },
      { body: payload, status: 422, card: visitorCardId },
      { body: payload, status: 404, user: "owner" },
    ] as const) {
      const result = await preview(
        invalid.body,
        "user" in invalid ? invalid.user : undefined,
        "card" in invalid ? invalid.card : undefined,
      );
      expect(result.status, JSON.stringify({ invalid, result })).toBe(
        invalid.status,
      );
      expect(readRow.get(id)).toEqual(original);
      expect(facts()).toHaveLength(0);
    }
    // Two genuine reads are compared at the same snapshot instant so
    // real capturedAtMs metadata does not differ for unrelated wall time.
    const atSameInstant = async <T>(run: () => Promise<T>) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(to + 1_000);
      try {
        return await run();
      } finally {
        clock.mockRestore();
      }
    };
    const draft = await atSameInstant(() => preview(payload));
    expect(draft.status, JSON.stringify(draft.json)).toBe(200);
    expect(draft.json.data).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      referenceDatasets: [],
      datasets: expect.arrayContaining([
        expect.objectContaining({
          id: "named-project",
          columns: [
            expect.objectContaining({
              id: "projected-views",
              label: "Reviewed visits",
            }),
          ],
          rows: [{ key: [], values: { "projected-views": datasetValue(3) } }],
        }),
      ]),
    });
    expect(facts()).toHaveLength(2);
    expect(readRow.get(id)).toEqual(original);
    const direct = await preview({ ...payload, project: null });
    expect(direct.status).toBe(200);
    expect(
      direct.json.data.datasets.map((dataset: { id: string }) => dataset.id),
    ).toEqual(["visit-views"]);
    expect(readRow.get(id)).toEqual(original);
    trace.preparedSql.length = 0;
    const save = (expectedRevision: number) =>
      call(traced, "member", "PATCH", {
        id,
        query: makePath("visit-project"),
        body: { expectedRevision, project },
      });
    const saved = await save(3);
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.revision).toBe(4);
    expect(facts()).toHaveLength(0);
    const stored = readRow.get(id)!;
    expect(stored.revision).toBe(4);
    expect(stored.config_version).toBe(3);
    expect(JSON.parse(String(stored.config_json))).toEqual({
      ...originalConfig,
      cards: originalConfig.cards.map((card: { id: string }) =>
        card.id !== cardId
          ? card
          : {
              ...rawCard,
              transforms: [
                {
                  id: project.id,
                  kind: "project",
                  inputs: ["visit-views"],
                  params: {
                    fields: [
                      {
                        fieldId: "views",
                        as: project.as,
                        label: project.label,
                      },
                    ],
                  },
                },
              ],
              visualization: {
                ...rawCard.visualization,
                bindings: {
                  value: [{ datasetId: project.id, fieldId: project.as }],
                },
              },
            },
      ),
    });
    await expect(save(3)).resolves.toMatchObject({ status: 409 });
    await expect(save(4)).resolves.toMatchObject({ status: 400 });
    expect(readRow.get(id)).toEqual(stored);
    const refreshed = await atSameInstant(() =>
      call(traced, "member", "GET", {
        id,
        query:
          makePath("data") +
          "&timeRange=" +
          encodeURIComponent(JSON.stringify(selection.timeRange)),
      }),
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.data.datasets).toEqual(draft.json.data.datasets);
    grant.run('["site-a1"]');
    trace.preparedSql.length = 0;
    expect((await preview({ ...payload, expectedRevision: 4 })).status).toBe(
      404,
    );
    expect((await save(4)).status).toBe(404);
    expect(facts()).toHaveLength(0);
    expect(readRow.get(id)).toEqual(stored);
  });

  it("commits only the winning scoped owner edit when two editor tabs reach the same revision", async () => {
    const { database, env } = fixture();
    const id = "12345678-1234-4123-8123-123456789ae1";
    const other = "12345678-1234-4123-8123-123456789ae2";
    const team = { type: "team", teamId: "team-a" } as const;
    const source = { type: "sites", siteIds: ["site-a1", "site-a2"] } as const;
    const initial = insertReadOnlyScopedDashboard(
      database,
      id,
      "member",
      "team-a",
      team,
      ["source-card", "untouched-card"],
    );
    insertReadOnlyScopedDashboard(database, other, "member", "team-a", team);
    database
      .prepare(
        "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
      )
      .run(JSON.stringify(source.siteIds));
    const row = database.prepare("SELECT * FROM dashboards WHERE id=?");
    const before = row.get(id);
    const unrelated = row.get(other);
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const db = createSqliteD1Database(database, trace);
    const writeSql = /^UPDATE "dashboards" AS /;
    const sourceOptions = {
      id,
      query: "?configVersion=3&view=source&cardId=source-card",
      body: { expectedRevision: 1, source },
    };

    await expect(
      call({ ...env, DB: db }, "admin", "PATCH", sourceOptions),
    ).resolves.toMatchObject({
      status: 404,
      json: { error: { code: "dashboard_not_found" } },
    });
    expect(trace.preparedSql.filter((sql) => writeSql.test(sql))).toEqual([]);
    expect(row.get(id)).toEqual(before);

    // Real handlers and SQLite writes: suspend only execution of each already
    // bound UPDATE so both ordinary edits reach the database CAS on revision 1.
    function deferredWrite() {
      let signalReady!: () => void;
      let resume!: () => void;
      const ready = new Promise<void>((resolve) => {
        signalReady = resolve;
      });
      const resumeWrite = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const changes: number[] = [];
      const databaseAccess = createSqliteD1Database(database, trace);
      const prepare = databaseAccess.prepare.bind(databaseAccess);
      databaseAccess.prepare = (sql) => {
        const statement = prepare(sql);
        if (!writeSql.test(sql)) return statement;
        const execute = statement.run;
        statement.run = async <T>() => {
          signalReady();
          await resumeWrite;
          const result = await execute<T>();
          changes.push(Number(result.meta.changes));
          return result;
        };
        return statement;
      };
      return { env: { ...env, DB: databaseAccess }, ready, resume, changes };
    }

    const firstTab = deferredWrite();
    const secondTab = deferredWrite();
    const first = call(firstTab.env, "member", "PATCH", sourceOptions);
    const second = call(secondTab.env, "member", "PATCH", {
      id,
      query: "?configVersion=3&view=add-visit-card",
      body: {
        expectedRevision: 1,
        source,
        metric: "views",
        title: "Second tab card",
      },
    });
    try {
      expect(
        await Promise.race([
          Promise.all([firstTab.ready, secondTab.ready]).then(
            () => "both at CAS",
          ),
          first.then(({ status, json }) => ({ early: "source", status, json })),
          second.then(({ status, json }) => ({ early: "add", status, json })),
        ]),
      ).toBe("both at CAS");
      expect(row.get(id)).toEqual(before);
      expect(firstTab.changes).toEqual([]);
      expect(secondTab.changes).toEqual([]);

      firstTab.resume();
      await expect(first).resolves.toEqual({
        status: 200,
        json: {
          revision: 2,
          requestId: expect.any(String),
          timestamp: expect.any(String),
        },
      });
      const winner = row.get(id);
      expect(winner).toEqual({
        ...before,
        revision: 2,
        updated_at: winner?.updated_at,
        config_json: JSON.stringify({
          ...initial,
          cards: initial.cards.map((card) =>
            card.id === "source-card"
              ? {
                  ...card,
                  queries: card.queries.map((query) => ({ ...query, source })),
                }
              : card,
          ),
        }),
      });

      secondTab.resume();
      await expect(second).resolves.toEqual({
        status: 409,
        json: {
          ok: false,
          error: {
            code: "dashboard_revision_conflict",
            message: "dashboard_revision_conflict",
          },
          requestId: expect.any(String),
          timestamp: expect.any(String),
        },
      });
      expect(firstTab.changes).toEqual([1]);
      expect(secondTab.changes).toEqual([0]);
      expect(
        trace.preparedSql.filter((sql) => writeSql.test(sql)),
      ).toHaveLength(2);
      expect(
        trace.preparedSql.filter((sql) => factStatement.test(sql)),
      ).toEqual([]);
      expect(row.get(id)).toEqual(winner);
      expect(row.get(other)).toEqual(unrelated);
    } finally {
      firstTab.resume();
      secondTab.resume();
      await Promise.allSettled([first, second]);
    }
  });

  it("keeps the scoped Visits PATCH selector out of portable V1 and V2 updates", async () => {
    const { database, env } = fixture();
    const config = dashboardConfigSchema.parse(configFor("site-a1"));
    const insert = database.prepare(
      "INSERT INTO dashboards(id,owner_user_id,name,config_json,config_version) VALUES (?,'owner','Original',?,?)",
    );
    const record = database.prepare(
      "SELECT name, config_json, config_version, revision FROM dashboards WHERE id=?",
    );
    for (const version of [1, 2] as const) {
      const id = "00000000-0000-4000-8000-00000000012" + version;
      insert.run(
        id,
        JSON.stringify(
          version === 1 ? config : migrateDashboardConfigV1(config),
        ),
        version,
      );
      const before = record.get(id)!;
      const body = { name: "Renamed normally", expectedRevision: 1 };
      for (const view of [
        "?configVersion=3&view=add-visit-card",
        "?configVersion=3&view=convert-source&view=add-visit-card",
        "?configVersion=3&view=data&cardId=card",
        "?configVersion=2&configVersion=3&view=data&cardId=card",
      ]) {
        const denied = await call(env, "owner", "PATCH", {
          id,
          query: view,
          body,
        });
        expect(denied.status, JSON.stringify(denied.json)).toBe(422);
        expect(denied.json.error?.code).toBe("invalid_dashboard");
        expect(record.get(id)).toEqual(before);
      }
      const ordinary = await call(env, "owner", "PATCH", { id, body });
      expect(ordinary.status, JSON.stringify(ordinary.json)).toBe(200);
      expect(record.get(id)).toEqual({
        ...before,
        name: body.name,
        revision: 2,
      });
    }
  });

  it("authors a site-local Visitors sum without treating visits or cross-site IDs as the answer", async () => {
    const { database, env } = fixture();
    const id = "12345678-1234-4123-8123-123456789aee";
    insertReadOnlyScopedDashboard(database, id, "member", "team-a", {
      type: "team",
      teamId: "team-a",
    });
    const grant = database.prepare(
      "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
    );
    grant.run('["site-a1","site-a2"]');
    database.exec("INSERT INTO site_identities(site_id) SELECT id FROM sites");
    const from = Date.UTC(2026, 10, 1);
    const to = from + 60_000;
    const put = database.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,?1,?1,?2,'/counted',?3,?3,'complete','fixture.test' FROM site_identities WHERE site_id=?4",
    );
    for (const [visit, visitor, time, site] of [
      ["one", "shared", from, "site-a1"],
      ["two", "shared", from + 2, "site-a1"],
      ["three", "shared", from + 3, "site-a2"],
      ["four", "shared", from + 4, "site-a2"],
      ["five", "other", from + 5, "site-a2"],
      ["foreign", "blocked", from + 2, "site-b1"],
      ["outside", "too-late", to, "site-a2"],
    ] as const)
      put.run(visit, visitor, time, site);
    const oracle = database
      .prepare(
        `WITH eligible AS (
         SELECT site_id, visitor_id FROM visits
         WHERE site_id IN ('site-a1', 'site-a2')
           AND started_at >= ? AND started_at < ?
       ), per_site AS (
         SELECT site_id, COUNT(DISTINCT visitor_id) AS local_uv
         FROM eligible GROUP BY site_id
       )
       SELECT COUNT(*) AS views, COUNT(DISTINCT visitor_id) AS union_uv,
              (SELECT SUM(local_uv) FROM per_site) AS scoped_uv
       FROM eligible`,
      )
      .get(from, to);
    expect(oracle).toEqual({ views: 5, union_uv: 2, scoped_uv: 3 });

    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const traced = { ...env, DB: createSqliteD1Database(database, trace) };
    const facts = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql));
    const source = { type: "sites", siteIds: ["site-a1", "site-a2"] };
    const add = (metric: string) =>
      call(traced, "member", "PATCH", {
        id,
        query: "?configVersion=3&view=add-visit-card",
        body: { expectedRevision: 1, title: "Visitor tally", source, metric },
      });
    expect(await add("sessions")).toMatchObject({
      status: 400,
      json: { error: { code: "invalid_dashboard" } },
    });
    const inserted = await add("visitors");
    expect(inserted.status, JSON.stringify(inserted.json)).toBe(200);
    const cardId = String(inserted.json.cardId);
    expect(inserted.json.revision).toBe(2);
    expect(facts()).toHaveLength(0);
    const detail = await call(traced, "member", "GET", {
      id,
      query: "?configVersion=3",
    });
    expect(detail.status).toBe(200);
    expect(detail.json.dashboard.config.cards.at(-1)).toMatchObject({
      id: cardId,
      title: "Visitor tally",
      queries: [
        {
          id: "visit-visitors",
          source,
          context: { filterMode: "independent", comparison: "never" },
          definition: {
            source: "visit",
            measures: [
              { operation: "metric", id: "visitors", metric: "visitors" },
            ],
          },
        },
      ],
      visualization: {
        bindings: {
          value: [{ datasetId: "visit-visitors", fieldId: "visitors" }],
        },
      },
    });
    const query =
      "?" +
      new URLSearchParams({
        configVersion: "3",
        view: "data",
        cardId,
        timeRange: JSON.stringify({
          kind: "absolute",
          from: new Date(from).toISOString(),
          to: new Date(to).toISOString(),
          timeZone: "UTC",
        }),
        filterDsl: 'page.path eq "/would-hide-all"',
        reference: JSON.stringify({ mode: "previous" }),
      });
    const getCard = () => call(traced, "member", "GET", { id, query });
    const out = await getCard();
    expect(out.status, JSON.stringify(out.json)).toBe(200);
    expect(out.json.data).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      referenceDatasets: [],
      datasets: [
        {
          id: "visit-visitors",
          columns: [
            {
              id: "visitors",
              additivity: "non-additive",
              semanticType: "site-local-distinct-visitor-count-sum",
            },
          ],
          metadata: {
            factSource: "visit",
            precision: "exact",
            provenance: "raw",
          },
          rows: [{ key: [], values: { visitors: datasetValue(3) } }],
        },
      ],
    });
    expect(facts()).toHaveLength(2);
    grant.run('["site-a1"]');
    trace.preparedSql.length = 0;
    expect((await getCard()).status).toBe(404);
    expect(facts()).toHaveLength(0);
  });

  it("authors one exact independent scoped Visits card in a private owner V3 write", async () => {
    const { database, env } = fixture();
    const id = "12345678-1234-4123-8123-123456789ade";
    const oldId = "read-only-card";
    insertReadOnlyScopedDashboard(database, id, "member", "team-a", {
      type: "team",
      teamId: "team-a",
    });
    const legacyId = "12345678-1234-4123-8123-123456789adf";
    database
      .prepare(
        `INSERT INTO dashboards(
      id,owner_user_id,team_id,visibility,name,config_json,config_version,revision
    ) VALUES(?,'member','team-a','private','Historic V1',?,?,4)`,
      )
      .run(
        legacyId,
        JSON.stringify(configFor("site-a1")),
        DASHBOARD_CONFIG_VERSION,
      );
    const row = database.prepare(
      "SELECT config_json,config_version,revision FROM dashboards WHERE id=?",
    );
    const legacyRecord = row.get(legacyId);
    const original = row.get(id)!;
    const before = JSON.parse(String(original.config_json));
    const grant = database.prepare(`UPDATE team_members SET site_ids_json=?
      WHERE team_id='team-a' AND user_id='member'`);
    grant.run('["site-a1","site-a2"]');
    database.exec("INSERT INTO site_identities(site_id) SELECT id FROM sites");
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const traced = { ...env, DB: createSqliteD1Database(database, trace) };
    const facts = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql));
    const query = "?configVersion=3&view=add-visit-card";
    const body = {
      expectedRevision: 1,
      title: "  Combined Visits  ",
      source: { type: "sites", siteIds: ["site-a2", "site-a1"] },
    };
    const add = (
      bodyInput: unknown = body,
      user = "member",
      search = query,
      target = id,
    ) =>
      call(traced, user, "PATCH", {
        id: target,
        query: search,
        body: bodyInput,
      });
    for (const [input, user, search, target, status, error] of [
      [body, "limited", query, id, 404, "dashboard_not_found"],
      [
        body,
        "member",
        "?configVersion=2&view=add-visit-card",
        id,
        422,
        "invalid_dashboard",
      ],
      [body, "member", query, legacyId, 422, "invalid_dashboard"],
      [
        body,
        "member",
        query + "&cardId=" + oldId,
        id,
        400,
        "invalid_dashboard",
      ],
      [
        { ...body, scopePreference: "visitor" },
        "member",
        query,
        id,
        400,
        "invalid_dashboard",
      ],
      [
        { ...body, source: { type: "site", siteId: "site-a1" } },
        "member",
        query,
        id,
        400,
        "invalid_dashboard",
      ],
      [
        { ...body, source: { type: "sites", siteIds: ["site-a1", "site-a1"] } },
        "member",
        query,
        id,
        400,
        "invalid_dashboard",
      ],
      [
        { ...body, source: { type: "sites", siteIds: ["site-a1", "site-b1"] } },
        "member",
        query,
        id,
        400,
        "dashboard_source_out_of_scope",
      ],
      [
        { ...body, source: { type: "team", teamId: "team-b" } },
        "member",
        query,
        id,
        400,
        "dashboard_source_out_of_scope",
      ],
      [
        { ...body, expectedRevision: 47 },
        "member",
        query,
        id,
        409,
        "dashboard_revision_conflict",
      ],
    ] as const) {
      trace.preparedSql.length = 0;
      const r = await add(input, user, search, target);
      expect(
        r.status,
        JSON.stringify({ search, target, input, payload: r.json }),
      ).toBe(status);
      expect(r.json.error?.code).toBe(error);
      expect(facts()).toHaveLength(0);
      expect(row.get(id)).toEqual(original);
      expect(row.get(legacyId)).toEqual(legacyRecord);
    }
    trace.preparedSql.length = 0;
    const saved = await add();
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.revision).toBe(2);
    expect(facts()).toHaveLength(0);
    const cardId = String(saved.json.cardId);
    expect(cardId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(cardId).not.toBe(oldId);
    const { config_json, config_version, revision } = row.get(id)!;
    expect([config_version, revision]).toEqual([3, 2]);
    const raw = JSON.parse(String(config_json));
    const card = raw.cards.at(-1);
    expect(card).toMatchObject({
      id: cardId,
      title: "Combined Visits",
      transforms: [],
      queries: [
        {
          id: "visit-views",
          kind: "explore",
          source: { type: "sites", siteIds: ["site-a1", "site-a2"] },
          context: {
            filterMode: "independent",
            filterDsl: "",
            scopePreference: "auto",
            comparison: "never",
          },
          definition: {
            source: "visit",
            dimensions: [],
            measures: [{ id: "views", operation: "metric", metric: "views" }],
          },
        },
      ],
      visualization: {
        mode: "preset",
        presetId: "metric",
        bindings: { value: [{ datasetId: "visit-views", fieldId: "views" }] },
      },
    });
    expect(raw).toEqual({
      ...before,
      cards: [...before.cards, card],
      layout: {
        ...before.layout,
        items: [...before.layout.items, { cardId, size: "cube" }],
      },
    });
    expect(row.get(legacyId)).toEqual(legacyRecord);
    await expect(add()).resolves.toMatchObject({
      status: 409,
      json: { error: { code: "dashboard_revision_conflict" } },
    });
    expect(row.get(id)?.revision).toBe(2);

    const start = Date.UTC(2026, 10, 1);
    const end = start + 60_000;
    const put =
      database.prepare(`INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,
      pathname,started_at,last_activity_at,status,hostname)
      SELECT site_pk,site_id,?1,?1,?1,'/counted',?2,?2,'complete','fixture.test'
      FROM site_identities WHERE site_id=?3`);
    for (const [site, n] of [
      ["site-a1", 2],
      ["site-a2", 3],
      ["site-b1", 7],
    ] as const)
      for (let i = 0; i < n; i++) put.run(site + "-" + i, start + i, site);
    put.run("outside", end, "site-a1");
    const readCard = async () =>
      call(traced, "member", "GET", {
        id,
        query:
          "?" +
          new URLSearchParams({
            configVersion: "3",
            view: "data",
            cardId,
            timeRange: JSON.stringify({
              kind: "absolute",
              from: new Date(start).toISOString(),
              to: new Date(end).toISOString(),
              timeZone: "UTC",
            }),
            filterDsl: 'page.path eq "/would-hide-all"',
            reference: JSON.stringify({ mode: "previous" }),
          }),
      });
    trace.preparedSql.length = 0;
    const read = await readCard();
    expect(read.status, JSON.stringify(read.json)).toBe(200);
    expect(read.json.data).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      referenceDatasets: [],
      datasets: [
        {
          id: "visit-views",
          metadata: {
            factSource: "visit",
            provenance: "raw",
            precision: "exact",
            completeness: "complete",
            window: { fromMs: start, toMs: end, timeZone: "UTC" },
          },
          rows: [{ values: { views: datasetValue(5) } }],
        },
      ],
    });
    expect(facts()).toHaveLength(2);
    expect(
      (await call(traced, "member", "GET", { id, query: "?configVersion=3" }))
        .json.dashboard.config,
    ).toMatchObject({
      version: 3,
      cards: [{ id: oldId }, { id: cardId, title: "Combined Visits" }],
    });
    grant.run('["site-a1"]');
    trace.preparedSql.length = 0;
    expect((await readCard()).status).toBe(404);
    expect(facts()).toHaveLength(0);
    expect(row.get(id)?.revision).toBe(2);

    const cappedId = "12345678-1234-4123-8123-123456789ae1";
    insertReadOnlyScopedDashboard(
      database,
      cappedId,
      "member",
      "team-a",
      { type: "team", teamId: "team-a" },
      Array.from({ length: DASHBOARD_LIMITS.cards }, (_, i) => "already-" + i),
    );
    const cappedBefore = row.get(cappedId);
    trace.preparedSql.length = 0;
    await expect(
      add(
        {
          expectedRevision: 1,
          title: "Above cap",
          source: { type: "team", teamId: "team-a" },
        },
        "member",
        query,
        cappedId,
      ),
    ).resolves.toMatchObject({
      status: 413,
      json: { error: { code: "dashboard_too_large" } },
    });
    expect(row.get(cappedId)).toEqual(cappedBefore);
    expect(facts()).toHaveLength(0);

    // A readable team can resolve to an empty restricted grant; that is
    // no evidence, not a measured zero across sites the reader cannot see.
    const teamId = "12345678-1234-4123-8123-123456789ae0";
    insertReadOnlyScopedDashboard(database, teamId, "member", "team-a", {
      type: "team",
      teamId: "team-a",
    });
    grant.run("[]");
    const teamSaved = await add(
      {
        expectedRevision: 1,
        title: "",
        source: { type: "team", teamId: "team-a" },
      },
      "member",
      query,
      teamId,
    );
    expect(teamSaved.status).toBe(200);
    const teamCard = String(teamSaved.json.cardId);
    trace.preparedSql.length = 0;
    const empty = await call(traced, "member", "GET", {
      id: teamId,
      query: "?configVersion=3&view=data&cardId=" + teamCard,
    });
    expect(empty.status).toBe(200);
    expect(empty.json.data.datasets).toMatchObject([{ rows: [] }]);
    expect(facts()).toHaveLength(0);
  });

  it("saves only a private V3 source with revision and format CAS, then serves the authoritative data", async () => {
    const { database, env } = fixture();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const DB = createSqliteD1Database(database, trace);
    const instrumented = { ...env, DB };
    const id = "12345678-1234-4123-8123-123456789ac2";
    const cardId = "read-only-card";
    const useScope = database.prepare(
      "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
    );
    useScope.run('["site-a1","site-a2","site-a3"]');
    database.exec(
      "INSERT INTO sites (id,team_id,name,domain) VALUES ('site-a3','team-a','A3','a3.test');" +
        "INSERT INTO site_identities(site_id) VALUES ('site-a1'), ('site-a2'), ('site-a3'), ('site-b1');",
    );
    const typed = persistedScopedConfig({ type: "team", teamId: "team-a" }, [
      cardId,
      "untouched-card",
    ]);
    const raw = {
      version: 3,
      defaults: { range: { preset: "7d" } },
      layout: { baseColumns: 6, items: typed.layout.items },
      cards: typed.cards.map(
        ({ id, queries, transforms, visualization }, i) => ({
          id,
          queries: queries.map((query) => ({
            ...query,
            ...(i === 1 ? { source: { type: "site", siteId: "site-a1" } } : {}),
          })),
          transforms,
          visualization,
        }),
      ),
    };
    database
      .prepare(
        "INSERT INTO dashboards (id,owner_user_id,team_id,visibility,name,description,config_json,config_version,revision) VALUES (?,'member','team-a','private','Fixed name','Fixed description',?,3,1)",
      )
      .run(id, JSON.stringify(raw));
    const stored = () =>
      database
        .prepare(
          "SELECT name,description,visibility,config_json,config_version,revision FROM dashboards WHERE id=?",
        )
        .get(id);
    const before = stored();

    const now = Date.now();
    const visit = database.prepare(
      "INSERT INTO visits (site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,?1,?1,?1,'/saved',?2,?2,'complete','fixture.test' FROM site_identities WHERE site_id=?3",
    );
    visit.run("a1-now", now - 2000, "site-a1");
    visit.run("a2-now", now - 3000, "site-a2");
    visit.run("a3-now", now - 4000, "site-a3");
    visit.run("a2-prior", now - 15000, "site-a2");
    visit.run("foreign-now", now - 1000, "site-b1");
    const selection = {
      timeRange: {
        kind: "absolute",
        from: new Date(now - 10000).toISOString(),
        to: new Date(now).toISOString(),
        timeZone: "UTC",
      },
      reference: { mode: "previous" },
    } as const;
    const values = (value: number) => ({
      rows: [{ values: { views: { kind: "value", value } } }],
    });
    const updatePath = "?configVersion=3&view=source&cardId=" + cardId;
    const source = {
      type: "sites",
      siteIds: ["site-a2", "site-a1"],
    } satisfies DataSource;
    const valid = { source, expectedRevision: 1 };
    const save = (
      body: unknown,
      {
        user = "member",
        query = updatePath,
        target = id,
        selectedEnv = instrumented,
      } = {},
    ) => call(selectedEnv, user, "PATCH", { id: target, query, body });
    const transport = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (path, init) =>
        handleDashboards(
          new Request(new URL(String(path), "https://app.test"), init),
          instrumented,
          { dashboardId: id, session: session("member") },
        ),
      );
    try {
      await expect(
        readPrivateScopedCanvasCardBatch(id, [cardId], selection),
      ).resolves.toMatchObject([
        { data: { queries: [{ current: values(3), reference: values(1) }] } },
      ]);
      await expect(
        previewPrivateCanvasCardSource(
          id,
          cardId,
          { type: "site", siteId: "site-a2" },
          selection,
        ),
      ).resolves.toMatchObject({
        queries: [{ current: values(1), reference: values(1) }],
      });
      expect(stored()).toEqual(before);

      trace.preparedSql.length = 0;
      for (const body of [
        { ...valid, config: typed },
        { ...valid, visibility: "team" },
        { ...valid, draftCard: typed.cards[0] },
        { ...valid, expectedRevision: "1" },
        { ...valid, source: { type: "team", teamId: "team-a" } },
        { ...valid, source: { type: "site", siteId: "site-a2" } },
      ])
        expect((await save(body)).status).toBe(400);
      expect((await save(valid, { user: "owner" })).status).toBe(404);
      const denied = await save({
        ...valid,
        source: { type: "team", teamId: "team-b" },
      });
      expect(denied.status).toBe(400);
      expect(denied.json).toMatchObject({
        error: { code: "dashboard_source_out_of_scope" },
      });
      expect(
        (
          await save(valid, {
            query: "?configVersion=2&view=source&cardId=" + cardId,
          })
        ).status,
      ).toBe(422);
      expect((await save(valid, { query: "?configVersion=3" })).status).toBe(
        422,
      );
      expect(stored()).toEqual(before);
      expect(
        trace.preparedSql.some(
          (sql) => factStatement.test(sql) || /^UPDATE\b/i.test(sql),
        ),
      ).toBe(false);

      const saved = await savePrivateCanvasCardSource(id, cardId, valid);
      expect(saved).toEqual({ revision: 2 });
      const [path, init] = transport.mock.calls.at(-1)!;
      expect(new URL(String(path), "https://app.test").search).toBe(updatePath);
      expect(init).toMatchObject({ method: "PATCH", cache: "no-store" });
      const actual = stored();
      const canonical = {
        type: "sites",
        siteIds: ["site-a1", "site-a2"],
      } satisfies DataSource;
      const changed = structuredClone(raw);
      changed.cards[0]!.queries[0]!.source = canonical;
      expect(actual).toEqual({
        ...before,
        revision: 2,
        config_json: JSON.stringify(changed),
      });
      expect(
        trace.preparedSql.filter((sql) => /^UPDATE\b/i.test(sql)),
      ).toHaveLength(1);
      expect(trace.preparedSql.some((sql) => factStatement.test(sql))).toBe(
        false,
      );
      await expect(getPrivateScopedCanvasDashboard(id)).resolves.toMatchObject({
        dashboard: {
          configVersion: 3,
          storedConfigVersion: 3,
          revision: 2,
          canEdit: false,
          config: {
            cards: [
              { queries: [{ source: canonical }] },
              { id: "untouched-card" },
            ],
          },
        },
      });
      await expect(
        readPrivateScopedCanvasCardBatch(id, [cardId], selection),
      ).resolves.toMatchObject([
        { data: { queries: [{ current: values(2), reference: values(1) }] } },
      ]);

      const stale = await save({
        expectedRevision: 1,
        source: { type: "team", teamId: "team-a" },
      });
      expect(stale.status).toBe(409);
      expect(stale.json).toMatchObject({
        error: { code: "dashboard_revision_conflict", currentRevision: 2 },
      });
      expect((await save(valid)).status).toBe(409);
      expect(stored()).toEqual(actual);

      const switchRevision = database.prepare(
        "UPDATE dashboards SET revision=? WHERE id=?",
      );
      const raceDb = (onUpdate: () => void) =>
        new Proxy(DB, {
          get(target, key, receiver) {
            if (key !== "prepare") return Reflect.get(target, key, receiver);
            return (sql: string) => {
              if (/^UPDATE\b/i.test(sql)) onUpdate();
              return target.prepare(sql);
            };
          },
        });
      const racedRevision = await save(
        { expectedRevision: 2, source: { type: "team", teamId: "team-a" } },
        {
          selectedEnv: {
            ...instrumented,
            DB: raceDb(() => switchRevision.run(3, id)),
          },
        },
      );
      expect(racedRevision.status).toBe(409);
      expect(racedRevision.json.error).not.toHaveProperty("currentRevision");
      expect(stored()).toEqual({ ...actual, revision: 3 });
      switchRevision.run(2, id);

      // An independent format change after the read must also defeat the
      // mutation's CAS even when the revision number remains the same.
      const switchFormat = database.prepare(
        "UPDATE dashboards SET config_version=? WHERE id=?",
      );
      const race = await save(
        { expectedRevision: 2, source: { type: "team", teamId: "team-a" } },
        {
          selectedEnv: {
            ...instrumented,
            DB: raceDb(() => switchFormat.run(2, id)),
          },
        },
      );
      expect(race.status).toBe(409);
      expect(race.json.error).not.toHaveProperty("currentRevision");
      expect(stored()).toEqual({ ...actual, config_version: 2 });
      switchFormat.run(3, id);

      useScope.run('["site-a1"]');
      trace.preparedSql.length = 0;
      const revoked = await save({
        expectedRevision: 2,
        source: { type: "site", siteId: "site-a1" },
      });
      expect(revoked.status).toBe(404);
      expect(JSON.stringify(revoked.json)).not.toContain("site-a2");
      expect(
        trace.preparedSql.some(
          (sql) => factStatement.test(sql) || /^UPDATE\b/i.test(sql),
        ),
      ).toBe(false);
      expect(stored()).toEqual(actual);
    } finally {
      transport.mockRestore();
    }
  });

  it("explicitly converts one owned private portable Visit metric without rewriting other stored fields", async () => {
    const { database, env } = fixture();
    const id = "12345678-1234-4123-8123-123456789ac8";
    const cardId = "visit-scalar";
    const asTeam = { type: "team", teamId: "team-a" } as const;
    const nextSource = {
      type: "sites",
      siteIds: ["site-a1", "site-a2"],
    } as const;
    const scoped = persistedScopedConfig(asTeam, [cardId]);
    const [card] = scoped.cards;
    const raw = {
      version: 2,
      defaults: {},
      layout: scoped.layout,
      cards: [
        {
          id: cardId,
          queries: card!.queries.map((q) => ({
            ...q,
            source: { type: "site", siteId: "site-a1" },
          })),
          transforms: [],
          visualization: card!.visualization,
        },
      ],
    };
    const insert = database.prepare(
      "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,'member','team-a','private','My original',?,2,1)",
    );
    insert.run(id, JSON.stringify(raw));
    const get = () =>
      database
        .prepare(
          "SELECT name,revision,config_version,config_json FROM dashboards WHERE id=?",
        )
        .get(id);
    const before = get();
    const path = "?configVersion=3&view=convert-source&cardId=" + cardId;
    const valid = { source: asTeam, expectedRevision: 1 };
    const write = (
      body: unknown,
      actor = "member",
      query = path,
      context = env,
    ) => call(context, actor, "PATCH", { id, query, body });
    for (const source of [
      { type: "site", siteId: "site-a1" },
      { type: "team", teamId: "team-b" },
      { type: "sites", siteIds: ["site-a1", "site-b1"] },
    ]) {
      expect((await write({ ...valid, source })).status).toBe(400);
    }
    expect((await write({ ...valid, config: raw })).status).toBe(400);
    expect((await write(valid, "admin")).status).toBe(404);
    expect((await write(valid, "member", path + "&view=source")).status).toBe(
      422,
    );
    expect((await write({ ...valid, expectedRevision: 2 })).status).toBe(409);
    expect(
      (
        await write(
          valid,
          "member",
          path.replace("configVersion=3", "configVersion=2"),
        )
      ).status,
    ).toBe(422);
    database
      .prepare(
        "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
      )
      .run('["site-a2"]');
    expect((await write(valid)).status).toBe(404);
    database
      .prepare(
        "UPDATE team_members SET site_ids_json='[]' WHERE team_id='team-a' AND user_id='member'",
      )
      .run();
    expect(get()).toEqual(before);
    const setConfig = database.prepare(
      "UPDATE dashboards SET config_json=? WHERE id=?",
    );
    const other = { ...raw.cards[0]!, id: "different-card" };
    for (const invalid of [
      {
        ...raw,
        cards: [...raw.cards, other],
        layout: {
          ...raw.layout,
          items: [...raw.layout.items, { cardId: other.id, size: "cube" }],
        },
      },
      { ...raw, defaults: { filterDsl: "path==/not-silently-reinterpreted" } },
      {
        ...raw,
        cards: raw.cards.map((c) => ({
          ...c,
          visualization: { ...c.visualization, presetId: "table" },
        })),
      },
    ]) {
      setConfig.run(JSON.stringify(invalid), id);
      expect((await write(valid)).status).toBe(400);
      expect(get()?.config_json).toBe(JSON.stringify(invalid));
    }
    setConfig.run(JSON.stringify(raw), id);
    const racing = {
      ...env,
      DB: {
        ...env.DB,
        prepare(sql: string) {
          if (/^UPDATE\b/i.test(sql))
            database
              .prepare("UPDATE dashboards SET revision=2 WHERE id=?")
              .run(id);
          return env.DB.prepare(sql);
        },
      } as typeof env.DB,
    };
    expect((await write(valid, "member", path, racing)).status).toBe(409);
    expect(get()).toEqual({ ...before, revision: 2 });
    const transport = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (path, init) =>
        handleDashboards(
          new Request(new URL(String(path), "https://app.test"), init),
          env,
          { session: session("member"), dashboardId: id },
        ),
      );
    try {
      await expect(
        savePrivateCanvasCardSource(
          id,
          cardId,
          {
            expectedRevision: 2,
            source: { type: "sites", siteIds: ["site-a2", "site-a1"] },
          },
          "convert",
        ),
      ).resolves.toEqual({ revision: 3 });
      expect(get()).toEqual({
        name: "My original",
        revision: 3,
        config_version: 3,
        config_json: JSON.stringify({
          ...raw,
          version: 3,
          cards: raw.cards.map((c) => ({
            ...c,
            queries: c.queries.map((q) => ({ ...q, source: nextSource })),
          })),
        }),
      });
      await expect(getPrivateScopedCanvasDashboard(id)).resolves.toMatchObject({
        dashboard: {
          id,
          storedConfigVersion: 3,
          revision: 3,
          config: {
            cards: [{ id: cardId, queries: [{ source: nextSource }] }],
          },
        },
      });
      expect((await write(valid)).status).toBe(422);
      expect((await call(env, "member", "GET", { id })).status).toBe(422);
    } finally {
      transport.mockRestore();
    }
  });

  it.each([
    ["sessions", "site-local-distinct-session-count-sum", 4],
    ["visitors", "site-local-distinct-visitor-count-sum", 3],
  ] as const)(
    "reads exact private %s across disjoint site identities, not across time",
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
      const initial = persistedScopedConfig(
        { type: "team", teamId: "team-a" },
        [cardId],
      );
      const [initialCard] = initial.cards;
      const [initialQuery] = initialCard!.queries;
      const definition = {
        source: "visit",
        measures: [{ id: "views", operation: "metric", metric }],
      };
      const v2 = {
        ...initial,
        version: 2,
        cards: [
          {
            ...initialCard,
            queries: [
              {
                ...initialQuery,
                source: { type: "site", siteId: "site-a1" },
                definition,
              },
            ],
          },
        ],
      };
      const storedId = "12345678-1234-4123-8123-123456789ae4";
      const addDashboard = database.prepare(
        "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES (?,'member','team-a','private','Identity',?,?,1)",
      );
      addDashboard.run(storedId, JSON.stringify(v2), 2);
      expect(
        (
          await call(traced, "member", "PATCH", {
            id: storedId,
            query: "?configVersion=3&view=convert-source&cardId=" + cardId,
            body: {
              expectedRevision: 1,
              source: { type: "team", teamId: "team-a" },
            },
          })
        ).status,
      ).toBe(200);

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
              configVersion: "3",
              view: "data",
              cardId,
              timeRange: JSON.stringify(updateTime(from, to)),
              ...(compare
                ? { reference: JSON.stringify({ mode: "previous" }) }
                : {}),
            }),
        });
      const dataset = (value: number, scoped = true) =>
        expect.objectContaining({
          rows: [{ key: [], values: { views: { kind: "value", value } } }],
          columns: [
            expect.objectContaining({
              id: "views",
              aggregation: metric,
              unit: null,
              additivity: "non-additive",
              semanticType: scoped ? semanticType : null,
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

      const change = (source: DataSource, expectedRevision: number) =>
        call(traced, "member", "PATCH", {
          id: storedId,
          query: "?configVersion=3&view=source&cardId=" + cardId,
          body: { expectedRevision, source },
        });
      const explicit = Array.from(
        { length: 49 },
        (_, i) => "site-a" + (i + 1),
      ).concat("site-a99");
      expect(
        (await change({ type: "sites", siteIds: explicit }, 2)).status,
      ).toBe(200);
      trace.preparedSql.length = 0;
      expect((await read(-10000, 0)).json.data.datasets).toEqual([
        dataset(teamValue),
      ]);
      expect(
        trace.preparedSql.filter((sql) => factStatement.test(sql)),
      ).toHaveLength(2);
      expect(
        (await change({ type: "sites", siteIds: ["site-a1", "site-a2"] }, 3))
          .status,
      ).toBe(200);
      expect((await read(-10000, 0)).json.data.datasets).toEqual([dataset(2)]);
      expect((await read(-30000, -20000)).json.data.datasets).toEqual([
        dataset(0),
      ]);
      expect(
        (await change({ type: "site", siteId: "site-a1" }, 4)).status,
      ).toBe(400);
      const singleSite = await call(traced, "member", "POST", {
        id: storedId,
        query: "?configVersion=3&view=source-preview&cardId=" + cardId,
        body: {
          source: { type: "site", siteId: "site-a1" },
          timeRange: updateTime(-10000, 0),
        },
      });
      expect(singleSite.json.data.datasets).toEqual([dataset(1, false)]);
      const invalid = {
        ...v2,
        version: 3,
        cards: [
          {
            ...v2.cards[0],
            queries: [
              {
                ...v2.cards[0]!.queries[0],
                source: { type: "team", teamId: "team-a" },
                definition: {
                  ...definition,
                  interval: "day",
                  dimensions: [
                    {
                      id: "daily",
                      field: { kind: "visit", field: "visitedAt" },
                    },
                  ],
                },
              },
            ],
          },
        ],
      };
      expect(
        privateScopedDashboardConfigSchema.safeParse(invalid).success,
      ).toBe(false);
    },
  );

  it("ranks private Visit views by stable site ID across the D1 shard and page boundaries", async () => {
    const { database, env } = fixture();
    const addSite = database.prepare(
      "INSERT INTO sites(id,team_id,name,domain) VALUES (?,'team-a','Same name',?)",
    );
    const siteIds = Array.from({ length: 102 }, (_, i) => "site-a" + (i + 1));
    for (const id of siteIds.slice(2)) addSite.run(id, id + ".test");
    database.exec(
      "UPDATE sites SET name='Same name' WHERE team_id='team-a'; INSERT INTO site_identities(site_id) SELECT id FROM sites",
    );
    database
      .prepare(
        "UPDATE team_members SET site_ids_json=? WHERE team_id='team-a' AND user_id='member'",
      )
      .run(JSON.stringify(siteIds));
    const now = Date.now();
    const from = now - 20000;
    const addVisit = database.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,?1,'s','v','/ranking',?2,?2,'complete','fixture.test' FROM site_identities WHERE site_id=?3",
    );
    for (const id of siteIds) addVisit.run("first-" + id, now - 3000, id);
    for (const id of ["site-a1", "site-a2", "site-a99"])
      addVisit.run("second-" + id, now - 2500, id);
    for (const id of ["site-a1", "site-a99"])
      addVisit.run("third-" + id, now - 2000, id);
    for (const index of [0, 1, 2, 3, 4])
      addVisit.run("foreign-" + index, now - 1000, "site-b1");
    addVisit.run("exclusive", now, "site-a2");
    addVisit.run("before", from - 1, "site-a2");
    const expected = siteIds
      .map(
        (id) =>
          [
            id,
            id === "site-a1" || id === "site-a99"
              ? 3
              : id === "site-a2"
                ? 2
                : 1,
          ] as const,
      )
      .sort(([a, av], [b, bv]) => bv - av || (a < b ? -1 : a > b ? 1 : 0));
    const id = "12345678-1234-4123-8123-123456789ae5";
    const cardId = "site-ranking";
    const config = dashboardConfigV2Schema.parse({
      version: 2,
      defaults: {},
      layout: { baseColumns: 6, items: [{ cardId, size: "fat" }] },
      cards: [
        {
          id: cardId,
          queries: [
            {
              id: "q",
              kind: "explore",
              source: { type: "site", siteId: "site-a1" },
              context: { filterMode: "inherit", comparison: "never" },
              definition: {
                source: "visit",
                dimensions: [
                  { id: "project", field: { kind: "visit", field: "site" } },
                ],
                measures: [
                  { id: "views", operation: "metric", metric: "views" },
                ],
                sort: { id: "views", direction: "desc" },
              },
            },
          ],
          transforms: [],
          visualization: {
            mode: "preset",
            presetId: "table",
            presetVersion: 1,
            bindings: {
              dimensions: [{ datasetId: "q", fieldId: "project" }],
              measures: [{ datasetId: "q", fieldId: "views" }],
            },
          },
        },
      ],
    });
    const put = database.prepare(
      "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,'member','team-a','private','Ranking',?,2,1)",
    );
    put.run(id, JSON.stringify(config));
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const instrumented = {
      ...env,
      MAIN_SECRET: "vitest-private-ranking-fixture-not-a-secret",
      DB: createSqliteD1Database(database, trace),
    };
    expect(
      (
        await call(instrumented, "member", "PATCH", {
          id,
          query: "?configVersion=3&view=convert-source&cardId=" + cardId,
          body: {
            expectedRevision: 1,
            source: { type: "team", teamId: "team-a" },
          },
        })
      ).status,
    ).toBe(200);
    const read = () =>
      call(instrumented, "member", "GET", {
        id,
        query:
          "?" +
          new URLSearchParams({
            configVersion: "3",
            view: "data",
            cardId,
            timeRange: JSON.stringify({
              kind: "absolute",
              from: new Date(from).toISOString(),
              to: new Date(now).toISOString(),
              timeZone: "UTC",
            }),
            reference: JSON.stringify({ mode: "previous" }),
          }),
      });
    const verify = async () => {
      trace.preparedSql.length = 0;
      trace.bindings.length = 0;
      const result = await read();
      expect(result.status).toBe(200);
      expect(
        result.json.data,
        JSON.stringify(
          result.json.data.queries.map(
            ({ status, code }: { status: string; code?: string }) => ({
              status,
              code,
            }),
          ),
        ),
      ).toMatchObject({
        status: "ok",
        referenceDatasets: [],
      });
      const [actual] = result.json.data.datasets;
      expect(actual.metadata).toMatchObject({
        precision: "exact",
        completeness: "complete",
        cursor: null,
        truncated: false,
      });
      expect(actual.rows).toEqual(
        expected.map(([key, count]) => ({
          key: [{ kind: "value", value: key }],
          values: {
            project: { kind: "value", value: key },
            views: { kind: "value", value: count },
          },
        })),
      );
      // Two pages, each uses two shards and two fact statements per shard;
      // the requested header reference is intentionally not executed.
      expect(
        trace.preparedSql.filter((sql) => factStatement.test(sql)),
      ).toHaveLength(8);
      expect(trace.bindings.every((values) => values.length <= 100)).toBe(true);
      return actual;
    };
    const before = await verify();
    database
      .prepare("UPDATE sites SET name='Renamed project' WHERE id='site-a99'")
      .run();
    const after = await verify();
    expect(after.rows).toEqual(before.rows);
    expect(JSON.stringify(after.rows)).not.toMatch(
      /Same name|Renamed project|site-b1/,
    );

    const hourMs = 3_600_000;
    const hourStart = Date.parse("2026-11-01T05:00:00Z");
    const hourTo = hourStart + 4 * hourMs;
    addVisit.run("metered-first-fold", hourStart + hourMs / 2, "site-a1");
    addVisit.run("metered-second-fold", hourStart + 1.5 * hourMs, "site-a2");
    addVisit.run("metered-tail", hourStart + 3.5 * hourMs, "site-a2");
    addVisit.run("metered-foreign", hourStart + hourMs, "site-b1");
    database
      .prepare(
        "UPDATE visits SET session_id='s2' WHERE visit_id='metered-tail'",
      )
      .run();
    const owned = await call(instrumented, "member", "GET", {
      id,
      query: "?configVersion=3",
    });
    expect(owned.status).toBe(200);
    const saved = privateScopedDashboardConfigSchema.parse(
      owned.json.dashboard.config,
    );
    const source = { type: "sites", siteIds: ["site-a1", "site-a2"] } as const;
    const hourly = {
      id: "metered-hourly",
      queries: [
        {
          id: "q",
          kind: "explore",
          source,
          context: { filterMode: "inherit", comparison: "never" },
          definition: {
            source: "visit",
            interval: "hour",
            dimensions: [
              { id: "at", field: { kind: "visit", field: "visitedAt" } },
            ],
            measures: [{ id: "views", operation: "metric", metric: "views" }],
            sort: { id: "at", direction: "asc" },
          },
        },
      ],
      transforms: [],
      visualization: {
        mode: "preset",
        presetId: "time-bar",
        presetVersion: 1,
        bindings: {
          time: [{ datasetId: "q", fieldId: "at" }],
          value: [{ datasetId: "q", fieldId: "views" }],
        },
      },
    };
    const distinct = (metric: "visitors" | "sessions") => ({
      id: metric,
      queries: [
        {
          id: "q",
          kind: "explore",
          source,
          context: { filterMode: "inherit", comparison: "never" },
          definition: {
            source: "visit",
            measures: [{ id: metric, operation: "metric", metric }],
          },
        },
      ],
      transforms: [],
      visualization: {
        mode: "preset",
        presetId: "metric",
        presetVersion: 1,
        bindings: { value: [{ datasetId: "q", fieldId: metric }] },
      },
    });
    const added = [hourly, distinct("visitors"), distinct("sessions")];
    const portfolio = privateScopedDashboardConfigSchema.parse({
      ...saved,
      layout: {
        ...saved.layout,
        items: [
          ...saved.layout.items,
          ...added.map(({ id }) => ({ cardId: id, size: "fat" })),
        ],
      },
      cards: [...saved.cards, ...added],
    });
    database
      .prepare("UPDATE dashboards SET config_json=? WHERE id=?")
      .run(JSON.stringify(portfolio), id);
    const request = () =>
      new Request("https://app.test/api/private/dashboards/" + id);
    const range = (start: number, to: number, timeZone = "UTC") => ({
      kind: "absolute" as const,
      from: new Date(start).toISOString(),
      to: new Date(to).toISOString(),
      timeZone,
    });
    const rankRange = range(from, now);
    const hourRange = range(hourStart, hourTo, "America/New_York");
    const base = {
      config: portfolio,
      nowMs: now,
      dashboardTeamId: "team-a",
      session: session("member"),
    };
    const metered = (
      req: Request,
      card: string,
      timeRange = rankRange,
      candidate = portfolio,
    ) =>
      readPrivateCanvasMeteredScopedCard(req, instrumented, {
        ...base,
        config: candidate,
        cardId: card,
        timeRange,
      });
    const physical = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql)).length;
    const baseline = await readPrivateCanvasCardData(request(), instrumented, {
      ...base,
      card: portfolio.cards[0]!,
      timeRange: rankRange,
      allowScopedExplore: true,
    });
    trace.preparedSql.length = 0;
    const mixed = request();
    const ranking = await metered(mixed, cardId);
    expect(ranking).toEqual(baseline);
    const rankRows = ranking?.datasets[0];
    if (rankRows?.kind !== "table")
      throw new Error("Missing authorized ranking");
    expect(rankRows.rows).toEqual(before.rows);
    expect(physical()).toBe(8);

    expect(await metered(mixed, "metered-hourly", hourRange)).toMatchObject({
      status: "ok",
      datasets: [
        {
          metadata: {
            provenance: "raw",
            precision: "exact",
            completeness: "complete",
            window: { timeZone: "America/New_York" },
          },
          rows: [hourStart, hourStart + hourMs, hourStart + 3 * hourMs].map(
            (at) => ({
              key: [datasetValue(at)],
              values: { at: datasetValue(at), views: datasetValue(1) },
            }),
          ),
        },
      ],
    });
    expect(physical()).toBe(10);
    expect(
      await metered(
        mixed,
        "metered-hourly",
        range(hourStart + 1, hourTo, "America/New_York"),
      ),
    ).toMatchObject({
      status: "unavailable",
      queries: [
        { status: "error", code: "private_hourly_window_not_supported" },
      ],
      datasets: [],
    });
    expect(physical()).toBe(10);
    for (const [metric, count, semanticType] of [
      ["visitors", 2, "site-local-distinct-visitor-count-sum"],
      ["sessions", 3, "site-local-distinct-session-count-sum"],
    ] as const) {
      const starting = physical();
      expect(await metered(mixed, metric, hourRange)).toMatchObject({
        status: "ok",
        datasets: [
          {
            columns: [{ id: metric, semanticType, additivity: "non-additive" }],
            rows: [{ values: { [metric]: datasetValue(count) } }],
          },
        ],
      });
      expect(physical() - starting).toBe(2);
    }
    expect(physical()).toBe(14);

    const filtered = privateScopedDashboardConfigSchema.parse({
      ...portfolio,
      defaults: { ...portfolio.defaults, filterDsl: 'page.path eq "/ranking"' },
    });
    const filteredRank = await metered(mixed, cardId, rankRange, filtered);
    expect(filteredRank?.status).toBe("ok");
    expect(filteredRank?.datasets[0]).toMatchObject({ rows: before.rows });
    expect(physical()).toBe(22);
    expect(
      await metered(mixed, "sessions", range(hourStart - 1000, hourTo)),
    ).toMatchObject({
      status: "ok",
    });
    expect(physical()).toBe(24);
    expect(await metered(mixed, cardId, range(from - 1000, now))).toMatchObject(
      {
        status: "unavailable",
        queries: [{ status: "error", code: "query-cost-exceeded" }],
        datasets: [],
      },
    );
    expect(physical()).toBe(24);

    // The cursor is issued and verified by the existing canonical pager.
    // Once the next page can't fit, comment on incompleteness, not an empty
    // result or an unauthorized second 24-statement budget.
    trace.preparedSql.length = 0;
    const constrained = request();
    for (let i = 0; i < 9; i++)
      expect(
        await metered(
          constrained,
          "sessions",
          range(hourStart - i * 1000, hourTo),
        ),
      ).toMatchObject({ status: "ok" });
    expect(physical()).toBe(18);
    const page = await metered(constrained, cardId);
    expect(page).toMatchObject({
      status: "partial",
      queriesExecuted: 2,
      queries: [
        { status: "partial", continuationReason: "query-cost-exceeded" },
      ],
      datasets: [
        {
          rows: before.rows.slice(0, 100),
          metadata: {
            completeness: "partial",
            truncated: true,
            cursor: expect.any(String),
          },
        },
      ],
    });
    expect(physical()).toBe(22);
    expect(
      await metered(constrained, "sessions", range(hourStart - 10_000, hourTo)),
    ).toMatchObject({ status: "ok" });
    expect(physical()).toBe(24);
  });

  it("converts a direct hourly Visits bar, preserves folds and gaps, and rejects over-budget or clipped ranges before fact reads", async () => {
    const { database, env } = fixture();
    database.exec(`INSERT INTO site_identities(site_id) SELECT id FROM sites;
      UPDATE team_members SET site_ids_json='["site-a1","site-a2"]'
      WHERE team_id='team-a' AND user_id='member'`);
    const first = Date.parse("2026-11-01T05:00:00Z");
    const hourMs = 3_600_000;
    const end = first + 4 * hourMs;
    const addVisit = database.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) SELECT site_pk,site_id,?1,'s','v','/hourly',?2,?2,'complete','fixture.test' FROM site_identities WHERE site_id=?3",
    );
    addVisit.run("first-fold", first + hourMs / 2, "site-a1");
    addVisit.run("second-fold", first + 1.5 * hourMs, "site-a2");
    addVisit.run("after-missing-hour", first + 3.5 * hourMs, "site-a2");
    addVisit.run("foreign", first + hourMs, "site-b1");
    addVisit.run("exclusive", end, "site-a1");
    const id = "12345678-1234-4123-8123-123456789ae6";
    const cardId = "hourly-visit-bars";
    const config = dashboardConfigV2Schema.parse({
      version: 2,
      defaults: {},
      layout: { baseColumns: 6, items: [{ cardId, size: "fat" }] },
      cards: [
        {
          id: cardId,
          queries: [
            {
              id: "q",
              kind: "explore",
              source: { type: "site", siteId: "site-a1" },
              context: { filterMode: "inherit", comparison: "never" },
              definition: {
                source: "visit",
                interval: "hour",
                dimensions: [
                  { id: "at", field: { kind: "visit", field: "visitedAt" } },
                ],
                measures: [
                  { id: "views", operation: "metric", metric: "views" },
                ],
                sort: { id: "at", direction: "asc" },
              },
            },
          ],
          transforms: [],
          visualization: {
            mode: "preset",
            presetId: "time-bar",
            presetVersion: 1,
            bindings: {
              time: [{ datasetId: "q", fieldId: "at" }],
              value: [{ datasetId: "q", fieldId: "views" }],
            },
          },
        },
      ],
    });
    database
      .prepare(
        "INSERT INTO dashboards(id,owner_user_id,team_id,visibility,name,config_json,config_version,revision) VALUES(?,'member','team-a','private','Hourly visit bars',?,2,1)",
      )
      .run(id, JSON.stringify(config));
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const instrumented = {
      ...env,
      DB: createSqliteD1Database(database, trace),
    };
    const query = "?configVersion=3&view=convert-source&cardId=" + cardId;
    const body = {
      expectedRevision: 1,
      source: { type: "team", teamId: "team-a" },
    };
    const portable = config.cards[0]!;
    const oldPreview = await call(instrumented, "member", "POST", {
      id,
      query: "?configVersion=2&view=data&cardId=" + cardId,
      body: {
        timeRange: {
          kind: "absolute",
          from: new Date(first + 5 * 60_000).toISOString(),
          to: new Date(end).toISOString(),
          timeZone: "America/New_York",
        },
        draftCard: {
          ...portable,
          queries: [{ ...portable.queries[0], source: body.source }],
        },
      },
    });
    expect(oldPreview.status).toBe(200);
    expect(oldPreview.json.data.status).toBe("ok");
    expect(
      (await call(instrumented, "limited", "PATCH", { id, query, body }))
        .status,
    ).toBe(404);
    expect(
      (await call(instrumented, "member", "PATCH", { id, query, body })).status,
    ).toBe(200);

    const read = (
      start: number,
      to: number,
      other: Record<string, string> = {},
    ) => {
      trace.preparedSql.length = 0;
      return call(instrumented, "member", "GET", {
        id,
        query:
          "?" +
          new URLSearchParams({
            configVersion: "3",
            view: "data",
            cardId,
            timeRange: JSON.stringify({
              kind: "absolute",
              from: new Date(start).toISOString(),
              to: new Date(to).toISOString(),
              timeZone: "America/New_York",
            }),
            reference: JSON.stringify({ mode: "previous" }),
            ...other,
          }),
      });
    };
    const factReads = () =>
      trace.preparedSql.filter((sql) => factStatement.test(sql));
    const expected = [first, first + hourMs, first + 3 * hourMs].map((at) => ({
      key: [{ kind: "value", value: at }],
      values: {
        at: { kind: "value", value: at },
        views: { kind: "value", value: 1 },
      },
    }));
    const accepted = await read(first, end);
    expect(accepted.status).toBe(200);
    expect(accepted.json.data).toMatchObject({
      status: "ok",
      queriesExecuted: 1,
      referenceDatasets: [],
      datasets: [
        {
          rows: expected,
          metadata: {
            completeness: "complete",
            precision: "exact",
            provenance: "raw",
            window: { fromMs: first, toMs: end, timeZone: "America/New_York" },
          },
        },
      ],
    });
    expect(factReads()).toHaveLength(2);
    const exactLimit = await read(
      first,
      first + PRIVATE_HOURLY_VISIT_MAX_POINTS * hourMs,
    );
    expect(exactLimit.json.data.status).toBe("ok");
    expect(factReads()).toHaveLength(2);
    for (const [start, to, extra, code] of [
      [
        first,
        first + (PRIVATE_HOURLY_VISIT_MAX_POINTS + 1) * hourMs,
        {},
        "private_hourly_window_not_supported",
      ],
      [first + 1, end, {}, "private_hourly_window_not_supported"],
      [first, end - 1, {}, "private_hourly_window_not_supported"],
      [
        first,
        end,
        { filterDsl: 'page.path eq "/hourly"' },
        "private_hourly_unfiltered_only",
      ],
    ] as const) {
      const rejected = await read(start, to, extra);
      expect(rejected.status).toBe(200);
      expect(rejected.json.data).toMatchObject({
        status: "unavailable",
        datasets: [],
        queries: [{ status: "error", code }],
      });
      expect(factReads()).toHaveLength(0);
    }
    const stored = await call(instrumented, "member", "GET", {
      id,
      query: "?configVersion=3",
    });
    expect(stored.json.dashboard).toMatchObject({ revision: 2 });
    const savedQuery = stored.json.dashboard.config.cards[0].queries[0];
    expect(savedQuery).toEqual({
      ...config.cards[0]?.queries[0],
      source: body.source,
    });
  });

  it("does not route a private scoped source selector into a portable dashboard write", async () => {
    const { database, env } = fixture();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const instrumented = {
      ...env,
      DB: createSqliteD1Database(database, trace),
    };
    const legacy = dashboardConfigSchema.parse(configFor("site-a1"));
    const inserts = database.prepare(
      "INSERT INTO dashboards(id,owner_user_id,name,config_json,config_version,revision) VALUES (?,'owner','Portable dashboard',?,?,1)",
    );
    for (const [version, config] of [
      [1, legacy],
      [2, migrateDashboardConfigV1(legacy)],
    ] as const) {
      const id = "12345678-1234-4123-8123-123456789ad" + version;
      inserts.run(id, JSON.stringify(config), version);
      trace.preparedSql.length = 0;
      const reply = await call(instrumented, "owner", "PATCH", {
        id,
        query: "?configVersion=3&view=source&cardId=read-only-card",
        body: { expectedRevision: 1, name: "Wrong write", config },
      });
      expect(reply.status).toBe(422);
      // A personal portable row only costs its regular auth/resource read.
      expect(trace.preparedSql).toHaveLength(1);
      expect(
        trace.preparedSql.some(
          (sql) => /^UPDATE\b/i.test(sql) || factStatement.test(sql),
        ),
      ).toBe(false);
      expect(
        database
          .prepare(
            "SELECT name,config_version,config_json,revision FROM dashboards WHERE id=?",
          )
          .get(id),
      ).toEqual({
        name: "Portable dashboard",
        config_version: version,
        config_json: JSON.stringify(config),
        revision: 1,
      });
    }
  });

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
    insertReadOnlyScopedDashboard(database, id, "owner", "empty-team", {
      type: "team",
      teamId: "empty-team",
    });
    const response = await call(instrumented, "owner", "GET", {
      id,
      query: "?configVersion=3&view=data&cardId=read-only-card",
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
      draftCard: scopedDraft,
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
        draftCard: buildScopedDraft({ type: "team", teamId: "team-a" }),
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
        draftCard: buildScopedDraft({
          type: "sites",
          siteIds: ["site-a1", "site-b1"],
        }),
      },
    });
    expect(deniedDraft.status).toBe(400);
    expect(deniedDraft.json.error.code).toBe("dashboard_source_out_of_scope");
    // The same card is durable: a whole-config preview reads it alike.
    const durable = await call(env, "owner", "POST", {
      id,
      query,
      body: {
        config: { ...config, cards: [scopedDraft] },
        timeRange: reportTime,
        reference,
      },
    });
    expect(durable.status).toBe(200);
    expect(durable.json.data.queries).toMatchObject([
      { status: "ok", current: values(3), reference: values(2) },
    ]);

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
    expect((await raw("x".repeat(300 * 1024))).status).toBe(413);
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
            data: { id, configVersion: requested ?? storedVersion },
          });
          expect(JSON.stringify(result)).not.toContain("site-a2");
        } else {
          await expect(read(limitedAccess, id, requested)).rejects.toThrow(
            "unavailable",
          );
        }
        await expect(read(access, id, requested)).resolves.toMatchObject({
          version: "1",
          data: { id, configVersion: requested ?? storedVersion },
        });
      }
    }
    await expect(read(access, "a-hidden")).resolves.toMatchObject({
      data: { configVersion: 1, config },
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
