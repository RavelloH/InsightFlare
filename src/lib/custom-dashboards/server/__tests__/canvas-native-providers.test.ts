// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterAll, describe, expect, it, vi } from "vitest";

import { executeCanvasTransforms } from "@/lib/analytics/canvas-transforms";
import { datasetValue, type TypedDataset } from "@/lib/analytics/dataset";
import {
  dashboardConfigV2Schema,
  type DashboardQueryV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import { createCanvasRequestScheduler } from "@/lib/custom-dashboards/query/canvas-query-scheduler";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import {
  readPrivateCanvasCardData,
  readPrivateCanvasDemandProof,
} from "@/lib/custom-dashboards/server/canvas-private";
import {
  CanvasRequestWindowError,
  readCanvasCardData,
} from "@/lib/custom-dashboards/server/card-data";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { createD1FunnelDefinitionResource } from "@/lib/edge/analytics/providers/d1/resources/funnels";
import { createD1GoalDefinitionResource } from "@/lib/edge/analytics/providers/d1/resources/goals";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";

const nowMs = Date.parse("2026-12-16T15:30:00Z");
const startMs = nowMs - 30 * 60_000;
const timeRange = {
  kind: "absolute",
  from: new Date(startMs).toISOString(),
  to: new Date(nowMs).toISOString(),
  timeZone: "UTC",
} as const;
const a = { type: "site", siteId: "a" } as const;
const team = { type: "team", teamId: "t" } as const;
const context = { filterMode: "inherit", scopePreference: "auto" } as const;
const request = new Request("https://app.test/api/private/dashboards/d");
type Fixed = Extract<DashboardQueryV2, { kind: "fixed" }>;
function fixed(
  id: string,
  definitionId: string,
  shape: Fixed["shape"],
  attrs: Partial<
    Pick<Fixed, "source" | "sourceParams" | "semanticParams" | "context">
  > = {},
) {
  return {
    kind: "fixed",
    id,
    definitionId,
    shape,
    source: a,
    context,
    ...attrs,
  };
}
function claims(userId: string): EdgeSessionClaims {
  return {
    userId,
    username: userId,
    displayName: userId,
    systemRole: "user",
    exp: 9_999_999_999,
  };
}
function createFixture(trace?: SqliteD1Trace) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`PRAGMA foreign_keys=ON;
    INSERT INTO users(id,email,username,system_role) VALUES
      ('owner','owner@example.test','owner','user'),
      ('member','member@example.test','member','user'),
      ('other','other@example.test','other','user');
    INSERT INTO teams(id,name,slug,owner_user_id) VALUES
      ('t','Team','team','owner'), ('outside','Other','outside','other');
    INSERT INTO team_members(team_id,user_id,role,site_ids_json) VALUES ('t','member','member','["a"]');
    INSERT INTO sites(id,team_id,name,domain,created_at) VALUES
      ('a','t','Allowed','a.test',0), ('b','t','Hidden','b.test',0), ('c','outside','Other','c.test',0);
    INSERT INTO site_identities(site_pk,site_id) VALUES (1,'a'),(2,'b'),(3,'c');
    INSERT INTO event_names(id,site_pk,name) VALUES (100,1,'complete'),(101,2,'complete');
  `);
  const visit = db.prepare(`INSERT INTO visits
    (site_pk,site_id,visit_id,session_id,visitor_id,started_at,last_activity_at,duration_ms,status,pathname,hostname,country,perf_lcp_ms)
    VALUES(?1,?2,?3,?4,?5,?6,?6,100,'complete',?7,'fixture.test',?8,?9)`);
  visit.run(
    1,
    "a",
    "p1",
    "s1",
    "u1",
    startMs + 2 * 60_000,
    "/start",
    "US",
    1200,
  );
  visit.run(
    1,
    "a",
    "p2",
    "s1",
    "u1",
    startMs + 5 * 60_000,
    "/done",
    "US",
    2200,
  );
  visit.run(
    1,
    "a",
    "p3",
    "s2",
    "u2",
    startMs + 7 * 60_000,
    "/start",
    "DE",
    null,
  );
  visit.run(
    1,
    "a",
    "earlier",
    "s-before",
    "u1",
    startMs - 86_400_000,
    "/start",
    "US",
    null,
  );
  visit.run(
    2,
    "b",
    "b1",
    "s3",
    "u3",
    startMs + 9 * 60_000,
    "/done",
    "GB",
    3000,
  );
  visit.run(
    3,
    "c",
    "c1",
    "s4",
    "u4",
    startMs + 9 * 60_000,
    "/done",
    "CN",
    4000,
  );
  const event = db.prepare(`INSERT INTO events
    (site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,node_count,payload_bytes)
    VALUES(?1,?2,?3,?4,?4,?5,?6,1,2)`);
  event.run(1, "browser", 100, startMs + 6 * 60_000, "browser", "p2");
  event.run(1, "server", 100, startMs + 8 * 60_000, "server", null);
  event.run(2, "private", 101, startMs + 7 * 60_000, "browser", "b1");
  const doRead = vi.fn(async () =>
    Response.json({ activeNow: 7, events: [], visits: [] }),
  );
  const namespace = {
    idFromName: vi.fn((siteId: string) => siteId),
    get: vi.fn(() => ({ fetch: doRead })),
  };
  return {
    db,
    env: {
      DB: createSqliteD1Database(db, trace),
      MAIN_SECRET: "local-native-provider-fixture",
      INGEST_DO: namespace,
    } as unknown as Env,
    doRead,
    namespace,
  };
}
function config(
  queries: readonly unknown[],
  filterDsl = "",
  transforms: readonly unknown[] = [],
) {
  return dashboardConfigV2Schema.parse({
    version: 2,
    defaults: { comparison: { mode: "off" }, filterDsl },
    layout: { baseColumns: 6, items: [{ cardId: "card", size: "bigCube" }] },
    cards: [
      {
        id: "card",
        queries,
        transforms,
        visualization: {
          mode: "preset",
          presetId: "metric-list",
          presetVersion: 1,
          bindings: {},
        },
      },
    ],
  });
}
function get(datasets: readonly TypedDataset[], id: string): TypedDataset {
  const result = datasets.find((x) => x.id === id);
  if (!result) throw new Error("Missing data: " + id);
  return result;
}
function numberOf(value: ReturnType<typeof datasetValue> | undefined): number {
  return value?.kind === "value" ? Number(value.value) : 0;
}

describe("P3 private Canvas executes the authenticated native providers", () => {
  it("does not let a team scalar, trend, or ranking widen a site-limited membership", async () => {
    const { db, env } = createFixture();
    try {
      const chosen = config([
        fixed("overview", "traffic.views", "scalar", { source: team }),
        fixed("trend", "traffic.views", "time-series", { source: team }),
        fixed("sites", "traffic.views", "category-series", {
          source: team,
          semanticParams: { dimension: "site" },
        }),
      ]);
      const read = (userId: string, dashboardTeamId: string | null) =>
        readPrivateCanvasCardData(request, env, {
          session: claims(userId),
          dashboardTeamId,
          config: chosen,
          card: chosen.cards[0]!,
          timeRange,
          nowMs,
        });
      const limited = await read("member", "t");
      expect(limited).toMatchObject({ status: "ok", queriesExecuted: 3 });
      expect(get(limited.datasets, "overview").totals?.value).toEqual(
        datasetValue(3),
      );
      expect(
        get(limited.datasets, "trend").rows.reduce(
          (sum, row) => sum + numberOf(row.values.value),
          0,
        ),
      ).toBe(3);
      expect(
        get(limited.datasets, "sites").rows.map((row) => row.values.category),
      ).toEqual([datasetValue("a")]);
      const owner = await read("owner", "t");
      expect(owner).toMatchObject({ status: "ok", queriesExecuted: 3 });
      expect(get(owner.datasets, "overview").totals?.value).toEqual(
        datasetValue(4),
      );
      expect(
        get(owner.datasets, "sites").rows.map((row) => row.values.category),
      ).toEqual([datasetValue("a"), datasetValue("b")]);
      const denied = await read("other", "outside");
      expect(denied).toMatchObject({
        status: "unavailable",
        queriesExecuted: 0,
        datasets: [],
      });
    } finally {
      db.close();
    }
  });

  it("reads a goal scalar, goal history, named funnel, Event inventory and RUM from genuine D1 facts", async () => {
    const { db, env } = createFixture();
    try {
      const goal = await createD1GoalDefinitionResource(env).create(
        "a",
        "Finish",
        {
          filterDslVersion: 1,
          filterDsl: 'page.path eq "/done"',
        },
      );
      const funnel = await createD1FunnelDefinitionResource(env).create(
        "a",
        "Start then finish",
        {
          filterDslVersion: 1,
          progressionScope: "session",
          conversionWindowMs: null,
          steps: [
            { id: "start", name: "Start", filterDsl: 'page.path eq "/start"' },
            { id: "finish", name: "Finish", filterDsl: 'page.path eq "/done"' },
          ],
        },
      );
      const sourceParams = { goalId: goal.id };
      const chosen = config([
        fixed("goalTotal", "goal.converted", "scalar", { sourceParams }),
        fixed("goalTrend", "goal.converted", "time-series", { sourceParams }),
        fixed("funnel", "funnel.steps", "ordered-steps", {
          sourceParams: { funnelId: funnel.id },
        }),
        fixed("events", "event.count", "scalar"),
        fixed("eventTrend", "event.count", "time-series"),
        fixed("eventNames", "event.count", "category-series", {
          semanticParams: { dimension: "event.name" },
        }),
        fixed("vitals", "performance.lcp", "scalar", {
          semanticParams: { statistic: "avg" },
        }),
        fixed("vitalTrend", "performance.lcp", "time-series", {
          semanticParams: { statistic: "avg" },
        }),
      ]);
      const result = await readPrivateCanvasCardData(request, env, {
        session: claims("member"),
        dashboardTeamId: "t",
        config: chosen,
        card: chosen.cards[0]!,
        timeRange,
        nowMs,
      });
      expect(
        result.queries.map(({ queryId, status }) => [queryId, status]),
      ).toEqual(chosen.cards[0]!.queries.map(({ id }) => [id, "ok"]));
      expect(result.queriesExecuted).toBe(8);
      expect(get(result.datasets, "goalTotal").totals?.value).toEqual(
        datasetValue(1),
      );
      // The /done Visit and its real linked Browser Event qualify in
      // separate minutes. Each bucket deduplicates its own sessions; the
      // independent scalar deduplicates the same session across the window.
      expect(
        get(result.datasets, "goalTrend")
          .rows.filter(({ values }) => numberOf(values.value) > 0)
          .map(({ values }) => [values.time, values.value]),
      ).toEqual([
        [datasetValue(startMs + 5 * 60_000), datasetValue(1)],
        [datasetValue(startMs + 6 * 60_000), datasetValue(1)],
      ]);
      const steps = get(result.datasets, "funnel");
      expect(steps.kind).toBe("funnel");
      if (steps.kind !== "funnel") throw new Error("funnel lost progression");
      expect(
        steps.business.steps.map(({ label, progression }) => [
          label,
          progression.count,
        ]),
      ).toEqual([
        ["Start", 2],
        ["Finish", 1],
      ]);
      expect(get(result.datasets, "events").totals?.value).toEqual(
        datasetValue(2),
      );
      expect(
        get(result.datasets, "eventTrend").rows.reduce(
          (sum, row) => sum + numberOf(row.values.value),
          0,
        ),
      ).toBe(2);
      expect(
        get(result.datasets, "eventNames").rows.map(({ values }) => [
          values.category,
          values.value,
        ]),
      ).toEqual([[datasetValue("custom:complete"), datasetValue(2)]]);
      expect(get(result.datasets, "vitals").totals?.value).toEqual(
        datasetValue(1700),
      );
      // The provider emits only observed Vitals buckets; empty minutes are not zero or null measurements.
      expect(
        get(result.datasets, "vitalTrend").rows.map(
          ({ values }) => values.value,
        ),
      ).toEqual([datasetValue(1200), datasetValue(2200)]);
    } finally {
      db.close();
    }
  });

  it("uses actual retention facts and routes the realtime snapshot solely to the authorized site's DO", async () => {
    const { db, env, doRead, namespace } = createFixture();
    try {
      const chosen = config([
        fixed("cohort", "retention.cohorts", "cohort-matrix", {
          semanticParams: { granularity: "day" },
        }),
        {
          kind: "realtime",
          id: "live",
          definitionId: "realtime.active-visitors",
          shape: "scalar",
          source: a,
          context,
        },
      ]);
      const read = (userId: string) =>
        readPrivateCanvasCardData(request, env, {
          session: claims(userId),
          dashboardTeamId: "t",
          config: chosen,
          card: chosen.cards[0]!,
          timeRange: {
            ...timeRange,
            from: new Date(startMs - 2 * 86_400_000).toISOString(),
          },
          nowMs,
        });
      const result = await read("member");
      const retained = get(result.datasets, "cohort");
      expect(retained.kind).toBe("cohort");
      if (retained.kind !== "cohort") throw new Error("missing cohort");
      expect(
        retained.business.cohorts.some(
          (row) =>
            row.size === 1 &&
            row.periods.some(
              (period) => period.index === 1 && period.visitors === 1,
            ),
        ),
      ).toBe(true);
      expect(get(result.datasets, "live").totals?.value).toEqual(
        datasetValue(7),
      );
      const trend = get(result.datasets, "live").metadata.realtimeOnlineTrend;
      expect(trend?.points).toHaveLength(25);
      expect(trend?.points.at(-1)?.value).toBe(7);
      expect(namespace.idFromName).toHaveBeenCalledExactlyOnceWith("a");
      expect(doRead).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("https://ingest.internal/snapshot?"),
        expect.objectContaining({ method: "GET" }),
      );
      expect(await read("other")).toMatchObject({
        status: "unavailable",
        queriesExecuted: 0,
      });
      expect(doRead).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it("keeps comparison filters separate and normalizes unsupported windows before provider access", async () => {
    const { db, env } = createFixture();
    try {
      db.exec(
        "UPDATE visits SET pathname='/done', country='US' WHERE visit_id='p3'",
      );
      db.prepare(
        `INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,started_at,last_activity_at,duration_ms,status,pathname,hostname,country)
        VALUES(1,'a','extra','s-extra','u-extra',?1,?1,100,'complete','/done','forbidden.test','US')`,
      ).run(startMs + 11 * 60_000);
      const chosen = config(
        [
          {
            kind: "explore",
            id: "visit",
            source: a,
            context: { ...context, filterDsl: 'geo.country eq "US"' },
            definition: {
              source: "visit",
              measures: [{ id: "Views", operation: "metric", metric: "views" }],
            },
          },
          fixed("fixed", "traffic.views", "scalar", {
            context: {
              ...context,
              filterDsl: 'geo.country eq "US"',
              operandFilterDsl: 'page.hostname eq "fixture.test"',
            },
          }),
        ],
        'page.path eq "/start"',
      );
      const filters = parseBindingFilter('page.path eq "/done"')!;
      const result = await readPrivateCanvasCardData(request, env, {
        config: chosen,
        card: chosen.cards[0]!,
        session: claims("member"),
        dashboardTeamId: "t",
        timeRange,
        nowMs,
        reference: { mode: "same", filters },
      });
      expect(result.queriesExecuted).toBe(4);
      expect(get(result.datasets, "visit").totals?.Views).toEqual(
        datasetValue(1),
      );
      expect(get(result.referenceDatasets, "visit").totals?.Views).toEqual(
        datasetValue(3),
      );
      expect(get(result.datasets, "fixed").totals?.value).toEqual(
        datasetValue(1),
      );
      expect(get(result.referenceDatasets, "fixed").totals?.value).toEqual(
        datasetValue(2),
      );
      const authorize = vi.fn(async () => null);
      for (const invalid of [
        {
          timeRange: { ...timeRange, from: "not-a-date" },
          code: "invalid_range",
        },
        {
          timeRange: { ...timeRange, timeZone: "Not/A_Zone" },
          code: "invalid_time_zone",
        },
      ]) {
        const pending = readCanvasCardData(chosen, chosen.cards[0]!, {
          timeRange: invalid.timeRange,
          nowMs,
          authorize,
          executeFixed: async () => {
            throw new Error("unexpected read");
          },
        });
        await expect(pending).rejects.toBeInstanceOf(CanvasRequestWindowError);
        await expect(pending).rejects.toMatchObject({ code: invalid.code });
      }
      expect(authorize).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("reads the previous period of a funnel and a cohort report that a card compares", async () => {
    const { db, env } = createFixture();
    try {
      db.prepare(
        `INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,started_at,last_activity_at,duration_ms,status,pathname,hostname,country)
        VALUES(1,'a','before','s-prev','u-prev',?1,?1,100,'complete','/start','fixture.test','US')`,
      ).run(startMs - 10 * 60_000);
      const funnel = await createD1FunnelDefinitionResource(env).create(
        "a",
        "Start then finish",
        {
          filterDslVersion: 1,
          progressionScope: "session",
          conversionWindowMs: null,
          steps: [
            { id: "start", name: "Start", filterDsl: 'page.path eq "/start"' },
            { id: "finish", name: "Finish", filterDsl: 'page.path eq "/done"' },
          ],
        },
      );
      const compared = {
        ...context,
        filterDsl: "",
        comparison: "previous",
      } as const;
      const chosen = config([
        fixed("funnel", "funnel.steps", "ordered-steps", {
          sourceParams: { funnelId: funnel.id },
          context: compared,
        }),
        fixed("cohort", "retention.cohorts", "cohort-matrix", {
          semanticParams: { granularity: "day" },
          context: compared,
        }),
      ]);
      const result = await readPrivateCanvasCardData(request, env, {
        session: claims("member"),
        dashboardTeamId: "t",
        config: chosen,
        card: chosen.cards[0]!,
        timeRange,
        nowMs,
      });
      expect(result.queries.map(({ status }) => status)).toEqual(["ok", "ok"]);
      const counts = (datasets: readonly TypedDataset[]) => {
        const steps = get(datasets, "funnel");
        if (steps.kind !== "funnel") throw new Error("expected a funnel");
        return steps.business.steps.map(({ progression }) => progression.count);
      };
      expect(counts(result.datasets)).toEqual([2, 1]);
      expect(counts(result.referenceDatasets)).toEqual([1, 0]);
      expect(get(result.referenceDatasets, "cohort").kind).toBe("cohort");
      expect(result.queriesExecuted).toBe(4);
    } finally {
      db.close();
    }
  });

  it("lets the header comparison override a card that only switched its own comparison off", async () => {
    const { db, env } = createFixture();
    try {
      const off = { ...context, filterDsl: "", comparison: "off" } as const;
      const chosen = config([
        {
          kind: "explore",
          id: "visit",
          source: a,
          context: off,
          definition: {
            source: "visit",
            measures: [{ id: "Views", operation: "metric", metric: "views" }],
          },
        },
        fixed("fixed", "traffic.views", "scalar", { context: off }),
      ]);
      const read = (header: boolean) =>
        readPrivateCanvasCardData(request, env, {
          config: chosen,
          card: chosen.cards[0]!,
          session: claims("member"),
          dashboardTeamId: "t",
          timeRange,
          nowMs,
          ...(header ? { reference: { mode: "same" as const } } : {}),
        });
      const compared = await read(true);
      expect(compared.referenceDatasets.map(({ id }) => id).sort()).toEqual([
        "fixed",
        "visit",
      ]);
      expect((await read(false)).referenceDatasets).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("portable Canvas TopN after native SQLite grouping", () => {
  it("ranks all authorized final counts, cuts a canonical tie, and never turns selected counts into a total", async () => {
    const { db, env } = createFixture();
    try {
      const insert = db.prepare(
        "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname,country) VALUES(1,'a',?1,?1,?1,'/',?2,?2,'complete','fixture.test',?3)",
      );
      for (const [i, code] of ["CA", "CA", "CA", "DE"].entries())
        insert.run("extra" + i, startMs + 1000, code);
      const chosen = config(
        [
          {
            kind: "explore",
            id: "countries",
            source: a,
            context,
            definition: {
              source: "visit",
              dimensions: [
                { id: "country", field: { kind: "visit", field: "country" } },
              ],
              measures: [
                { id: "visits", operation: "metric", metric: "views" },
              ],
            },
          },
        ],
        "",
        [
          {
            kind: "sort",
            id: "top",
            inputs: ["countries"],
            params: {
              order: [{ fieldId: "visits", direction: "desc", absent: "last" }],
              limit: 2,
            },
          },
        ],
      );
      const result = await readPrivateCanvasCardData(
        new Request(request),
        env,
        {
          session: claims("member"),
          dashboardTeamId: "t",
          config: chosen,
          card: chosen.cards[0]!,
          timeRange,
          nowMs,
        },
      );
      expect(result.transformIssues).toEqual([]);
      const upstream = get(result.datasets, "countries");
      expect(upstream.rows).toHaveLength(3);
      const top = get(result.datasets, "top");
      // Country codes are ASCII. Match the actual tagged-row-key tiebreak rather than
      // depending on SQLite grouping order, locale, insertion order, or numeric key order.
      const oracle = db
        .prepare(
          `SELECT country,COUNT(*) AS n FROM visits
        WHERE site_pk=1 AND started_at>=? AND started_at<?
        GROUP BY country ORDER BY n DESC,json_array(json_array('string',country)) COLLATE BINARY ASC LIMIT 2`,
        )
        .all(startMs, nowMs);
      expect(oracle).toEqual([
        { country: "CA", n: 3 },
        { country: "DE", n: 2 },
      ]);
      expect(
        top.rows.map(({ values }) => [values.country, values.visits]),
      ).toEqual(
        oracle.map(({ country, n }) => [
          datasetValue(country as string),
          datasetValue(n as number),
        ]),
      );
      expect(top.metadata).toMatchObject({
        completeness: "partial",
        truncated: true,
        cursor: null,
      });
      expect(top.totals).toBeUndefined();
      expect(top.metadata.totalBasis).toBeUndefined();
      expect(top.metadata.additivePartitionFields).toBeUndefined();
      expect(
        executeCanvasTransforms(
          [top],
          [
            {
              kind: "group",
              id: "falseTotal",
              inputs: ["top"],
              params: {
                keys: [],
                measures: [{ as: "all", fieldId: "visits", operator: "sum" }],
              },
            },
          ],
        ),
      ).toMatchObject({ ok: false, issue: { code: "incomplete_data" } });
    } finally {
      db.close();
    }
  });
});

describe("conditional and weighted summaries over native SQLite data", () => {
  it("matches SQL for a filtered count, a filtered sum and a mean rebuilt from group means", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env } = createFixture(trace);
    try {
      const insert = db.prepare(
        "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,duration_ms,status,hostname,country) VALUES(1,'a',?1,?1,?1,'/',?2,?2,?4,'complete','fixture.test',?3)",
      );
      for (const [i, [code, duration]] of (
        [
          ["CA", 1000],
          ["CA", 2000],
          ["CA", 6000],
          ["DE", 8000],
          ["FR", 0],
        ] as const
      ).entries())
        insert.run("weighted" + i, startMs + 1000, code, duration);
      const chosen = config(
        [
          {
            kind: "explore",
            id: "countries",
            source: a,
            context,
            definition: {
              source: "visit",
              dimensions: [
                { id: "country", field: { kind: "visit", field: "country" } },
              ],
              measures: [
                { id: "visits", operation: "metric", metric: "views" },
                {
                  id: "mean",
                  operation: "avg",
                  field: { kind: "visit", field: "durationMs" },
                },
              ],
            },
          },
        ],
        "",
        [
          {
            kind: "group",
            id: "summary",
            inputs: ["countries"],
            params: {
              keys: [],
              measures: [
                {
                  as: "busy",
                  operator: "countRows",
                  where: {
                    mode: "all",
                    predicates: [
                      { fieldId: "visits", operator: "ge", value: 2 },
                    ],
                  },
                },
                {
                  as: "abroad",
                  fieldId: "visits",
                  operator: "sum",
                  where: {
                    mode: "all",
                    predicates: [
                      { fieldId: "country", operator: "ne", value: "US" },
                    ],
                  },
                },
                {
                  as: "duration",
                  fieldId: "mean",
                  weightFieldId: "visits",
                  operator: "weightedAvg",
                },
              ],
            },
          },
        ],
      );
      const result = await readPrivateCanvasCardData(
        new Request(request),
        env,
        {
          session: claims("member"),
          dashboardTeamId: "t",
          config: chosen,
          card: chosen.cards[0]!,
          timeRange,
          nowMs,
        },
      );
      expect(result.transformIssues).toEqual([]);
      const values = get(result.datasets, "summary").rows[0]!.values;
      // Independent SQL reads the raw facts, not the per-country results.
      const oracle = db
        .prepare(
          `WITH facts AS (SELECT * FROM visits WHERE site_pk=1 AND started_at>=?1 AND started_at<?2)
           SELECT (SELECT COUNT(*) FROM (SELECT country FROM facts GROUP BY country HAVING COUNT(*)>=2)) AS busy,
             (SELECT COUNT(*) FROM facts WHERE country<>'US') AS abroad,
             (SELECT AVG(duration_ms) FROM facts) AS duration`,
        )
        .get(startMs, nowMs) as Record<string, number>;
      expect(oracle).toMatchObject({ busy: 3, abroad: 6 });
      expect(values.busy).toEqual(datasetValue(oracle.busy!));
      expect(values.abroad).toEqual(datasetValue(oracle.abroad!));
      expect(numberOf(values.duration)).toBeCloseTo(oracle.duration!, 9);

      const naive = config(chosen.cards[0]!.queries, "", [
        {
          id: "summary",
          kind: "group",
          inputs: ["countries"],
          params: {
            keys: [],
            measures: [{ as: "naive", fieldId: "mean", operator: "avg" }],
          },
        },
      ]);
      const rejected = await readPrivateCanvasCardData(
        new Request(request),
        env,
        {
          session: claims("member"),
          dashboardTeamId: "t",
          config: naive,
          card: naive.cards[0]!,
          timeRange,
          nowMs,
        },
      );
      expect(rejected.transformIssues).toMatchObject([
        { issue: { code: "unsupported_shape" } },
      ]);

      // Equal-weight average of per-country distinct visitors is valid and matches
      // the SQLite mean of per-country distinct counts, whereas summing distinct
      // visitors across countries remains rejected as unsupported_shape.
      const countryVisitorsQuery = [
        {
          kind: "explore" as const,
          id: "countries",
          source: a,
          context,
          definition: {
            source: "visit" as const,
            dimensions: [
              {
                id: "country",
                field: { kind: "visit" as const, field: "country" as const },
              },
            ],
            measures: [
              {
                id: "visitors",
                operation: "metric" as const,
                metric: "visitors" as const,
              },
            ],
          },
        },
      ];
      const avgVisitorsCard = config(countryVisitorsQuery, "", [
        {
          id: "summary",
          kind: "group",
          inputs: ["countries"],
          params: {
            keys: [],
            measures: [
              { as: "avgVisitors", fieldId: "visitors", operator: "avg" },
            ],
          },
        },
      ]);
      const avgVisitorsResult = await readPrivateCanvasCardData(
        new Request(request),
        env,
        {
          session: claims("member"),
          dashboardTeamId: "t",
          config: avgVisitorsCard,
          card: avgVisitorsCard.cards[0]!,
          timeRange,
          nowMs,
        },
      );
      expect(avgVisitorsResult.transformIssues).toEqual([]);
      const visitorOracle = db
        .prepare(
          `WITH facts AS (SELECT * FROM visits WHERE site_pk=1 AND started_at>=?1 AND started_at<?2)
           SELECT AVG(v) AS avgVisitors FROM (SELECT COUNT(DISTINCT visitor_id) AS v FROM facts GROUP BY country)`,
        )
        .get(startMs, nowMs) as { avgVisitors: number };
      expect(
        numberOf(
          get(avgVisitorsResult.datasets, "summary").rows[0]!.values
            .avgVisitors,
        ),
      ).toBeCloseTo(visitorOracle.avgVisitors, 9);

      const sumVisitorsCard = config(countryVisitorsQuery, "", [
        {
          id: "summary",
          kind: "group",
          inputs: ["countries"],
          params: {
            keys: [],
            measures: [
              { as: "sumVisitors", fieldId: "visitors", operator: "sum" },
            ],
          },
        },
      ]);
      const sumVisitorsRejected = await readPrivateCanvasCardData(
        new Request(request),
        env,
        {
          session: claims("member"),
          dashboardTeamId: "t",
          config: sumVisitorsCard,
          card: sumVisitorsCard.cards[0]!,
          timeRange,
          nowMs,
        },
      );
      expect(sumVisitorsRejected.transformIssues).toMatchObject([
        { issue: { code: "unsupported_shape" } },
      ]);
    } finally {
      db.close();
    }
  });
});

describe("exact explicit Canvas casts over native SQLite data", () => {
  const cast = (
    id: string,
    input: string,
    fieldId: string,
    as: string,
    mode:
      | "integer-to-text"
      | "text-to-integer"
      | "epoch-ms-to-utc"
      | "utc-to-epoch-ms",
  ) => ({
    id,
    kind: "cast" as const,
    inputs: [input],
    params: { fieldId, as, mode },
  });

  it("round-trips true Visit counts with a separate SQL integer oracle", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env } = createFixture(trace);
    try {
      const chosen = config([
        {
          kind: "explore",
          id: "Native",
          source: a,
          context,
          definition: {
            source: "visit",
            measures: [{ id: "Views", operation: "metric", metric: "views" }],
          },
        },
      ]);
      const source = await readPrivateCanvasCardData(
        new Request(request),
        env,
        {
          session: claims("member"),
          dashboardTeamId: "t",
          config: chosen,
          card: chosen.cards[0]!,
          timeRange,
          nowMs,
        },
      );
      const native = get(source.datasets, "Native");
      const views = native.columns.find(({ id }) => id === "Views")!;
      expect(views).toMatchObject({ type: "integer", unit: null });
      const before = trace.preparedSql.length;
      const read = executeCanvasTransforms(
        [native],
        [
          cast("Text", "Native", "Views", "Canonical", "integer-to-text"),
          cast("RoundTrip", "Text", "Canonical", "Back", "text-to-integer"),
        ],
      );
      if (!read.ok) throw new Error(JSON.stringify(read.issue));
      const oracle = db
        .prepare(
          "SELECT COUNT(*) AS actual, printf('%lld', COUNT(*)) AS ascii FROM visits WHERE site_pk=1 AND started_at >= ? AND started_at < ?",
        )
        .get(startMs, nowMs)!;
      expect(oracle).toEqual({ actual: 3, ascii: "3" });
      const output = read.datasets.get("RoundTrip")!;
      expect(output.rows).toEqual([
        {
          key: [],
          values: {
            Views: datasetValue(3),
            Canonical: datasetValue(oracle.ascii as string),
            Back: datasetValue(oracle.actual as number),
          },
        },
      ]);
      expect(output.columns.find(({ id }) => id === "Canonical")).toMatchObject(
        {
          role: "measure",
          unit: views.unit,
          type: "string",
          additivity: "non-additive",
        },
      );
      expect(output.columns.find(({ id }) => id === "Back")).toMatchObject({
        role: "measure",
        unit: views.unit,
        type: "integer",
      });
      expect(output.metadata).toMatchObject({
        precision: "exact",
        provenance: "derived",
      });
      expect(output.totals).toBeUndefined();
      expect(output.metadata.analysis).toBeUndefined();
      expect(trace.preparedSql).toHaveLength(before);
    } finally {
      db.close();
    }
  });

  it("retains independent UTC instants for both observed New York fall-back hours", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env } = createFixture(trace);
    try {
      const start = Date.UTC(2026, 10, 1, 5);
      const end = Date.UTC(2026, 10, 1, 7);
      const first = start + 30 * 60_000 + 123;
      const second = first + 3_600_000;
      const insert = db.prepare(
        "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status,hostname) VALUES(1,'a',?1,?1,?1,'/',?2,?2,'complete','fixture.test')",
      );
      insert.run("fold-first", first);
      insert.run("fold-second", second);
      insert.run("fold-exclusive", end);
      const chosen = config([
        {
          kind: "explore",
          id: "Hourly",
          source: a,
          context,
          definition: {
            source: "visit",
            interval: "hour",
            dimensions: [
              { id: "Hour", field: { kind: "visit", field: "visitedAt" } },
            ],
            measures: [{ id: "Views", operation: "metric", metric: "views" }],
          },
        },
      ]);
      const source = await readPrivateCanvasCardData(
        new Request(request),
        env,
        {
          session: claims("member"),
          dashboardTeamId: "t",
          config: chosen,
          card: chosen.cards[0]!,
          timeRange: {
            kind: "absolute",
            from: new Date(start).toISOString(),
            to: new Date(end).toISOString(),
            timeZone: "America/New_York",
          },
          nowMs,
        },
      );
      const native = get(source.datasets, "Hourly");
      const before = trace.preparedSql.length;
      const read = executeCanvasTransforms(
        [native],
        [
          cast("UTC", "Hourly", "Hour", "Iso", "epoch-ms-to-utc"),
          cast("Timestamp", "UTC", "Iso", "Back", "utc-to-epoch-ms"),
        ],
      );
      if (!read.ok) throw new Error(JSON.stringify(read.issue));
      const oracle = db
        .prepare(
          `WITH observed AS (
        SELECT (started_at / 3600000) * 3600000 AS epoch, COUNT(*) AS n
        FROM visits WHERE site_pk=1 AND started_at>=? AND started_at<?
        GROUP BY epoch
      ) SELECT epoch, n, strftime('%Y-%m-%dT%H:%M:%S', epoch / 1000, 'unixepoch') ||
          '.' || printf('%03d', epoch % 1000) || 'Z' AS iso FROM observed ORDER BY epoch`,
        )
        .all(start, end);
      expect(oracle.map(({ iso }) => iso)).toEqual([
        "2026-11-01T05:00:00.000Z",
        "2026-11-01T06:00:00.000Z",
      ]);
      const output = read.datasets.get("Timestamp")!;
      expect(
        output.rows.map(({ key, values }) => [
          key,
          values.Hour,
          values.Iso,
          values.Back,
          values.Views,
        ]),
      ).toEqual(
        oracle.map(({ epoch, n, iso }) => [
          [datasetValue(epoch as number)],
          datasetValue(epoch as number),
          datasetValue(iso as string),
          datasetValue(epoch as number),
          datasetValue(n as number),
        ]),
      );
      expect(output.metadata.window?.timeZone).toBe("America/New_York");
      const back = output.columns.find(({ id }) => id === "Back");
      expect(back).toMatchObject({
        role: "dimension",
        type: "instant",
        unit: "epoch-ms",
      });
      expect(back?.dimensionIdentity).toBeUndefined();
      expect(trace.preparedSql).toHaveLength(before);
    } finally {
      db.close();
    }
  });
});

describe("internal Canvas current-only demand proof on native SQLite", () => {
  const member = claims("member");
  const ownRequest = () => new Request(request);
  // Derived from ["string","US"] and the existing Views measure id. This is
  // an asserted actual pivot key, not a fabricated column on an empty dataset.
  const us = "p-cff67d0fe2bf98d8";
  const missingValidPivotId = "p-9239c3a82749eea8";
  const visit = (id: string, siteId = "a", filterDsl?: string) => ({
    kind: "explore",
    id,
    source: { type: "site", siteId },
    context: { ...context, ...(filterDsl ? { filterDsl } : {}) },
    definition: {
      source: "visit",
      dimensions: [
        { id: "Path", field: { kind: "visit", field: "pathname" } },
        { id: "Country", field: { kind: "visit", field: "country" } },
      ],
      measures: [{ id: "Views", operation: "metric", metric: "views" }],
    },
  });
  const scalar = (id: string, siteId = "a") => {
    const query = visit(id, siteId);
    return { ...query, definition: { ...query.definition, dimensions: [] } };
  };
  const align = (
    id: string,
    left: string,
    right: string,
    alias = "RightViews",
  ) => ({
    kind: "align",
    id,
    inputs: [left, right],
    params: {
      mode: "inner",
      keys: [],
      matchAbsent: "never",
      broadcast: "right",
      rightFields: [{ fieldId: "Views", as: alias }],
    },
  });
  const project = (
    id: string,
    input: string,
    fieldId: string,
    as?: string,
  ) => ({
    kind: "project" as const,
    id,
    inputs: [input],
    params: { fields: [{ fieldId, ...(as ? { as } : {}) }] },
  });
  const pivot = (id: string, rowFields: readonly string[]) => ({
    kind: "pivot",
    id,
    inputs: ["shared"],
    params: { rowFields, columnField: "Country", measures: ["Views"] },
  });
  const factReads = (trace: SqliteD1Trace) =>
    trace.preparedSql.filter((sql) => /\bFROM\s+"?visits\b/i.test(sql));
  const principal = { session: member, dashboardTeamId: "t", timeRange, nowMs };

  it("shares a live native query and intermediate, skips dead leaves, and isolates runtime and grant failures", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env, doRead } = createFixture(trace);
    try {
      const chosen = config(
        [
          visit("visits"),
          visit("twin"),
          visit("denied", "b"),
          visit("dead", "c"),
          {
            kind: "realtime",
            id: "unusedLive",
            definitionId: "realtime.active-visitors",
            shape: "scalar",
            source: a,
            context,
          },
        ],
        "",
        [
          {
            kind: "project",
            id: "shared",
            inputs: ["visits"],
            params: {
              fields: ["Path", "Country", "Views"].map((fieldId) => ({
                fieldId,
              })),
            },
          },
          pivot("pivoted", ["Path"]),
          project("us", "pivoted", us, "UsViews"),
          project("onlyPaths", "shared", "Path"),
          pivot("duplicate", []),
          project("blocked", "duplicate", "p-cff67d0fe2bf98d8"),
          project("notObserved", "pivoted", missingValidPivotId, "NoRows"),
          project("deniedProjection", "denied", "Views"),
          project("deadProjection", "dead", "Views"),
        ],
      );
      const execute = vi.fn();
      const result = await readPrivateCanvasDemandProof(
        ownRequest(),
        env,
        {
          ...principal,
          config: chosen,
          card: chosen.cards[0]!,
          scheduler: createCanvasRequestScheduler({ onExecute: execute }),
        },
        [
          { datasetId: "us", fieldId: "UsViews" },
          { datasetId: "onlyPaths", fieldId: "Path" },
          { datasetId: "twin", fieldId: "Views" },
          { datasetId: "blocked", fieldId: us },
          { datasetId: "notObserved", fieldId: "NoRows" },
          { datasetId: "deniedProjection", fieldId: "Views" },
        ],
      );
      if (!result.ok) throw new Error(JSON.stringify(result.issue));
      expect(result.queriesExecuted).toBe(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(factReads(trace)).toHaveLength(2);
      expect(trace.bindings.some((args) => args.includes("c"))).toBe(false);
      expect(doRead).not.toHaveBeenCalled();
      expect(
        [...result.nodes].map(([id, outcome]) => [id, outcome.status]),
      ).toEqual([
        ["visits", "success"],
        ["twin", "success"],
        ["denied", "failed"],
        ["dead", "skipped"],
        ["unusedLive", "skipped"],
        ["shared", "success"],
        ["pivoted", "success"],
        ["us", "success"],
        ["onlyPaths", "success"],
        ["duplicate", "failed"],
        ["blocked", "blocked"],
        ["notObserved", "failed"],
        ["deniedProjection", "blocked"],
        ["deadProjection", "skipped"],
      ]);
      expect(result.nodes.get("denied")).toEqual({
        status: "failed",
        code: "capability-denied",
      });
      expect(result.nodes.get("duplicate")).toMatchObject({
        code: "non_unique_key",
        issue: { path: ["transforms", 4] },
      });
      expect(result.nodes.get("blocked")).toEqual({
        status: "blocked",
        dependencyId: "duplicate",
      });
      expect(
        result.roots.map(({ availability, status, code }) => [
          availability,
          status,
          code,
        ]),
      ).toEqual([
        ["deferred", "success", undefined],
        ["known", "success", undefined],
        ["known", "success", undefined],
        ["deferred", "blocked", undefined],
        ["deferred", "failed", "unknown_field"],
        ["known", "blocked", undefined],
      ]);
      const actual = result.nodes.get("us");
      if (actual?.status !== "success") throw new Error("No US branch");
      const oracle = db
        .prepare(
          "SELECT count(*) AS n FROM visits WHERE site_pk=1 AND country='US' AND started_at>=? AND started_at<?",
        )
        .get(startMs, nowMs);
      expect(oracle?.n).toBe(2);
      expect(actual.dataset.rows.map(({ values }) => values.UsViews)).toEqual([
        datasetValue(1),
        datasetValue(1),
      ]);

      // The ordinary full editor read still materializes all queries, but a
      // failed transformation cannot erase independent, authorized results.
      const original = await readPrivateCanvasCardData(ownRequest(), env, {
        ...principal,
        config: chosen,
        card: chosen.cards[0]!,
      });
      expect(original.queriesExecuted).toBe(2);
      expect(
        original.queries.map(({ queryId, status }) => [queryId, status]),
      ).toEqual([
        ["visits", "ok"],
        ["twin", "ok"],
        ["denied", "error"],
        ["dead", "error"],
        ["unusedLive", "ok"],
      ]);
      expect(original.status).toBe("partial");
      expect(original.datasets.map(({ id }) => id)).toEqual([
        "visits",
        "twin",
        "unusedLive",
        "shared",
        "pivoted",
        "us",
        "onlyPaths",
      ]);
      expect(get(original.datasets, "us").rows).toEqual(actual.dataset.rows);
      expect(
        original.transformIssues.map(({ side, issue: { path, code } }) => [
          side,
          path[1],
          code,
        ]),
      ).toEqual([
        ["current", 4, "non_unique_key"],
        ["current", 5, "unknown_dataset"],
        ["current", 6, "unknown_field"],
        ["current", 7, "unknown_dataset"],
        ["current", 8, "unknown_dataset"],
      ]);
      expect(doRead).toHaveBeenCalledTimes(1);
      // A valid sibling authored after both a failure and its blocked child
      // must produce the same signed, typed result, not a zero or an empty table.
      const originalCard = chosen.cards[0]!;
      const late = await readPrivateCanvasCardData(ownRequest(), env, {
        ...principal,
        config: chosen,
        card: {
          ...originalCard,
          transforms: [
            ...originalCard.transforms,
            project("late", "shared", "Path", "PathAfterFailure"),
          ],
        },
      });
      expect(late.status).toBe("partial");
      expect(
        get(late.datasets, "late").rows.map(
          ({ values }) => values.PathAfterFailure,
        ),
      ).toEqual(
        get(original.datasets, "onlyPaths").rows.map(
          ({ values }) => values.Path,
        ),
      );
    } finally {
      db.close();
    }
  });

  it("rejects provably unknown fields, duplicate aliases, invalid dead topology and non-current scope before any preparation", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env } = createFixture(trace);
    try {
      const chosen = config([visit("visits")], "", [
        {
          ...project("duplicate", "visits", "Views", "same"),
          params: {
            fields: [
              { fieldId: "Views", as: "same" },
              { fieldId: "Path", as: "same" },
            ],
          },
        },
        project("typo", "visits", "NotAColumn"),
      ]);
      const base = { ...principal, config: chosen, card: chosen.cards[0]! };
      const read = (
        roots: Parameters<typeof readPrivateCanvasDemandProof>[3],
      ) => readPrivateCanvasDemandProof(ownRequest(), env, base, roots);
      await expect(
        read([{ datasetId: "duplicate", fieldId: "same" }]),
      ).resolves.toMatchObject({
        ok: false,
        issue: {
          code: "duplicate_field",
          path: ["transforms", 0, "params", "fields", 1, "as"],
        },
      });
      await expect(
        read([{ datasetId: "typo", fieldId: "NotAColumn" }]),
      ).resolves.toMatchObject({
        ok: false,
        issue: {
          code: "unknown_field",
          path: ["transforms", 1, "params", "fields", 0, "fieldId"],
        },
      });
      await expect(
        read([{ datasetId: "undefined", fieldId: "Views" }]),
      ).resolves.toMatchObject({
        ok: false,
        issue: { code: "unknown_dataset", path: ["roots", 0, "datasetId"] },
      });
      await expect(read([])).resolves.toMatchObject({
        ok: false,
        issue: { code: "invalid_transform", path: ["roots"] },
      });
      const invalidCard = {
        ...base.card,
        transforms: [
          ...base.card.transforms,
          {
            id: "deadInvalid",
            kind: "project" as const,
            inputs: ["missing"],
            params: { fields: [{ fieldId: "Views" }] },
          },
        ],
      };
      const root = [{ datasetId: "visits", fieldId: "Views" }];
      await expect(
        readPrivateCanvasDemandProof(
          ownRequest(),
          env,
          { ...base, card: invalidCard },
          root,
        ),
      ).resolves.toMatchObject({
        ok: false,
        issue: {
          code: "invalid_transform",
          path: ["transforms", "2", "inputs"],
        },
      });
      await expect(
        readPrivateCanvasDemandProof(
          ownRequest(),
          env,
          {
            ...base,
            reference: { mode: "previous" },
          },
          root,
        ),
      ).resolves.toMatchObject({ ok: false, issue: { path: ["queries"] } });
      expect(trace.preparedSql).toEqual([]);
    } finally {
      db.close();
    }
  });

  function seedMoreSites(db: DatabaseSync, ids: readonly string[]) {
    const site = db.prepare(
      "INSERT INTO sites(id,team_id,name,domain,created_at) VALUES (?,'t',?, ?,0)",
    );
    const identity = db.prepare(
      "INSERT INTO site_identities(site_pk,site_id) VALUES (?,?)",
    );
    const visit = db.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,started_at,last_activity_at,duration_ms,status,pathname,hostname) VALUES (?1,?2,?3,?3,?3,?4,?4,0,'complete','/','fixture.test')",
    );
    for (const [index, id] of ids.entries()) {
      site.run(id, id, id + ".test");
      identity.run(100 + index, id);
      visit.run(100 + index, id, "seed-" + id, startMs + 1);
    }
  }

  function nativeGuardGate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  function holdNativeGuard(env: Env) {
    const prepare = env.DB.prepare.bind(env.DB);
    const gate = new Map<string, ReturnType<typeof nativeGuardGate>>();
    const seen: string[] = [];
    let active = 0;
    let max = 0;
    vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!/SELECT count\(\*\) AS n FROM \(SELECT 1 FROM visits/i.test(sql))
        return statement;
      let site = "";
      const bind = statement.bind.bind(statement);
      const all = statement.all.bind(statement);
      statement.bind = (...values: unknown[]) => {
        site = String(values[0]);
        return bind(...values);
      };
      statement.all = async function <T>() {
        const waiting = gate.get(site) ?? nativeGuardGate();
        gate.set(site, waiting);
        seen.push(site);
        active++;
        max = Math.max(max, active);
        try {
          await waiting.promise;
          return await all<T>();
        } finally {
          active--;
        }
      };
      return statement;
    });
    return {
      seen,
      active: () => active,
      max: () => max,
      release(site: string) {
        const waiting = gate.get(site) ?? nativeGuardGate();
        gate.set(site, waiting);
        waiting.release();
      },
    };
  }

  it("dispatches at most four real guards, commits ready Align before an unrelated held leaf and preserves authored cap/order", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env } = createFixture(trace);
    const otherSites = ["d", "e", "f", "g", "h", "i", "j"];
    const guards = holdNativeGuard(env);
    const execute = vi.fn();
    const scheduler = createCanvasRequestScheduler({
      onExecute: execute,
      retainSettled: true,
    });
    const subscriptions = vi.spyOn(scheduler, "request");
    try {
      seedMoreSites(db, otherSites);
      const chosen = config(
        [
          scalar("a"),
          scalar("twin"),
          scalar("b", "b"),
          ...otherSites.map((id) => scalar(id, id)),
        ],
        "",
        [align("paired", "a", "b")],
      );
      const pending = readPrivateCanvasDemandProof(
        ownRequest(),
        env,
        {
          ...principal,
          session: claims("owner"),
          config: chosen,
          card: chosen.cards[0]!,
          scheduler,
        },
        [
          { datasetId: "paired", fieldId: "RightViews" },
          { datasetId: "twin", fieldId: "Views" },
          ...otherSites.map((datasetId) => ({ datasetId, fieldId: "Views" })),
        ],
      );
      await vi.waitFor(() =>
        expect([...guards.seen].sort()).toEqual(["a", "b", "d", "e"]),
      );
      expect(guards.max()).toBe(4);
      // Finish the right-hand input first and leave unrelated d held.
      guards.release("b");
      await vi.waitFor(() => expect(guards.seen).toContain("f"));
      guards.release("a");
      await vi.waitFor(() => expect(guards.seen).toContain("g"));
      for (const id of ["e", "f", "g", "h", "i"]) guards.release(id);
      await vi.waitFor(() => expect(guards.active()).toBe(1));
      guards.release("d");
      const result = await pending;
      if (!result.ok) throw new Error(JSON.stringify(result.issue));
      expect(result.queriesExecuted).toBe(8);
      expect(guards.max()).toBe(4);
      expect([...guards.seen].sort()).toEqual([
        "a",
        "b",
        "d",
        "e",
        "f",
        "g",
        "h",
        "i",
      ]);
      expect(
        subscriptions.mock.calls.map(([, operation]) => operation[1]),
      ).toEqual(["a", "b", "d", "e", "f", "g", "h", "i"]);
      expect(execute).toHaveBeenCalledTimes(8);
      expect(factReads(trace)).toHaveLength(16);
      const order = result.settlementOrder!;
      expect(order.indexOf("paired")).toBeGreaterThan(order.indexOf("a"));
      expect(order.indexOf("paired")).toBeGreaterThan(order.indexOf("b"));
      expect(order.indexOf("paired")).toBeLessThan(order.indexOf("d"));
      expect(result.nodes.get("paired")?.status).toBe("success");
      expect(result.nodes.get("j")).toEqual({
        status: "failed",
        code: "query_budget_exceeded",
      });
      expect([...result.nodes.keys()]).toEqual([
        "a",
        "twin",
        "b",
        ...otherSites,
        "paired",
      ]);
    } finally {
      for (const id of ["a", "b", ...otherSites]) guards.release(id);
      db.close();
    }
  });

  it("shares both pending and settled authorized scalar reads for the same request", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env } = createFixture(trace);
    const guards = holdNativeGuard(env);
    try {
      const chosen = config([scalar("a"), scalar("b", "b")], "", [
        align("paired", "a", "b"),
      ]);
      const ownerRequest = ownRequest();
      const execute = vi.fn();
      const scheduler = createCanvasRequestScheduler({
        onExecute: execute,
        retainSettled: true,
      });
      const subscribed = vi.spyOn(scheduler, "request");
      const read = () =>
        readPrivateCanvasDemandProof(
          ownerRequest,
          env,
          {
            ...principal,
            session: claims("owner"),
            config: chosen,
            card: chosen.cards[0]!,
            scheduler,
          },
          [{ datasetId: "paired", fieldId: "RightViews" }],
        );
      const first = read();
      await vi.waitFor(() =>
        expect([...guards.seen].sort()).toEqual(["a", "b"]),
      );
      const twin = read();
      await vi.waitFor(() => expect(subscribed).toHaveBeenCalledTimes(4));
      expect(execute).toHaveBeenCalledTimes(2);
      guards.release("a");
      guards.release("b");
      const results = [...(await Promise.all([first, twin])), await read()];
      for (const result of results) {
        expect(result).toMatchObject({
          ok: true,
          roots: [{ status: "success" }],
        });
      }
      expect(subscribed).toHaveBeenCalledTimes(6);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(factReads(trace)).toHaveLength(4);
    } finally {
      guards.release("a");
      guards.release("b");
      db.close();
    }
  });

  it("does not begin queued provider reads after the internal owning request cancels", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env } = createFixture(trace);
    const guards = holdNativeGuard(env);
    const controller = new AbortController();
    const sites = ["a", "b", "d", "e", "f", "g"];
    try {
      seedMoreSites(db, sites.slice(2));
      const chosen = config(
        sites.map((id) => scalar(id, id)),
        "",
        [align("paired", "a", "b")],
      );
      const execute = vi.fn();
      const scheduler = createCanvasRequestScheduler({ onExecute: execute });
      const subscriptions = vi.spyOn(scheduler, "request");
      const pending = readPrivateCanvasDemandProof(
        new Request(request, { signal: controller.signal }),
        env,
        {
          ...principal,
          session: claims("owner"),
          config: chosen,
          card: chosen.cards[0]!,
          scheduler,
        },
        [
          { datasetId: "paired", fieldId: "RightViews" },
          ...sites
            .slice(2)
            .map((datasetId) => ({ datasetId, fieldId: "Views" })),
        ],
      );
      await vi.waitFor(() =>
        expect([...guards.seen].sort()).toEqual(["a", "b", "d", "e"]),
      );
      controller.abort();
      const result = await pending;
      if (!result.ok) throw new Error(JSON.stringify(result.issue));
      for (const id of ["f", "g"])
        expect(result.nodes.get(id)).toEqual({
          status: "failed",
          code: "request-cancelled",
        });
      expect(result.nodes.get("paired")?.status).toBe("blocked");
      for (const id of sites) guards.release(id);
      await vi.waitFor(() => expect(guards.active()).toBe(0));
      expect([...guards.seen].sort()).toEqual(["a", "b", "d", "e"]);
      expect(
        subscriptions.mock.calls.map(([, operation]) => operation[1]),
      ).toEqual(sites);
      expect(execute).toHaveBeenCalledTimes(4);
      expect(factReads(trace)).toHaveLength(4);
    } finally {
      controller.abort();
      for (const id of sites) guards.release(id);
      db.close();
    }
  });

  it("aligns exact native current scalars with two real authorized dependencies", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env } = createFixture(trace);
    try {
      const chosen = config(
        [scalar("a"), scalar("b", "b"), scalar("foreign", "c"), scalar("twin")],
        "",
        [
          project("left", "a", "Views", "LeftViews"),
          align("pair", "left", "b"),
          align("blockedPair", "twin", "foreign"),
        ],
      );
      const result = await readPrivateCanvasDemandProof(
        ownRequest(),
        env,
        {
          ...principal,
          session: claims("owner"),
          config: chosen,
          card: chosen.cards[0]!,
        },
        [
          { datasetId: "pair", fieldId: "LeftViews" },
          { datasetId: "pair", fieldId: "RightViews" },
          { datasetId: "blockedPair", fieldId: "Views" },
          { datasetId: "twin", fieldId: "Views" },
        ],
      );
      if (!result.ok) throw new Error(JSON.stringify(result.issue));
      expect(result.queriesExecuted).toBe(2);
      expect(factReads(trace)).toHaveLength(4);
      const pair = result.nodes.get("pair");
      if (pair?.status !== "success") throw new Error(JSON.stringify(pair));
      const oracle = db
        .prepare(
          "SELECT site_pk, count(*) AS n FROM visits WHERE site_pk IN (1,2) AND started_at>=? AND started_at<? GROUP BY site_pk ORDER BY site_pk",
        )
        .all(startMs, nowMs);
      expect(oracle.map(({ n }) => n)).toEqual([3, 1]);
      expect(pair.dataset.rows).toEqual([
        {
          key: [],
          values: { LeftViews: datasetValue(3), RightViews: datasetValue(1) },
        },
      ]);
      expect(result.nodes.get("blockedPair")).toEqual({
        status: "blocked",
        dependencyId: "foreign",
      });
      expect(result.nodes.get("foreign")).toEqual({
        status: "failed",
        code: "capability-denied",
      });
    } finally {
      db.close();
    }
  });

  it("refuses the scalar demand lane on a filtered/different scope or unsafe Align definition before facts", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env } = createFixture(trace);
    try {
      const variants = [
        config([scalar("a"), scalar("b")], 'page.path eq "/start"', [
          align("pair", "a", "b"),
        ]),
        config([scalar("a"), scalar("b")], "", [
          align("pair", "a", "b", "Views"),
        ]),
        config([scalar("a"), visit("b")], "", [align("pair", "a", "b")]),
      ];
      for (const [ix, chosen] of variants.entries()) {
        await expect(
          readPrivateCanvasDemandProof(
            ownRequest(),
            env,
            {
              ...principal,
              config: chosen,
              card: chosen.cards[0]!,
            },
            [{ datasetId: "pair", fieldId: "Views" }],
          ),
        ).resolves.toMatchObject({
          ok: false,
          issue: {
            code: ["incompatible_keys", "duplicate_field", "unsupported_shape"][
              ix
            ],
          },
        });
      }
      const chosen = config([scalar("a"), scalar("b")], "", [
        align("pair", "a", "b"),
      ]);
      await expect(
        readPrivateCanvasDemandProof(
          ownRequest(),
          env,
          {
            ...principal,
            dashboardTeamId: null,
            config: chosen,
            card: chosen.cards[0]!,
          },
          [{ datasetId: "pair", fieldId: "Views" }],
        ),
      ).resolves.toMatchObject({
        ok: false,
        issue: { code: "unsupported_shape" },
      });
      expect(trace.preparedSql).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("retains the true eight-read cap on live distinct operations and counts no skipped query", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env } = createFixture(trace);
    try {
      const live = Array.from({ length: 9 }, (_, index) =>
        visit("q" + index, "a", 'page.path eq "/match-' + index + '"'),
      );
      const chosen = config([visit("dead"), ...live]);
      const execute = vi.fn();
      const result = await readPrivateCanvasDemandProof(
        ownRequest(),
        env,
        {
          ...principal,
          config: chosen,
          card: chosen.cards[0]!,
          scheduler: createCanvasRequestScheduler({ onExecute: execute }),
        },
        live.map(({ id }) => ({ datasetId: id, fieldId: "Views" })),
      );
      if (!result.ok) throw new Error(JSON.stringify(result.issue));
      expect(result.queriesExecuted).toBe(8);
      expect(execute).toHaveBeenCalledTimes(8);
      expect(factReads(trace)).toHaveLength(16);
      expect(result.nodes.get("dead")).toEqual({ status: "skipped" });
      expect(result.nodes.get("q8")).toEqual({
        status: "failed",
        code: "query_budget_exceeded",
      });
      expect(result.roots.map(({ status }) => status)).toEqual([
        "success",
        "success",
        "success",
        "success",
        "success",
        "success",
        "success",
        "success",
        "failed",
      ]);
    } finally {
      db.close();
    }
  });
});

describe("reading only what one filter step keeps (SQLite)", () => {
  const day = 86_400_000;
  const to = Date.parse("2026-12-16T00:00:00Z");
  const from = to - 12 * day;
  const window = {
    kind: "absolute",
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    timeZone: "UTC",
  } as const;
  const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
  const { db, env } = createFixture(trace);
  const insert = db.prepare(`INSERT INTO visits
    (site_pk,site_id,visit_id,session_id,visitor_id,started_at,last_activity_at,duration_ms,status,pathname,hostname,country)
    VALUES(1,'a',?1,?2,?3,?4,?4,?5,'complete',?6,'fixture.test',?7)`);
  const codes = [
    ..."DE FR GB CA CN JP KR IN BR MX ES IT NL SE NO FI DK PL PT IE".split(" "),
    // Spellings the exact step tells apart from "US", and an unknown one.
    ...["US", " US", "us", ""],
  ];
  let n = 0;
  for (let d = 0; d < 12; d++)
    for (const [c, code] of codes.entries())
      for (let copy = 0; copy < 1 + ((d + c) % 3); copy++) {
        n++;
        // Sessions and visitors span countries, days and pages.
        insert.run(
          "x" + n,
          "session" + (n % 37),
          "visitor" + (n % 23),
          from + d * day + copy * 3_600_000,
          n % 5 ? 100 * (n % 11) : null,
          n % 4 ? "/Home page" : "/home page",
          code,
        );
      }
  afterAll(() => db.close());

  const eq = (fieldId: string, value: string | number) => ({
    fieldId,
    operator: "eq",
    value,
  });
  const metric = (id: string) => ({ id, operation: "metric", metric: id });
  const measures = [
    ...["views", "sessions", "visitors", "viewsPerSession"].map(metric),
    {
      id: "time",
      operation: "avg",
      field: { kind: "visit", field: "durationMs" },
    },
  ];
  const at = { id: "at", field: { kind: "visit", field: "visitedAt" } };
  const country = { id: "country", field: { kind: "visit", field: "country" } };
  const page = { id: "page", field: { kind: "visit", field: "pathname" } };
  const chosen = (
    predicates: readonly object[],
    change: {
      definition?: object;
      context?: object;
      mode?: string;
      steps?: readonly object[];
      shown?: string;
    } = {},
  ) =>
    config(
      [
        {
          id: "q",
          kind: "explore",
          source: a,
          context: { ...context, ...change.context },
          definition: {
            source: "visit",
            dimensions: [at, country],
            interval: "day",
            measures,
            ...change.definition,
          },
        },
      ],
      "",
      [
        {
          id: "kept",
          kind: "filter",
          inputs: ["q"],
          params: { mode: change.mode ?? "all", predicates },
        },
        ...(change.steps ?? []),
      ],
    );
  const read = async (
    spec: ReturnType<typeof config>,
    visibleOnly: boolean,
    shown = "kept",
    options: object = {},
  ) => {
    const card = {
      ...spec.cards[0]!,
      visualization: {
        mode: "preset",
        presetId: "table",
        presetVersion: 1,
        bindings: { measures: [{ datasetId: shown, fieldId: "views" }] },
      },
    } as unknown as (typeof spec.cards)[number];
    trace.preparedSql.length = 0;
    const result = await readPrivateCanvasCardData(
      new Request("https://app.test/api/private/dashboards/d"),
      env,
      {
        session: claims("owner"),
        dashboardTeamId: "t",
        config: spec,
        card,
        nowMs: to + day,
        timeRange: window,
        visibleOnly,
        ...options,
      },
    );
    const kept = result.datasets.find(({ id }) => id === "kept");
    if (kept?.kind !== "table") throw new Error(JSON.stringify(result.queries));
    return {
      result,
      kept,
      reads: result.queriesExecuted,
      sql: trace.preparedSql.filter((sql) => /\bqualified\b/.test(sql)).length,
    };
  };

  it("gives the same rows as reading every page, with fewer reads", async () => {
    for (const [spec, rows] of [
      [chosen([eq("country", "US")]), 12],
      [chosen([eq("country", " US")]), 12],
      [chosen([eq("country", "us")]), 12],
      [chosen([eq("country", "ZZ")]), 0],
      [
        chosen([
          eq("country", "US"),
          { fieldId: "views", operator: "gt", value: 1 },
        ]),
        8,
      ],
      [
        chosen([eq("country", "DE"), eq("page", "/Home page")], {
          definition: { dimensions: [at, country, page] },
        }),
        null,
      ],
    ] as const) {
      const every = await read(spec, false);
      const narrowed = await read(spec, true);
      expect(narrowed.kept).toEqual(every.kept);
      expect(narrowed.result.status).toBe("ok");
      if (rows !== null) expect(narrowed.kept.rows).toHaveLength(rows);
      expect(every.reads).toBeGreaterThanOrEqual(3);
      // A value the filter language would trim is read page by page instead.
      const value = JSON.stringify(spec.cards[0]!.transforms[0]!.params);
      const pushed = !value.includes('" US"');
      expect(narrowed.reads).toBe(pushed ? 2 : every.reads);
      expect(narrowed.sql).toBe(pushed ? 2 : every.sql);
    }
    // An independent count, straight from the table.
    const { kept } = await read(chosen([eq("country", "US")]), true);
    const direct = db
      .prepare(
        `SELECT CAST((started_at - ?1) / ${day} AS INTEGER) AS d, count(*) AS views,
          count(DISTINCT session_id) AS sessions, count(DISTINCT visitor_id) AS visitors
        FROM visits WHERE site_pk=1 AND country='US' AND started_at>=?1 AND started_at<?2
        GROUP BY d ORDER BY d`,
      )
      .all(from, to);
    expect(
      kept.rows.map(({ values }) =>
        ["at", "views", "sessions", "visitors"].map((id) => values[id]),
      ),
    ).toEqual(
      direct.map((row) => [
        datasetValue(from + Number(row.d) * day),
        ...[row.views, row.sessions, row.visitors].map((v) =>
          datasetValue(Number(v)),
        ),
      ]),
    );
    // What was read is a part of the site, so it carries no whole-site sums.
    const { result } = await read(chosen([eq("country", "US")]), true);
    const source = result.datasets.find(({ id }) => id === "q");
    if (source?.kind !== "table") throw new Error("Expected the query");
    expect(source.totals).toBeUndefined();
    expect(source.metadata.additivePartitionFields).toBeUndefined();
    expect(source.metadata.observedPeriods).toBeUndefined();
  });

  it("reads every page when one selected read could change the answer", async () => {
    const us = eq("country", "US");
    const sort = (input: string) => ({
      id: "sorted",
      kind: "sort",
      inputs: [input],
      params: {
        order: [{ fieldId: "views", direction: "asc", absent: "last" }],
      },
    });
    const group = {
      id: "whole",
      kind: "group",
      inputs: ["q"],
      params: {
        keys: ["at"],
        measures: [{ as: "views", fieldId: "views", operator: "sum" }],
      },
    };
    for (const [name, spec, shown] of [
      [
        "another step reads the query",
        chosen([us], {
          steps: [
            group,
            {
              id: "share",
              kind: "align",
              inputs: ["kept", "whole"],
              params: {
                mode: "left",
                matchAbsent: "never",
                broadcast: "none",
                keys: [{ left: "at", right: "at" }],
                rightFields: [{ fieldId: "views", as: "all" }],
              },
            },
          ],
        }),
        "share",
      ],
      [
        "either condition is enough",
        chosen([us, eq("country", "DE")], { mode: "any" }),
        "kept",
      ],
      [
        "another dimension stays open",
        chosen([us], { definition: { dimensions: [at, country, page] } }),
        "kept",
      ],
      [
        "a bounce needs the whole Session",
        chosen([us], {
          definition: { measures: [metric("views"), metric("bounceRate")] },
        }),
        "kept",
      ],
      [
        "too many periods for one page",
        chosen([us], { definition: { interval: "hour" } }),
        "kept",
      ],
      [
        "the query has its own filter",
        chosen([us], { context: { filterDsl: 'page.path eq "/Home page"' } }),
        "kept",
      ],
      ["a different condition", chosen([{ ...us, operator: "ne" }]), "kept"],
      ["a later step", chosen([us], { steps: [sort("kept")] }), "sorted"],
    ] as const) {
      const every = await read(spec, false, shown);
      const visible = await read(spec, true, shown);
      expect(visible.kept, name).toEqual(every.kept);
      if (name === "a later step") expect(visible.reads, name).toBe(2);
      else expect(visible.reads, name).toBe(every.reads);
      expect(every.reads, name).toBeGreaterThan(2);
    }
  });
});
