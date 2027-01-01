import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  buildInsightDays,
  readInsightDays,
  readInsightPerf,
  readInsightSplits,
} from "@/lib/edge/insights/day-store";
import type { Env } from "@/lib/edge/types";
import { insightDayAt, insightDayStartMs } from "@/lib/insights/calendar";

type Binding = string | number | null;
const TIME_ZONE = "Europe/Berlin";
const SITE = "site-1";

let db: DatabaseSync;
let env: Env;
let statements: string[];

beforeEach(() => {
  statements = [];
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync("docs/schema.sql", "utf8"));
  db.exec(`
    PRAGMA foreign_keys = ON;
    INSERT INTO users (id, username, email)
      VALUES ('user-1', 'owner', 'owner@example.test');
    INSERT INTO teams (id, name, slug, owner_user_id)
      VALUES ('team-1', 'Team', 'team', 'user-1');
    INSERT INTO sites (id, team_id, name, domain) VALUES
      ('site-1', 'team-1', 'Site', 'example.com'),
      ('site-2', 'team-1', 'Other', 'other.example');
    INSERT OR IGNORE INTO site_identities (site_pk, site_id)
      VALUES (1, 'site-1'), (2, 'site-2');
  `);
  env = {
    DB: createSqliteD1Database(db, { preparedSql: statements, bindings: [] }),
    MAIN_SECRET: "test-secret",
  } as unknown as Env;
});
afterEach(() => db.close());

const sitePk = (siteId: string) =>
  Number(
    db
      .prepare("SELECT site_pk FROM site_identities WHERE site_id = ?")
      .get(siteId)!.site_pk,
  );

let visits = 0;
function visit(at: string, values: Record<string, Binding> = {}): string {
  const id = `visit-${(visits += 1)}`;
  const startedAt = Date.parse(at);
  const row: Record<string, Binding> = {
    visit_id: id,
    site_id: SITE,
    site_pk: sitePk(String(values.site_id ?? SITE)),
    visitor_id: "visitor-1",
    session_id: `session-${values.visitor_id ?? "visitor-1"}`,
    status: "finalized",
    started_at: startedAt,
    last_activity_at: startedAt,
    duration_ms: 1000,
    pathname: "/",
    hostname: "example.com",
    country: "DE",
    ...values,
  };
  db.prepare(
    `INSERT INTO visits (${Object.keys(row).join(", ")})
     VALUES (${Object.keys(row)
       .map(() => "?")
       .join(", ")})`,
  ).run(...Object.values(row));
  return id;
}

let events = 0;
function event(name: string, at: string, visitId: string | null = null) {
  db.prepare(
    "INSERT OR IGNORE INTO event_names (site_pk, name) VALUES (?, ?)",
  ).run(sitePk(SITE), name);
  db.prepare(
    `INSERT INTO events (site_pk, event_id, event_name_id, occurred_at,
       received_at, source, visit_id, properties_json, node_count, payload_bytes)
     VALUES (?, ?, (SELECT id FROM event_names WHERE site_pk = ? AND name = ?),
       ?, ?, ?, ?, '{}', 1, 2)`,
  ).run(
    sitePk(SITE),
    `event-${(events += 1)}`,
    sitePk(SITE),
    name,
    Date.parse(at),
    Date.parse(at),
    visitId ? "browser" : "server",
    visitId,
  );
}

function goal(id: string, filterDsl: string) {
  db.prepare(
    `INSERT OR REPLACE INTO analysis_definitions
       (id, site_id, kind, name, config_json, config_version)
     VALUES (?, ?, 'goal', ?, ?, 1)`,
  ).run(id, SITE, id, JSON.stringify({ filterDslVersion: 1, filterDsl }));
}

const dayOf = (date: string) => Date.parse(date) / 86_400_000;
async function count(first: string, last = first, timeZone = TIME_ZONE) {
  const range = {
    siteId: SITE,
    timeZone,
    firstDay: dayOf(first),
    lastDay: dayOf(last),
  };
  await buildInsightDays(env, range);
  return readInsightDays(env, range);
}

describe("insight days", () => {
  it("knows the calendar days of a time zone", () => {
    const day = dayOf("2026-03-29");
    // Berlin skips an hour on this day and repeats one on October 25.
    const hours = (value: number) =>
      (insightDayStartMs(value + 1, TIME_ZONE) -
        insightDayStartMs(value, TIME_ZONE)) /
      3_600_000;
    expect(hours(day)).toBe(23);
    expect(hours(dayOf("2026-10-25"))).toBe(25);
    for (const value of [day, day + 1, dayOf("2026-10-25"), 0]) {
      expect(insightDayAt(insightDayStartMs(value, TIME_ZONE), TIME_ZONE)).toBe(
        value,
      );
      expect(
        insightDayAt(insightDayStartMs(value + 1, TIME_ZONE) - 1, TIME_ZONE),
      ).toBe(value);
    }
  });

  it("counts visits and events on the day of the site", async () => {
    // 23:30 UTC on the 9th is already the 10th in Berlin.
    const first = visit("2026-12-09T23:30:00Z", {
      referrer_host: "news.example",
      utm_campaign: "launch",
      browser: "Chrome",
      os: "Linux",
      timezone: "Europe/Berlin",
    });
    visit("2026-12-10T10:00:00Z", {
      pathname: "/docs",
      referrer_host: "example.com",
      duration_ms: 4000,
    });
    visit("2026-12-10T11:00:00Z", {
      visitor_id: "visitor-2",
      country: "",
      duration_ms: null,
    });
    visit("2026-12-10T23:30:00Z", { visitor_id: "visitor-3" });
    visit("2026-12-10T12:00:00Z", {
      site_id: "site-2",
      visitor_id: "visitor-4",
    });
    event("signup", "2026-12-10T10:00:00Z", first);
    event("signup", "2026-12-10T10:01:00Z");
    event("signup", "2026-12-10T23:30:00Z");

    const [counted, next, ...others] = await count("2026-12-10", "2026-12-11");
    expect(others).toEqual([]);
    const { windows, ...day } = counted!;
    expect(windows).toMatchObject({
      first: Date.parse("2026-12-09T23:30:00Z"),
      last: Date.parse("2026-12-10T11:00:00Z"),
      gap: 10.5 * 3_600_000,
    });
    // The hour up to 01:00, and none in the first half hour.
    expect(windows!.one.slice(0, 4)).toEqual([0, 1, 1, 0]);
    // The evening of the day before is a part of the first 3 hours.
    expect(next!.windows!.three.slice(0, 2)).toEqual([0, 1]);
    expect(day).toEqual({
      day: dayOf("2026-12-10"),
      visitors: 2,
      visits: 3,
      sessions: 2,
      ai: 0,
      bounces: 1,
      durationMs: 5000,
      counts: {
        // The own host is not a source.
        source: { "news.example": 1, "": 1 },
        page: { "/": 2, "/docs": 1 },
        country: { DE: 1, "": 1 },
        campaign: { launch: 1 },
        event: { signup: 2 },
      },
      clients: {
        '["","","",""]': 1,
        '["","","DE",""]': 1,
        '["Chrome","Linux","DE","Europe/Berlin"]': 1,
      },
      goals: {},
      // Two pages of one visit.
      engaged: { "news.example": 1 },
      landed: { "news.example": [1, 1] },
      revenue: {},
    });
    expect(next).toMatchObject({
      visitors: 1,
      counts: { event: { signup: 1 } },
    });
  });

  it("counts the visits that did more than arrive from elsewhere", async () => {
    const from = (
      visitor: string,
      referrer: string,
      values: Record<string, string | number> = {},
    ) =>
      visit("2026-12-10T10:00:00Z", {
        visitor_id: visitor,
        referrer_host: referrer,
        ...values,
      });
    from("a", "news.example");
    from("b", "news.example", { duration_ms: 10_000 });
    from("c", "");
    from("d", "www.example.com", { duration_ms: 20_000 });
    from("e", "shop.example.com", { duration_ms: 20_000 });
    from("f", "checkout.stripe.com", { duration_ms: 20_000 });
    from("g", "localhost", { duration_ms: 20_000 });

    const [day] = await count("2026-12-10");
    expect(day!.engaged).toEqual({ "news.example": 1 });
    expect(day!.landed).toEqual({ "news.example": [2, 1] });
  });

  it("keeps which visitors had both names, by what brought them", async () => {
    visit("2026-12-10T10:00:00Z", {
      referrer_host: "news.example",
      utm_campaign: "launch",
    });
    // A later page view of the session has the own host as its referrer.
    visit("2026-12-10T10:01:00Z", {
      referrer_host: "example.com",
      pathname: "/docs",
    });
    visit("2026-12-10T11:00:00Z", { visitor_id: "visitor-2" });

    const [day] = await count("2026-12-10");
    expect(day!.splits).toBeUndefined();
    const splits = await readInsightSplits(
      env,
      { siteId: SITE, timeZone: TIME_ZONE },
      [dayOf("2026-12-10")],
    );
    expect(splits.get(dayOf("2026-12-10"))).toMatchObject({
      "visitors>source": { "": { "news.example": 1, "": 1 } },
      "source>page": {
        "news.example": { "/": 1, "/docs": 1 },
        "": { "/": 1 },
      },
      "page>source": {
        "/": { "news.example": 1, "": 1 },
        "/docs": { "news.example": 1 },
      },
      "campaign>source": { launch: { "news.example": 1 } },
    });
  });

  it("keeps how fast pages were apart from the counts", async () => {
    visit("2026-12-10T10:00:00Z", {
      perf_lcp_ms: 2000,
      device_type: "mobile",
    });
    visit("2026-12-10T11:00:00Z", { visitor_id: "visitor-2" });

    const [day] = await count("2026-12-10");
    expect(day!.perf).toBeUndefined();
    const range = {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: dayOf("2026-12-10"),
      lastDay: dayOf("2026-12-10"),
    };
    const perf = await readInsightPerf(env, range);
    const scopes = perf.get(dayOf("2026-12-10"))!;
    expect(Object.keys(scopes)).toEqual(["", "/"]);
    expect(scopes[""]!.visitors).toBe(1);
    expect(Object.keys(scopes[""]!.cells)).toEqual(['["DE","","mobile"]']);
  });

  it("leaves out the machines of developers", async () => {
    const hosts = [
      "localhost",
      "127.0.0.1",
      "[::1]",
      "192.168.1.20",
      "172.16.0.5",
      "172.31.255.1",
      'odd"name.local',
      "10.0.0.5",
      "nas.local",
      "app.localhost",
    ];
    hosts.forEach((hostname, index) =>
      event(
        "click",
        "2026-12-10T10:00:00Z",
        visit("2026-12-10T10:00:00Z", {
          hostname,
          visitor_id: `developer-${index}`,
        }),
      ),
    );
    const publicHosts = [
      "10.example",
      "10.1.example.com",
      "192.168.example.com",
      "172.32.0.1",
      "172.15.0.1",
    ];
    publicHosts.forEach((hostname, index) =>
      event(
        "click",
        "2026-12-10T10:00:00Z",
        visit("2026-12-10T10:00:00Z", {
          hostname,
          visitor_id: `visitor-${index}`,
        }),
      ),
    );
    event("paid", "2026-12-10T10:00:00Z");
    goal("clicked", 'event.name eq "click"');
    goal("paid", 'event.name eq "paid"');

    const [day] = await count("2026-12-10");
    expect(day).toMatchObject({
      visitors: 5,
      counts: { event: { click: 5, paid: 1 } },
      goals: { clicked: { visitors: 5, converted: 5 }, paid: { converted: 0 } },
    });
  });

  it("reads a busy day in parts without losing or repeating a visit", async () => {
    // All at the same time, so the time alone cannot tell where to go on.
    db.exec("BEGIN");
    for (let index = 0; index < 10_001; index += 1)
      visit("2026-12-10T10:00:00Z", { visitor_id: `visitor-${index}` });
    db.exec("COMMIT");
    statements.length = 0;
    const [day] = await count("2026-12-10");
    expect(day).toMatchObject({ visits: 10_001, visitors: 10_001 });
    expect(
      statements.filter((sql) => sql.includes("ORDER BY started_at, rowid")),
    ).toHaveLength(3);
  });

  it("counts many goals in few statements", async () => {
    const id = visit("2026-12-10T10:00:00Z");
    visit("2026-12-10T10:00:00Z", { visitor_id: "visitor-2" });
    event("event_3", "2026-12-10T10:00:00Z", id);
    for (let index = 0; index < 15; index += 1)
      goal(`goal-${index}`, `event.name eq "event_${index}"`);
    goal("docs", 'page.path eq "/"');

    const [day] = await count("2026-12-10");
    expect(Object.keys(day!.goals)).toHaveLength(16);
    expect(day!.goals["goal-3"]).toMatchObject({ visitors: 2, converted: 1 });
    expect(day!.goals["goal-4"]).toMatchObject({ visitors: 2, converted: 0 });
    expect(day!.goals.docs).toMatchObject({ visitors: 2, converted: 2 });
    expect(
      statements.filter((sql) => sql.includes("goal_identities")).length,
    ).toBe(1);
  });

  it("leaves out goals that mean something else now", async () => {
    visit("2026-12-10T10:00:00Z");
    goal("goal-1", 'page.path eq "/"');
    goal("goal-2", 'page.path eq "/"');
    const range = {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: dayOf("2026-12-10"),
      lastDay: dayOf("2026-12-10"),
    };
    await buildInsightDays(env, range);
    goal("goal-1", 'page.path eq "/docs"');
    const [day] = await readInsightDays(env, range);
    expect(Object.keys(day!.goals)).toEqual(["goal-2"]);
  });

  it("replaces a day, and ignores days of another time zone or version", async () => {
    visit("2026-12-10T10:00:00Z");
    expect(await count("2026-12-10")).toMatchObject([{ visitors: 1 }]);
    visit("2026-12-10T10:00:00Z", { visitor_id: "visitor-2" });
    expect(await count("2026-12-10")).toMatchObject([{ visitors: 2 }]);

    const range = {
      siteId: SITE,
      firstDay: dayOf("2026-12-10"),
      lastDay: dayOf("2026-12-10"),
    };
    expect(await readInsightDays(env, { ...range, timeZone: "UTC" })).toEqual(
      [],
    );
    db.exec("UPDATE site_insight_days SET schema_version = 0");
    expect(
      await readInsightDays(env, { ...range, timeZone: TIME_ZONE }),
    ).toEqual([]);
  });

  it("leaves out an ordinary event with the name of a built-in one", async () => {
    // Sites could record an ordinary "@purchase" before it was built in.
    event("@purchase", "2026-12-10T10:00:00Z");
    event("@purchase", "2026-12-10T10:00:00Z");
    db.prepare(
      `INSERT INTO events (site_pk, event_id, event_name_id, occurred_at,
         received_at, source, properties_json, node_count, payload_bytes)
       VALUES (?, 'purchase', -1, ?, 1, 'server', ?, 4, 60)`,
    ).run(
      sitePk(SITE),
      Date.parse("2026-12-10T10:00:00Z"),
      JSON.stringify({ orderId: "o", amountMinor: 1, currency: "EUR" }),
    );
    const [day] = await count("2026-12-10");
    expect(day!.counts.event).toEqual({ "@purchase": 1 });
  });

  it("adds up the orders of a day by currency", async () => {
    const order = (
      id: string,
      name: number,
      at: string,
      amountMinor: number,
      currency: string,
    ) =>
      db
        .prepare(
          `INSERT INTO events (site_pk, event_id, event_name_id, occurred_at,
             received_at, source, properties_json, node_count, payload_bytes)
           VALUES (?, ?, ?, ?, 1, 'server', ?, 4, 60)`,
        )
        .run(
          sitePk(SITE),
          id,
          name,
          Date.parse(at),
          JSON.stringify({ refundId: id, orderId: id, amountMinor, currency }),
        );
    order("a", -1, "2026-12-10T10:00:00Z", 1500, "EUR");
    order("b", -1, "2026-12-10T11:00:00Z", 500, "EUR");
    order("c", -1, "2026-12-10T11:00:00Z", 900, "JPY");
    // Refunds are not taken from what was earned.
    order("d", -2, "2026-12-10T12:00:00Z", 500, "EUR");
    order("e", -1, "2026-12-11T12:00:00Z", 100, "EUR");

    const [day] = await count("2026-12-10");
    expect(day!.revenue).toEqual({ EUR: [2, 2000], JPY: [1, 900] });
  });

  it("counts the visitors that AI assistants brought", async () => {
    const at = "2026-12-10T10:00:00Z";
    // By the tag alone, and the next page of that session.
    visit(at, { utm_source: "chatgpt.com" });
    visit("2026-12-10T10:01:00Z", { referrer_host: "example.com" });
    visit(at, { visitor_id: "visitor-2", referrer_host: "claude.ai" });
    // An ad on an AI assistant is paid, not brought by it.
    visit(at, {
      visitor_id: "visitor-3",
      utm_source: "chatgpt.com",
      utm_medium: "cpc",
    });
    visit(at, {
      visitor_id: "visitor-4",
      referrer_host: "perplexity.ai",
      query_string: "?gclid=1",
    });
    visit(at, { visitor_id: "visitor-5" });

    const [day] = await count("2026-12-10");
    expect(day!.ai).toBe(2);
  });

  it("refuses ranges that are empty or too long", async () => {
    await expect(count("2026-12-10", "2026-12-09")).rejects.toThrow(RangeError);
    await expect(count("2026-12-01", "2026-12-08")).rejects.toThrow(RangeError);
  });

  it("removes the days together with the site", async () => {
    await count("2026-12-10");
    db.exec("DELETE FROM sites WHERE id = 'site-1'");
    expect(
      db.prepare("SELECT COUNT(*) AS days FROM site_insight_days").get(),
    ).toMatchObject({ days: 0 });
  });
});
