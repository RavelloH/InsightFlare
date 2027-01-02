// @vitest-environment node
import { DatabaseSync } from "node:sqlite";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { VISIT_DURATION_STATISTIC_FIELDS } from "@/lib/analytics/calculation";
import {
  canvasTransformSchema,
  executeCanvasTransforms,
  executeInternalScopedMetricDag,
} from "@/lib/analytics/canvas-transforms";
import {
  canvasRuntimeCumulativeMeanSchema,
  canvasRuntimeNormalizeVisitShareSchema,
  canvasRuntimeResampleSchema,
} from "@/lib/analytics/canvas-transforms-schema";
import { datasetValue, RawObservedVisitHours } from "@/lib/analytics/dataset";
import { createDatabaseRuntime } from "@/lib/db";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { createD1SiteQueryRuntime } from "@/lib/edge/analytics/composition/d1/create-site-runtime";
import {
  createD1TeamQueryRuntime,
  planD1PrivateRawFixedViews,
} from "@/lib/edge/analytics/composition/d1/create-team-runtime";
import {
  createQueryTime,
  prepareScopedQuery,
  type SiteId,
  siteQueryContext,
  type TeamId,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import {
  EventExploreParamsSchema,
  type EventExploreQuery,
} from "@/lib/edge/analytics/contract/operations/events";
import type {
  ExploreRow,
  VisitExploreQuery,
} from "@/lib/edge/analytics/contract/operations/explore";
import { createSemanticSubjectDomain } from "@/lib/edge/analytics/engine/semantic/subject";
import { createComparisonProviders } from "@/lib/edge/analytics/providers/d1/comparison";
import { mapOverviewAggregate } from "@/lib/edge/analytics/providers/d1/internal/core-mappers";
import { VISIT_SOURCE_COLUMNS } from "@/lib/edge/analytics/providers/d1/internal/core-sources";
import { queryAuthorizedEventExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-explore";
import { queryOverviewAndTrendForSitesFromHourlyRollupsPartial } from "@/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries";
import {
  queryLatestSiteActivity,
  queryOverviewAggregate,
  queryOverviewFromD1,
  queryTrendAggregate,
  queryTrendFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/overview";
import {
  queryTeamDashboardForTeam,
  queryTeamDimensionFromD1,
  queryTeamLatestActivityFromD1,
  queryTeamOverviewFromD1,
  queryTeamScopedCurrentFromD1,
  queryTeamSitesPageFromD1,
  queryTeamTrendFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/team";
import {
  queryAuthorizedVisitExploreFromD1,
  readRawObservedVisitHoursFromD1,
  readRawVisitSiteMetricPartitionsFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/visit-explore";
import { readTeamBreakdown } from "@/lib/edge/analytics/providers/d1/operations/team-breakdown";
import { readTeamOverview } from "@/lib/edge/analytics/providers/d1/operations/team-overview";
import { readTeamSites } from "@/lib/edge/analytics/providers/d1/operations/team-sites";
import { readTeamTimeseries } from "@/lib/edge/analytics/providers/d1/operations/team-timeseries";
import {
  runAggregationStep,
  type StepResult,
} from "@/lib/edge/events/aggregation/pipeline";
import { M3EventWriter } from "@/lib/edge/ingest/v2/writers/event-writer";
import { runHourlyAggregation } from "@/lib/edge/scheduled-tasks/hourly-rollup";
import type { Env } from "@/lib/edge/types";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";
import { createObservedOverviewViews } from "@/lib/realtime/coverage";

const filters = { version: 1 as const, root: null };
const window = {
  startMs: 100,
  endExclusiveMs: 300,
  nowMs: 400,
  timeZone: "UTC",
};
function fixture() {
  const db = new DatabaseSync(":memory:");
  const columns = VISIT_SOURCE_COLUMNS.split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  db.exec(`
CREATE TABLE site_identities(site_pk INTEGER PRIMARY KEY,site_id TEXT UNIQUE);
CREATE TABLE visits(${columns.map((col) => `${col} ${["site_pk", "started_at", "last_activity_at", "duration_ms"].includes(col) ? "INTEGER" : "TEXT"}`).join(",")});
CREATE TABLE events(
  event_pk INTEGER PRIMARY KEY,
  site_pk INTEGER NOT NULL,
  occurred_at INTEGER NOT NULL,
  visit_id TEXT,
  session_id TEXT,
  visitor_id TEXT
);
INSERT INTO site_identities VALUES (1,'a'),(2,'b');
INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,started_at,last_activity_at,duration_ms)
VALUES
(1,'a','a0','sa0','ua0',50,90,80),
(1,'a','a1','sa1','ua1',120,130,10),
(1,'a','a2','sa1','ua1',150,190,20),
(1,'a','a3','sa2','ua2',240,260,30),
(2,'b','b1','sb1','ub1',135,140,40),
(2,'b','b2','sb2','ub2',230,280,50),
(2,'b','b3','sb2','ub2',301,320,20);
`);
  const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
  return { db, trace, env: { DB: createSqliteD1Database(db, trace) } as Env };
}
describe("team-sites grouped Raw fallback equivalence (real SQLite)", () => {
  it("matches single-site Overview, including session dedup, bounces, duration and half-open windows", async () => {
    const f = fixture();
    try {
      const grouped = await queryTeamOverviewFromD1(
        f.env,
        ["a", "b"],
        window,
        undefined,
        filters,
      );
      expect(f.trace.preparedSql).toHaveLength(1);
      for (const id of ["a", "b"]) {
        const single = await queryOverviewFromD1(f.env, id, window, filters);
        expect(grouped.get(id)).toEqual(single);
      }
      expect(grouped.get("a")).toEqual({
        views: 3,
        sessions: 2,
        visitors: 2,
        bounces: 1,
        totalDuration: 60,
        durationViews: 3,
      });
      expect(grouped.get("b")).toEqual({
        views: 2,
        sessions: 2,
        visitors: 2,
        bounces: 2,
        totalDuration: 90,
        durationViews: 2,
      });
    } finally {
      f.db.close();
    }
  });

  it("matches single-site MAX(last_activity_at) and does not access unauthorized/empty-window sites", async () => {
    const f = fixture();
    try {
      const grouped = await queryTeamLatestActivityFromD1(
        f.env,
        ["a", "b", "missing"],
        window,
      );
      expect(f.trace.preparedSql).toHaveLength(1);
      expect(grouped.get("a")).toBe(260);
      expect(grouped.get("b")).toBe(280);
      expect(grouped.has("missing")).toBe(false);
      expect(grouped.has("outside")).toBe(false);
      for (const id of ["a", "b"]) {
        expect(grouped.get(id)).toBe(
          await queryLatestSiteActivity(f.env, id, window, filters),
        );
      }
      const noSites = await queryTeamLatestActivityFromD1(f.env, [], window);
      expect(noSites.size).toBe(0);
      expect(f.trace.preparedSql).toHaveLength(3);
    } finally {
      f.db.close();
    }
  });
});

const day = 86_400_000;
const from = Date.UTC(2026, 10, 1);
const twoDays = {
  startMs: from,
  endExclusiveMs: from + 2 * day,
  nowMs: from + 3 * day,
  timeZone: "UTC",
};

function crossSiteFixture(totalSites = 99) {
  const db = createMigratedDatabase();
  const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
  const ids = Array.from({ length: totalSites }, (_, i) => `site-${i + 1}`);
  db.exec(`
    INSERT INTO users(id,email,username,system_role)
      VALUES ('owner','owner@example.test','owner','user');
    INSERT INTO teams(id,name,slug,owner_user_id)
      VALUES ('team','Team','team','owner');
  `);
  const site = db.prepare(`INSERT INTO sites(id,team_id,name,domain,created_at)
    VALUES (?,'team','Same label',?,?)`);
  const identity = db.prepare(
    "INSERT INTO site_identities(site_pk,site_id) VALUES (?,?)",
  );
  const visit = db.prepare(`INSERT INTO visits(
    site_pk,site_id,visit_id,session_id,visitor_id,status,started_at,
    last_activity_at,pathname,hostname,duration_ms
  ) VALUES (?,?,?,'session','visitor','complete',?,?,?,?,?)`);
  for (const [index, id] of ids.entries()) {
    const pk = index + 1;
    const host = id + ".example.test";
    site.run(id, host, pk);
    identity.run(pk, id);
    if (pk !== 1 && pk !== 99) continue;
    for (let i = 0; i < 19; i++) {
      const started = from + (pk === 1 ? i % 2 : 0) * day + i;
      const path = i >= 10 ? "/x" : pk === 1 ? "/a" : "/b";
      const duration =
        pk === 1 ? (i === 0 ? 10 : null) : ([0, 2, 4][i] ?? null);
      visit.run(pk, id, `${id}-${i}`, started, started, path, host, duration);
    }
  }
  return {
    db,
    ids,
    trace,
    env: {
      DB: createSqliteD1Database(db, trace),
      MAIN_SECRET: "vitest-team-visit-fixture-not-a-real-secret",
    } as Env,
  };
}

describe("cross-site ranking, identity and duration against raw Visit facts", () => {
  let f: ReturnType<typeof crossSiteFixture>;
  beforeAll(() => {
    f = crossSiteFixture();
  });
  afterAll(() => {
    f?.db.close();
  });

  it("keeps both New York fall-back hours distinct with the same single and dual-window SQL budget", async () => {
    const folded = crossSiteFixture(100);
    try {
      const start = Date.parse("2026-11-01T05:00:00Z");
      const transition = Date.parse("2026-11-01T06:00:00Z");
      const end = Date.parse("2026-11-01T07:00:00Z");
      const halfHour = 30 * 60_000;
      const insert = folded.db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,started_at,last_activity_at,pathname,hostname
      ) VALUES (?, ?, ?, 'same-session', 'same-visitor', 'complete', ?, ?, '/', ?)`);
      for (const [id, site, at] of [
        ["first", 1, start + halfHour], // 01:30 UTC-04
        ["second", 99, transition + halfHour], // 01:30 UTC-05
        ["exclusive-end", 1, end],
        ["before", 99, start - 1],
        ["not-authorized", 2, transition],
        ["reference-1", 1, start - day + halfHour],
        ["reference-2", 99, transition - day + halfHour],
      ] as const) {
        const siteId = `site-${site}`;
        insert.run(site, siteId, `dst-${id}`, at, at, `${siteId}.example.test`);
      }
      // Independent oracle with explicit instant boundaries, not the shared planner.
      const oracle = (s: number, t: number, e: number) =>
        folded.db
          .prepare(
            `SELECT CASE WHEN started_at < ? THEN ? ELSE ? END AS bucket,
                    count(*) AS views FROM visits
                    WHERE site_pk IN (1,99) AND started_at >= ? AND started_at < ?
                    GROUP BY bucket ORDER BY bucket`,
          )
          .all(t, s, t, s, e);
      const expected = oracle(start, transition, end);
      expect(expected).toEqual([
        { bucket: start, views: 1 },
        { bucket: transition, views: 1 },
      ]);
      const resolved = (s: number, e: number) =>
        createQueryTime(s, e, "America/New_York", end + 2 * day);
      const ids = folded.ids.filter((id) => id !== "site-2");
      expect(ids).toHaveLength(99);
      const runtime = createD1TeamQueryRuntime({ env: folded.env });
      const input = {
        source: "visit",
        grain: "visit",
        context: teamQueryContext("team", "private-dashboard", ids),
        time: resolved(start, end),
        dimensions: [
          { id: "at", field: { kind: "visit", field: "visitedAt" } },
        ],
        interval: "hour",
        measures: [{ id: "views", operation: "metric", metric: "views" }],
        sort: { id: "at", direction: "asc" },
        page: { limit: 100 },
      } satisfies VisitExploreQuery;
      const rows = (items: readonly ExploreRow[]) =>
        items.map(({ dimensions, key, measures }) => {
          const at = dimensions.at;
          expect(at?.kind).toBe("value");
          expect(key).toBe(JSON.stringify([at]));
          return {
            bucket: at?.kind === "value" ? at.value : null,
            views: measures.views,
          };
        });
      for (const compare of [false, true]) {
        folded.trace.preparedSql.length = 0;
        folded.trace.bindings.length = 0;
        const result = await runtime.execute("explore", {
          ...input,
          ...(compare
            ? {
                comparison: { referenceTime: resolved(start - day, end - day) },
              }
            : {}),
        });
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error("DST Visit Explore failed");
        expect(rows(result.data.rows)).toEqual(expected);
        if (compare)
          expect(rows(result.data.comparison!.rows)).toEqual(
            oracle(start - day, transition - day, end - day),
          );
        else expect(result.data.comparison).toBeUndefined();
        expect(folded.trace.preparedSql).toHaveLength(compare ? 8 : 4);
        expect(
          Math.max(...folded.trace.bindings.map((args) => args.length)),
        ).toBe(100);
      }
    } finally {
      folded.db.close();
    }
  });

  it("returns the global winner even when it loses on both individual sites", async () => {
    const options = {
      env: f.env,
      teamId: "team",
      window: twoDays,
      dimension: "page.path",
      filters,
      limit: 1,
    };
    for (const [id, winner] of [
      ["site-1", "/a"],
      ["site-99", "/b"],
    ] as const) {
      const result = await readTeamBreakdown({
        ...options,
        allowedSiteIds: [id],
      });
      expect(result.items).toMatchObject([{ key: winner, views: 10 }]);
    }
    const oracle = f.db
      .prepare(
        `SELECT pathname AS key, count(*) AS views
      FROM visits WHERE started_at>=? AND started_at<? GROUP BY pathname
      ORDER BY views DESC, key LIMIT 1`,
      )
      .get(from, twoDays.endExclusiveMs);
    expect(oracle).toEqual({ key: "/x", views: 18 });
    expect((await readTeamBreakdown(options)).items).toEqual([
      { ...oracle, label: "/x", sessions: 2, visitors: 2 },
    ]);
  });

  it("keeps global totals identical at either side of the real unfiltered D1 bind boundary", async () => {
    for (const [size, binds] of [
      [97, [99]],
      [98, [100]],
      [99, [100, 3]],
    ] as const) {
      const selection = [...f.ids.slice(0, size - 1), "site-99"];
      f.trace.bindings.length = 0;
      f.trace.preparedSql.length = 0;
      const rows = await queryTeamDimensionFromD1(
        f.env,
        selection,
        twoDays,
        filters,
        "pathname",
      );
      expect(rows.map(({ value, views }) => [value, views])).toEqual([
        ["/x", 18],
        ["/a", 10],
        ["/b", 10],
      ]);
      expect(f.trace.bindings.map((args) => args.length)).toEqual(binds);
      expect(f.trace.preparedSql).toHaveLength(binds.length);
    }
  });

  const time = createQueryTime(
    from,
    twoDays.endExclusiveMs,
    "UTC",
    twoDays.nowMs,
  );
  function teamVisit(
    siteIds: readonly string[],
    overrides: Partial<VisitExploreQuery> = {},
  ) {
    return prepareScopedQuery("explore", {
      source: "visit",
      grain: "visit",
      context: teamQueryContext("team", "private-dashboard", siteIds),
      time,
      authorizationFingerprint: "fixture-team-access",
      dimensions: [{ id: "path", field: { kind: "visit", field: "pathname" } }],
      measures: [{ id: "pv", operation: "metric", metric: "views" }],
      sort: { id: "pv", direction: "desc" },
      ...overrides,
    } satisfies VisitExploreQuery);
  }

  it("executes the bounded Visit slice from the canonical team runtime", async () => {
    const runtime = createD1TeamQueryRuntime({ env: f.env });
    const input = teamVisit(f.ids, { page: { limit: 1 } });
    const result = await runtime.execute("explore", input);
    expect(result).toMatchObject({
      ok: true,
      data: {
        source: "visit",
        rows: [
          {
            dimensions: { path: { kind: "value", value: "/x" } },
            measures: { pv: 18 },
          },
        ],
      },
    });

    f.trace.preparedSql.length = 0;
    const denied = await runtime.execute("explore", {
      context: teamQueryContext("team", "api-v1", f.ids),
      time: input.time,
      source: "event",
      grain: "event",
      measures: [{ id: "events", operation: "count", entity: "event" }],
      dimensions: [],
    });
    expect(denied).toMatchObject({
      ok: false,
      error: { kind: "capability-denied", capability: "explore" },
    });
    expect(f.trace.preparedSql).toHaveLength(0);
  });

  it("ranks by globally merged Visit counts before making a cursor and binds it to the allowed set", async () => {
    const input = teamVisit(f.ids, { page: { limit: 1 } });
    const first = await queryAuthorizedVisitExploreFromD1(f.env, input, {});
    expect(first.value).toMatchObject({
      rows: [
        {
          dimensions: { path: { kind: "value", value: "/x" } },
          measures: { pv: 18 },
        },
      ],
      pagination: { hasMore: true, returned: 1 },
    });
    const cursor = first.value.pagination.nextCursor;
    expect(cursor).toEqual(expect.any(String));
    const second = await queryAuthorizedVisitExploreFromD1(
      f.env,
      teamVisit([...f.ids, f.ids[0]!].reverse(), {
        page: { limit: 1, cursor },
      }),
      {},
    );
    expect(second.value).toMatchObject({
      rows: [
        {
          dimensions: { path: { kind: "value", value: "/a" } },
          measures: { pv: 10 },
        },
      ],
      pagination: { hasMore: true, returned: 1 },
    });
    f.trace.preparedSql.length = 0;
    await expect(
      queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(f.ids.slice(0, -1), { page: { limit: 1, cursor } }),
        {},
      ),
    ).rejects.toMatchObject({ cursorKind: "visit-explore" });
    expect(f.trace.preparedSql).toHaveLength(0);
  });

  it("uses physical set reads within the real D1 bind boundaries instead of one Explore per site", async () => {
    for (const [size, expectedBindings] of [
      [97, [99, 99]],
      [98, [100, 100]],
      [99, [100, 100, 3, 3]],
    ] as const) {
      const selected = [...f.ids.slice(0, size - 1), "site-99"];
      f.trace.preparedSql.length = 0;
      f.trace.bindings.length = 0;
      const { value } = await queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(selected),
        {},
      );
      expect(
        value.rows.map((row) => [row.dimensions.path, row.measures.pv]),
      ).toEqual([
        [{ kind: "value", value: "/x" }, 18],
        [{ kind: "value", value: "/a" }, 10],
        [{ kind: "value", value: "/b" }, 10],
      ]);
      expect(f.trace.bindings.map((args) => args.length)).toEqual(
        expectedBindings,
      );
      expect(f.trace.preparedSql).toHaveLength(expectedBindings.length);
    }
  });

  it("uses stable site IDs in grouped/compared rows and reuses the existing scoped Visit qualification", async () => {
    const selected = ["site-1", "site-99"];
    const dimensions = [
      { id: "project", field: { kind: "visit", field: "site" } },
    ] as const;
    const input = teamVisit(selected, {
      dimensions,
      comparison: {
        referenceTime: createQueryTime(
          from + day,
          twoDays.endExclusiveMs,
          "UTC",
          twoDays.nowMs,
        ),
      },
      time: createQueryTime(from, from + day, "UTC", twoDays.nowMs),
      filters: parseFilterDsl('page.path eq "/x"', analyticsFilterRegistry),
      scopePreference: "event",
    });
    const idsAndVisits = (rows: readonly ExploreRow[]) =>
      rows.map((row) => [row.dimensions.project, row.measures.pv]);
    const expected = [
      [{ kind: "value", value: "site-99" }, 9],
      [{ kind: "value", value: "site-1" }, 5],
    ];
    f.trace.preparedSql.length = 0;
    const result = await queryAuthorizedVisitExploreFromD1(f.env, input, {});
    expect(idsAndVisits(result.value.rows)).toEqual(expected);
    expect(idsAndVisits(result.value.comparison!.rows)).toEqual([
      [{ kind: "value", value: "site-1" }, 4],
    ]);
    expect(
      f.trace.preparedSql.some((sql) => /FROM events\s+WHERE/.test(sql)),
    ).toBe(false);

    const previous = result.value.rows.map((row) => row.key);
    f.db.exec("UPDATE sites SET name = 'Renamed' WHERE id = 'site-1'");
    try {
      const renamed = await queryAuthorizedVisitExploreFromD1(f.env, input, {});
      expect(renamed.value.rows.map((row) => row.key)).toEqual(previous);
      expect(idsAndVisits(renamed.value.rows)).toEqual(expected);
    } finally {
      f.db.exec("UPDATE sites SET name = 'Same label' WHERE id = 'site-1'");
    }

    for (const [scopePreference, count] of [
      ["event", 10],
      ["session", 19],
      ["visitor", 19],
    ] as const) {
      const filtered = await queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(f.ids, {
          dimensions,
          scopePreference,
          filters: parseFilterDsl('page.path eq "/a"', analyticsFilterRegistry),
        }),
        {},
      );
      // The second site reuses the exact same local session and visitor IDs,
      // yet may never borrow membership from the matching first site.
      expect(idsAndVisits(filtered.value.rows)).toEqual([
        [{ kind: "value", value: "site-1" }, count],
      ]);
    }
  });

  it("merges exact Visit atoms before projecting weighted duration and session ratios across shards", async () => {
    const extra = "site-99-additional-session";
    const noIdentity = "site-99-blank-identity";
    const insert = f.db.prepare(`INSERT INTO visits(
      site_pk,site_id,visit_id,session_id,visitor_id,status,started_at,
      last_activity_at,pathname,hostname,duration_ms
    ) VALUES (99,'site-99',?,?,?,'complete',?,?,'/b','site-99.example.test',?)`);
    insert.run(extra, "second-session", "visitor", from + 30, from + 30, 1);
    insert.run(noIdentity, " ", " ", from + 31, from + 31, -1);
    try {
      const totals = [
        { id: "pv", operation: "metric", metric: "views" },
        { id: "sessions", operation: "metric", metric: "sessions" },
        { id: "visitors", operation: "metric", metric: "visitors" },
        { id: "duration", operation: "metric", metric: "totalDurationMs" },
        { id: "timed", operation: "metric", metric: "durationViews" },
      ] as const;
      const ratios = [
        totals[0],
        { id: "perSession", operation: "metric", metric: "viewsPerSession" },
        {
          id: "reportedDuration",
          operation: "metric",
          metric: "avgDurationMs",
        },
        {
          id: "sampleMean",
          operation: "avg",
          field: { kind: "visit", field: "durationMs" },
        },
      ] as const;

      // Deliberately compute per-site DISTINCT atoms in independent SQL, not
      // the provider's compound identity expression. The same session/visitor
      // names are present on both sites; whitespace-only IDs do not count.
      const oracle = f.db
        .prepare(
          `
        SELECT sum(pv) AS pv, sum(sessions) AS sessions, sum(visitors) AS visitors,
          sum(duration) AS duration, sum(timed) AS timed
        FROM (
          SELECT count(*) AS pv,
            count(DISTINCT session_id) FILTER (WHERE trim(session_id)<>'') AS sessions,
            count(DISTINCT visitor_id) FILTER (WHERE trim(visitor_id)<>'') AS visitors,
            coalesce(sum(duration_ms) FILTER (WHERE duration_ms>=0),0) AS duration,
            count(duration_ms) FILTER (WHERE duration_ms>=0) AS timed
          FROM visits WHERE started_at>=? AND started_at<?
          GROUP BY site_pk
        )`,
        )
        .get(from, twoDays.endExclusiveMs);
      expect(oracle).toEqual({
        pv: 40,
        sessions: 3,
        visitors: 2,
        duration: 17,
        timed: 5,
      });

      f.trace.preparedSql.length = 0;
      const overall = await queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(f.ids, { dimensions: [], measures: totals }),
        {},
      );
      expect(overall.value.rows.map((row) => row.measures)).toEqual([oracle]);
      expect(f.trace.preparedSql).toHaveLength(4);

      const wholeRatios = await queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(f.ids, { dimensions: [], measures: ratios }),
        {},
      );
      expect(wholeRatios.value.rows.map((row) => row.measures)).toEqual([
        { pv: 40, perSession: 40 / 3, reportedDuration: 6, sampleMean: 3.4 },
      ]);

      const grouped = await queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(f.ids, { measures: ratios }),
        {},
      );
      expect(
        grouped.value.rows.map((row) => [row.dimensions.path, row.measures]),
      ).toEqual([
        [
          { kind: "value", value: "/x" },
          { pv: 18, perSession: 9, reportedDuration: 0, sampleMean: null },
        ],
        [
          { kind: "value", value: "/b" },
          { pv: 12, perSession: 6, reportedDuration: 4, sampleMean: 1.75 },
        ],
        [
          { kind: "value", value: "/a" },
          { pv: 10, perSession: 10, reportedDuration: 10, sampleMean: 10 },
        ],
      ]);

      f.trace.preparedSql.length = 0;
      const compared = await queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(f.ids, {
          dimensions: [],
          measures: ratios,
          time: createQueryTime(from, from + day, "UTC", twoDays.nowMs),
          comparison: {
            referenceTime: createQueryTime(
              from + day,
              from + 2 * day,
              "UTC",
              twoDays.nowMs,
            ),
          },
        }),
        {},
      );
      expect(compared.value.rows.map((row) => row.measures)).toEqual([
        { pv: 31, perSession: 31 / 3, reportedDuration: 6, sampleMean: 3.4 },
      ]);
      expect(
        compared.value.comparison?.rows.map((row) => row.measures),
      ).toEqual([
        { pv: 9, perSession: 9, reportedDuration: 0, sampleMean: null },
      ]);
      expect(f.trace.preparedSql).toHaveLength(8);

      const scoped = await queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(f.ids, {
          dimensions: [],
          measures: totals,
          scopePreference: "session",
          filters: parseFilterDsl('page.path eq "/a"', analyticsFilterRegistry),
        }),
        {},
      );
      expect(scoped.value.rows.map((row) => row.measures)).toEqual([
        { pv: 19, sessions: 1, visitors: 1, duration: 10, timed: 1 },
      ]);

      const noFacts = await queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(["site-2", "site-3"], { dimensions: [], measures: ratios }),
        {},
      );
      expect(noFacts.value.rows.map((row) => row.measures)).toEqual([
        { pv: 0, perSession: null, reportedDuration: null, sampleMean: null },
      ]);
    } finally {
      f.db
        .prepare("DELETE FROM visits WHERE visit_id IN (?,?)")
        .run(extra, noIdentity);
    }
  });

  it("counts real report-window bounces for qualified site-local sessions before merging the rate", async () => {
    // The same local ID is a multi-page session on site-2, but one bounce on
    // each of sites 3 and 99. A same-ID second page on the exclusive boundary
    // belongs only to the reference window. Group-level filtering or a brush
    // cannot turn either multi-page session into a bounce.
    f.db.exec("SAVEPOINT team_bounce_fixture");
    try {
      const add = f.db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,started_at,last_activity_at,pathname,hostname
      ) VALUES (?,?,?,?,'visitor','complete',?,?,?,'example.test')`);
      for (const [site, sid, offset, path] of [
        [2, "shared", 1, "/entry"],
        [2, "shared", 12, "/hidden"],
        [3, "shared", 2, "/entry"],
        [99, "shared", 3, "/entry"],
        [2, "boundary", 5, "/entry"],
        [2, "boundary", day, "/entry"],
        [2, "boundary", day + 12, "/hidden"],
        [99, " ", 6, "/entry"],
      ] as const) {
        add.run(
          site,
          `site-${site}`,
          `bounce-${site}-${offset}`,
          sid,
          from + offset,
          from + offset,
          path,
        );
      }
      const ids = f.ids;
      const input = {
        time: createQueryTime(from, from + day, "UTC", twoDays.nowMs),
        comparison: {
          referenceTime: createQueryTime(
            from + day,
            from + 2 * day,
            "UTC",
            twoDays.nowMs,
          ),
        },
        dimensions: [],
        measures: [
          { id: "pv", operation: "metric", metric: "bounces" },
          { id: "sessions", operation: "metric", metric: "sessions" },
          { id: "rate", operation: "metric", metric: "bounceRate" },
        ],
        filters: parseFilterDsl(
          'page.path eq "/entry"',
          analyticsFilterRegistry,
        ),
        scopePreference: "event",
        factBrush: { source: "visit", fromMs: from, toMs: from + 10 },
      } satisfies Partial<VisitExploreQuery>;
      const runtime = createD1TeamQueryRuntime({ env: f.env });
      const compared = await runtime.execute("explore", teamVisit(ids, input));
      expect(compared).toMatchObject({
        ok: true,
        data: {
          rows: [{ measures: { pv: 3, sessions: 4, rate: 0.75 } }],
          comparison: { rows: [{ measures: { pv: 0, sessions: 1, rate: 0 } }] },
        },
      });
      const group = await queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(ids, {
          ...input,
          dimensions: [{ id: "site", field: { kind: "visit", field: "site" } }],
          comparison: undefined,
        }),
        {},
      );
      expect(
        Object.fromEntries(
          group.value.rows.map((row) => [
            row.dimensions.site?.kind === "value"
              ? row.dimensions.site.value
              : "",
            row.measures,
          ]),
        ),
      ).toEqual({
        "site-2": { pv: 1, sessions: 2, rate: 0.5 },
        "site-3": { pv: 1, sessions: 1, rate: 1 },
        "site-99": { pv: 1, sessions: 1, rate: 1 },
      });
      const empty = await queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(["site-5"], input),
        {},
      );
      expect(empty.value.rows.map((row) => row.measures)).toEqual([
        { pv: 0, sessions: 0, rate: null },
      ]);
    } finally {
      f.db.exec("ROLLBACK TO team_bounce_fixture; RELEASE team_bounce_fixture");
    }
  });

  it("reaggregates real current raw site partition states in the Canvas DAG against a direct SQLite oracle", async () => {
    const local = crossSiteFixture(100);
    try {
      local.db.exec(`DELETE FROM visits;
        -- A new site can be owned and visible before its first compact identity.
        INSERT INTO sites(id,team_id,name,domain,created_at)
          VALUES ('site-101','team','Fresh site','site-101.example.test',101);`);
      expect(
        local.db.prepare("SELECT id FROM sites WHERE id='site-101'").get()?.id,
      ).toBe("site-101");
      expect(
        local.db
          .prepare(
            "SELECT site_pk FROM site_identities WHERE site_id='site-101'",
          )
          .get(),
      ).toBeUndefined();
      const add = local.db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,started_at,last_activity_at,pathname,hostname
      ) VALUES (?,?,?,?,'visitor','complete',?,?,?,'example.test')`);
      for (const [index, [site, session, offset, path]] of (
        [
          [1, "shared", 0, "/entry"],
          // Same local identity in each site and a partly different time domain.
          [1, "shared", day, "/second-day"],
          [99, "shared", 1, "/entry"],
          [99, "shared", 2, "/second"],
          [99, "session2", 3, "/entry"],
          [99, "session2", 4, "/second"],
          [99, "session3", 5, "/entry"],
          [99, "session3", 6, "/second"],
          [99, "session4", 7, "/entry"],
          [99, "session4", 8, "/second"],
          [99, " ", 9, "/not-a-session"],
          [2, "not-granted", 10, "/entry"],
        ] as const
      ).entries()) {
        add.run(
          site,
          `site-${site}`,
          `partition-${index}`,
          session,
          from + offset,
          from + offset,
          path,
        );
      }
      const queryTime = createQueryTime(from, from + day, "UTC", twoDays.nowMs);
      const reaggregate = {
        kind: "reaggregate",
        id: "merged",
        inputs: ["sites"],
        params: { fieldId: "bounceRate", as: "ratio" },
      } as const;
      expect(canvasTransformSchema.safeParse(reaggregate).success).toBe(false);
      async function execute(
        ids: readonly string[],
        rate: number | null,
        factReads: number,
      ) {
        const snapshot = createSemanticSubjectDomain({
          origin: "team",
          teamId: "team" as TeamId,
          siteIds: ids.map((id) => id as SiteId),
        });
        const context = teamQueryContext(
          "team",
          "private-dashboard",
          snapshot.siteIds,
        );
        local.trace.preparedSql.length = 0;
        local.trace.bindings.length = 0;
        const source = await readRawVisitSiteMetricPartitionsFromD1(
          local.env,
          snapshot,
          {
            context,
            time: queryTime,
            authorizationFingerprint: "fixture-owner",
          },
          "sites",
          "bounceRate",
        );
        const beforeDag = local.trace.preparedSql.length;
        const factSql = local.trace.preparedSql.filter((sql) =>
          /\bFROM visits\b/i.test(sql),
        );
        expect(factSql).toHaveLength(factReads);
        const factBinds = local.trace.preparedSql
          .map((sql, index) =>
            /\bFROM visits\b/i.test(sql)
              ? local.trace.bindings[index]!.length
              : null,
          )
          .filter((n) => n !== null);
        expect(factBinds.every((n) => n <= 100)).toBe(true);
        if (factReads === 4) expect(factBinds).toEqual([98, 100, 7, 9]);
        expect(factSql.every((sql) => sql.includes("AND s.team_id = ?"))).toBe(
          true,
        );
        expect(source.table.columns.map(({ id }) => id)).toEqual([
          "site",
          "bounceRate",
        ]);
        expect(source.table.metadata).toMatchObject({
          provenance: "raw",
          precision: "exact",
          completeness: "complete",
          window: { fromMs: from, toMs: from + day, timeZone: "UTC" },
        });
        expect(JSON.stringify(source)).toBe("{}");

        const merged = executeInternalScopedMetricDag(source, [
          { ...reaggregate, inputs: [...reaggregate.inputs] },
        ]);
        expect(merged.ok).toBe(true);
        if (!merged.ok) throw new Error(merged.issue.message);
        expect(merged.datasets.get("merged")).toMatchObject({
          metadata: { provenance: "derived", grain: "scalar" },
          rows: [{ key: [], values: { ratio: datasetValue(rate) } }],
          columns: [
            { aggregation: "state:bounceRate", additivity: "non-additive" },
          ],
        });
        expect(local.trace.preparedSql).toHaveLength(beforeDag);
        if (ids.length) {
          const oracle = local.db
            .prepare(
              `WITH sessions AS (
            SELECT site_pk, session_id, COUNT(*) AS pages
            FROM visits
            WHERE site_pk IN (${ids.map(() => "?").join(",")})
              AND started_at >= ? AND started_at < ?
              AND trim(COALESCE(session_id, '')) <> ''
            GROUP BY site_pk, session_id
          )
          SELECT (SUM(CASE WHEN pages = 1 THEN 1 ELSE 0 END) * 1.0)
            / NULLIF(COUNT(*),0) AS rate FROM sessions`,
            )
            .get(
              ...ids.map((id) => Number(id.split("-")[1])),
              from,
              from + day,
            );
          expect(oracle?.rate).toBe(rate);
          const direct = await queryAuthorizedVisitExploreFromD1(
            local.env,
            teamVisit(snapshot.siteIds, {
              time: queryTime,
              dimensions: [],
              measures: [
                { id: "ratio", operation: "metric", metric: "bounceRate" },
              ],
              sort: undefined,
            }),
            {},
          );
          expect(direct.value.rows[0]?.measures.ratio).toBe(rate);
        }
        return source;
      }

      await execute(["site-1"], 1, 2);
      await execute(["site-99"], 0, 2);
      await execute(["site-3"], null, 2);
      await execute(["site-101"], null, 2);
      await execute(["site-1", "site-99", "site-101"], 0.2, 2);
      await execute([], null, 0);
      const dual = await execute(["site-1", "site-99"], 0.2, 2);
      await execute(
        local.ids.filter((id) => id !== "site-2").reverse(),
        0.2,
        4,
      );

      const literal = executeCanvasTransforms(
        [dual.table],
        [
          {
            id: "mean",
            kind: "group",
            inputs: ["sites"],
            params: {
              keys: [],
              measures: [{ fieldId: "bounceRate", as: "avg", operator: "avg" }],
            },
          },
        ],
      );
      expect(literal).toMatchObject({
        ok: false,
        issue: { code: "unsupported_shape" },
      });
      const unproven = executeInternalScopedMetricDag(dual, [
        {
          id: "copy",
          kind: "project",
          inputs: ["sites"],
          params: {
            fields: [{ fieldId: "site" }, { fieldId: "bounceRate" }],
          },
        },
        { ...reaggregate, inputs: ["copy"] },
      ]);
      expect(unproven).toMatchObject({
        ok: false,
        issue: {
          code: "unsupported_shape",
          path: ["transforms", 1, "params", "fieldId"],
        },
      });
    } finally {
      local.db.close();
    }
  });

  it("refuses stale grants and wider Visit evidence before reading bounceRate partition facts", async () => {
    const local = crossSiteFixture(2);
    try {
      const ids = local.ids.map((id) => id as SiteId);
      const snapshot = createSemanticSubjectDomain({
        origin: "sites",
        teamId: "team" as TeamId,
        siteIds: ids,
      });
      const request = {
        context: teamQueryContext("team", "private-dashboard", ids),
        time: createQueryTime(from, from + day, "UTC", twoDays.nowMs),
        authorizationFingerprint: "fixture-owner",
      };
      const denied = {
        domainError: { kind: "not-found", resource: "site" },
      };
      const invalid = (path: string, code: string) => ({
        domainError: {
          kind: "invalid-input",
          issues: [{ path, code }],
        },
      });
      const read = (params = request) =>
        readRawVisitSiteMetricPartitionsFromD1(
          local.env,
          snapshot,
          params,
          "sites",
          "bounceRate",
        );
      await expect(
        read({
          ...request,
          context: teamQueryContext("team", "api-v1", ids),
        }),
      ).rejects.toMatchObject(denied);
      await expect(
        read({
          ...request,
          time: { ...request.time, readRange: time.range },
        }),
      ).rejects.toMatchObject(
        invalid("timeRange", "unsupported_visit_site_partition_window"),
      );
      const nonempty = {
        ...request,
        filters: parseFilterDsl(
          'page.path eq "/entry"',
          analyticsFilterRegistry,
        ),
      };
      await expect(read(nonempty)).rejects.toMatchObject(
        invalid("query", "unsupported_visit_site_partition_shape"),
      );
      expect(local.trace.preparedSql).toHaveLength(0);

      local.db.exec(`INSERT INTO teams(id,name,slug,owner_user_id)
        VALUES ('other','Other','other','owner');
        UPDATE sites SET team_id = 'other' WHERE id = 'site-2';`);
      await expect(read()).rejects.toMatchObject(denied);
      expect(local.trace.preparedSql).toHaveLength(1);
      expect(local.trace.preparedSql[0]).not.toMatch(/\bFROM visits\b/i);
    } finally {
      local.db.close();
    }
  });

  it("reaggregates the exact raw Visit duration sample mean, not the session-denominator duration", async () => {
    const local = crossSiteFixture(100);
    try {
      local.db.exec("DELETE FROM visits");
      const add = local.db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,
        started_at,last_activity_at,pathname,hostname,duration_ms
      ) VALUES (?,?,?,'same-session','visitor','complete',?,?,'/','example.test',?)`);
      for (const [name, pk, offset, duration] of [
        ["a", 1, 0, 100],
        ["b-zero", 99, 1, 0],
        ["b-20", 99, 2, 20],
        ["b-40", 99, 3, 40],
        ["b-unknown", 99, 4, null],
        ["b-negative", 99, 5, -10],
        ["zero-only", 3, 6, 0],
        ["negative-only", 4, 7, -1],
        ["missing-only", 4, 8, null],
        ["not-granted", 2, 9, 2000],
        ["second-day", 1, day, 500],
      ] as const) {
        add.run(pk, `site-${pk}`, name, from + offset, from + offset, duration);
      }
      const current = createQueryTime(from, from + day, "UTC", twoDays.nowMs);
      const field = "durationSampleMeanMs";
      const node = {
        id: "merged",
        kind: "reaggregate" as const,
        inputs: ["sites"],
        params: { fieldId: field, as: "mean" },
      };
      expect(canvasTransformSchema.safeParse(node).success).toBe(false);
      const oracle = local.db
        .prepare(`SELECT COUNT(*) AS n, SUM(duration_ms) AS total, AVG(duration_ms) AS mean
        FROM visits WHERE site_pk IN (1, 99) AND started_at >= ? AND started_at < ?
          AND typeof(duration_ms) IN ('integer','real') AND duration_ms >= 0`);
      expect(oracle.get(from, from + day)).toEqual({
        n: 4,
        total: 160,
        mean: 40,
      });

      async function read(ids: readonly string[]) {
        local.trace.preparedSql.length = 0;
        local.trace.bindings.length = 0;
        const snapshot = createSemanticSubjectDomain({
          origin: "team",
          teamId: "team" as TeamId,
          siteIds: ids.map((id) => id as SiteId),
        });
        return readRawVisitSiteMetricPartitionsFromD1(
          local.env,
          snapshot,
          {
            context: teamQueryContext(
              "team",
              "private-dashboard",
              snapshot.siteIds,
            ),
            time: current,
            authorizationFingerprint: "fixture-owner",
          },
          "sites",
          field,
        );
      }
      const dual = ["site-1", "site-99"];
      for (const [ids, expected, reads] of [
        [["site-1"], 100, 2],
        [["site-3"], 0, 2],
        [["site-4"], null, 2],
        [["site-5"], null, 2],
        [[], null, 0],
        [dual, 40, 2],
        [
          local.ids
            .filter((id) => !["site-2", "site-3", "site-4"].includes(id))
            .reverse(),
          40,
          2,
        ],
        // Force uneven second shard while keeping observable 0 as a fifth sample.
        [local.ids.filter((id) => id !== "site-2").reverse(), 32, 4],
      ] as const) {
        const proof = await read(ids);
        const factBinds = local.trace.preparedSql
          .map((sql, i) =>
            /\bFROM visits\b/i.test(sql)
              ? local.trace.bindings[i]!.length
              : null,
          )
          .filter((item) => item !== null);
        expect(factBinds).toHaveLength(reads);
        if (reads === 4) expect(factBinds).toEqual([100, 100, 5, 5]);
        expect(proof.table.columns.map(({ id }) => id)).toEqual([
          "site",
          field,
        ]);
        expect(JSON.stringify(proof)).toBe("{}");
        const countBefore = local.trace.preparedSql.length;
        const result = executeInternalScopedMetricDag(proof, [node]);
        expect(result.ok && result.datasets.get("merged")).toMatchObject({
          rows: [{ values: { mean: datasetValue(expected) } }],
          columns: [
            {
              id: "mean",
              type: "number",
              unit: "ms",
              semanticType: "duration",
              additivity: "non-additive",
              aggregation: "state:" + field,
            },
          ],
        });
        expect(local.trace.preparedSql).toHaveLength(countBefore);
      }

      const direct = await queryAuthorizedVisitExploreFromD1(
        local.env,
        teamVisit(dual, {
          time: current,
          dimensions: [],
          sort: undefined,
          measures: [
            {
              id: "mean",
              operation: "avg",
              field: { kind: "visit", field: "durationMs" },
            },
            { id: "perSession", operation: "metric", metric: "avgDurationMs" },
          ],
        }),
        {},
      );
      expect(direct.value.rows[0]?.measures).toEqual({
        mean: 40,
        perSession: 80,
      });
      const proof = await read(dual);
      const literal = executeCanvasTransforms(
        [proof.table],
        [
          {
            id: "ordinary",
            kind: "group",
            inputs: ["sites"],
            params: {
              keys: [],
              measures: [{ fieldId: field, as: "average", operator: "avg" }],
            },
          },
        ],
      );
      expect(literal).toMatchObject({
        ok: false,
        issue: { code: "unsupported_shape" },
      });
      expect(
        executeInternalScopedMetricDag(proof, [
          { ...node, params: { fieldId: "bounceRate", as: "wrong" } },
        ]),
      ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });

      const update = local.db.prepare(
        "UPDATE visits SET duration_ms=? WHERE visit_id=?",
      );
      update.run(0.5, "b-zero");
      update.run(19.5, "b-20"); // Same total; the explicit fraction proof must still reject.
      await expect(read(dual)).rejects.toMatchObject({
        domainError: {
          kind: "invalid-input",
          issues: [{ path: "measures", code: "unsafe_measure_value" }],
        },
      });
      update.run(0, "b-zero");
      update.run(20, "b-20");
      update.run(Number.MAX_SAFE_INTEGER, "a");
      const overflow = await read(dual); // Each site state is individually safe.
      expect(executeInternalScopedMetricDag(overflow, [node])).toMatchObject({
        ok: false,
        issue: {
          code: "precision",
          path: ["transforms", 0, "params", "fieldId"],
        },
      });
    } finally {
      local.db.close();
    }
  });

  it("qualifies globally finalized site views in one authorized read before countIf and sumIf", async () => {
    const local = crossSiteFixture(100);
    try {
      local.db.exec(`DELETE FROM visits;
        INSERT INTO teams(id,name,slug,owner_user_id)
          VALUES ('foreign','Foreign','foreign','owner');
        UPDATE sites SET team_id='foreign' WHERE id='site-100';`);
      const insert = local.db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,
        started_at,last_activity_at,pathname,hostname
      ) VALUES (?,?,?,'same-session','same-visitor','complete',?,?,'/','example.test')`);
      for (const [pk, count] of [
        [1, 1],
        [2, 3],
        [99, 7],
        [100, 30],
      ] as const)
        for (let index = 0; index < count; index++)
          insert.run(
            pk,
            "site-" + pk,
            `condition-${pk}-${index}`,
            from + index,
            from + index,
          );
      for (let index = 0; index < 5; index++) {
        insert.run(1, "site-1", "end-" + index, from + day, from + day);
        insert.run(1, "site-1", "before-" + index, from - 1, from);
      }
      const time = createQueryTime(from, from + day, "UTC", twoDays.nowMs);
      const node = (minimum: number) => ({
        id: "qualified",
        kind: "conditional" as const,
        inputs: ["sites"],
        params: {
          predicate: {
            fieldId: "views" as const,
            operator: "ge" as const,
            value: minimum,
          },
        },
      });
      expect(canvasTransformSchema.safeParse(node(3)).success).toBe(false);
      async function read(ids: readonly string[]) {
        local.trace.preparedSql.length = 0;
        local.trace.bindings.length = 0;
        const snapshot = createSemanticSubjectDomain({
          origin: "team",
          teamId: "team" as TeamId,
          siteIds: ids.map((id) => id as SiteId),
        });
        return readRawVisitSiteMetricPartitionsFromD1(
          local.env,
          snapshot,
          {
            context: teamQueryContext(
              "team",
              "private-dashboard",
              snapshot.siteIds,
            ),
            time,
            authorizationFingerprint: "fixture-owner",
          },
          "sites",
          "views",
        );
      }
      for (const [ids, minimum, expected, reads] of [
        [[], 0, [null, null], 0],
        [["site-60"], 0, [0, null], 2],
        [["site-1"], 3, [0, null], 2],
        [["site-1"], 1, [1, 1], 2],
        [["site-1", "site-2"], 3, [1, 3], 2],
        [local.ids.slice(0, 99).reverse(), 3, [2, 10], 4],
        [local.ids.slice(0, 99), 8, [0, null], 4],
      ] as const) {
        const proof = await read(ids);
        const factReads = () =>
          local.trace.preparedSql.filter((sql) => /\bFROM visits\b/i.test(sql));
        expect(factReads()).toHaveLength(reads);
        const before = local.trace.preparedSql.length;
        const oracle = ids.length
          ? local.db
              .prepare(
                `SELECT COUNT(*) AS eligible, SUM(views) AS selected
                FROM (SELECT COUNT(*) AS views FROM visits AS v
                  JOIN sites AS s ON s.id=v.site_id
                  WHERE s.team_id='team'
                    AND v.site_id IN (${ids.map(() => "?").join(",")})
                    AND v.started_at>=? AND v.started_at<?
                  GROUP BY v.site_id HAVING COUNT(*)>=?)`,
              )
              .get(...ids, from, from + day, minimum)
          : { eligible: null, selected: null };
        expect([oracle?.eligible, oracle?.selected]).toEqual(expected);
        const result = executeInternalScopedMetricDag(proof, [node(minimum)]);
        if (!result.ok) throw new Error(JSON.stringify(result.issue));
        const output = result.datasets.get("qualified")!;
        expect(output.rows).toEqual([
          {
            key: [],
            values: {
              countIf: datasetValue(expected[0]),
              sumIf: datasetValue(expected[1]),
            },
          },
        ]);
        expect(
          output.columns.map(({ id, additivity }) => [id, additivity]),
        ).toEqual([
          ["countIf", "non-additive"],
          ["sumIf", "non-additive"],
        ]);
        expect(output.metadata).toMatchObject({
          precision: "exact",
          completeness: ids.length ? "complete" : "unknown",
          provenance: "derived",
          conditionalSummary: {
            kind: "observed-site-qualification",
            phase: "after-site-aggregation",
            minimumViews: minimum,
            coverage: ids.length ? "measured" : "empty-scope",
          },
        });
        expect(output.metadata.analysis).toBeUndefined();
        expect(output.totals).toBeUndefined();
        expect(local.trace.preparedSql).toHaveLength(before);
      }
      await expect(read(["site-100"])).rejects.toMatchObject({
        domainError: { kind: "not-found", resource: "site" },
      });
      expect(
        local.trace.preparedSql.filter((sql) => /\bFROM visits\b/i.test(sql)),
      ).toHaveLength(0);
    } finally {
      local.db.close();
    }
  });

  it("fills only absent stored raw observations using exact covered DST intervals", async () => {
    const local = crossSiteFixture(51);
    const reset = () => {
      local.trace.preparedSql.length = 0;
      local.trace.bindings.length = 0;
    };
    try {
      local.db.exec(`DELETE FROM visits;
        INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('outside','Outside','outside','owner');
        UPDATE sites SET team_id='outside' WHERE id='site-51';
        DELETE FROM site_identities WHERE site_id='site-50';`);
      const ids = local.ids.slice(0, 50);
      const put = local.db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,
        started_at,last_activity_at,pathname,hostname
      ) VALUES (?,?,?,'x','y','complete',?,?,'/','example.test')`);
      const hour = 3_600_000;
      const startNYFall = Date.UTC(2026, 10, 1, 4);
      const startNYSpring = Date.UTC(2026, 2, 8, 5);
      const startLordHowe = Date.UTC(2026, 3, 4, 14);
      const read = async (
        start: number,
        end: number,
        zone: string,
        sites: readonly string[] = ids,
        options: {
          stageClock?: number;
          workingEnv?: Env;
          capture?: number;
          deadlineMs?: number;
          audience?: "private-dashboard" | "api-v1";
        } = {},
      ) => {
        reset();
        const snapshot = createSemanticSubjectDomain({
          origin: "team",
          teamId: "team" as TeamId,
          siteIds: sites.map((id) => id as SiteId),
        });
        return readRawObservedVisitHoursFromD1(
          options.workingEnv ?? local.env,
          snapshot,
          {
            context: teamQueryContext(
              "team",
              options.audience ?? "private-dashboard",
              snapshot.siteIds,
            ),
            time: createQueryTime(start, end, zone, options.capture ?? end),
            authorizationFingerprint: "owner-test",
          },
          "observed",
          {
            now: () => options.stageClock ?? end + 1,
            deadlineMs: options.deadlineMs,
          },
        );
      };
      const fill = {
        id: "filled",
        kind: "zeroFill" as const,
        inputs: ["observed"],
        params: { mode: "confirmed-stored-absence" as const },
      };
      function run(proof: Awaited<ReturnType<typeof read>>) {
        const result = executeInternalScopedMetricDag(proof, [fill]);
        if (!result.ok) throw new Error(JSON.stringify(result.issue));
        return result.datasets.get("filled")!;
      }
      const factSql = () =>
        local.trace.preparedSql.filter((sql) => /\bFROM visits\b/i.test(sql));
      const wireFill: unknown = JSON.parse(JSON.stringify(fill));
      expect(canvasTransformSchema.safeParse(wireFill).success).toBe(false);
      for (const [zone, start, boundaries, offsets] of [
        [
          "America/New_York",
          startNYFall,
          [0, 1, 2, 3, 4],
          [-14400, -14400, -18000, -18000],
        ],
        [
          "America/New_York",
          startNYSpring,
          [0, 1, 2, 3, 4],
          [-18000, -18000, -14400, -14400],
        ],
        [
          "Australia/Lord_Howe",
          startLordHowe,
          [0, 1, 1.5, 2.5],
          [39600, 37800, 37800],
        ],
      ] as const) {
        local.db.exec("DELETE FROM visits");
        const times = boundaries.map((n) => start + n * hour);
        const end = times.at(-1)!;
        const seen = times[2]!;
        put.run(1, "site-1", "edge", seen, seen);
        put.run(2, "site-2", "second", seen + 10, seen + 10);
        put.run(1, "site-1", "excluded-end", end, end);
        put.run(2, "site-2", "excluded-before", start - 1, start);
        put.run(51, "site-51", "foreign", start, start);
        const proof = await read(start, end, zone);
        expect(factSql()).toHaveLength(2);
        expect(local.trace.preparedSql).toHaveLength(3); // + one zero-fact census.
        expect(factSql()[1]).toContain(
          "FROM observed_visit_window WHERE covered<>50",
        );
        expect(proof.table.rows.map((row) => row.values.bucketStart)).toEqual([
          datasetValue(seen),
        ]);
        const output = run(proof);
        const native = local.db.prepare(`SELECT COUNT(*) AS n
          FROM visits v JOIN site_identities i ON i.site_pk=v.site_pk
          JOIN sites s ON s.id=i.site_id
          WHERE s.team_id='team' AND v.started_at>=? AND v.started_at<?`);
        const expectedRows = times.slice(0, -1).map((boundary, i) => {
          const stop = times[i + 1]!;
          const n = native.get(boundary, stop)?.n;
          return {
            key: [datasetValue(boundary)],
            values: {
              bucketStart: datasetValue(boundary),
              bucketEndExclusive: datasetValue(stop),
              utcOffsetSeconds: datasetValue(offsets[i]!),
              views: datasetValue(Number(n)),
              observation: datasetValue(n ? "stored" : "confirmed-absent"),
            },
          };
        });
        expect(output.rows).toEqual(expectedRows);
        expect(output.metadata).toMatchObject({
          completeness: "complete",
          precision: "exact",
          provenance: "derived",
          zeroFill: {
            kind: "stored-visit-absence",
            observedBuckets: 1,
            filledBuckets: offsets.length - 1,
          },
        });
        expect(output.metadata.analysis).toBeUndefined();
        expect(output.metadata.additivePartitionFields).toBeUndefined();
        expect(output.totals).toBeUndefined();
        expect(factSql()).toHaveLength(2);
        // @ts-expect-error the private operator must be rejected by both the public type and evaluator.
        const publicExecution = executeCanvasTransforms([output], [fill]);
        expect(publicExecution).toMatchObject({ ok: false });
        expect(
          executeInternalScopedMetricDag(proof, [
            {
              id: "copy",
              kind: "project",
              inputs: ["observed"],
              params: {
                fields: [{ fieldId: "bucketStart" }, { fieldId: "views" }],
              },
            },
            { ...fill, inputs: ["copy"] },
          ]),
        ).toMatchObject({
          ok: false,
          issue: {
            code: "unsupported_shape",
            path: ["transforms", 1, "inputs"],
          },
        });
        expect(
          executeInternalScopedMetricDag(proof, [
            fill,
            {
              id: "aggregate",
              kind: "reaggregate",
              inputs: ["filled"],
              params: { fieldId: "views", as: "total" },
            },
          ]),
        ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
      }
      local.db.exec("DELETE FROM visits");
      const noObservations = await read(
        startNYFall,
        startNYFall + hour,
        "UTC",
        ["site-50"],
      );
      expect(noObservations.table.rows).toHaveLength(0);
      expect(run(noObservations).rows[0]?.values).toMatchObject({
        views: datasetValue(0),
        observation: datasetValue("confirmed-absent"),
      });
      expect(factSql()).toHaveLength(2);
      const cap = await read(startNYFall, startNYFall + 100 * hour, "UTC");
      expect(run(cap).rows).toHaveLength(100);
      expect(factSql()).toHaveLength(2);
      for (const [sites, scope, kind] of [
        [[], "private-dashboard", "data-unavailable"],
        [["site-51"], "private-dashboard", "not-found"],
        [["site-1"], "api-v1", "not-found"],
        [local.ids, "private-dashboard", "query-cost-exceeded"],
      ] as const) {
        await expect(
          read(startNYFall, startNYFall + hour, "UTC", sites, {
            audience: scope,
          }),
        ).rejects.toMatchObject({ domainError: { kind } });
        expect(factSql()).toHaveLength(0);
      }
      await expect(
        read(startNYFall, startNYFall + 101 * hour, "UTC"),
      ).rejects.toMatchObject({
        domainError: { kind: "query-cost-exceeded" },
      });
      expect(factSql()).toHaveLength(0);
      await expect(
        read(startNYFall + 1, startNYFall + hour, "UTC"),
      ).rejects.toMatchObject({
        domainError: { kind: "invalid-input" },
      });
      expect(factSql()).toHaveLength(0);
      await expect(
        read(startNYFall, startNYFall + hour, "UTC", ids, {
          capture: startNYFall,
        }),
      ).rejects.toMatchObject({
        domainError: { kind: "invalid-input" },
      });
      expect(factSql()).toHaveLength(0);
      await expect(
        read(startNYFall, startNYFall + hour, "UTC", ids, {
          stageClock: startNYFall,
        }),
      ).rejects.toMatchObject({
        domainError: { kind: "invalid-input" },
      });
      expect(factSql()).toHaveLength(0);

      await expect(
        read(startNYFall, startNYFall + hour, "UTC", ids, {
          deadlineMs: startNYFall + hour,
        }),
      ).rejects.toMatchObject({
        domainError: { kind: "deadline-exceeded" },
      });
      expect(local.trace.preparedSql).toHaveLength(0);
      const changeStart = local.db.prepare(
        "UPDATE sites SET created_at=? WHERE id='site-2'",
      );
      for (const lower of [0, Math.floor(startNYFall / 1000) + 1]) {
        changeStart.run(lower);
        await expect(
          read(startNYFall, startNYFall + hour, "UTC"),
        ).rejects.toMatchObject({
          domainError: { kind: "data-unavailable" },
        });
        expect(factSql()).toHaveLength(0);
      }
      // Change the authority/coverage only after the fact-budget statement.
      // The actual result statement must itself withhold facts and no zeros
      // can be minted on the strength of the earlier census.
      for (const test of ["coverage", "tenant"] as const) {
        changeStart.run(2);
        local.db.exec("UPDATE sites SET team_id='team' WHERE id='site-2'");
        const canonical = local.env.DB;
        const workingEnv = {
          ...local.env,
          DB: {
            prepare(sql: string) {
              if (sql.includes("qualified AS MATERIALIZED")) {
                if (test === "coverage")
                  changeStart.run(Math.floor(startNYFall / 1000) + 1);
                else
                  local.db.exec(
                    "UPDATE sites SET team_id='outside' WHERE id='site-2'",
                  );
              }
              return canonical.prepare(sql);
            },
          } as D1Database,
        };
        await expect(
          read(startNYFall, startNYFall + hour, "UTC", ids, { workingEnv }),
        ).rejects.toMatchObject({
          domainError: {
            kind: test === "coverage" ? "data-unavailable" : "not-found",
          },
        });
        expect(factSql()).toHaveLength(2);
      }
      // Existing raw row sentinel still fails instead of filling a truncated scan.
      local.db.exec("UPDATE sites SET team_id='team' WHERE id='site-2'");
      changeStart.run(2);
      local.db
        .prepare(
          `WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<50001)
        INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,status,started_at,last_activity_at,pathname,hostname)
        SELECT 1,'site-1','cap-'||v,' ','','complete',?,?,'/','example.test' FROM n`,
        )
        .run(startNYFall, startNYFall);
      await expect(
        read(startNYFall, startNYFall + hour, "UTC"),
      ).rejects.toMatchObject({
        domainError: { kind: "query-cost-exceeded" },
      });
      expect(factSql()).toHaveLength(1);
    } finally {
      local.db.close();
    }
  });

  it("coarsens only original D1 Visit hours into complete local midnight intervals", async () => {
    const local = crossSiteFixture(3);
    try {
      local.db.exec(`DELETE FROM visits;
        INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('other','Other','other','owner');
        UPDATE sites SET team_id='other' WHERE id='site-3';`);
      const snapshot = createSemanticSubjectDomain({
        origin: "sites",
        teamId: "team" as TeamId,
        siteIds: ["site-1" as SiteId, "site-2" as SiteId],
      });
      const put = local.db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,
        started_at,last_activity_at,pathname,hostname
      ) VALUES (?,?,?,'session','visitor','complete',?,?,'/','test')`);
      const direct = local.db.prepare(`SELECT COUNT(*) AS views FROM visits v
        JOIN site_identities i ON i.site_pk=v.site_pk JOIN sites s ON s.id=i.site_id
        WHERE s.team_id='team' AND v.started_at>=? AND v.started_at<?`);
      const read = async (start: number, end: number, zone: string) => {
        local.trace.preparedSql.length = 0;
        local.trace.bindings.length = 0;
        return readRawObservedVisitHoursFromD1(
          local.env,
          snapshot,
          {
            context: teamQueryContext(
              "team",
              "private-dashboard",
              snapshot.siteIds,
            ),
            time: createQueryTime(start, end, zone, end),
            authorizationFingerprint: "owner-fixture",
          },
          "rawHours",
          { now: () => end + 1 },
        );
      };
      const transform = {
        id: "days",
        inputs: ["rawHours"],
        kind: "resample" as const,
        params: {
          from: "hour" as const,
          to: "local-day" as const,
          mode: "sum-stored-views" as const,
        },
      };
      const fill = {
        id: "filled",
        inputs: ["rawHours"],
        kind: "zeroFill" as const,
        params: { mode: "confirmed-stored-absence" as const },
      };
      const facts = () =>
        local.trace.preparedSql.filter((sql) => /\bFROM visits\b/i.test(sql));
      function run(proof: RawObservedVisitHours) {
        const result = executeInternalScopedMetricDag(proof, [transform]);
        if (!result.ok) throw new Error(JSON.stringify(result.issue));
        return result.datasets.get("days")!;
      }
      const unauthorizedWire: unknown = JSON.parse(JSON.stringify(transform));
      expect(canvasTransformSchema.safeParse(unauthorizedWire).success).toBe(
        false,
      );
      for (const invalid of [
        { ...transform.params, from: "day", to: "hour" },
        { ...transform.params, to: "week" },
        { ...transform.params, timeZone: "UTC" },
        { ...transform.params, mode: "average" },
      ])
        expect(
          canvasRuntimeResampleSchema.safeParse({
            ...transform,
            params: invalid,
          }).success,
        ).toBe(false);

      // Midnights are specified independently as UTC instants, not calculated
      // with any production calendars in the test oracle.
      const hour = 3_600_000;
      const matrices = [
        {
          zone: "America/New_York",
          starts: [
            Date.UTC(2026, 10, 1, 4),
            Date.UTC(2026, 10, 2, 5),
            Date.UTC(2026, 10, 3, 5),
          ],
          offsets: [-14400, -18000],
          lengthHours: [25, 24],
          children: 49,
          sample: [Date.UTC(2026, 10, 1, 5, 30), Date.UTC(2026, 10, 1, 6, 30)],
        },
        {
          zone: "America/New_York",
          starts: [
            Date.UTC(2026, 2, 8, 5),
            Date.UTC(2026, 2, 9, 4),
            Date.UTC(2026, 2, 10, 4),
          ],
          offsets: [-18000, -14400],
          lengthHours: [23, 24],
          children: 47,
          sample: [Date.UTC(2026, 2, 8, 6, 50), Date.UTC(2026, 2, 8, 7, 5)],
        },
        {
          zone: "Australia/Lord_Howe",
          starts: [
            Date.UTC(2026, 3, 4, 13),
            Date.UTC(2026, 3, 5, 13, 30),
            Date.UTC(2026, 3, 6, 13, 30),
          ],
          offsets: [39600, 37800],
          lengthHours: [24.5, 24],
          children: 49,
          sample: [Date.UTC(2026, 3, 4, 14, 55), Date.UTC(2026, 3, 4, 15, 10)],
        },
      ] as const;
      for (const {
        zone,
        starts: [start, middle, end],
        offsets,
        sample,
        lengthHours,
        children,
      } of matrices) {
        local.db.exec("DELETE FROM visits");
        for (const [pk, id, at] of [
          [1, "first-child", sample[0]],
          [2, "second-child", sample[1]],
          [1, "start", start],
          [1, "last-ms", middle - 1],
          [2, "next-midnight", middle],
          [1, "before", start - 1],
          [1, "right-exclusive", end],
          [3, "foreign", middle - 1],
        ] as const)
          put.run(pk, "site-" + pk, id, at, at);
        const proof = await read(start, end, zone);
        expect(facts()).toHaveLength(2);
        const before = local.trace.preparedSql.length;
        const output = run(proof);
        expect(output.columns.map((c) => c.id)).toEqual([
          "bucketStart",
          "bucketEndExclusive",
          "utcOffsetSeconds",
          "views",
          "observation",
        ]);
        expect(output.rows).toEqual(
          [
            [start, middle],
            [middle, end],
          ].map(([left, right], index) => {
            const n = Number(direct.get(left!, right!)?.views);
            expect(n).toBe(index === 0 ? 4 : 1);
            expect((right! - left!) / hour).toBe(lengthHours[index]);
            return {
              key: [datasetValue(left)],
              values: {
                bucketStart: datasetValue(left),
                bucketEndExclusive: datasetValue(right),
                utcOffsetSeconds: datasetValue(offsets[index]),
                views: datasetValue(n),
                observation: datasetValue("stored"),
              },
            };
          }),
        );
        expect(output.metadata).toMatchObject({
          grain: "visit-observation-day",
          provenance: "derived",
          precision: "exact",
          completeness: "complete",
          window: { fromMs: start, toMs: end, timeZone: zone },
          timeResample: {
            kind: "stored-visit-hour-to-local-day",
            sourceBuckets: children,
            targetBuckets: 2,
          },
        });
        expect(output.metadata.analysis).toBeUndefined();
        expect(output.metadata.zeroFill).toBeUndefined();
        expect(output.totals).toBeUndefined();
        expect(
          executeInternalScopedMetricDag(proof, [
            fill,
            { ...transform, inputs: ["filled"] },
          ]),
        ).toMatchObject({
          ok: false,
          issue: {
            code: "unsupported_shape",
            path: ["transforms", 1, "inputs"],
          },
        });
        expect(
          executeInternalScopedMetricDag(proof, [
            transform,
            { ...transform, id: "again", inputs: ["days"] },
          ]),
        ).toMatchObject({
          ok: false,
          issue: { code: "unsupported_shape" },
        });
        expect(
          executeInternalScopedMetricDag(proof, [
            transform,
            {
              id: "reagg",
              kind: "reaggregate",
              inputs: ["days"],
              params: { fieldId: "views", as: "total" },
            },
          ]),
        ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
        const plainTable = JSON.parse(
          JSON.stringify(proof.table),
        ) as typeof proof.table;
        // @ts-expect-error resample is not a public transform; it still must reject the wire operation.
        const detached = executeCanvasTransforms([plainTable], [transform]);
        expect(detached).toMatchObject({
          ok: false,
          issue: { code: "invalid_transform" },
        });
        expect(local.trace.preparedSql).toHaveLength(before);
      }
      const {
        zone,
        starts: [start, middle, end],
      } = matrices[0];
      local.db.exec("DELETE FROM visits");
      put.run(1, "site-1", "before-absent-day", middle - 1, middle - 1);
      put.run(1, "site-1", "after-absent-day", end, end);
      const absent = run(await read(start, end, zone));
      expect(
        absent.rows.map(({ values }) => [values.views, values.observation]),
      ).toEqual([
        [datasetValue(1), datasetValue("stored")],
        [datasetValue(0), datasetValue("confirmed-absent")],
      ]);
      expect(direct.get(middle, end)?.views).toBe(0);
      for (const [left, right, chosenZone] of [
        [start + hour, end, zone],
        [start, end - hour, zone],
        [start, end, "UTC"],
        [start, start + 100 * hour, zone],
      ] as const) {
        const p = await read(left, right, chosenZone);
        expect(executeInternalScopedMetricDag(p, [transform])).toMatchObject({
          ok: false,
          issue: {
            code: "unsupported_shape",
            path: ["transforms", 0, "inputs"],
          },
        });
        expect(facts()).toHaveLength(2);
      }
      const afterFour = Date.UTC(2026, 10, 5, 5);
      const wide = run(await read(start, afterFour, zone));
      expect(wide.rows).toHaveLength(4);
      expect(wide.metadata.timeResample).toMatchObject({
        sourceBuckets: 97,
        targetBuckets: 4,
      });
      expect(facts()).toHaveLength(2);
      await expect(read(start, start + 101 * hour, zone)).rejects.toMatchObject(
        {
          domainError: { kind: "query-cost-exceeded" },
        },
      );
      expect(facts()).toHaveLength(0);

      // Mathematical guard beyond the maximum possible physical D1 read:
      // neither two exact inputs may round through an unsafe daily sum.
      const dayStart = Date.UTC(2026, 0, 1),
        dayEnd = dayStart + 24 * hour;
      const utcGrid = Array.from({ length: 24 }, (_, i) => ({
        startMs: dayStart + i * hour,
        endExclusiveMs: dayStart + (i + 1) * hour,
        utcOffsetSeconds: 0,
      }));
      const dayInterval = {
        startMs: dayStart,
        endExclusiveMs: dayEnd,
        utcOffsetSeconds: 0,
      };
      const bounded = { fromMs: dayStart, toMs: dayEnd, timeZone: "UTC" };
      const observations = [
        { ...utcGrid[0]!, views: Number.MAX_SAFE_INTEGER },
        { ...utcGrid[1]!, views: 1 },
      ];
      const proof = RawObservedVisitHours.fromCoveredCurrentRaw(
        "rawHours",
        bounded,
        utcGrid,
        observations,
        [dayInterval],
      )!;
      expect(executeInternalScopedMetricDag(proof, [transform])).toMatchObject({
        ok: false,
        issue: { code: "precision", path: ["transforms", 0, "params", "mode"] },
      });
      const wrongPlan = RawObservedVisitHours.fromCoveredCurrentRaw(
        "rawHours",
        bounded,
        utcGrid,
        observations,
        [
          { ...dayInterval, endExclusiveMs: dayStart + hour / 2 },
          { ...dayInterval, startMs: dayStart + hour / 2 },
        ],
      )!;
      expect(
        executeInternalScopedMetricDag(wrongPlan, [transform]),
      ).toMatchObject({
        ok: false,
        issue: { code: "unsupported_shape" },
      });
    } finally {
      local.db.close();
    }
  });

  it("computes prefix means by actual covered UTC Visit bucket, never elapsed time", async () => {
    const local = crossSiteFixture(3);
    try {
      local.db.exec(`DELETE FROM visits;
        INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('other','Other','other','owner');
        UPDATE sites SET team_id='other' WHERE id='site-3';`);
      const hour = 3_600_000;
      const subject: readonly SiteId[] = [
        "site-1" as SiteId,
        "site-2" as SiteId,
      ];
      const read = async (
        start: number,
        end: number,
        timeZone: string,
        options: {
          sites?: readonly SiteId[];
          contextSites?: readonly SiteId[];
        } = {},
      ) => {
        local.trace.preparedSql.length = 0;
        local.trace.bindings.length = 0;
        const snapshot = createSemanticSubjectDomain({
          origin: "team",
          teamId: "team" as TeamId,
          siteIds: options.sites ?? subject,
        });
        return readRawObservedVisitHoursFromD1(
          local.env,
          snapshot,
          {
            context: teamQueryContext(
              "team",
              "private-dashboard",
              options.contextSites ?? snapshot.siteIds,
            ),
            time: createQueryTime(start, end, timeZone, end),
            authorizationFingerprint: "owner-fixture",
          },
          "native",
          { now: () => end + 1 },
        );
      };
      const put = local.db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,started_at,last_activity_at,pathname,hostname
      ) VALUES (?,?,?,'s','v','complete',?,?,'/','test')`);
      const factSql = () =>
        local.trace.preparedSql.filter((sql) => /\bFROM visits\b/i.test(sql));
      const node = {
        id: "prefix",
        inputs: ["native"],
        kind: "cumulativeMean" as const,
        params: {
          order: "utc-ascending" as const,
          partition: "authorized-subject" as const,
          frame: "prefix" as const,
          basis: "actual-hour-buckets" as const,
          missing: "confirmed-stored-absence" as const,
        },
      };
      const fill = {
        id: "filled",
        inputs: ["native"],
        kind: "zeroFill" as const,
        params: { mode: "confirmed-stored-absence" as const },
      };
      const day = {
        id: "daily",
        inputs: ["native"],
        kind: "resample" as const,
        params: {
          from: "hour" as const,
          to: "local-day" as const,
          mode: "sum-stored-views" as const,
        },
      };
      const run = (proof: RawObservedVisitHours) => {
        const result = executeInternalScopedMetricDag(proof, [node]);
        if (!result.ok) throw new Error(JSON.stringify(result.issue));
        return result.datasets.get("prefix")!;
      };
      const inputWire: unknown = JSON.parse(JSON.stringify(node));
      expect(canvasTransformSchema.safeParse(inputWire).success).toBe(false);
      for (const update of [
        { order: "utc-descending" },
        { partition: "site" },
        { frame: "rolling" },
        { basis: "elapsed-time" },
        { missing: "any-null-zero" },
      ])
        expect(
          canvasRuntimeCumulativeMeanSchema.safeParse({
            ...node,
            params: { ...node.params, ...update },
          }).success,
        ).toBe(false);
      const tests = [
        {
          zone: "America/New_York",
          start: Date.UTC(2026, 10, 1, 4),
          offsets: [0, 1, 2, 3, 4, 5],
          utcOffsets: [-14400, -14400, -18000, -18000, -18000],
          observations: [0, 1, 3, 0, 0],
          roundedQuotients: 2,
        },
        {
          zone: "America/New_York",
          start: Date.UTC(2026, 2, 8, 5),
          offsets: [0, 1, 2, 3, 4],
          utcOffsets: [-18000, -18000, -14400, -14400],
          observations: [0, 0, 2, 0],
          roundedQuotients: 1,
        },
        {
          zone: "Australia/Lord_Howe",
          start: Date.UTC(2026, 3, 4, 14),
          offsets: [0, 1, 1.5, 2.5],
          utcOffsets: [39600, 37800, 37800],
          observations: [2, 0, 0],
          roundedQuotients: 1,
        },
      ] as const;
      for (const {
        zone,
        start,
        offsets,
        utcOffsets,
        observations,
        roundedQuotients,
      } of tests) {
        local.db.exec("DELETE FROM visits");
        const bounds = offsets.map((x) => start + x * hour);
        const stops = bounds.slice(1);
        const startTimes = bounds.slice(0, -1);
        const end = bounds.at(-1)!;
        for (let b = 0; b < observations.length; b++)
          for (let i = 0; i < observations[b]!; i++) {
            const pk = (i % 2) + 1;
            const ts = startTimes[b]! + i;
            put.run(pk, "site-" + pk, `hour-${b}-${i}`, ts, ts);
          }
        put.run(3, "site-3", "excluded-foreign", start, start);
        put.run(1, "site-1", "excluded-before", start - 1, start);
        put.run(2, "site-2", "excluded-end", end, end);
        const proof = await read(start, end, zone);
        expect(factSql()).toHaveLength(2);
        const before = local.trace.preparedSql.length;
        const oracle = local.db
          .prepare(
            `WITH expected(lo,hi) AS (VALUES ${startTimes.map(() => "(?,?)").join(",")}),
          stored AS (
            SELECT v.visit_id,v.started_at FROM visits v
            JOIN site_identities i ON i.site_pk=v.site_pk JOIN sites s ON s.id=i.site_id
            WHERE s.team_id='team'
          ), observed AS (
            SELECT expected.lo,expected.hi,COUNT(stored.visit_id) AS n FROM expected
            LEFT JOIN stored ON stored.started_at>=expected.lo AND stored.started_at<expected.hi
            GROUP BY expected.lo,expected.hi
          )
          SELECT lo,hi,n,
            SUM(n) OVER prefix AS prefix_sum,
            COUNT(*) OVER prefix AS valid_buckets,
            AVG(n) OVER prefix AS avg_per_bucket
          FROM observed WINDOW prefix AS (ORDER BY lo ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
          ORDER BY lo`,
          )
          .all(...startTimes.flatMap((t, i) => [t, stops[i]!]));
        expect(oracle.map((r) => r.n)).toEqual(observations);
        const output = run(proof);
        expect(output.rows).toEqual(
          oracle.map((r, i) => ({
            key: [datasetValue(Number(r.lo))],
            values: {
              bucketStart: datasetValue(Number(r.lo)),
              bucketEndExclusive: datasetValue(Number(r.hi)),
              utcOffsetSeconds: datasetValue(utcOffsets[i]),
              views: datasetValue(Number(r.n)),
              observation: datasetValue(r.n ? "stored" : "confirmed-absent"),
              prefixViews: datasetValue(Number(r.prefix_sum)),
              prefixBuckets: datasetValue(Number(r.valid_buckets)),
              prefixMeanViews: datasetValue(Number(r.avg_per_bucket)),
            },
          })),
        );
        expect(
          output.columns
            .slice(-3)
            .map(({ id, type, unit, additivity }) => [
              id,
              type,
              unit,
              additivity,
            ]),
        ).toEqual([
          ["prefixViews", "integer", "count", "non-additive"],
          ["prefixBuckets", "integer", "count", "non-additive"],
          ["prefixMeanViews", "number", "views-per-bucket", "non-additive"],
        ]);
        expect(output.metadata).toMatchObject({
          grain: "visit-observation-hour",
          provenance: "derived",
          precision: "approximate",
          completeness: "complete",
          prefixMean: {
            kind: "stored-visit-hour-prefix",
            ...node.params,
            roundedQuotients,
          },
        });
        expect(output.metadata.analysis).toBeUndefined();
        expect(output.totals).toBeUndefined();
        if (zone === "Australia/Lord_Howe") {
          expect(output.rows[1]?.values.prefixMeanViews).toEqual(
            datasetValue(1),
          ); // elapsed-weighted would be 2/1.5.
        }
        expect(
          executeInternalScopedMetricDag(proof, [
            fill,
            { ...node, inputs: ["filled"] },
          ]),
        ).toMatchObject({
          ok: false,
          issue: {
            code: "unsupported_shape",
            path: ["transforms", 1, "inputs"],
          },
        });
        expect(
          executeInternalScopedMetricDag(proof, [
            node,
            {
              id: "post",
              kind: "reaggregate",
              inputs: ["prefix"],
              params: { fieldId: "prefixViews", as: "total" },
            },
          ]),
        ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
        expect(local.trace.preparedSql).toHaveLength(before);
      }
      local.db.exec("DELETE FROM visits");
      const start = Date.UTC(2026, 0, 1);
      const cap = await read(start, start + 100 * hour, "UTC");
      const missing = run(cap);
      expect(missing.rows).toHaveLength(100);
      expect(missing.rows.at(-1)?.values).toMatchObject({
        prefixViews: datasetValue(0),
        prefixMeanViews: datasetValue(0),
        prefixBuckets: datasetValue(100),
        observation: datasetValue("confirmed-absent"),
      });
      expect(missing.metadata).toMatchObject({
        precision: "exact",
        prefixMean: { roundedQuotients: 0 },
      });
      expect(factSql()).toHaveLength(2);
      const wholeDay = await read(start, start + 24 * hour, "UTC");
      expect(
        executeInternalScopedMetricDag(wholeDay, [
          day,
          { ...node, inputs: ["daily"] },
        ]),
      ).toMatchObject({
        ok: false,
        issue: { code: "unsupported_shape", path: ["transforms", 1, "inputs"] },
      });
      const projection = executeInternalScopedMetricDag(wholeDay, [
        node,
        {
          id: "projection",
          kind: "project",
          inputs: ["prefix"],
          params: { fields: [{ fieldId: "prefixMeanViews" }] },
        },
      ]);
      expect(
        projection.ok &&
          projection.datasets.get("projection")?.metadata.prefixMean,
      ).toBeUndefined();
      for (const [kind, opts, rangeEnd] of [
        ["data-unavailable", { sites: [] }, start + hour],
        ["not-found", { contextSites: subject.slice(0, 1) }, start + hour],
        ["query-cost-exceeded", {}, start + 101 * hour],
      ] as const) {
        await expect(read(start, rangeEnd, "UTC", opts)).rejects.toMatchObject({
          domainError: { kind },
        });
        expect(factSql()).toHaveLength(0);
      }

      const syntheticGrid = Array.from({ length: 2 }, (_, i) => ({
        startMs: start + i * hour,
        endExclusiveMs: start + (i + 1) * hour,
        utcOffsetSeconds: 0,
      }));
      const overflow = RawObservedVisitHours.fromCoveredCurrentRaw(
        "native",
        { fromMs: start, toMs: start + 2 * hour, timeZone: "UTC" },
        syntheticGrid,
        [
          { ...syntheticGrid[0]!, views: Number.MAX_SAFE_INTEGER },
          { ...syntheticGrid[1]!, views: 1 },
        ],
      )!;
      expect(executeInternalScopedMetricDag(overflow, [node])).toMatchObject({
        ok: false,
        issue: {
          code: "precision",
          path: ["transforms", 0, "params", "frame"],
        },
      });
    } finally {
      local.db.close();
    }
  });

  it("normalizes sparse retained Visit hours against the whole covered population only", async () => {
    const local = crossSiteFixture(3);
    try {
      local.db.exec(`DELETE FROM visits;
        INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('other','Other','other','owner');
        UPDATE sites SET team_id='other' WHERE id='site-3';`);
      const hour = 3_600_000;
      const start = Date.UTC(2026, 10, 1, 4),
        end = start + 4 * hour;
      const zone = "America/New_York";
      const siteIds: readonly SiteId[] = [
        "site-1" as SiteId,
        "site-2" as SiteId,
      ];
      const read = async (sites: readonly SiteId[] = siteIds) => {
        local.trace.preparedSql.length = 0;
        local.trace.bindings.length = 0;
        const scope = createSemanticSubjectDomain({
          origin: "team",
          teamId: "team" as TeamId,
          siteIds: sites,
        });
        return readRawObservedVisitHoursFromD1(
          local.env,
          scope,
          {
            context: teamQueryContext(
              "team",
              "private-dashboard",
              scope.siteIds,
            ),
            time: createQueryTime(start, end, zone, end),
            authorizationFingerprint: "owner-fixture",
          },
          "native",
          { now: () => end + 1 },
        );
      };
      const put = local.db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,started_at,last_activity_at,pathname,hostname
      ) VALUES (?,?,?,'s','v','complete',?,?,'/','test')`);
      const oracle = local.db.prepare(`WITH selected AS (
          SELECT CAST((v.started_at-?)/? AS INTEGER) AS utc_hour
          FROM visits v JOIN site_identities i ON i.site_pk=v.site_pk
          JOIN sites s ON s.id=i.site_id
          WHERE s.team_id='team' AND v.started_at>=? AND v.started_at<?
        ), hours(utc_hour) AS (VALUES(0),(1),(2),(3)),
        hourly AS (
          SELECT hours.utc_hour,COUNT(selected.utc_hour) AS views
          FROM hours LEFT JOIN selected ON selected.utc_hour=hours.utc_hour
          GROUP BY hours.utc_hour
        ), whole AS (
          SELECT *,SUM(views) OVER() AS report_views FROM hourly
        )
        SELECT utc_hour,views,report_views,
          CAST(views AS REAL)/nullif(report_views,0) AS share
        FROM whole ORDER BY utc_hour`);
      const operator = {
        id: "share",
        kind: "normalizeVisitShare" as const,
        inputs: ["native"],
        params: {
          unit: "ratio" as const,
          basis: "whole-covered-report" as const,
        },
      };
      const fill = {
        id: "filled",
        kind: "zeroFill" as const,
        inputs: ["native"],
        params: { mode: "confirmed-stored-absence" as const },
      };
      const facts = () =>
        local.trace.preparedSql.filter((sql) => /\bFROM visits\b/i.test(sql));
      const asPublic: unknown = JSON.parse(JSON.stringify(operator));
      expect(canvasTransformSchema.safeParse(asPublic).success).toBe(false);
      expect(
        canvasRuntimeNormalizeVisitShareSchema.safeParse({
          ...operator,
          params: { ...operator.params, basis: "after-filter" },
        }).success,
      ).toBe(false);
      expect(
        canvasRuntimeNormalizeVisitShareSchema.safeParse({
          ...operator,
          params: { ...operator.params, unit: "percent" },
        }).success,
      ).toBe(false);
      for (const [first, repeat, whole, rounded] of [
        [1, 2, 3, 2],
        [1, 3, 4, 0],
        [0, 0, 0, 0],
      ] as const) {
        local.db.exec("DELETE FROM visits");
        for (const [bucket, n, pk] of [
          [1, first, 1],
          [2, repeat, 2],
        ] as const) {
          const ts = start + bucket * hour;
          for (let j = 0; j < n; j++)
            put.run(
              pk,
              "site-" + pk,
              `observed-${bucket}-${j}`,
              ts + j,
              ts + j,
            );
        }
        put.run(3, "site-3", "foreign", start, start);
        put.run(1, "site-1", "exclusive-before", start - 1, start);
        put.run(2, "site-2", "exclusive-after", end, end);
        const proof = await read();
        expect(facts()).toHaveLength(2);
        const before = local.trace.preparedSql.length;
        const expected = oracle.all(start, hour, start, end);
        expect(expected.map((r) => r.views)).toEqual([0, first, repeat, 0]);
        const result = executeInternalScopedMetricDag(proof, [operator]);
        if (!result.ok) throw new Error(JSON.stringify(result.issue));
        const output = result.datasets.get("share")!;
        expect(output.rows).toEqual(
          expected.map((r, i) => {
            const lo = start + i * hour;
            expect(r.report_views).toBe(whole);
            return {
              key: [datasetValue(lo)],
              values: {
                bucketStart: datasetValue(lo),
                bucketEndExclusive: datasetValue(lo + hour),
                utcOffsetSeconds: datasetValue(i < 2 ? -14400 : -18000),
                views: datasetValue(Number(r.views)),
                observation: datasetValue(
                  r.views ? "stored" : "confirmed-absent",
                ),
                shareOfReportViews: datasetValue(
                  r.share === null ? null : Number(r.share),
                ),
              },
            };
          }),
        );
        expect(output.columns.at(-1)).toMatchObject({
          id: "shareOfReportViews",
          unit: "ratio",
          type: "number",
          nullable: true,
          additivity: "non-additive",
        });
        expect(output.metadata).toMatchObject({
          provenance: "derived",
          precision: rounded ? "approximate" : "exact",
          completeness: "complete",
          storedVisitShare: {
            kind: "stored-visit-hour-share",
            basis: "whole-covered-report",
            reportViews: whole,
            denominator: whole ? "positive" : "zero",
            roundedQuotients: rounded,
          },
        });
        expect(output.metadata.analysis).toBeUndefined();
        expect(output.metadata.totalBasis).toBeUndefined();
        expect(output.metadata.additivePartitionFields).toBeUndefined();
        expect(output.totals).toBeUndefined();
        expect(
          executeInternalScopedMetricDag(proof, [
            fill,
            { ...operator, inputs: ["filled"] },
          ]),
        ).toMatchObject({
          ok: false,
          issue: {
            code: "unsupported_shape",
            path: ["transforms", 1, "inputs"],
          },
        });
        expect(
          executeInternalScopedMetricDag(proof, [
            operator,
            { ...operator, id: "reused", inputs: ["share"] },
          ]),
        ).toMatchObject({
          ok: false,
          issue: { code: "unsupported_shape" },
        });
        const projected = executeInternalScopedMetricDag(proof, [
          operator,
          {
            id: "projection",
            inputs: ["share"],
            kind: "project",
            params: { fields: [{ fieldId: "shareOfReportViews" }] },
          },
        ]);
        expect(
          projected.ok &&
            projected.datasets.get("projection")?.metadata.storedVisitShare,
        ).toBeUndefined();
        expect(local.trace.preparedSql).toHaveLength(before);
      }
      await expect(read([])).rejects.toMatchObject({
        domainError: { kind: "data-unavailable" },
      });
      expect(facts()).toHaveLength(0);
      await expect(read(["site-3" as SiteId])).rejects.toMatchObject({
        domainError: { kind: "not-found" },
      });
      expect(facts()).toHaveLength(0);
      const grid = Array.from({ length: 2 }, (_, i) => ({
        startMs: start + i * hour,
        endExclusiveMs: start + (i + 1) * hour,
        utcOffsetSeconds: -14400,
      }));
      const unsafe = RawObservedVisitHours.fromCoveredCurrentRaw(
        "native",
        { fromMs: start, toMs: start + 2 * hour, timeZone: zone },
        grid,
        [
          { ...grid[0]!, views: Number.MAX_SAFE_INTEGER },
          { ...grid[1]!, views: 1 },
        ],
      )!;
      expect(executeInternalScopedMetricDag(unsafe, [operator])).toMatchObject({
        ok: false,
        issue: {
          code: "precision",
          path: ["transforms", 0, "params", "basis"],
        },
      });
    } finally {
      local.db.close();
    }
  });

  it("appends two valid result branches of one authorized native read without deduplicating or certifying their population", async () => {
    const local = crossSiteFixture(100);
    try {
      local.db.exec(`DELETE FROM visits;
        INSERT INTO teams(id,name,slug,owner_user_id)
          VALUES ('other','Other','other','owner');
        UPDATE sites SET team_id='other' WHERE id='site-100';`);
      const add = local.db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,
        started_at,last_activity_at,pathname,hostname
      ) VALUES (?,?,?,'session','visitor','complete',?,?,'/','example.test')`);
      for (const [pk, views] of [
        [1, 4],
        [2, 7],
        [3, 7],
        [99, 8],
        [100, 17],
      ] as const)
        for (let index = 0; index < views; index++)
          add.run(
            pk,
            "site-" + pk,
            `union-${pk}-${index}`,
            from + index,
            from + index,
          );
      add.run(2, "site-2", "outside-union", from + day, from + day);
      const time = createQueryTime(from, from + day, "UTC", twoDays.nowMs);
      const filter = (id: string, operator: "ge" | "le") => ({
        id,
        kind: "filter" as const,
        inputs: ["sites"],
        params: {
          mode: "all" as const,
          predicates: [{ fieldId: "views", operator, value: 7 }],
        },
      });
      const sort = (id: string, source: string) => ({
        id,
        kind: "sort" as const,
        inputs: [source],
        params: {
          order: [
            {
              fieldId: "site",
              direction: "asc" as const,
              absent: "last" as const,
            },
          ],
        },
      });
      const append = {
        id: "appended",
        kind: "union" as const,
        inputs: ["left", "right"],
        params: { mode: "append" as const },
      };
      const graph = [
        filter("a", "ge"),
        sort("left", "a"),
        filter("b", "le"),
        sort("right", "b"),
        append,
      ];
      const ids = local.ids.slice(0, 99).reverse();
      const domain = createSemanticSubjectDomain({
        origin: "team",
        teamId: "team" as TeamId,
        siteIds: ids.map((id) => id as SiteId),
      });
      const proof = await readRawVisitSiteMetricPartitionsFromD1(
        local.env,
        domain,
        {
          context: teamQueryContext(
            "team",
            "private-dashboard",
            domain.siteIds,
          ),
          time,
          authorizationFingerprint: "fixture-owner",
        },
        "sites",
        "views",
      );
      const factReads = () =>
        local.trace.preparedSql.filter((sql) => /\bFROM visits\b/i.test(sql));
      expect(factReads()).toHaveLength(4);
      const oldReadCount = local.trace.preparedSql.length;
      const result = executeInternalScopedMetricDag(proof, graph);
      if (!result.ok) throw new Error(JSON.stringify(result.issue));
      const rows = result.datasets.get("appended")!;
      const oracle = local.db
        .prepare(
          `WITH counts AS (
          SELECT v.site_id AS site, COUNT(*) AS views
          FROM visits AS v JOIN sites AS s ON s.id = v.site_id
          WHERE s.team_id='team'
            AND v.site_id IN (${ids.map(() => "?").join(",")})
            AND v.started_at>=? AND v.started_at<?
          GROUP BY v.site_id
        )
        SELECT 0 AS ordinal, site, views FROM counts WHERE views>=7
        UNION ALL
        SELECT 1 AS ordinal, site, views FROM counts WHERE views<=7
        ORDER BY ordinal, site COLLATE BINARY`,
        )
        .all(...ids, from, from + day);
      expect(oracle.map(({ site }) => site)).toEqual([
        "site-2",
        "site-3",
        "site-99",
        "site-1",
        "site-2",
        "site-3",
      ]);
      expect(rows.rows).toEqual(
        oracle.map(({ ordinal, site, views }) => ({
          key: [datasetValue(ordinal as number), datasetValue(site as string)],
          values: {
            site: datasetValue(site as string),
            views: datasetValue(views as number),
          },
        })),
      );
      expect(rows.metadata).toMatchObject({
        precision: "exact",
        completeness: "unknown",
        provenance: "derived",
        window: { fromMs: from, toMs: from + day, timeZone: "UTC" },
        appendSelection: {
          kind: "append",
          order: "left-right",
          leftRows: 3,
          rightRows: 3,
          siteKeyUniqueness: "not-proven",
          population: "unproven",
        },
      });
      expect(rows.metadata.totalBasis).toBeUndefined();
      expect(rows.metadata.additivePartitionFields).toBeUndefined();
      expect(rows.metadata.analysis).toBeUndefined();
      expect(rows.totals).toBeUndefined();
      expect(rows.columns.find(({ id }) => id === "views")?.additivity).toBe(
        "non-additive",
      );
      expect(
        executeInternalScopedMetricDag(proof, [
          ...graph,
          {
            id: "merged",
            kind: "reaggregate",
            inputs: ["appended"],
            params: { fieldId: "views", as: "total" },
          },
        ]),
      ).toMatchObject({ ok: false, issue: { code: "unsupported_shape" } });
      expect(local.trace.preparedSql).toHaveLength(oldReadCount);
      expect(factReads()).toHaveLength(4);
    } finally {
      local.db.close();
    }
  });

  it("limits complete authorized Visit site counts after global aggregation and explicit site-ID ties", async () => {
    const local = crossSiteFixture(100);
    try {
      local.db.exec(`DELETE FROM visits;
        INSERT INTO teams(id,name,slug,owner_user_id)
          VALUES ('foreign','Foreign','foreign','owner');
        UPDATE sites SET team_id='foreign' WHERE id='site-100';`);
      const add = local.db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,
        started_at,last_activity_at,pathname,hostname
      ) VALUES (?,?,?,'session','visitor','complete',?,?,'/','example.test')`);
      for (const [pk, count] of [
        [1, 5],
        [2, 2],
        [3, 9],
        [10, 5],
        [98, 12],
        [99, 9],
        [100, 30],
      ] as const)
        for (let index = 0; index < count; index++)
          add.run(
            pk,
            "site-" + pk,
            `top-${pk}-${index}`,
            from + index,
            from + index,
          );
      for (const instant of [from - 1, from + day])
        for (let index = 0; index < 25; index++)
          add.run(
            40,
            "site-40",
            `outside-${instant}-${index}`,
            instant,
            instant,
          );
      const time = createQueryTime(from, from + day, "UTC", twoDays.nowMs);
      const top = (limit: number) => ({
        id: "ranked",
        kind: "top" as const,
        inputs: ["sites"],
        params: {
          limit,
          order: "views-desc" as const,
          tie: "site-id-asc" as const,
        },
      });
      const reaggregate = (id: string, input: string) => ({
        id,
        kind: "reaggregate" as const,
        inputs: [input],
        params: { fieldId: "views", as: "sum" },
      });
      expect(canvasTransformSchema.safeParse(top(2)).success).toBe(false);
      async function read(
        ids: readonly string[],
        audience: "private-dashboard" | "api-v1" = "private-dashboard",
      ) {
        const snapshot = createSemanticSubjectDomain({
          origin: "team",
          teamId: "team" as TeamId,
          siteIds: ids.map((id) => id as SiteId),
        });
        local.trace.preparedSql.length = 0;
        local.trace.bindings.length = 0;
        return readRawVisitSiteMetricPartitionsFromD1(
          local.env,
          snapshot,
          {
            context: teamQueryContext("team", audience, snapshot.siteIds),
            time,
            authorizationFingerprint: "fixture-owner",
          },
          "sites",
          "views",
        );
      }
      async function run(
        ids: readonly string[],
        wanted: number,
        statements: number,
      ) {
        const proof = await read(ids);
        const fact = () =>
          local.trace.preparedSql.filter((sql) => /\bFROM visits\b/i.test(sql));
        expect(fact()).toHaveLength(statements);
        const oracle = ids.length
          ? local.db
              .prepare(
                `SELECT v.site_id AS site, COUNT(*) AS views
                FROM visits AS v JOIN sites AS s ON s.id = v.site_id
                WHERE s.team_id = 'team'
                  AND v.site_id IN (${ids.map(() => "?").join(",")})
                  AND v.started_at >= ? AND v.started_at < ?
                GROUP BY v.site_id ORDER BY views DESC, site COLLATE BINARY ASC LIMIT ?`,
              )
              .all(...ids, from, from + day, wanted)
          : [];
        const result = executeInternalScopedMetricDag(proof, [top(wanted)]);
        if (!result.ok) throw new Error(JSON.stringify(result.issue));
        const ranked = result.datasets.get("ranked")!;
        const omitted = proof.table.rows.length - oracle.length;
        expect(ranked.rows.map(({ values }) => values)).toEqual(
          oracle.map(({ site, views }) => ({
            site: datasetValue(site as string),
            views: datasetValue(views as number),
          })),
        );
        expect(ranked.metadata).toMatchObject({
          provenance: "derived",
          completeness: omitted ? "partial" : "complete",
          precision: "exact",
          cursor: null,
          ...(omitted ? { truncated: true } : {}),
          window: { fromMs: from, toMs: from + day, timeZone: "UTC" },
          topSelection: {
            kind: "top-n",
            limit: wanted,
            order: "views-desc",
            tie: "site-id-asc",
            upstreamRows: proof.table.rows.length,
            returnedRows: oracle.length,
            omittedRows: omitted,
          },
        });
        expect(ranked.totals).toBeUndefined();
        expect(ranked.metadata.analysis).toBeUndefined();
        expect(ranked.metadata.additivePartitionFields).toBeUndefined();
        expect(ranked.metadata.totalBasis).toBeUndefined();
        expect(
          executeInternalScopedMetricDag(proof, [
            top(wanted),
            reaggregate("not_mergeable", "ranked"),
          ]),
        ).toMatchObject({
          ok: false,
          issue: {
            code: "unsupported_shape",
            path: ["transforms", 1, "params", "fieldId"],
          },
        });
        expect(fact()).toHaveLength(statements);
        return { proof, ranked };
      }

      await run([], 2, 0);
      await run(["site-60"], 2, 2);
      await run(["site-1"], 1, 2);
      await run(["site-1", "site-2"], 1, 2);
      const domain = local.ids.slice(0, 99);
      const ranked = await run([...domain].reverse(), 2, 4);
      expect(ranked.ranked.rows.map(({ key }) => key)).toEqual([
        [datasetValue("site-98")],
        [datasetValue("site-3")],
      ]);
      local.db.exec("UPDATE sites SET name='ZZZ' WHERE id='site-3'");
      const renamed = await run(domain, 2, 4);
      expect(renamed.ranked.rows).toEqual(ranked.ranked.rows);
      await run(domain, 50, 4);
      const { proof } = ranked;
      expect(executeInternalScopedMetricDag(proof, [top(0)])).toMatchObject({
        ok: false,
        issue: {
          code: "invalid_transform",
          path: ["transforms", 0, "params", "limit"],
        },
      });
      expect(executeInternalScopedMetricDag(proof, [top(51)])).toMatchObject({
        ok: false,
        issue: { code: "invalid_transform" },
      });
      expect(
        executeInternalScopedMetricDag(proof, [
          {
            kind: "project",
            id: "detached",
            inputs: ["sites"],
            params: { fields: [{ fieldId: "site" }, { fieldId: "views" }] },
          },
          { ...top(2), inputs: ["detached"] },
        ]),
      ).toMatchObject({
        ok: false,
        issue: { code: "unsupported_shape", path: ["transforms", 1] },
      });
      await expect(read(["site-100"])).rejects.toMatchObject({
        domainError: { kind: "not-found", resource: "site" },
      });
      expect(
        local.trace.preparedSql.filter((sql) => /\bFROM visits\b/i.test(sql)),
      ).toHaveLength(0);
      await expect(read(["site-1"], "api-v1")).rejects.toMatchObject({
        domainError: { kind: "not-found", resource: "site" },
      });
      expect(
        local.trace.preparedSql.filter((sql) => /\bFROM visits\b/i.test(sql)),
      ).toHaveLength(0);
    } finally {
      local.db.close();
    }
  });

  it("reaggregates a true scalar Visit.views count under the sealed raw site proof", async () => {
    const local = crossSiteFixture(100);
    try {
      local.db.exec(`DELETE FROM visits;
        INSERT INTO sites(id,team_id,name,domain)
          VALUES ('site-101','team','Uninitialized','uninitialized.example.test');`);
      const add = local.db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,
        started_at,last_activity_at,pathname,hostname
      ) VALUES (?,?,?,' ','','complete',?,?,'/','example.test')`);
      for (const [pk, visits] of [
        [1, 2],
        [2, 8],
        [99, 5],
      ] as const) {
        for (let i = 0; i < visits; i++)
          add.run(pk, `site-${pk}`, `page-${pk}-${i}`, from + i, from + i);
      }
      add.run(1, "site-1", "before", from - 1, from);
      add.run(99, "site-99", "end", from + day, from + day + 1);

      const time = createQueryTime(from, from + day, "UTC", twoDays.nowMs);
      const node = {
        id: "merged",
        kind: "reaggregate" as const,
        inputs: ["sites"],
        params: { fieldId: "views", as: "count" },
      };
      expect(canvasTransformSchema.safeParse(node).success).toBe(false);
      async function read(
        ids: readonly string[],
        audience: "private-dashboard" | "api-v1" = "private-dashboard",
      ) {
        const scope = createSemanticSubjectDomain({
          origin: "team",
          teamId: "team" as TeamId,
          siteIds: ids.map((id) => id as SiteId),
        });
        local.trace.preparedSql.length = 0;
        local.trace.bindings.length = 0;
        return readRawVisitSiteMetricPartitionsFromD1(
          local.env,
          scope,
          {
            context: teamQueryContext("team", audience, scope.siteIds),
            time,
            authorizationFingerprint: "fixture-owner",
          },
          "sites",
          "views",
        );
      }

      for (const [ids, expected, reads] of [
        [[], null, 0],
        [["site-101"], 0, 2],
        [["site-1"], 2, 2],
        [["site-1", "site-99"], 7, 2],
        [local.ids.filter((id) => id !== "site-2").reverse(), 7, 4],
      ] as const) {
        const proof = await read(ids);
        const queries = local.trace.preparedSql.filter((sql) =>
          /\bFROM visits\b/i.test(sql),
        );
        expect(queries).toHaveLength(reads);
        expect(
          queries.every(
            (sql) =>
              !sql.includes("bounce_sessions") &&
              !sql.includes("count(DISTINCT"),
          ),
        ).toBe(true);
        if (reads === 4)
          expect(
            queries.map(
              (sql) =>
                local.trace.bindings[local.trace.preparedSql.indexOf(sql)]!
                  .length,
            ),
          ).toEqual([100, 100, 5, 5]);
        if (ids.length) {
          const oracle = local.db
            .prepare(
              `SELECT count(*) AS pages FROM visits
            WHERE site_pk IN (${ids.map(() => "?").join(",")})
              AND started_at >= ? AND started_at < ?`,
            )
            .get(
              ...ids.map((id) => Number(id.split("-")[1])),
              from,
              from + day,
            )!;
          expect(oracle.pages).toBe(expected);
        }
        expect(JSON.stringify(proof)).toBe("{}");
        expect(proof.table.metadata.analysis).toMatchObject({
          metric: "visit.views",
          lineage: "private-raw-query",
          subject: { kind: "authorized-site-domain", siteCount: ids.length },
          population:
            expected === null
              ? "empty-scope"
              : expected === 0
                ? "no-observations"
                : "observed",
          report: { fromMs: from, toMs: from + day, timeZone: "UTC" },
          reaggregation: "unavailable",
        });
        const before = local.trace.preparedSql.length;
        const merged = executeInternalScopedMetricDag(proof, [node]);
        expect(merged.ok && merged.datasets.get("merged")).toMatchObject({
          columns: [
            { type: "integer", unit: "count", semanticType: "page-views" },
          ],
          rows: [{ key: [], values: { count: datasetValue(expected) } }],
          metadata: {
            analysis: {
              grain: "scalar",
              keys: null,
              lineage: "private-state-finalization",
            },
          },
        });
        expect(local.trace.preparedSql).toHaveLength(before);
      }

      const proof = await read(["site-1", "site-99"]);
      const existing = await queryAuthorizedVisitExploreFromD1(
        local.env,
        teamVisit(["site-1", "site-99"], {
          time,
          dimensions: [],
          sort: undefined,
          measures: [{ id: "pv", operation: "metric", metric: "views" }],
        }),
        {},
      );
      expect(existing.value.rows.map((row) => row.measures)).toEqual([
        { pv: 7 },
      ]);
      expect(existing.value).not.toHaveProperty("analysis");
      const literal = executeCanvasTransforms(
        [proof.table],
        [
          {
            id: "literal",
            kind: "group",
            inputs: ["sites"],
            params: {
              keys: [],
              measures: [{ as: "rows", operator: "countRows" }],
            },
          },
        ],
      );
      expect(
        literal.ok && literal.datasets.get("literal")?.rows[0]?.values.rows,
      ).toEqual(datasetValue(2));
      await expect(read(["site-1"], "api-v1")).rejects.toMatchObject({
        domainError: { kind: "not-found", resource: "site" },
      });
      expect(local.trace.preparedSql).toHaveLength(0);
      await expect(
        read(Array.from({ length: 1001 }, (_, i) => `site-${i + 1}`)),
      ).rejects.toMatchObject({
        domainError: { kind: "query-cost-exceeded" },
      });
      expect(local.trace.preparedSql).toHaveLength(0);
      local.db.exec(`INSERT INTO teams(id,name,slug,owner_user_id)
        VALUES ('other','Other','other','owner');
        UPDATE sites SET team_id = 'other' WHERE id = 'site-99';`);
      await expect(read(["site-1", "site-99"])).rejects.toMatchObject({
        domainError: { kind: "not-found", resource: "site" },
      });
      expect(
        local.trace.preparedSql.some((sql) => /\bFROM visits\b/i.test(sql)),
      ).toBe(false);

      local.db
        .prepare(
          `WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<50001)
        INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,status,started_at,last_activity_at,pathname,hostname)
        SELECT 1,'site-1','budget-'||v,' ','','complete',?,?,'/','example.test' FROM n`,
        )
        .run(from, from);
      await expect(read(["site-1"])).rejects.toMatchObject({
        domainError: { kind: "query-cost-exceeded" },
      });
      expect(
        local.trace.preparedSql.filter((sql) => /\bFROM visits\b/i.test(sql)),
      ).toHaveLength(1);
    } finally {
      local.db.close();
    }
  });

  it("shares one sealed raw Visit query for exact duration sum, min, and max through the Canvas DAG", async () => {
    const local = crossSiteFixture(100);
    try {
      local.db.exec("DELETE FROM visits");
      const add = local.db.prepare(`INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,
        started_at,last_activity_at,pathname,hostname,duration_ms
      ) VALUES (?,?,?,'same','visitor','complete',?,?,'/','example.test',?)`);
      for (const [site, durations] of [
        [1, [0, 12, 12, null, -1]],
        [99, [100, 180, 180]],
        [2, [9999]],
        [3, [0, 0]],
        [4, [null, -1]],
        [5, [11, 11]],
      ] as const) {
        for (const [i, duration] of durations.entries())
          add.run(
            site,
            `site-${site}`,
            `duration-${site}-${i}`,
            from + i,
            from + i,
            duration,
          );
      }
      add.run(1, "site-1", "before", from - 1, from, 900);
      add.run(99, "site-99", "end", from + day, from + day, 950);
      const current = createQueryTime(from, from + day, "UTC", twoDays.nowMs);
      const nodes = VISIT_DURATION_STATISTIC_FIELDS.map((metric) => ({
        id: `aggregate_${metric}`,
        kind: "reaggregate" as const,
        inputs: ["sites"],
        params: { fieldId: metric, as: "ms" },
      }));
      expect(canvasTransformSchema.safeParse(nodes[0]).success).toBe(false);
      async function read(ids: readonly string[]) {
        local.trace.preparedSql.length = 0;
        local.trace.bindings.length = 0;
        const snapshot = createSemanticSubjectDomain({
          origin: "team",
          teamId: "team" as TeamId,
          siteIds: ids.map((id) => id as SiteId),
        });
        return readRawVisitSiteMetricPartitionsFromD1(
          local.env,
          snapshot,
          {
            context: teamQueryContext(
              "team",
              "private-dashboard",
              snapshot.siteIds,
            ),
            time: current,
            authorizationFingerprint: "fixture-owner",
          },
          "sites",
          "durationSampleStatistics",
        );
      }

      for (const [ids, expected, reads] of [
        [[], [null, null, null], 0],
        [["site-4"], [null, null, null], 2],
        [["site-3"], [0, 0, 0], 2],
        [["site-5"], [22, 11, 11], 2],
        [["site-1"], [24, 0, 12], 2],
        [["site-1", "site-99"], [484, 0, 180], 2],
        [local.ids.filter((id) => id !== "site-2").reverse(), [506, 0, 180], 4],
      ] as const) {
        const proof = await read(ids);
        const factSQL = local.trace.preparedSql.filter((sql) =>
          /\bFROM visits\b/i.test(sql),
        );
        expect(factSQL).toHaveLength(reads);
        const aggregateSQL = factSQL.filter((sql) =>
          sql.includes("sampleMinMs"),
        );
        expect(aggregateSQL).toHaveLength(reads / 2);
        for (const sql of aggregateSQL) {
          expect(sql).toContain("MIN(f.explore_duration) AS sampleMinMs");
          expect(sql).toContain("MAX(f.explore_duration) AS sampleMaxMs");
          expect(sql).toContain("TOTAL(f.explore_duration) AS totalDurationMs");
          expect(sql).toContain("count(f.explore_duration) AS durationViews");
        }
        if (reads === 4)
          expect(
            factSQL.map(
              (sql) =>
                local.trace.bindings[local.trace.preparedSql.indexOf(sql)]!
                  .length,
            ),
          ).toEqual([100, 100, 5, 5]);
        expect(JSON.stringify(proof)).toBe("{}");
        if (ids.length) {
          const oracle = local.db
            .prepare(
              `SELECT SUM(duration_ms) s, MIN(duration_ms) lo, MAX(duration_ms) hi
            FROM visits WHERE site_pk IN (${ids.map(() => "?").join(",")})
              AND started_at >= ? AND started_at < ?
              AND typeof(duration_ms) IN ('integer','real') AND duration_ms >= 0`,
            )
            .get(
              ...ids.map((id) => Number(id.split("-")[1])),
              from,
              from + day,
            )!;
          expect(Object.values(oracle)).toEqual(expected);
        }
        const before = local.trace.preparedSql.length;
        const merged = executeInternalScopedMetricDag(proof, nodes);
        expect(merged.ok).toBe(true);
        if (!merged.ok) throw new Error(merged.issue.message);
        for (const [index, node] of nodes.entries())
          expect(merged.datasets.get(node.id)).toMatchObject({
            columns: [
              {
                type: "integer",
                unit: "ms",
                semanticType: "duration",
                additivity: "non-additive",
              },
            ],
            rows: [{ values: { ms: datasetValue(expected[index]) } }],
          });
        expect(local.trace.preparedSql).toHaveLength(before);
      }

      const legacy = await queryAuthorizedVisitExploreFromD1(
        local.env,
        teamVisit(["site-1", "site-99"], {
          time: current,
          dimensions: [],
          sort: undefined,
          measures: [
            { id: "legacyMean", operation: "metric", metric: "avgDurationMs" },
            {
              id: "durationMean",
              operation: "avg",
              field: { kind: "visit", field: "durationMs" },
            },
          ],
        }),
        {},
      );
      expect(legacy.value.rows[0]?.measures).toEqual({
        legacyMean: 242,
        durationMean: 484 / 6,
      });
      const update = local.db.prepare(
        "UPDATE visits SET duration_ms=? WHERE visit_id=?",
      );
      update.run(100.5, "duration-99-0");
      update.run(179.5, "duration-99-1"); // Integral total still contains inexact samples.
      await expect(read(["site-1", "site-99"])).rejects.toMatchObject({
        domainError: {
          kind: "invalid-input",
          issues: [{ path: "measures", code: "unsafe_measure_value" }],
        },
      });
      update.run(100, "duration-99-0");
      update.run(180, "duration-99-1");
      update.run(Number.MAX_SAFE_INTEGER - 24, "duration-1-0");
      const notSafelyMergeable = await read(["site-1", "site-99"]);
      expect(
        executeInternalScopedMetricDag(notSafelyMergeable, nodes),
      ).toMatchObject({
        ok: false,
        issue: { code: "precision" },
      });
    } finally {
      local.db.close();
    }
  });

  it("keeps timed counts but refuses unproven fractional or overflowing duration totals", async () => {
    const update = f.db.prepare(
      "UPDATE visits SET duration_ms=? WHERE visit_id=?",
    );
    const a = "site-1-0";
    const b = "site-99-0";
    const scopes = {
      dimensions: [],
      sort: undefined,
    } as const satisfies Partial<VisitExploreQuery>;
    const unsafe = {
      domainError: {
        kind: "invalid-input",
        issues: [{ path: "measures", code: "unsafe_measure_value" }],
      },
    };
    try {
      update.run(0.5, a);
      update.run(0.5, b);
      expect(
        f.db
          .prepare(
            `
        SELECT sum(duration_ms) AS total,
          count(*) FILTER (WHERE typeof(duration_ms)='real') AS fractional
        FROM visits
      `,
          )
          .get(),
      ).toEqual({ total: 7, fractional: 2 });
      const count = await queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(f.ids, {
          ...scopes,
          measures: [
            { id: "timed", operation: "metric", metric: "durationViews" },
          ],
        }),
        {},
      );
      expect(count.value.rows.map((row) => row.measures)).toEqual([
        { timed: 4 },
      ]);

      for (const measure of [
        { id: "duration", operation: "metric", metric: "totalDurationMs" },
        {
          id: "mean",
          operation: "avg",
          field: { kind: "visit", field: "durationMs" },
        },
      ] as const) {
        await expect(
          queryAuthorizedVisitExploreFromD1(
            f.env,
            teamVisit(f.ids, { ...scopes, measures: [measure] }),
            {},
          ),
        ).rejects.toMatchObject(unsafe);
      }

      // Each site's subtotal fits Number, their combined exact sum does not.
      update.run(Number.MAX_SAFE_INTEGER, a);
      update.run(0, b);
      await expect(
        queryAuthorizedVisitExploreFromD1(
          f.env,
          teamVisit(f.ids, {
            ...scopes,
            measures: [
              {
                id: "duration",
                operation: "metric",
                metric: "totalDurationMs",
              },
            ],
          }),
          {},
        ),
      ).rejects.toMatchObject(unsafe);
    } finally {
      update.run(10, a);
      update.run(0, b);
    }
  });

  it("reads every Visit measure and statistic over one shard and only mergeable ones across shards", async () => {
    const durationMs = { kind: "visit", field: "durationMs" } as const;
    const mergeable = [
      { id: "pv", operation: "metric", metric: "views" },
      { id: "sum", operation: "sum", field: durationMs },
      { id: "min", operation: "min", field: durationMs },
      { id: "max", operation: "max", field: durationMs },
      { id: "mean", operation: "avg", field: durationMs },
    ] satisfies VisitExploreQuery["measures"];
    // Written against the stored rows, not the provider's CTEs.
    const oracle = f.db
      .prepare(
        `SELECT count(*) AS pv, sum(duration_ms) AS sum, min(duration_ms) AS min,
           max(duration_ms) AS max, avg(duration_ms) AS mean
         FROM visits WHERE started_at>=? AND started_at<?`,
      )
      .get(from, twoDays.endExclusiveMs);
    expect(oracle).toEqual({ pv: 38, sum: 16, min: 0, max: 10, mean: 4 });
    for (const [siteIds, reads] of [
      [["site-1", "site-99"], 2],
      [[...f.ids.slice(0, 49), "site-99"], 2],
      [f.ids, 4],
    ] as const) {
      f.trace.preparedSql.length = 0;
      const result = await queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(siteIds, { dimensions: [], measures: mergeable }),
        {},
      );
      expect(result.value.rows.map((row) => row.measures)).toEqual([oracle]);
      expect(f.trace.preparedSql).toHaveLength(reads);
    }

    const pair = ["site-1", "site-99"];
    const distinct = [
      {
        id: "paths",
        operation: "count_distinct",
        field: { kind: "visit", field: "pathname" },
      },
      {
        id: "sites",
        operation: "count_distinct",
        field: { kind: "visit", field: "site" },
      },
    ] satisfies VisitExploreQuery["measures"];
    const statistics = [
      { id: "median", operation: "median", field: durationMs },
      { id: "range", operation: "range", field: durationMs },
    ] satisfies VisitExploreQuery["statistics"];
    const complete = await queryAuthorizedVisitExploreFromD1(
      f.env,
      teamVisit(pair, {
        dimensions: [],
        measures: distinct,
        statistics,
        sort: { id: "paths", direction: "desc" },
      }),
      {},
    );
    // Both sites share /x, so distinct paths are three, not two plus two.
    expect(complete.value.rows).toMatchObject([
      {
        measures: { paths: 3, sites: 2 },
        // Durations are 10 on one site and 0, 2, 4 on the other.
        statistics: { median: { value: "3" }, range: { value: "10" } },
      },
    ]);
    // A distribution card asks for nothing but its statistic.
    const alone = await queryAuthorizedVisitExploreFromD1(
      f.env,
      teamVisit(pair, {
        dimensions: [],
        measures: [],
        statistics,
        sort: undefined,
      }),
      {},
    );
    expect(alone.value.rows).toMatchObject([
      { statistics: complete.value.rows[0]!.statistics },
    ]);

    f.trace.preparedSql.length = 0;
    for (const [override, path, code] of [
      [
        { measures: distinct },
        "measures.0",
        "unsupported_sharded_visit_measure",
      ],
      [
        { measures: [mergeable[0]!], statistics },
        "statistics",
        "unsupported_sharded_visit_statistic",
      ],
    ] satisfies Array<[Partial<VisitExploreQuery>, string, string]>)
      await expect(
        queryAuthorizedVisitExploreFromD1(
          f.env,
          teamVisit(f.ids, { dimensions: [], sort: undefined, ...override }),
          {},
        ),
      ).rejects.toMatchObject({
        domainError: { kind: "invalid-input", issues: [{ path, code }] },
      });
    expect(f.trace.preparedSql).toHaveLength(0);
  });

  it("rejects unsupported team Visit aggregates and returns typed empty for an empty authorized team", async () => {
    f.trace.preparedSql.length = 0;
    const empty = await queryAuthorizedVisitExploreFromD1(
      f.env,
      teamVisit([]),
      {},
    );
    expect(empty.value).toMatchObject({
      columns: [{ id: "path" }, { id: "pv" }],
      rows: [],
      pagination: { returned: 0, hasMore: false },
    });
    const historical = await queryAuthorizedVisitExploreFromD1(
      f.env,
      teamVisit([], {
        filters: parseFilterDsl("count(PAGE) eq 1", analyticsFilterRegistry),
        scopePreference: "session",
        comparison: {
          referenceTime: createQueryTime(
            from - day,
            from,
            "UTC",
            twoDays.nowMs,
          ),
        },
      }),
      {},
    );
    expect(historical.value).toMatchObject({
      columns: [{ id: "path" }, { id: "pv" }],
      rows: [],
      comparison: { rows: [] },
    });
    await expect(
      queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(f.ids, {
          measures: [
            {
              id: "pv",
              operation: "count_distinct",
              field: { kind: "visit", field: "pathname" },
            },
          ],
        }),
        {},
      ),
    ).rejects.toMatchObject({
      domainError: {
        kind: "invalid-input",
        issues: [
          { path: "measures.0", code: "unsupported_sharded_visit_measure" },
        ],
      },
    });
    await expect(
      queryAuthorizedVisitExploreFromD1(
        f.env,
        teamVisit(f.ids, {
          context: siteQueryContext("site-1", "private-dashboard"),
        }),
        {},
      ),
    ).rejects.toMatchObject({
      domainError: { kind: "capability-denied", capability: "explore" },
    });
    expect(f.trace.preparedSql).toHaveLength(0);
  });

  it("paginates the exact authorized Team Sites snapshot across and beyond the D1 binding limit", async () => {
    const readAll = async (ids?: readonly string[]) => {
      const result: string[] = [];
      let cursor: { createdAt: number; id: string } | null = null;
      do {
        const page = await queryTeamSitesPageFromD1(
          f.env,
          "team",
          17,
          cursor,
          ids,
        );
        result.push(...page.rows.map((row) => row.id));
        cursor = page.nextCursor;
      } while (cursor);
      return result;
    };
    const unfiltered = await readAll();
    expect(unfiltered).toHaveLength(99);
    f.trace.bindings.length = 0;
    expect(await readAll(f.ids)).toEqual(unfiltered);
    expect(f.trace.bindings.map((args) => args.length)).toEqual([
      3, 6, 6, 6, 6, 6,
    ]);

    const bounded = f.ids.filter((id) => id !== "site-45");
    expect(await readAll(bounded)).toEqual(
      unfiltered.filter((id) => id !== "site-45"),
    );
    f.trace.preparedSql.length = 0;
    expect(await readAll([])).toEqual([]);
    expect(f.trace.preparedSql).toHaveLength(0);
  });

  it("distinguishes site-local visitors and valid duration samples from daily UV and unweighted means", async () => {
    const sql = f.db
      .prepare(
        `SELECT COUNT(*) AS views, COUNT(duration_ms) AS valid,
      AVG(duration_ms) AS mean,
      (SELECT count(*) FROM (SELECT DISTINCT site_pk,visitor_id FROM visits)) AS siteLocal,
      COUNT(DISTINCT visitor_id) AS unqualifiedIds,
      (SELECT count(*) FROM (SELECT DISTINCT site_pk,visitor_id,started_at/86400000 FROM visits)) AS daily
      FROM visits`,
      )
      .get();
    expect(sql).toEqual({
      views: 38,
      valid: 4,
      mean: 4,
      siteLocal: 2,
      unqualifiedIds: 1,
      daily: 3,
    });
    const overview = await queryTeamOverviewFromD1(
      f.env,
      f.ids,
      twoDays,
      undefined,
      filters,
    );
    const totals = [...overview.values()];
    expect(totals.reduce((n, row) => n + row.visitors, 0)).toBe(2);
    const duration = totals.reduce((n, row) => n + row.totalDuration, 0);
    const valid = totals.reduce((n, row) => n + row.durationViews, 0);
    expect([duration, valid, duration / valid]).toEqual([16, 4, 4]);

    for (const [siteId, start, views, mean] of [
      ["site-1", from, 19, 10],
      ["site-99", from, 19, 2],
      ["site-1", from + day, 9, null],
    ] as const) {
      const runtime = createD1SiteQueryRuntime({ env: f.env, siteId });
      const result = await runtime.execute("explore", {
        source: "visit",
        grain: "visit",
        context: siteQueryContext(siteId, "private-dashboard"),
        time: createQueryTime(
          start,
          twoDays.endExclusiveMs,
          "UTC",
          twoDays.nowMs,
        ),
        measures: [
          { id: "views", operation: "metric", metric: "views" },
          {
            id: "mean",
            operation: "avg",
            field: { kind: "visit", field: "durationMs" },
          },
        ],
      });
      expect(result).toMatchObject({
        ok: true,
        data: { rows: [{ measures: { views, mean } }] },
      });
    }
  });
});

describe("authorized cross-site Event Explore (migrated SQLite)", () => {
  let f: ReturnType<typeof crossSiteFixture>;
  let x1: number, x99: number;

  beforeAll(() => {
    f = crossSiteFixture();
    const name = (site: number, value: string) =>
      Number(
        f.db
          .prepare("INSERT INTO event_names(site_pk,name) VALUES (?,?)")
          .run(site, value).lastInsertRowid,
      );
    const a = name(1, "a");
    const b = name(99, "b");
    x1 = name(1, "x");
    x99 = name(99, "x");
    const foreign = name(2, "x");
    const seed = f.db.prepare(`INSERT INTO events (
      site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,properties_json,node_count,payload_bytes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insert = (
      site: number,
      id: string,
      target: number,
      t: number,
      options: {
        visit?: string;
        source?: "server" | "browser";
        payload?: string;
        nodes?: number;
      } = {},
    ) => {
      const payload = options.payload ?? "{}";
      seed.run(
        site,
        id,
        target,
        t,
        t,
        options.source ?? "server",
        options.visit ?? null,
        payload,
        options.nodes ?? 1,
        Buffer.byteLength(payload),
      );
    };
    for (const [site, winner, smaller] of [
      [1, a, x1],
      [99, b, x99],
    ] as const) {
      for (let i = 0; i < 10; i++)
        insert(site, "winner-" + i, winner, from + i + 10);
      // These local observation IDs deliberately collide between authorized sites.
      for (let i = 0; i < 9; i++)
        insert(site, "same-local-" + i, smaller, from + i + 20);
      insert(site, "end-exclusive", smaller, twoDays.endExclusiveMs);
    }
    for (let i = 0; i < 21; i++)
      insert(2, "outside-subject-" + i, foreign, from + i + 20);

    const linked = f.db.prepare(`INSERT INTO visits(
      site_pk,site_id,visit_id,session_id,visitor_id,status,started_at,last_activity_at,pathname,hostname,title
    ) VALUES (?, ?, ?, 'session', 'visitor', 'complete', ?, ?, ?, ?, '')`);
    linked.run(
      1,
      "site-1",
      "context-visit-1",
      from - 10,
      from - 1,
      "/before-window",
      "site-1.example.test",
    );
    linked.run(
      99,
      "site-99",
      "context-visit-99",
      from - 10,
      from - 1,
      "/other-site",
      "site-99.example.test",
    );
    const context1 = name(1, "context");
    const context99 = name(99, "context");
    insert(1, "context-1", context1, from + 99, {
      visit: "context-visit-1",
      source: "browser",
    });
    insert(99, "context-1", context99, from + 99, {
      visit: "context-visit-99",
      source: "browser",
    });
    insert(99, "standalone", context99, from + 100);

    const ordinary = name(1, "@purchase");
    insert(1, "old-purchase", ordinary, from + 101);
    insert(99, "registry-purchase", -1, from + 101, {
      payload:
        '{"orderId":"migrated-fixture","amountMinor":125,"currency":"USD"}',
      nodes: 4,
    });
  });

  afterAll(() => f?.db.close());

  function teamEvent(
    siteIds: readonly string[],
    overrides: Partial<EventExploreQuery> = {},
  ) {
    return prepareScopedQuery("explore", {
      source: "event" as const,
      context: teamQueryContext("team", "private-dashboard", siteIds),
      time: createQueryTime(from, twoDays.endExclusiveMs, "UTC", twoDays.nowMs),
      authorizationFingerprint: "team-event-oracle",
      grain: "event",
      measures: [{ id: "n", operation: "count", entity: "event" }],
      dimensions: [{ id: "eventKey", field: { kind: "event", field: "key" } }],
      sort: { id: "n", direction: "desc" },
      ...overrides,
    } satisfies EventExploreQuery & { source: "event" });
  }
  const selected = (ids: readonly string[], size: number) => [
    ...ids
      .filter((id) => id !== "site-2" && id !== "site-99")
      .slice(0, size - 1),
    "site-99",
  ];

  it("dispatches private team Event counts through the canonical runtime without opening API scope", async () => {
    const runtime = createD1TeamQueryRuntime({ env: f.env });
    const ids = selected(f.ids, 49);
    const result = await runtime.execute(
      "explore",
      teamEvent(ids, { page: { limit: 1 } }),
    );
    expect(result).toMatchObject({
      ok: true,
      data: {
        source: "event",
        rows: [
          {
            dimensions: { eventKey: { kind: "value", value: "custom:x" } },
            measures: { n: 18 },
          },
        ],
      },
    });
    // A comparison period that is too long is the one to shorten.
    const day = 86_400_000;
    const referenceTime = createQueryTime(
      twoDays.nowMs - 91 * day,
      twoDays.nowMs,
      "UTC",
      twoDays.nowMs,
    );
    for (const overrides of [
      {},
      {
        source: "visit",
        grain: "visit",
        dimensions: [],
        measures: [{ id: "n", operation: "metric", metric: "views" }],
      },
      {
        source: "session",
        grain: undefined,
        dimensions: [],
        measures: [{ id: "n", operation: "metric", metric: "views" }],
      },
    ])
      expect(
        await runtime.execute(
          "explore",
          teamEvent(ids, {
            ...overrides,
            comparison: { referenceTime },
          } as Partial<EventExploreQuery>),
        ),
      ).toMatchObject({
        ok: false,
        error: {
          exceeded: { resource: "days", actual: 91, reference: true },
        },
      });
    f.trace.preparedSql.length = 0;
    const empty = await runtime.execute(
      "explore",
      teamEvent([], {
        filters: parseFilterDsl("count(PAGE) eq 1", analyticsFilterRegistry),
        scopePreference: "session",
      }),
    );
    expect(empty).toMatchObject({
      ok: true,
      data: { source: "event", rows: [] },
    });
    expect(f.trace.preparedSql).toHaveLength(0);
  });

  it("ranks after merge and follows the actual D1 bind boundary without one read per site", async () => {
    const raw = f.db
      .prepare(
        `SELECT 'custom:' || n.name AS key, count(*) AS events
      FROM events e JOIN event_names n ON n.owner_scope=e.name_owner_scope AND n.id=e.event_name_id
      WHERE e.site_pk IN (1,99) AND occurred_at>=? AND occurred_at<?
      AND n.name IN ('a','b','x')
      GROUP BY n.name ORDER BY count(*) DESC,n.name`,
      )
      .all(from, twoDays.endExclusiveMs);
    expect(raw).toEqual([
      { key: "custom:x", events: 18 },
      { key: "custom:a", events: 10 },
      { key: "custom:b", events: 10 },
    ]);
    for (const [size, counts] of [
      [47, [49, 98]],
      [48, [50, 100]],
      [49, [50, 100, 3, 6]],
    ] as const) {
      const ids = selected(f.ids, size);
      f.trace.bindings.length = 0;
      f.trace.preparedSql.length = 0;
      const result = await queryAuthorizedEventExploreFromD1(
        f.env,
        teamEvent(ids, { page: { limit: 1 } }),
        {},
      );
      expect(result).toMatchObject({
        source: "raw",
        value: {
          rows: [
            {
              dimensions: { eventKey: { kind: "value", value: raw[0]!.key } },
              measures: { n: raw[0]!.events },
            },
          ],
          pagination: { returned: 1, hasMore: true },
        },
      });
      expect(f.trace.bindings.map((args) => args.length)).toEqual(counts);
      expect(f.trace.preparedSql).toHaveLength(counts.length);
      const cursor = result.value.pagination.nextCursor;
      const next = await queryAuthorizedEventExploreFromD1(
        f.env,
        teamEvent([...ids].reverse(), { page: { limit: 1, cursor } }),
        {},
      );
      expect(next.value.rows[0]).toMatchObject({
        dimensions: { eventKey: { kind: "value", value: "custom:a" } },
        measures: { n: 10 },
      });
      await expect(
        queryAuthorizedEventExploreFromD1(
          f.env,
          teamEvent(ids.slice(0, -1), { page: { limit: 1, cursor } }),
          {},
        ),
      ).rejects.toMatchObject({ cursorKind: "event-explore" });
    }
  });

  it("ranks linked and standalone Events by their canonical site over the full authorized set", async () => {
    const base = {
      eventTargets: ["context"],
      dimensions: [],
    } satisfies Partial<EventExploreQuery>;
    const bottom = ["site-1", "site-99"];
    const ids = selected(f.ids, 50);
    const oracle = () =>
      f.db
        .prepare(
          `SELECT si.site_id AS site,count(*) AS n,
      count(e.visit_id) AS linked,count(*)-count(e.visit_id) AS standalone
      FROM events e JOIN site_identities si ON si.site_pk=e.site_pk
      JOIN event_names n ON n.owner_scope=e.name_owner_scope AND n.id=e.event_name_id
      WHERE e.site_pk IN (1,99) AND n.name='context' AND e.occurred_at>=? AND e.occurred_at<?
      GROUP BY si.site_id ORDER BY count(*) DESC,si.site_id`,
        )
        .all(from, twoDays.endExclusiveMs);
    expect(oracle()).toEqual([
      { site: "site-99", n: 2, linked: 1, standalone: 1 },
      { site: "site-1", n: 1, linked: 1, standalone: 0 },
    ]);
    const rank = (
      select: readonly string[],
      overrides: Partial<EventExploreQuery> = {},
    ) =>
      queryAuthorizedEventExploreFromD1(
        f.env,
        teamEvent(select, { ...base, ...overrides }),
        {},
        "site-ranking",
      );
    const rankingRows = (ranked: Awaited<ReturnType<typeof rank>>) =>
      ranked.value.rows.map((row) => [
        row.key,
        row.dimensions.site,
        row.measures.n,
      ]);
    const expected = () =>
      oracle().map(({ site, n }) => {
        const dimension = { kind: "value", value: site };
        return [JSON.stringify([dimension]), dimension, n];
      });
    for (const [scope, statements] of [
      [bottom, 2],
      [ids, 4],
    ] as const) {
      f.trace.preparedSql.length = 0;
      f.trace.bindings.length = 0;
      const result = await rank(scope);
      expect(result.source).toBe("raw");
      expect(result.value.columns).toEqual([
        {
          id: "site",
          role: "dimension",
          valueType: "string",
          nullable: false,
          unit: null,
        },
        expect.objectContaining({ id: "n", role: "measure" }),
      ]);
      expect(result.value).not.toHaveProperty("comparison");
      expect(rankingRows(result)).toEqual(expected());
      expect(f.trace.preparedSql).toHaveLength(statements);
      expect(f.trace.bindings.every((values) => values.length <= 100)).toBe(
        true,
      );
    }
    const merged = await rank(ids, { page: { limit: 1 } });
    expect(rankingRows(merged)).toEqual(expected().slice(0, 1));
    const { nextCursor } = merged.value.pagination;
    expect(nextCursor).toEqual(expect.any(String));
    const next = await rank([...ids].reverse(), {
      page: { limit: 1, cursor: nextCursor },
    });
    expect(rankingRows(next)).toEqual(expected().slice(1));
    expect(next.value.pagination).toMatchObject({
      hasMore: false,
      nextCursor: null,
    });

    expect(rankingRows(await rank(["site-99"]))).toEqual(
      expected().slice(0, 1),
    );
    f.trace.preparedSql.length = 0;
    expect(await rank([])).toMatchObject({
      value: { rows: [], pagination: { returned: 0, hasMore: false } },
    });
    expect(f.trace.preparedSql).toHaveLength(0);
    // The unprojected reader still produces a single current Event count
    // and its original descriptor (no new field when reached normally).
    const original = await queryAuthorizedEventExploreFromD1(
      f.env,
      teamEvent(ids, base),
      {},
    );
    expect(original.value.columns.map(({ id }) => id)).toEqual(["n"]);
    expect(original.value.rows).toEqual([
      { key: "[]", dimensions: {}, measures: { n: 3 } },
    ]);
  });

  it("uses a half-open Event window and stable site ties independently of the Visit window and site label", async () => {
    const seed = f.db.prepare(`INSERT INTO events
      (site_pk,event_id,event_name_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes)
      VALUES(?, ?, (SELECT id FROM event_names WHERE name='context' AND site_pk=?), ?, ?, 'server', '{}',1,2)`);
    const rank = () =>
      queryAuthorizedEventExploreFromD1(
        f.env,
        teamEvent(selected(f.ids, 50), {
          eventTargets: ["context"],
          dimensions: [],
        }),
        {},
        "site-ranking",
      );
    try {
      f.db
        .prepare("INSERT INTO event_names(site_pk,name) VALUES (2,'context')")
        .run();
      for (const [pk, id, t] of [
        [1, "rank-bound-included", from],
        [2, "rank-denied-first", from + 1],
        [2, "rank-denied-repeat", from + 2],
        [2, "rank-denied-top", from + 3],
        [99, "rank-bound-before", from - 1],
        [99, "rank-bound-at-end", twoDays.endExclusiveMs],
      ] as const)
        seed.run(pk, id, pk, t, t);
      const before = await rank();
      expect(
        before.value.rows.map((row) => [row.dimensions.site, row.measures.n]),
      ).toEqual([
        [{ kind: "value", value: "site-1" }, 2],
        [{ kind: "value", value: "site-99" }, 2],
      ]);
      f.db.prepare("UPDATE sites SET name='Zulu' WHERE id='site-1'").run();
      expect((await rank()).value.rows).toEqual(before.value.rows);
    } finally {
      f.db
        .prepare("UPDATE sites SET name='Same label' WHERE id='site-1'")
        .run();
      f.db
        .prepare("DELETE FROM events WHERE event_id IN (?,?,?,?,?,?)")
        .run(
          "rank-bound-included",
          "rank-bound-before",
          "rank-bound-at-end",
          "rank-denied-first",
          "rank-denied-repeat",
          "rank-denied-top",
        );
      f.db
        .prepare("DELETE FROM event_names WHERE site_pk=2 AND name='context'")
        .run();
    }
  });

  it("rejects unsupported private Event ranking shapes without reading facts", async () => {
    const ids = ["site-1", "site-99"];
    const base = { dimensions: [] } satisfies Partial<EventExploreQuery>;
    expect(
      EventExploreParamsSchema.safeParse({
        grain: "event",
        measures: [{ id: "n", operation: "count", entity: "event" }],
        dimensions: [{ id: "site", field: { kind: "event", field: "site" } }],
      }).success,
    ).toBe(false);
    f.trace.preparedSql.length = 0;
    await expect(
      queryAuthorizedEventExploreFromD1(
        f.env,
        teamEvent(ids, {
          ...base,
          context: teamQueryContext("team", "api-v1", ids),
        }),
        {},
        "site-ranking",
      ),
    ).rejects.toMatchObject({
      domainError: { kind: "capability-denied", capability: "explore" },
    });
    expect(f.trace.preparedSql).toHaveLength(0);
    for (const [override, path, code] of [
      [
        { dimensions: [{ id: "key", field: { kind: "event", field: "key" } }] },
        "dimensions",
        "unsupported_private_event_site_ranking",
      ],
      [
        {
          comparison: {
            referenceTime: createQueryTime(
              from - day,
              from,
              "UTC",
              twoDays.nowMs,
            ),
          },
        },
        "comparison",
        "unsupported_private_event_site_ranking",
      ],
      [
        { sort: { id: "n", direction: "asc" } },
        "sort",
        "unsupported_private_event_site_ranking",
      ],
      [
        { scopePreference: "session" },
        "filters",
        "unsupported_private_event_site_ranking",
      ],
      [
        {
          measures: [{ id: "site", operation: "count", entity: "event" }],
          sort: { id: "site", direction: "desc" },
        },
        "measures",
        "unsupported_private_event_site_ranking",
      ],
      [
        { measures: [{ id: "n", operation: "count", entity: "visitor" }] },
        "measures",
        "unsupported_private_event_site_ranking",
      ],
    ] satisfies Array<[Partial<EventExploreQuery>, string, string]>) {
      f.trace.preparedSql.length = 0;
      await expect(
        queryAuthorizedEventExploreFromD1(
          f.env,
          teamEvent(ids, { ...base, ...override }),
          {},
          "site-ranking",
        ),
      ).rejects.toMatchObject({
        domainError: { kind: "invalid-input", issues: [{ path, code }] },
      });
      expect(f.trace.preparedSql).toHaveLength(0);
    }
  });

  it("keeps ordinary and system identities and distinct Event sources under the existing selectors", async () => {
    const ids = ["site-1", "site-99"];
    const plain = await queryAuthorizedEventExploreFromD1(
      f.env,
      teamEvent(ids, { eventTargets: ["@purchase"] }),
      {},
    );
    expect(plain.value.rows).toMatchObject([
      {
        dimensions: { eventKey: { kind: "value", value: "custom:@purchase" } },
        measures: { n: 1 },
      },
    ]);
    const both = await queryAuthorizedEventExploreFromD1(
      f.env,
      teamEvent(ids, {
        eventTargets: ["@purchase", { system: true, name: "@purchase" }],
      }),
      {},
    );
    expect(both.value.rows).toMatchObject([
      {
        dimensions: { eventKey: { kind: "value", value: "custom:@purchase" } },
        measures: { n: 1 },
      },
      {
        dimensions: { eventKey: { kind: "value", value: "system:@purchase" } },
        measures: { n: 1 },
      },
    ]);
    const source = await queryAuthorizedEventExploreFromD1(
      f.env,
      teamEvent(ids, {
        eventTargets: ["context"],
        dimensions: [
          { id: "source", field: { kind: "event", field: "source" } },
        ],
      }),
      {},
    );
    expect(source.value.rows).toMatchObject([
      {
        dimensions: { source: { kind: "value", value: "browser" } },
        measures: { n: 2 },
      },
      {
        dimensions: { source: { kind: "value", value: "server" } },
        measures: { n: 1 },
      },
    ]);
  });

  it("resolves advanced Event comparison coverage across authorized sites and qualifies each period independently", async () => {
    const local = crossSiteFixture(3);
    try {
      const ids = ["site-1", "site-3"];
      const current = from + 100_000;
      const reference = from + 102_000;
      const visit = local.db.prepare(`INSERT INTO visits
        (site_pk,site_id,visit_id,session_id,visitor_id,status,started_at,last_activity_at,pathname,hostname)
        VALUES (?,?,?,?,?,'complete',?,?,'/probe','example.test')`);
      const event = local.db.prepare(`INSERT INTO events
        (site_pk,event_id,event_name_id,visit_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes)
        VALUES (?,?,?,?,?,?,'browser','{}',1,2)`);
      for (const [pk, currentVisits, referenceVisits] of [
        [1, 1, 2],
        [3, 1, 1],
        [2, 1, 1],
      ] as const) {
        const name = Number(
          local.db
            .prepare(
              "INSERT INTO event_names(site_pk,name) VALUES (?,'coverage-probe')",
            )
            .run(pk).lastInsertRowid,
        );
        for (const [t, n] of [
          [current, currentVisits],
          [reference, referenceVisits],
        ] as const) {
          for (let i = 0; i < n; i++) {
            const id = `visit-${pk}-${t}-${i}`;
            visit.run(
              pk,
              `site-${pk}`,
              id,
              "shared-session",
              "shared-visitor",
              t + i,
              t + i,
            );
          }
          event.run(
            pk,
            `event-${pk}-${t}`,
            name,
            `visit-${pk}-${t}-0`,
            t + 10,
            t + 10,
          );
        }
      }
      const run = (sites: readonly string[], primary: number, other: number) =>
        queryAuthorizedEventExploreFromD1(
          local.env,
          teamEvent(sites, {
            eventTargets: ["coverage-probe"],
            time: createQueryTime(primary, primary + 30, "UTC", twoDays.nowMs),
            comparison: {
              referenceTime: createQueryTime(
                other,
                other + 30,
                "UTC",
                twoDays.nowMs,
              ),
            },
            filters: parseFilterDsl(
              "time gte @range.start AND time lt @range.end AND count(PAGE) eq 1",
              analyticsFilterRegistry,
            ),
            scopePreference: "session",
          }),
          {},
        );

      // Identical session and visitor IDs in different sites remain distinct. Each
      // site's reference period must also re-evaluate how many pages it had.
      for (const [primary, other, n, ref] of [
        [current, reference, 2, 1],
        [reference, current, 1, 2],
      ] as const) {
        const result = await run(ids, primary, other);
        expect(result.value.rows.map((row) => row.measures.n)).toEqual([n]);
        expect(
          result.value.comparison?.rows.map((row) => row.measures.n),
        ).toEqual([ref]);
      }

      // Incomplete coverage for a selected site isn't evidence of zero observations.
      local.trace.preparedSql.length = 0;
      await expect(
        run(["site-1", "site-missing"], current, reference),
      ).rejects.toMatchObject({
        domainError: {
          kind: "invalid-input",
          issues: [
            { path: "readRange", code: "filter_evaluation_range_unavailable" },
          ],
        },
      });
      expect(
        local.trace.preparedSql.some((sql) =>
          /\b(?:FROM|JOIN)\s+(?:events|visits)\b/i.test(sql),
        ),
      ).toBe(false);
    } finally {
      local.db.close();
    }
  });

  it("preserves out-of-window linked Visit context, site-local scope, and standalone missing values", async () => {
    const ids = ["site-1", "site-99"];
    const dimensions = [
      { id: "path", field: { kind: "visit", field: "pathname" } },
      { id: "title", field: { kind: "visit", field: "title" } },
    ] as const;
    const result = await queryAuthorizedEventExploreFromD1(
      f.env,
      teamEvent(ids, {
        eventTargets: ["context"],
        dimensions,
        comparison: {
          referenceTime: createQueryTime(
            from - 2 * day,
            from - day,
            "UTC",
            twoDays.nowMs,
          ),
        },
      }),
      {},
    );
    expect(
      result.value.rows.map((row) => [
        row.dimensions.path,
        row.dimensions.title,
        row.measures.n,
      ]),
    ).toEqual([
      [{ kind: "missing" }, { kind: "missing" }, 1],
      [
        { kind: "value", value: "/before-window" },
        { kind: "value", value: "" },
        1,
      ],
      [
        { kind: "value", value: "/other-site" },
        { kind: "value", value: "" },
        1,
      ],
    ]);
    expect(result.value.comparison?.rows).toEqual([]);
    const scoped = await queryAuthorizedEventExploreFromD1(
      f.env,
      teamEvent(ids, {
        eventTargets: ["context"],
        dimensions,
        scopePreference: "session",
        filters: parseFilterDsl('page.path eq "/a"', analyticsFilterRegistry),
      }),
      {},
    );
    expect(scoped.value.rows).toMatchObject([
      {
        dimensions: {
          path: { kind: "value", value: "/before-window" },
          title: { kind: "value", value: "" },
        },
        measures: { n: 1 },
      },
    ]);
  });

  it("keeps site-local identities and exact property measures across authorized sites", async () => {
    const local = crossSiteFixture(99);
    try {
      const big = 9_007_199_254_740_993n;
      let sequence = 0;
      const seed = (site: number, visits: readonly string[][]) => {
        const name = Number(
          local.db
            .prepare("INSERT INTO event_names(site_pk,name) VALUES (?,'score')")
            .run(site).lastInsertRowid,
        );
        for (const [visitor, plan, ...scores] of visits) {
          const visitId = `v-${site}-${visitor}`;
          const session = `s-${visitor}`;
          const at = from + ++sequence;
          local.db
            .prepare(
              `INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,status,started_at,last_activity_at,pathname,hostname)
               VALUES (?,?,?,?,?,'complete',?,?,'/scored','fixture.test')`,
            )
            .run(site, `site-${site}`, visitId, session, visitor!, at, at);
          for (const score of scores) {
            const payload = `{"score":${score},"plan":"${plan}"}`;
            const eventId = `e-${site}-${++sequence}`;
            local.db
              .prepare(
                `INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,properties_json,node_count,payload_bytes)
                 VALUES (?,?,?,?,?,'browser',?,?,3,?)`,
              )
              .run(
                site,
                eventId,
                name,
                at,
                at,
                visitId,
                payload,
                payload.length,
              );
          }
        }
      };
      // The same visitor and session IDs exist on both sites.
      seed(1, [
        ["ann", "pro", "2", "4"],
        ["bob", "free", "9"],
      ]);
      seed(99, [["ann", "pro", "30"]]);
      const score = {
        kind: "property",
        path: "/score",
        valueType: "number",
      } as const;
      const plan = {
        kind: "property",
        path: "/plan",
        valueType: "string",
      } as const;
      const base = {
        eventTargets: ["score"],
        dimensions: [{ id: "plan", field: plan }],
        sort: { id: "plan", direction: "asc" },
      } satisfies Partial<EventExploreQuery>;
      const read = async (
        ids: readonly string[],
        override: Partial<EventExploreQuery>,
      ) =>
        (
          await queryAuthorizedEventExploreFromD1(
            local.env,
            teamEvent(ids, { ...base, ...override }),
            {},
          )
        ).value.rows;
      const pair = ["site-1", "site-99"];
      // "pro" of one site is another object than "pro" of the other one,
      // whether one statement reads both sites or two do.
      for (const ids of [pair, selected(local.ids, 60)])
        for (const [by, n, sum] of [
          [plan, 3, "43"],
          [{ kind: "visitor" }, 3, "43"],
        ] as const)
          expect(
            (
              await read(ids, {
                dimensions: [],
                sort: undefined,
                measures: [
                  { id: "n", operation: "count", entity: "event" },
                  { id: "sum", operation: "sum", field: score },
                ],
                perObject: { by, operation: "last", field: score },
              })
            )[0]?.measures,
          ).toEqual({ n, sum });
      const numeric = [
        { id: "n", operation: "count", entity: "event" },
        { id: "sum", operation: "sum", field: score },
        { id: "min", operation: "min", field: score },
        { id: "max", operation: "max", field: score },
        { id: "mean", operation: "avg", field: score },
      ] satisfies EventExploreQuery["measures"];
      for (const ids of [pair, local.ids]) {
        const rows = await read(ids, { measures: numeric });
        expect(
          rows.map(({ measures }) =>
            Object.fromEntries(
              Object.entries(measures).map(([id, value]) => [
                id,
                Number(value),
              ]),
            ),
          ),
        ).toEqual([
          { n: 1, sum: 9, min: 9, max: 9, mean: 9 },
          // 2, 4 and 30: neither site mean (3 and 30) nor their average.
          { n: 3, sum: 36, min: 2, max: 30, mean: 12 },
        ]);
        expect(
          await read(ids, {
            dimensions: [],
            sort: undefined,
            measures: [
              { id: "visitors", operation: "count", entity: "visitor" },
              { id: "sessions", operation: "count", entity: "session" },
              { id: "visits", operation: "count", entity: "visit" },
            ],
          }),
        ).toMatchObject([
          { measures: { visitors: 3, sessions: 3, visits: 3 } },
        ]);
        // One row per linked visit instead of one per event.
        expect(
          await read(ids, {
            grain: "visit",
            dimensions: [],
            sort: undefined,
            measures: [{ id: "visits", operation: "count", entity: "visit" }],
          }),
        ).toMatchObject([{ measures: { visits: 3 } }]);
      }

      expect(
        await read(pair, {
          dimensions: [],
          sort: undefined,
          measures: [{ id: "plans", operation: "count_distinct", field: plan }],
          statistics: [{ id: "median", operation: "median", field: score }],
          statisticRollup: { by: "visitor", operation: "sum" },
        }),
      ).toMatchObject([
        {
          measures: { plans: 2 },
          // Per site-local visitor: 6, 9 and 30.
          statistics: { median: { value: "9" } },
        },
      ]);

      for (const [override, path, code] of [
        [
          {
            measures: [
              { id: "plans", operation: "count_distinct", field: plan },
            ],
          },
          "measures.0",
          "unsupported_sharded_event_measure",
        ],
        [
          {
            measures: [numeric[0]!],
            statistics: [{ id: "median", operation: "median", field: score }],
          },
          "statistics",
          "unsupported_sharded_event_statistic",
        ],
      ] satisfies Array<[Partial<EventExploreQuery>, string, string]>) {
        local.trace.preparedSql.length = 0;
        await expect(read(local.ids, override)).rejects.toMatchObject({
          domainError: { kind: "invalid-input", issues: [{ path, code }] },
        });
        expect(local.trace.preparedSql).toHaveLength(0);
      }

      // Extrema beyond binary64 must not be chosen by rounded comparison.
      seed(2, [["cat", "huge", String(big - 1n)]]);
      seed(98, [["cat", "huge", String(big)]]);
      const huge = (
        await read(local.ids, { measures: numeric.slice(0, 4) })
      ).find(
        ({ dimensions }) =>
          dimensions.plan?.kind === "value" && dimensions.plan.value === "huge",
      );
      expect(huge?.measures).toMatchObject({
        min: String(big - 1n),
        max: String(big),
        sum: String(big * 2n - 1n),
      });
    } finally {
      local.db.close();
    }
  });

  it("returns both typed empty sides without reading facts and rejects unsupported requests before SQL", async () => {
    f.trace.preparedSql.length = 0;
    const empty = await queryAuthorizedEventExploreFromD1(
      f.env,
      teamEvent([], {
        comparison: {
          referenceTime: createQueryTime(
            from - 2 * day,
            from - day,
            "UTC",
            twoDays.nowMs,
          ),
        },
      }),
      {},
    );
    expect(empty.value).toMatchObject({
      columns: [{ id: "eventKey" }, { id: "n" }],
      rows: [],
      comparison: { rows: [] },
      pagination: { returned: 0, hasMore: false },
    });
    const only = ["site-1", "site-99"];
    await expect(
      queryAuthorizedEventExploreFromD1(
        f.env,
        teamEvent(only, {
          context: teamQueryContext("team", "api-v1", only),
        }),
        {},
      ),
    ).rejects.toMatchObject({
      domainError: { kind: "capability-denied", capability: "explore" },
    });
    expect(f.trace.preparedSql).toHaveLength(0);
  });

  it("enforces cumulative raw Event limits across individually legal shards", async () => {
    f.db
      .prepare(
        `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<25000)
      INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,node_count,payload_bytes)
      SELECT sites.site_pk,'extra-fixture-'||n,CASE sites.site_pk WHEN 1 THEN ? ELSE ? END,?,?,'server',1,2
      FROM (SELECT 1 AS site_pk UNION ALL SELECT 99) sites CROSS JOIN seq
    `,
      )
      .run(x1, x99, from + 300, from + 300);
    try {
      const ids = selected(f.ids, 49);
      f.trace.preparedSql.length = 0;
      await expect(
        queryAuthorizedEventExploreFromD1(f.env, teamEvent(ids), {}),
      ).rejects.toMatchObject({
        domainError: { kind: "query-cost-exceeded" },
      });
      expect(f.trace.preparedSql).toHaveLength(3);
    } finally {
      f.db.exec("DELETE FROM events WHERE event_id GLOB 'extra-fixture-*'");
    }
  });
});

describe("private fixed Views admission (migrated SQLite)", () => {
  it("rechecks coverage inside the grouped statement rather than returning a stale total or zero", async () => {
    const f = crossSiteFixture(2);
    try {
      const scope = {
        snapshot: createSemanticSubjectDomain({
          origin: "sites",
          teamId: "team" as TeamId,
          siteIds: f.ids as SiteId[],
        }),
        context: teamQueryContext("team", "private-dashboard", f.ids),
        time: createQueryTime(
          from,
          twoDays.endExclusiveMs,
          "UTC",
          twoDays.nowMs,
        ),
        scopePreference: "auto" as const,
      };
      const { env } = f;
      const prepared = await planD1PrivateRawFixedViews({ env }, scope);
      expect(prepared).not.toBeNull();
      // A real completed rollup appears after the initial metadata check.
      const firstCompleteHour = Math.ceil(from / 3_600_000);
      f.db
        .prepare(
          "INSERT INTO visit_hourly_aggregation_state(site_id,site_pk,aggregated_until_hour) SELECT site_id,site_pk,?1 FROM site_identities WHERE site_id=?2",
        )
        .run(firstCompleteHour, f.ids[0]!);
      f.db
        .prepare(
          "INSERT INTO visit_hourly_rollups(site_id,site_pk,hour_bucket,views,input_cutoff_ms) SELECT site_id,site_pk,?1,99,?2 FROM site_identities WHERE site_id=?3",
        )
        .run(firstCompleteHour, (firstCompleteHour + 1) * 3_600_000, f.ids[0]!);
      f.trace.preparedSql.length = 0;
      const result = await prepared!(new AbortController().signal);
      expect(result).toEqual({
        ok: false,
        error: {
          kind: "invalid-input",
          issues: [
            { path: "timeRange", code: "fixed_views_raw_coverage_changed" },
          ],
        },
      });
      expect(f.trace.preparedSql).toHaveLength(1);
      expect(f.trace.preparedSql[0]).toContain("CROSS JOIN visits");
      f.trace.preparedSql.length = 0;
      expect(await planD1PrivateRawFixedViews({ env }, scope)).toBeNull();
      expect(f.trace.preparedSql).toHaveLength(1);
      expect(f.trace.preparedSql[0]).toMatch(
        /FROM visit_hourly_aggregation_state/,
      );
      expect(f.trace.preparedSql[0]).not.toContain("FROM visits");
    } finally {
      f.db.close();
    }
  });
});

describe("team Explore pooled physical fact budget (migrated SQLite)", () => {
  let f: ReturnType<typeof crossSiteFixture>;
  const time = createQueryTime(
    from,
    twoDays.endExclusiveMs,
    "UTC",
    twoDays.nowMs,
  );
  const comparison = {
    referenceTime: createQueryTime(from - day, from, "UTC", twoDays.nowMs),
  };
  beforeAll(() => {
    f = crossSiteFixture(589);
  });
  afterAll(() => f?.db.close());

  function visitInput(
    size: number,
    overrides: Partial<VisitExploreQuery> = {},
  ) {
    return prepareScopedQuery("explore", {
      source: "visit",
      grain: "visit",
      context: teamQueryContext(
        "team",
        "private-dashboard",
        f.ids.slice(0, size),
      ),
      time,
      comparison,
      measures: [{ id: "n", operation: "metric", metric: "views" }],
      ...overrides,
    } satisfies VisitExploreQuery);
  }

  function eventInput(
    size: number,
    overrides: Partial<EventExploreQuery> = {},
  ) {
    return prepareScopedQuery("explore", {
      source: "event",
      grain: "event",
      context: teamQueryContext(
        "team",
        "private-dashboard",
        f.ids.slice(0, size),
      ),
      time,
      comparison,
      measures: [{ id: "n", operation: "count", entity: "event" }],
      ...overrides,
    } satisfies EventExploreQuery & { source: "event" });
  }

  it("does not change ordinary 99-site Visit or Event comparisons or discard the valid one-site tail", async () => {
    f.trace.preparedSql.length = 0;
    const visits = await queryAuthorizedVisitExploreFromD1(
      f.env,
      visitInput(99),
      {},
    );
    expect(visits.value).toMatchObject({
      rows: [{ measures: { n: 38 } }],
      comparison: { rows: [{ measures: { n: 0 } }] },
    });
    expect(f.trace.preparedSql).toHaveLength(8);

    f.trace.preparedSql.length = 0;
    const events = await queryAuthorizedEventExploreFromD1(
      f.env,
      eventInput(99),
      {},
    );
    expect(events.value).toMatchObject({
      rows: [{ measures: { n: 0 } }],
      comparison: { rows: [{ measures: { n: 0 } }] },
    });
    expect(f.trace.preparedSql).toHaveLength(12);
  });

  it("fits a 99-site Event-dependent Visit comparison with three actual statements per shard", async () => {
    const name = Number(
      f.db
        .prepare(
          "INSERT INTO event_names(site_pk,name) VALUES (1,'budget-probe')",
        )
        .run().lastInsertRowid,
    );
    const occurrence = from + 100;
    f.db
      .prepare(
        `INSERT INTO events (
      site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,node_count,payload_bytes
    ) VALUES (1,'budget-dependency',?,?,?,'server','site-1-0',1,2)`,
      )
      .run(name, occurrence, occurrence);
    f.trace.preparedSql.length = 0;
    const input = visitInput(99, {
      scopePreference: "event",
      filters: parseFilterDsl(
        'event.key eq "custom:budget-probe"',
        analyticsFilterRegistry,
      ),
    });
    const result = await queryAuthorizedVisitExploreFromD1(f.env, input, {});
    expect(result.value).toMatchObject({
      rows: [{ measures: { n: 1 } }],
      comparison: { rows: [{ measures: { n: 0 } }] },
    });
    const factSql = f.trace.preparedSql.filter(
      (sql) => !/created_at\s+AS\s+createdAtSeconds/i.test(sql),
    );
    expect(factSql).toHaveLength(18);
    expect(
      factSql.filter((sql) => /FROM events\s+WHERE site_pk IN/i.test(sql)),
    ).toHaveLength(6);

    // The collection predicate has its existing site-wide meaning. Check
    // parity with the unchanged single-site reader before tracing the team's
    // separate retained-history metadata lookup for its reference side.
    const advancedFilter = parseFilterDsl(
      'EVENT { $.key eq "custom:budget-probe" } exists',
      analyticsFilterRegistry,
    );
    const baseline = await createD1SiteQueryRuntime({
      env: f.env,
      siteId: "site-1",
    }).execute("explore", {
      source: "visit",
      grain: "visit",
      context: siteQueryContext("site-1", "private-dashboard"),
      time,
      comparison,
      measures: [{ id: "n", operation: "metric", metric: "views" }],
      scopePreference: "event",
      filters: advancedFilter,
    });
    const expected = {
      rows: [{ measures: { n: 19 } }],
      comparison: { rows: [{ measures: { n: 0 } }] },
    };
    expect(baseline).toMatchObject({ ok: true, data: expected });
    f.trace.preparedSql.length = 0;
    const advanced = visitInput(2, {
      scopePreference: "event",
      filters: advancedFilter,
    });
    const resolved = await queryAuthorizedVisitExploreFromD1(
      f.env,
      advanced,
      {},
    );
    expect(resolved.value).toMatchObject(expected);
    expect(
      f.trace.preparedSql.filter((sql) =>
        /created_at\s+AS\s+createdAtSeconds/i.test(sql),
      ),
    ).toHaveLength(1);
    expect(
      f.trace.preparedSql.filter(
        (sql) => !/created_at\s+AS\s+createdAtSeconds/i.test(sql),
      ),
    ).toHaveLength(6);
  });

  it("reserves both raw bounce-window binds before dispatch without increasing fact statement count", async () => {
    const measures = [
      { id: "n", operation: "metric", metric: "bounceRate" },
    ] as const;
    for (const [size, reads] of [
      [99, 8],
      [576, 24],
    ] as const) {
      f.trace.preparedSql.length = 0;
      f.trace.bindings.length = 0;
      const result = await queryAuthorizedVisitExploreFromD1(
        f.env,
        visitInput(size, { measures: [...measures] }),
        {},
      );
      expect(result.value).toMatchObject({
        rows: [{ measures: { n: 0 } }],
        comparison: { rows: [{ measures: { n: null } }] },
      });
      expect(f.trace.preparedSql).toHaveLength(reads);
      expect(Math.max(...f.trace.bindings.map((b) => b.length))).toBe(100);
      const aggregates = f.trace.preparedSql.filter((sql) =>
        sql.includes("bounce_fact"),
      );
      expect(aggregates).toHaveLength(reads / 2);
      if (size === 99) {
        const index = f.trace.preparedSql.indexOf(aggregates[0]!);
        const details = f.db
          .prepare("EXPLAIN QUERY PLAN " + aggregates[0]!)
          .all(...f.trace.bindings[index]!)
          .map((row) => row.detail)
          .join("\n");
        expect(details).toMatch(
          /SEARCH bounce_fact USING (?:COVERING )?INDEX [^\n]+site_pk=\? AND session_id=\? AND started_at>\? AND started_at<\?/i,
        );
      }
    }
    f.trace.preparedSql.length = 0;
    await expect(
      queryAuthorizedVisitExploreFromD1(
        f.env,
        visitInput(577, { measures: [...measures] }),
        {},
      ),
    ).rejects.toMatchObject({ domainError: { kind: "query-cost-exceeded" } });
    expect(f.trace.preparedSql).toHaveLength(0);
  });

  it("uses all 24 reserved statements at the exact two-period boundary, then rejects empty over-budget ranges before any fact SQL", async () => {
    const empty = {
      time: createQueryTime(
        from - 3 * day,
        from - 2 * day,
        "UTC",
        twoDays.nowMs,
      ),
      comparison: {
        referenceTime: createQueryTime(
          from - 4 * day,
          from - 3 * day,
          "UTC",
          twoDays.nowMs,
        ),
      },
    };
    f.trace.preparedSql.length = 0;
    await queryAuthorizedVisitExploreFromD1(f.env, visitInput(588), {});
    expect(f.trace.preparedSql).toHaveLength(24);
    f.trace.preparedSql.length = 0;
    await expect(
      queryAuthorizedVisitExploreFromD1(f.env, visitInput(589, empty), {}),
    ).rejects.toMatchObject({
      domainError: { kind: "query-cost-exceeded" },
    });
    expect(f.trace.preparedSql).toHaveLength(0);
    await queryAuthorizedVisitExploreFromD1(
      f.env,
      visitInput(589, { comparison: undefined }),
      {},
    );
    expect(f.trace.preparedSql).toHaveLength(14);

    f.trace.preparedSql.length = 0;
    await queryAuthorizedEventExploreFromD1(f.env, eventInput(288), {});
    expect(f.trace.preparedSql).toHaveLength(24);
    f.trace.preparedSql.length = 0;
    await expect(
      queryAuthorizedEventExploreFromD1(f.env, eventInput(289, empty), {}),
    ).rejects.toMatchObject({
      domainError: { kind: "query-cost-exceeded" },
    });
    expect(f.trace.preparedSql).toHaveLength(0);
    await queryAuthorizedEventExploreFromD1(
      f.env,
      { ...eventInput(289), comparison: undefined },
      {},
    );
    expect(f.trace.preparedSql).toHaveLength(14);
  });
});

describe("team raw D1 event observation union parity (migrated SQLite)", () => {
  function createEventObservationFixture() {
    const db = createMigratedDatabase();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    // Non-hour-aligned 2-hour window so unfiltered reads take raw fallback.
    const startMs = Date.UTC(2026, 10, 1, 10, 15);
    const endExclusiveMs = Date.UTC(2026, 10, 1, 12, 15);
    const nowMs = endExclusiveMs + 60_000;
    const rawWindow = {
      startMs,
      endExclusiveMs,
      nowMs,
      timeZone: "UTC",
    };
    const time = createQueryTime(startMs, endExclusiveMs, "UTC", nowMs);

    db.exec(`
      INSERT INTO users(id,email,username,system_role)
        VALUES ('owner-ev','owner-ev@example.test','owner-ev','user');
      INSERT INTO teams(id,name,slug,owner_user_id)
        VALUES ('team-ev','Team Ev','team-ev','owner-ev');
      INSERT INTO sites(id,team_id,name,domain,created_at) VALUES
        ('site-ev-a','team-ev','Site Ev A','eva.example.test',1),
        ('site-ev-b','team-ev','Site Ev B','evb.example.test',2);
      INSERT INTO site_identities(site_pk,site_id) VALUES
        (1,'site-ev-a'),
        (2,'site-ev-b');
      INSERT INTO event_names(site_pk,id,name) VALUES
        (1,101,'purchase'),
        (1,102,'webhook_paid'),
        (2,201,'purchase'),
        (2,202,'webhook_paid');
    `);

    const insertVisit = db.prepare(`
      INSERT INTO visits(
        site_pk,site_id,visit_id,session_id,visitor_id,status,
        started_at,last_activity_at,pathname,hostname,duration_ms
      ) VALUES (?,?,?,?,?,'complete',?,?,?, ?,?)
    `);
    const insertEvent = db.prepare(`
      INSERT INTO events(
        site_pk,event_id,event_name_id,occurred_at,received_at,source,
        visit_id,session_id,visitor_id,properties_json,node_count,payload_bytes
      ) VALUES (?,?,?,?,?,?,?,?,?,'{}',1,2)
    `);

    // Site A:
    // 1. In-window visit-linked browser event (bucket 0) -> single-visit session (bounce)
    insertVisit.run(
      1,
      "site-ev-a",
      "v-in-window",
      "sess-in",
      "vis-in",
      startMs + 5 * 60_000,
      startMs + 6 * 60_000,
      "/checkout",
      "eva.example.test",
      12_000,
    );
    insertEvent.run(
      1,
      "ev-in-window",
      101,
      startMs + 6 * 60_000,
      startMs + 6 * 60_000,
      "browser",
      "v-in-window",
      null,
      null,
    );

    // 2. Cross-window visit-linked browser event (visit started BEFORE window,
    //    event occurred in bucket 1; events.session_id/visitor_id are NULL per schema)
    insertVisit.run(
      1,
      "site-ev-a",
      "v-cross-window",
      "sess-cross",
      "vis-cross",
      startMs - 30 * 60_000,
      startMs - 25 * 60_000,
      "/cart",
      "eva.example.test",
      30_000,
    );
    insertEvent.run(
      1,
      "ev-cross-window",
      101,
      startMs + 65 * 60_000,
      startMs + 65 * 60_000,
      "browser",
      "v-cross-window",
      null,
      null,
    );

    // 3. Standalone server event (no visit_id; carries its own session_id/visitor_id in bucket 1)
    insertEvent.run(
      1,
      "ev-server-purchase",
      101,
      startMs + 70 * 60_000,
      startMs + 70 * 60_000,
      "server",
      null,
      "sess-server",
      "vis-server",
    );

    // Site B:
    // Event-only standalone server event with zero visits in window (bucket 1)
    insertEvent.run(
      2,
      "ev-webhook-only",
      202,
      startMs + 80 * 60_000,
      startMs + 80 * 60_000,
      "server",
      null,
      "sess-webhook",
      "vis-webhook",
    );

    const env = {
      DB: createSqliteD1Database(db, trace),
      MAIN_SECRET: "vitest-team-event-observations-secret",
    } as Env;

    return {
      db,
      env,
      trace,
      window: rawWindow,
      time,
      siteIds: ["site-ev-a", "site-ev-b"] as string[],
    };
  }

  it("matches single-site overview, trend, and team comparison for filtered event.name queries", async () => {
    const f = createEventObservationFixture();
    try {
      const parsed = parseFilterDsl(
        'event.name eq "purchase"',
        analyticsFilterRegistry,
      );
      for (const scopePreference of ["event", "session", "visitor"] as const) {
        const teamFilters = prepareScopedQuery("team-dashboard", {
          context: teamQueryContext("team-ev", "private-dashboard", f.siteIds),
          time: f.time,
          filters: parsed,
          scopePreference,
        }).filters!;

        const teamOverview = await queryTeamOverviewFromD1(
          f.env,
          f.siteIds,
          f.window,
          undefined,
          teamFilters,
        );
        const teamTrend = await queryTeamTrendFromD1(
          f.env,
          f.siteIds,
          f.window,
          "hour",
          undefined,
          teamFilters,
        );
        const scopedCurrent = await queryTeamScopedCurrentFromD1(
          f.env,
          f.siteIds,
          f.window,
          "hour",
          teamFilters,
        );
        expect(scopedCurrent.overview).toEqual(teamOverview);
        expect(scopedCurrent.trend).toEqual(teamTrend);

        // Site A has 1 in-window visit, 1 cross-window linked event, 1 standalone server event
        // => 1 view, 3 sessions, 3 visitors, 1 bounce, 12000ms duration
        expect(teamOverview.get("site-ev-a")).toEqual({
          views: 1,
          sessions: 3,
          visitors: 3,
          bounces: 1,
          totalDuration: 12_000,
          durationViews: 1,
        });
        expect(teamOverview.has("site-ev-b")).toBe(false);
        expect(
          mapOverviewAggregate(teamOverview.get("site-ev-a")!).bounceRate,
        ).toBeCloseTo(1 / 3, 6);

        // Parity with single-site overview.ts
        const siteAFilters = prepareScopedQuery("overview", {
          context: siteQueryContext("site-ev-a", "private-dashboard"),
          time: f.time,
          filters: parsed,
          scopePreference,
        }).filters!;
        const singleOverview = await queryOverviewFromD1(
          f.env,
          "site-ev-a",
          f.window,
          siteAFilters,
        );
        expect(teamOverview.get("site-ev-a")).toEqual(singleOverview);

        const singleTrend = await queryTrendFromD1(
          f.env,
          "site-ev-a",
          f.window,
          "hour",
          siteAFilters,
        );
        expect(
          teamTrend
            .filter((row) => row.siteId === "site-ev-a")
            .map(({ bucket, views, visitors }) => ({
              bucket,
              views,
              visitors,
            })),
        ).toEqual(
          singleTrend.map(({ bucket, views, visitors }) => ({
            bucket,
            views,
            visitors,
          })),
        );
        expect(teamTrend).toEqual([
          {
            siteId: "site-ev-a",
            bucket: 0,
            timestampMs: Date.UTC(2026, 10, 1, 10, 0),
            views: 1,
            visitors: 1,
          },
          {
            siteId: "site-ev-a",
            bucket: 1,
            timestampMs: Date.UTC(2026, 10, 1, 11, 0),
            views: 0,
            visitors: 2,
          },
        ]);

        // Parity with comparison.ts (readTeamMetrics & readTeamTrend)
        const comparison = createComparisonProviders({
          env: f.env,
          teamId: "team-ev",
          allowedSiteIds: f.siteIds,
        });
        const teamContext = teamQueryContext(
          "team-ev",
          "private-dashboard",
          f.siteIds,
        );
        const compOverview = await comparison.overview({
          side: "current",
          context: teamContext,
          query: { time: f.time, filters: teamFilters },
          comparison: {
            metrics: ["views", "sessions", "visitors", "bounces"],
          } as never,
        });
        expect(compOverview.value).toMatchObject({
          views: 1,
          sessions: 3,
          visitors: 3,
          bounces: 1,
          totalDurationMs: 12_000,
          durationViews: 1,
        });

        const compTrend = await comparison.trend({
          side: "current",
          context: teamContext,
          query: { time: f.time, filters: teamFilters },
          comparison: {
            interval: "hour",
            trendMetrics: ["views", "visitors"],
          } as never,
        });
        expect(
          compTrend.value.points.map(({ bucket, views, visitors }) => ({
            bucket,
            views,
            visitors,
          })),
        ).toEqual([
          { bucket: 0, views: 1, visitors: 1 },
          { bucket: 1, views: 0, visitors: 2 },
          { bucket: 2, views: 0, visitors: 0 },
        ]);
      }
    } finally {
      f.db.close();
    }
  });

  it("counts event-only standalone server sessions with zero visits and zero bounces", async () => {
    const f = createEventObservationFixture();
    try {
      const parsed = parseFilterDsl(
        'event.name eq "webhook_paid"',
        analyticsFilterRegistry,
      );
      const teamFilters = prepareScopedQuery("team-dashboard", {
        context: teamQueryContext("team-ev", "private-dashboard", f.siteIds),
        time: f.time,
        filters: parsed,
        scopePreference: "session",
      }).filters!;

      const dashboard = await queryTeamDashboardForTeam(
        f.env,
        "team-ev",
        f.window,
        "hour",
        f.siteIds,
        undefined,
        undefined,
        teamFilters,
      );
      expect(dashboard.source).toBe("raw");
      const siteB = dashboard.data.sites.find(
        (site) => site.id === "site-ev-b",
      );
      expect(siteB?.overview).toMatchObject({
        views: 0,
        sessions: 1,
        visitors: 1,
        bounces: 0,
        bounceRate: 0,
        totalDurationMs: 0,
        avgDurationMs: 0,
      });
      expect(dashboard.data.trend).toEqual([
        {
          bucket: 1,
          timestampMs: Date.UTC(2026, 10, 1, 11, 0),
          sites: [
            {
              siteId: "site-ev-b",
              views: 0,
              visitors: 1,
            },
          ],
        },
      ]);

      // Parity with single-site overview.ts
      const siteBFilters = prepareScopedQuery("overview", {
        context: siteQueryContext("site-ev-b", "private-dashboard"),
        time: f.time,
        filters: parsed,
        scopePreference: "session",
      }).filters!;
      const single = await queryOverviewFromD1(
        f.env,
        "site-ev-b",
        f.window,
        siteBFilters,
      );
      expect(single).toEqual({
        views: 0,
        sessions: 1,
        visitors: 1,
        bounces: 0,
        totalDuration: 0,
        durationViews: 0,
      });
    } finally {
      f.db.close();
    }
  });

  it("matches single-site overview, trend, and team comparison on unfiltered non-hour-aligned raw fallback", async () => {
    const f = createEventObservationFixture();
    try {
      const teamOverview = await queryTeamOverviewFromD1(
        f.env,
        f.siteIds,
        f.window,
      );
      const guardedOverview = await queryTeamOverviewFromD1(
        f.env,
        f.siteIds,
        f.window,
        undefined,
        undefined,
        { requireUncovered: true },
      );
      expect(guardedOverview).toEqual(teamOverview);

      expect(teamOverview.get("site-ev-a")).toEqual({
        views: 1,
        sessions: 3,
        visitors: 3,
        bounces: 1,
        totalDuration: 12_000,
        durationViews: 1,
      });
      expect(teamOverview.get("site-ev-b")).toEqual({
        views: 0,
        sessions: 1,
        visitors: 1,
        bounces: 0,
        totalDuration: 0,
        durationViews: 0,
      });

      const teamTrend = await queryTeamTrendFromD1(
        f.env,
        f.siteIds,
        f.window,
        "hour",
      );
      expect(teamTrend).toEqual([
        {
          siteId: "site-ev-a",
          bucket: 0,
          timestampMs: Date.UTC(2026, 10, 1, 10, 0),
          views: 1,
          visitors: 1,
        },
        {
          siteId: "site-ev-a",
          bucket: 1,
          timestampMs: Date.UTC(2026, 10, 1, 11, 0),
          views: 0,
          visitors: 2,
        },
        {
          siteId: "site-ev-b",
          bucket: 1,
          timestampMs: Date.UTC(2026, 10, 1, 11, 0),
          views: 0,
          visitors: 1,
        },
      ]);

      // Exact parity with single-site prepared unfiltered overview & trend
      for (const siteId of f.siteIds) {
        const prepared = prepareScopedQuery("overview", {
          context: siteQueryContext(siteId, "private-dashboard"),
          time: f.time,
          filters: { version: 1, root: null },
        }).filters!;
        expect(teamOverview.get(siteId)).toEqual(
          await queryOverviewFromD1(f.env, siteId, f.window, prepared),
        );
        const singleTrend = await queryTrendFromD1(
          f.env,
          siteId,
          f.window,
          "hour",
          prepared,
        );
        expect(
          teamTrend
            .filter((row) => row.siteId === siteId)
            .map(({ bucket, views, visitors }) => ({
              bucket,
              views,
              visitors,
            })),
        ).toEqual(
          singleTrend.map(({ bucket, views, visitors }) => ({
            bucket,
            views,
            visitors,
          })),
        );
      }

      // Exact parity with comparison.ts on unfiltered non-hour-aligned raw fallback
      const preparedUnfilteredTeam = prepareScopedQuery("team-dashboard", {
        context: teamQueryContext("team-ev", "private-dashboard", f.siteIds),
        time: f.time,
        filters: { version: 1, root: null },
      }).filters!;
      const comparison = createComparisonProviders({
        env: f.env,
        teamId: "team-ev",
        allowedSiteIds: f.siteIds,
      });
      const teamContext = teamQueryContext(
        "team-ev",
        "private-dashboard",
        f.siteIds,
      );
      const compOverview = await comparison.overview({
        side: "current",
        context: teamContext,
        query: { time: f.time, filters: preparedUnfilteredTeam },
        comparison: {
          metrics: ["views", "sessions", "visitors", "bounces"],
        } as never,
      });
      expect(compOverview.value).toMatchObject({
        views: 1,
        sessions: 4,
        visitors: 4,
        bounces: 1,
        totalDurationMs: 12_000,
        durationViews: 1,
      });

      const compTrend = await comparison.trend({
        side: "current",
        context: teamContext,
        query: { time: f.time, filters: preparedUnfilteredTeam },
        comparison: {
          interval: "hour",
          trendMetrics: ["views", "visitors"],
        } as never,
      });
      expect(
        compTrend.value.points.map(({ bucket, views, visitors }) => ({
          bucket,
          views,
          visitors,
        })),
      ).toEqual([
        { bucket: 0, views: 1, visitors: 1 },
        { bucket: 1, views: 0, visitors: 3 },
        { bucket: 2, views: 0, visitors: 0 },
      ]);
    } finally {
      f.db.close();
    }
  });

  it("enforces D1_MAX_BOUND_PARAMETERS on requireUncovered guarded raw overview", async () => {
    const f = createEventObservationFixture();
    try {
      const hourAlignedWindow = {
        startMs: Date.UTC(2026, 10, 1, 10, 0),
        endExclusiveMs: Date.UTC(2026, 10, 1, 12, 0),
        nowMs: Date.UTC(2026, 10, 1, 13, 0),
        timeZone: "UTC",
      };
      const ninetyFiveSites = Array.from({ length: 95 }, (_, i) => `s-${i}`);
      f.trace.bindings.length = 0;
      await queryTeamOverviewFromD1(
        f.env,
        ninetyFiveSites,
        hourAlignedWindow,
        undefined,
        undefined,
        { requireUncovered: true },
      );
      expect(f.trace.bindings.at(-1)).toHaveLength(100);

      const ninetySixSites = Array.from({ length: 96 }, (_, i) => `s-${i}`);
      await expect(
        queryTeamOverviewFromD1(
          f.env,
          ninetySixSites,
          hourAlignedWindow,
          undefined,
          undefined,
          { requireUncovered: true },
        ),
      ).rejects.toMatchObject({
        domainError: {
          kind: "invalid-input",
          issues: [
            { path: "source", code: "fixed_views_raw_shape_not_supported" },
          ],
        },
      });
    } finally {
      f.db.close();
    }
  });

  it("preserves identical per-site and combined metrics across raw, mixed, and fully covered checkpoint transitions on migrated SQLite", async () => {
    const db = createMigratedDatabase();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    try {
      const hourMs = 3_600_000;
      const baseMs = Date.UTC(2026, 10, 1, 10, 0);
      const baseHour = baseMs / hourMs;
      const alignedWindow = {
        startMs: baseMs,
        endExclusiveMs: baseMs + 2 * hourMs,
        nowMs: baseMs + 24 * hourMs,
        timeZone: "UTC",
      };
      const alignedTime = createQueryTime(
        alignedWindow.startMs,
        alignedWindow.endExclusiveMs,
        "UTC",
        alignedWindow.nowMs,
      );
      const siteIds = ["site-cp-a", "site-cp-b"];

      db.exec(`
        INSERT INTO users(id, email, username, system_role)
          VALUES ('owner-cp', 'owner-cp@example.test', 'owner-cp', 'user');
        INSERT INTO teams(id, name, slug, owner_user_id)
          VALUES ('team-cp', 'Checkpoint Team', 'team-cp', 'owner-cp');
        INSERT INTO sites(id, team_id, name, domain, created_at) VALUES
          ('site-cp-a', 'team-cp', 'Site A', 'cpa.example.test', 2),
          ('site-cp-b', 'team-cp', 'Site B', 'cpb.example.test', 1);
        INSERT INTO site_identities(site_pk, site_id) VALUES
          (1, 'site-cp-a'),
          (2, 'site-cp-b');
        INSERT INTO event_names(site_pk, id, name) VALUES
          (1, 301, 'purchase'),
          (2, 302, 'webhook_paid');
      `);

      const insertVisit = db.prepare(`
        INSERT INTO visits(
          site_pk, site_id, visit_id, session_id, visitor_id, status,
          started_at, last_activity_at, pathname, hostname, duration_ms
        ) VALUES (?, ?, ?, ?, ?, 'complete', ?, ?, ?, ?, ?)
      `);
      const insertEvent = db.prepare(`
        INSERT INTO events(
          site_pk, event_id, event_name_id, occurred_at, received_at,
          source, visit_id, session_id, visitor_id, properties_json,
          node_count, payload_bytes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 1, 2)
      `);

      // Previous period [08:00, 10:00):
      // Site A has a visit that also links to a cross-window event in hour 11.
      insertVisit.run(
        1,
        "site-cp-a",
        "v-a-prev",
        "sess-cross-a",
        "vis-cross-a",
        baseMs - 30 * 60_000,
        baseMs - 25 * 60_000,
        "/cart",
        "cpa.example.test",
        9_000,
      );
      // Site B has a previous-period standalone server event (event-only site).
      insertEvent.run(
        2,
        "ev-b-prev",
        302,
        baseMs - 40 * 60_000,
        baseMs - 40 * 60_000,
        "server",
        null,
        "sess-b-prev",
        "vis-b-prev",
      );

      // Current period [10:00, 12:00):
      // Site A (visit + events):
      // 1. Single-page visit in hour 10 reusing site-local IDs also used on Site B (bounce = 1)
      insertVisit.run(
        1,
        "site-cp-a",
        "v-a-single",
        "sess-shared",
        "vis-shared",
        baseMs + 10 * 60_000,
        baseMs + 11 * 60_000,
        "/home",
        "cpa.example.test",
        12_000,
      );
      // 2. Multi-page session across hour 10 & hour 11 with whitespace-padded IDs (trimmed dedup -> 1 session, 1 visitor, 0 bounces)
      insertVisit.run(
        1,
        "site-cp-a",
        "v-a-multi-1",
        "sess-trim",
        "vis-trim",
        baseMs + 20 * 60_000,
        baseMs + 21 * 60_000,
        "/home",
        "cpa.example.test",
        5_000,
      );
      insertVisit.run(
        1,
        "site-cp-a",
        "v-a-multi-2",
        " sess-trim ",
        " vis-trim ",
        baseMs + 70 * 60_000,
        baseMs + 71 * 60_000,
        "/pricing",
        "cpa.example.test",
        7_000,
      );
      // 3. Cross-window visit-linked browser event in hour 11 (visit started in hour 9)
      insertEvent.run(
        1,
        "ev-a-cross",
        301,
        baseMs + 75 * 60_000,
        baseMs + 75 * 60_000,
        "browser",
        "v-a-prev",
        null,
        null,
      );
      // 4. Standalone server event in hour 11 with whitespace-padded IDs
      insertEvent.run(
        1,
        "ev-a-server",
        301,
        baseMs + 80 * 60_000,
        baseMs + 80 * 60_000,
        "server",
        null,
        " sess-srv-a ",
        " vis-srv-a ",
      );
      // 5. Whitespace-only standalone event (ignored for sessions/visitors)
      insertEvent.run(
        1,
        "ev-a-blank",
        301,
        baseMs + 85 * 60_000,
        baseMs + 85 * 60_000,
        "server",
        null,
        "   ",
        "   ",
      );

      // Site B (event-only standalone server identity, zero visits in window):
      // Reuses the exact same local session/visitor IDs as Site A, plus a whitespace-padded duplicate in hour 11.
      insertEvent.run(
        2,
        "ev-b-1",
        302,
        baseMs + 15 * 60_000,
        baseMs + 15 * 60_000,
        "server",
        null,
        "sess-shared",
        "vis-shared",
      );
      insertEvent.run(
        2,
        "ev-b-2",
        302,
        baseMs + 90 * 60_000,
        baseMs + 90 * 60_000,
        "server",
        null,
        " sess-shared ",
        " vis-shared ",
      );

      const env = {
        DB: createSqliteD1Database(db, trace),
        MAIN_SECRET: "vitest-checkpoint-parity-secret",
      } as Env;

      const expectedSiteA = {
        views: 3,
        sessions: 4,
        visitors: 4,
        bounces: 1,
        totalDurationMs: 24_000,
        avgDurationMs: 6_000,
      };
      const expectedSiteB = {
        views: 0,
        sessions: 1,
        visitors: 1,
        bounces: 0,
        totalDurationMs: 0,
        avgDurationMs: 0,
      };
      const expectedPrevA = {
        views: 1,
        sessions: 1,
        visitors: 1,
        bounces: 1,
        totalDurationMs: 9_000,
      };
      const expectedPrevB = {
        views: 0,
        sessions: 1,
        visitors: 1,
        bounces: 0,
        totalDurationMs: 0,
      };
      const expectedTrend = [
        {
          bucket: 0,
          timestampMs: baseMs,
          sites: [
            { siteId: "site-cp-a", views: 2, visitors: 2 },
            { siteId: "site-cp-b", views: 0, visitors: 1 },
          ],
        },
        {
          bucket: 1,
          timestampMs: baseMs + hourMs,
          sites: [
            { siteId: "site-cp-a", views: 1, visitors: 3 },
            { siteId: "site-cp-b", views: 0, visitors: 1 },
          ],
        },
      ];
      const expectedCombined = {
        views: 3,
        sessions: 5,
        visitors: 5,
        bounces: 1,
        totalDurationMs: 24_000,
        durationViews: 3,
      };
      const expectedCombinedTrend = [
        { bucket: 0, views: 2, visitors: 3 },
        { bucket: 1, views: 1, visitors: 4 },
      ];

      const assertAllSurfacesMatch = async (
        expectedDashboardSource: "raw" | "mixed" | "rollup",
      ) => {
        const dashboard = await queryTeamDashboardForTeam(
          env,
          "team-cp",
          alignedWindow,
          "hour",
          siteIds,
        );
        expect(dashboard.source).toBe(expectedDashboardSource);
        const siteA = dashboard.data.sites.find((s) => s.id === "site-cp-a")!;
        const siteB = dashboard.data.sites.find((s) => s.id === "site-cp-b")!;
        expect(siteA.overview).toMatchObject(expectedSiteA);
        expect(siteB.overview).toMatchObject(expectedSiteB);
        expect(siteA.previousOverview).toMatchObject(expectedPrevA);
        expect(siteB.previousOverview).toMatchObject(expectedPrevB);
        expect(siteA.overview.bounceRate).toBeCloseTo(1 / 4, 6);
        expect(siteB.overview.bounceRate).toBe(0);
        expect(
          dashboard.data.trend.map((point) => ({
            ...point,
            sites: [...point.sites].sort((l, r) =>
              l.siteId.localeCompare(r.siteId),
            ),
          })),
        ).toEqual(expectedTrend);

        // Combined totals from dashboard match independent canonical single-site overview/trend,
        // team comparison, readTeamOverview, readTeamSites, and readTeamTimeseries.
        const combinedFromDashboard = {
          views: siteA.overview.views + siteB.overview.views,
          sessions: siteA.overview.sessions + siteB.overview.sessions,
          visitors: siteA.overview.visitors + siteB.overview.visitors,
          bounces: siteA.overview.bounces + siteB.overview.bounces,
          totalDurationMs:
            siteA.overview.totalDurationMs + siteB.overview.totalDurationMs,
        };
        expect(combinedFromDashboard).toMatchObject({
          views: expectedCombined.views,
          sessions: expectedCombined.sessions,
          visitors: expectedCombined.visitors,
          bounces: expectedCombined.bounces,
          totalDurationMs: expectedCombined.totalDurationMs,
        });

        // Independent single-site canonical overview & trend (both unprepared and prepared)
        for (const siteId of siteIds) {
          const prepared = prepareScopedQuery("overview", {
            context: siteQueryContext(siteId, "private-dashboard"),
            time: alignedTime,
            filters: { version: 1, root: null },
          }).filters!;
          for (const doc of [{ version: 1 as const, root: null }, prepared]) {
            const singleOv = await queryOverviewAggregate(
              env,
              siteId,
              alignedWindow,
              doc,
            );
            const expected =
              siteId === "site-cp-a" ? expectedSiteA : expectedSiteB;
            expect(singleOv.value).toMatchObject({
              views: expected.views,
              sessions: expected.sessions,
              visitors: expected.visitors,
              bounces: expected.bounces,
              totalDuration: expected.totalDurationMs,
            });
            const singleTr = await queryTrendAggregate(
              env,
              siteId,
              alignedWindow,
              "hour",
              doc,
            );
            expect(
              singleTr.value.map(({ bucket, views, visitors }) => ({
                bucket,
                views,
                visitors,
              })),
            ).toEqual(
              expectedTrend.map((point) => {
                const entry = point.sites.find((s) => s.siteId === siteId)!;
                return {
                  bucket: point.bucket,
                  views: entry.views,
                  visitors: entry.visitors,
                };
              }),
            );
          }
        }

        // Independent team comparison (both unprepared and prepared)
        const comparison = createComparisonProviders({
          env,
          teamId: "team-cp",
          allowedSiteIds: siteIds,
        });
        const teamCtx = teamQueryContext(
          "team-cp",
          "private-dashboard",
          siteIds,
        );
        const compOv = await comparison.overview({
          side: "current",
          context: teamCtx,
          query: { time: alignedTime, filters: { version: 1, root: null } },
          comparison: {
            metrics: ["views", "sessions", "visitors", "bounces"],
          } as never,
        });
        expect(compOv.value).toMatchObject(expectedCombined);
        const compTr = await comparison.trend({
          side: "current",
          context: teamCtx,
          query: { time: alignedTime, filters: { version: 1, root: null } },
          comparison: {
            interval: "hour",
            trendMetrics: ["views", "visitors"],
          } as never,
        });
        expect(
          compTr.value.points.map(({ bucket, views, visitors }) => ({
            bucket,
            views,
            visitors,
          })),
        ).toEqual(expectedCombinedTrend);

        // Team operations (readTeamOverview, readTeamSites, readTeamTimeseries)
        const teamOvOp = await readTeamOverview({
          env,
          teamId: "team-cp",
          window: alignedWindow,
          filters: { version: 1, root: null },
          allowedSiteIds: siteIds,
        });
        expect(teamOvOp.data).toEqual(expectedCombined);

        const teamSitesOp = await readTeamSites({
          env,
          teamId: "team-cp",
          window: alignedWindow,
          interval: "hour",
          filters: { version: 1, root: null },
          allowedSiteIds: siteIds,
        });
        expect(
          teamSitesOp.data.items.find((i) => i.siteId === "site-cp-a")?.metrics,
        ).toMatchObject({
          views: expectedSiteA.views,
          sessions: expectedSiteA.sessions,
          visitors: expectedSiteA.visitors,
          bounces: expectedSiteA.bounces,
          totalDurationMs: expectedSiteA.totalDurationMs,
        });
        expect(
          teamSitesOp.data.items.find((i) => i.siteId === "site-cp-b")?.metrics,
        ).toMatchObject({
          views: expectedSiteB.views,
          sessions: expectedSiteB.sessions,
          visitors: expectedSiteB.visitors,
          bounces: expectedSiteB.bounces,
          totalDurationMs: expectedSiteB.totalDurationMs,
        });

        const teamTsOp = await readTeamTimeseries({
          env,
          teamId: "team-cp",
          window: alignedWindow,
          interval: "hour",
          filters: { version: 1, root: null },
          allowedSiteIds: siteIds,
        });
        expect(
          teamTsOp.data.points.map(({ bucket, views, visitors }) => ({
            bucket,
            views,
            visitors,
          })),
        ).toEqual(expectedCombinedTrend);
      };

      // 1. Fully raw (no aggregation checkpoints)
      await assertAllSurfacesMatch("raw");

      // 2. Mixed site coverage: ONLY advance Site B's hour aggregation checkpoint
      //    (reproduces RavelloH's exact review scenario without touching visit_hourly_rollups)
      db.prepare(
        `
        INSERT INTO visit_hourly_aggregation_state(site_id, site_pk, aggregated_until_hour, lag_hours)
        VALUES ('site-cp-b', 2, ?, 12)
      `,
      ).run(baseHour);
      await assertAllSurfacesMatch("mixed");

      // 3. Mixed partial-hour coverage: run production hourly aggregation through hour 10
      //    (so hour 10 is in visit_hourly_rollups, hour 11 is raw suffix)
      await runHourlyAggregation(env, (baseHour + 1 + 12) * hourMs);
      db.prepare(
        "UPDATE visit_hourly_aggregation_state SET aggregated_until_hour = ? WHERE site_pk IN (1, 2)",
      ).run(baseHour);
      await assertAllSurfacesMatch("rollup");

      // 4. Fully covered: aggregate through hour 11 (both hours sealed in visit_hourly_rollups)
      await runHourlyAggregation(env, (baseHour + 2 + 12) * hourMs);
      db.prepare(
        "UPDATE visit_hourly_aggregation_state SET aggregated_until_hour = ? WHERE site_pk IN (1, 2)",
      ).run(baseHour + 1);
      await assertAllSurfacesMatch("rollup");

      // 5. Mixed prefix + covered middle + raw suffix (non-hour-aligned window [09:30, 11:30))
      const mixedEdgeWindow = {
        startMs: baseMs - 30 * 60_000,
        endExclusiveMs: baseMs + 90 * 60_000,
        nowMs: baseMs + 24 * hourMs,
        timeZone: "UTC",
      };
      // Set checkpoint so ONLY hour 10 (baseHour) is covered; [09:30,10:00) is prefix and [11:00,11:30) is suffix.
      db.prepare(
        "UPDATE visit_hourly_aggregation_state SET aggregated_until_hour = ? WHERE site_pk IN (1, 2)",
      ).run(baseHour);
      const mixedDashboard = await queryTeamDashboardForTeam(
        env,
        "team-cp",
        mixedEdgeWindow,
        "hour",
        siteIds,
      );
      // Compare with fully raw by temporarily clearing checkpoints
      db.exec("DELETE FROM visit_hourly_aggregation_state");
      const rawEdgeDashboard = await queryTeamDashboardForTeam(
        env,
        "team-cp",
        mixedEdgeWindow,
        "hour",
        siteIds,
      );
      expect(rawEdgeDashboard.source).toBe("raw");
      expect(mixedDashboard.data.sites.map((s) => s.overview)).toEqual(
        rawEdgeDashboard.data.sites.map((s) => s.overview),
      );

      // 6. Verify EXPLAIN QUERY PLAN for rollup + raw-edge queries uses indexed lookups (no full table SCAN on visits/events/visit_hourly_rollups)
      db.prepare(
        `
        INSERT INTO visit_hourly_aggregation_state(site_id, site_pk, aggregated_until_hour, lag_hours)
        VALUES ('site-cp-a', 1, ?, 12), ('site-cp-b', 2, ?, 12)
      `,
      ).run(baseHour, baseHour);
      trace.preparedSql.length = 0;
      trace.bindings.length = 0;
      await queryTeamDashboardForTeam(
        env,
        "team-cp",
        mixedEdgeWindow,
        "hour",
        siteIds,
      );
      expect(
        Math.max(...trace.bindings.map((args) => args.length)),
      ).toBeLessThanOrEqual(100);
      const rollupSqls = trace.preparedSql.filter(
        (sql) =>
          sql.includes("visit_hourly_rollups") || sql.includes("edge_window"),
      );
      expect(rollupSqls.length).toBeGreaterThanOrEqual(2);
      for (let i = 0; i < trace.preparedSql.length; i++) {
        const sql = trace.preparedSql[i]!;
        if (
          !sql.includes("visit_hourly_rollups") &&
          !sql.includes("edge_window")
        )
          continue;
        const plan = db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...trace.bindings[i]!) as Array<{ detail: string }>;
        const details = plan.map((row) => row.detail).join("\n");
        expect(details).not.toMatch(
          /\bSCAN (?:visits|events|visit_hourly_rollups)\b/,
        );
      }
    } finally {
      db.close();
    }
  });

  it("enforces site-local identity isolation and trimmed IDs on filtered team queries", async () => {
    const db = createMigratedDatabase();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    try {
      const hourMs = 3_600_000;
      const baseMs = Date.UTC(2026, 10, 1, 10, 0);
      const testWindow = {
        startMs: baseMs,
        endExclusiveMs: baseMs + 2 * hourMs,
        nowMs: baseMs + 3 * hourMs,
        timeZone: "UTC",
      };
      const testTime = createQueryTime(
        testWindow.startMs,
        testWindow.endExclusiveMs,
        "UTC",
        testWindow.nowMs,
      );
      const siteIds = ["site-iso-a", "site-iso-b"];

      db.exec(`
        INSERT INTO users(id, email, username, system_role)
          VALUES ('owner-iso', 'owner-iso@example.test', 'owner-iso', 'user');
        INSERT INTO teams(id, name, slug, owner_user_id)
          VALUES ('team-iso', 'Isolation Team', 'team-iso', 'owner-iso');
        INSERT INTO sites(id, team_id, name, domain, created_at) VALUES
          ('site-iso-a', 'team-iso', 'Iso A', 'isoa.example.test', 2),
          ('site-iso-b', 'team-iso', 'Iso B', 'isob.example.test', 1);
        INSERT INTO site_identities(site_pk, site_id) VALUES
          (1, 'site-iso-a'),
          (2, 'site-iso-b');
        INSERT INTO event_names(site_pk, id, name) VALUES
          (1, 401, 'purchase'),
          (2, 402, 'other_event');
        INSERT INTO visits(
          site_pk, site_id, visit_id, session_id, visitor_id, status,
          started_at, last_activity_at, pathname, hostname, duration_ms
        ) VALUES
          (1, 'site-iso-a', 'v-a1', 'shared-sess', 'shared-vis', 'complete',
            ${baseMs + 5 * 60_000}, ${baseMs + 6 * 60_000}, '/home', 'isoa.example.test', 1000),
          (2, 'site-iso-b', 'v-b1', 'shared-sess', 'shared-vis', 'complete',
            ${baseMs + 5 * 60_000}, ${baseMs + 6 * 60_000}, '/home', 'isob.example.test', 2000);
        INSERT INTO events(
          site_pk, event_id, event_name_id, occurred_at, received_at,
          source, visit_id, session_id, visitor_id, properties_json,
          node_count, payload_bytes
        ) VALUES
          (1, 'e-a1', 401, ${baseMs + 10 * 60_000}, ${baseMs + 10 * 60_000},
            'server', NULL, ' srv-a ', ' vis-a ', '{}', 1, 2),
          (1, 'e-a2', 401, ${baseMs + 70 * 60_000}, ${baseMs + 70 * 60_000},
            'server', NULL, 'srv-a', 'vis-a', '{}', 1, 2),
          (1, 'e-a3', 401, ${baseMs + 15 * 60_000}, ${baseMs + 15 * 60_000},
            'browser', 'v-a1', NULL, NULL, '{}', 1, 2),
          (2, 'e-b1', 402, ${baseMs + 15 * 60_000}, ${baseMs + 15 * 60_000},
            'browser', 'v-b1', NULL, NULL, '{}', 1, 2);
      `);

      const env = {
        DB: createSqliteD1Database(db, trace),
        MAIN_SECRET: "vitest-iso-parity-secret",
      } as Env;

      const parsed = parseFilterDsl(
        'event.name eq "purchase"',
        analyticsFilterRegistry,
      );
      for (const scopePreference of ["event", "session", "visitor"] as const) {
        const teamFilters = prepareScopedQuery("team-dashboard", {
          context: teamQueryContext("team-iso", "private-dashboard", siteIds),
          time: testTime,
          filters: parsed,
          scopePreference,
        }).filters!;
        const dashboard = await queryTeamDashboardForTeam(
          env,
          "team-iso",
          testWindow,
          "hour",
          siteIds,
          undefined,
          undefined,
          teamFilters,
        );
        const siteA = dashboard.data.sites.find((s) => s.id === "site-iso-a")!;
        const siteB = dashboard.data.sites.find((s) => s.id === "site-iso-b")!;
        // Site B shares local 'shared-sess'/'shared-vis' with Site A, but never matches 'purchase'
        expect(siteB.overview).toMatchObject({
          views: 0,
          sessions: 0,
          visitors: 0,
          bounces: 0,
        });
        // Site A deduplicates ' srv-a ' and 'srv-a' -> 2 sessions ('shared-sess', 'srv-a'), 2 visitors;
        // 'e-a3' is linked to in-window visit 'v-a1' -> 1 view, 1 bounce across all scopes.
        expect(siteA.overview).toMatchObject({
          views: 1,
          sessions: 2,
          visitors: 2,
          bounces: 1,
        });

        // Match independent single-site overview.ts
        const siteAFilters = prepareScopedQuery("overview", {
          context: siteQueryContext("site-iso-a", "private-dashboard"),
          time: testTime,
          filters: parsed,
          scopePreference,
        }).filters!;
        const singleA = await queryOverviewFromD1(
          env,
          "site-iso-a",
          testWindow,
          siteAFilters,
        );
        expect(singleA).toMatchObject({
          views: 1,
          sessions: 2,
          visitors: 2,
          bounces: 1,
        });
      }
    } finally {
      db.close();
    }
  });

  it("enforces D1 2,000,000-byte row/string bounds, dirty-hour recomputation, and indexed plans up to 135,002 standalone event identities", async () => {
    const db = createMigratedDatabase();
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const returnedCounts: Array<{ sql: string; rows: number }> = [];
    const D1_MAX_ROW_OR_STRING_BYTES = 2_000_000;
    const utf8Encoder = new TextEncoder();
    const assertD1ByteLimit = (value: unknown, context: string) => {
      if (typeof value === "string") {
        const bytes = utf8Encoder.encode(value).byteLength;
        if (bytes > D1_MAX_ROW_OR_STRING_BYTES) {
          throw new Error(
            `SQLITE_TOOBIG(18): ${context} exceeded ${D1_MAX_ROW_OR_STRING_BYTES} bytes (${bytes})`,
          );
        }
        return bytes;
      }
      if (value instanceof Uint8Array) {
        if (value.byteLength > D1_MAX_ROW_OR_STRING_BYTES) {
          throw new Error(
            `SQLITE_TOOBIG(18): ${context} exceeded ${D1_MAX_ROW_OR_STRING_BYTES} bytes (${value.byteLength})`,
          );
        }
        return value.byteLength;
      }
      return 0;
    };
    const assertRowByteLimit = (row: unknown, sql: string) => {
      if (!row || typeof row !== "object") return;
      let rowBytes = 0;
      for (const [col, val] of Object.entries(row as Record<string, unknown>)) {
        rowBytes += assertD1ByteLimit(
          val,
          `column ${col} in ${sql.slice(0, 60)}`,
        );
      }
      if (rowBytes > D1_MAX_ROW_OR_STRING_BYTES) {
        throw new Error(
          `SQLITE_TOOBIG(18): row exceeded ${D1_MAX_ROW_OR_STRING_BYTES} bytes (${rowBytes}) in ${sql.slice(0, 60)}`,
        );
      }
    };
    const baseD1 = createSqliteD1Database(db, trace);
    const instrumentedD1 = {
      prepare(sql: string) {
        const stmt = baseD1.prepare(sql);
        const wrap = (bound: D1PreparedStatement): D1PreparedStatement =>
          ({
            bind(...values: unknown[]) {
              let totalBindingBytes = 0;
              for (let i = 0; i < values.length; i++) {
                totalBindingBytes += assertD1ByteLimit(
                  values[i],
                  `binding[${i}] in ${sql.slice(0, 60)}`,
                );
              }
              if (totalBindingBytes > D1_MAX_ROW_OR_STRING_BYTES) {
                throw new Error(
                  `SQLITE_TOOBIG(18): total bindings exceeded ${D1_MAX_ROW_OR_STRING_BYTES} bytes (${totalBindingBytes})`,
                );
              }
              return wrap(bound.bind(...values));
            },
            async first(...args: unknown[]) {
              const row = await (
                bound.first as (...a: unknown[]) => Promise<unknown>
              )(...args);
              assertRowByteLimit(row, sql);
              return row;
            },
            run: () => bound.run(),
            async all<T>() {
              const res = await bound.all<T>();
              for (const row of res.results) {
                assertRowByteLimit(row, sql);
              }
              returnedCounts.push({ sql, rows: res.results.length });
              return res;
            },
          }) as unknown as D1PreparedStatement;
        return wrap(stmt);
      },
      batch: (statements: D1PreparedStatement[]) => baseD1.batch(statements),
    } as unknown as D1Database;

    try {
      const hourMs = 3_600_000;
      const baseMs = Date.UTC(2026, 10, 1, 10, 0);
      const baseHour = baseMs / hourMs;
      const oneHourWindow = {
        startMs: baseMs,
        endExclusiveMs: baseMs + hourMs,
        nowMs: baseMs + 24 * hourMs,
        timeZone: "UTC",
      };
      const authorizedSiteIds = ["site-hc-a", "site-hc-b"];

      db.exec(`
        INSERT INTO users(id, email, username, system_role)
          VALUES ('owner-hc', 'owner-hc@example.test', 'owner-hc', 'user');
        INSERT INTO teams(id, name, slug, owner_user_id)
          VALUES ('team-hc', 'High Card Team', 'team-hc', 'owner-hc');
        INSERT INTO sites(id, team_id, name, domain, created_at) VALUES
          ('site-hc-a', 'team-hc', 'Site HC A', 'hca.example.test', 3),
          ('site-hc-b', 'team-hc', 'Site HC B', 'hcb.example.test', 2),
          ('site-hc-unauth', 'team-hc', 'Site HC Unauth', 'hcu.example.test', 1);
        INSERT INTO site_identities(site_pk, site_id) VALUES
          (1, 'site-hc-a'),
          (2, 'site-hc-b'),
          (3, 'site-hc-unauth');
        INSERT INTO event_names(site_pk, id, name) VALUES
          (1, 501, 'ping'),
          (2, 502, 'webhook'),
          (3, 503, 'secret_webhook');
        INSERT INTO visits(
          site_pk, site_id, visit_id, session_id, visitor_id, status,
          started_at, last_activity_at, pathname, hostname, duration_ms
        ) VALUES (
          1, 'site-hc-a', 'v-hc-1', 'sess-hc-a', 'vis-hc-a', 'complete',
          ${baseMs + 60_000}, ${baseMs + 120_000}, '/home', 'hca.example.test', 4000
        );
        INSERT INTO events(
          site_pk, event_id, event_name_id, occurred_at, received_at,
          source, visit_id, session_id, visitor_id, properties_json,
          node_count, payload_bytes
        ) VALUES
          (2, 'ev-hc-base', 502, ${baseMs + 120_000}, ${baseMs + 120_000},
            'server', NULL, 'sess-hc-base', 'vis-hc-base', '{}', 1, 2),
          (3, 'ev-hc-unauth', 503, ${baseMs + 120_000}, ${baseMs + 120_000},
            'server', NULL, 'sess-hc-unauth', 'vis-hc-unauth', '{}', 1, 2);
      `);

      const env = {
        DB: instrumentedD1,
        MAIN_SECRET: "vitest-high-cardinality-secret",
      } as Env;

      const insertStandaloneBatch = (fromIndex: number, toIndex: number) => {
        const stmt = db.prepare(`
          INSERT INTO events(
            site_pk, event_id, event_name_id, occurred_at, received_at,
            source, visit_id, session_id, visitor_id, properties_json,
            node_count, payload_bytes
          ) VALUES (2, ?, 502, ?, ?, 'server', NULL, ?, ?, '{}', 1, 2)
        `);
        db.exec("BEGIN");
        try {
          for (let i = fromIndex; i < toIndex; i++) {
            const ts = baseMs + 180_000 + (i % 3_000_000);
            stmt.run(`ev-hc-${i}`, ts, ts, `s-${i}`, `v-${i}`);
          }
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      };

      const maxRollupReturnedRows = () =>
        Math.max(
          0,
          ...returnedCounts
            .filter((entry) => entry.sql.includes("visit_hourly_rollups"))
            .map((entry) => entry.rows),
        );

      // Phase 1: Manual/legacy checkpoint (no v2 visit_hourly_rollups rows yet).
      // Verify strict 2,000,000-byte D1 row/string bound and exact counts across
      // 0, 1_000, 10_000, and 135_000 identities (overflow falls back cleanly to exact SQL).
      db.prepare(
        `
        INSERT INTO visit_hourly_aggregation_state(site_id, site_pk, aggregated_until_hour, lag_hours)
        VALUES ('site-hc-a', 1, ?, 12), ('site-hc-b', 2, ?, 12)
      `,
      ).run(baseHour, baseHour);

      let inserted = 0;
      for (const targetCount of [0, 1_000, 10_000, 135_000]) {
        if (targetCount > inserted) {
          insertStandaloneBatch(inserted, targetCount);
          inserted = targetCount;
        }
        returnedCounts.length = 0;
        const dashboard = await queryTeamDashboardForTeam(
          env,
          "team-hc",
          oneHourWindow,
          "hour",
          authorizedSiteIds,
        );
        expect(dashboard.source).toBe(
          targetCount === 135_000 ? "mixed" : "rollup",
        );
        expect(dashboard.data.sites.map((s) => s.id).sort()).toEqual(
          authorizedSiteIds,
        );
        const siteA = dashboard.data.sites.find((s) => s.id === "site-hc-a")!;
        const siteB = dashboard.data.sites.find((s) => s.id === "site-hc-b")!;
        expect(siteA.overview).toMatchObject({
          views: 0,
          sessions: 0,
          visitors: 0,
          bounces: 0,
        });
        expect(siteB.overview).toMatchObject({
          views: 0,
          sessions: targetCount + 1,
          visitors: targetCount + 1,
          bounces: 0,
        });
        expect(maxRollupReturnedRows()).toBeLessThanOrEqual(2);
      }

      // Phase 2: Seal the hour via production runHourlyAggregation under the strict 2MB D1 guard.
      // site-hc-a stays schema_version = 2 (inline JSON); site-hc-b (135,001 identities)
      // stores schema_version = 3 overflow with bounded JSON ('[]') and exact scalars.
      db.exec("DELETE FROM visit_hourly_aggregation_state");
      const scheduledTime = (baseHour + 1 + 12) * hourMs;
      const aggOutcome = await runHourlyAggregation(env, scheduledTime);
      expect(aggOutcome.status).toBe("success");
      const storedRows = db
        .prepare(
          `SELECT site_id, views, sessions, visitors, bounces, schema_version,
                  LENGTH(CAST(visitor_set_json AS BLOB)) AS visitorBytes,
                  LENGTH(CAST(session_counts_json AS BLOB)) AS sessionBytes
           FROM visit_hourly_rollups
           WHERE site_pk IN (1, 2) AND hour_bucket = ?
           ORDER BY site_pk ASC`,
        )
        .all(baseHour) as Array<{
        site_id: string;
        views: number;
        sessions: number;
        visitors: number;
        bounces: number;
        schema_version: number;
        visitorBytes: number;
        sessionBytes: number;
      }>;
      expect(storedRows).toEqual([
        {
          site_id: "site-hc-a",
          views: 1,
          sessions: 1,
          visitors: 1,
          bounces: 1,
          schema_version: 2,
          visitorBytes: 12,
          sessionBytes: 17,
        },
        {
          site_id: "site-hc-b",
          views: 0,
          sessions: 135_001,
          visitors: 135_001,
          bounces: 0,
          schema_version: 3,
          visitorBytes: 2,
          sessionBytes: 2,
        },
      ]);
      for (const row of storedRows) {
        expect(row.visitorBytes + row.sessionBytes).toBeLessThanOrEqual(
          1_000_000,
        );
      }

      // Mark event_hourly_aggregation_state covered through baseHour so both visit and
      // event checkpoints cover baseHour cleanly.
      db.prepare(
        `INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour)
         VALUES (1, ?), (2, ?)`,
      ).run(baseHour, baseHour);

      trace.preparedSql.length = 0;
      trace.bindings.length = 0;
      returnedCounts.length = 0;
      const cleanDashboard = await queryTeamDashboardForTeam(
        env,
        "team-hc",
        oneHourWindow,
        "hour",
        authorizedSiteIds,
      );
      expect(cleanDashboard.source).toBe("rollup");
      expect(
        cleanDashboard.data.sites.find((s) => s.id === "site-hc-b")!.overview,
      ).toMatchObject({
        views: 0,
        sessions: 135_001,
        visitors: 135_001,
        bounces: 0,
      });
      expect(maxRollupReturnedRows()).toBe(2);

      // Phase 3: Late standalone identity arrives in the sealed hour + event_dirty_hours is set.
      // 3a) Before the scheduler runs again, reads immediately see the dirty hour and return
      // exact 135,002 / 135,002 matching independent raw DISTINCT SQL.
      db.prepare(
        `INSERT INTO events(
          site_pk, event_id, event_name_id, occurred_at, received_at,
          source, visit_id, session_id, visitor_id, properties_json,
          node_count, payload_bytes
        ) VALUES (2, 'ev-late-1', 502, ?, ?, 'server', NULL, 's-late-1', 'v-late-1', '{}', 1, 2)`,
      ).run(baseMs + 200_000, baseMs + 200_000);
      db.prepare(
        `INSERT INTO event_dirty_hours(site_pk, hour_bucket)
         VALUES (2, ?)`,
      ).run(baseHour);

      const rawTruth = db
        .prepare(
          `SELECT COUNT(DISTINCT visitor_id) AS visitors, COUNT(DISTINCT session_id) AS sessions
           FROM events
           WHERE site_pk = 2 AND occurred_at >= ? AND occurred_at < ?`,
        )
        .get(baseMs, baseMs + hourMs) as { visitors: number; sessions: number };
      expect(rawTruth).toEqual({ visitors: 135_002, sessions: 135_002 });

      const dirtyDashboard = await queryTeamDashboardForTeam(
        env,
        "team-hc",
        oneHourWindow,
        "hour",
        authorizedSiteIds,
      );
      expect(dirtyDashboard.source).toBe("mixed");
      expect(
        dirtyDashboard.data.sites.find((s) => s.id === "site-hc-b")!.overview,
      ).toMatchObject({
        views: 0,
        sessions: 135_002,
        visitors: 135_002,
        bounces: 0,
      });

      // 3b) Running runHourlyAggregation once (even at the same scheduledTime where
      // visit_hourly_aggregation_state is already current) recomputes the dirty hour
      // in visit_hourly_rollups with bounded schema_version = 3 storage.
      const dirtyAggOutcome = await runHourlyAggregation(env, scheduledTime);
      expect(dirtyAggOutcome.status).toBe("success");
      const refreshedRow = db
        .prepare(
          `SELECT views, sessions, visitors, bounces, schema_version,
                  LENGTH(CAST(visitor_set_json AS BLOB)) AS visitorBytes,
                  LENGTH(CAST(session_counts_json AS BLOB)) AS sessionBytes
           FROM visit_hourly_rollups
           WHERE site_pk = 2 AND hour_bucket = ?`,
        )
        .get(baseHour) as Record<string, number>;
      expect(refreshedRow).toEqual({
        views: 0,
        sessions: 135_002,
        visitors: 135_002,
        bounces: 0,
        schema_version: 3,
        visitorBytes: 2,
        sessionBytes: 2,
      });

      // 3c) Once event_hourly_rollup clears event_dirty_hours, queries read directly
      // from visit_hourly_rollups (source: "rollup", 2 rows returned).
      db.prepare(
        "DELETE FROM event_dirty_hours WHERE site_pk = 2 AND hour_bucket = ?",
      ).run(baseHour);

      trace.preparedSql.length = 0;
      trace.bindings.length = 0;
      returnedCounts.length = 0;
      const postDirtyDashboard = await queryTeamDashboardForTeam(
        env,
        "team-hc",
        oneHourWindow,
        "hour",
        authorizedSiteIds,
      );
      expect(postDirtyDashboard.source).toBe("rollup");
      expect(postDirtyDashboard.data.sites.map((s) => s.id).sort()).toEqual(
        authorizedSiteIds,
      );
      expect(
        postDirtyDashboard.data.sites.find((s) => s.id === "site-hc-a")!
          .overview,
      ).toMatchObject({
        views: 1,
        sessions: 1,
        visitors: 1,
        bounces: 1,
      });
      expect(
        postDirtyDashboard.data.sites.find((s) => s.id === "site-hc-b")!
          .overview,
      ).toMatchObject({
        views: 0,
        sessions: 135_002,
        visitors: 135_002,
        bounces: 0,
      });
      expect(maxRollupReturnedRows()).toBe(2);

      // Verify EXPLAIN QUERY PLAN for the executed rollup SQL uses indexed lookups,
      // matching both unaliased and aliased (AS v / AS ce / AS r) scans.
      const aliasedScanPattern =
        /\bSCAN\s+(?:(?:visits|events|visit_hourly_rollups)(?:\s+AS\s+\w+)?|(?:v|ce|r)\b)/;
      const rollupIdx = trace.preparedSql.findIndex((sql) =>
        sql.includes("visit_hourly_rollups"),
      );
      expect(rollupIdx).toBeGreaterThanOrEqual(0);
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${trace.preparedSql[rollupIdx]!}`)
        .all(...trace.bindings[rollupIdx]!) as Array<{ detail: string }>;
      const planText = plan.map((row) => row.detail).join("\n");
      expect(planText).not.toMatch(aliasedScanPattern);

      // Negative control: prove the exact same regex catches aliased full scans.
      for (const forcedScanSql of [
        "SELECT ce.site_pk FROM events AS ce NOT INDEXED WHERE ce.site_pk = 2",
        "SELECT v.site_pk FROM visits AS v NOT INDEXED WHERE v.site_pk = 1",
        "SELECT r.site_pk FROM visit_hourly_rollups AS r NOT INDEXED WHERE r.site_pk = 1",
      ]) {
        const forcedPlan = db
          .prepare(`EXPLAIN QUERY PLAN ${forcedScanSql}`)
          .all() as Array<{ detail: string }>;
        expect(forcedPlan.map((row) => row.detail).join("\n")).toMatch(
          aliasedScanPattern,
        );
      }
    } finally {
      db.close();
    }
  }, 30_000);

  it("reuses unaffected clean v2 hours when a sibling hour is marked dirty in event_dirty_hours", async () => {
    const db = createMigratedDatabase();
    try {
      const hourMs = 3_600_000;
      const hourAMs = Date.UTC(2026, 10, 2, 10, 0);
      const hourBMs = hourAMs + hourMs;
      const hourA = hourAMs / hourMs;
      const hourB = hourBMs / hourMs;
      const twoHourWindow = {
        startMs: hourAMs,
        endExclusiveMs: hourBMs + hourMs,
        nowMs: hourBMs + 24 * hourMs,
        timeZone: "UTC",
      };

      db.exec(`
        INSERT INTO users(id, email, username, system_role)
          VALUES ('owner-reuse', 'owner-reuse@example.test', 'owner-reuse', 'user');
        INSERT INTO teams(id, name, slug, owner_user_id)
          VALUES ('team-reuse', 'Reuse Team', 'team-reuse', 'owner-reuse');
        INSERT INTO sites(id, team_id, name, domain, created_at)
          VALUES ('site-reuse', 'team-reuse', 'Site Reuse', 'reuse.example.test', 1);
        INSERT INTO site_identities(site_pk, site_id)
          VALUES (1, 'site-reuse');
        INSERT INTO event_names(site_pk, id, name)
          VALUES (1, 601, 'checkout');
        INSERT INTO visits(
          site_pk, site_id, visit_id, session_id, visitor_id, status,
          started_at, last_activity_at, pathname, hostname, duration_ms
        ) VALUES
          (1, 'site-reuse', 'v-r-a', 'sess-r-a', 'vis-r-a', 'complete',
            ${hourAMs + 60_000}, ${hourAMs + 120_000}, '/a', 'reuse.example.test', 1000),
          (1, 'site-reuse', 'v-r-b', 'sess-r-b', 'vis-r-b', 'complete',
            ${hourBMs + 60_000}, ${hourBMs + 120_000}, '/b', 'reuse.example.test', 1000);
      `);

      const env = {
        DB: createSqliteD1Database(db),
        MAIN_SECRET: "vitest-reuse-secret",
      } as Env;

      const scheduledTime = (hourB + 1 + 12) * hourMs;
      expect((await runHourlyAggregation(env, scheduledTime)).status).toBe(
        "success",
      );
      db.prepare(
        `INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour)
         VALUES (1, ?)`,
      ).run(hourB);

      // Stamp hourA aggregated_at so we can verify hourA is not rewritten.
      db.prepare(
        `UPDATE visit_hourly_rollups SET aggregated_at = 77777
         WHERE site_pk = 1 AND hour_bucket = ?`,
      ).run(hourA);

      // Late standalone event arrives in hourB only + mark hourB dirty.
      db.prepare(
        `INSERT INTO events(
          site_pk, event_id, event_name_id, occurred_at, received_at,
          source, visit_id, session_id, visitor_id, properties_json,
          node_count, payload_bytes
        ) VALUES (1, 'ev-reuse-late', 601, ?, ?, 'server', NULL, 'sess-r-late', 'vis-r-late', '{}', 1, 2)`,
      ).run(hourBMs + 180_000, hourBMs + 180_000);
      db.prepare(
        `INSERT INTO event_dirty_hours(site_pk, hour_bucket)
         VALUES (1, ?)`,
      ).run(hourB);

      // Before re-aggregation: dashboard immediately includes the late event via
      // scoped fallback on hourB while reusing clean v2 hourA.
      const beforeAgg = await queryTeamDashboardForTeam(
        env,
        "team-reuse",
        twoHourWindow,
        "hour",
        ["site-reuse"],
      );
      expect(beforeAgg.source).toBe("rollup");
      expect(beforeAgg.data.sites[0]!.overview).toMatchObject({
        views: 2,
        sessions: 3,
        visitors: 3,
        bounces: 2,
      });

      // Re-run hourly aggregation: only hourB is rewritten; hourA keeps aggregated_at = 77777.
      const secondAgg = await runHourlyAggregation(env, scheduledTime);
      expect(secondAgg.status).toBe("success");
      expect(secondAgg.summary?.rollupRowsWritten).toBe(1);
      const hourARow = db
        .prepare(
          `SELECT aggregated_at, visitors, sessions
           FROM visit_hourly_rollups WHERE site_pk = 1 AND hour_bucket = ?`,
        )
        .get(hourA) as Record<string, number>;
      expect(hourARow).toEqual({
        aggregated_at: 77777,
        visitors: 1,
        sessions: 1,
      });

      // Clear dirty marker (simulating event_hourly_rollup completion) and re-query.
      db.prepare(
        "DELETE FROM event_dirty_hours WHERE site_pk = 1 AND hour_bucket = ?",
      ).run(hourB);
      const afterAgg = await queryTeamDashboardForTeam(
        env,
        "team-reuse",
        twoHourWindow,
        "hour",
        ["site-reuse"],
      );
      expect(afterAgg.source).toBe("rollup");
      expect(afterAgg.data.sites[0]!.overview).toMatchObject({
        views: 2,
        sessions: 3,
        visitors: 3,
        bounces: 2,
      });
    } finally {
      db.close();
    }
  });

  it("preserves zero-visit event-only identities through rollup realtime viewsBaseline and handles 0->1->2 live transitions", async () => {
    const db = createMigratedDatabase();
    try {
      const hourMs = 3_600_000;
      const baseMs = Date.UTC(2026, 10, 3, 10, 0);
      const baseHour = baseMs / hourMs;
      const endExclusiveMs = baseMs + 2 * hourMs;
      const tailFromMs = endExclusiveMs - 5 * 60_000;
      const visitVisitor = "11111111-1111-4111-8111-111111111111";
      const eventVisitor = "22222222-2222-4222-8222-222222222222";
      const visitSession = "a".repeat(64);
      const eventSession = "b".repeat(64);

      db.exec(`
        INSERT INTO users(id, email, username, system_role)
          VALUES ('owner-rt', 'owner-rt@example.test', 'owner-rt', 'user');
        INSERT INTO teams(id, name, slug, owner_user_id)
          VALUES ('team-rt', 'Realtime Team', 'team-rt', 'owner-rt');
        INSERT INTO sites(id, team_id, name, domain, created_at)
          VALUES ('site-rt', 'team-rt', 'Site RT', 'rt.example.test', 1);
        INSERT INTO site_identities(site_pk, site_id)
          VALUES (1, 'site-rt');
        INSERT INTO event_names(site_pk, id, name)
          VALUES (1, 701, 'signup');
        INSERT INTO visits(
          site_pk, site_id, visit_id, session_id, visitor_id, status,
          started_at, last_activity_at, pathname, hostname, duration_ms
        ) VALUES (
          1, 'site-rt', 'v-rt-1', '${visitSession}', '${visitVisitor}', 'complete',
          ${baseMs + 60_000}, ${baseMs + 120_000}, '/landing', 'rt.example.test', 2500
        );
        INSERT INTO events(
          site_pk, event_id, event_name_id, occurred_at, received_at,
          source, visit_id, session_id, visitor_id, properties_json,
          node_count, payload_bytes
        ) VALUES (
          1, 'ev-rt-1', 701, ${baseMs + 180_000}, ${baseMs + 180_000},
          'server', NULL, '${eventSession}', '${eventVisitor}', '{}', 1, 2
        );
      `);

      const env = {
        DB: createSqliteD1Database(db),
        MAIN_SECRET: "vitest-rt-secret",
      } as Env;

      const scheduledTime = (baseHour + 1 + 12) * hourMs;
      expect((await runHourlyAggregation(env, scheduledTime)).status).toBe(
        "success",
      );
      db.prepare(
        `INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour)
         VALUES (1, ?)`,
      ).run(baseHour);

      const partial =
        await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
          env,
          ["site-rt"],
          {
            startMs: baseMs,
            endExclusiveMs,
            nowMs: endExclusiveMs,
            timeZone: "UTC",
          },
          "hour",
          undefined,
          {
            viewsBaselineTailFromMs: tailFromMs,
            includeViewsTrend: true,
          },
        );

      expect(partial.overview.get("site-rt")).toMatchObject({
        views: 1,
        visitors: 2,
        sessions: 2,
        bounces: 1,
      });
      const viewsBaseline = partial.viewsBaseline;
      expect(viewsBaseline).toBeDefined();
      expect(
        Boolean(viewsBaseline?.distinct?.zeroVisitSessionIndices?.length) ||
          Boolean(viewsBaseline?.packedDistinct?.zeroVisitBits),
      ).toBe(true);

      const reducer = createObservedOverviewViews({
        siteId: "site-rt",
        fromMs: baseMs,
        tailFromMs,
        endExclusiveMs,
      });
      expect(reducer.installBaseline(viewsBaseline!)).toBe(true);
      expect(reducer.read()).toMatchObject({
        views: 1,
        phase: "observed",
        distinct: {
          visitors: 2,
          sessions: 2,
          bounces: 1,
        },
      });

      // 1st live pageview for the event-only zero-visit session: 0 -> 1 (bounce +1).
      reducer.observeBatch([
        {
          siteId: "site-rt",
          eventKind: "pageview",
          eventType: "visit",
          visitId: "live-rt-1",
          startedAt: tailFromMs + 10_000,
          eventAt: tailFromMs + 10_000,
          pathname: "/app",
          visitorId: eventVisitor,
          sessionId: eventSession,
        },
      ]);
      expect(reducer.read()).toMatchObject({
        views: 2,
        distinct: {
          visitors: 2,
          sessions: 2,
          bounces: 2,
        },
      });

      // 2nd live pageview for that same session: 1 -> 2 (bounce -1).
      reducer.observeBatch([
        {
          siteId: "site-rt",
          eventKind: "pageview",
          eventType: "visit",
          visitId: "live-rt-2",
          startedAt: tailFromMs + 20_000,
          eventAt: tailFromMs + 20_000,
          pathname: "/app/settings",
          visitorId: eventVisitor,
          sessionId: eventSession,
        },
      ]);
      expect(reducer.read()).toMatchObject({
        views: 3,
        distinct: {
          visitors: 2,
          sessions: 2,
          bounces: 1,
        },
      });
    } finally {
      db.close();
    }
  });

  it("preserves exact distinct and bounce parity across both real event/visit pipeline orderings and retries on migrated SQLite", async () => {
    const db = createMigratedDatabase();
    try {
      const hourMs = 3_600_000;
      const baseMs = Date.UTC(2026, 10, 4, 10, 0);
      const baseHour = baseMs / hourMs;
      const scheduledTime = (baseHour + 1 + 12) * hourMs;
      const oneHourWindow = {
        startMs: baseMs,
        endExclusiveMs: baseMs + hourMs,
        nowMs: baseMs + 24 * hourMs,
        timeZone: "UTC",
      };

      db.exec(`
        INSERT INTO users(id, email, username, system_role)
          VALUES ('owner-dual', 'owner-dual@example.test', 'owner-dual', 'user');
        INSERT INTO teams(id, name, slug, owner_user_id)
          VALUES ('team-dual', 'Dual Pipeline Team', 'team-dual', 'owner-dual');
        INSERT INTO sites(id, team_id, name, domain, created_at) VALUES
          ('site-dual-a', 'team-dual', 'Site Dual A', 'duala.example.test', 1),
          ('site-dual-b', 'team-dual', 'Site Dual B', 'dualb.example.test', 2);
        INSERT INTO site_identities(site_pk, site_id) VALUES
          (1, 'site-dual-a'),
          (2, 'site-dual-b');
        INSERT INTO event_names(site_pk, id, name) VALUES
          (1, 801, 'purchase'),
          (2, 802, 'webhook_paid');
        INSERT INTO visits(
          site_pk, site_id, visit_id, session_id, visitor_id, status,
          started_at, last_activity_at, pathname, hostname, duration_ms
        ) VALUES
          (1, 'site-dual-a', 'v-dual-1', 'sess-dual-1', 'vis-dual-1', 'complete',
            ${baseMs + 60_000}, ${baseMs + 120_000}, '/a', 'duala.example.test', 5000),
          (1, 'site-dual-a', 'v-dual-2', 'sess-dual-2', 'vis-dual-2', 'complete',
            ${baseMs + 180_000}, ${baseMs + 240_000}, '/b', 'duala.example.test', 7000);
      `);

      const d1 = createSqliteD1Database(db);
      const env = {
        DB: d1,
        MAIN_SECRET: "vitest-dual-pipeline-secret",
      } as Env;
      const runtime = createDatabaseRuntime(d1);

      const driveEventPipelineToPublish = async (
        sitePk: number,
        now: number,
      ): Promise<StepResult[]> => {
        const tokens = new Map<number, string>();
        const results: StepResult[] = [];
        for (let i = 0; i < 12; i += 1) {
          const step = await runAggregationStep({
            db: runtime,
            sitePk,
            now: now + i * 1000,
            tokens,
          });
          results.push(step);
          if (step === "published" || step === "idle") break;
        }
        return results;
      };

      const readRawTruth = (sitePk: number) =>
        db
          .prepare(
            `WITH obs AS (
               SELECT TRIM(visitor_id) AS v, TRIM(session_id) AS s, 1 AS is_visit
               FROM visits
               WHERE site_pk = ? AND started_at >= ? AND started_at < ?
               UNION ALL
               SELECT TRIM(COALESCE(ce.visitor_id, v.visitor_id)) AS v,
                      TRIM(COALESCE(ce.session_id, v.session_id)) AS s,
                      0 AS is_visit
               FROM events ce
               LEFT JOIN visits v ON v.site_pk = ce.site_pk AND v.visit_id = ce.visit_id
               WHERE ce.site_pk = ? AND ce.occurred_at >= ? AND ce.occurred_at < ?
             ),
             sess AS (
               SELECT s, SUM(is_visit) AS visit_count
               FROM obs
               WHERE s != ''
               GROUP BY s
             )
             SELECT
               (SELECT COALESCE(SUM(is_visit), 0) FROM obs) AS views,
               (SELECT COUNT(*) FROM sess) AS sessions,
               (SELECT COUNT(DISTINCT v) FROM obs WHERE v != '') AS visitors,
               (SELECT COALESCE(SUM(CASE WHEN visit_count = 1 THEN 1 ELSE 0 END), 0) FROM sess) AS bounces`,
          )
          .get(
            sitePk,
            baseMs,
            baseMs + hourMs,
            sitePk,
            baseMs,
            baseMs + hourMs,
          ) as {
          views: number;
          sessions: number;
          visitors: number;
          bounces: number;
        };

      // Seal baseHour in both Visit and Event aggregation states.
      // Site A has 2 visits; Site B has 0 visits & 0 events (sealed empty hour).
      expect((await runHourlyAggregation(env, scheduledTime)).status).toBe(
        "success",
      );
      db.prepare(
        `INSERT INTO visit_hourly_aggregation_state(site_id, site_pk, aggregated_until_hour, lag_hours, last_success_at)
         VALUES ('site-dual-b', 2, ?, 12, unixepoch() + 10)`,
      ).run(baseHour);
      db.prepare(
        `INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour)
         VALUES (1, ?), (2, ?)`,
      ).run(baseHour, baseHour);

      // -----------------------------------------------------------------------
      // ORDER 1: Event aggregation completes FIRST (claim -> compute -> publish),
      // clearing event_dirty_hours BEFORE Visit runHourlyAggregation runs.
      // -----------------------------------------------------------------------
      db.prepare(
        `INSERT INTO events(
          site_pk, event_id, event_name_id, occurred_at, received_at,
          source, visit_id, session_id, visitor_id, properties_json,
          node_count, payload_bytes
        ) VALUES
          (1, 'ev-dual-late-1', 801, ?, ?, 'server', NULL, 'sess-dual-late-1', 'vis-dual-late-1', '{}', 1, 2),
          (2, 'ev-dual-b-late-1', 802, ?, ?, 'server', NULL, 'sess-dual-b-1', 'vis-dual-b-1', '{}', 1, 2)`,
      ).run(
        baseMs + 300_000,
        baseMs + 300_000,
        baseMs + 300_000,
        baseMs + 300_000,
      );
      db.prepare(
        `INSERT INTO event_dirty_hours(site_pk, hour_bucket) VALUES (1, ?), (2, ?)`,
      ).run(baseHour, baseHour);

      // While dirty: raw and dashboard both report 3 sessions/visitors, bounce 2/3 for Site A
      // and 1 session/visitor, bounce 0 for Site B.
      expect(readRawTruth(1)).toEqual({
        views: 2,
        sessions: 3,
        visitors: 3,
        bounces: 2,
      });
      expect(readRawTruth(2)).toEqual({
        views: 0,
        sessions: 1,
        visitors: 1,
        bounces: 0,
      });
      const whileDirty = await queryTeamDashboardForTeam(
        env,
        "team-dual",
        oneHourWindow,
        "hour",
        ["site-dual-a", "site-dual-b"],
      );
      const siteADirty = whileDirty.data.sites.find(
        (s) => s.id === "site-dual-a",
      )!;
      const siteBDirty = whileDirty.data.sites.find(
        (s) => s.id === "site-dual-b",
      )!;
      expect(siteADirty.overview).toMatchObject({
        views: 2,
        sessions: 3,
        visitors: 3,
        bounces: 2,
      });
      expect(siteADirty.overview.bounceRate).toBeCloseTo(2 / 3, 6);
      expect(siteBDirty.overview).toMatchObject({
        views: 0,
        sessions: 1,
        visitors: 1,
        bounces: 0,
        bounceRate: 0,
      });

      // Run real Event aggregation pipeline to completion for both sites.
      const siteAEventSteps = await driveEventPipelineToPublish(
        1,
        scheduledTime,
      );
      const siteBEventSteps = await driveEventPipelineToPublish(
        2,
        scheduledTime,
      );
      expect(siteAEventSteps).toContain("published");
      expect(siteBEventSteps).toContain("published");

      // event_dirty_hours is now empty, while visit_hourly_rollups preserves independent
      // stale invalidation signals (-2 for existing v2 row, 0 for previously-empty hour).
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM event_dirty_hours").get() as {
          count: number;
        },
      ).toEqual({ count: 0 });
      expect(
        db
          .prepare(
            "SELECT site_pk, schema_version FROM visit_hourly_rollups WHERE hour_bucket = ? ORDER BY site_pk",
          )
          .all(baseHour),
      ).toEqual([
        { site_pk: 1, schema_version: -2 },
        { site_pk: 2, schema_version: 0 },
      ]);

      // Immediately after Event publish (before Visit runHourlyAggregation):
      // dashboard MUST NOT drop to 2/2 or bounce 1 — exact 3/3 & 2/3 parity holds!
      const afterEventBeforeVisit = await queryTeamDashboardForTeam(
        env,
        "team-dual",
        oneHourWindow,
        "hour",
        ["site-dual-a", "site-dual-b"],
      );
      const siteAAfterEvent = afterEventBeforeVisit.data.sites.find(
        (s) => s.id === "site-dual-a",
      )!;
      const siteBAfterEvent = afterEventBeforeVisit.data.sites.find(
        (s) => s.id === "site-dual-b",
      )!;
      expect(siteAAfterEvent.overview).toMatchObject({
        views: 2,
        sessions: 3,
        visitors: 3,
        bounces: 2,
      });
      expect(siteAAfterEvent.overview.bounceRate).toBeCloseTo(2 / 3, 6);
      expect(siteBAfterEvent.overview).toMatchObject({
        views: 0,
        sessions: 1,
        visitors: 1,
        bounces: 0,
        bounceRate: 0,
      });

      // Inject a transient DB failure on the first Visit runHourlyAggregation attempt
      // to verify retry safety: stale signal (-2 / 0) and exact dashboard parity survive.
      let failOnce = true;
      const flakyDb = {
        ...d1,
        prepare: (query: string) => d1.prepare(query),
        batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
          if (failOnce) {
            failOnce = false;
            throw new Error("simulated transient visit rollup batch failure");
          }
          return d1.batch<T>(statements);
        },
        exec: (query: string) => d1.exec(query),
        dump: () => d1.dump(),
      } as unknown as D1Database;
      const flakyEnv = { ...env, DB: flakyDb } as Env;

      const failedVisitRun = await runHourlyAggregation(
        flakyEnv,
        scheduledTime,
      );
      expect(failedVisitRun.status).toBe("partial");
      expect(failedVisitRun.summary?.sitesFailed).toBe(1);
      expect(
        db
          .prepare(
            "SELECT schema_version FROM visit_hourly_rollups WHERE site_pk = 1 AND hour_bucket = ?",
          )
          .get(baseHour),
      ).toEqual({ schema_version: -2 });
      const afterFailedVisit = await queryTeamDashboardForTeam(
        env,
        "team-dual",
        oneHourWindow,
        "hour",
        ["site-dual-a", "site-dual-b"],
      );
      expect(
        afterFailedVisit.data.sites.find((s) => s.id === "site-dual-a")!
          .overview,
      ).toMatchObject({
        views: 2,
        sessions: 3,
        visitors: 3,
        bounces: 2,
      });

      // Retry Visit runHourlyAggregation: MUST recompute Site A (not skipped/alreadyCurrent),
      // restore schema_version = 2, and clear last_error.
      const visitRetryRun = await runHourlyAggregation(env, scheduledTime);
      expect(visitRetryRun.status).toBe("success");
      expect(visitRetryRun.summary?.rollupRowsWritten).toBe(1);
      expect(
        db
          .prepare(
            "SELECT site_pk, views, sessions, visitors, bounces, schema_version FROM visit_hourly_rollups WHERE hour_bucket = ? ORDER BY site_pk",
          )
          .all(baseHour),
      ).toEqual([
        {
          site_pk: 1,
          views: 2,
          sessions: 3,
          visitors: 3,
          bounces: 2,
          schema_version: 2,
        },
        {
          site_pk: 2,
          views: 0,
          sessions: 1,
          visitors: 1,
          bounces: 0,
          schema_version: 2,
        },
      ]);
      expect(
        db
          .prepare(
            "SELECT last_error FROM visit_hourly_aggregation_state WHERE site_pk = 1",
          )
          .get(),
      ).toEqual({ last_error: null });

      const afterBothOrder1 = await queryTeamDashboardForTeam(
        env,
        "team-dual",
        oneHourWindow,
        "hour",
        ["site-dual-a", "site-dual-b"],
      );
      expect(afterBothOrder1.source).toBe("rollup");
      expect(
        afterBothOrder1.data.sites.find((s) => s.id === "site-dual-a")!
          .overview,
      ).toMatchObject({
        views: 2,
        sessions: 3,
        visitors: 3,
        bounces: 2,
      });
      expect(
        afterBothOrder1.data.sites.find((s) => s.id === "site-dual-a")!.overview
          .bounceRate,
      ).toBeCloseTo(2 / 3, 6);
      expect(
        afterBothOrder1.data.sites.find((s) => s.id === "site-dual-b")!
          .overview,
      ).toMatchObject({
        views: 0,
        sessions: 1,
        visitors: 1,
        bounces: 0,
      });

      // Subsequent Visit run is cleanly skipped (alreadyCurrent).
      const noopVisitRun = await runHourlyAggregation(env, scheduledTime);
      expect(noopVisitRun.status).toBe("skipped");
      expect(noopVisitRun.summary?.sitesAlreadyCurrent).toBe(2);
      expect(noopVisitRun.summary?.rollupRowsWritten).toBe(0);

      // -----------------------------------------------------------------------
      // ORDER 2: Visit aggregation runs FIRST, then a concurrent late event
      // arrives + Event pipeline hits a stale claim retry and publishes SECOND,
      // then Visit aggregation reconciles.
      // -----------------------------------------------------------------------
      db.prepare(
        `INSERT INTO events(
          site_pk, event_id, event_name_id, occurred_at, received_at,
          source, visit_id, session_id, visitor_id, properties_json,
          node_count, payload_bytes
        ) VALUES (1, 'ev-dual-late-2', 801, ?, ?, 'server', NULL, 'sess-dual-late-2', 'vis-dual-late-2', '{}', 1, 2)`,
      ).run(baseMs + 400_000, baseMs + 400_000);
      db.prepare(
        `INSERT INTO event_dirty_hours(site_pk, hour_bucket) VALUES (1, ?)`,
      ).run(baseHour);

      // Visit runs FIRST while event_dirty_hours is present.
      const visitFirstRun = await runHourlyAggregation(env, scheduledTime);
      expect(visitFirstRun.status).toBe("success");
      expect(visitFirstRun.summary?.rollupRowsWritten).toBe(1);
      expect(
        db
          .prepare(
            "SELECT sessions, visitors, bounces, schema_version FROM visit_hourly_rollups WHERE site_pk = 1 AND hour_bucket = ?",
          )
          .get(baseHour),
      ).toEqual({ sessions: 4, visitors: 4, bounces: 2, schema_version: 2 });

      // Event starts claiming baseHour, then a 3rd late event arrives mid-claim
      // (bumping fact_revision and resetting phase/checkpoint just like event-writer.ts).
      const eventTokens = new Map<number, string>();
      const claimStep = await runAggregationStep({
        db: runtime,
        sitePk: 1,
        now: scheduledTime + 60_000,
        tokens: eventTokens,
      });
      expect(claimStep).toBe("claimed");

      db.prepare(
        `INSERT INTO events(
          site_pk, event_id, event_name_id, occurred_at, received_at,
          source, visit_id, session_id, visitor_id, properties_json,
          node_count, payload_bytes
        ) VALUES (1, 'ev-dual-late-3', 801, ?, ?, 'server', NULL, 'sess-dual-late-3', 'vis-dual-late-3', '{}', 1, 2)`,
      ).run(baseMs + 500_000, baseMs + 500_000);
      db.prepare(
        `UPDATE event_hourly_aggregation_state
         SET fact_revision = fact_revision + 1, step = 0,
             cursor_occurred_at = NULL, cursor_event_pk = NULL,
             checkpoint_json = '{}', phase = 'compute'
         WHERE site_pk = 1`,
      ).run();

      // Drive Event pipeline through retry to publish.
      let publishedOrder2 = false;
      for (let i = 0; i < 12; i += 1) {
        const step = await runAggregationStep({
          db: runtime,
          sitePk: 1,
          now: scheduledTime + 70_000 + i * 1000,
          tokens: eventTokens,
        });
        if (step === "published") {
          publishedOrder2 = true;
          break;
        }
      }
      expect(publishedOrder2).toBe(true);
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM event_dirty_hours").get() as {
          count: number;
        },
      ).toEqual({ count: 0 });
      expect(
        db
          .prepare(
            "SELECT schema_version FROM visit_hourly_rollups WHERE site_pk = 1 AND hour_bucket = ?",
          )
          .get(baseHour),
      ).toEqual({ schema_version: -2 });

      // Raw truth is now 5 sessions/visitors, 2 bounces (bounceRate = 2/5 = 0.4).
      // Dashboard immediately reflects all 5 identities even before Visit reconciles!
      expect(readRawTruth(1)).toEqual({
        views: 2,
        sessions: 5,
        visitors: 5,
        bounces: 2,
      });
      const beforeVisitReconcile = await queryTeamDashboardForTeam(
        env,
        "team-dual",
        oneHourWindow,
        "hour",
        ["site-dual-a"],
      );
      expect(beforeVisitReconcile.data.sites[0]!.overview).toMatchObject({
        views: 2,
        sessions: 5,
        visitors: 5,
        bounces: 2,
      });
      expect(
        beforeVisitReconcile.data.sites[0]!.overview.bounceRate,
      ).toBeCloseTo(2 / 5, 6);

      // Visit reconciles stale -2 row back to clean v2 with 5 identities.
      const visitReconcileRun = await runHourlyAggregation(env, scheduledTime);
      expect(visitReconcileRun.status).toBe("success");
      expect(visitReconcileRun.summary?.rollupRowsWritten).toBe(1);
      expect(
        db
          .prepare(
            "SELECT views, sessions, visitors, bounces, schema_version FROM visit_hourly_rollups WHERE site_pk = 1 AND hour_bucket = ?",
          )
          .get(baseHour),
      ).toEqual({
        views: 2,
        sessions: 5,
        visitors: 5,
        bounces: 2,
        schema_version: 2,
      });
      const afterVisitReconcile = await queryTeamDashboardForTeam(
        env,
        "team-dual",
        oneHourWindow,
        "hour",
        ["site-dual-a"],
      );
      expect(afterVisitReconcile.source).toBe("rollup");
      expect(afterVisitReconcile.data.sites[0]!.overview).toMatchObject({
        views: 2,
        sessions: 5,
        visitors: 5,
        bounces: 2,
      });
      expect(
        afterVisitReconcile.data.sites[0]!.overview.bounceRate,
      ).toBeCloseTo(2 / 5, 6);

      // -----------------------------------------------------------------------
      // STALE OVERFLOW (schema_version = 3 -> -3 -> recompute) when Event
      // completes first: verify stale v3 never serves truncated scalars.
      // -----------------------------------------------------------------------
      db.prepare(
        `UPDATE visit_hourly_rollups
         SET schema_version = 3, visitor_set_json = '[]', session_counts_json = '[]'
         WHERE site_pk = 1 AND hour_bucket = ?`,
      ).run(baseHour);
      db.prepare(
        `INSERT INTO events(
          site_pk, event_id, event_name_id, occurred_at, received_at,
          source, visit_id, session_id, visitor_id, properties_json,
          node_count, payload_bytes
        ) VALUES (1, 'ev-dual-late-4', 801, ?, ?, 'server', NULL, 'sess-dual-late-4', 'vis-dual-late-4', '{}', 1, 2)`,
      ).run(baseMs + 600_000, baseMs + 600_000);
      db.prepare(
        `INSERT INTO event_dirty_hours(site_pk, hour_bucket) VALUES (1, ?)`,
      ).run(baseHour);

      expect(
        await driveEventPipelineToPublish(1, scheduledTime + 120_000),
      ).toContain("published");
      expect(
        db
          .prepare(
            "SELECT schema_version FROM visit_hourly_rollups WHERE site_pk = 1 AND hour_bucket = ?",
          )
          .get(baseHour),
      ).toEqual({ schema_version: -3 });

      // Immediately after Event publish: stale -3 overflow row forces exact SQL fallback -> 6/6, bounce 2/6.
      const staleOverflowDash = await queryTeamDashboardForTeam(
        env,
        "team-dual",
        oneHourWindow,
        "hour",
        ["site-dual-a"],
      );
      expect(staleOverflowDash.source).toBe("mixed");
      expect(staleOverflowDash.data.sites[0]!.overview).toMatchObject({
        views: 2,
        sessions: 6,
        visitors: 6,
        bounces: 2,
      });
      expect(staleOverflowDash.data.sites[0]!.overview.bounceRate).toBeCloseTo(
        2 / 6,
        6,
      );

      // Visit runHourlyAggregation reconciles -3 stale row cleanly.
      const overflowVisitReconcile = await runHourlyAggregation(
        env,
        scheduledTime,
      );
      expect(overflowVisitReconcile.status).toBe("success");
      expect(overflowVisitReconcile.summary?.rollupRowsWritten).toBe(1);
      const finalDash = await queryTeamDashboardForTeam(
        env,
        "team-dual",
        oneHourWindow,
        "hour",
        ["site-dual-a"],
      );
      expect(finalDash.source).toBe("rollup");
      expect(finalDash.data.sites[0]!.overview).toMatchObject({
        views: 2,
        sessions: 6,
        visitors: 6,
        bounces: 2,
      });
      expect(finalDash.data.sites[0]!.overview.bounceRate).toBeCloseTo(
        2 / 6,
        6,
      );
    } finally {
      db.close();
    }
  });

  it("guards against concurrent Visit/Event interleaving across both write orders, retry, exhaustion, and range sealing on migrated SQLite", async () => {
    const db = createMigratedDatabase();
    try {
      const hourMs = 3_600_000;
      const baseMs = Date.UTC(2026, 10, 5, 10, 0);
      const baseHour = baseMs / hourMs;
      const scheduledTime = (baseHour + 1 + 12) * hourMs;
      const oneHourWindow = {
        startMs: baseMs,
        endExclusiveMs: baseMs + hourMs,
        nowMs: baseMs + 24 * hourMs,
        timeZone: "UTC",
      };

      db.exec(`
        INSERT INTO users(id, email, username, system_role)
          VALUES ('owner-race', 'owner-race@example.test', 'owner-race', 'user');
        INSERT INTO teams(id, name, slug, owner_user_id)
          VALUES ('team-race', 'Race Team', 'team-race', 'owner-race');
        INSERT INTO sites(id, team_id, name, domain, created_at) VALUES
          ('site-race-a', 'team-race', 'Site Race A', 'racea.example.test', 1),
          ('site-race-b', 'team-race', 'Site Race B', 'raceb.example.test', 2);
        INSERT INTO site_identities(site_pk, site_id) VALUES
          (1, 'site-race-a'),
          (2, 'site-race-b');
        INSERT INTO visits(
          site_pk, site_id, visit_id, session_id, visitor_id, status,
          started_at, last_activity_at, pathname, hostname, duration_ms
        ) VALUES
          (1, 'site-race-a', 'v-race-1', 'sess-race-1', 'vis-race-1', 'complete',
            ${baseMs + 60_000}, ${baseMs + 120_000}, '/a', 'racea.example.test', 4000),
          (1, 'site-race-a', 'v-race-2', 'sess-race-2', 'vis-race-2', 'complete',
            ${baseMs + 180_000}, ${baseMs + 240_000}, '/b', 'racea.example.test', 6000);
      `);

      const baseD1 = createSqliteD1Database(db);
      const baseEnv = {
        DB: baseD1,
        MAIN_SECRET: "vitest-race-secret",
      } as Env;
      const runtime = createDatabaseRuntime(baseD1);
      const writer = new M3EventWriter();

      const ingestStandaloneEvent = async (
        sitePk: number,
        eventId: string,
        occurredAt: number,
        sessionId: string,
        visitorId: string,
      ) => {
        const statements = writer.planBatch(
          [
            {
              eventId,
              eventName: "purchase",
              systemId: null,
              occurredAt,
              receivedAt: occurredAt,
              sequence: null,
              source: "server",
              visitId: null,
              sessionId,
              visitorId,
              userId: null,
              eventDataJson: "{}",
              nodeCount: 1,
              payloadBytes: 2,
            },
          ],
          { sitePk },
        );
        await runtime.batch([...statements]);
      };

      const driveEventPipelineToPublish = async (
        sitePk: number,
        now: number,
      ): Promise<StepResult[]> => {
        const tokens = new Map<number, string>();
        const results: StepResult[] = [];
        for (let i = 0; i < 12; i += 1) {
          const step = await runAggregationStep({
            db: runtime,
            sitePk,
            now: now + i * 1000,
            tokens,
          });
          results.push(step);
          if (step === "published" || step === "idle") break;
        }
        return results;
      };

      const readRawTruth = (sitePk: number) =>
        db
          .prepare(
            `WITH obs AS (
               SELECT TRIM(visitor_id) AS v, TRIM(session_id) AS s, 1 AS is_visit
               FROM visits
               WHERE site_pk = ? AND started_at >= ? AND started_at < ?
               UNION ALL
               SELECT TRIM(COALESCE(ce.visitor_id, v.visitor_id)) AS v,
                      TRIM(COALESCE(ce.session_id, v.session_id)) AS s,
                      0 AS is_visit
               FROM events ce
               LEFT JOIN visits v ON v.site_pk = ce.site_pk AND v.visit_id = ce.visit_id
               WHERE ce.site_pk = ? AND ce.occurred_at >= ? AND ce.occurred_at < ?
             ),
             sess AS (
               SELECT s, SUM(is_visit) AS visit_count
               FROM obs
               WHERE s != ''
               GROUP BY s
             )
             SELECT
               (SELECT COALESCE(SUM(is_visit), 0) FROM obs) AS views,
               (SELECT COUNT(*) FROM sess) AS sessions,
               (SELECT COUNT(DISTINCT v) FROM obs WHERE v != '') AS visitors,
               (SELECT COALESCE(SUM(CASE WHEN visit_count = 1 THEN 1 ELSE 0 END), 0) FROM sess) AS bounces`,
          )
          .get(
            sitePk,
            baseMs,
            baseMs + hourMs,
            sitePk,
            baseMs,
            baseMs + hourMs,
          ) as {
          views: number;
          sessions: number;
          visitors: number;
          bounces: number;
        };

      const createInterceptedEnv = (
        onBeforeBatch: (attemptIndex: number) => Promise<void>,
      ) => {
        let batchCalls = 0;
        let rejectedCalls = 0;
        const interceptedD1 = {
          prepare: (sql: string) => baseD1.prepare(sql),
          batch: async (statements: D1PreparedStatement[]) => {
            batchCalls += 1;
            await onBeforeBatch(batchCalls);
            try {
              return await baseD1.batch(statements);
            } catch (error) {
              rejectedCalls += 1;
              throw error;
            }
          },
          exec: (sql: string) => baseD1.exec(sql),
        } as unknown as D1Database;
        return {
          env: {
            DB: interceptedD1,
            MAIN_SECRET: "vitest-race-secret",
          } as Env,
          getCounts: () => ({ batchCalls, rejectedCalls }),
        };
      };

      // Initial seal: Site A has 2 visits -> views=2, sessions=2, visitors=2, bounces=2.
      expect((await runHourlyAggregation(baseEnv, scheduledTime)).status).toBe(
        "success",
      );
      db.prepare(
        `INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour)
         VALUES (1, ?)`,
      ).run(baseHour);

      // -----------------------------------------------------------------------
      // INTERLEAVING A: Pause Visit dirty-hour recompute after snapshot SELECT
      // and before write batch; ingest 2nd late standalone event via M3EventWriter
      // and run Event claim/compute/publish (invalidating -2 generation -1 -> -2);
      // resume Visit -> stale write is rejected, Visit retries with fresh snapshot.
      // -----------------------------------------------------------------------
      await ingestStandaloneEvent(
        1,
        "ev-race-1",
        baseMs + 300_000,
        "sess-race-ev-1",
        "vis-race-ev-1",
      );
      expect(
        await driveEventPipelineToPublish(1, scheduledTime + 10_000),
      ).toContain("published");
      expect(
        db
          .prepare(
            "SELECT schema_version, input_cutoff_ms FROM visit_hourly_rollups WHERE site_pk = 1 AND hour_bucket = ?",
          )
          .get(baseHour),
      ).toEqual({ schema_version: -2, input_cutoff_ms: -1 });

      const raceA = createInterceptedEnv(async (attempt) => {
        if (attempt === 1) {
          // Visit has already read snapshot (3 sessions/visitors, schema_version=-2, input_cutoff_ms=-1).
          // Interleave a 2nd late standalone event + full Event claim/compute/publish.
          await ingestStandaloneEvent(
            1,
            "ev-race-2",
            baseMs + 360_000,
            "sess-race-ev-2",
            "vis-race-ev-2",
          );
          expect(
            await driveEventPipelineToPublish(1, scheduledTime + 20_000),
          ).toContain("published");
          expect(
            db
              .prepare(
                "SELECT schema_version, input_cutoff_ms FROM visit_hourly_rollups WHERE site_pk = 1 AND hour_bucket = ?",
              )
              .get(baseHour),
          ).toEqual({ schema_version: -2, input_cutoff_ms: -2 });
        }
      });

      const visitRaceA = await runHourlyAggregation(raceA.env, scheduledTime);
      expect(visitRaceA.status).toBe("success");
      expect(visitRaceA.summary?.rollupRowsWritten).toBe(1);
      // Attempt 1 was rejected by the atomic snapshot guard; attempt 2 succeeded.
      expect(raceA.getCounts()).toEqual({ batchCalls: 2, rejectedCalls: 1 });

      const truthA = readRawTruth(1);
      expect(truthA).toEqual({
        views: 2,
        sessions: 4,
        visitors: 4,
        bounces: 2,
      });
      const rowA = db
        .prepare(
          "SELECT views, sessions, visitors, bounces, schema_version, input_cutoff_ms FROM visit_hourly_rollups WHERE site_pk = 1 AND hour_bucket = ?",
        )
        .get(baseHour) as Record<string, number>;
      expect(rowA).toMatchObject({
        views: 2,
        sessions: 4,
        visitors: 4,
        bounces: 2,
        schema_version: 2,
      });
      expect(rowA.input_cutoff_ms).toBeGreaterThanOrEqual(0);

      const dashA = await queryTeamDashboardForTeam(
        baseEnv,
        "team-race",
        oneHourWindow,
        "hour",
        ["site-race-a"],
      );
      expect(dashA.source).toBe("rollup");
      expect(dashA.data.sites[0]!.overview).toMatchObject(truthA);
      expect(dashA.data.sites[0]!.overview.bounceRate).toBeCloseTo(2 / 4, 6);

      // Next Visit run is cleanly current.
      const noopA = await runHourlyAggregation(baseEnv, scheduledTime);
      expect(noopA.status).toBe("skipped");
      expect(noopA.summary?.sitesAlreadyCurrent).toBe(1);
      expect(noopA.summary?.rollupRowsWritten).toBe(0);

      // -----------------------------------------------------------------------
      // INTERLEAVING B: Continuous invalidation exhausting all Visit retry
      // attempts -> stale write NEVER replaces -2 with +2, dashboard stays exact,
      // and a subsequent Visit run reconciles cleanly.
      // -----------------------------------------------------------------------
      await ingestStandaloneEvent(
        1,
        "ev-race-3",
        baseMs + 420_000,
        "sess-race-ev-3",
        "vis-race-ev-3",
      );
      expect(
        await driveEventPipelineToPublish(1, scheduledTime + 30_000),
      ).toContain("published");

      const raceB = createInterceptedEnv(async (attempt) => {
        const idx = 3 + attempt;
        await ingestStandaloneEvent(
          1,
          `ev-race-${idx}`,
          baseMs + (420 + attempt * 10) * 1000,
          `sess-race-ev-${idx}`,
          `vis-race-ev-${idx}`,
        );
        expect(
          await driveEventPipelineToPublish(
            1,
            scheduledTime + (30 + attempt * 10) * 1000,
          ),
        ).toContain("published");
      });

      const exhaustedVisit = await runHourlyAggregation(
        raceB.env,
        scheduledTime,
      );
      expect(exhaustedVisit.status).toBe("partial");
      expect(exhaustedVisit.summary?.sitesFailed).toBe(1);
      expect(exhaustedVisit.summary?.rollupRowsWritten).toBe(0);
      expect(raceB.getCounts()).toEqual({ batchCalls: 3, rejectedCalls: 3 });

      // Row MUST still be invalidated (-2, generation -4), never overwritten with stale +2.
      expect(
        db
          .prepare(
            "SELECT schema_version, input_cutoff_ms FROM visit_hourly_rollups WHERE site_pk = 1 AND hour_bucket = ?",
          )
          .get(baseHour),
      ).toEqual({ schema_version: -2, input_cutoff_ms: -4 });

      const truthB = readRawTruth(1);
      expect(truthB).toEqual({
        views: 2,
        sessions: 8,
        visitors: 8,
        bounces: 2,
      });
      const dashDuringExhaustion = await queryTeamDashboardForTeam(
        baseEnv,
        "team-race",
        oneHourWindow,
        "hour",
        ["site-race-a"],
      );
      expect(dashDuringExhaustion.data.sites[0]!.overview).toMatchObject(
        truthB,
      );
      expect(
        dashDuringExhaustion.data.sites[0]!.overview.bounceRate,
      ).toBeCloseTo(2 / 8, 6);

      // Next Visit run reconciles cleanly to +2.
      const reconcileB = await runHourlyAggregation(baseEnv, scheduledTime);
      expect(reconcileB.status).toBe("success");
      expect(reconcileB.summary?.rollupRowsWritten).toBe(1);
      const dashAfterReconcileB = await queryTeamDashboardForTeam(
        baseEnv,
        "team-race",
        oneHourWindow,
        "hour",
        ["site-race-a"],
      );
      expect(dashAfterReconcileB.source).toBe("rollup");
      expect(dashAfterReconcileB.data.sites[0]!.overview).toMatchObject(truthB);
      expect(
        dashAfterReconcileB.data.sites[0]!.overview.bounceRate,
      ).toBeCloseTo(2 / 8, 6);

      // -----------------------------------------------------------------------
      // INTERLEAVING C (Reverse write order): Visit commits +2 FIRST while Event
      // is mid-pipeline; Event publish then invalidates to -2; dashboard remains
      // exact and next Visit run reconciles cleanly back to +2.
      // -----------------------------------------------------------------------
      await ingestStandaloneEvent(
        1,
        "ev-race-7",
        baseMs + 500_000,
        "sess-race-ev-7",
        "vis-race-ev-7",
      );
      const revTokens = new Map<number, string>();
      expect(
        await runAggregationStep({
          db: runtime,
          sitePk: 1,
          now: scheduledTime + 90_000,
          tokens: revTokens,
        }),
      ).toBe("claimed");
      expect(
        await runAggregationStep({
          db: runtime,
          sitePk: 1,
          now: scheduledTime + 91_000,
          tokens: revTokens,
        }),
      ).toBe("computed");

      // Visit writes FIRST (while Event has not yet published).
      const visitBeforeEventPublish = await runHourlyAggregation(
        baseEnv,
        scheduledTime,
      );
      expect(visitBeforeEventPublish.status).toBe("success");
      expect(visitBeforeEventPublish.summary?.rollupRowsWritten).toBe(1);

      // Now Event finishes publish -> invalidates Visit row to (-2, -1).
      const tailSteps: StepResult[] = [];
      for (let i = 0; i < 6; i += 1) {
        const step = await runAggregationStep({
          db: runtime,
          sitePk: 1,
          now: scheduledTime + 92_000 + i * 1000,
          tokens: revTokens,
        });
        tailSteps.push(step);
        if (step === "published") break;
      }
      expect(tailSteps).toContain("published");
      expect(
        db
          .prepare(
            "SELECT schema_version, input_cutoff_ms FROM visit_hourly_rollups WHERE site_pk = 1 AND hour_bucket = ?",
          )
          .get(baseHour),
      ).toEqual({ schema_version: -2, input_cutoff_ms: -1 });

      const truthC = readRawTruth(1);
      expect(truthC).toEqual({
        views: 2,
        sessions: 9,
        visitors: 9,
        bounces: 2,
      });
      const dashRevBeforeVisit = await queryTeamDashboardForTeam(
        baseEnv,
        "team-race",
        oneHourWindow,
        "hour",
        ["site-race-a"],
      );
      expect(dashRevBeforeVisit.data.sites[0]!.overview).toMatchObject(truthC);
      expect(dashRevBeforeVisit.data.sites[0]!.overview.bounceRate).toBeCloseTo(
        2 / 9,
        6,
      );

      // Next Visit run reconciles back to clean +2; following run skips.
      const visitRevReconcile = await runHourlyAggregation(
        baseEnv,
        scheduledTime,
      );
      expect(visitRevReconcile.status).toBe("success");
      expect(visitRevReconcile.summary?.rollupRowsWritten).toBe(1);
      expect((await runHourlyAggregation(baseEnv, scheduledTime)).status).toBe(
        "skipped",
      );

      // -----------------------------------------------------------------------
      // INTERLEAVING D (Initial range sealing): Pause aggregateSiteHours on an
      // unsealed site (Site B) after snapshot SELECT and before write batch;
      // ingest standalone event via M3EventWriter + Event publish; resume Visit
      // -> range guard rejects stale write, retries, and seals all identities.
      // -----------------------------------------------------------------------
      db.prepare(
        `INSERT INTO visits(
          site_pk, site_id, visit_id, session_id, visitor_id, status,
          started_at, last_activity_at, pathname, hostname, duration_ms
        ) VALUES (2, 'site-race-b', 'v-race-b-1', 'sess-race-b-1', 'vis-race-b-1', 'complete',
          ?, ?, '/b-only', 'raceb.example.test', 3000)`,
      ).run(baseMs + 60_000, baseMs + 120_000);
      db.prepare(
        `INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour)
         VALUES (2, ?)`,
      ).run(baseHour);

      const raceD = createInterceptedEnv(async (attempt) => {
        if (attempt === 1) {
          await ingestStandaloneEvent(
            2,
            "ev-race-b-1",
            baseMs + 240_000,
            "sess-race-b-ev-1",
            "vis-race-b-ev-1",
          );
          expect(
            await driveEventPipelineToPublish(2, scheduledTime + 120_000),
          ).toContain("published");
        }
      });

      const rangeRaceOutcome = await runHourlyAggregation(
        raceD.env,
        scheduledTime,
      );
      expect(rangeRaceOutcome.status).toBe("success");
      expect(rangeRaceOutcome.summary?.rollupRowsWritten).toBe(1);
      expect(raceD.getCounts()).toEqual({ batchCalls: 2, rejectedCalls: 1 });

      const truthB2 = readRawTruth(2);
      expect(truthB2).toEqual({
        views: 1,
        sessions: 2,
        visitors: 2,
        bounces: 1,
      });
      const dashB2 = await queryTeamDashboardForTeam(
        baseEnv,
        "team-race",
        oneHourWindow,
        "hour",
        ["site-race-b"],
      );
      expect(dashB2.source).toBe("rollup");
      expect(dashB2.data.sites[0]!.overview).toMatchObject(truthB2);
      expect(dashB2.data.sites[0]!.overview.bounceRate).toBeCloseTo(1 / 2, 6);
    } finally {
      db.close();
    }
  });
});
