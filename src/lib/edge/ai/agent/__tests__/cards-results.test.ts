import { afterAll, describe, expect, it } from "vitest";

import { type AnswerCard, canSaveCard } from "@/lib/ai/conversations";
import { createCards } from "@/lib/edge/ai/agent/cards";
import { createProposals } from "@/lib/edge/ai/agent/proposals";
import { Ranges } from "@/lib/edge/ai/agent/ranges";
import type { CliResult, CliTable } from "@/lib/edge/ai/agent/table";
import { runTool } from "@/lib/edge/ai/agent/tools";

import {
  createWorld,
  LAST_7_DAYS,
  NOW,
  openCli,
  SHOP,
  SITES,
  TIME_ZONE,
} from "./world";

const world = createWorld();
afterAll(() => world.db.close());

function open() {
  const cli = openCli(world.env);
  const saved: AnswerCard[] = [];
  const common = {
    env: world.env,
    userId: "owner",
    sites: SITES,
    details: false,
    page: LAST_7_DAYS,
    timeZone: TIME_ZONE,
    now: NOW,
    signal: new AbortController().signal,
    results: cli.results,
  };
  return {
    ...cli,
    saved,
    common,
    add: (table: Partial<CliResult> & CliTable) =>
      cli.results.add({
        title: "t",
        head: "h",
        range: { from: LAST_7_DAYS.from, to: NOW },
        siteIds: [SHOP.id],
        more: false,
        notes: [],
        ...table,
      }),
    draw: (spec: object, sites = SITES) =>
      createCards({
        ...common,
        sites,
        save: (card) => saved.push(card),
      }).exec([{ id: "c", title: "T", ...spec }]),
    runJs: (code: string) =>
      runTool(
        {
          id: "1",
          type: "function",
          function: {
            name: "run_js",
            arguments: JSON.stringify({ code, why: "" }),
          },
        },
        {
          ...common,
          page: {
            siteId: SHOP.id,
            from: LAST_7_DAYS.from,
            to: LAST_7_DAYS.to,
            timeZone: TIME_ZONE,
            filter: null,
          } as never,
          failures: { calls: new Set(), lines: new Set(), inRow: 0 } as never,
          saveCard: () => undefined,
          card: () => null,
          saveProposal: () => undefined,
        },
      ),
  };
}

describe("cards of results", () => {
  it("stacks sessions by day and channel, which no query can", async () => {
    const { rows, draw, saved } = open();
    const read = await rows("traffic --by day --and channel");
    const { text, failed } = await draw({
      chart: "time-bar",
      data: [{ result: "r1" }],
      bind: { time: "day", value: "sessions", series: "channel" },
      options: { stack: "stacked" },
    });
    expect(text).toContain("Card c is ready");
    expect(text).toContain("cannot be put on a dashboard");
    expect(failed).toBe(false);
    const [card] = saved;
    expect(card).toMatchObject({
      sites: [{ id: SHOP.id, name: "Shop" }],
      window: { from: LAST_7_DAYS.from, to: NOW, interval: "day" },
      card: {
        queries: [],
        transforms: [],
        visualization: { options: { stack: "stacked" } },
      },
    });
    expect(canSaveCard(card!)).toBe(false);
    const ranges = new Ranges(NOW, TIME_ZONE);
    const cell = (x: unknown) => (x as { value: unknown }).value;
    expect(
      card!.datasets[0]!.rows.map(({ values }) => [
        ranges.dayOf(Number(cell(values.day))),
        cell(values.channel),
        cell(values.sessions),
      ]),
    ).toEqual(read.map((row) => [row.day, row.channel, row.sessions]));
  });

  it("stacks the largest of them with the rest", async () => {
    const { exec, draw, saved } = open();
    await exec("traffic --by day --and source --limit 50");
    const { text } = await draw({
      chart: "time-bar",
      data: "r1",
      steps: [{ top: 1, of: "views", other: true }],
      options: { stack: "stacked" },
    });
    expect(text).toContain("is ready");
    expect(saved[0]!.datasets[0]!.rows.length).toBeGreaterThan(7);
  });

  it("draws what code worked out, with steps", async () => {
    const { exec, runJs, draw, saved, results } = open();
    await exec("traffic --by day --and device");
    const { text } = await runJs(
      "console.log('ok'); r1.rows.map((x) => ({ day: x.day, device: x.device, per_session: x.views / x.sessions, views: x.views }))",
    );
    expect(text).toMatch(/^ok\n\n\[r2\] run_js\nShop/);
    expect(text).toContain("day | device | per_session | views");
    expect(text).toContain("Do not add up across rows: per_session.");
    expect(results.get("r2")).toMatchObject({
      range: { from: LAST_7_DAYS.from, to: NOW },
      siteIds: [SHOP.id],
    });
    const top = await draw({
      chart: "line",
      data: [{ from: "r2" }],
      steps: [{ top: 1, of: "views" }],
      bind: { time: "time", value: "views", series: "device" },
    });
    expect(top.text).toContain("is ready");
    // The steps are done, and only their result is kept.
    expect(saved[0]!.card.transforms).toEqual([]);
    expect(saved[0]!.datasets.map(({ id }) => id)).toEqual(["s1"]);
    expect(
      new Set(
        saved[0]!.datasets[0]!.rows.map(({ values }) =>
          JSON.stringify(values.device),
        ),
      ).size,
    ).toBe(1);
    const formula = await draw({
      chart: "line",
      data: "r2",
      steps: [
        { where: ["device", "=", "desktop"] },
        { formula: "views * 2", as: "double" },
      ],
    });
    expect(formula.text).toContain("is ready");
    const { text: ranked } = await draw({
      chart: "line",
      data: "r2",
      steps: [{ top: 1, of: "per_session" }],
    });
    expect(ranked).toContain("Choose the largest groups with run_js");
  });

  it("keeps only tables that come from results", async () => {
    const { exec, runJs, results } = open();
    await exec("traffic");
    for (const code of [
      "[{ a: 1 }]",
      "r1.rows; [1, 2]",
      "r1.rows; [{ a: [1] }]",
      "r1.rows; []",
    ])
      expect((await runJs(code)).text).not.toContain("[r2]");
    expect(results.ids()).toEqual(["r1"]);
    const { text } = await runJs(
      "r1.rows; [{ name: 'a', ok: true, n: NaN }, { name: 'b', views: 2 }]",
    );
    expect(text).toContain("[r2]");
    expect(results.get("r2")!.rows).toEqual([
      ["a", "true", null, null],
      ["b", null, null, 2],
    ]);
  });

  it("keeps units, parts and changes when it draws again", async () => {
    const { add, draw, runJs, results, saved } = open();
    add({
      more: true,
      columns: [
        { name: "day", key: true },
        { name: "avg_session_s" },
        { name: "views_change" },
      ],
      rows: [
        ["2026-12-21", 30, "+50%"],
        ["2026-12-22", 45, "-5%"],
      ],
    });
    const first = await draw({
      chart: "line",
      data: "r1",
      bind: { value: "avg_session_s" },
    });
    expect(first.text).toContain("[r2]");
    expect(first.text).not.toContain("in ms");
    expect(results.get("r2")!.rows[0]![1]).toBe(30);
    await draw({ chart: "line", data: "r2", bind: { value: "avg_session_s" } });
    expect(saved[1]!.datasets[0]!.rows[0]!.values).toMatchObject({
      avg_session_s: { value: 30_000 },
    });
    const { text } = await runJs("r1.rows");
    expect(text).toContain("does not have all rows");
    expect(results.get("r4")).toMatchObject({ more: true });
    // The one that was drawn before, and what code made of it, keep the unit.
    await runJs("r2.rows.map((x, i) => ({ ...x, mixed: i ? 0.5 : '+50%' }))");
    for (const id of ["r4", "r2", "r5"]) {
      const { text: drawn } = await draw({
        chart: "line",
        data: id,
        bind: { value: "views_change" },
      });
      expect(drawn).toContain("is ready");
      const [dataset] = saved.at(-1)!.datasets;
      expect(
        dataset!.columns.find((x) => x.id === "views_change"),
      ).toMatchObject({ unit: "ratio" });
      expect(dataset!.rows[0]!.values).toMatchObject({
        views_change: { value: 0.5 },
      });
      if (id === "r5")
        expect(dataset!.rows.map(({ values }) => values.mixed)).toMatchObject([
          { value: 0.5 },
          { value: 0.5 },
        ]);
    }
  });

  it("keeps the time of each result", async () => {
    const { add, draw, results, saved } = open();
    const day = 86_400_000;
    const columns = [{ name: "day", key: true }, { name: "n" }];
    const [a, b] = [LAST_7_DAYS.from, LAST_7_DAYS.from + day].map((from, i) => {
      const range = { from, to: from + day };
      add({ columns, rows: [[`2026-12-2${i + 1}`, 1]], range });
      return range;
    });
    await draw({
      chart: "line",
      data: ["r1", "r2"],
      bind: { time: "q1.day", value: "q1.n" },
    });
    expect(saved[0]!.window).toMatchObject({ from: a!.from, to: b!.to });
    expect(results.get("r3")!.range).toEqual(a);
  });

  it("joins two results of the same time", async () => {
    const { exec, draw } = open();
    await exec("traffic --by day\nevents add_to_cart --by day");
    const { text } = await draw({
      chart: "line",
      data: [
        { id: "all", result: "r1" },
        { id: "carts", result: "r2" },
      ],
      steps: [{ join: "carts", on: "day" }],
      bind: { time: "day", value: "views" },
    });
    expect(text).toContain("is ready");
  });

  it("reads what the columns are", async () => {
    const { add, draw, saved } = open();
    const name = add({
      columns: [
        { name: "source", key: true },
        { name: "session_share" },
        { name: "bounce_rate" },
        { name: "avg_session_s" },
        { name: "prop.x y", add: true },
      ],
      rows: [
        ["(direct)", "12.5%", 0.5, 30, 4],
        ["a.example", "87.5%", null, 60, 8],
      ],
    });
    const { text } = await draw({
      chart: "table",
      data: [{ id: "all", result: name }],
    });
    expect(text).toContain("is ready");
    const [dataset] = saved[0]!.datasets;
    expect(
      dataset!.columns.map(({ id, unit, role }) => [id, unit, role]),
    ).toEqual([
      ["source", null, "dimension"],
      ["session_share", "ratio", "measure"],
      ["bounce_rate", "ratio", "measure"],
      ["avg_session_s", "ms", "measure"],
      ["prop_x_y", "count", "measure"],
    ]);
    expect(dataset!.columns[0]!.dimensionIdentity).toBe("source.domain");
    expect(dataset!.rows[0]!.values).toMatchObject({
      source: { value: "" },
      session_share: { value: 0.125 },
      avg_session_s: { value: 30_000 },
    });
    expect(dataset!.rows[1]!.values.bounce_rate).toEqual({ kind: "null" });
  });

  it.each([
    [["2026-12-01 09:00", "2026-12-01 10:00"], "hour"],
    [["2026-12-01 09:00"], "hour"],
    [["2026-12-01", "2026-12-02", "2026-12-04"], "day"],
    [["2026-12-07", "2026-12-14", "2026-12-21"], "week"],
    [["2026-10", "2026-11", "2026-12"], "month"],
  ])("reads the times %s", async (times, interval) => {
    const { add, draw, saved } = open();
    add({
      columns: [{ name: "when", key: true }, { name: "n" }],
      rows: times.map((time, n) => [time, n]),
    });
    expect((await draw({ chart: "line", data: "r1" })).text).toContain("ready");
    expect(saved[0]!.window.interval).toBe(interval);
  });

  it("says what it cannot draw", async () => {
    const { add, draw } = open();
    const columns = [
      { name: "channel", key: true },
      { name: "visitors" },
      { name: "n", add: true },
    ];
    add({ columns, rows: [["a", 1, 2]] });
    add({ columns, rows: [] });
    add({
      columns,
      rows: Array.from({ length: 1001 }, (_, n) => [`c${n}`, n, n]),
    });
    add({ columns, rows: [["a", 1, 2]], range: undefined });
    add({ columns, rows: [["a", 1, 2]], siteIds: ["elsewhere"] });
    const refusal = async (spec: object) => {
      const { text, failed } = await draw({ chart: "category-bar", ...spec });
      expect(failed).toBe(true);
      return text;
    };
    expect(await refusal({ data: "r9" })).toContain('no result "r9"');
    expect(await refusal({ data: "r5" })).toContain('no result "r5"');
    expect(await refusal({ data: "r2" })).toContain("no rows");
    expect(await refusal({ data: "r3" })).toContain("1001 rows");
    expect(await refusal({ data: "r4" })).toContain('"range"');
    expect(await refusal({ data: "r1", site: "Blog" })).toContain(
      "of other sites",
    );
    expect(await refusal({ data: "r1", compare: true })).toContain(
      'no "compare"',
    );
    expect(
      await refusal({ data: ["r1", { from: "traffic.views" }] }),
    ).toContain("not both");
    expect(await refusal({ data: "r1", bind: { value: "nothing" } })).toContain(
      "channel, visitors, n",
    );
    // A visitor can come from several channels.
    expect(
      await refusal({
        chart: "donut",
        data: "r1",
        bind: { weight: "visitors" },
      }),
    ).toContain("add up to a whole");
    expect(
      (
        await draw({
          chart: "donut",
          data: "r4",
          site: "Shop",
          range: "last_7_days",
          bind: { weight: "n" },
        })
      ).text,
    ).toContain("is ready");
  });

  it("is not offered for a dashboard", async () => {
    const { add, draw, saved, common } = open();
    add({ columns: [{ name: "views" }], rows: [[3]] });
    await draw({ chart: "metric", data: "r1" });
    const { text, failed } = await createProposals({
      ...common,
      card: () => saved[0]!,
      save: () => undefined,
    }).exec([{ id: "d", kind: "dashboard", name: "D", cards: ["c"] }]);
    expect(failed).toBe(true);
    expect(text).toContain("draws a result");
  });
});

describe("times in results", () => {
  const ranges = new Ranges(NOW, TIME_ZONE);
  it("reads back what it writes", () => {
    for (const at of [LAST_7_DAYS.from, LAST_7_DAYS.from + 5 * 3_600_000])
      expect(ranges.at(ranges.hourOf(at))).toBe(at);
    expect(ranges.at(ranges.dayOf(LAST_7_DAYS.from))).toBe(LAST_7_DAYS.from);
    for (const [zone, time] of [
      ["Europe/Berlin", "2026-10-25T01:00:00Z"],
      ["America/New_York", "2026-11-01T06:00:00Z"],
    ] as const) {
      const there = new Ranges(NOW, zone);
      const second = Date.parse(time);
      expect(there.hourOf(second)).toContain("(again)");
      for (const at of [-2, -1, 0, 1].map((n) => second + n * 3_600_000))
        expect(there.at(there.hourOf(at))).toBe(at);
    }
    for (const text of ["2026-13-01", "2026-02-30", "2026-12-01 to", "12", ""])
      expect(ranges.at(text)).toBeNull();
  });
});

describe("where a result comes from", () => {
  it("is kept with what was read and what code made", async () => {
    const { exec, runJs, results } = open();
    await exec("traffic --by day");
    await runJs("r1.rows.map((x) => ({ day: x.day, sessions: 1 }))");
    expect(results.get("r1")!.meta).toMatchObject({
      nature: "observed",
      precision: "exact",
      timeZone: "Asia/Shanghai",
    });
    expect(results.get("r2")!.meta).toMatchObject({
      nature: "derived",
      precision: "unknown",
      from: ["r1"],
    });
  });
});
