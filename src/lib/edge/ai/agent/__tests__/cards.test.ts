import { afterAll, describe, expect, it, vi } from "vitest";

import type { AnswerCard } from "@/lib/ai/conversations";
import type { AgentSite } from "@/lib/edge/ai/agent/access";
import { cardsDescription, cardSections } from "@/lib/edge/ai/agent/card-help";
import { cardQueries } from "@/lib/edge/ai/agent/card-query";
import { createCards, MAX_CARDS } from "@/lib/edge/ai/agent/cards";

import {
  createWorld,
  LAST_7_DAYS,
  memoryResults,
  NOW,
  SITES,
  TIME_ZONE,
} from "./world";

const world = createWorld();
afterAll(() => world.db.close());

async function make(
  specs: unknown,
  {
    page = LAST_7_DAYS as object,
    part = {},
    sites = SITES as readonly AgentSite[],
    details = false,
    signal = new AbortController().signal,
  } = {},
) {
  const saved: AnswerCard[] = [];
  const prepare = vi.spyOn(world.env.DB, "prepare");
  const result = await createCards({
    env: world.env,
    userId: "owner",
    sites,
    details,
    page: page as typeof LAST_7_DAYS,
    timeZone: TIME_ZONE,
    now: NOW,
    signal,
    results: memoryResults(),
    save: (card) => saved.push(card),
  }).exec(specs, part);
  const queries = prepare.mock.calls.length;
  prepare.mockRestore();
  return { ...result, saved, queries };
}

/** The bindings as "dataset.field", and the text for the model. */
async function card(spec: object) {
  const entry = { id: "c", title: "T", ...spec };
  const { text, failed, saved, queries } = await make([entry]);
  expect(text, JSON.stringify(spec)).not.toContain("Error:");
  expect(failed).toBe(false);
  expect(queries).toBeLessThanOrEqual(cardQueries([entry])[0]!);
  const visual = saved[0]!.card.visualization as {
    bindings: Record<string, Array<{ datasetId: string; fieldId: string }>>;
    options: object;
    overrides: Array<{ ref: { fieldId: string }; style: object }>;
  };
  return {
    text,
    saved: saved[0]!,
    options: visual.options,
    styles: Object.fromEntries(
      visual.overrides.map(({ ref, style }) => [ref.fieldId, style]),
    ),
    roles: Object.fromEntries(
      Object.entries(visual.bindings).map(([role, refs]) => [
        role,
        refs.map((ref) => `${ref.datasetId}.${ref.fieldId}`).join(" "),
      ]),
    ),
  };
}
const refused = async (spec: object) => {
  const { text, failed, saved } = await make([
    { id: "c", title: "T", ...spec },
  ]);
  expect(saved).toEqual([]);
  expect(failed).toBe(true);
  return text;
};
const visits = (by: unknown, measures: unknown, more = {}) => ({
  from: "visits",
  by,
  measures,
  ...more,
});

describe("cards", () => {
  it("keeps to what a report means when it reads rows instead", async () => {
    const line = (data: object) => ({ chart: "line", data });
    for (const by of ["source", "page.entry", "page.exit"])
      expect(
        await refused(line({ from: "traffic.views", by: ["day", by] })),
      ).toContain('"from":"sessions"');
    for (const by of ["client.osVersion", "geo.city", "city", "region"])
      expect(
        await refused(line({ from: "traffic.views", by: ["day", by] })),
      ).toContain('takes one "by"');
    await refused(line({ from: "event.types", by: "day" }));
    expect(
      await refused(
        line({ from: "traffic.sessions", by: ["day", "page.entry"] }),
      ),
    ).toContain('"by":["day","entryPage"]');
    await refused({
      chart: "donut",
      data: { from: "sessions", by: "channel", measures: ["views"] },
    });
    const { roles } = await card(
      line({ from: "traffic.sessions", by: ["day", "source"] }),
    );
    expect(roles.series).toBe("q1.referrerHost");
  });

  it("reads rows, saves the card and prints its numbers", async () => {
    const { text, saved, roles } = await card({
      chart: "line",
      data: visits("day", ["views", "visitors"]),
    });
    expect(roles).toEqual({ time: "q1.time", value: "q1.views q1.visitors" });
    expect(saved).toMatchObject({
      id: "c",
      size: "fat",
      sites: [{ id: SITES[0]!.id, name: "Shop" }],
      reference: [],
      window: { timeZone: TIME_ZONE, interval: "day" },
    });
    expect(text).toContain("Show it with [[card:c]].");
    expect(text).toContain("[r1] card c\nShop | 2026-12-21..2026-12-27");
    expect(text).toContain("Do not add up across rows: visitors.");
    const views = saved.datasets[0]!.rows.map(({ values }) => values.views);
    expect(views).toHaveLength(7);
  });

  it.each([
    ["a report", { from: "traffic.visitors" }, "metric", { value: "q1.value" }],
    [
      "a report by group",
      { from: "traffic.sessions", by: "source.channel" },
      "donut",
      { category: "q1.category", weight: "q1.value" },
    ],
    [
      "the last word of a group",
      { from: "traffic.views", by: "country" },
      "donut",
      { category: "q1.category", weight: "q1.value" },
    ],
    [
      "the channel of rows, which only reports have",
      visits("channel", ["sessions"]),
      "donut",
      { category: "q1.category", weight: "q1.value" },
    ],
    [
      "a group that only rows have",
      { from: "traffic.sessions", by: "referrerHost" },
      "category-bar",
      { category: "q1.referrerHost", value: "q1.sessions" },
    ],
    [
      "events by their names",
      { from: "event.types", by: "event.name" },
      "category-bar",
      { category: "q1.event", value: "q1.events" },
    ],
    [
      "hours of a week",
      { from: "traffic.views", by: "hour_of_week" },
      "heatmap",
      { x: "q1.x", y: "q1.y", value: "q1.value" },
    ],
    [
      "a second group as the series",
      visits(["day", "source"], ["views"]),
      "line",
      { time: "q1.time", value: "q1.views", series: "q1.source" },
    ],
    [
      "a map of a report",
      { from: "traffic.visitors", by: "geo.country" },
      "geo-map",
      { location: "q1.country", value: "q1.visitors" },
    ],
    [
      "a histogram",
      visits([], ["histogram(durationMs,[0,10000,60000])"], { sort: "-views" }),
      "histogram",
      {
        bin: "q1.histogram_durationMs_bin",
        frequency: "q1.histogram_durationMs_frequency",
      },
    ],
    [
      "a density",
      visits([], ["density(durationMs)"]),
      "density",
      {
        value: "q1.density_durationMs_value",
        density: "q1.density_durationMs_density",
      },
    ],
    [
      "sessions of an event by day",
      { from: "event.sessions", by: "day", event: "add" },
      "line",
      { time: "q1.time", value: "q1.sessions" },
    ],
    [
      "pages of an event",
      {
        from: "events",
        by: "pathname",
        measures: ["events", "count_distinct(pathname)"],
        event: "add",
      },
      "category-bar",
      {
        category: "q1.pathname",
        value: "q1.events q1.count_distinct_pathname",
      },
    ],
    [
      "a saved goal",
      { from: "goal.conversion-rate", goal: "Added", by: "day" },
      "line",
      { time: "q1.time", value: "q1.value" },
    ],
    [
      "speed",
      { from: "performance.lcp", by: "day", statistic: "p95" },
      "line",
      { time: "q1.time", value: "q1.value" },
    ],
  ])("matches the fields of %s", async (_name, data, chart, expected) => {
    expect((await card({ chart, data })).roles).toEqual(expected);
  });

  it("shows funnels and retention", async () => {
    expect(
      (
        await card({
          chart: "funnel",
          data: { from: "funnel.steps", funnel: "Buying" },
        })
      ).roles.step,
    ).toBe("q1.step");
    expect(
      (
        await card({
          chart: "retention",
          data: { from: "retention.cohorts", by: "week" },
          range: "last_30_days",
        })
      ).saved.window.interval,
    ).toBe("week");
  });

  it("compares with the period before", async () => {
    const { text, saved } = await card({
      chart: "table",
      data: visits("page", ["views"]),
      compare: true,
    });
    expect(text).toContain("compared with 2026-12-1");
    expect(text).toContain("views | views_before | views_change");
    expect(saved.reference).toHaveLength(1);
  });

  it("reads several sites", async () => {
    const all = await card({
      chart: "category-bar",
      data: { from: "traffic.views", by: "site" },
    });
    expect(all.saved.sites.map(({ id }) => id)).toEqual(
      SITES.slice(0, 2).map(({ id }) => id),
    );
    expect(all.text).toContain(`not in it: ${SITES[2]!.name}.`);
    expect(all.text).toMatch(/\nShop \| \d+/);
    const two = await card({
      chart: "line",
      data: visits(["day", "site"], ["views"]),
      site: ["Shop", "Blog"],
    });
    expect(two.roles.series).toBe("q1.site");
    expect(
      (
        await card({
          chart: "metric",
          data: { from: "traffic.views", site: ["Blog"] },
        })
      ).saved.sites,
    ).toEqual([{ id: SITES[1]!.id, name: "Blog" }]);
  });

  it("calculates in steps and shows what came out", async () => {
    const rate = await card({
      chart: "line",
      data: [
        { id: "done", from: "events", by: "day", measures: "sessions" },
        { id: "all", from: "traffic.sessions", by: "day" },
      ],
      steps: [
        { join: "all", on: "day" },
        { formula: "done_sessions / all_value", as: "rate" },
      ],
    });
    expect(rate.roles).toEqual({ time: "s2.time", value: "s2.rate" });

    const smooth = await card({
      chart: "line",
      data: visits("day", ["views"]),
      steps: [{ window: "rollingAvg", of: "views", as: "avg7", size: 7 }],
      styles: { avg7: "7 days" },
    });
    expect(smooth.roles.value).toBe("s1.views s1.avg7");
    expect(smooth.styles).toEqual({ avg7: { label: "7 days" } });

    expect(
      (
        await card({
          chart: "bump",
          data: visits(["day", "browser"], ["views"]),
          steps: [{ window: "rank", of: "views", as: "place" }],
        })
      ).roles.rank,
    ).toBe("s1.place");
    expect(
      (
        await card({
          chart: "category-bar",
          data: visits("page", ["views"]),
          steps: [{ share: "views" }],
        })
      ).roles.value,
    ).toBe("s1.share");
    expect(
      (
        await card({
          chart: "lollipop",
          data: visits("page", ["views"]),
          steps: [
            {
              where: [
                ["page", "!=", "/"],
                ["views", ">", 1],
              ],
            },
          ],
        })
      ).text,
    ).not.toMatch(/\n\/ \|/);
  });

  it("joins two periods by the names that models use", async () => {
    const { roles } = await card({
      chart: "dumbbell",
      data: [
        visits("page", ["views"], { id: "now" }),
        visits("page", ["views"], {
          id: "before",
          range: "2026-12-14..2026-12-20",
        }),
      ],
      steps: [
        { join: "before", on: "page" },
        { formula: "now - before.views", as: "change" },
      ],
      bind: { category: "s2.page", before: "before", after: "now" },
    });
    expect(roles).toEqual({
      category: "s2.page",
      before: "s2.before_views",
      after: "s2.views",
    });
  });

  it("keeps the largest", async () => {
    const top = async (data: object, step: object, more = {}) =>
      card({ chart: "time-bar", data, steps: [step], ...more });
    const added = await top(visits(["day", "source"], ["views"]), {
      top: 1,
      other: true,
    });
    expect(added.saved.card.transforms).toMatchObject([
      { inputs: ["q1"], params: { other: "verified" } },
    ]);
    // Sessions of several sources do not add up: they are read once more.
    const ranked = await top(
      visits(["day", "source"], ["sessions"]),
      { top: 1, of: "sessions", series: "source", other: true },
      { compare: true },
    );
    expect(ranked.saved.card.transforms).toMatchObject([
      { inputs: ["q1", "q1_rank"], params: { other: "off" } },
    ]);
    expect(ranked.text).toContain("does not add up");
    expect(ranked.text).toContain("The time before is left out");

    const order = async (step: object, data = visits("page", ["views"])) =>
      (await card({ chart: "category-bar", data, steps: [step] })).saved.card
        .transforms[0];
    const byViews = {
      params: { order: [{ fieldId: "views", direction: "desc" }], limit: 2 },
    };
    expect(await order({ top: 2, other: true })).toMatchObject(byViews);
    expect(await order({ limit: 2 })).toMatchObject(byViews);
    expect(await order({ sort: "-views", limit: 2 })).toMatchObject(byViews);
    expect(
      await order({ limit: 2 }, visits("page", ["views"], { sort: "page" })),
    ).toMatchObject({
      params: { order: [{ fieldId: "page", direction: "asc" }] },
    });
  });

  it("puts several figures beside each other, as they have no sum", async () => {
    const { text, options } = await card({
      chart: "time-bar",
      data: visits("day", ["views", "sessions"]),
      options: { stack: "stacked" },
    });
    expect(options).toMatchObject({ stack: "grouped" });
    expect(text).toContain("beside each other");
    const { roles } = await card({
      chart: "metric-list",
      data: visits([], ["views", "sessions"]),
      bind: { value: ["views", "sessions"] },
    });
    expect(roles).toEqual({ values: "q1.views q1.sessions" });
  });

  it("leaves out what a chart does not have, and says so", async () => {
    const { text, options, saved, roles } = await card({
      chart: "metric-list",
      size: "cube",
      data: visits([], ["avg(durationMs) = 平均", "median(durationMs) as mid"]),
      options: { legend: "show" },
      styles: { 平均: { format: "duration" } },
    });
    expect(text).toContain("metric-list takes the sizes");
    expect(text).toContain('does not use the option legend: "show"');
    expect(text).toContain("in ms, 60000 is a minute");
    expect(options).toEqual({});
    expect(saved.size).toBe("fat");
    expect(roles.values).toBe("q1.avg_durationMs q1.mid");
    const donut = await card({
      chart: "donut",
      data: visits("browser", ["n = views"]),
      bind: { label: "browser", value: "n" },
    });
    expect(donut.roles).toEqual({ category: "q1.browser", weight: "q1.n" });
  });

  it.each([
    [{ chart: "bar", data: visits("page", ["views"]) }, 'no chart "bar"'],
    [{ chart: "line", data: [], title: "T" }, 'needs "data"'],
    [{ chart: "line", title: " ", data: {} }, 'needs a "title"'],
    [{ chart: "line", colour: "red", data: {} }, 'has no "colour"'],
    [{ chart: "line", data: [{ hour: 1, views: 3 }] }, "written by hand"],
    [{ chart: "line", data: visits("page", ["views"]) }, "Roles of line"],
    [{ chart: "line", data: visits("day", []) }, 'needs "measures"'],
    [{ chart: "line", data: visits("day", [1]) }, "takes names"],
    [{ chart: "line", data: visits("day", ["money"]) }, "cannot measure"],
    [{ chart: "line", data: visits("day", ["avg(x)"]) }, "cannot measure"],
    [
      { chart: "line", data: visits("day", ["mode(durationMs)"]) },
      "cannot measure",
    ],
    [
      { chart: "line", data: visits("day", ["cdf(durationMs,[1)"]) },
      "cannot measure",
    ],
    [
      { chart: "line", data: visits("day", ["count_distinct(views)"]) },
      "cannot measure",
    ],
    [
      { chart: "pie", data: visits(["day", "channel"], ["views"]) },
      "source.channel",
    ],
    [{ chart: "pie", data: visits("weekday", ["views"]) }, "hour_of_week"],
    [{ chart: "pie", data: visits("colour", ["views"]) }, "cannot be grouped"],
    [
      { chart: "pie", data: { from: "traffic.views", by: "hour_of_day" } },
      "hour_of_week",
    ],
    [
      { chart: "pie", data: { from: "traffic.bounce-rate", by: "page.path" } },
      "cannot be grouped",
    ],
    [
      { chart: "pie", data: { from: "traffic.views", by: "colour" } },
      "It can by: page.path",
    ],
    [
      {
        chart: "line",
        data: { from: "traffic.views", by: ["day", "language"] },
      },
      'takes one "by"',
    ],
    [{ chart: "line", data: { from: "traffic.revenue" } }, "There is no data"],
    [{ chart: "gauge", data: { from: "goal.total" } }, 'needs "goal"'],
    [
      { chart: "gauge", data: { from: "goal.total", goal: "Nope" } },
      'Saved: "Added"',
    ],
    [
      { chart: "funnel", data: { from: "funnel.steps", funnel: "Nope" } },
      'Saved: "Buying"',
    ],
    [
      {
        chart: "gauge",
        data: { from: "goal.total", goal: "Added" },
        site: "all",
      },
      "belongs to one site",
    ],
    [
      {
        chart: "line",
        data: { from: "events", by: "day", measures: "events", event: "nope" },
      },
      'No event "nope"',
    ],
    [
      {
        chart: "line",
        data: visits("day", ["views"], { filter: "country = US" }),
      },
      "Operators: eq",
    ],
    [{ chart: "line", data: visits("day", ["views"]), filter: 3 }, "is a text"],
    [{ chart: "line", data: visits("day", ["views"]), site: [] }, "no site"],
    [
      {
        chart: "table",
        data: visits("page", ["views"]),
        steps: [{ formula: "views - views_before", as: "d" }],
      },
      "only shows the time before",
    ],
    [
      {
        chart: "table",
        data: visits("page", ["views"]),
        steps: [{ join: "other", on: "page" }],
      },
      'There is no data "other"',
    ],
    [
      {
        chart: "table",
        data: visits("page", ["views"]),
        steps: [{ window: "rollingSum", of: "views" }],
      },
      "needs data by time",
    ],
    [
      {
        chart: "table",
        data: visits("page", ["views"]),
        steps: [{ window: "rank" }],
      },
      'needs "of"',
    ],
    [
      {
        chart: "table",
        data: visits("page", ["views"]),
        steps: [{ pivot: 1 }],
      },
      "A step is one of",
    ],
    [
      { chart: "table", data: visits("page", ["views"]), steps: ["sort"] },
      "A step is one of",
    ],
    [
      {
        chart: "line",
        data: visits(["day", "page"], ["sessions"]),
        steps: [
          { formula: "sessions * 2", as: "x" },
          { top: 2, of: "x" },
        ],
      },
      "cannot rank by x",
    ],
    [
      {
        chart: "table",
        data: visits("page", ["views"]),
        styles: { views: 3 },
      },
      "styles.views is an object",
    ],
    [
      {
        chart: "table",
        data: visits("page", ["views"]),
        styles: { views: { colour: "red" } },
      },
      "Unrecognized key",
    ],
    [
      {
        chart: "donut",
        data: visits("browser", ["views"]),
        steps: [{ sort: "-views", limit: 1 }, { share: "views" }],
      },
      "cannot be read",
    ],
  ])("explains what is wrong with %j", async (spec, message) => {
    expect(await refused(spec)).toContain(message);
  });

  it("refuses what the chart could not draw from the data", async () => {
    const data = [
      { from: "visits", by: ["browser", "os"], measures: ["sessions"] },
    ];
    expect(await refused({ chart: "treemap", data })).toContain(
      "have to add up to a whole: use views or events",
    );
    const views = await card({
      chart: "treemap",
      data: [{ ...data[0], measures: ["views"] }],
    });
    expect(views.roles).toEqual({
      hierarchy: "q1.browser q1.os",
      weight: "q1.views",
    });
    await card({
      chart: "donut",
      data: [{ from: "traffic.sessions", by: "source.channel" }],
    });
  });

  it("takes the groups of a report rather than their labels", async () => {
    const { roles } = await card({
      chart: "category-bar",
      data: [{ from: "traffic.views", by: "page.path" }],
      bind: { category: "label" },
    });
    expect(roles).toEqual({ category: "q1.category", value: "q1.value" });
  });

  it("names a calculated field", async () => {
    const spec = {
      title: "Views per session",
      chart: "category-bar",
      data: [
        { from: "visits", by: ["country"], measures: ["views", "sessions"] },
      ],
    };
    const formula = { formula: "views / sessions", as: "ratio" };
    const one = await card({ ...spec, steps: [formula] });
    expect(one.styles).toEqual({ ratio: { label: "Views per session" } });
    const own = await card({
      ...spec,
      steps: [formula],
      styles: { ratio: { label: "Depth" } },
    });
    expect(own.styles).toEqual({ ratio: { label: "Depth" } });
    const two = await card({
      ...spec,
      steps: [formula, { formula: "sessions / views", as: "back" }],
      bind: { value: ["ratio", "back"] },
    });
    expect(two.text).toContain('Give ratio, back a label with "styles"');
  });

  it("keeps the filter of the page to its own site", async () => {
    const page = { ...LAST_7_DAYS, filter: 'geo.country eq "CN"' };
    const spec = {
      id: "c",
      title: "T",
      chart: "metric",
      data: visits([], ["views"]),
    };
    const filters = async (more: object) =>
      (await make([{ ...spec, ...more }], { page })).saved[0]!.card.queries[0]!
        .context.filterDsl;
    expect(await filters({})).toBe('geo.country eq "CN"');
    expect(await filters({ site: "Blog" })).toBe("");
    expect(await filters({ filter: "none" })).toBe("");
  });

  it("reads properties of an event and cities once they are shared", async () => {
    const data = (part: object) => [{ id: "c", title: "T", ...part }];
    const products = data({
      chart: "category-bar",
      data: {
        from: "events",
        event: "add",
        by: ["prop.product"],
        measures: ["events", "avg(prop.price)"],
      },
    });
    const cities = data({
      chart: "category-bar",
      data: visits("city", ["views"]),
    });
    for (const specs of [products, cities]) {
      const { text, saved } = await make(specs);
      expect(saved).toEqual([]);
      expect(text).toContain("not shared with this assistant");
    }
    const shared = await make(products, { details: true });
    expect(shared.text).not.toContain("Error:");
    expect(shared.text).toMatch(/tee[^]*mug/);
    expect(shared.saved).toHaveLength(1);
    expect((await make(cities, { details: true })).text).toContain("Portland");

    for (const [by, measures, message] of [
      ["prop.size", ["events"], 'no property "prop.size"'],
      ["prop.code", ["events"], "as with an id"],
      ["prop.product", ["sum(prop.product)"], "is a string, not a number"],
    ] as const) {
      const { text, saved } = await make(
        data({
          chart: "table",
          data: { from: "events", event: "add", by: [by], measures },
        }),
        {
          details: true,
          page: { ...LAST_7_DAYS, from: NOW - 40 * 86_400_000 },
        },
      );
      expect(saved, by).toEqual([]);
      expect(text).toContain(message);
    }
    const { text } = await make(
      data({
        chart: "category-bar",
        data: { from: "events", by: ["prop.product"], measures: ["events"] },
      }),
      { details: true },
    );
    expect(text).toContain('with "event":"NAME"');
  });

  it("does not mix the sites of two teams", async () => {
    const sites = SITES.map((site, i) => ({ ...site, teamId: `t${i}` }));
    const { text } = await make(
      [
        {
          id: "c",
          title: "T",
          chart: "metric",
          data: { from: "traffic.views", site: sites.map(({ name }) => name) },
        },
      ],
      { sites },
    );
    expect(text).toContain("the sites of one team");
  });

  it("goes through a list in parts and keeps what works", async () => {
    const good = (id: string) => ({
      id,
      title: "T",
      chart: "metric",
      data: visits([], ["views"]),
    });
    const list = [
      good("a"),
      { ...good("b"), chart: "bar" },
      ...["c", "d", "e", "f", "g"].map(good),
    ];
    const first = await make(list, { part: { from: 0, count: 2 } });
    expect(first).toMatchObject({ failed: false, next: 2 });
    expect(first.text).toContain("card b was not made");
    const rest = await make(list, { part: { from: 2, count: 9 } });
    expect(rest.next).toBeUndefined();
    expect(rest.saved.map(({ id }) => id)).toEqual(["c", "d", "e", "f"]);
    expect(rest.text).toContain(`Only the first ${MAX_CARDS} cards`);

    expect(await make("no")).toMatchObject({ failed: true });
    expect((await make([good("1 b")])).text).toContain('needs an "id"');
    expect((await make([{ ...good("a"), id: 5 }])).text).toContain("card ?");
    await expect(
      make([good("a")], { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
  });

  it("describes every chart and all the data", () => {
    for (const word of [
      "geo-map: ",
      "traffic.visitors",
      "rollingAvg",
      "utmCampaign",
    ])
      expect(
        cardSections.charts() + cardSections.data(false) + cardSections.steps(),
      ).toContain(word);
    expect(cardsDescription(true).length).toBeLessThan(3_500);
    expect(cardQueries("nothing")).toEqual([]);
  });
});
