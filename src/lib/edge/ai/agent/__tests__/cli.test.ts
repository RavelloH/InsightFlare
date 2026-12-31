import { beforeAll, describe, expect, it } from "vitest";

import { queriesOf, splitWords } from "@/lib/edge/ai/agent/cli";
import { fillTimes } from "@/lib/edge/ai/agent/cli-read";
import { Ranges } from "@/lib/edge/ai/agent/ranges";
import { distinctColumns } from "@/lib/edge/ai/agent/table";
import type { Env } from "@/lib/edge/types";

import {
  BLOG,
  createWorld,
  LAST_7_DAYS,
  NOW,
  openCli,
  SHOP,
  SITES,
  TODAY,
} from "./world";

const DAY = 86_400_000;
const FROM = TODAY - 6 * DAY;

describe("cli", () => {
  let world: ReturnType<typeof createWorld>;
  beforeAll(() => {
    world = createWorld();
  });

  const sql = (text: string, from = FROM, to = NOW) =>
    world.db
      .prepare(text)
      .all({ from, to })
      .map((row) => ({ ...row })) as Array<Record<string, number | string>>;
  /** Counts of the shop by a column of its visits. */
  const byColumn = (column: string, from = FROM, to = NOW) =>
    sql(
      `SELECT ${column} AS k, COUNT(*) AS views, COUNT(DISTINCT session_id) AS sessions,
        COUNT(DISTINCT visitor_id) AS visitors
      FROM visits WHERE site_pk = 1 AND started_at >= :from AND started_at < :to
      GROUP BY k ORDER BY k`,
      from,
      to,
    );
  const sorted = <T extends object>(rows: T[], key: string) =>
    [...rows].sort((a, b) =>
      String((a as Record<string, unknown>)[key]).localeCompare(
        String((b as Record<string, unknown>)[key]),
      ),
    );
  const totals = (from = FROM, to = NOW, where = "1") =>
    sql(
      `SELECT COUNT(*) AS views, COUNT(DISTINCT session_id) AS sessions,
        COUNT(DISTINCT visitor_id) AS visitors
      FROM visits WHERE site_pk = 1 AND started_at >= :from AND started_at < :to AND ${where}`,
      from,
      to,
    )[0]!;

  it("reads the totals of the page, with bounce rate and time", async () => {
    const [row] = await openCli(world.env).rows("traffic");
    expect(row).toMatchObject(totals());
    const [own] = sql(
      `SELECT AVG(n = 1) AS bounce FROM (SELECT COUNT(*) AS n FROM visits
        WHERE site_pk = 1 AND started_at >= :from AND started_at < :to GROUP BY session_id)`,
    );
    const [time] = sql(
      `SELECT SUM(duration_ms) / 1000.0 / COUNT(DISTINCT session_id) AS s FROM visits
        WHERE site_pk = 1 AND started_at >= :from AND started_at < :to`,
    );
    expect(row!.bounce_rate).toBeCloseTo(Number(own!.bounce), 3);
    expect(row!.avg_session_s).toBeCloseTo(Number(time!.s), 1);
  });

  it.each([
    ["country", "country"],
    ["continent", "continent"],
    ["browser", "browser"],
    ["os", "os"],
    ["device", "device_type"],
    ["language", "language"],
  ])("breaks traffic down by %s", async (by, column) => {
    const rows = await openCli(world.env).rows(`traffic --by ${by}`);
    const wanted = sorted(byColumn(column), "k");
    expect(rows).toHaveLength(wanted.length);
    const all = Number(totals().sessions);
    sorted(rows, by).forEach((row, i) => {
      const { k, ...counts } = wanted[i]!;
      expect(row).toMatchObject({ [by]: k, ...counts });
      expect(row.session_share).toBe(
        `${Math.round((Number(counts.sessions) / all) * 1000) / 10}%`,
      );
    });
  });

  it("adds bounce rate and time by device", async () => {
    const rows = await openCli(world.env).rows("traffic --by device");
    for (const row of rows) {
      const [own] = sql(
        `SELECT AVG(n = 1) AS bounce, AVG(d) / 1000.0 AS s FROM (
          SELECT COUNT(*) AS n, SUM(duration_ms) AS d FROM visits
          WHERE site_pk = 1 AND started_at >= :from AND started_at < :to AND device_type = '${String(row.device)}'
          GROUP BY session_id)`,
      );
      expect(row.bounce_rate).toBeCloseTo(Number(own!.bounce), 3);
      expect(row.avg_session_s).toBeCloseTo(Number(own!.s), 1);
    }
  });

  it("breaks traffic down by day, page, source and campaign", async () => {
    const cli = openCli(world.env);
    const day = `date(started_at / 1000, 'unixepoch', '+8 hours')`;
    expect(
      (await cli.rows("traffic --by day")).map((row) => [
        row.day,
        row.views,
        row.sessions,
        row.visitors,
      ]),
    ).toEqual(byColumn(day).map((row) => Object.values(row)));

    const pages = byColumn("pathname");
    expect(
      sorted(await cli.rows("traffic --by page"), "page").map((row) => [
        row.page,
        row.views,
        row.sessions,
      ]),
    ).toEqual(pages.map(({ k, views, sessions }) => [k, views, sessions]));

    const campaign = await cli.rows("traffic --by utm_campaign");
    expect(campaign.find((row) => row.campaign === "winter")).toMatchObject({
      sessions: totals(FROM, NOW, "utm_campaign = 'winter'").sessions,
    });

    const sources = await cli.rows("traffic --by source");
    const google = sql(
      `SELECT COUNT(DISTINCT session_id) AS n FROM visits WHERE site_pk = 1
        AND started_at >= :from AND started_at < :to AND referrer_host = 'google.com'`,
    )[0]!.n;
    expect(sources.find((row) => row.source === "google.com")!.sessions).toBe(
      google,
    );
    expect(sources.map((row) => row.source)).toContain("(direct)");
  });

  it("counts hours and weekdays over ranges longer than one query", async () => {
    const cli = openCli(world.env);
    const from = TODAY - 34 * DAY;
    const local = "started_at / 1000, 'unixepoch', '+8 hours'";
    const hours = await cli.rows("traffic --by hour_of_day --range 35d");
    expect(hours).toHaveLength(24);
    expect(
      hours
        .filter((row) => row.views)
        .map((row) => [row.hour_of_day, row.views]),
    ).toEqual(
      byColumn(`strftime('%H', ${local})`, from).map((x) => [x.k, x.views]),
    );
    const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const days = await cli.rows("traffic --by weekday --range 35d");
    expect(sorted(days, "weekday").map((x) => [x.weekday, x.views])).toEqual(
      sorted(
        byColumn(`strftime('%w', ${local})`, from).map((x) => ({
          k: names[Number(x.k)]!,
          views: x.views,
        })),
        "k",
      ).map((x) => [x.k, x.views]),
    );
  });

  it.each([
    ["--by country --and device", "country", "device_type"],
    ["--by source --and device", "source", "device_type"],
    ["--by page --and device", "pathname", "device_type"],
    ["--by page --and source", "pathname", "source"],
    ["--by day --and source", "day", "source"],
  ])("combines %s", async (options, a, b) => {
    const rows = await openCli(world.env).rows(
      `traffic ${options} --limit 100`,
    );
    const column = (name: string) =>
      name === "source"
        ? "(SELECT f.referrer_host FROM visits f WHERE f.session_id = v.session_id ORDER BY f.started_at LIMIT 1)"
        : name === "day"
          ? "date(started_at / 1000, 'unixepoch', '+8 hours')"
          : name;
    const wanted = new Map(
      sql(
        `SELECT ${column(a)} AS a, ${column(b)} AS b, COUNT(DISTINCT session_id) AS n
        FROM visits v WHERE site_pk = 1 AND started_at >= :from AND started_at < :to GROUP BY 1, 2`,
      ).map((x) => [`${x.a || "(direct)"} ${x.b || "(direct)"}`, x.n]),
    );
    expect(rows.length).toBeGreaterThan(2);
    for (const row of rows) {
      const [x, y] = Object.values(row);
      expect([x, y, row.sessions]).toEqual([x, y, wanted.get(`${x} ${y}`)]);
    }
  });

  it("combines channels with days", async () => {
    const cli = openCli(world.env);
    const pairs = await cli.rows("traffic --by day --and channel");
    const channels = await cli.rows("traffic --by channel");
    expect(channels.length).toBeGreaterThan(2);
    for (const { channel, sessions } of channels)
      expect(
        pairs
          .filter((row) => row.channel === channel)
          .reduce((sum, row) => sum + Number(row.sessions), 0),
      ).toBe(sessions);
  });

  it("compares with the same hours before", async () => {
    const cli = openCli(world.env);
    const now = totals();
    const before = totals(FROM - 7 * DAY, NOW - 7 * DAY);
    const [row] = await cli.rows("traffic --compare prev");
    expect(row).toMatchObject({ ...now, views_before: before.views });
    const change =
      Math.round((Number(now.views) / Number(before.views) - 1) * 1000) / 10;
    expect(row!.views_change).toBe(`${change >= 0 ? "+" : ""}${change}%`);
    expect(row!.bounce_rate_change).toMatch(/^[+-]?[\d.]+pt$/);

    const days = await cli.rows("traffic --by day --compare prev");
    expect(days).toHaveLength(7);
    expect(days[0]).toMatchObject({
      day: "2026-12-21",
      previous_day: "2026-12-14",
    });
  });

  it("keeps the hours in which nothing happened", async () => {
    const rows = await openCli(world.env).rows(
      "traffic --by hour --range yesterday --compare prev",
    );
    expect(rows.map((row) => row.hour)).toEqual(
      Array.from(
        { length: 24 },
        (_, h) => `2026-12-26 ${String(h).padStart(2, "0")}:00`,
      ),
    );
    expect(rows.every((row) => row.previous_day !== null)).toBe(true);
    expect(rows.some((row) => row.views === 0)).toBe(true);
    expect(rows.reduce((sum, row) => sum + Number(row.views), 0)).toBe(
      totals(TODAY - DAY, TODAY).views,
    );
  });

  it("keeps the hour that a clock change repeats", () => {
    const ranges = new Ranges(NOW, "America/New_York");
    const day = ranges.read("2026-11-01");
    const { rows } = fillTimes(
      {
        columns: [
          { name: "hour", key: true },
          { name: "views", add: true },
        ],
        // Nothing happened in the first of the two.
        rows: [[ranges.hourOf(Date.parse("2026-11-01T06:00:00Z")), 4]],
      },
      "hour",
      day,
      ranges,
    );
    expect(rows).toHaveLength(25);
    expect(rows.slice(0, 4)).toEqual([
      ["2026-11-01 00:00", 0],
      ["2026-11-01 01:00", 0],
      ["2026-11-01 01:00 (again)", 4],
      ["2026-11-01 02:00", 0],
    ]);
  });

  it("compares the last 24 hours with the 24 hours before", () => {
    const ranges = new Ranges(NOW, "Asia/Shanghai");
    const day = ranges.make(NOW - DAY, NOW);
    expect(ranges.previous(day)).toMatchObject({
      from: NOW - 2 * DAY,
      to: NOW - DAY,
    });
    // A clock change makes one of the days shorter or longer.
    for (const now of ["2026-03-08T19:00:00Z", "2026-11-01T19:00:00Z"]) {
      const at = Date.parse(now);
      const york = new Ranges(at, "America/New_York");
      expect(york.previous(york.make(at - DAY, at))).toMatchObject({
        from: at - 2 * DAY,
        to: at - DAY,
      });
    }
    // The hours of a night have the night before.
    const night = ranges.make(TODAY - DAY / 12, TODAY + DAY / 12);
    expect(ranges.previous(night)).toMatchObject({
      from: night.from - DAY,
      to: night.to - DAY,
    });
    // The days of the dashboard begin at midnight.
    const days = ranges.make(TODAY - 7 * DAY, NOW);
    expect(ranges.previous(days)).toMatchObject({
      from: TODAY - 15 * DAY,
      to: NOW - 8 * DAY,
    });
  });

  it("reads the end of a page that shows more than a year", () => {
    const ranges = new Ranges(NOW, "Asia/Shanghai");
    expect(ranges.ofPage(TODAY - 395 * DAY, NOW)).toMatchObject({
      from: TODAY - 365 * DAY,
      days: 366,
    });
    expect(ranges.ofPage(TODAY - DAY, NOW).from).toBe(TODAY - DAY);
    expect(ranges.ofPage(TODAY - DAY, NOW + 900 * DAY)).toMatchObject({
      from: TODAY - DAY,
      to: NOW,
    });
    expect(() => ranges.ofPage(NOW + DAY, NOW + 2 * DAY)).toThrow("future");
  });

  it("gives columns of the same name different ones", () => {
    const names = ["day", "a", "a_before", "a_before", "day"];
    expect(
      distinctColumns(names.map((name) => ({ name }))).map(({ name }) => name),
    ).toEqual(["day", "a", "a_before", "a_before_2", "day_2"]);
  });

  it("shows what appeared and what disappeared", async () => {
    const cli = openCli(world.env);
    const rows = await cli.rows(
      "traffic --by campaign --range 2026-12-20 --compare 2026-12-01",
    );
    expect(rows.find((row) => row.campaign === "winter")).toMatchObject({
      sessions_before: 0,
      sessions_change: "new",
    });
    const gone = await cli.rows(
      "traffic --by campaign --range 2026-12-01..2026-12-02 --compare last_7_days",
    );
    expect(gone.find((row) => row.campaign === "winter")).toMatchObject({
      sessions: 0,
      sessions_change: "-100%",
    });
  });

  it("finds rare events, and compares events by their names", async () => {
    const { db, env } = createWorld();
    const cli = openCli(env);
    const before = await cli.rows("events @purchase --by day");
    expect(before.some(({ events }) => Number(events) > 0)).toBe(true);
    let id = 0;
    const add = (name: number, at: number, times: number) => {
      for (; times > 0; times--)
        db.prepare(
          `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source, properties_json, node_count, payload_bytes)
            VALUES(1, ?, ?, ?, ?, 'server', '{}', 1, 2)`,
        ).run(`x${++id}`, name, at, at);
    };
    // More frequent than anything else, in this week and in the one before.
    for (let n = 1; n <= 9; n++) {
      db.prepare(
        "INSERT INTO event_names(id, site_pk, name) VALUES(?, 1, ?)",
      ).run(200 + n, `n${n}`);
      add(200 + n, FROM + 1000, 100 + n);
      add(200 + n, FROM - 7 * DAY + 1000, 120 - n);
    }
    expect(await cli.rows("events @purchase --by day")).toEqual(before);

    const [day] = await cli.rows("events --by day --compare prev");
    expect(day).toMatchObject({
      n8: 108,
      n8_before: 112,
      n2: 102,
      n2_before: 118,
      // Among the others in this week, so nobody knows here.
      n1: null,
      n1_before: 119,
    });
  });

  it("keeps the days when an event did not occur", async () => {
    const cli = openCli(world.env);
    const rows = await cli.rows(
      `events add --by day --filter 'geo.country eq "FR"'`,
    );
    expect(rows).toHaveLength(7);
    expect(rows[0]).toEqual({ day: "2026-12-21", events: 0, visitors: 0 });
  });

  it("counts the days until now", async () => {
    const cli = openCli(world.env);
    const { text } = await cli.exec(
      "traffic --range 2026-12-21..2026-12-31 --compare prev",
    );
    expect(text).toContain(
      "2026-12-21..2026-12-27 (7 days, today is not over) compared with 2026-12-14..2026-12-20",
    );
  });

  it("never takes more queries than it says", async () => {
    let queries = 0;
    const counted = (statement: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(statement, {
        get: (target, name) => {
          if (name === "inner") return target;
          if (name === "bind")
            return (...values: unknown[]) => counted(target.bind(...values));
          const value: unknown = Reflect.get(target, name);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            queries++;
            return value.apply(target, args) as unknown;
          };
        },
      });
    const { DB } = world.env;
    const env = {
      ...world.env,
      DB: {
        prepare: (sql: string) => counted(DB.prepare(sql)),
        batch: (list: Array<D1PreparedStatement & { inner?: never }>) => {
          queries += list.length;
          return DB.batch(list.map((x) => x.inner ?? x));
        },
      },
    } as unknown as Env;
    for (const line of [
      "traffic",
      "traffic --compare prev",
      "traffic --by day",
      "traffic --by country",
      "traffic --by country --compare prev",
      "traffic --by weekday --range 366d",
      "traffic --by channel --and weekday --range 62d",
      "traffic --by channel --and country",
      "traffic --by country --and device",
      "sites",
      "sites --compare prev",
      "sites --filter ''",
      `sites --filter 'geo.country eq "US"'`,
      `sites --compare prev --filter 'geo.country eq "US"'`,
      "events add --by day --compare prev",
      "events add --by country --compare prev",
      "goal Added --by channel --compare prev",
      `goal 'event.name eq "add"' --by page`,
      "funnel Buying --compare prev",
      "revenue --compare prev",
      "revenue --by channel --compare prev",
      "attribution add --by campaign --compare prev",
      "traffic --by city --compare prev",
      "traffic --by region --and source --compare prev",
      "props add",
      "events add --by prop.product --compare prev",
      "events add --metric prop.price --by day",
      "attribution add --by path --and source --compare prev",
      "attribution add --by delay",
      "paths --after /tee --compare prev",
      "notes",
      "retention --range 60d",
      "speed --by device --compare prev",
    ]) {
      queries = 0;
      const { failed } = await openCli({ ...env }, { details: true }).exec(
        line,
      );
      expect([line, failed]).toEqual([line, 0]);
      expect([
        line,
        queries <= queriesOf(line, { teams: 2, sites: 3 }),
      ]).toEqual([line, true]);
      // With what is read around it, one command always fits.
      expect([line, queriesOf(line) <= 41]).toEqual([line, true]);
    }
    expect(queriesOf("help")).toBe(0);
    expect(queriesOf("traffic --nonsense 1")).toBe(0);
  });

  it("reads events, goals and funnels", async () => {
    const cli = openCli(world.env);
    const count = (where: string) =>
      sql(
        `SELECT COUNT(*) AS n, COUNT(DISTINCT v.session_id) AS s FROM events e
          JOIN visits v ON v.visit_id = e.visit_id AND v.site_pk = 1
          WHERE e.occurred_at >= :from AND e.occurred_at < :to AND ${where}`,
      )[0]!;
    const added = count("e.event_name_id = 101");
    const orders = count("e.event_name_id = -1");
    const types = await cli.rows("events");
    expect(types.find((row) => row.event === "add")).toMatchObject({
      events: added.n,
      sessions: added.s,
    });
    expect((await cli.rows("events purchase"))[0]!.events).toBe(orders.n);
    for (const name of ["add", "@purchase"]) {
      const days = await cli.rows(`events ${name} --by day`);
      expect(days.reduce((sum, row) => sum + Number(row.events), 0)).toBe(
        name === "add" ? added.n : orders.n,
      );
    }
    const wide = await cli.rows("events --by day");
    expect(wide.reduce((sum, row) => sum + Number(row.add), 0)).toBe(added.n);
    const devices = await cli.rows("events add --by device");
    expect(
      Object.fromEntries(devices.map((row) => [row.device, row.events])),
    ).toEqual({
      desktop: count("e.event_name_id = 101 AND v.device_type = 'desktop'").n,
      mobile: count("e.event_name_id = 101 AND v.device_type = 'mobile'").n,
    });

    const [goal] = await cli.rows("goal Added");
    expect(goal).toMatchObject({
      sessions: totals().sessions,
      converted_sessions: added.s,
    });
    expect(await cli.rows(`goal 'event.name eq "add"'`)).toEqual([goal]);
    expect(await cli.rows("goal Added --by day")).toHaveLength(7);
    // Orders have a key instead of a name, which nobody has to know.
    for (const command of [
      "goal @purchase",
      "goal purchase",
      `goal 'event.name eq "@purchase"'`,
      `goal 'event.name in ["\\u0040purchase"]'`,
    ])
      expect((await cli.rows(command))[0]!.converted_sessions).toBe(orders.s);
    expect(
      (await cli.rows(`traffic --filter 'event.name eq "@purchase"'`))[0]!
        .sessions,
    ).toBe(orders.s);
    const byDevice = await cli.rows("goal Added --by device");
    expect(
      byDevice.reduce((sum, row) => sum + Number(row.converted_sessions), 0),
    ).toBe(added.s);

    const steps = await cli.rows("funnel Buying");
    expect(steps[0]).toMatchObject({
      step: '1. page.path eq "/tee"',
      sessions: totals(FROM, NOW, "pathname = '/tee'").sessions,
    });
    expect(steps).toHaveLength(2);
    // The same steps without a saved funnel, also with a filter.
    const same = `funnel 'page.path eq "/tee"' 'event.name eq "add"'`;
    expect(await cli.rows(same)).toEqual(steps);
    const [mobile] = await cli.rows(
      `${same} --filter 'client.deviceType eq "mobile"'`,
    );
    expect(mobile!.sessions).toBeLessThan(Number(steps[0]!.sessions));
    const [, paid] = await cli.rows(
      `funnel 'page.path eq "/tee"' 'event.name eq "@purchase"'`,
    );
    expect(paid!.sessions).toBeGreaterThan(0);
  });

  it("reads revenue and what earned it", async () => {
    const cli = openCli(world.env);
    const [own] = sql(
      `SELECT COUNT(*) AS orders, SUM(json_extract(properties_json, '$.amountMinor')) / 100.0 AS revenue
        FROM events WHERE event_name_id = -1 AND occurred_at >= :from AND occurred_at < :to`,
    );
    expect((await cli.rows("revenue"))[0]).toMatchObject({
      currency: "USD",
      ...own,
    });
    const sum = (rows: Array<Record<string, unknown>>, key: string) =>
      rows.reduce((total, row) => total + Number(row[key]), 0);
    for (const by of ["day", "device", "country"]) {
      const rows = await cli.rows(`revenue --by ${by}`);
      expect(sum(rows, "orders")).toBe(own!.orders);
      expect(sum(rows, "revenue")).toBeCloseTo(Number(own!.revenue), 2);
    }
    const credit = await cli.rows("attribution purchase --by source");
    expect(sum(credit, "conversions")).toBeCloseTo(Number(own!.orders), 1);
    expect(sum(credit, "revenue")).toBeCloseTo(Number(own!.revenue), 1);
    expect(
      sum(await cli.rows("attribution add"), "conversions"),
    ).toBeGreaterThan(0);
    expect(
      sum(await cli.rows("attribution Added"), "conversions"),
    ).toBeGreaterThan(0);
  });

  it("shows orders that belong to no visit, and counts what it leaves out", async () => {
    const { db, env } = createWorld();
    const cli = openCli(env);
    const [before] = await cli.rows("revenue");
    const at = TODAY - DAY;
    db.prepare(
      `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source, properties_json, node_count, payload_bytes)
        VALUES(1, 'alone', -1, ?, ?, 'server', '{"orderId":"alone","amountMinor":5000,"currency":"USD"}', 4, 60)`,
    ).run(at, at);
    const none = (await cli.rows("revenue --by country")).at(-1)!;
    expect(none).toMatchObject({ country: "(none)", revenue: 50, orders: 1 });
    const credit = await cli.rows("attribution purchase --by source");
    expect(credit.at(-1)).toMatchObject({
      source: "(not attributed)",
      conversions: 1,
      revenue: 50,
    });
    const { text } = await cli.exec("revenue --by country --limit 1");
    const [, orders] = /Not listed: \d+ more with (\d+) orders/.exec(text)!;
    const listed = cli.results.get(cli.results.ids().at(-1)!)!.rows;
    expect(
      listed.reduce((sum, row) => sum + Number(row[3]), 0) + Number(orders),
    ).toBe(Number(before!.orders) + 1);
    expect(
      (await cli.exec("attribution purchase --by country --limit 1")).text,
    ).toContain("Not listed: ");
  });

  it("reads speed, retention and paths", async () => {
    const cli = openCli(world.env);
    const all = await cli.rows("speed");
    expect(sorted(all, "metric").map((row) => row.metric)).toEqual([
      "cls",
      "fcp",
      "inp",
      "lcp",
      "ttfb",
    ]);
    expect(all.find((row) => row.metric === "lcp")!.samples).toBe(
      totals().views,
    );
    expect(await cli.rows("speed --metric inp")).toHaveLength(1);
    const sum = (rows: Array<Record<string, unknown>>, key: string) =>
      rows.reduce((total, row) => total + Number(row[key]), 0);
    for (const by of ["day", "page", "device"])
      expect(sum(await cli.rows(`speed --by ${by}`), "samples")).toBe(
        totals().views,
      );

    const cohorts = await cli.rows("retention --range 35d");
    expect(sum(cohorts, "visitors")).toBe(
      totals(TODAY - 34 * DAY, NOW).visitors,
    );
    expect(cohorts[0]).toHaveProperty("after_1");
    expect(sum(await cli.rows("paths --limit 50"), "sessions")).toBe(
      totals().sessions,
    );
  });

  it("lists sites of all teams, and reads a named one", async () => {
    const cli = openCli(world.env);
    const rows = await cli.rows("sites");
    expect(rows.map((row) => [row.site, row.team])).toEqual([
      ["Shop", "Team 1"],
      ["Blog", "Team 1"],
      ["Other", "Team 2"],
    ]);
    expect(rows[0]).toMatchObject(totals());
    for (const name of ["SITE2.example.com", "site2", "blog"])
      expect((await cli.rows(`traffic --site ${name}`))[0]!.views).toBe(
        rows[1]!.views,
      );
  });

  it("reads some of many sites when each one takes queries", async () => {
    const { db, env } = createWorld();
    const sites = Array.from({ length: 30 }, (_, i) => ({
      ...SHOP,
      id: `30000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`,
      name: `Site ${i}`,
    }));
    for (const { id, teamId, name, domain } of sites)
      db.prepare(
        "INSERT INTO sites(id, team_id, name, domain) VALUES(?, ?, ?, ?)",
      ).run(id, teamId, name, domain);
    const cli = openCli(env, { sites });
    expect(await cli.rows("sites")).toHaveLength(30);
    const filter = `--filter 'geo.country eq "US"'`;
    expect(await cli.rows(`sites ${filter}`)).toHaveLength(19);
    const { text } = await cli.exec(`sites ${filter} --compare prev`);
    expect(text).toContain("With a filter not all sites are read.");
    for (const line of [`sites ${filter}`, `sites ${filter} --compare prev`])
      expect(queriesOf(line, { teams: 1, sites: 30 })).toBeLessThanOrEqual(41);
  });

  it("tells sites of the same name apart", async () => {
    const { db, env } = createWorld();
    db.exec("UPDATE sites SET name = 'Shop'");
    const sites = SITES.map((site) => ({ ...site, name: "Shop" }));
    const rows = await openCli(env, { sites }).rows("sites --compare prev");
    expect(rows.map(({ site }) => site).sort()).toEqual([
      "Shop",
      `Shop (${SHOP.id})`,
      `Shop (${BLOG.id})`,
    ]);
    for (const row of rows) expect(row.views_before).toBeGreaterThan(0);
  });

  it("uses the filter of the page for its own site only", async () => {
    const cli = openCli(world.env, {
      page: { ...LAST_7_DAYS, filter: 'client.deviceType eq "mobile"' },
    });
    const mobile = totals(FROM, NOW, "device_type = 'mobile'");
    expect((await cli.rows("traffic"))[0]).toMatchObject(mobile);
    expect((await cli.rows("traffic --filter none"))[0]).toMatchObject(
      totals(),
    );
    expect(
      (await cli.rows(`traffic --filter 'geo.country eq "US"'`))[0],
    ).toMatchObject(totals(FROM, NOW, "country = 'US'"));
    const { text } = await cli.exec("traffic --site Blog");
    expect(text).toContain("Blog | 2026-12-21..2026-12-27");
    expect(text).toContain("no filter");
  });

  it("never reads a site without access", async () => {
    const cli = openCli(world.env, { sites: [BLOG] });
    expect((await cli.exec("traffic")).text).toContain(
      "can no longer read this site",
    );
    expect((await cli.exec("traffic --site Shop")).text).toContain(
      'no site "Shop"',
    );
    expect((await cli.rows("sites")).map((row) => row.site)).toEqual(["Blog"]);
    const none = openCli(world.env, { sites: [] });
    expect((await none.exec("traffic")).text).toContain("no access to any");
    // The core refuses as well, whatever the list of names says.
    const forged = openCli(world.env, {
      sites: [{ ...SHOP, teamId: "10000000-0000-4000-8000-000000000002" }],
    });
    expect((await forged.exec("traffic")).failed).toBe(1);
  });

  it("asks for a site when the page has none", async () => {
    const page = { ...LAST_7_DAYS, siteId: undefined };
    expect((await openCli(world.env, { page }).exec("traffic")).text).toContain(
      "Name a site with --site",
    );
    expect(
      await openCli(world.env, { page, sites: [BLOG] }).rows("traffic"),
    ).toHaveLength(1);
    const twins = [SHOP, { ...BLOG, name: "shop" }];
    expect(
      (
        await openCli(world.env, { page, sites: twins }).exec(
          "traffic --site shop",
        )
      ).text,
    ).toContain(BLOG.id);
    expect(
      await openCli(world.env, { sites: twins }).rows("traffic --site shop"),
    ).toHaveLength(1);
  });

  it("shows more rows of a result, if it may still be read", async () => {
    const cli = openCli(world.env);
    const { text } = await cli.exec("traffic --by hour");
    expect(text).toContain("More: show r1 --from 61");
    expect((await cli.exec("show r1 --from 61")).text).toContain("[r1]");
    expect((await cli.exec("show r9")).text).toContain("Results: r1");
    cli.results.add({ ...cli.results.get("r1")!, siteIds: ["gone"] });
    expect((await cli.exec("show r2")).text).toContain("no longer read");
  });

  it("runs lines together and numbers them in order", async () => {
    const { text, failed } = await openCli(world.env).exec(
      "$ traffic\n# a remark\n\nnonsense\ntraffic --by device",
    );
    expect(failed).toBe(1);
    const at = ["[r1] traffic\n", "$ nonsense\nError:", "[r2] traffic --by"];
    expect(at.map((part) => text.indexOf(part))).toEqual(
      at.map((part) => text.indexOf(part)).sort((a, b) => a - b),
    );
    expect(at.every((part) => text.includes(part))).toBe(true);
    const many = await openCli(world.env).exec("help\n".repeat(12));
    expect(many.text).toContain("Only the first 8 of 12 commands ran.");
    expect((await openCli(world.env).exec(" \n")).failed).toBe(1);
  });

  it.each([
    ["traffic --by colour", "--by takes day"],
    ["traffic --color red", "no option --color"],
    ["traffic --by", "--by needs a value"],
    ["traffic --by day --by page", "given twice"],
    ["traffic --limit many", "whole number"],
    ["traffic Shop", "takes no name"],
    ["goal event.name eq add", "single quotes"],
    ["goal 'open", "quote is not closed"],
    ["goal Missing", "Goals: Added"],
    ["funnel Missing", "Funnels: Buying"],
    [`funnel 'page.path eq "/"' 'event.name eq "buy"'`, 'No event "buy"'],
    [`funnel 'page.path eq "/"' 'visitor.id eq "v0-1"'`, "does not work here"],
    [
      `funnel 'page.path eq "/"' 'page.path eq "/tee"' --filter 'session.id eq "s1"'`,
      "does not work here",
    ],
    [`funnel 'page.path eq "/"' 'geo.city eq "Hangzhou"'`, "not shared"],
    ["funnel 'page.path' 'nothing'", "does not work here"],
    [
      `funnel 'page.path eq "/"' 'event.name eq "@purchsae"'`,
      'no event "@purchsae"',
    ],
    [
      `funnel 'page.path eq "/"' 'page.path eq "/tee"' --by day`,
      "funnel takes no --by",
    ],
    [`goal 'event.name eq "buy"'`, 'No event "buy" was ever recorded'],
    [`goal 'event.name in ["add", "buy"]'`, 'No event "buy" was'],
    [`goal 'event.name in ["@purchase", "buy"]'`, 'No event "buy" was'],
    ["traffic --by channel --and weekday --range 90d", "takes at most 62 days"],
    [`traffic --filter 'event.name eq "purchase"'`, "Events: add."],
    ["attribution", "needs purchase"],
    ["events --by device", "--by takes day"],
    ["events add --and day", "Only traffic takes --and"],
    ["traffic --and page", "--and needs --by"],
    ["traffic --by campaign --and page", "cannot be combined"],
    ["traffic --by hour --range 60d", "at most 31 days"],
    ["retention --range 120d", "at most 90 days"],
    ["retention --compare prev", "no --compare"],
    ["revenue --by day --compare prev", "cannot be compared"],
    ["speed --metric fid", "--metric takes"],
    ["traffic --range 2026-02-31", "not a date"],
    ["traffic --range soon", "not a range"],
    ["traffic --range 2027-05-01", "in the future"],
    ["traffic --range 400d", "at most 366 days"],
    ["traffic --filter 'colour eq 1'", "Check the condition"],
  ])("explains what is wrong with %s", async (command, message) => {
    const { text, failed } = await openCli(world.env).exec(command);
    expect(failed).toBe(1);
    expect(text).toContain(message);
  });

  it("says which events exist", async () => {
    const { text } = await openCli(world.env).exec("events signup");
    expect(text).toContain("signup did not occur");
    expect(text).toContain("add");
  });

  it("lists goals and explains commands", async () => {
    const cli = openCli(world.env);
    expect((await cli.exec("goal")).text).toContain(
      'funnel "Buying": page.path eq "/tee"  ->  event.name eq "add"',
    );
    expect((await cli.exec("goal --site Blog")).text).toContain("no saved");
    expect((await cli.exec("help speed")).text).toMatch(/^speed/);
    expect((await cli.exec("help filter")).text).toMatch(/^--filter/);
  });

  it("stops with the question", async () => {
    const stop = new AbortController();
    stop.abort(new Error("stopped"));
    await expect(
      openCli(world.env, { signal: stop.signal }).exec("traffic"),
    ).rejects.toThrow("stopped");
  });

  it("splits words like a shell", () => {
    expect(splitWords(`a 'b c' "d \\"e\\"" f="g"`)).toEqual([
      "a",
      "b c",
      'd "e"',
      'f="g"',
    ]);
  });
});
