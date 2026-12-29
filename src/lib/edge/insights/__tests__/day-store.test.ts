import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  buildInsightDays,
  findMissingInsightDays,
  insightDayChunkSize,
  readInsightDays,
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
    });
    expect(next).toMatchObject({
      visitors: 1,
      counts: { event: { signup: 1 } },
    });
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

  it("adds up events that share a name with a built-in one", async () => {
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
    expect(day!.counts.event).toEqual({ "@purchase": 3 });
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
        { length: 8 },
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
});
