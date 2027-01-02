// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { AnalysisPlan } from "@/lib/custom-dashboards/generator/plan";
import {
  type Answers,
  NO_OBJECT,
  ONE_UNIT,
  SKIP,
} from "@/lib/custom-dashboards/generator/semantics";
import {
  type BusinessRow,
  recordEvents,
  type Shown,
  shownRows,
  tally,
  times,
} from "@/lib/custom-dashboards/presets/__tests__/business-events";
import { openPresetDatabase } from "@/lib/custom-dashboards/presets/__tests__/real-data";
import { assembleAnalysis } from "@/lib/custom-dashboards/presets/analyses";
import type { Metric } from "@/lib/custom-dashboards/presets/metrics";

import { planOf, readOf } from "./support";

/** Runs that each go some way through four steps, the time counted up at each.
 * One of them says its first step twice. */
const progress: BusinessRow[] = [
  ...times(30, (run) =>
    [60, 300, 900, 1800].slice(0, 1 + (run % 4)).map((activeSeconds, step) => ({
      runId: `r${run}`,
      milestone: step + 1,
      activeSeconds,
      game: ["snake", "chess", "cards"][(run * 7) % 3],
    })),
  ).flat(),
  { runId: "r0", milestone: 1, activeSeconds: 60, game: "snake" },
];
const stores = times(60, (i) => ({
  city: ["a", "b", "c", "d", "e", "f"][i % 6],
  visits: 10 + ((i * 37) % 90),
  sales: 5.5 + ((i * 53) % 70),
  // A store without a target counts on neither side.
  ...(i % 10 ? { target_sales: 60 } : {}),
}));

const close = (value: number) => expect.closeTo(value, 6) as number;
const total = (values: readonly number[]) =>
  values.reduce((sum, value) => sum + value, 0);
/** Between the two values around the place, as the reports define it. */
function quantile(values: readonly number[], at: number) {
  const ordered = [...values].sort((a, b) => a - b);
  const place = (ordered.length - 1) * at;
  const low = ordered[Math.floor(place)]!;
  return low + (ordered[Math.ceil(place)]! - low) * (place % 1);
}

/** What the cards of a plan show, read with the SQL that a saved one runs. */
function shownBy(rows: readonly BusinessRow[], plan: AnalysisPlan) {
  const { db, env } = openPresetDatabase();
  recordEvents(db, "business", rows, 3_600_000);
  return (key: string) => {
    const card = plan.cards.find((entry) => entry.key === key);
    if (!card)
      throw new Error(
        `No ${key} among ${plan.cards.map((entry) => entry.key).join(" | ")}`,
      );
    return shownRows(env, plan.config!, card.title);
  };
}
const chartOf = (plan: AnalysisPlan, key: string) =>
  plan.cards.find((entry) => entry.key === key)?.display.id;

/** Each bin holds as many values as lie in it. */
function expectSpread(shown: readonly Shown[], values: readonly number[]) {
  expect(total(shown.map((row) => row.spread_frequency as number))).toBe(
    values.length,
  );
  for (const row of shown) {
    const { lower, upper, upperInclusive } = row.spread_bin as {
      lower: number;
      upper: number;
      upperInclusive: boolean;
    };
    expect(row.spread_frequency).toBe(
      values.filter(
        (value) =>
          value >= lower && (upperInclusive ? value <= upper : value < upper),
      ).length,
    );
  }
}

describe("steps and what is counted up on the way", () => {
  const answers: Answers = {
    "role:/milestone": ["stage"],
    "role:/activeSeconds": ["grows"],
    "unit:/activeSeconds": ["s"],
    carrier: ["/runId"],
  };
  const plan = planOf(readOf(progress), answers);
  const read = shownBy(progress, plan);
  const runs = tally(progress, ({ runId }) => runId);
  const highestOf = (rows: readonly BusinessRow[]) =>
    Math.max(...rows.map((row) => row.activeSeconds as number));
  const highest = Object.values(runs).map(highestOf);
  const reached = (rows: readonly BusinessRow[]) =>
    new Set(rows.map(({ runId }) => runId)).size;

  it("is asked about by what the values look like", () => {
    const open = planOf(readOf(progress));
    const role = (path: string) =>
      open.asked.find(({ id }) => id === `role:${path}`);
    expect(role("/milestone")).toMatchObject({
      hint: "stage",
      seen: { examples: ["1", "2", "3", "4"] },
    });
    // Four values over and over are no measurement, whatever they are called.
    expect(role("/activeSeconds")?.hint).toBeUndefined();
    expect(role("/activeSeconds")?.options.map(({ value }) => value)).toContain(
      "stage",
    );
    // Nothing is worked out from a number before somebody said what it is.
    for (const { metric } of open.cards) expect(metric.operation).toBe("count");
  });

  it("takes the highest of each, and never adds up what was counted up", async () => {
    await expect(read("grown:/activeSeconds")).resolves.toEqual([
      expect.objectContaining({ shown: quantile(highest, 0.5) * 1000 }),
    ]);
    await expect(read("grown:/activeSeconds:total")).resolves.toEqual([
      expect.objectContaining({ shown: total(highest) * 1000 }),
    ]);
    expectSpread(await read("grown:/activeSeconds:spread"), highest);
    const games = tally(Object.values(runs), (rows) => rows[0]!.game);
    const shown = await read("grown:/activeSeconds:by");
    expect(
      Object.fromEntries(shown.map((row) => [row.category, row.shown])),
    ).toEqual(
      Object.fromEntries(
        Object.entries(games).map(([game, list]) => [
          game,
          quantile(list.map(highestOf), 0.5) * 1000,
        ]),
      ),
    );
  });

  it("counts who reached each step once, in the order of the steps", async () => {
    const steps = tally(progress, ({ milestone }) => milestone);
    await expect(read("reach:/milestone")).resolves.toEqual(
      [1, 2, 3, 4].map((step) => ({
        category: step,
        reached: reached(steps[step]!),
        all: 30,
        value: close(reached(steps[step]!) / 30),
      })),
    );
    const records = await read("stage:/milestone");
    expect(records.map((row) => [row.category, row.value])).toEqual(
      [1, 2, 3, 4].map((step) => [step, steps[step]!.length]),
    );
    await expect(read("reach:/milestone:last")).resolves.toEqual([
      { value: reached(steps[4]!) },
    ]);
    const cells = await read("reach:/milestone:by");
    expect(cells).toHaveLength(12);
    for (const { category, series, value } of cells)
      expect(value).toBe(
        reached(
          progress.filter(
            ({ game, milestone }) => game === category && milestone === series,
          ),
        ),
      );
    expect(chartOf(plan, "reach:/milestone:by")).toBe("heatmap");
  });

  it("says in short what each card rests on", () => {
    const { config, cards } = plan;
    const at = cards.findIndex(({ key }) => key === "reach:/milestone");
    expect(cards[at]!.title).toBe(
      "Share that reached each milestone, one per runId",
    );
    expect(config!.cards[at]!.description).toBe(
      "As confirmed when it was made: milestone is a step, reached wherever there is a record of it; steps and running totals are counted once for each runId",
    );
  });

  it("doubts a total that its owner counts from the start again", () => {
    const restartOf = (sessions: number, carrier = "session") =>
      planOf(
        readOf(progress, {
          sessions: "all",
          distinct: { visitors: sessions, sessions },
        }),
        { ...answers, carrier: [carrier] },
      ).restart;
    // The first minute was recorded 31 times.
    expect(restartOf(12)).toEqual({
      path: "/activeSeconds",
      value: "60",
      events: 31,
      carriers: 12,
    });
    // One that says it twice is no reason to doubt the others.
    expect(restartOf(30)).toBeUndefined();
    expect(restartOf(12, "/runId")).toBeUndefined();
    expect(restartOf(12, "/game")?.carriers).toBe(3);
    expect(restartOf(12, NO_OBJECT)).toBeUndefined();
  });

  it("counts visits where the event has them, and nothing without them", () => {
    const visited = readOf(progress, { sessions: "all" });
    const { cards } = planOf(visited, { ...answers, carrier: ["session"] });
    expect(
      cards.find(({ key }) => key === "reach:/milestone:last")?.metric,
    ).toMatchObject({ operation: "sessions" });
    for (const carrier of [[NO_OBJECT], [SKIP]]) {
      const left = planOf(visited, { ...answers, carrier }).cards;
      expect(left.map(({ key }) => key)).toContain("stage:/milestone");
      expect(left.some(({ key }) => /^(reach|grown):/.test(key))).toBe(false);
    }
  });
});

describe("what is measured", () => {
  const measured: Answers = {
    "role:/visits": ["measures"],
    "unit:/visits": [ONE_UNIT],
    "role:/sales": ["measures"],
    "unit:/sales": [ONE_UNIT],
  };
  const wishes = { fields: ["/visits", "/sales", "/city"], budget: 40 };
  const pair = "related:/sales:/visits";
  const plan = planOf(
    readOf(stores),
    { ...measured, [pair]: ["show"] },
    { ...wishes, kept: ["spread:/sales:by"] },
  );
  const read = shownBy(stores, plan);
  const cities = tally(stores, ({ city }) => city);

  it("has room for how each number spreads before yes and no once more", () => {
    const rows = stores.map((row, i) => ({ ...row, opened: i % 9 > 0 }));
    const { cards } = planOf(readOf(rows), {
      "role:/sales": ["measures"],
      "unit:/sales": [ONE_UNIT],
      "role:/visits": ["measures"],
      "unit:/visits": [ONE_UNIT],
      "related:/sales:/visits": ["show"],
      "related:/visits:/sales": ["show"],
      "role:/target_sales": ["goal"],
      "goalOf:/target_sales": ["/sales"],
      "unit:/target_sales": [ONE_UNIT],
      "reached:/opened": ["true"],
    });
    const keys = cards.map(({ key }) => key);
    expect(keys).toContain("spread:/sales");
    expect(keys).toContain("spread:/visits");
    expect(keys).not.toContain("count:by:/opened");
  });

  it("shows how its values spread", async () => {
    expectSpread(
      await read("spread:/sales"),
      stores.map(({ sales }) => sales),
    );
    const boxes = await read("spread:/sales:by");
    expect(chartOf(plan, "spread:/sales:by")).toBe("box-plot");
    expect(boxes).toHaveLength(6);
    for (const box of boxes) {
      const values = cities[String(box.group)]!.map(({ sales }) => sales);
      expect(box).toMatchObject({
        spread_q1: close(quantile(values, 0.25)),
        spread_median: close(quantile(values, 0.5)),
        spread_q3: close(quantile(values, 0.75)),
      });
    }
  });

  it("sets two numbers beside each other only where that was wanted", async () => {
    const points = await read("pair:/sales:/visits");
    expect(chartOf(plan, "pair:/sales:/visits")).toBe("scatter");
    expect(points).toHaveLength(6);
    for (const { category, value, other, records } of points) {
      const rows = cities[String(category)]!;
      expect(records).toBe(rows.length);
      expect(value).toEqual(close(total(rows.map(({ sales }) => sales)) / 10));
      expect(other).toEqual(
        close(total(rows.map(({ visits }) => visits)) / 10),
      );
    }
    for (const said of [["hide"], [SKIP], undefined]) {
      const { cards } = planOf(
        readOf(stores),
        { ...measured, ...(said ? { [pair]: said } : {}) },
        wishes,
      );
      expect(cards.some(({ key }) => key.startsWith("pair:"))).toBe(false);
    }
  });

  it("holds a number against its target over the records with both", async () => {
    const goal: Answers = {
      "role:/target_sales": ["goal"],
      "goalOf:/target_sales": ["/sales"],
      "unit:/target_sales": [ONE_UNIT],
      "unit:/sales": [ONE_UNIT],
    };
    const against = planOf(readOf(stores), goal);
    const both = stores.filter((row) => "target_sales" in row);
    await expect(
      shownBy(stores, against)("goal:/target_sales"),
    ).resolves.toEqual([
      expect.objectContaining({
        value: close(total(both.map(({ sales }) => sales)) / (54 * 60)),
      }),
    ]);
    const card = against.cards.find(({ key }) => key === "goal:/target_sales")!;
    expect(card.displays.map(({ id }) => id)).toEqual([
      "metric",
      "progress",
      "bullet",
    ]);
    const none = planOf(readOf(stores), {
      ...goal,
      "goalOf:/target_sales": [NO_OBJECT],
    });
    expect(none.cards.some(({ key }) => key.startsWith("goal:"))).toBe(false);
    // What ruled it out can still be changed.
    expect(none.answered.map(({ id }) => id)).toEqual(
      expect.arrayContaining(["role:/target_sales", "goalOf:/target_sales"]),
    );
  });

  it("puts only numbers of one and the same unit together", async () => {
    const hasKind = (cards: readonly { key: string }[], kind: string) =>
      cards.some(({ key }) => key.startsWith(kind));
    const goal = {
      "role:/target_sales": ["goal"],
      "goalOf:/target_sales": ["/sales"],
    };
    const open = planOf(readOf(stores), goal);
    expect(hasKind(open.cards, "goal:")).toBe(false);
    expect(open.questions.map(({ id }) => id)).toEqual(
      expect.arrayContaining(["unit:/sales", "unit:/target_sales"]),
    );
    const unlike = planOf(readOf(stores), {
      ...goal,
      "unit:/sales": ["ms"],
      "unit:/target_sales": ["s"],
    });
    expect(hasKind(unlike.cards, "goal:")).toBe(false);
    expect(
      unlike.candidates.flatMap((entry) => (entry.unlike ? [entry] : [])),
    ).toEqual([
      expect.objectContaining({
        key: "goal:/target_sales",
        unlike: ["/sales", "/target_sales"],
      }),
    ]);

    // Each currency is held against the targets in it.
    const rows = stores.map((row, i) => ({
      ...row,
      currency: i % 3 ? "EUR" : "USD",
    }));
    const apart = planOf(readOf(rows), {
      ...goal,
      "unit:/sales": ["by:/currency"],
      "unit:/target_sales": ["by:/currency"],
      "minor:/target_sales": ["major"],
      "minor:/sales": ["major"],
    });
    expect(
      apart.cards.filter(({ key }) => key.startsWith("goal:")),
    ).toHaveLength(1);
    const shares = await shownBy(rows, apart)("goal:/target_sales");
    for (const currency of ["EUR", "USD"]) {
      const both = rows.filter(
        (row) => "target_sales" in row && row.currency === currency,
      );
      expect(shares).toContainEqual(
        expect.objectContaining({
          value: close(
            total(both.map(({ sales }) => sales)) / (both.length * 60),
          ),
        }),
      );
    }

    // Two fields that always name the same one are no difference.
    const paid = (target: string) =>
      readOf(
        stores.map(({ sales }) => ({
          actual: { amount: sales, currency: "EUR" },
          amount_goal: { target_amount: 60.5, currency: target },
        })),
      );
    const two = {
      "role:/amount_goal/target_amount": ["goal"],
      "goalOf:/amount_goal/target_amount": ["/actual/amount"],
      "unit:/actual/amount": ["by:/actual/currency"],
      "unit:/amount_goal/target_amount": ["by:/amount_goal/currency"],
    };
    expect(hasKind(planOf(paid("EUR"), two).cards, "goal:")).toBe(true);
    expect(hasKind(planOf(paid("USD"), two).cards, "goal:")).toBe(false);
    const euros = planOf(
      readOf(
        stores.map(({ city, visits, sales }) => ({
          city,
          visits,
          price: sales,
          currency: "EUR",
        })),
      ),
      {
        "role:/visits": ["measures"],
        "unit:/visits": [ONE_UNIT],
        "role:/price": ["measures"],
        "unit:/price": ["by:/currency"],
        "related:/price:/visits": ["show"],
        "related:/visits:/price": ["show"],
      },
      { fields: ["/visits", "/price", "/city"], budget: 40 },
    ).cards.find(({ key }) => key.startsWith("pair:"))!;
    expect(JSON.stringify(euros.display.recipe.styles)).toContain(
      "price (EUR)",
    );

    const beside = {
      "role:/visits": ["measures"],
      "role:/sales": ["measures"],
      [pair]: ["show"],
    };
    expect(hasKind(planOf(readOf(rows), beside, wishes).cards, "pair:")).toBe(
      false,
    );
    const mixed = planOf(
      readOf(rows),
      {
        ...beside,
        "unit:/visits": [ONE_UNIT],
        "unit:/sales": ["by:/currency"],
      },
      wishes,
    );
    expect(hasKind(mixed.cards, "pair:")).toBe(false);
    expect(mixed.candidates.some(({ unlike }) => unlike)).toBe(true);
    const timed = planOf(
      readOf(rows),
      { ...beside, "unit:/visits": ["s"], "unit:/sales": ["bytes"] },
      { ...wishes, kept: ["spread:/visits:by"] },
    );
    const stylesOf = (kind: string) =>
      JSON.stringify(
        timed.cards.find(({ key }) => key.startsWith(kind))!.display.recipe
          .styles,
      );
    expect(stylesOf("pair:")).toContain("sales (B)");
    expect(stylesOf("pair:")).toContain("visits (s)");
    // A box plot names its axis with the unit as well.
    expect(stylesOf("spread:/visits:by")).toContain("visits (s)");
  });

  it("draws a target only for a share of two figures read together", () => {
    const actual = { operation: "sum", path: "/sales" } as const;
    const target = { operation: "sum", path: "/target_sales" } as const;
    const ratio: Metric = {
      operation: "ratio",
      unit: { kind: "percent", recorded: "percent" },
      parts: [actual, target],
      conditions: [],
      groups: [],
    };
    const displays = (metric: Metric) =>
      planOf(readOf(stores), {}, { own: [{ id: "a", metric }] }).cards.find(
        ({ key }) => key === "own:a",
      )!.displays.length;
    expect(displays(ratio)).toBe(3);
    expect(displays({ ...ratio, operation: "difference" })).toBe(1);
    expect(
      displays({
        ...ratio,
        parts: [
          {
            ...actual,
            conditions: [{ path: "/city", operator: "is", values: ["a"] }],
          },
          target,
        ],
      }),
    ).toBe(1);
  });

  it("draws one currency at a time", () => {
    const rows = stores.map((row, i) => ({
      ...row,
      currency: i % 3 ? "EUR" : "USD",
    }));
    const { cards } = planOf(
      readOf(rows),
      { "role:/sales": ["adds"], "unit:/sales": ["by:/currency"] },
      { ...wishes, kept: ["size:/sales=EUR"] },
    );
    const size = cards.find(({ key }) => key.startsWith("size:/sales"))!;
    expect(size.metric.conditions).toEqual([
      { path: "/currency", operator: "is", values: ["EUR"] },
    ]);
    expect(JSON.stringify(size.display.recipe.styles)).toContain("sales (EUR)");
  });
});

it("offers only charts that can be saved, at every size", () => {
  const answers: Answers = {
    "role:/milestone": ["stage"],
    "role:/activeSeconds": ["grows"],
    "unit:/activeSeconds": ["s"],
    carrier: ["/runId"],
    "role:/target_sales": ["goal"],
    "goalOf:/target_sales": ["/sales"],
    "unit:/target_sales": [ONE_UNIT],
    "role:/sales": ["measures"],
    "unit:/sales": [ONE_UNIT],
    "role:/visits": ["measures"],
    "unit:/visits": [ONE_UNIT],
    "related:/sales:/visits": ["show"],
  };
  for (const days of [7, 90])
    for (const rows of [progress, stores])
      for (const { displays } of planOf(
        readOf(rows),
        answers,
        { budget: 40 },
        days,
      ).cards)
        for (const { id, sizes, fills, recipe } of displays) {
          expect(fills.length, id).toBeGreaterThan(0);
          for (const size of sizes)
            expect(
              assembleAnalysis(
                { type: "site", siteId: "site-a" },
                [{ id: "metric", title: "Title", size, recipe }],
                undefined,
              ),
              `${id} ${size} ${days}`,
            ).toMatchObject({ ok: true });
        }
});

it("draws a long time as an area and a short one as bars", () => {
  const first = (days?: number) =>
    planOf(readOf(stores), {}, {}, days).cards.find(
      ({ key }) => key === "count:day",
    )?.display.id;
  expect(first()).toBe("time-bar");
  expect(first(30)).toBe("time-bar");
  expect(first(90)).toBe("area");
});
