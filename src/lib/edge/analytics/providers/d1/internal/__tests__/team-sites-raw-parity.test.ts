// @vitest-environment node
import { DatabaseSync } from "node:sqlite";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { createD1SiteQueryRuntime } from "@/lib/edge/analytics/composition/d1/create-site-runtime";
import { createD1TeamQueryRuntime } from "@/lib/edge/analytics/composition/d1/create-team-runtime";
import {
  createQueryTime,
  prepareScopedQuery,
  siteQueryContext,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import type { EventExploreQuery } from "@/lib/edge/analytics/contract/operations/events";
import type {
  ExploreRow,
  VisitExploreQuery,
} from "@/lib/edge/analytics/contract/operations/explore";
import { VISIT_SOURCE_COLUMNS } from "@/lib/edge/analytics/providers/d1/internal/core-sources";
import { queryAuthorizedEventExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-explore";
import {
  queryLatestSiteActivity,
  queryOverviewFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/overview";
import {
  queryTeamDimensionFromD1,
  queryTeamLatestActivityFromD1,
  queryTeamOverviewFromD1,
  queryTeamSitesPageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/team";
import { queryAuthorizedVisitExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/visit-explore";
import { readTeamBreakdown } from "@/lib/edge/analytics/providers/d1/operations/team-breakdown";
import type { Env } from "@/lib/edge/types";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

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
          { path: "measures.0", code: "unsupported_cross_site_visit_measure" },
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
      [47, [51, 98]],
      [48, [52, 100]],
      [49, [52, 100, 5, 6]],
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
          measures: [{ id: "n", operation: "count", entity: "session" }],
        }),
        {},
      ),
    ).rejects.toMatchObject({
      domainError: {
        kind: "invalid-input",
        issues: [
          { path: "measures.0", code: "unsupported_cross_site_event_measure" },
        ],
      },
    });
    await expect(
      queryAuthorizedEventExploreFromD1(
        f.env,
        teamEvent(only, {
          dimensions: [
            {
              id: "field",
              field: { kind: "property", path: "/note", valueType: "string" },
            },
          ],
        }),
        {},
      ),
    ).rejects.toMatchObject({
      domainError: {
        kind: "invalid-input",
        issues: [
          {
            path: "dimensions.0.field",
            code: "unsupported_cross_site_event_dimension",
          },
        ],
      },
    });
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
        `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<10000)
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
