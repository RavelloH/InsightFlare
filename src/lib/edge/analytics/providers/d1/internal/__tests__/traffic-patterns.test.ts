import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import {
  createQueryTime,
  prepareScopedQuery,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import { queryTrafficPatternsFromD1 } from "@/lib/edge/analytics/providers/d1/internal/traffic-patterns";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

const HOUR = 3_600_000;
const day = Date.UTC(2026, 2, 2);
const window = {
  startMs: day,
  endExclusiveMs: day + 24 * HOUR,
  timeZone: "UTC",
  nowMs: day + 24 * HOUR,
};
const hourOf = (at: number) => Math.floor(at / HOUR);

async function read(
  basis: "report" | "visitor",
  timeZone = "UTC",
  filters = parseFilterDsl("", analyticsFilterRegistry),
  lateEvent = false,
  plan?: string[],
) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync("docs/schema.sql", "utf8"));
    db.exec(`INSERT INTO users(id,email,username,system_role) VALUES ('u','u@example.test','u','user');
      INSERT INTO teams(id,name,slug,owner_user_id) VALUES ('t','Team','team','u');
      INSERT INTO sites(id,team_id,name,domain) VALUES
        ('site-a','t','A','a.example'),('site-b','t','B','b.example');
      INSERT INTO site_identities(site_pk,site_id) VALUES (1,'site-a'),(2,'site-b');`);
    const insert = db.prepare(
      "INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,timezone,status,last_activity_at,hostname) VALUES(?1,?2,?3,?4,'v',?5,?6,?7,'complete',?6,'fixture.example')",
    );
    for (const [pk, id, session, path, at, zone] of [
      // One session over two hours is counted where it began.
      [1, "a", "s1", "/home", day + HOUR, "Asia/Kolkata"],
      [1, "b", "s1", "/next", day + 2 * HOUR, "Asia/Kolkata"],
      [1, "c", "s2", "/home", day + 2 * HOUR, "America/New_York"],
      [1, "d", "s3", "/home", day + 3 * HOUR, ""],
      [1, "e", "s4", "/home", day + 3 * HOUR, "Not/AZone"],
      [1, "late", "s5", "/home", day + 24 * HOUR, "UTC"],
      [2, "other", "s6", "/home", day + HOUR, "UTC"],
    ] as const) {
      insert.run(
        pk,
        pk === 1 ? "site-a" : "site-b",
        id,
        session,
        path,
        at,
        zone,
      );
    }
    // An event inside the period, of a visit that began before it.
    if (lateEvent) {
      insert.run(1, "site-a", "early", "s7", "/home", day - HOUR, "Asia/Tokyo");
      db.exec(`INSERT INTO event_names(id, site_pk, name) VALUES (7, 1, 'signup');
      INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at,
        source, visit_id, node_count, payload_bytes)
      VALUES (1, 'e1', 7, ${day + 5 * HOUR}, ${day + 5 * HOUR}, 'server', 'early', 4, 40);`);
    }
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const env = {
      DB: createSqliteD1Database(db, trace),
      MAIN_SECRET: "local-traffic-patterns-test",
    } as never;
    const prepared = prepareScopedQuery("traffic-patterns", {
      context: siteQueryContext("site-a", "private-dashboard"),
      time: createQueryTime(day, day + 24 * HOUR, "UTC", day + 24 * HOUR),
      filters,
    }).filters!;
    const report = await queryTrafficPatternsFromD1(
      env,
      "site-a",
      window,
      prepared,
      basis,
      timeZone,
    );
    plan?.push(
      ...db
        .prepare(`EXPLAIN QUERY PLAN ${trace.preparedSql.at(-1)!}`)
        .all(...trace.bindings.at(-1)!)
        .map((row) => String(row.detail)),
    );
    return report;
  } finally {
    db.close();
  }
}

describe("traffic patterns from D1", () => {
  it("counts views and sessions by reporting hour", async () => {
    await expect(read("report")).resolves.toEqual({
      basis: "report",
      cells: [
        [hourOf(day) + 1, 1, 1],
        [hourOf(day) + 2, 2, 1],
        [hourOf(day) + 3, 2, 2],
      ],
      unplaced: { views: 0, sessions: 0 },
    });
  });

  it("moves hours into a half-hour reporting zone", async () => {
    const report = await read("report", "Asia/Kolkata");
    // 01:00 UTC is 06:30 there.
    expect(report.cells.map(([hour]) => hour - hourOf(day))).toEqual([6, 7, 8]);
  });

  it("places visits by the visitor's clock and counts the rest apart", async () => {
    await expect(read("visitor")).resolves.toEqual({
      basis: "visitor",
      cells: [
        // New York, the day before.
        [hourOf(day) - 3, 1, 1],
        [hourOf(day) + 6, 1, 1],
        [hourOf(day) + 7, 1, 0],
      ],
      unplaced: { views: 2, sessions: 2 },
    });
  });

  it("finds the offset of a visit without comparing it with every zone", async () => {
    const plan: string[] = [];
    await read("visitor", "UTC", undefined, false, plan);
    const offsets = plan.filter((step) => /^(SCAN|SEARCH) offsets/.test(step));
    expect(offsets).toEqual([
      expect.stringMatching(/^SEARCH offsets USING AUTOMATIC .*\(zone=\?\)/),
    ]);
  });

  it("places a session known only by an event on either clock", async () => {
    const filters = parseFilterDsl(
      'event.name eq "signup"',
      analyticsFilterRegistry,
    );
    await expect(read("report", "UTC", filters, true)).resolves.toMatchObject({
      cells: [[hourOf(day) + 5, 0, 1]],
    });
    await expect(read("visitor", "UTC", filters, true)).resolves.toMatchObject({
      // Tokyo is nine hours ahead.
      cells: [[hourOf(day) + 14, 0, 1]],
      unplaced: { views: 0, sessions: 0 },
    });
  });

  it("applies the dashboard filters", async () => {
    const report = await read(
      "report",
      "UTC",
      parseFilterDsl('page.path eq "/next"', analyticsFilterRegistry),
    );
    const views = report.cells.reduce((sum, cell) => sum + cell[1], 0);
    // As on the overview, only the matching view and not its whole session.
    expect(views).toBe(1);
  });
});
