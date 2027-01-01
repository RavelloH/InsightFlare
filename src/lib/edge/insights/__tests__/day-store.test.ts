import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  buildInsightDays,
  countDayBySqlBatch,
  findMissingInsightDays,
  insightDayChunkSize,
  readInsightDays,
  readInsightPerf,
  readInsightSplits,
} from "@/lib/edge/insights/day-store";
import {
  createSubrequestBudget,
  withSubrequestBudget,
} from "@/lib/edge/scheduled-tasks/subrequest-budget";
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

  it("sizes day chunks dynamically and completes a 92-day backfill under a 50-subrequest D1 limit", async () => {
    expect(insightDayChunkSize(undefined, false)).toBe(7);
    expect(insightDayChunkSize(28, false)).toBe(7);
    expect(insightDayChunkSize(12, false)).toBe(5);
    expect(insightDayChunkSize(4, false)).toBe(1);
    expect(insightDayChunkSize(3, false)).toBe(0);
    expect(insightDayChunkSize(5, true)).toBe(1);
    expect(insightDayChunkSize(4, true)).toBe(0);

    const lastDay = dayOf("2026-12-10");
    const firstDay = lastDay - 91;
    for (let day = firstDay; day <= lastDay; day += 1) {
      const iso = new Date(day * 86_400_000 + 11 * 3_600_000).toISOString();
      visit(iso, { visitor_id: `visitor-${day}` });
    }

    const createCountingD1 = (limit: number) => {
      const base = createSqliteD1Database(db);
      let subrequests = 0;
      const bump = () => {
        subrequests += 1;
        if (subrequests > limit) {
          throw new Error(`Too many subrequests (${subrequests} > ${limit})`);
        }
      };
      const rawMap = new WeakMap<object, D1PreparedStatement>();
      const wrapWithRaw = (stmt: D1PreparedStatement): D1PreparedStatement => {
        const proxy = new Proxy(stmt, {
          get(target, prop, receiver) {
            if (prop === "bind") {
              return (...args: unknown[]) => wrapWithRaw(target.bind(...args));
            }
            if (
              prop === "all" ||
              prop === "first" ||
              prop === "run" ||
              prop === "raw"
            ) {
              return (...args: unknown[]) => {
                bump();
                return (
                  target[prop] as (...values: unknown[]) => Promise<unknown>
                )(...args);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        rawMap.set(proxy, stmt);
        return proxy;
      };
      const d1 = {
        prepare(sql: string) {
          return wrapWithRaw(base.prepare(sql));
        },
        batch(batchStatements: D1PreparedStatement[]) {
          bump();
          return base.batch(
            batchStatements.map((item) => rawMap.get(item) ?? item),
          );
        },
      } as unknown as D1Database;
      return {
        d1,
        count: () => subrequests,
        reset: () => {
          subrequests = 0;
        },
      };
    };

    const runBackfill = async (withGoal: boolean) => {
      if (withGoal) {
        goal("goal-home", 'page.path eq "/"');
        db.exec("DELETE FROM site_insight_days");
      }
      const counter = createCountingD1(50);
      let invocations = 0;
      const perInvocation: number[] = [];
      for (;;) {
        invocations += 1;
        expect(invocations).toBeLessThanOrEqual(25);
        counter.reset();
        const budget = createSubrequestBudget(50, 10);
        const trackedEnv = withSubrequestBudget(
          { DB: counter.d1, MAIN_SECRET: "test-secret" } as unknown as Env,
          budget,
        );
        const { missing, hasGoals } = await findMissingInsightDays(trackedEnv, {
          siteId: SITE,
          timeZone: TIME_ZONE,
          firstDay,
          lastDay,
        });
        expect(hasGoals).toBe(withGoal);
        if (missing.length === 0) break;
        let index = 0;
        while (index < missing.length) {
          const maxDays = insightDayChunkSize(budget.remaining(), hasGoals);
          if (maxDays < 1) break;
          const start = missing[index]!;
          let end = start;
          let length = 1;
          while (
            index + length < missing.length &&
            length < maxDays &&
            missing[index + length] === end + 1
          ) {
            end += 1;
            length += 1;
          }
          await buildInsightDays(trackedEnv, {
            siteId: SITE,
            timeZone: TIME_ZONE,
            firstDay: start,
            lastDay: end,
          });
          index += length;
        }
        perInvocation.push(counter.count());
        expect(counter.count()).toBeLessThanOrEqual(40);
      }
      expect(perInvocation.length).toBeGreaterThan(1);
      const stored = await readInsightDays(env, {
        siteId: SITE,
        timeZone: TIME_ZONE,
        firstDay,
        lastDay,
      });
      expect(stored).toHaveLength(92);
    };

    await runBackfill(false);
    await runBackfill(true);
  });

  it("accounts for recursive goal-summary splits and flushes completed days within budget", async () => {
    expect(insightDayChunkSize(20, true, 4)).toBe(3);
    expect(insightDayChunkSize(10, true, 6)).toBe(1);
    expect(insightDayChunkSize(9, true, 6)).toBe(0);

    const lastDay = dayOf("2026-12-10");
    const firstDay = lastDay - 5;
    for (let day = firstDay; day <= lastDay; day += 1) {
      const iso = new Date(day * 86_400_000 + 11 * 3_600_000).toISOString();
      const visitId = visit(iso, {
        visitor_id: `visitor-${day}`,
        pathname: `/p-${day - firstDay}-0`,
      });
      event(`ev_${day - firstDay}`, iso, visitId);
    }

    // Create 16 complex goals with enough non-collapsible bound parameters (>100
    // combined) to force queryGoalSummariesFromD1 to recursively split per day.
    for (let g = 0; g < 16; g += 1) {
      const clauses = Array.from(
        { length: 16 },
        (_, k) => `event.payload("/p_${k}") eq "v_${g}_${k}"`,
      ).join(" OR ");
      goal(`complex-${g}`, `event.name eq "ev_${g}" AND (${clauses})`);
    }

    const { missing, hasGoals, goalCallsPerDay } = await findMissingInsightDays(
      env,
      {
        siteId: SITE,
        timeZone: TIME_ZONE,
        firstDay,
        lastDay,
      },
    );
    expect(missing).toHaveLength(6);
    expect(hasGoals).toBe(true);
    expect(goalCallsPerDay).toBeGreaterThan(1);

    const budget = createSubrequestBudget(50, 10);
    const trackedEnv = withSubrequestBudget(env, budget);
    let progress = { builtDays: 0, stopped: false, observedPerDay: 0 };
    await buildInsightDays(
      trackedEnv,
      {
        siteId: SITE,
        timeZone: TIME_ZONE,
        firstDay,
        lastDay,
      },
      {
        subrequestBudget: budget,
        shouldStop: () => (budget.exhausted() ? "subrequest_limit" : null),
        estimatedPerDay: 2 + goalCallsPerDay,
        onProgress: (info) => {
          progress = info;
        },
      },
    );

    expect(progress.builtDays).toBeGreaterThan(0);
    expect(progress.builtDays).toBeLessThan(6);
    expect(progress.stopped).toBe(true);
    expect(progress.observedPerDay).toBeGreaterThanOrEqual(2 + goalCallsPerDay);
    expect(budget.used()).toBeLessThanOrEqual(45);

    const stored = await readInsightDays(env, {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay,
      lastDay,
    });
    expect(stored).toHaveLength(progress.builtDays);
  });

  it("matches JS visit pagination exactly in countDayBySqlBatch", async () => {
    const first = visit("2026-12-09T23:30:00Z", {
      referrer_host: "news.example",
      utm_campaign: "launch",
      browser: "Chrome",
      os: "Linux",
      timezone: "Europe/Berlin",
    });
    visit("2026-12-09T21:15:00Z", {
      visitor_id: "visitor-lookback",
      pathname: "/prev",
    });
    visit("2026-12-10T10:00:00Z", {
      pathname: "/docs",
      referrer_host: "example.com",
      duration_ms: 4000,
    });
    visit("2026-12-10T11:00:00Z", {
      visitor_id: "visitor-2",
      country: "",
      hostname: "",
      duration_ms: null,
    });
    visit("2026-12-10T11:30:00Z", {
      visitor_id: "visitor-engaged-external",
      referrer_host: "blog.example",
      duration_ms: 15_000,
      browser: "Chrome",
      device_type: "desktop",
      perf_lcp_ms: 2100,
      perf_inp_ms: 120,
      perf_ttfb_ms: 300,
      perf_cls: 0.04,
    });
    visit("2026-12-10T11:32:00Z", {
      visitor_id: "visitor-bounced-external",
      referrer_host: "blog.example",
      duration_ms: 2000,
      browser: "Safari",
      device_type: "mobile",
      perf_lcp_ms: 3200,
      perf_cls: 0,
    });
    visit("2026-12-10T11:35:00Z", {
      visitor_id: "visitor-engaged-payment",
      referrer_host: "checkout.stripe.com",
      duration_ms: 20_000,
    });
    visit("2026-12-10T11:40:00Z", {
      visitor_id: "visitor-engaged-subdomain",
      referrer_host: "shop.example.com",
      duration_ms: 20_000,
    });
    visit("2026-12-09T23:45:00Z", {
      visitor_id: "visitor-ai-lookback",
      session_id: "session-ai-lookback",
      utm_source: "chatgpt.com",
    });
    visit("2026-12-10T00:15:00Z", {
      visitor_id: "visitor-ai-lookback",
      session_id: "session-ai-lookback",
      referrer_host: "example.com",
    });
    visit("2026-12-10T11:45:00Z", {
      visitor_id: "visitor-ai-ref",
      referrer_host: "claude.ai",
    });
    visit("2026-12-10T11:50:00Z", {
      visitor_id: "visitor-ai-paid",
      utm_source: "chatgpt.com",
      utm_medium: "cpc",
    });
    visit("2026-12-10T12:00:00Z", {
      hostname: "localhost",
      visitor_id: "dev-1",
    });
    event("signup", "2026-12-10T10:00:00Z", first);
    event("signup", "2026-12-10T10:01:00Z");
    db.prepare(
      `INSERT INTO events (site_pk, event_id, event_name_id, occurred_at,
         received_at, source, properties_json, node_count, payload_bytes)
       VALUES (?, ?, -1, ?, 1, 'server', ?, 4, 60)`,
    ).run(
      sitePk(SITE),
      "order-sql-parity-1",
      Date.parse("2026-12-10T10:30:00Z"),
      JSON.stringify({
        orderId: "order-sql-parity-1",
        amountMinor: 2500,
        currency: "USD",
      }),
    );

    const day = dayOf("2026-12-10");
    await buildInsightDays(env, {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: day,
      lastDay: day,
    });
    const [fromJs] = await readInsightDays(env, {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: day,
      lastDay: day,
    });
    const jsSplits = await readInsightSplits(
      env,
      { siteId: SITE, timeZone: TIME_ZONE },
      [day],
    );
    const jsPerf = await readInsightPerf(env, {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: day,
      lastDay: day,
    });
    const fromSql = await countDayBySqlBatch(env, SITE, TIME_ZONE, day);

    expect(fromSql.localHosts).toEqual(["localhost"]);
    expect(fromJs!.ai).toBe(2);
    expect(fromJs!.revenue).toEqual({ USD: [1, 2500] });
    expect(fromSql.summary).toEqual({
      visitors: fromJs!.visitors,
      visits: fromJs!.visits,
      sessions: fromJs!.sessions,
      ai: fromJs!.ai,
      bounces: fromJs!.bounces,
      durationMs: fromJs!.durationMs,
      counts: fromJs!.counts,
      clients: fromJs!.clients,
      windows: fromJs!.windows,
      engaged: fromJs!.engaged,
      landed: fromJs!.landed,
      splits: jsSplits.get(day),
      perf: jsPerf.get(day),
      revenue: fromJs!.revenue,
    });
  });

  it("bounds intra-day visit pagination on a 250,000-visit day within 50/14 budget and flushes completed days", async () => {
    const day1 = dayOf("2026-12-10");
    const day2 = dayOf("2026-12-11");
    visit("2026-12-10T10:00:00Z", { visitor_id: "v-day1" });
    visit("2026-12-11T10:00:00Z", { visitor_id: "v-day2" });

    const baseDb = createSqliteD1Database(db);
    let visitPageCalls = 0;
    const makePaginatedEnv = (heavyDay: number, fullPages: number): Env => {
      const heavyStart = insightDayStartMs(heavyDay, TIME_ZONE);
      const heavyEnd = insightDayStartMs(heavyDay + 1, TIME_ZONE);
      let heavyPagesServed = 0;
      const wrappedDb = {
        prepare(sql: string) {
          const stmt = baseDb.prepare(sql);
          if (!sql.includes("ORDER BY started_at, rowid LIMIT 5000")) {
            return stmt;
          }
          const wrap = (
            target: D1PreparedStatement,
            bound: unknown[],
          ): D1PreparedStatement =>
            ({
              bind: (...values: unknown[]) =>
                wrap(target.bind(...values), values),
              all: async () => {
                visitPageCalls += 1;
                const endBound = Number(bound[3] ?? 0);
                if (endBound === heavyEnd && heavyPagesServed < fullPages) {
                  heavyPagesServed += 1;
                  const at = heavyStart + heavyPagesServed * 1000;
                  const pageRows = Array.from({ length: 5000 }, (_, i) => ({
                    at,
                    id: heavyPagesServed * 5000 + i + 1,
                    visitor: `v-${i % 10}`,
                    session: `s-${i % 10}`,
                    durationMs: 100,
                    host: "example.com",
                    page: "/",
                    referrer: "",
                    country: "DE",
                    campaign: "",
                    browser: "Chrome",
                    os: "Linux",
                    timeZone: TIME_ZONE,
                    device: "",
                    lcp: null,
                    inp: null,
                    ttfb: null,
                    cls: null,
                  }));
                  return {
                    results: pageRows,
                    success: true,
                    meta: { rows_read: 5000 },
                  };
                }
                return target.all();
              },
              first: (...args: unknown[]) =>
                (target.first as (...a: unknown[]) => Promise<unknown>)(
                  ...args,
                ),
              run: () => target.run(),
              raw: (...args: unknown[]) =>
                (target.raw as (...a: unknown[]) => Promise<unknown>)(...args),
            }) as unknown as D1PreparedStatement;
          return wrap(stmt, []);
        },
        batch: <R>(stmts: D1PreparedStatement[]) => baseDb.batch<R>(stmts),
      } as unknown as D1Database;
      return {
        DB: wrappedDb,
        MAIN_SECRET: "test-secret",
      } as unknown as Env;
    };

    // Single heavy day (250,000 visits = 50 full pages + 1 final page = 51 pages):
    // must switch to bounded SQL batch before exceeding active budget (36), leaving 14 reserve untouched.
    const budget1 = createSubrequestBudget(50, 14);
    const heavyEnv = withSubrequestBudget(makePaginatedEnv(day1, 50), budget1);
    let progress1 = { builtDays: 0, stopped: false, observedPerDay: 0 };
    await buildInsightDays(
      heavyEnv,
      { siteId: SITE, timeZone: TIME_ZONE, firstDay: day1, lastDay: day1 },
      {
        subrequestBudget: budget1,
        shouldStop: () => (budget1.exhausted() ? "subrequest_limit" : null),
        onProgress: (info) => {
          progress1 = info;
        },
      },
    );
    expect(visitPageCalls).toBeLessThan(50);
    expect(budget1.used()).toBeLessThanOrEqual(36);
    expect(progress1.builtDays).toBe(1);
    expect(progress1.stopped).toBe(false);
    const storedDay1 = await readInsightDays(env, {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: day1,
      lastDay: day1,
    });
    expect(storedDay1).toHaveLength(1);
    expect(storedDay1[0]!.visitors).toBe(1);

    // Multi-day chunk where day1 succeeds and day2 hits intra-day budget:
    // day2 yields early so day1 is flushed cleanly within active budget.
    const budget2 = createSubrequestBudget(50, 14);
    const chunkEnv = withSubrequestBudget(makePaginatedEnv(day2, 50), budget2);
    let progress2 = { builtDays: 0, stopped: false, observedPerDay: 0 };
    await buildInsightDays(
      chunkEnv,
      { siteId: SITE, timeZone: TIME_ZONE, firstDay: day1, lastDay: day2 },
      {
        subrequestBudget: budget2,
        shouldStop: () => (budget2.exhausted() ? "subrequest_limit" : null),
        onProgress: (info) => {
          progress2 = info;
        },
      },
    );
    expect(progress2.builtDays).toBe(1);
    expect(progress2.stopped).toBe(true);
    expect(budget2.used()).toBeLessThanOrEqual(36);
  });

  it("includes local-host exclusion in findMissingInsightDays goal-call estimate", async () => {
    const day = dayOf("2026-12-10");
    // 6 goals with 14 OR clauses each: fits in 1 query without local-host
    // exclusions, but requires >= 2 queries when local hosts are excluded.
    for (let g = 0; g < 6; g += 1) {
      const clauses = Array.from(
        { length: 14 },
        (_, k) => `event.payload("/p_${k}") eq "v_${g}_${k}"`,
      ).join(" OR ");
      goal(`local-host-goal-${g}`, `event.name eq "ev_${g}" AND (${clauses})`);
    }
    for (let h = 0; h < 5; h += 1) {
      visit("2026-12-10T10:00:00Z", {
        hostname: `dev-${h}.localhost`,
        visitor_id: `dev-${h}`,
      });
    }

    const { goalCallsPerDay } = await findMissingInsightDays(env, {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: day,
      lastDay: day,
    });
    expect(goalCallsPerDay).toBeGreaterThanOrEqual(2);
  });

  it("excludes events from all local hosts in countDayBySqlBatch at 20 and 21 local hosts while capping returned localHosts at 20", async () => {
    const day = dayOf("2026-12-10");
    // 20 distinct local hosts, each with an associated signup event, plus 1 standalone event.
    for (let i = 1; i <= 20; i += 1) {
      const host = `dev-${String(i).padStart(2, "0")}.localhost`;
      const visitId = visit("2026-12-10T10:00:00Z", {
        hostname: host,
        visitor_id: `dev-visitor-${i}`,
      });
      event("signup", "2026-12-10T10:00:30Z", visitId);
    }
    event("signup", "2026-12-10T10:01:00Z");

    await buildInsightDays(env, {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: day,
      lastDay: day,
    });
    const [js20] = await readInsightDays(env, {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: day,
      lastDay: day,
    });
    const sql20 = await countDayBySqlBatch(env, SITE, TIME_ZONE, day);
    expect(js20!.counts.event).toEqual({ signup: 1 });
    expect(sql20.summary.counts.event).toEqual({ signup: 1 });
    expect(sql20.localHosts).toHaveLength(20);

    // 21st local host with an associated signup event: standalone count must remain 1,
    // while displayed/returned localHosts stays capped at 20.
    const visit21 = visit("2026-12-10T11:00:00Z", {
      hostname: "dev-21.localhost",
      visitor_id: "dev-visitor-21",
    });
    event("signup", "2026-12-10T11:00:30Z", visit21);

    await buildInsightDays(env, {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: day,
      lastDay: day,
    });
    const [js21] = await readInsightDays(env, {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: day,
      lastDay: day,
    });
    const sql21 = await countDayBySqlBatch(env, SITE, TIME_ZONE, day);
    expect(js21!.counts.event).toEqual({ signup: 1 });
    expect(sql21.summary.counts.event).toEqual({ signup: 1 });
    expect(sql21.localHosts).toHaveLength(20);
  });

  it("retains rowsRead from an unfinished yielded day and enters SQL fallback directly when 24 active calls cannot fit an initial visit page plus 20 goal queries", async () => {
    const day1 = dayOf("2026-12-10");
    const day2 = dayOf("2026-12-11");
    visit("2026-12-10T10:00:00Z", { visitor_id: "v1" });
    visit("2026-12-11T10:00:00Z", { visitor_id: "v2" });

    const baseDb = env.DB;
    const makeFakePagesEnv = (
      targetDay: number,
      totalFullPages: number,
      onVisitPage?: () => void,
    ) => {
      const targetStart = Date.parse(
        targetDay === day1 ? "2026-12-10T00:00:00Z" : "2026-12-11T00:00:00Z",
      );
      let pagesServed = 0;
      const wrappedDb = {
        prepare(sql: string) {
          const stmt = baseDb.prepare(sql);
          const wrap = (
            target: D1PreparedStatement,
            bound: unknown[],
          ): D1PreparedStatement =>
            ({
              bind: (...values: unknown[]) =>
                wrap(target.bind(...values), values),
              all: async () => {
                if (
                  sql.includes("FROM visits") &&
                  sql.includes("ORDER BY started_at, rowid") &&
                  typeof bound[3] === "number" &&
                  bound[3] > targetStart &&
                  pagesServed < totalFullPages
                ) {
                  pagesServed += 1;
                  onVisitPage?.();
                  const pageRows = Array.from({ length: 5000 }, (_, i) => ({
                    at: targetStart + pagesServed * 60_000 + i,
                    id: pagesServed * 10_000 + i,
                    visitor: `v-${i % 10}`,
                    session: `s-${i % 10}`,
                    durationMs: 100,
                    host: "example.com",
                    page: "/",
                    referrer: "",
                    country: "DE",
                    campaign: "",
                    browser: "Chrome",
                    os: "Linux",
                    timeZone: TIME_ZONE,
                    device: "",
                    lcp: null,
                    inp: null,
                    ttfb: null,
                    cls: null,
                  }));
                  return {
                    results: pageRows,
                    success: true,
                    meta: { rows_read: 5000 },
                  };
                }
                return target.all();
              },
              first: (...args: unknown[]) =>
                (target.first as (...a: unknown[]) => Promise<unknown>)(
                  ...args,
                ),
              run: () => target.run(),
              raw: (...args: unknown[]) =>
                (target.raw as (...a: unknown[]) => Promise<unknown>)(...args),
            }) as unknown as D1PreparedStatement;
          return wrap(stmt, []);
        },
        batch: <R>(stmts: D1PreparedStatement[]) => baseDb.batch<R>(stmts),
      } as unknown as D1Database;
      return {
        DB: wrappedDb,
        MAIN_SECRET: "test-secret",
      } as unknown as Env;
    };

    // 1. Yielded unfinished day must retain its rowsRead in buildInsightDays's return value.
    // Limit 24 / reserve 14 => 10 active calls: day1 uses 3 calls (defs + visits + events),
    // day2 reads 4 full 5,000-row pages and yields with 3 calls left for finish+upsert.
    const yieldBudget = createSubrequestBudget(24, 14);
    const yieldEnv = withSubrequestBudget(
      makeFakePagesEnv(day2, 10),
      yieldBudget,
    );
    let yieldProgress = { builtDays: 0, stopped: false, observedPerDay: 0 };
    const totalRows = await buildInsightDays(
      yieldEnv,
      { siteId: SITE, timeZone: TIME_ZONE, firstDay: day1, lastDay: day2 },
      {
        subrequestBudget: yieldBudget,
        shouldStop: () => (yieldBudget.exhausted() ? "subrequest_limit" : null),
        onProgress: (info) => {
          yieldProgress = info;
        },
      },
    );
    expect(yieldProgress.builtDays).toBe(1);
    expect(yieldProgress.stopped).toBe(true);
    expect(totalRows).toBeGreaterThanOrEqual(20_000);

    // 2. With 24 active calls remaining and 20 non-batchable goal queries,
    // even if the first visit page is full, buildInsightDays enters SQL fallback
    // directly and completes in <= 24 active calls (0 calls eaten from reserve).
    for (let g = 0; g < 20; g += 1) {
      const clauses = Array.from(
        { length: 25 },
        (_, k) => `event.payload("/k_${g}_${k}") eq "v_${g}_${k}"`,
      ).join(" OR ");
      goal(`non-batchable-${g}`, `event.name eq "ev_${g}" AND (${clauses})`);
    }
    let visitPagesRead = 0;
    const tightBudget = createSubrequestBudget(38, 14); // exactly 24 active
    const tightEnv = withSubrequestBudget(
      makeFakePagesEnv(day1, 5, () => {
        visitPagesRead += 1;
      }),
      tightBudget,
    );
    await buildInsightDays(
      tightEnv,
      { siteId: SITE, timeZone: TIME_ZONE, firstDay: day1, lastDay: day1 },
      {
        subrequestBudget: tightBudget,
        estimatedPerDay: 22,
        shouldStop: () => (tightBudget.exhausted() ? "subrequest_limit" : null),
      },
    );
    expect(visitPagesRead).toBe(0);
    expect(tightBudget.used()).toBeLessThanOrEqual(24);
  });

  it("avoids quadratic materialized-CTE joins in sql_landings and aligns deterministic top-10 performance ties with countDay", async () => {
    const day = dayOf("2026-12-10");
    const dayStart = insightDayStartMs(day, TIME_ZONE);
    const pk = sitePk(SITE);
    const insertStmt = db.prepare(`
      INSERT INTO visits (
        visit_id, site_id, site_pk, visitor_id, session_id, status,
        started_at, last_activity_at, duration_ms, pathname, hostname,
        referrer_host, country, browser, device_type, perf_lcp_ms
      )
      VALUES (?, ?, ?, ?, ?, 'finalized', ?, ?, ?, ?, 'example.com', ?, 'DE', 'Chrome', 'desktop', ?)
    `);
    db.exec("BEGIN");
    // 1 lookback visit for session-0 so first-referrer attribution crosses midnight.
    insertStmt.run(
      "v-lookback-0",
      SITE,
      pk,
      "vis-0",
      "sess-0",
      dayStart - 60_000,
      dayStart - 60_000,
      500,
      "/landing",
      "lookback.example",
      null,
    );
    // 600 day visits across 300 sessions and 20 tied performance paths (/path-0../path-19).
    for (let i = 0; i < 600; i += 1) {
      const sess = i % 300;
      const at = dayStart + i * 1000;
      insertStmt.run(
        `v-scale-${i}`,
        SITE,
        pk,
        `vis-${sess}`,
        `sess-${sess}`,
        at,
        at,
        i % 3 === 0 ? 15_000 : 1000,
        `/path-${i % 20}`,
        sess === 0 ? "example.com" : `ref-${sess % 15}.example`,
        1200 + (i % 500),
      );
    }
    db.exec("COMMIT");

    const capturedBindings: Binding[][] = [];
    const capturedSql: string[] = [];
    const inspectedEnv = {
      DB: createSqliteD1Database(db, {
        preparedSql: capturedSql,
        bindings: capturedBindings,
      }),
      MAIN_SECRET: "test-secret",
    } as unknown as Env;

    const fromSql = await countDayBySqlBatch(
      inspectedEnv,
      SITE,
      TIME_ZONE,
      day,
    );

    // Verify sql_landings uses indexed visits scan + co-routines (no materialized CTE join).
    const landingsIdx = capturedSql.findIndex((sql) =>
      sql.includes("per_session"),
    );
    expect(landingsIdx).toBeGreaterThanOrEqual(0);
    const planRows = db
      .prepare(`EXPLAIN QUERY PLAN ${capturedSql[landingsIdx]!}`)
      .all(...(capturedBindings[landingsIdx] as Binding[])) as {
      detail: string;
    }[];
    const planText = planRows.map((row) => row.detail).join("\n");
    expect(planText).toContain("idx_visits_site_pk_started_at");
    expect(planText).not.toContain("MATERIALIZE");

    // Verify exact parity with normal JS countDay including tied top-10 performance pages
    // and lookback first-referrer engagement attribution.
    await buildInsightDays(env, {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: day,
      lastDay: day,
    });
    const [fromJs] = await readInsightDays(env, {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: day,
      lastDay: day,
    });
    const jsSplits = await readInsightSplits(
      env,
      { siteId: SITE, timeZone: TIME_ZONE },
      [day],
    );
    const jsPerf = await readInsightPerf(env, {
      siteId: SITE,
      timeZone: TIME_ZONE,
      firstDay: day,
      lastDay: day,
    });

    const expectedTopPages = [
      "/path-0",
      "/path-1",
      "/path-10",
      "/path-11",
      "/path-12",
      "/path-13",
      "/path-14",
      "/path-15",
      "/path-16",
      "/path-17",
    ];
    expect(
      Object.keys(jsPerf.get(day) ?? {}).filter((scope) => scope !== ""),
    ).toEqual(expectedTopPages);
    expect(
      Object.keys(fromSql.summary.perf ?? {}).filter((scope) => scope !== ""),
    ).toEqual(expectedTopPages);
    expect(fromSql.summary.perf).toEqual(jsPerf.get(day));
    expect(fromSql.summary.landed).toEqual(fromJs!.landed);
    expect(fromSql.summary.engaged).toEqual(fromJs!.engaged);
    expect(fromSql.summary.landed?.["lookback.example"]).toEqual([1, 1]);
    expect(fromSql.summary.splits).toEqual(jsSplits.get(day));
  });
});
