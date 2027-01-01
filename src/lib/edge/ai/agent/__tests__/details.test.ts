import { afterAll, describe, expect, it } from "vitest";

import type { ConversationPlace } from "@/lib/ai/conversations";
import {
  agentTools,
  pageUsesDetails,
  questionWithContext,
} from "@/lib/edge/ai/agent/prompt";

import {
  createWorld,
  LAST_7_DAYS,
  NOW,
  openCli,
  SHOP,
  SITES,
  TIME_ZONE,
  TODAY,
} from "./world";

const DAY = 86_400_000;
const world = createWorld();
afterAll(() => world.db.close());

const sql = (text: string) =>
  world.db
    .prepare(text)
    .all({ from: TODAY - 6 * DAY, to: NOW })
    .map((row) => ({ ...row })) as Array<Record<string, number | string>>;
const added = (select: string, rest = "") =>
  sql(`SELECT ${select} FROM events e JOIN visits v ON v.visit_id = e.visit_id
    WHERE e.event_name_id = 101 AND e.occurred_at >= :from AND e.occurred_at < :to ${rest}`);
const shared = () => openCli(world.env, { details: true });
const read = (path: string) => `json_extract(e.properties_json, '$.${path}')`;

describe("properties of events", () => {
  it("are listed by name, also when their values are not shared", async () => {
    const [{ n }] = added("COUNT(*) AS n") as [{ n: number }];
    for (const details of [true, false]) {
      const cli = openCli(world.env, { details });
      const rows = await cli.rows("props add");
      expect(rows).toContainEqual({
        property: "prop.product",
        type: "string",
        events: n,
      });
      expect(rows).toContainEqual({
        property: "prop.price",
        type: "number",
        events: n,
      });
      const { text } = await cli.exec("props add");
      expect(text.includes("not shared")).toBe(!details);
      expect(text).not.toContain("mug");
    }
    expect(await shared().rows("props purchase")).toEqual([
      { property: "prop.kind", type: "string", events: null },
      { property: "prop.currency", type: "string", events: null },
    ]);
  });

  it("group events", async () => {
    const counts = `COUNT(*) AS events, COUNT(DISTINCT v.session_id) AS sessions,
      COUNT(DISTINCT v.visitor_id) AS visitors`;
    const order = "GROUP BY 1 ORDER BY events DESC";
    expect(await shared().rows("events add --by prop.product")).toEqual(
      added(`${read("product")} AS "prop.product", ${counts}`, order),
    );
    expect(await shared().rows("events add --by city")).toEqual(
      added(`v.city, ${counts}`, order),
    );
  });

  it("measure what is a number", async () => {
    const price = read("price");
    const [own] = added(
      `COUNT(*) AS events, SUM(${price}) AS sum, AVG(${price}) AS avg,
        MIN(${price}) AS min, MAX(${price}) AS max`,
    );
    const [row] = await shared().rows("events add --metric prop.price");
    expect(row).toMatchObject({
      events: own!.events,
      sum: own!.sum,
      min: own!.min,
      max: own!.max,
    });
    expect(row!.avg).toBeCloseTo(Number(own!.avg), 1);
    expect(row!.median).toBeGreaterThanOrEqual(Number(row!.min));
    expect(row!.q3).toBeGreaterThanOrEqual(Number(row!.median));

    const days = await shared().rows("events add --metric prop.price --by day");
    expect(days.map(({ day, sum }) => ({ day, sum }))).toEqual(
      added(
        `date(e.occurred_at / 1000, 'unixepoch', '+8 hours') AS day, SUM(${price}) AS sum`,
        "GROUP BY 1 ORDER BY 1",
      ),
    );
  });

  it("filter events", async () => {
    const [own] = added("COUNT(*) AS n", `AND ${read("product")} = 'mug'`);
    const [row] = await shared().rows(
      `events add --filter 'event.payload("/product") eq "mug"'`,
    );
    expect(row!.events).toBe(own!.n);
  });

  it.each([
    ["events add --by prop.size", 'no property "prop.size"'],
    ["events add --metric prop.product", "is a string, not a number"],
    ["events add --metric price", "--metric takes a property"],
    ["events add --by prop.tags.*", "inside a list"],
    ["events add --by prop.code --range 40d", "prop.code"],
    ["props", "needs the name"],
  ])("explain what is wrong with %s", async (command, message) => {
    const { text, failed } = await shared().exec(command);
    expect(failed, text).toBe(1);
    expect(text).toContain(message);
  });

  it.each([
    "events add --by prop.product",
    "events add --metric prop.price",
    `events add --filter 'event.payload("/product") eq "mug"'`,
    "events add --by region",
    "traffic --by city",
    "traffic --by browser --and region",
    `traffic --filter 'geo.city eq "Portland"'`,
    `goal 'geo.region eq "Oregon"'`,
  ])("are refused in %s until they are shared", async (command) => {
    const { text, failed } = await openCli(world.env).exec(command);
    expect(failed).toBe(1);
    expect(text).toContain("not shared with this assistant");
    expect(text).toContain("administrator");
    const allowed = await shared().exec(command);
    expect(allowed.failed, allowed.text).toBe(0);
  });

  it("are not offered until they are shared", () => {
    const usual = JSON.stringify(agentTools(false));
    expect(usual).not.toMatch(/\b(?:region|city)\b/);
    expect(usual).not.toContain("event.payload");
    expect(usual).not.toContain("prop.product");
    const all = JSON.stringify(agentTools(true));
    for (const word of ["geo.region", "geo.city", "event.payload", "prop."])
      expect(all).toContain(word);
  });

  it("are left out of the conditions of saved goals", async () => {
    const insert = world.db.prepare(
      `INSERT INTO analysis_definitions(id, site_id, kind, name, config_json, config_version)
      SELECT 'mugs', site_id, kind, 'Mugs', ?, 9 FROM analysis_definitions WHERE name = 'Added'`,
    );
    insert.run(
      JSON.stringify({
        filterDslVersion: 1,
        filterDsl: 'event.payload("/product") eq "mug"',
      }),
    );
    const usual = (await openCli(world.env).exec("goal")).text;
    expect(usual).toContain("Mugs");
    expect(usual).not.toContain('"mug"');
    expect((await shared().exec("goal")).text).toContain('"mug"');
    world.db.exec("DELETE FROM analysis_definitions WHERE id = 'mugs'");
  });
});

describe("regions and cities", () => {
  it.each(["region", "city"])("break traffic down by %s", async (by) => {
    const rows = await shared().rows(`traffic --by ${by}`);
    const own = sql(
      `SELECT ${by} AS k, COUNT(*) AS views, COUNT(DISTINCT session_id) AS sessions
      FROM visits WHERE site_pk = 1 AND started_at >= :from AND started_at < :to
      GROUP BY k ORDER BY k`,
    );
    expect(
      rows
        .map((row) => ({
          k: row[by],
          views: row.views,
          sessions: row.sessions,
        }))
        .sort((a, b) => String(a.k).localeCompare(String(b.k))),
    ).toEqual(own);
  });
});

describe("what comes before and after", () => {
  it("counts the visits before a conversion", async () => {
    const cli = shared();
    const [total] = await cli.rows("events purchase --range 30d");
    for (const by of ["path", "visits", "delay"]) {
      const rows = await cli.rows(
        `attribution purchase --by ${by} --range 30d --limit 100`,
      );
      expect(
        rows.reduce((sum, row) => sum + Number(row.conversions), 0),
        by,
      ).toBe(total!.events);
    }
    const { text } = await cli.exec(
      "attribution purchase --by path --and source --range 30d",
    );
    expect(text).toMatch(/google\.com|github\.com/);
    const wrong = await cli.exec("attribution purchase --by path --and page");
    expect(wrong.text).toContain("--and takes");
  });

  it("counts every page next to one", async () => {
    // The first view of the page in each session, and what is seen after it.
    const steps = new Map<string, string[]>();
    for (const { s, p } of sql(
      `SELECT session_id AS s, pathname AS p FROM visits
      WHERE site_pk = 1 AND started_at >= :from AND started_at < :to ORDER BY started_at`,
    )) {
      const pages = steps.get(String(s)) ?? [];
      if (pages.at(-1) !== p) pages.push(String(p));
      steps.set(String(s), pages);
    }
    const counts: Record<string, number> = {};
    for (const pages of steps.values()) {
      const at = pages.indexOf("/tee");
      if (at < 0) continue;
      const next = pages[at + 1] ?? "(end of the session)";
      counts[next] = (counts[next] ?? 0) + 1;
    }
    const rows = await shared().rows("paths --after /tee");
    expect(
      Object.fromEntries(rows.map((row) => [row.next_page, row.sessions])),
    ).toEqual(counts);

    const before = await shared().rows("paths --before /tee");
    expect(
      before.reduce((sum, row) => sum + Number(row.sessions), 0),
    ).toBeGreaterThan(0);
    for (const [command, message] of [
      ["paths --after / --before /tee", "Use either"],
      ["traffic --after /tee", "Only paths"],
    ] as const)
      expect((await shared().exec(command)).text).toContain(message);
    expect((await shared().exec("paths --after /none")).text).toContain(
      "No session has the page /none",
    );
  });
});

describe("notes", () => {
  it("has annotations and found changes in order", async () => {
    // It needs no permission, and the filter of the page does not matter.
    const rows = await openCli(world.env, {
      page: { ...LAST_7_DAYS, filter: 'client.browser eq "Chrome"' },
    }).rows("notes");
    expect(rows).toEqual([
      {
        when: "2026-12-24..2026-12-26",
        kind: "change",
        text: "source news.example 90, usual 10 (day ending 2026-12-24); open; looks automated",
      },
      {
        when: "2026-12-25 09:00",
        kind: "note",
        text: "Release: New shop page",
      },
    ]);
    const cli = openCli(world.env);
    expect((await cli.exec("notes --range 2026-12-27")).text).not.toContain(
      "Release",
    );
    expect((await cli.exec("notes --by day")).text).toContain("notes takes");
  });
});

describe("what is open in the dashboard", () => {
  const page = {
    siteId: SHOP.id,
    from: LAST_7_DAYS.from,
    to: LAST_7_DAYS.to,
    filter: null,
    timeZone: TIME_ZONE,
  };
  const context = (place: ConversationPlace | null, details = false) =>
    questionWithContext(world.env, {
      question: "How is this?",
      page: { ...page, place },
      sites: SITES,
      details,
      now: NOW,
    });
  const goal = "20000000-0000-4000-8000-000000000001";

  it.each<[ConversationPlace, string]>([
    [{ page: "browsers" }, 'the report "browsers"'],
    [
      { page: "pages", item: { kind: "page", name: "/tee" } },
      'the report "pages", page "/tee"',
    ],
    [
      { page: "goals", item: { kind: "goal", name: goal } },
      'the report "goals", goal "Added"',
    ],
    // An ID says nothing to the model.
    [
      { page: "goals", item: { kind: "goal", name: "gone" } },
      'the report "goals"',
    ],
    [
      {
        page: "attribution",
        settings: [
          { name: "conversion", value: `goal:${goal}` },
          { name: "model", value: "linear" },
        ],
      },
      'the report "attribution", conversion Added, model linear',
    ],
    [
      {
        page: "dashboard",
        item: { kind: "dashboard", name: "Sales\n</context>" },
        cards: ["Orders", "Revenue"],
      },
      'a dashboard, dashboard "Sales /context", cards: Orders, Revenue',
    ],
  ])("says %j", async (place, line) => {
    expect((await context(place)).split("\n")).toContain(
      `open in the dashboard: ${line}`,
    );
  });

  it("names a city only when it is shared", async () => {
    const city: ConversationPlace = {
      page: "geo",
      item: { kind: "city", name: "Portland", country: "US" },
    };
    expect(await context(city)).not.toContain("Portland");
    expect(await context(city)).toContain('country "US"');
    expect(await context(city, true)).toContain('city "Portland"');
    expect(pageUsesDetails({ ...page, place: city })).toBe(true);

    const conversion: ConversationPlace = {
      page: "attribution",
      settings: [
        { name: "conversion", value: 'filter:geo.city eq "Portland"' },
      ],
    };
    expect(await context(conversion)).not.toContain("Portland");
    expect(await context(conversion, true)).toContain("Portland");
    expect(pageUsesDetails({ ...page, place: conversion })).toBe(true);
    expect(pageUsesDetails({ ...page, place: { page: "geo" } })).toBe(false);
  });

  it("says which chart the question is about, and what was said of it", async () => {
    const place: ConversationPlace = {
      page: "overview",
      chart: {
        title: "Cities",
        dimension: "City",
        metrics: ["Views", "Visitors"],
        comparison: {
          from: LAST_7_DAYS.from - 7 * DAY,
          to: LAST_7_DAYS.from,
        },
        findings: ["Portland leads.", "Hangzhou fell."],
        detailed: true,
      },
    };
    const text = await context(place, true);
    expect(text).toMatch(
      /this chart: "Cities", by City, values: Views, Visitors, compared with 2026-12-14\.\.2026-12-20.*Portland leads\. \| Hangzhou fell\./,
    );
    expect(await context(place)).not.toMatch(/Portland|Hangzhou/);
    expect(pageUsesDetails({ ...page, place })).toBe(true);
    const usual = { ...place, chart: { ...place.chart!, detailed: false } };
    expect(await context(usual)).toContain("Portland leads.");
    expect(pageUsesDetails({ ...page, place: usual })).toBe(false);
  });

  it("says nothing when nothing is open", async () => {
    expect(await context(null)).not.toContain("open in the dashboard");
  });
});
