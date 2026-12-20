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
import type {
  ExploreRow,
  VisitExploreQuery,
} from "@/lib/edge/analytics/contract/operations/explore";
import { VISIT_SOURCE_COLUMNS } from "@/lib/edge/analytics/providers/d1/internal/core-sources";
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

function crossSiteFixture() {
  const db = createMigratedDatabase();
  const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
  const ids = Array.from({ length: 99 }, (_, i) => `site-${i + 1}`);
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
    const unsupported = await runtime.execute("explore", {
      context: input.context,
      time: input.time,
      source: "event",
      grain: "event",
      measures: [{ id: "events", operation: "count", entity: "event" }],
      dimensions: [],
    });
    expect(unsupported).toMatchObject({
      ok: false,
      error: { kind: "unsupported-operation", operation: "explore" },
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
          measures: [{ id: "pv", operation: "metric", metric: "sessions" }],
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
