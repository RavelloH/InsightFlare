import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createD1SiteQueryRuntime } from "@/lib/edge/analytics/composition/d1/create-site-runtime";
import {
  createQueryTime,
  prepareScopedQuery,
  siteQueryContext,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import {
  queryOverviewFromD1,
  queryTrendFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/overview";
import {
  queryTeamOverviewFromD1,
  queryTeamScopedCurrentFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/team";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

it("uses the same report-window bounce eligibility in Visit Explore and filtered legacy reports", async () => {
  const db = new DatabaseSync(":memory:");
  const startMs = 3_600_000;
  const endExclusiveMs = startMs + 3_600_000;
  const window = {
    startMs,
    endExclusiveMs,
    timeZone: "UTC",
    nowMs: endExclusiveMs,
  };
  const time = createQueryTime(startMs, endExclusiveMs, "UTC", endExclusiveMs);
  const context = siteQueryContext("site-a", "private-dashboard");
  const filter = parseFilterDsl(
    'page.path eq "/home"',
    analyticsFilterRegistry,
  );
  try {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(`INSERT INTO users(id,email,username,system_role) VALUES ('u','u@example.test','u','user');
      INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('t','Team','team','u');
      INSERT INTO sites(id,team_id,name,domain) VALUES
        ('site-a','t','A','a.example'),('site-b','t','B','b.example');
      INSERT INTO site_identities(site_pk,site_id) VALUES (1,'site-a'),(2,'site-b');`);
    const insert = db.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,duration_ms,device_type,status,last_activity_at,hostname) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,'complete',?7,'fixture.example')",
    );
    for (const [pk, id, session, path, at, device] of [
      [1, "a", "multi", "/home", startMs, "desktop"],
      [1, "b", "multi", "/else", startMs + 100, "mobile"],
      [1, "c", "single", "/home", startMs + 200, "desktop"],
      [1, "d", "single", "/home", endExclusiveMs, "desktop"],
      [1, "blank", " ", "/home", startMs + 250, "desktop"],
      [2, "foreign", "single", "/else", startMs + 300, "desktop"],
    ] as const) {
      insert.run(
        pk,
        pk === 1 ? "site-a" : "site-b",
        id,
        session,
        "visitor",
        path,
        at,
        100,
        device,
      );
    }
    const env = {
      DB: createSqliteD1Database(db),
      MAIN_SECRET: "local-report-bounce-test",
    } as never;
    const prepared = prepareScopedQuery("overview", {
      context,
      time,
      filters: filter,
      scopePreference: "event",
    }).filters!;
    const legacy = await queryOverviewFromD1(env, "site-a", window, prepared);
    expect(legacy).toMatchObject({ views: 3, sessions: 2, bounces: 1 });
    const trend = await queryTrendFromD1(
      env,
      "site-a",
      window,
      "hour",
      prepared,
    );
    expect(trend).toMatchObject([{ views: 3, sessions: 2, bounces: 1 }]);
    const team = prepareScopedQuery("team-dashboard", {
      context: teamQueryContext("t", "private-dashboard", ["site-a", "site-b"]),
      time,
      filters: filter,
      scopePreference: "event",
    }).filters!;
    const teamSummary = await queryTeamOverviewFromD1(
      env,
      ["site-a", "site-b"],
      window,
      undefined,
      team,
    );
    expect(teamSummary.get("site-a")).toMatchObject({
      views: 3,
      sessions: 2,
      bounces: 1,
    });
    const combined = await queryTeamScopedCurrentFromD1(
      env,
      ["site-a", "site-b"],
      window,
      "hour",
      team,
    );
    expect(combined.overview.get("site-a")).toEqual(teamSummary.get("site-a"));
    const runtime = createD1SiteQueryRuntime({ env, siteId: "site-a" });
    const response = await runtime.execute("explore", {
      source: "visit",
      grain: "visit",
      context,
      time,
      filters: filter,
      scopePreference: "event",
      authorizationFingerprint: "report-bounce-fixture",
      dimensions: [
        { id: "device", field: { kind: "visit", field: "deviceType" } },
      ],
      measures: [
        { id: "visits", operation: "metric", metric: "views" },
        { id: "sessions", operation: "metric", metric: "sessions" },
        { id: "bounces", operation: "metric", metric: "bounces" },
        { id: "bounceRate", operation: "metric", metric: "bounceRate" },
      ],
    });
    expect(response).toMatchObject({
      ok: true,
      data: {
        rows: [
          {
            dimensions: { device: { kind: "value", value: "desktop" } },
            measures: { visits: 3, sessions: 2, bounces: 1, bounceRate: 0.5 },
          },
        ],
      },
    });
  } finally {
    db.close();
  }
});
