// @vitest-environment node
/** Figures of two events, and the latest value of each of many objects. */
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { analysisOfCards } from "@/lib/custom-dashboards/editor/metric-cards";
import {
  compileMetric,
  type Metric,
} from "@/lib/custom-dashboards/presets/metrics";
import type { Env } from "@/lib/edge/types";

import {
  BUSINESS,
  type BusinessRow,
  fieldsOf,
  recordEvents,
  shownRows,
  times,
} from "./business-events";
import { openPresetDatabase } from "./real-data";

let db: DatabaseSync;
let env: Env;
beforeEach(() => {
  ({ db, env } = openPresetDatabase());
});
afterEach(() => db.close());

const { payment, refund, quota } = BUSINESS;
const REFUND = "custom:refund";
const labels = {
  title: "Metric",
  raw: (title: string) => title,
  share: "Share",
  matched: "Matched",
  base: "Of",
};
type Asked = Partial<Metric> & Pick<Metric, "operation">;

const compile = (
  rows: readonly BusinessRow[],
  asked: Asked,
  others: Readonly<Record<string, readonly BusinessRow[]>> = {},
) =>
  compileMetric({
    siteId: "site-a",
    eventKey: "custom:first",
    fields: fieldsOf(rows),
    others: Object.fromEntries(
      Object.entries(others).map(([key, list]) => [key, fieldsOf(list)]),
    ),
    metric: {
      conditions: [],
      groups: [],
      unit: { kind: "none" },
      ...asked,
    },
    labels,
  });

/** One figure per group, read from the database. */
async function figures(
  rows: readonly BusinessRow[],
  asked: Asked,
  others: Readonly<Record<string, readonly BusinessRow[]>> = {},
) {
  recordEvents(db, "first", rows);
  for (const [key, list] of Object.entries(others))
    recordEvents(db, key.slice("custom:".length), list);
  const made = compile(rows, asked, others);
  if (!made.ok) throw new Error(JSON.stringify(made.problem));
  const config = analysisOfCards("site-a", [made.card])!;
  const shown = await shownRows(env, config, made.card.title);
  return Object.fromEntries(
    shown.map((row) => [
      ["unit", "category", "series"]
        .filter((name) => name in row)
        .map((name) => row[name])
        .join(" "),
      row.shown ?? row.value,
    ]),
  );
}

const paid = {
  path: "/status",
  operator: "is",
  values: ["success"],
} as const;
const byCurrency = [{ kind: "field", path: "/currency" }] as const;
const EVENTS = { [REFUND]: refund };

describe("two events", () => {
  it("divides the orders refunded by the orders paid", async () => {
    // o1, o2, o4, o6 and o8, of the thirteen orders that were paid.
    const rate = await figures(
      payment,
      {
        operation: "ratio",
        conditions: [paid],
        parts: [
          { operation: "distinct", path: "/orderId", event: REFUND },
          { operation: "distinct", path: "/orderId" },
        ],
      },
      EVENTS,
    );
    expect(rate[""]).toBeCloseTo(5 / 13, 7);
  });

  it("divides amounts by currency, at zero where nothing was refunded", async () => {
    const shares = await figures(
      payment,
      {
        operation: "ratio",
        conditions: [paid],
        groups: byCurrency,
        unit: { kind: "percent", recorded: "ratio" },
        parts: [
          { operation: "sum", path: "/amount", event: REFUND },
          { operation: "sum", path: "/amount" },
        ],
      },
      EVENTS,
    );
    expect(Object.keys(shares).sort()).toEqual(["CNY", "JPY", "KWD", "USD"]);
    expect(shares.CNY).toBeCloseTo(30 / 2009.5, 7);
    expect(shares.USD).toBeCloseTo(5.5 / 70.25, 7);
    expect(shares.JPY).toBeCloseTo(0.2, 7);
    expect(shares.KWD).toBe(0);
  });

  it("takes one event's amounts off another's, in each currency", async () => {
    const kept = await figures(
      payment,
      {
        operation: "difference",
        conditions: [paid],
        unit: { kind: "currency", path: "/currency", minor: false },
        parts: [
          { operation: "sum", path: "/amount" },
          { operation: "sum", path: "/amount", event: REFUND },
        ],
      },
      EVENTS,
    );
    expect(kept).toEqual({ CNY: 1979.5, USD: 64.75, JPY: 4000, KWD: 1.234 });
  });

  it("counts what only the other event has", async () => {
    await expect(
      figures(
        [{ plan: "a" }, { plan: "a" }],
        {
          operation: "ratio",
          parts: [
            { operation: "distinct", path: "/ticket", event: REFUND },
            { operation: "count" },
          ],
        },
        { [REFUND]: [{ ticket: 7 }, { ticket: 7 }, { ticket: 8 }] },
      ),
    ).resolves.toEqual({ "": 1 });
  });

  it("divides the minor units of a currency that only one event has", async () => {
    const left = await figures(
      [{ amount: 1999, currency: "USD" }],
      {
        operation: "difference",
        unit: { kind: "currency", path: "/currency", minor: true },
        parts: [
          { operation: "sum", path: "/amount" },
          { operation: "sum", path: "/amount", event: REFUND },
        ],
      },
      {
        [REFUND]: [
          { amount: 999, currency: "USD" },
          { amount: 500, currency: "JPY" },
        ],
      },
    );
    expect(left).toEqual({ USD: 10, JPY: -500 });
  });

  it("keeps a group that only the other event has", async () => {
    const left = await figures(
      [{ plan: "a" }, { plan: "a" }, { plan: "b" }],
      {
        operation: "difference",
        groups: [{ kind: "field", path: "/plan" }],
        parts: [
          { operation: "count" },
          { operation: "count", event: "custom:cancel" },
        ],
      },
      { "custom:cancel": [{ plan: "a" }, { plan: "c" }] },
    );
    expect(left).toEqual({ a: 1, b: 1, c: -1 });
  });

  it("takes the groups of two other events from those events", async () => {
    const asked = {
      operation: "difference",
      groups: [{ kind: "field", path: "/plan" }],
      parts: [
        { operation: "count", event: "custom:start" },
        { operation: "count", event: "custom:stop" },
      ],
    } as const;
    const others = {
      "custom:start": [{ plan: "a" }, { plan: "a" }, { plan: "b" }],
      "custom:stop": [{ plan: "b" }],
    };
    // A plan is a number here, which neither of the two is read by.
    await expect(figures([{ plan: 1 }], asked, others)).resolves.toEqual({
      a: 2,
      b: 0,
    });
    for (const without of ["custom:start", "custom:stop"])
      expect(
        compile([{ plan: 1 }], asked, { ...others, [without]: [{ n: 1 }] }),
      ).toEqual({
        ok: false,
        problem: { code: "otherGroup", path: "/plan", event: without },
      });
  });

  const reached = {
    operation: "count",
    conditions: [{ path: "/ok", operator: "is", values: ["true"] }],
  } as const;
  it.each([
    ["events", [{ operation: "count" }, { operation: "count", event: REFUND }]],
    ["parts of one event", [reached, reached]],
  ] as const)(
    "reads as many groups of two %s as a card has reads for",
    async (_, parts) => {
      const plans = (count: number) =>
        times(count, (index) => ({ plan: "p" + index, ok: index % 2 === 0 }));
      const asked = {
        operation: "ratio",
        groups: [{ kind: "field", path: "/plan" }],
        parts,
      } as const;
      // Read beside the period before, for which no reads are left.
      const found = await figures(plans(200), asked, { [REFUND]: plans(200) });
      expect(Object.keys(found)).toHaveLength(200);
      expect(found.p0).toBe(1);
      expect(
        compile(plans(201), asked, { [REFUND]: plans(201) }),
      ).toMatchObject({
        ok: false,
        problem: { code: "tooManyGroups", count: 201, limit: 200 },
      });
    },
  );

  it("never takes one currency off another", async () => {
    const of = (currency: string) => ({
      operation: "sum" as const,
      path: "/amount",
      conditions: [
        { path: "/currency", operator: "is" as const, values: [currency] },
      ],
    });
    const rows = [
      { amount: 100, currency: "USD" },
      { amount: 10, currency: "EUR" },
    ];
    for (const operation of ["difference", "ratio"] as const)
      for (const event of [{}, { event: REFUND }])
        expect(
          compile(
            rows,
            { operation, parts: [of("USD"), { ...of("EUR"), ...event }] },
            { [REFUND]: rows },
          ),
        ).toMatchObject({
          ok: false,
          problem: { code: "mixedUnits", path: "/currency" },
        });
    await expect(
      figures(rows, { operation: "difference", parts: [of("USD"), of("USD")] }),
    ).resolves.toEqual({ "": 0 });
  });

  it("never takes an amount off one whose currency is another field", () => {
    const rows = [{ amount: 100, currency: "USD" }];
    const fees = [
      { currency: "USD", fee: { amount: 10, currency: "EUR" } },
      { currency: "USD", fee: { amount: 20, currency: "EUR" } },
    ];
    const asked = {
      parts: [
        { operation: "sum", path: "/amount" },
        { operation: "sum", path: "/fee/amount", event: REFUND },
      ],
      unit: { kind: "currency", path: "/currency", minor: false },
    } as const;
    const others = { [REFUND]: fees };
    for (const groups of [[], byCurrency]) {
      // In one currency, they can be taken off each other under either name.
      expect(
        compile(
          rows,
          { operation: "difference", groups, ...asked, unit: { kind: "none" } },
          {
            [REFUND]: [
              { currency: "USD", fee: { amount: 1, currency: "USD" } },
            ],
          },
        ),
      ).toMatchObject({ ok: true });
      expect(
        compile(rows, { operation: "difference", groups, ...asked }, others),
      ).toMatchObject({ ok: false, problem: { code: "mixedUnits" } });
    }
    // What a fee is of an amount has no currency of its own.
    expect(
      compile(rows, { operation: "ratio", ...asked }, others),
    ).toMatchObject({ ok: true });
  });

  it("holds each figure to its own conditions", async () => {
    const rate = await figures(
      payment,
      {
        operation: "ratio",
        conditions: [paid],
        parts: [
          {
            operation: "count",
            event: REFUND,
            conditions: [{ path: "/amount", operator: "gt", values: ["0"] }],
          },
          {
            operation: "count",
            conditions: [
              { path: "/currency", operator: "is", values: ["CNY"] },
            ],
          },
        ],
      },
      EVENTS,
    );
    const cny = payment.filter(
      ({ status, currency }) => status === "success" && currency === "CNY",
    );
    expect(rate[""]).toBeCloseTo(
      refund.filter(({ amount }) => amount > 0).length / cny.length,
      7,
    );
  });

  it("reads one currency of both when only one is asked for", async () => {
    const kept = await figures(
      payment,
      {
        operation: "difference",
        conditions: [
          paid,
          { path: "/currency", operator: "is", values: ["USD"] },
        ],
        unit: { kind: "currency", path: "/currency", minor: false },
        parts: [
          { operation: "sum", path: "/amount" },
          {
            operation: "sum",
            path: "/amount",
            event: REFUND,
            conditions: [
              { path: "/currency", operator: "is", values: ["USD"] },
            ],
          },
        ],
      },
      EVENTS,
    );
    expect(kept).toEqual({ "": 64.75 });
  });

  it("skips text among the numbers of the event that has it", async () => {
    const rows = [{ cost: 10 }, { cost: 30 }];
    const other = [{ cost: 4 }, { cost: "n/a" }, { cost: 6 }];
    expect(
      await figures(
        rows,
        {
          operation: "ratio",
          parts: [
            { operation: "sum", path: "/cost", event: "custom:back" },
            { operation: "sum", path: "/cost" },
          ],
        },
        { "custom:back": other },
      ),
    ).toEqual({ "": 0.25 });
  });

  it("says when the other event cannot be split the same way", () => {
    const parts = [
      { operation: "count", event: REFUND },
      { operation: "count" },
    ] as const;
    const split = (path: string, others: readonly BusinessRow[] = refund) =>
      compile(
        payment,
        { operation: "ratio", groups: [{ kind: "field", path }], parts },
        { [REFUND]: others },
      );
    expect(split("/method")).toEqual({
      ok: false,
      problem: { code: "otherGroup", path: "/method", event: REFUND },
    });
    // The same name, but a number there.
    expect(split("/currency", [{ currency: 1 }])).toMatchObject({
      problem: { code: "otherGroup" },
    });
    expect(split("/currency")).toMatchObject({ ok: true });
  });

  it("asks for the currency of the other event too", () => {
    expect(
      compile(
        payment,
        {
          operation: "ratio",
          conditions: [{ path: "/currency", operator: "is", values: ["CNY"] }],
          parts: [
            { operation: "sum", path: "/amount", event: REFUND },
            { operation: "sum", path: "/amount" },
          ],
        },
        EVENTS,
      ),
    ).toEqual({
      ok: false,
      problem: { code: "mixedUnits", path: "/currency" },
    });
  });
});

describe("the latest value of each", () => {
  const latest = {
    operation: "latest",
    path: "/remaining",
    groups: [{ kind: "field", path: "/account" }],
  } as const;

  it("is what every account has left now", async () => {
    const rows = quota.map((row) => ({ ...row }) as BusinessRow);
    const field = fieldsOf(rows).find(({ path }) => /account/i.test(path))!;
    const left = await figures(rows, {
      ...latest,
      groups: [{ kind: "field", path: field.path }],
    });
    expect(Object.values(left).sort((a, b) => Number(a) - Number(b))).toEqual([
      100, 3200, 7300,
    ]);
  });

  const accounts = (count: number) =>
    times(count * 2, (index) => ({
      account: `a${index % count}`,
      remaining: index,
    }));

  it("says that a card holds only part of 401 accounts", async () => {
    const made = compile(accounts(401), latest);
    expect(made).toMatchObject({ ok: true, cut: 401 });
    // By two fields, it is their groups that count.
    const regions = times(600, (index) => ({
      account: "a" + (index % 30),
      region: "r" + (index % 20),
      balance: index,
    }));
    expect(
      compile(regions, {
        ...latest,
        path: "/balance",
        groups: [
          { kind: "field", path: "/account" },
          { kind: "field", path: "/region" },
        ],
      }),
    ).toMatchObject({ ok: true, cut: 600 });
    // The figures stand for themselves: nothing adds them up.
    expect(made.ok && made.card.recipe.chart).toBe("category-bar");
    expect(made.ok && made.card.recipe.transforms).toBeUndefined();
    const left = await figures(accounts(401), latest);
    expect(Object.keys(left)).toHaveLength(400);
    expect(compile(accounts(400), latest)).not.toHaveProperty("cut");
  });

  it("is refused for more accounts than a query groups", () => {
    expect(compile(accounts(1001), latest)).toEqual({
      ok: false,
      problem: {
        code: "tooManyGroups",
        path: "/account",
        count: 1001,
        limit: 1000,
      },
    });
  });
});
