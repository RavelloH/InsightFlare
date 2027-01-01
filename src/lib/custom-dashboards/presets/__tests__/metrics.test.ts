// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { executeCanvasCardTransforms } from "@/lib/analytics/canvas-transforms";
import type { TypedDataset } from "@/lib/analytics/dataset";
import {
  type AnalysisCard,
  assembleAnalysis,
} from "@/lib/custom-dashboards/presets/analyses";
import type { GuidedField } from "@/lib/custom-dashboards/presets/guided";
import {
  compileMetric,
  MAX_SAMPLES,
  type Metric,
  type MetricCondition,
  type MetricGroup,
  readsLevel,
  suggestedUnit,
  typedPath,
} from "@/lib/custom-dashboards/presets/metrics";
import type { Env } from "@/lib/edge/types";

import {
  BUSINESS,
  type BusinessRow,
  fieldsOf,
  recordedAt,
  recordEvents,
  renamed,
  shownRows,
  tally,
  times,
} from "./business-events";
import { openPresetDatabase, readProjectPresetCard, REPORT } from "./real-data";

const HOUR = 3_600_000;
type Kind = keyof typeof BUSINESS;

let db: DatabaseSync;
let env: Env;
let recorded: readonly BusinessRow[] | undefined;
const open = () => {
  ({ db, env } = openPresetDatabase());
  recorded = undefined;
};
beforeEach(open);
afterEach(() => db.close());

const labels = {
  title: "Metric",
  raw: (title: string) => `${title} (raw)`,
  share: "Share",
  matched: "Matched",
  base: "Of",
};
type Asked = Partial<Metric> & Pick<Metric, "operation">;
const metricOf = (asked: Asked): Metric => ({
  conditions: [],
  groups: [],
  unit: { kind: "none" },
  ...asked,
});

function compile(
  rows: readonly BusinessRow[],
  asked: Asked,
  extra: readonly GuidedField[] = [],
) {
  return compileMetric({
    siteId: "site-a",
    eventKey: "custom:business",
    fields: [...extra, ...fieldsOf(rows)],
    metric: metricOf(asked),
    labels,
  });
}

function configOf(card: AnalysisCard) {
  const built = assembleAnalysis(
    { type: "site", siteId: "site-a" },
    [card],
    undefined,
  );
  if (!built.ok) throw new Error(JSON.stringify(built.issues));
  return built.config;
}

/** The rows a metric's card shows, read from the database. */
async function answer(
  rows: readonly BusinessRow[],
  asked: Asked,
  extra?: readonly GuidedField[],
) {
  if (recorded !== rows) {
    if (recorded) {
      db.close();
      open();
    }
    recordEvents(db, "business", rows, 3 * HOUR);
    recorded = rows;
  }
  const result = compile(rows, asked, extra);
  if (!result.ok) throw new Error(JSON.stringify(result.problem));
  const config = configOf(result.card);
  return {
    card: config.cards[0]!,
    rows: await shownRows(env, config, result.card.title),
  };
}

const FIGURES = ["shown", "value"];
/** One figure per group, by the names of its groups. */
async function figures(...asked: Parameters<typeof answer>) {
  const { rows } = await answer(...asked);
  return Object.fromEntries(
    rows.map((row) => {
      const figure = FIGURES.find((name) => name in row)!;
      const names = ["time", "unit", "category", "series"].filter(
        (name) => name in row,
      );
      return [names.map((name) => row[name]).join(" "), row[figure]];
    }),
  );
}

const is = (path: string, ...values: string[]): MetricCondition => ({
  path,
  operator: "is",
  values,
});
const than = (
  path: string,
  operator: MetricCondition["operator"],
  value = "",
): MetricCondition => ({ path, operator, values: value ? [value] : [] });
const by = (path: string): MetricGroup => ({ kind: "field", path });
const daily: MetricGroup = { kind: "time", interval: "day" };

const add = (numbers: readonly number[]) =>
  numbers.reduce((sum, value) => sum + value, 0);
/** Linear between the two nearest values, as the engine defines it. */
function quantile(numbers: readonly number[], at: number) {
  const sorted = [...numbers].sort((a, b) => a - b);
  const place = (sorted.length - 1) * at;
  const low = sorted[Math.floor(place)]!;
  return low + (place % 1) * ((sorted[Math.floor(place) + 1] ?? low) - low);
}
const close = (values: Record<string, number>) =>
  Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      expect.closeTo(value, 8) as number,
    ]),
  );
const per = <T extends BusinessRow>(
  rows: readonly T[],
  key: (row: T) => unknown,
  figure: (rows: readonly T[]) => number,
) =>
  close(
    Object.fromEntries(
      Object.entries(tally(rows, key)).map(([name, group]) => [
        name,
        figure(group as T[]),
      ]),
    ),
  );
const rate = (rows: readonly BusinessRow[], test: (row: any) => boolean) =>
  rows.filter(test).length / rows.length;

describe("the questions a single event answers", () => {
  it("keeps the newest figure of every account", async () => {
    await expect(
      figures(BUSINESS.quota, {
        operation: "latest",
        path: "/remaining",
        groups: [by("/account_id")],
      }),
    ).resolves.toEqual({ "acct-0": 100, "acct-1": 3200, "acct-2": 7300 });
  });

  it("draws no group as zero because its read was cut off", async () => {
    const rows = times(450, (i) => ({ ok: true, kind: `k${i}` }));
    // The page of a record is not known to have too many values before.
    const unknown = fieldsOf(rows).map(({ distinct: _, ...field }) => field);
    const share: Asked = {
      operation: "share",
      share: { conditions: [is("/ok", "true")], base: "all" },
      groups: [by("/kind")],
    };
    const part = {
      operation: "count",
      conditions: [is("/ok", "true")],
    } as const;
    recordEvents(db, "business", rows, 30_000);
    for (const asked of [
      share,
      { operation: "ratio", parts: [part, part], groups: [by("/kind")] },
    ] satisfies Asked[]) {
      const result = compileMetric({
        siteId: "site-a",
        eventKey: "custom:business",
        fields: unknown,
        metric: metricOf(asked),
        labels,
      });
      if (!result.ok) throw new Error(result.problem.code);
      await expect(
        shownRows(env, configOf(result.card), result.card.title),
      ).rejects.toThrow("incomplete_data");
    }
  });

  it("divides counts and totals of two choices of records, each a whole", async () => {
    const { payment } = BUSINESS;
    const status = (value: string) => [is("/status", value)];
    const ratio = async (operation: "count" | "sum") => {
      const path = operation === "sum" ? { path: "/amount" } : {};
      const found = await figures(payment, {
        operation: "ratio",
        conditions: [is("/currency", "CNY")],
        parts: [
          { operation, ...path, conditions: status("failed") },
          { operation, ...path, conditions: status("success") },
        ],
      });
      return found[""];
    };
    // One of 50 that failed, beside nine that came to 2009.5.
    expect(await ratio("count")).toBeCloseTo(1 / 9, 7);
    expect(await ratio("sum")).toBeCloseTo(50 / 2009.5, 7);
  });

  it.each([
    [
      "share",
      { share: { base: "all", conditions: [is("/status", "failed")] } },
    ],
    [
      "ratio",
      {
        parts: [
          { operation: "count", conditions: [is("/status", "failed")] },
          { operation: "count" },
        ],
      },
    ],
    [
      "ratio",
      {
        parts: [
          { operation: "distinct", path: "/orderId" },
          { operation: "count", conditions: [is("/status", "failed")] },
        ],
      },
    ],
  ] as const)("has no %s of no records at all", async (operation, asked) => {
    // As in a quiet period: no status was ever this one.
    const none = [is("/status", "expired")];
    await expect(
      figures(BUSINESS.payment, { operation, ...asked, conditions: none }),
    ).resolves.toEqual({ "": "null" });
  });

  it("says how many records a figure was read from", async () => {
    const rows = [{ price: 3 }, { price: 5 }, { plan: "a" }, {}];
    recordEvents(db, "business", rows);
    const read = async (asked: Asked) => {
      const made = compileMetric({
        siteId: "site-a",
        eventKey: "custom:business",
        fields: fieldsOf(rows),
        metric: metricOf(asked),
        labels,
        counted: true,
      });
      if (!made.ok) throw new Error(made.problem.code);
      const [row] = await shownRows(env, configOf(made.card), made.card.title);
      return row!.records;
    };
    // Two of the four have a price.
    expect(await read({ operation: "avg", path: "/price" })).toBe(2);
    expect(
      await read({ operation: "distinct", path: "/plan" }),
    ).toBeUndefined();
    expect(await read({ operation: "count" })).toBe(4);
  });

  it("divides one newest figure by another", async () => {
    await expect(
      figures(BUSINESS.quota, {
        operation: "ratio",
        parts: [
          { operation: "latest", path: "/used" },
          { operation: "latest", path: "/limit" },
        ],
        groups: [by("/account_id")],
      }),
    ).resolves.toEqual(
      close({ "acct-0": 0.9, "acct-1": 0.36, "acct-2": 0.27 }),
    );
  });

  it.each([
    ["every record", undefined, 0.1],
    ["each route", by("/route"), undefined],
  ])("takes the share of failed requests of %s", async (_, group, whole) => {
    const failed = (row: { status_code: number }) => row.status_code >= 500;
    const { rows } = await answer(BUSINESS.api, {
      operation: "share",
      share: { conditions: [than("/status_code", "gte", "500")], base: "all" },
      groups: group ? [group] : [],
    });
    if (whole !== undefined)
      return expect(rows).toMatchObject([
        { value: whole, matched: 4, base: 40 },
      ]);
    expect(
      Object.fromEntries(rows.map((row) => [row.category, row.value])),
    ).toEqual(
      per(
        BUSINESS.api,
        (row) => row.route,
        (list) => rate(list, failed),
      ),
    );
  });

  it("sets a share by group beside the period before, as its card asks", async () => {
    const DAY = 24 * HOUR;
    const rows = times(280, (index) => ({
      plan: ["free", "team", "new"][index < 140 ? index % 2 : index % 3],
      ok: index % 7 > (index < 140 ? 3 : 1),
    }));
    // Twenty-eight days: this report's fourteen, and those before them.
    recordEvents(db, "business", rows, (28 * DAY) / rows.length);
    recorded = rows;
    const compiled = compile(rows, {
      operation: "share",
      share: { conditions: [is("/ok", "true")], base: "all" },
      groups: [by("/plan")],
    });
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.problem));
    const config = configOf(compiled.card);
    const card = config.cards[0]!;
    const read = await readProjectPresetCard(env, config, {
      ...card,
      queries: card.queries.map((query) => ({
        ...query,
        context: { ...query.context, comparison: "previous" },
      })) as typeof card.queries,
    });
    const { queries } = read as unknown as {
      queries: { current: TypedDataset; reference: TypedDataset }[];
    };
    const shown = executeCanvasCardTransforms(
      queries.map(({ current }) => current),
      queries.map(({ reference }) => reference),
      card.transforms,
    );
    const shares = ({ issues, datasets }: typeof shown.current) => {
      expect(issues).toEqual([]);
      return Object.fromEntries(
        datasets
          .at(-1)!
          .rows.map(({ values: { category, value } }) => [
            category?.kind === "value" && category.value,
            value?.kind === "value" && Number(value.value),
          ]),
      );
    };
    const byPlan = (list: typeof rows) =>
      per(
        list,
        (row) => row.plan!,
        (own) => rate(own, (row) => row.ok),
      );
    expect(shares(shown.current)).toEqual(byPlan(rows.slice(140)));
    expect(shares(shown.reference!)).toEqual(byPlan(rows.slice(0, 140)));
  });

  it("takes a share of all records, or of those with the field", async () => {
    const conditions = [is("/error/code", "internal")];
    const share = async (base: "all" | "answered") => {
      const { rows } = await answer(BUSINESS.api, {
        operation: "share",
        share: { conditions, base },
      });
      return rows;
    };
    await expect(share("all")).resolves.toMatchObject([
      { matched: 4, base: 40, value: 0.1 },
    ]);
    await expect(share("answered")).resolves.toMatchObject([
      { matched: 4, base: 10, value: 0.4 },
    ]);
  });

  it("finds the failure rate of a job and the on-time rate of a carrier", async () => {
    const share = (path: string, value: string, group: string): Asked => ({
      operation: "share",
      share: { conditions: [is(path, value)], base: "all" },
      groups: [by(group)],
    });
    await expect(
      figures(BUSINESS.job, share("/outcome", "failed", "/job/name")),
    ).resolves.toEqual({ email: 0.5, export: 0, sync: 0 });
    await expect(
      figures(BUSINESS.shipment, share("/onTime", "true", "/carrier")),
    ).resolves.toEqual(
      per(
        BUSINESS.shipment,
        (row) => row.carrier,
        (list) => rate(list, (row) => row.onTime),
      ),
    );
  });

  it.each([
    ["as named", {}],
    [
      "under names that say nothing",
      { isPassed: "f1", 课程名称: "f2", 得分: "f3" },
    ],
  ])("finds the pass rate of each course, %s", async (_, names) => {
    const named: Record<string, string> = names;
    const at = (key: string) => "/" + (named[key] ?? key);
    const rows = renamed(BUSINESS.quiz, named);
    const course = by(at("课程名称"));
    await expect(
      figures(rows, {
        operation: "share",
        share: { conditions: [is(at("isPassed"), "1")], base: "all" },
        groups: [course],
      }),
    ).resolves.toEqual(
      per(
        BUSINESS.quiz,
        (row) => row.课程名称,
        (list) => rate(list, (row) => row.isPassed === "1"),
      ),
    );
  });

  it("follows a failure rate from day to day", async () => {
    const day = (index: number) =>
      Math.floor(recordedAt(index, 40, 3 * HOUR) / (24 * HOUR)) * 24 * HOUR;
    const rows = BUSINESS.api.map((row, index) => ({
      ...row,
      day: day(index),
    }));
    await expect(
      figures(BUSINESS.api, {
        operation: "share",
        share: {
          conditions: [than("/status_code", "gte", "500")],
          base: "all",
        },
        groups: [daily],
      }),
    ).resolves.toEqual(
      per(
        rows,
        (row) => row.day,
        (list) => rate(list, (row) => row.status_code >= 500),
      ),
    );
  });

  it("finds a median and a p95 of as many records as it says", async () => {
    const rows = times(MAX_SAMPLES, (index) => ({
      // All different, and as long as a number gets.
      took: -(((index * 7919) % MAX_SAMPLES) + 1) * 1.234567890123456e-7,
      route: "r" + (index % 3),
    }));
    recordEvents(db, "business", rows, 30_000);
    recorded = rows;
    const took = (route?: string) =>
      rows.flatMap((row) => (!route || row.route === route ? row.took : []));
    const micro = (found: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(found).map(([name, value]) => [name, +value! * 1e6]),
      );
    expect(
      micro(await figures(rows, { operation: "median", path: "/took" })),
    ).toEqual(close({ "": quantile(took(), 0.5) * 1e6 }));
    expect(
      micro(
        await figures(rows, {
          operation: "p95",
          path: "/took",
          groups: [by("/route")],
        }),
      ),
    ).toEqual(
      close(
        Object.fromEntries(
          ["r0", "r1", "r2"].map((route) => [
            route,
            quantile(took(route), 0.95) * 1e6,
          ]),
        ),
      ),
    );
  });

  it("finds a p95 of all, of each route and of each day", async () => {
    const p95 = (rows: readonly { duration_ms: number }[]) =>
      quantile(
        rows.map((row) => row.duration_ms),
        0.95,
      );
    const read = async (groups: MetricGroup[]) => {
      return figures(BUSINESS.api, {
        operation: "p95",
        path: "/duration_ms",
        groups,
        unit: { kind: "duration", recorded: "ms" },
      });
    };
    await expect(read([])).resolves.toEqual(close({ "": 380.5 }));
    await expect(read([by("/route")])).resolves.toEqual(
      close({
        "/v1/users": 352,
        "/v1/orders": 362,
        "/v1/search": 372,
        "/v1/export": 382,
      }),
    );
    expect(Object.keys(await read([daily])).length).toBeGreaterThan(4);
    expect(p95(BUSINESS.api)).toBeCloseTo(380.5);
  });

  it("leaves text among numbers out", async () => {
    const numbers = BUSINESS.drift.flatMap(({ duration_ms }) =>
      typeof duration_ms === "number" ? duration_ms : [],
    );
    expect(numbers).toHaveLength(39);
    await expect(
      figures(BUSINESS.drift, { operation: "p95", path: "/duration_ms" }),
    ).resolves.toEqual(close({ "": quantile(numbers, 0.95) }));
  });

  it("adds up what was really received, by currency", async () => {
    const real = BUSINESS.payment.filter(
      (row) => row.status === "success" && !row.isTest,
    );
    const expected = per(
      real,
      (row) => row.currency,
      (list) => add(list.map((row) => row.amount)),
    );
    expect(expected).toEqual(
      close({ CNY: 1010.5, USD: 70.25, JPY: 5000, KWD: 1.234 }),
    );
    const conditions: MetricCondition[] = [
      is("/status", "success"),
      { path: "/isTest", operator: "isNot", values: ["true"] },
    ];
    await expect(
      figures(BUSINESS.payment, {
        operation: "sum",
        path: "/amount",
        conditions,
        unit: { kind: "currency", path: "/currency", minor: false },
      }),
    ).resolves.toEqual(expected);
  });

  it("brings the minor units of every currency to one card", async () => {
    const paid = BUSINESS.payment.filter((row) => row.status === "success");
    const { card, rows } = await answer(BUSINESS.payment, {
      operation: "sum",
      path: "/amountCents",
      conditions: [is("/status", "success")],
      unit: { kind: "currency", path: "/currency", minor: true },
    });
    expect(
      Object.fromEntries(rows.map((row) => [row.unit, row.shown])),
    ).toEqual(
      per(
        paid,
        (row) => row.currency,
        (list) => add(list.map((row) => row.amount)),
      ),
    );
    expect(card.visualization).toMatchObject({
      overrides: [{ style: { format: "decimal", decimals: 3 } }],
    });
  });

  it("lists every reason, those left out too", async () => {
    await expect(
      figures(BUSINESS.refund, { operation: "count", groups: [by("/reason")] }),
    ).resolves.toEqual({
      damaged: 1,
      reversal: 1,
      late: 1,
      null: 1,
      missing: 1,
      "": 1,
    });
  });

  it("divides sums, and never averages ratios", async () => {
    const cny = BUSINESS.payment.filter(
      (row) => row.status === "success" && row.currency === "CNY",
    );
    await expect(
      figures(BUSINESS.payment, {
        operation: "ratio",
        parts: [
          { operation: "sum", path: "/fee" },
          { operation: "sum", path: "/amount" },
        ],
        conditions: [is("/status", "success"), is("/currency", "CNY")],
        unit: { kind: "percent", recorded: "ratio" },
      }),
    ).resolves.toEqual(
      close({
        "": add(cny.map((row) => row.fee!)) / add(cny.map((row) => row.amount)),
      }),
    );
    await expect(
      figures(BUSINESS.shipment, {
        operation: "ratio",
        parts: [
          { operation: "sum", path: "/shippingFee" },
          { operation: "sum", path: "/distanceKm" },
        ],
        groups: [by("/carrier")],
      }),
    ).resolves.toEqual(
      per(
        BUSINESS.shipment,
        (row) => row.carrier,
        (list) =>
          add(list.map((row) => row.shippingFee)) /
          add(list.map((row) => row.distanceKm)),
      ),
    );
  });

  it("divides newest figures that come out even in no digits", async () => {
    await expect(
      figures(BUSINESS.account, {
        operation: "ratio",
        parts: [
          { operation: "latest", path: "/amount" },
          { operation: "latest", path: "/balanceAfter" },
        ],
        groups: [by("/accountId")],
      }),
    ).resolves.toEqual(
      close({ A1: 0.02 / 60.25, A2: 250 / 1150, A3: 10 / 10 }),
    );
  });

  it("divides two sums over records of their own", async () => {
    const { payment } = BUSINESS;
    const sumOf = (rows: readonly { amount: number }[]) =>
      add(rows.map(({ amount }) => amount));
    const amount = { operation: "sum", path: "/amount" } as const;
    await expect(
      figures(payment, {
        operation: "ratio",
        parts: [
          { ...amount, conditions: [is("/method", "wechat")] },
          { ...amount, conditions: [is("/status", "success")] },
        ],
        groups: [by("/currency")],
      }),
    ).resolves.toEqual({
      CNY: expect.closeTo(
        sumOf(payment.filter((row) => row.method === "wechat")) /
          sumOf(
            payment.filter(
              (row) => row.currency === "CNY" && row.status === "success",
            ),
          ),
        8,
      ),
      // Nobody paid in these with it, which is none and not unknown.
      USD: 0,
      JPY: 0,
      KWD: 0,
    });
  });

  it("divides records by how many orders they are about", async () => {
    await expect(
      figures(BUSINESS.orderStatus, {
        operation: "ratio",
        parts: [
          { operation: "count" },
          { operation: "distinct", path: "/orderId" },
        ],
      }),
    ).resolves.toEqual({ "": 1.75 });
  });

  it("takes what went out off what came in", async () => {
    await expect(
      figures(BUSINESS.account, {
        operation: "difference",
        parts: [
          {
            operation: "sum",
            path: "/amount",
            conditions: [is("/direction", "in")],
          },
          {
            operation: "sum",
            path: "/amount",
            conditions: [is("/direction", "out")],
          },
        ],
        groups: [by("/accountId")],
      }),
    ).resolves.toEqual(close({ A1: 60.25, A2: 150, A3: 10 }));
  });

  it("counts from which status to which", async () => {
    await expect(
      figures(BUSINESS.orderStatus, {
        operation: "count",
        groups: [by("/from"), by("/to")],
      }),
    ).resolves.toEqual({
      "created paid": 3,
      "created cancelled": 1,
      "paid shipped": 2,
      "shipped delivered": 1,
    });
  });

  it("adds up weights in several units with the factors given", async () => {
    const factors = { kg: "1", g: "0.001", lb: "0.45359237" };
    await expect(
      figures(BUSINESS.shipment, {
        operation: "sum",
        path: "/weight",
        unit: { kind: "convert", name: "kg", path: "/weightUnit", factors },
      }),
    ).resolves.toEqual(
      close({
        "": add(
          BUSINESS.shipment.map(
            ({ weight, weightUnit }) =>
              weight * Number(factors[weightUnit as keyof typeof factors]),
          ),
        ),
      }),
    );
  });

  it("converts only units that all have a factor", async () => {
    const rows = [
      { size: 1, unit: "a" },
      { size: 2, unit: "b" },
      { size: 4, unit: "z" },
    ];
    const typed = [
      field("/size", "number"),
      // Only two of its values could be listed.
      field("/unit", "string", {
        values: [
          { value: "a", events: 1 },
          { value: "b", events: 1 },
        ],
        moreValues: true,
        distinct: 3,
      }),
    ];
    const asked = (
      factors: Record<string, string>,
      ...kept: string[]
    ): Asked => ({
      operation: "sum",
      path: "/size",
      unit: { kind: "convert", name: "a", path: "/unit", factors },
      conditions: kept.length ? [is("/unit", ...kept)] : [],
    });
    const listed = { a: "1", b: "10" };
    expect(compile(rows, asked(listed), typed)).toEqual({
      ok: false,
      problem: { code: "moreUnits", path: "/unit" },
    });
    expect(compile(rows, asked(listed, "a", "z"), typed)).toMatchObject({
      problem: { code: "incomplete", part: "unit" },
    });
    // What was entered for a unit that is left out does not matter.
    await expect(
      figures(rows, asked({ a: "1", b: "", z: "100" }, "a", "z"), typed),
    ).resolves.toEqual({ "": 401 });
  });

  it("shows a converted total by the unit that it came in", async () => {
    const rows = [
      { weight: 2, unit: "kg" },
      { weight: 3, unit: "kg" },
      { weight: 500, unit: "g" },
    ];
    await expect(
      figures(rows, {
        operation: "sum",
        path: "/weight",
        unit: {
          kind: "convert",
          name: "kg",
          path: "/unit",
          factors: { kg: "1", g: "0.001" },
        },
        groups: [{ kind: "field", path: "/unit" }],
      }),
    ).resolves.toEqual({ kg: 5, g: 0.5 });
  });

  it("divides minor units only where every currency is known", async () => {
    const rows = [
      { amount: 1999, currency: "USD" },
      { amount: 500, currency: "JPY" },
      { amount: 1234, currency: "KWD" },
    ];
    const cents = (...kept: string[]): Asked => ({
      operation: "sum",
      path: "/amount",
      unit: { kind: "currency", path: "/currency", minor: true },
      conditions: kept.length ? [is("/currency", ...kept)] : [],
    });
    const typed = [
      // As one that was typed: none of its values is known.
      field("/currency", "string", { events: 0, moreValues: true }),
    ];
    expect(compile(rows, cents(), typed)).toEqual({
      ok: false,
      problem: { code: "moreUnits", path: "/currency" },
    });
    await expect(figures(rows, cents("USD", "JPY"), typed)).resolves.toEqual({
      USD: 19.99,
      JPY: 500,
    });
    await expect(figures(rows, cents("KWD"), typed)).resolves.toEqual({
      "": 1.234,
    });
  });

  it("compares the numbers of a field that also holds yes and no", async () => {
    const rows = [{ score: 40 }, { score: true }, { score: 60 }];
    await expect(
      figures(rows, {
        operation: "count",
        conditions: [than("/score", "gte", "50")],
      }),
    ).resolves.toEqual({ "": 1 });
  });

  it("leaves text out of the figure that it stands in only", async () => {
    const rows = [
      { amount: 10, fee: 1 },
      { amount: "invalid", fee: 2 },
      { amount: 20, fee: "none" },
      { fee: 3 },
    ];
    const total = { operation: "sum", path: "/amount" } as const;
    const fees = { operation: "sum", path: "/fee" } as const;
    const all = { operation: "count" } as const;
    const per = async (operation: "ratio" | "difference", ...parts: any) =>
      (await figures(rows, { operation, parts }))[""];
    await expect(per("ratio", total, all)).resolves.toBeCloseTo(30 / 4, 7);
    await expect(per("ratio", all, total)).resolves.toBeCloseTo(4 / 30, 7);
    await expect(per("ratio", total, fees)).resolves.toBeCloseTo(30 / 6, 7);
    await expect(per("difference", total, fees)).resolves.toBe(24);
  });

  it("reaches one element of a list, a nested field and the last of many", async () => {
    const element: GuidedField = {
      path: "/items/0/count",
      valueType: "number",
      events: 0,
      values: [],
      moreValues: false,
    };
    await expect(
      figures(BUSINESS.job, { operation: "sum", path: element.path }, [
        element,
      ]),
    ).resolves.toEqual({ "": 60 });
    await expect(
      figures(BUSINESS.api, {
        operation: "count",
        groups: [by("/edge/pop/colo/code")],
      }),
    ).resolves.toEqual({ FRA: 20, SIN: 20 });
    await expect(
      figures(BUSINESS.wide, {
        operation: "count",
        groups: [by("/zz_status")],
      }),
    ).resolves.toEqual({ ok: 5 });
  });
});

const field = (
  path: string,
  valueType: GuidedField["valueType"],
  rest: Partial<GuidedField> = {},
): GuidedField => ({
  path,
  valueType,
  events: 10,
  values: [],
  moreValues: false,
  ...rest,
});

describe("what keeps a figure from being made", () => {
  const { payment, api, drift, quota, job } = BUSINESS;
  const sum = { operation: "sum", path: "/amount" } as const;
  const euro = { kind: "currency", code: "EUR", minor: false } as const;
  it.each<[string, readonly BusinessRow[], Asked, object]>([
    ["no field", payment, { operation: "sum" }, { part: "field" }],
    ["no share", payment, { operation: "share" }, { part: "share" }],
    [
      "no figures to divide",
      payment,
      { operation: "ratio" },
      { part: "parts" },
    ],
    [
      "half a figure to divide by",
      payment,
      {
        operation: "ratio",
        parts: [{ operation: "count" }, { operation: "sum" }],
      },
      { part: "parts" },
    ],
    [
      "a condition without a field",
      payment,
      { operation: "count", conditions: [is("", "x")] },
      { part: "conditions" },
    ],
    [
      "a condition without a value",
      payment,
      { operation: "count", conditions: [is("/status")] },
      { part: "conditions" },
    ],
    [
      "a number that is none",
      api,
      { operation: "count", conditions: [than("/status_code", "gt", "5xx")] },
      { part: "conditions" },
    ],
    [
      "a yes or no that is neither",
      payment,
      { operation: "count", conditions: [is("/isTest", "maybe")] },
      { part: "conditions" },
    ],
    [
      "a split by nothing",
      payment,
      { operation: "count", groups: [by("")] },
      { part: "groups" },
    ],
    [
      "a latest value of nothing",
      quota,
      { operation: "latest", path: "/used" },
      { part: "object" },
    ],
    [
      "a scale nobody named",
      payment,
      { ...sum, unit: { kind: "currency", path: "/currency" } },
      { part: "unit" },
    ],
    [
      "a unit without a factor",
      BUSINESS.shipment,
      {
        operation: "sum",
        path: "/weight",
        unit: {
          kind: "convert",
          name: "kg",
          path: "/weightUnit",
          factors: { kg: "1" },
        },
      },
      { part: "unit" },
    ],
    [
      "two stretches of time",
      payment,
      {
        operation: "count",
        groups: [
          { kind: "time", interval: "day" },
          { kind: "time", interval: "week" },
        ],
      },
      { part: "groups" },
    ],
    [
      "one field twice",
      payment,
      { operation: "count", groups: [by("/currency"), by("/currency")] },
      { part: "groups" },
    ],
    [
      "a field that is not there",
      payment,
      { operation: "sum", path: "/gone" },
      { code: "unknownField", path: "/gone" },
    ],
    [
      "a list",
      api,
      { operation: "count", conditions: [is("/tags", "a")] },
      { code: "listField", path: "/tags" },
    ],
    [
      "what a list holds",
      job,
      { operation: "sum", path: "/items/*/count" },
      { code: "listField", path: "/items/*/count" },
    ],
    [
      "a group of fields",
      api,
      { operation: "distinct", path: "/error" },
      { code: "groupField", path: "/error" },
    ],
    [
      "numbers and text to split by",
      drift,
      { operation: "count", groups: [by("/status_code")] },
      { code: "mixedField", path: "/status_code" },
    ],
    [
      "text to add up",
      payment,
      { operation: "sum", path: "/status" },
      { code: "notNumber", path: "/status" },
    ],
    [
      "several currencies in one sum",
      payment,
      { ...sum, unit: euro },
      { code: "mixedUnits", path: "/currency" },
    ],
    [
      "more values than a filter takes",
      payment,
      {
        operation: "count",
        conditions: [
          is("/orderId", ...times(4000, (i) => `order-number-${i}-x`)),
        ],
      },
      { code: "tooLong" },
    ],
  ])("%s", (_, rows, asked, problem) => {
    expect(compile(rows, asked)).toMatchObject({ ok: false, problem });
  });

  it("names what is too much to read", () => {
    const account = field("/account", "string", {
      moreValues: true,
      distinct: 401,
    });
    const share: Asked = {
      operation: "share",
      share: { conditions: [is("/status", "success")], base: "all" },
      groups: [by("/account")],
    };
    expect(compile(payment, share, [account])).toMatchObject({
      problem: { code: "tooManyGroups", path: "/account", count: 401 },
    });
    const some = { ...share, conditions: [is("/account", "a", "b")] };
    expect(compile(payment, some, [account]).ok).toBe(true);
    // The card shows the first of them and says that there are more.
    const count: Asked = { operation: "count", groups: [by("/account")] };
    expect(compile(payment, count, [account]).ok).toBe(true);
    expect(
      compile(payment, count, [{ ...account, distinct: 1001 }]),
    ).toMatchObject({
      problem: { code: "tooManyGroups", count: 1001, limit: 1000 },
    });
    const duration = field("/took", "number", { events: 30_001 });
    const median: Asked = { operation: "median", path: "/took" };
    expect(compile(payment, median, [duration])).toMatchObject({
      problem: { code: "tooManySamples", path: "/took", count: 30_001 },
    });
    expect(
      compile(payment, { ...median, conditions: [is("/status", "success")] }, [
        duration,
      ]).ok,
    ).toBe(true);
  });
});

describe("the units of a figure", () => {
  const scaled = async (
    unit: Metric["unit"],
    rows: readonly BusinessRow[] = [{ size: 3_145_728 }],
  ) => {
    const { card, rows: shown } = await answer(rows, {
      operation: "sum",
      path: "/size",
      unit,
    });
    const { shown: value = shown[0]!.value } = shown[0]!;
    return [value, card.visualization];
  };
  it.each<[Metric["unit"], number, object]>([
    [
      { kind: "duration", recorded: "s" },
      3_145_728_000,
      { format: "duration" },
    ],
    [
      { kind: "duration", recorded: "min" },
      188_743_680_000,
      { format: "duration" },
    ],
    [{ kind: "bytes", shown: "B" }, 3_145_728, {}],
    [{ kind: "bytes", shown: "KiB" }, 3072, { format: "decimal" }],
    [{ kind: "bytes", shown: "MiB" }, 3, { format: "decimal" }],
    [{ kind: "bytes", shown: "GiB" }, 0.0029296875, { format: "decimal" }],
    [{ kind: "custom", name: "k", divideBy: 1000 }, 3145.728, {}],
    [{ kind: "currency", code: "USD", minor: true }, 31457.28, { decimals: 2 }],
    [
      { kind: "currency", code: "JPY", minor: true },
      3_145_728,
      { decimals: 0 },
    ],
    [{ kind: "percent", recorded: "ratio" }, 3_145_728, { format: "percent" }],
  ])("%o", async (unit, value, style) => {
    const [shown, visualization] = await scaled(unit);
    expect(shown).toBeCloseTo(value, 8);
    if (Object.keys(style).length)
      expect(visualization).toMatchObject({ overrides: [{ style }] });
  });

  it("keeps the figure of a currency that nobody knows as it was", () => {
    const unit = { kind: "currency", code: "POINTS", minor: true } as const;
    const result = compile([{ size: 5 }], {
      operation: "sum",
      path: "/size",
      unit,
    });
    expect(result).toMatchObject({ ok: true, card: { title: "Metric (raw)" } });
  });

  it("suggests what the names say", () => {
    const fields = [
      field("/amountCents", "number"),
      field("/amount", "number"),
      field("/currency", "string"),
      field("/took_ms", "number"),
      field("/wait_seconds", "number"),
      field("/body_bytes", "number"),
      field("/cpu_pct", "number"),
      field("/level", "number"),
    ];
    const suggest = (path: string) => suggestedUnit(path, fields);
    const currency = { kind: "currency", path: "/currency" };
    expect(suggest("/amountCents")).toEqual({ ...currency, minor: true });
    // 1999 may be 19.99, so the scale is asked for.
    expect(suggest("/amount")).toEqual(currency);
    expect(suggest("/took_ms")).toEqual({ kind: "duration", recorded: "ms" });
    expect(suggest("/wait_seconds")).toEqual({
      kind: "duration",
      recorded: "s",
    });
    expect(suggest("/body_bytes")).toEqual({ kind: "bytes", shown: "MiB" });
    expect(suggest("/cpu_pct")).toEqual({
      kind: "percent",
      recorded: "percent",
    });
    expect(suggest("/level")).toEqual({ kind: "none" });
    expect(suggest("/gone")).toEqual({ kind: "none" });
  });
});

it("tells what there was from what can be added up", () => {
  for (const path of [
    "/balanceAfter",
    "/room/temperature",
    "/得分",
    "/remaining",
  ])
    expect(readsLevel(path), path).toBe(true);
  for (const path of ["/amount", "/quantity", "/platform", "/usage", "/金额"])
    expect(readsLevel(path), path).toBe(false);
});

it("reads a path the way it is written down", () => {
  expect(typedPath("items[0].count")).toBe("/items/0/count");
  expect(typedPath(" error.code ")).toBe("/error/code");
  expect(typedPath("/a~1b/c")).toBe("/a~1b/c");
  expect(typedPath("a/b")).toBe("/a~1b");
  for (const text of ["", "/", "a..b", "items[*].count", "/items/*/count"])
    expect(typedPath(text), text).toBeNull();
});
