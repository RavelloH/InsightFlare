// @vitest-environment node
import { describe, expect, it } from "vitest";

import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import type { AnalysisPlan } from "@/lib/custom-dashboards/generator/plan";
import {
  type Answers,
  NO_OBJECT,
  ONE_UNIT,
  SKIP,
} from "@/lib/custom-dashboards/generator/semantics";
import {
  BUSINESS,
  type BusinessRow,
  recordEvents,
  renamed,
  shownRows,
  tally,
  times,
} from "@/lib/custom-dashboards/presets/__tests__/business-events";
import { openPresetDatabase } from "@/lib/custom-dashboards/presets/__tests__/real-data";
import type { Metric } from "@/lib/custom-dashboards/presets/metrics";

import { answerAll, emptyCellsOf, planOf, readOf } from "./support";

const keys = (plan: AnalysisPlan) => plan.cards.map(({ key }) => key).sort();
const open = (plan: AnalysisPlan) => plan.questions.map(({ id }) => id).sort();
const near = (value: number) => expect.closeTo(value, 6) as number;
const sum = (rows: readonly any[], key: string) =>
  rows.reduce((total: number, row) => total + row[key], 0);

/** What the cards of a plan show, read with the SQL that a saved one runs. */
function shownBy(rows: readonly BusinessRow[], plan: AnalysisPlan) {
  const { db, env } = openPresetDatabase();
  recordEvents(db, "business", rows, 3 * 3_600_000);
  const read = (key: string) => {
    const card = plan.cards.find((entry) => entry.key === key);
    if (!card) throw new Error(`No ${key} among ${keys(plan).join(" | ")}`);
    return shownRows(env, plan.config!, card.title);
  };
  return {
    one: async (key: string) => {
      const [row, ...more] = await read(key);
      expect(more).toEqual([]);
      return row?.shown ?? row?.value;
    },
    by: async (key: string) =>
      Object.fromEntries(
        (await read(key)).map((row) => [
          row.category ?? row.unit,
          row.shown ?? row.value,
        ]),
      ),
  };
}

describe("without an answer", () => {
  it.each(Object.entries(BUSINESS))(
    "%s has figures that hold whatever its fields mean",
    (_, rows) => {
      const plan = planOf(readOf(rows));
      expect(plan.config?.cards).toHaveLength(plan.cards.length);
      expect(keys(plan)).toEqual(
        expect.arrayContaining(["count", "count:day"]),
      );
      for (const { metric } of plan.cards) {
        expect(["count", "distinct"]).toContain(metric.operation);
        expect(metric.conditions).toEqual([]);
      }
    },
  );

  it.each(Object.entries(BUSINESS))(
    "%s fills its rows at every width, before and after the answers",
    (_, rows) => {
      const read = readOf(rows);
      const said = answerAll(read, ({ hint, options }) => [
        hint ?? options[0]!.value,
      ]);
      for (const { cards, config } of [planOf(read), said.plan])
        // Two cards are not enough for a row of six.
        if (cards.length > 2)
          expect(emptyCellsOf(config!.layout)).toEqual([0, 0, 0]);
    },
  );

  it("counts an event without any property", () => {
    const plan = planOf(readOf(times(5, () => ({}))));
    expect(keys(plan)).toEqual(["count", "count:day"]);
    expect(plan.questions).toEqual([]);
    expect(plan.directions).toEqual(["activity"]);
  });

  it("names visitors only where every record has one", () => {
    const rows = BUSINESS.job;
    expect(keys(planOf(readOf(rows, { visitors: "some" })))).not.toContain(
      "visitors",
    );
    expect(keys(planOf(readOf(rows, { visitors: "all" })))).toContain(
      "visitors",
    );
  });

  it("takes no name for an answer", () => {
    const plan = planOf(readOf(BUSINESS.quota));
    expect(plan.questions.find(({ id }) => id === "role:/remaining")).toEqual(
      expect.objectContaining({ hint: "stands" }),
    );
    expect(keys(plan)).toEqual(["count", "count:day"]);
  });
});

describe("with its answers", () => {
  it("counts an order once, and adds up only one currency at a time", async () => {
    const { payment } = BUSINESS;
    const read = readOf(payment);
    const first: Answers = { "role:/amount": ["adds"] };
    // What a figure needs is asked once it is known what the number is.
    expect(open(planOf(read))).not.toContain("unit:/amount");
    expect(open(planOf(read, first))).toEqual(
      expect.arrayContaining([
        "unit:/amount",
        "repeat:/orderId",
        "reached:/status",
        "tests:/isTest",
      ]),
    );
    const answers: Answers = {
      ...first,
      "unit:/amount": ["by:/currency"],
      "repeat:/orderId": ["once"],
      "reached:/status": ["success"],
      "tests:/isTest": ["exclude"],
    };
    const plan = planOf(read, answers);
    const paid = [
      ...new Map(payment.map((row) => [row.orderId, row])).values(),
    ].filter(({ status, isTest }) => status === "success" && !isTest);
    const shown = shownBy(payment, plan);
    await expect(shown.by("total:/amount")).resolves.toEqual(
      Object.fromEntries(
        Object.entries(tally(paid, ({ currency }) => currency)).map(
          ([currency, rows]) => [currency, near(sum(rows, "amount"))],
        ),
      ),
    );
    const total = plan.cards.find(({ key }) => key === "total:/amount")!;
    expect(total.display.id).toBe("table");
    // What a card shows of its title tells two currencies apart.
    const starts = plan.cards
      .filter(({ key }) => key.startsWith("total:"))
      .map(({ title }) => title.slice(0, 30));
    expect(new Set(starts).size).toBe(starts.length);
    expect(starts).toContain("Total amount by Day · CNY, one");
    expect(
      plan.cards.every(({ title }) => title.includes("isTest ≠ true")),
    ).toBe(true);
    // A narrow card cuts its title, so its axis says the currency as well.
    const byMethod = plan.cards.find(
      ({ key }) => key === "total:/amount:by=CNY",
    )!;
    expect(JSON.stringify(byMethod.display.recipe.styles)).toContain(
      "Total amount · CNY",
    );
    // No card puts the amounts of two currencies on one axis.
    for (const { metric, display } of plan.cards)
      if (metric.path === "/amount" && display.id !== "table")
        expect(metric.conditions).toContainEqual(
          expect.objectContaining({ path: "/currency", operator: "is" }),
        );
    await expect(shown.one("count")).resolves.toBe(
      payment.filter(({ isTest }) => !isTest).length,
    );
    const every = planOf(read, { ...answers, "repeat:/orderId": ["every"] });
    await expect(
      shownBy(payment, every).by("total:/amount"),
    ).resolves.toMatchObject({ CNY: near(1010.5) });
  });

  it("reads how long requests take, and never a mean of their codes", async () => {
    const { api } = BUSINESS;
    const plan = planOf(readOf(api), {
      "role:/duration_ms": ["measures"],
      "unit:/duration_ms": ["ms"],
      "reached:/status_code": ["500"],
    });
    const shown = shownBy(api, plan);
    await expect(shown.one("average:/duration_ms")).resolves.toEqual(
      near(sum(api, "duration_ms") / api.length),
    );
    const ordered = api
      .map(({ duration_ms }) => duration_ms)
      .sort((a, b) => a - b);
    // Between the two values around the place, as the report defines it.
    const place = (ordered.length - 1) * 0.95;
    const low = ordered[Math.floor(place)]!;
    await expect(shown.one("p95:/duration_ms")).resolves.toEqual(
      near(low + (ordered[Math.ceil(place)]! - low) * (place % 1)),
    );
    await expect(shown.by("count:by:/route")).resolves.toEqual(
      Object.fromEntries(
        Object.entries(tally(api, ({ route }) => route)).map(
          ([route, rows]) => [route, rows.length],
        ),
      ),
    );
    await expect(shown.one("share:/status_code")).resolves.toEqual(
      near(
        api.filter(({ status_code }) => status_code === 500).length /
          api.length,
      ),
    );
    for (const { metric } of plan.cards)
      expect(metric.path).not.toBe("/status_code");
  });

  it.each([
    ["as named", {}],
    [
      "under other names",
      { account_id: "a", used: "使用/量", limit: "c", remaining: "d" },
    ],
  ])("tells a snapshot from records on their own, %s", async (_, names) => {
    const { quota } = BUSINESS;
    const name = (key: string) => (names as Record<string, string>)[key] ?? key;
    const rows = renamed(quota, names);
    const path = `/${name("remaining")}`;
    const read = readOf(rows);
    const wishes = { fields: [path, `/${name("account_id")}`] };
    const stands: Answers = {
      [`role:${path}`]: ["stands"],
      [`unit:${path}`]: [ONE_UNIT],
      object: [`/${name("account_id")}`],
      [`addable:${path}`]: ["yes"],
    };
    const last = Object.values(
      tally(quota, ({ account_id }) => account_id),
    ).map((list) => list.at(-1)!);
    const plan = planOf(read, stands, wishes);
    const shown = shownBy(rows, plan);
    await expect(shown.one(`standing:${path}`)).resolves.toBe(
      sum(last, "remaining"),
    );
    await expect(shown.by(`latest:${path}`)).resolves.toEqual(
      Object.fromEntries(
        last.map(({ account_id, remaining }) => [account_id, remaining]),
      ),
    );
    // How much was left on an earlier day is not recorded, and says so.
    expect(plan.candidates).toContainEqual(
      expect.objectContaining({
        key: `standing:${path}:day`,
        state: "unsupported",
        reason: "asOf",
      }),
    );
    // What can be looked at does not change with what is said.
    expect(plan.directions).toEqual(planOf(read, {}, wishes).directions);
    const apart = planOf(read, { ...stands, [`addable:${path}`]: ["no"] });
    expect(keys(apart)).not.toContain(`standing:${path}`);
    const single = planOf(read, { ...stands, object: [NO_OBJECT] }, wishes);
    expect(keys(single)).not.toContain(`latest:${path}`);
    const measured = planOf(
      read,
      { [`role:${path}`]: ["measures"], [`unit:${path}`]: [ONE_UNIT] },
      wishes,
    );
    await expect(
      shownBy(rows, measured).one(`average:${path}`),
    ).resolves.toEqual(near(sum(quota, "remaining") / quota.length));
  });

  it("keeps the weights of two units apart", async () => {
    const { shipment } = BUSINESS;
    const plan = planOf(
      readOf(shipment),
      { "role:/weight": ["adds"], "unit:/weight": ["by:/weightUnit"] },
      { fields: ["/weight"] },
    );
    await expect(shownBy(shipment, plan).by("total:/weight")).resolves.toEqual(
      Object.fromEntries(
        Object.entries(tally(shipment, ({ weightUnit }) => weightUnit)).map(
          ([unit, rows]) => [unit, near(sum(rows, "weight"))],
        ),
      ),
    );
  });
});

describe("changing one's mind", () => {
  const read = readOf(BUSINESS.payment);
  const answers: Answers = {
    "role:/amount": ["adds"],
    "unit:/amount": ["by:/currency"],
    "repeat:/orderId": ["once"],
    "reached:/status": ["success"],
    "tests:/isTest": ["include"],
  };

  it("leaves out only what depends on a skipped question", () => {
    const plan = planOf(read, { ...answers, "unit:/amount": [SKIP] });
    expect(keys(plan).filter((key) => key.includes("/amount"))).toEqual([]);
    expect(keys(plan)).toEqual(
      expect.arrayContaining(["count", "share:/status"]),
    );
    expect(open(plan)).not.toContain("unit:/amount");
    expect(
      plan.candidates.find(({ key }) => key === "total:/amount")?.state,
    ).toBe("skipped");
  });

  it("changes only the figures that rest on the answer", () => {
    const figures = (said: Answers) =>
      new Map(
        planOf(read, said, { budget: 40 }).cards.map(({ key, metric }) => [
          key,
          JSON.stringify(metric),
        ]),
      );
    const before = figures(answers);
    const after = figures({ ...answers, "repeat:/orderId": ["every"] });
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    const changed = [...before.keys()].filter(
      (key) => before.get(key) !== after.get(key),
    );
    expect(changed.length).toBeGreaterThan(0);
    for (const key of changed) expect(key).toMatch(/^total:\/amount/);
  });

  it("asks again when an answer is no longer offered", () => {
    const rows = BUSINESS.payment.map(({ currency: _, ...row }) => row);
    const plan = planOf(readOf(rows), answers);
    expect(open(plan)).toContain("unit:/amount");
    expect(keys(plan)).not.toContain("total:/amount");
  });

  it("keeps what was confirmed with each card that rests on it", () => {
    const about = (said: Answers) => {
      const { cards, config } = planOf(read, said, { budget: 40 });
      expect(dashboardConfigV2Schema.parse(config)).toEqual(config);
      return new Map(
        cards.map(({ key }, index) => [key, config!.cards[index]!.description]),
      );
    };
    const before = about(answers);
    // A count holds whatever the fields mean.
    expect(before.get("count")).toBe("");
    expect(before.get("share:/status")).toBe(
      "As confirmed when it was made: status counts as reached with success; records with isTest = true count",
    );
    expect(before.get("total:/amount")).toBe(
      "As confirmed when it was made: amount is an amount that each record adds; the unit of amount is given by currency; each orderId counts once, with its latest record; status counts as reached with success; records with isTest = true count",
    );
    const after = about({ ...answers, "repeat:/orderId": ["every"] });
    expect(after.get("total:/amount")).toContain(
      "every record counts, also where orderId repeats",
    );
    expect(after.get("share:/status")).toBe(before.get("share:/status"));
  });

  it("says only whole facts where there is room for some", () => {
    const long = "x".repeat(150);
    const rows = BUSINESS.payment.map((row, index) => ({
      ...row,
      status: `${long}${index % 4}`,
    }));
    const plan = planOf(
      readOf(rows),
      {
        ...answers,
        "reached:/status": [0, 1, 2].map((end) => `${long}${end}`),
      },
      { budget: 40 },
    );
    expect(plan.config).not.toBeNull();
    for (const { description } of plan.config!.cards) {
      expect(description.length).toBeLessThanOrEqual(500);
      if (description.includes("reached")) expect(description).toContain("2");
    }
  });

  it("removes, draws and adds single cards", () => {
    const plan = planOf(read, answers, {
      removed: ["count:day"],
      core: ["share:/status"],
      drawn: {
        "count:by:/method": { display: "table", size: "tall" },
        "share:/status": { size: "cube" },
      },
      own: [
        {
          id: "mine",
          metric: {
            operation: "distinct",
            path: "/orderId",
            conditions: [],
            groups: [],
            unit: { kind: "none" },
          },
        },
      ],
    });
    const at = (key: string) => plan.cards.find((card) => card.key === key);
    expect(at("count:day")).toBeUndefined();
    expect(at("own:mine")?.size).toBe("cube");
    expect(at("count:by:/method")).toMatchObject({
      size: "tall",
      display: { id: "table" },
    });
    // A size it cannot be read at is not taken.
    expect(at("share:/status")?.size).toBe("fat");
    expect(plan.cards[0]!.key).toBe("share:/status");
  });

  it("keeps a card while others come and go, and what was asked for", () => {
    const plan = planOf(read, answers);
    expect(plan.config!.cards.map(({ id }) => id)).toEqual(
      plan.cards.map(({ id }) => id),
    );
    expect(plan.config!.layout.items.map(({ cardId }) => cardId)).toEqual(
      plan.cards.map(({ id }) => id),
    );
    const ids = (from: AnalysisPlan) =>
      new Map(from.cards.map(({ key, id }) => [key, id]));
    const before = ids(plan);
    const left = plan.omitted.find(({ reason }) => reason !== "same")!;
    const more = planOf(read, answers, { kept: [left.key] });
    expect(keys(more)).toEqual([...keys(plan), left.key].sort());
    for (const [key, id] of before) expect(ids(more).get(key)).toBe(id);
    const fewer = ids(planOf(read, answers, { removed: ["count"] }));
    for (const [key, id] of fewer)
      if (before.has(key)) expect(id).toBe(before.get(key));
  });

  it("looks at what was picked", () => {
    const wide = readOf(BUSINESS.wide);
    const plan = planOf(wide, {}, { fields: ["/m40"] });
    expect(open(plan)).toContain("role:/m40");
    expect(open(planOf(wide))).not.toContain("role:/m40");
    // The number of questions does not follow the number of fields.
    expect(planOf(wide).questions.length).toBeLessThanOrEqual(4);
    const offered = planOf(wide).fields.numbers;
    expect(offered).toContainEqual({ path: "/m40", chosen: false });
    expect(offered.filter(({ chosen }) => chosen)).toHaveLength(3);
    expect(plan.fields.numbers.filter(({ chosen }) => chosen)).toEqual([
      { path: "/m40", chosen: true },
    ]);
    const only = planOf(wide, {}, { directions: ["activity"] });
    expect(only.questions).toEqual([]);
    expect(only.directions).toContain("numbers");
  });
});

describe("an event of names and places", () => {
  const targets = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"];
  const links = Array.from({ length: 240 }, (_, i) => {
    const at = Math.floor(((i * 37) % 240) ** 2 / 4800);
    return {
      country: ["US", "US", "DE", "FR"][i % 4],
      destination: `https://${targets[at]}.example.net/some/longer/path`,
      device: ["mobile", "desktop"][i % 2],
      form: ["path", "subdomain"][(i * 7) % 3 ? 0 : 1],
      hostname: ["example.com", "go.example.com", "x.example.com"][i % 3],
      link_name: `link-${targets[at]}`,
      referrer: ["direct", "google.com", "reddit.com", "t.co"][(i * 5) % 4],
    };
  });
  const read = readOf(links, { twins: [["/destination", "/link_name"]] });
  const keysOf = (fields?: readonly string[]) =>
    planOf(read, {}, fields ? { fields } : {}).cards.map(({ key }) => key);

  it("is split by what tells most first, and by each thing once", () => {
    const keys = keysOf();
    expect(keys).toContain("count:by:/link_name");
    expect(keys).toContain("count:by:/referrer");
    expect(keys).toContain("count:by:/country");
    expect(keys.some((key) => key.includes("/destination"))).toBe(false);
    const list = planOf(read).cards.find(
      ({ key }) => key === "count:by:/link_name",
    )!;
    expect(list.title).toBe("Records by link_name and destination");
    expect(list.displays.map(({ id }) => id)).toEqual(["table"]);
    // Two at once begin with the one that the rest is about.
    expect(keys.find((key) => /^count:by:\/[a-z_]+:\//.test(key))).toMatch(
      /^count:by:\/link_name:/,
    );
    const { splits } = planOf(read).fields;
    expect(splits.map(({ path }) => path)).toEqual(
      expect.arrayContaining(["/destination", "/device"]),
    );
    // It is there, beside the name that it belongs to.
    expect(splits.find(({ path }) => path === "/destination")?.chosen).toBe(
      true,
    );
    expect(splits.filter(({ chosen }) => chosen)).toHaveLength(6);
  });

  it("lists many groups in a table, which has bars of its own", async () => {
    const { db, env } = openPresetDatabase();
    recordEvents(db, "business", links, 3_600_000);
    const { cards, config } = planOf(read);
    const shown = await shownRows(
      env,
      config!,
      cards.find(({ key }) => key === "count:by:/link_name")!.title,
    );
    const counted = tally(links, (row) => row.link_name);
    // Each with where it leads to, and none left out.
    expect(shown).toHaveLength(Object.keys(counted).length);
    for (const row of shown) {
      const rows = counted[String(row.category)]!;
      expect(row.value).toBe(rows.length);
      expect(row.series).toBe(rows[0]!.destination);
    }
    expect(shown.map((row) => row.value)).toEqual(
      shown.map((row) => Number(row.value)).sort((a, b) => b - a),
    );
    const alone = planOf(read, {}, { fields: ["/link_name"] }).cards.find(
      ({ key }) => key === "count:by:/link_name",
    )!;
    expect(alone.title).toBe("Records by link_name");
    expect(alone.displays.map(({ id }) => id).slice(0, 2)).toEqual([
      "table",
      "category-bar",
    ]);
  });

  it("writes addresses without their beginning", () => {
    expect(keysOf(["/destination"])).toContain("count:by:/destination");
    const table = planOf(read, {}, { fields: ["/destination"] })
      .cards.find(({ key }) => key === "count:by:/destination")!
      .displays.find(({ id }) => id === "table")!;
    expect(JSON.stringify(table.recipe.styles)).toContain(
      '"valueDisplay":"link"',
    );
    // Long names are cut off in one column.
    expect(table.fills).toEqual(["bigCube"]);
  });
});

it("never offers personal values", () => {
  const rows = times(20, (i) => ({
    email: `a${i % 3}@example.test`,
    phone: `1380000000${i % 3}`,
    plan: ["a", "b"][i % 2],
  }));
  const plan = planOf(readOf(rows));
  const all = JSON.stringify([plan.questions, plan.cards, plan.candidates]);
  expect(all).not.toMatch(/email|phone|example\.test/);
});

describe("records that are hard to read", () => {
  it("keeps currencies apart in a figure of one's own", () => {
    const own = (unit: Metric["unit"]) =>
      planOf(
        readOf(BUSINESS.payment),
        {},
        {
          own: [
            {
              id: "fees",
              metric: {
                operation: "max",
                path: "/fee",
                conditions: [],
                groups: [{ kind: "field", path: "/method" }],
                unit,
              },
            },
          ],
        },
      );
    const named = own({ kind: "currency", path: "/currency", minor: false });
    expect(named.cards.find(({ key }) => key === "own:fees")?.display.id).toBe(
      "table",
    );
    // One that cannot be worked out says why, and is not just missing.
    const gone = own({ kind: "currency", path: "/gone", minor: false });
    expect(keys(gone)).not.toContain("own:fees");
    expect(gone.candidates).toContainEqual(
      expect.objectContaining({
        key: "own:fees",
        state: "unsupported",
        problem: expect.anything(),
      }),
    );
  });

  it("counts what is there when there is nothing or one record", async () => {
    expect(keys(planOf(readOf([])))).toEqual(["count", "count:day"]);
    const rows = [{ amount: 5, status: "success" }];
    const plan = planOf(readOf(rows));
    await expect(shownBy(rows, plan).one("count")).resolves.toBe(1);
  });

  it("never adds money that came in to money that went out", async () => {
    const rows = times(12, (i) => ({
      amount: i % 4 === 3 ? 7.5 : 20 + i,
      kind: i % 4 === 3 ? "refund" : "sale",
    }));
    const { plan } = answerAll(readOf(rows), ({ id, options }) =>
      id === "role:/amount" ? ["adds"] : [options[0]!.value],
    );
    await expect(shownBy(rows, plan).by("total:/amount")).resolves.toEqual(
      Object.fromEntries(
        Object.entries(tally(rows, ({ kind }) => kind)).map(([way, list]) => [
          way,
          near(sum(list, "amount")),
        ]),
      ),
    );
    for (const { key, metric, display } of plan.cards)
      if (key.startsWith("total:")) {
        expect(metric.groups).toContainEqual({ kind: "field", path: "/kind" });
        expect(display.id).not.toMatch(/stacked/);
      }
  });

  it("takes the state after a change for how something stands", async () => {
    const { orderStatus } = BUSINESS;
    const { plan } = answerAll(readOf(orderStatus), ({ id, options }) => [
      id === "object" ? "/orderId" : options[0]!.value,
    ]);
    const last = new Map(orderStatus.map((row) => [row.orderId, row.to]));
    await expect(shownBy(orderStatus, plan).by("state:/to")).resolves.toEqual(
      Object.fromEntries(
        Object.entries(tally([...last.values()], (to) => to)).map(
          ([to, list]) => [to, list.length],
        ),
      ),
    );
    expect(keys(plan).join()).not.toMatch(/(state|share):\/from/);
  });

  it("makes no breakdown of lists or of a value for each record", () => {
    const rows = times(200, (i) => ({
      tags: ["a", "b"],
      trace: `t-${i}`,
      plan: ["a", "b", "c"][i % 3],
    }));
    const all = planOf(readOf(rows)).candidates.map(({ key }) => key);
    expect(all).toContain("count:by:/plan");
    expect(all.filter((key) => /tags|trace/.test(key))).toEqual([]);
  });
});
