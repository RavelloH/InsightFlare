// @vitest-environment node
import { DatabaseSync } from "node:sqlite";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { createD1SiteQueryRuntime } from "@/lib/edge/analytics/composition/d1/create-site-runtime";
import {
  createQueryTime,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import { VISIT_SOURCE_COLUMNS } from "@/lib/edge/analytics/providers/d1/internal/core-sources";
import {
  queryLatestSiteActivity,
  queryOverviewFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/overview";
import {
  queryTeamDimensionFromD1,
  queryTeamLatestActivityFromD1,
  queryTeamOverviewFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/team";
import { readTeamBreakdown } from "@/lib/edge/analytics/providers/d1/operations/team-breakdown";
import type { Env } from "@/lib/edge/types";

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
    env: { DB: createSqliteD1Database(db, trace) } as Env,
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
