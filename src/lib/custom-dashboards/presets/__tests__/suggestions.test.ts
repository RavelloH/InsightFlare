// @vitest-environment node
import { describe, expect, it } from "vitest";

import { analysisOfCards } from "@/lib/custom-dashboards/editor/metric-cards";
import type { GuidedField } from "@/lib/custom-dashboards/presets/guided";
import { MAX_SUGGESTED_CARDS } from "@/lib/custom-dashboards/presets/metric-groups";
import {
  metricLabels,
  metricTitle,
} from "@/lib/custom-dashboards/presets/metric-text";
import {
  compileMetric,
  type Metric,
} from "@/lib/custom-dashboards/presets/metrics";
import {
  type Answers,
  isAnswered,
  MAX_SUGGESTIONS,
  ONE_UNIT,
  questionsOf,
  suggestMetrics,
} from "@/lib/custom-dashboards/presets/suggestions";
import { getMessages } from "@/lib/i18n/messages";

import {
  BUSINESS,
  type BusinessRow,
  fieldsOf,
  recordEvents,
  renamed,
  shownRows,
  tally,
  times,
} from "./business-events";
import { openPresetDatabase } from "./real-data";

const copy = getMessages("en").customAnalyses.metric;
const context = {
  visitors: "none",
  sessions: "none",
  pages: false,
  twins: [],
} as const;

const suggest = (
  fields: readonly GuidedField[],
  records: number,
  answers: Answers = {},
) =>
  suggestMetrics({
    eventKey: "custom:business",
    fields,
    context: { ...context, records },
    answers,
  });
const suggestFor = (rows: readonly BusinessRow[], answers?: Answers) =>
  suggest(fieldsOf(rows), rows.length, answers);

/** Every card of the suggestions whose questions are answered, as it is made
 * by the page that starts from them. */
function build(rows: readonly BusinessRow[], answers: Answers = {}) {
  const { db, env } = openPresetDatabase();
  recordEvents(db, "business", rows, 3 * 3_600_000);
  const compile = (metric: Metric) =>
    compileMetric({
      siteId: "site-a",
      eventKey: "custom:business",
      fields: fieldsOf(rows),
      metric,
      labels: metricLabels(metric, copy),
    });
  const cards = suggestFor(rows, answers)
    .filter(({ questions }) => questions.every((q) => isAnswered(q, answers)))
    .flatMap(({ metrics }) =>
      metrics.map((metric) => {
        const result = compile(metric);
        if (!result.ok)
          throw new Error(
            metricTitle(metric, copy) + JSON.stringify(result.problem),
          );
        return { ...result.card, id: "metric" };
      }),
    );
  const config = analysisOfCards("site-a", cards)!;
  return {
    titles: config?.cards.map(({ title }) => title) ?? [],
    rows: (title: string) => shownRows(env, config, title),
    async by(title: string) {
      return Object.fromEntries(
        (await shownRows(env, config, title)).map((row) => [
          row.unit ?? row.category,
          row.shown ?? row.value,
        ]),
      );
    },
  };
}
const near = (value: number) => expect.closeTo(value, 8) as number;
const share = (rows: readonly BusinessRow[], test: (row: any) => boolean) =>
  rows.filter(test).length / rows.length;

describe("the figures suggested for an event", () => {
  it("adds up real payments by currency once its questions are answered", async () => {
    const { payment } = BUSINESS;
    const open = suggestFor(payment);
    expect(questionsOf(open)).toEqual([
      {
        id: "tests:/isTest",
        kind: "tests",
        path: "/isTest",
        value: "true",
        count: 1,
      },
      expect.objectContaining({
        id: "success:/status",
        values: [
          { value: "success", events: 14 },
          { value: "failed", events: 1 },
          { value: "pending", events: 1 },
        ],
      }),
      // One order was reported twice.
      {
        id: "repeat:/orderId",
        kind: "repeat",
        path: "/orderId",
        count: 16,
        distinct: 15,
      },
    ]);
    // Everything here depends on the test record, so nothing is made yet.
    expect(build(payment).titles).toEqual([]);

    const answers = {
      "tests:/isTest": ["exclude"],
      "success:/status": ["success"],
      "repeat:/orderId": ["every"],
    };
    const made = build(payment, answers);
    const only = "only status = success and isTest ≠ true";
    await expect(made.by(`Total amount, ${only}`)).resolves.toEqual({
      CNY: near(1010.5),
      USD: near(70.25),
      JPY: 5000,
      KWD: near(1.234),
    });
    await expect(
      made.rows(
        "Share of all records with status = success, only isTest ≠ true",
      ),
    ).resolves.toMatchObject([{ matched: 13, base: 15, value: near(13 / 15) }]);
    const once = build(payment, { ...answers, "repeat:/orderId": ["once"] });
    await expect(
      once.by(`Total amount, one per orderId (latest), ${only}`),
    ).resolves.toEqual({
      CNY: near(810.5),
      USD: near(70.25),
      JPY: 5000,
      KWD: near(1.234),
    });
  });

  it("finds failed and slow requests by route without a question", async () => {
    const { api } = BUSINESS;
    expect(questionsOf(suggestFor(api))).toEqual([]);
    const made = build(api);
    const failed = (row: { status_code: number }) => row.status_code >= 500;
    await expect(
      made.by("Share of all records with status_code ≥ 500 by route"),
    ).resolves.toEqual(
      Object.fromEntries(
        Object.entries(tally(api, (row) => row.route)).map(([route, rows]) => [
          route,
          near(share(rows, failed)),
        ]),
      ),
    );
    await expect(made.by("duration_ms p95 by route")).resolves.toEqual({
      "/v1/users": near(352),
      "/v1/orders": near(362),
      "/v1/search": near(372),
      "/v1/export": near(382),
    });
  });

  it.each([
    ["as named", {}],
    ["under other names", { 等级: "k1", 课程名称: "k2", isPassed: "k3" }],
  ])(
    "finds the pass rate of a course, never a total score, %s",
    async (_, names) => {
      const { quiz } = BUSINESS;
      const named: Record<string, string> = names;
      const rows = renamed(quiz, named);
      const course = named.课程名称 ?? "课程名称";
      const passed = named.isPassed ?? "isPassed";
      const made = build(rows);
      expect(made.titles.filter((title) => title.startsWith("Total"))).toEqual(
        [],
      );
      // Without a telling name, the split is by another field.
      const split = Object.keys(named).length ? named.等级! : course;
      const at = Object.keys(named).length ? "等级" : "课程名称";
      await expect(
        made.by(`Share of all records with ${passed} = 1 by ${split}`),
      ).resolves.toEqual(
        Object.fromEntries(
          Object.entries(tally(quiz, (row) => row[at])).map(([name, group]) => [
            name,
            near(share(group, (row) => row.isPassed === "1")),
          ]),
        ),
      );
      await expect(made.by(`Average 得分 by ${split}`)).resolves.toEqual(
        Object.fromEntries(
          Object.entries(tally(quiz, (row) => row[at])).map(([name, group]) => [
            name,
            near(group.reduce((sum, row) => sum + row.得分, 0) / group.length),
          ]),
        ),
      );
    },
  );

  it.each(Object.entries(BUSINESS))(
    "offers a handful of figures for %s events, all of which can be read",
    async (_, rows: readonly BusinessRow[]) => {
      const list = suggestFor(rows);
      expect(list.length).toBeGreaterThanOrEqual(3);
      expect(list.length).toBeLessThanOrEqual(MAX_SUGGESTIONS);
      expect(list.flatMap(({ metrics }) => metrics).length).toBeLessThanOrEqual(
        MAX_SUGGESTED_CARDS,
      );
      const answers = Object.fromEntries(
        questionsOf(list).map((question) => [
          question.id,
          question.kind === "success"
            ? [question.values[0]!.value]
            : question.kind === "unit"
              ? [ONE_UNIT]
              : question.kind === "tests"
                ? ["include"]
                : ["all"],
        ]),
      );
      const made = build(rows, answers);
      expect(made.titles.length).toBe(
        list.flatMap(({ metrics }) => metrics).length,
      );
      for (const title of made.titles)
        await expect(made.rows(title), title).resolves.toBeDefined();
    },
  );

  it("shows what each account has left now, never the average of its past", async () => {
    const made = build(BUSINESS.quota);
    expect(
      made.titles.some((title) => /^(Average|Median) remaining/.test(title)),
    ).toBe(false);
    expect(
      await made.rows("Total remaining, one per account_id (latest)"),
    ).toEqual([{ value: 10_600 }]);
    expect(await made.by("Latest remaining by account_id")).toEqual({
      "acct-0": 100,
      "acct-1": 3200,
      "acct-2": 7300,
    });
  });

  it("keeps two ways that money goes apart, and asks for its unit", async () => {
    const { account } = BUSINESS;
    const [question] = questionsOf(suggestFor(account)).filter(
      ({ id }) => id === "unit:/amount",
    );
    expect(question).toMatchObject({ kind: "unit", fields: ["/direction"] });
    const one = {
      "unit:/amount": [ONE_UNIT],
      "unit:/balanceAfter": [ONE_UNIT],
    };
    await expect(
      build(account, one).by("Total amount by direction"),
    ).resolves.toEqual({ in: near(320.27), out: near(100.02) });
  });
});

describe("what only the owner knows", () => {
  const number = (path: string, values: readonly number[]): GuidedField => ({
    path,
    valueType: "number",
    events: 10,
    values: values.map((value) => ({ value, events: 1 })),
    moreValues: false,
  });
  const text = (path: string, values: readonly string[]): GuidedField => ({
    ...number(path, []),
    valueType: "string",
    values: values.map((value) => ({ value, events: 1 })),
    distinct: values.length,
  });
  const ids = (
    fields: readonly GuidedField[],
    records = 10,
    answers?: Answers,
  ) => questionsOf(suggest(fields, records, answers)).map(({ id }) => id);
  const metric = (
    id: string,
    fields: readonly GuidedField[],
    answers?: Answers,
    records = 10,
  ) =>
    suggest(fields, records, answers).find((entry) => entry.id === id)!
      .metrics[0]!;

  it("is asked for a whole amount, and not for one with decimals", () => {
    const currency = text("/currency", ["USD", "EUR"]);
    const whole = [number("/amount", [1999, 500]), currency];
    expect(ids(whole)).toEqual(["minor:/amount"]);
    expect(metric("sum:/amount", whole).unit).toEqual({
      kind: "currency",
      path: "/currency",
      minor: undefined,
    });
    for (const [said, minor] of [
      ["minor", true],
      ["major", false],
    ] as const)
      expect(
        metric("sum:/amount", whole, { "minor:/amount": [said] }).unit,
      ).toMatchObject({ minor });
    expect(ids([number("/amount", [19.99, 5]), currency])).toEqual([]);
    expect(ids([number("/amountCents", [1999]), currency])).toEqual([]);
  });

  it("is asked for the unit of money and of a bare duration", () => {
    const amount = number("/total", [5]);
    const settled = text("/settled_in", ["CNY", "JPY"]);
    expect(ids([amount, settled])).toEqual(["unit:/total"]);
    expect(
      metric("sum:/total", [amount, settled], {
        "unit:/total": ["/settled_in"],
      }).groups,
    ).toEqual([{ kind: "field", path: "/settled_in" }]);
    const latency = number("/latency", [120]);
    expect(ids([latency])).toEqual(["duration:/latency"]);
    expect(
      metric("p95:/latency", [latency], { "duration:/latency": ["s"] }).unit,
    ).toEqual({ kind: "duration", recorded: "s" });
  });

  it("is asked which records a share is taken from when some have no value", () => {
    const paid = text("/paid", ["yes", "no"]);
    expect(ids([paid], 10)).toEqual([]);
    expect(ids([paid], 40)).toEqual(["base:/paid"]);
    const share = (said: string) =>
      metric("share:/paid", [paid], { "base:/paid": [said] }, 40).share;
    expect(share("all")).toMatchObject({ base: "all" });
    expect(share("answered")).toMatchObject({ base: "answered" });
  });

  it("leaves out what would add nothing or give someone away", () => {
    const names = suggest(
      [
        text("/email", ["a@example.com", "b@example.com"]),
        text("/screen/size", ["big", "small"]),
        text("/order_id", ["1", "2"]),
        number("/timestamp_ms", [1_700_000_000_000]),
        number("/version", [3, 4]),
        number("/price", [5, 6]),
        number("/followers", [100, 200]),
      ],
      10,
    ).map(({ id }) => id);
    expect(names).toEqual(["activity", "avg:/price", "avg:/followers"]);
  });

  it("counts visitors only where every record has one", () => {
    const operations = (visitors: "all" | "some") =>
      suggestMetrics({
        eventKey: "custom:x",
        fields: [],
        answers: {},
        context: { ...context, visitors, records: 3 },
      })[0]!.metrics.map(({ operation }) => operation);
    expect(operations("all")).toEqual(["count", "visitors", "count"]);
    expect(operations("some")).toEqual(["count", "count"]);
  });

  it("asks for the scale of a price, and reads its average", async () => {
    const rows = [
      { price: 1999, currency: "USD" },
      { price: 2999, currency: "USD" },
      { price: 500, currency: "JPY" },
    ];
    const [question] = questionsOf(suggestFor(rows));
    expect(question).toMatchObject({ kind: "minor", path: "/price" });
    const { by } = build(rows, { [question!.id]: ["minor"] });
    await expect(by("Average price")).resolves.toEqual({
      USD: near(24.99),
      JPY: 500,
    });
    // One with decimals is in no cents.
    expect(
      questionsOf(suggestFor([...rows, { price: 0.5, currency: "USD" }])),
    ).toEqual([]);
  });

  it("asks for the scale of the currency that was chosen", async () => {
    const rows = [1999, 2999, 5000].map((price, index) => ({
      price,
      currency: ["USD", "USD", "EUR"][index],
      billingCurrency: ["EUR", "USD", "EUR"][index],
    }));
    // Either of the two may be meant.
    const answers = { "unit:/price": ["/currency"] };
    expect(questionsOf(suggestFor(rows)).map(({ id }) => id)).toEqual([
      "unit:/price",
    ]);
    expect(questionsOf(suggestFor(rows, answers)).map(({ id }) => id)).toEqual([
      "unit:/price",
      "minor:/price",
    ]);
    const { by } = build(rows, { ...answers, "minor:/price": ["minor"] });
    await expect(by("Average price")).resolves.toEqual({
      USD: near(24.99),
      EUR: 50,
    });
  });

  it("asks again when the chosen field is not in the records of another time", () => {
    const answers = { "unit:/price": ["/currency"] };
    const rows = [
      { price: 1999, plan: "a" },
      { price: 2999, plan: "b" },
    ];
    const [question] = questionsOf(suggestFor(rows, answers));
    expect(question).toMatchObject({ id: "unit:/price", fields: ["/plan"] });
    expect(isAnswered(question!, answers)).toBe(false);
    expect(isAnswered(question!, { "unit:/price": [ONE_UNIT] })).toBe(true);
  });

  it("asks nothing of a duration whose name says its unit", () => {
    const rows = times(4, (index) => ({ totalDurationMs: 100 * index }));
    const found = suggestFor(rows).find(({ id }) => id.startsWith("p95:"))!;
    expect(found.questions).toEqual([]);
    expect(found.metrics[0]!.unit).toEqual({
      kind: "duration",
      recorded: "ms",
    });
  });

  it("asks which field says the unit of a duration when it is not plain", async () => {
    const rows = [
      { duration: 100, quantity: 3, unit: "ms" },
      { duration: 300, quantity: 4, unit: "ms" },
      { duration: 2, quantity: 4, unit: "s" },
    ];
    const ids = (answers: Answers) =>
      suggestFor(rows, answers)
        .find(({ id }) => id === "p95:/duration")!
        .questions.map(({ id }) => id);
    expect(ids({})).toEqual(["unit:/duration"]);
    const one = { "unit:/duration": [ONE_UNIT] };
    expect(ids(one)).toEqual(["unit:/duration", "duration:/duration"]);
    const split = { "unit:/duration": ["/unit"] };
    expect(ids(split)).toEqual(["unit:/duration"]);
    const { by } = build(rows, split);
    expect(Object.keys(await by("duration p95 by unit")).sort()).toEqual([
      "ms",
      "s",
    ]);
  });

  it("averages a balance that more accounts have than a card holds", () => {
    const ids = (accounts: number, currencies: number) =>
      suggestFor(
        times(accounts * 2, (index) => ({
          account_id: "a" + (index % accounts),
          balance: index,
          currency: ["USD", "EUR", "CNY"][index % currencies],
        })),
      ).map(({ id }) => id);
    expect(ids(400, 1)).toContain("latest:/balance");
    // In cents, every account is read at once.
    expect(ids(401, 1)).toContain("avg:/balance");
    expect(ids(201, 2)).toContain("avg:/balance");
  });

  it("leaves room for other figures beside many ways of money", () => {
    const rows = times(48, (index) => ({
      amount: index + 0.5,
      price: index + 0.5,
      currency: ["USD", "EUR"][index % 2],
      direction: ["in", "out", "credit", "debit", "income", "expense"][
        index % 6
      ],
    }));
    expect(suggestFor(rows).map(({ id }) => id)).toEqual([
      "activity",
      "sum:/amount",
      "avg:/price",
      "by:/direction",
    ]);
  });

  it("keeps a name whose twin is only a number", () => {
    const rows = times(12, (index) => ({
      product: { id: (index % 2) + 1, name: ["Alpha", "Beta"][index % 2] },
    }));
    const ids = suggestMetrics({
      eventKey: "custom:business",
      fields: fieldsOf(rows),
      context: {
        ...context,
        records: rows.length,
        twins: [["/product/id", "/product/name"]],
      },
      answers: {},
    }).map(({ id }) => id);
    expect(ids).toContain("by:/product/name");
  });

  it("follows each way of money in each currency over time", async () => {
    const rows = times(12, (index) => ({
      amount: index + 0.5,
      currency: ["USD", "EUR"][index % 2],
      direction: ["in", "out"][index % 3 ? 0 : 1],
    }));
    const { titles, rows: read } = build(rows);
    const daily = titles.filter((title) =>
      title.startsWith("Total amount by Day"),
    );
    expect(daily).toEqual([
      "Total amount by Day, only direction = in",
      "Total amount by Day, only direction = out",
    ]);
    for (const [index, title] of daily.entries()) {
      const way = ["in", "out"][index];
      const found: Record<string, number> = {};
      for (const row of await read(title))
        found[String(row.unit)] =
          (found[String(row.unit)] ?? 0) + Number(row.shown ?? row.value ?? 0);
      expect(found).toEqual(
        Object.fromEntries(
          Object.entries(
            tally(
              rows.filter(({ direction }) => direction === way),
              ({ currency }) => currency,
            ),
          ).map(([code, list]) => [
            code,
            list.reduce((sum, { amount }) => sum + amount, 0),
          ]),
        ),
      );
    }
  });
});
