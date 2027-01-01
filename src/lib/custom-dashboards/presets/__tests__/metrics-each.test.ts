// @vitest-environment node
/** Figures of objects: one value of each, or how many reach one. */
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { analysisOfCards } from "@/lib/custom-dashboards/editor/metric-cards";
import {
  compileMetric,
  countsEach,
  MAX_SAMPLES,
  type Metric,
  type MetricEach,
} from "@/lib/custom-dashboards/presets/metrics";
import type { Env } from "@/lib/edge/types";

import {
  BUSINESS,
  type BusinessRow,
  fieldsOf,
  recordEvents,
  shownRows,
} from "./business-events";
import { openPresetDatabase } from "./real-data";

let db: DatabaseSync;
let env: Env;
beforeEach(() => {
  ({ db, env } = openPresetDatabase());
});
afterEach(() => db.close());

const { payment, quota } = BUSINESS;
type Asked = Partial<Metric> & Pick<Metric, "operation">;
const compile = (
  rows: readonly BusinessRow[],
  asked: Asked,
  fields = fieldsOf(rows),
) =>
  compileMetric({
    siteId: "site-a",
    eventKey: "custom:first",
    fields,
    metric: { conditions: [], groups: [], unit: { kind: "none" }, ...asked },
    labels: {
      title: "Metric",
      raw: (title) => title,
      share: "Share",
      matched: "Matched",
      base: "Of",
    },
  });
/** Reads a figure of what was recorded before. */
async function figures(rows: readonly BusinessRow[], asked: Asked) {
  const made = compile(rows, asked);
  if (!made.ok) throw new Error(JSON.stringify(made.problem));
  const config = analysisOfCards("site-a", [made.card])!;
  return Object.fromEntries(
    (await shownRows(env, config, made.card.title)).map((row) => [
      ["unit", "category", "series"]
        .filter((name) => name in row)
        .map((name) => row[name])
        .join(" "),
      row.shown ?? row.value,
    ]),
  );
}
const refused = (
  asked: Asked,
  rows: readonly BusinessRow[] = payment,
  fields = fieldsOf(rows),
) => {
  const made = compile(rows, asked, fields);
  return made.ok ? null : made.problem;
};

const paid = { path: "/status", operator: "is", values: ["success"] } as const;
const real = { path: "/isTest", operator: "isNot", values: ["true"] } as const;
const byOrder = (keep: MetricEach["keep"]) => ({ by: "/orderId", keep });
const currency = { kind: "currency", path: "/currency", minor: false } as const;

/** The orders of a currency, worked out from the rows themselves. */
function orders(reduce: (amounts: number[]) => number) {
  const found = new Map<string, Map<string, number[]>>();
  for (const row of payment as readonly Record<string, any>[]) {
    if (row.status !== "success" || row.isTest === true) continue;
    const kept = found.get(row.currency) ?? new Map<string, number[]>();
    kept.set(row.orderId, [...(kept.get(row.orderId) ?? []), row.amount]);
    found.set(row.currency, kept);
  }
  return Object.fromEntries(
    [...found].map(([code, kept]) => [
      code,
      expect.closeTo(
        [...kept.values()].reduce((sum, amounts) => sum + reduce(amounts), 0),
        8,
      ) as number,
    ]),
  );
}

describe("one value of each object", () => {
  it("adds up every order once, whatever is kept of it", async () => {
    const asked = (keep: MetricEach["keep"]): Asked => ({
      operation: "sum",
      path: "/amount",
      each: byOrder(keep),
      conditions: [paid, real],
      unit: currency,
    });
    recordEvents(db, "first", payment);
    const latest = await figures(payment, asked("latest"));
    expect(latest).toEqual(orders((amounts) => amounts.at(-1)!));
    // 200 yuan of the one order that was reported twice are left out.
    expect(latest.CNY).toBeCloseTo(810.5, 8);
    for (const [keep, reduce] of [
      ["first", (amounts: number[]) => amounts[0]!],
      ["max", (amounts: number[]) => Math.max(...amounts)],
      ["min", (amounts: number[]) => Math.min(...amounts)],
      ["sum", (amounts: number[]) => amounts.reduce((a, b) => a + b, 0)],
    ] as const) {
      expect(await figures(payment, asked(keep))).toEqual(orders(reduce));
    }
  });

  it("says how many records each object has, without a unit", async () => {
    const metric: Asked = {
      operation: "max",
      each: byOrder("count"),
      // What was chosen before does not matter to a number of records.
      unit: { kind: "currency" },
    };
    recordEvents(db, "first", payment);
    expect(await figures(payment, metric)).toEqual({ "": 2 });
    expect(
      countsEach({
        ...metric,
        conditions: [],
        groups: [],
        unit: { kind: "none" },
      }),
    ).toBe(true);
  });

  it("counts the objects that reach a value", async () => {
    const low = (value: string): Asked => ({
      operation: "count",
      each: {
        by: "/account_id",
        keep: "latest",
        reach: { path: "/remaining", operator: "lte", value },
      },
    });
    recordEvents(db, "first", quota);
    // The accounts have 100, 3200 and 7300 left.
    expect(await figures(quota, low("3200"))).toEqual({ "": 2 });
    expect(await figures(quota, low("99"))).toEqual({ "": 0 });
  });

  it("counts the orders that were reported twice", async () => {
    recordEvents(db, "first", payment);
    expect(
      await figures(payment, {
        operation: "count",
        each: {
          ...byOrder("count"),
          reach: { path: "", operator: "gte", value: "2" },
        },
      }),
    ).toEqual({ "": 1 });
  });

  it("counts the orders by the state they are in now", async () => {
    const { orderStatus } = BUSINESS;
    recordEvents(db, "first", orderStatus);
    const now = (
      reach: Partial<NonNullable<MetricEach["reach"]>>,
      groups: Metric["groups"] = [],
      keep: MetricEach["keep"] = "latest",
    ): Asked => ({
      operation: "count",
      each: {
        by: "/orderId",
        keep,
        reach: { path: "/to", operator: "present", value: "", ...reach },
      },
      groups,
    });
    // o1 went on to be delivered, o2 to be shipped, o4 was only paid.
    expect(
      await figures(orderStatus, now({}, [{ kind: "field", path: "/to" }])),
    ).toEqual({ delivered: 1, shipped: 1, cancelled: 1, paid: 1 });
    expect(await figures(orderStatus, now({}))).toEqual({ "": 4 });
    const paidNow = { operator: "is", value: "paid" } as const;
    expect(await figures(orderStatus, now(paidNow))).toEqual({ "": 1 });
    expect(await figures(orderStatus, now(paidNow, [], "first"))).toEqual({
      "": 3,
    });
    const missing = { code: "incomplete", part: "each" };
    expect(refused(now({ operator: "is" }), orderStatus)).toEqual(missing);
    expect(
      refused(now({ operator: "is", value: "x".repeat(513) }), orderStatus),
    ).toEqual(missing);
    expect(refused(now({}, [], "max"), orderStatus)).toEqual(missing);
    expect(refused(now({ operator: "gt", value: "1" }), orderStatus)).toEqual(
      missing,
    );
  });

  it("reads a yes or no that an object had last", async () => {
    const rows = [
      { service: "api", up: true },
      { service: "web", up: true },
      { service: "api", up: false },
    ];
    recordEvents(db, "first", rows);
    const up = (value: string): Asked => ({
      operation: "count",
      each: {
        by: "/service",
        keep: "latest",
        reach: { path: "/up", operator: "is", value },
      },
    });
    expect(await figures(rows, up("true"))).toEqual({ "": 1 });
    expect(await figures(rows, up("false"))).toEqual({ "": 1 });
    expect(refused(up("yes"), rows)).toEqual({
      code: "incomplete",
      part: "each",
    });
  });

  it("lists the text that every object had last", async () => {
    const rows = [
      { service: "api", version: "1.9", region: "eu" },
      { service: "web", version: "3.0", region: "eu" },
      { service: "api", version: "1.10", region: "us" },
      { service: "job", region: "us" },
    ];
    recordEvents(db, "first", rows);
    const latest = (groups: Metric["groups"]): Asked => ({
      operation: "latest",
      path: "/version",
      groups,
      // Left from a number that was chosen before.
      unit: { kind: "currency" },
    });
    const byService = [{ kind: "field", path: "/service" }] as const;
    const made = compile(rows, latest(byService));
    if (!made.ok) throw new Error(JSON.stringify(made.problem));
    expect(made.card.recipe.chart).toBe("table");
    const config = analysisOfCards("site-a", [made.card])!;
    const shown = await shownRows(env, config, made.card.title);
    expect(
      shown.map(({ category, series }) => [category, series]).sort(),
    ).toEqual([
      ["api", "1.10"],
      ["web", "3.0"],
    ]);
    const object = { code: "incomplete", part: "object" };
    expect(refused(latest([]), rows)).toEqual(object);
    expect(refused(latest([{ kind: "page" }]), rows)).toEqual(object);
    expect(
      refused(
        latest([{ kind: "field", path: "/live" }]),
        rows.map((row, index) => ({ ...row, live: index % 2 === 0 })),
      ),
    ).toEqual(object);
    expect(
      refused(latest([...byService, { kind: "field", path: "/region" }]), rows),
    ).toEqual(object);
  });

  it("converts what is kept, and never the highest of two units", async () => {
    const rows = [
      { parcel: "a", weight: 2, unit: "kg" },
      { parcel: "a", weight: 3, unit: "kg" },
      { parcel: "b", weight: 500, unit: "g" },
    ];
    const asked = (keep: MetricEach["keep"]): Asked => ({
      operation: "sum",
      path: "/weight",
      each: { by: "/parcel", keep },
      unit: {
        kind: "convert",
        name: "kg",
        path: "/unit",
        factors: { kg: "1", g: "0.001" },
      },
    });
    recordEvents(db, "first", rows);
    expect((await figures(rows, asked("latest")))[""]).toBeCloseTo(3.5, 8);
    for (const keep of ["max", "min"] as const)
      expect(refused(asked(keep), rows)).toEqual({
        code: "incomplete",
        part: "unit",
      });
  });

  it("asks for every part, and checks each field", () => {
    const missing = { code: "incomplete", part: "each" };
    const count = (each: Partial<MetricEach>): Asked => ({
      operation: "count",
      each: { ...byOrder("latest"), ...each },
    });
    const reach = { path: "/amount", operator: "gte", value: "1" } as const;
    for (const asked of [
      count({}),
      count({ reach: { ...reach, path: "" } }),
      count({ reach: { ...reach, value: "" } }),
      count({ reach: { ...reach, value: "many" } }),
      count({ reach: { ...reach, value: "1" + "0".repeat(309) } }),
      count({ reach: { ...reach, operator: "isNot" } }),
      count({ by: "", reach }),
      count({ by: "/isTest", reach }),
      count({ by: "visitor", keep: "count", reach }),
      {
        operation: "avg",
        each: { by: "session", keep: "count" },
      } satisfies Asked,
    ])
      expect(refused(asked)).toEqual(missing);
    // Amounts of four currencies are not held against one number.
    expect(refused(count({ reach }))).toMatchObject({ code: "mixedUnits" });
    expect(
      refused(count({ keep: "max", reach: { ...reach, path: "/status" } })),
    ).toEqual({ code: "notNumber", path: "/status" });
    // A text can only be the same or not.
    expect(refused(count({ reach: { ...reach, path: "/status" } }))).toEqual(
      missing,
    );
    expect(refused(count({ by: "/gone", reach }))).toMatchObject({
      code: "unknownField",
      path: "/gone",
    });
    // The other figures go over records, as they did.
    expect(
      refused({
        operation: "distinct",
        path: "/orderId",
        each: byOrder("max"),
      }),
    ).toBeNull();
  });

  it("takes a median of as many objects as it can read", () => {
    const rows = quota;
    const fields = fieldsOf(rows).map((field) => ({
      ...field,
      events: 2 * MAX_SAMPLES,
      ...(field.path === "/account_id" ? { distinct: MAX_SAMPLES } : {}),
    }));
    const asked = (each?: MetricEach): Asked => ({
      operation: "median",
      path: "/remaining",
      ...(each ? { each } : {}),
    });
    const by = { by: "/account_id", keep: "latest" } as const;
    expect(refused(asked(), rows, fields)).toMatchObject({
      code: "tooManySamples",
      path: "/remaining",
    });
    expect(refused(asked(by), rows, fields)).toBeNull();
    expect(
      refused(
        asked(by),
        rows,
        fields.map((field) => ({ ...field, distinct: MAX_SAMPLES + 1 })),
      ),
    ).toMatchObject({ code: "tooManySamples", path: "/account_id" });

    // By day, an account has one value on each of up to 91 days.
    const daily = (distinct: number, keep: "latest" | "max" = "latest") =>
      refused(
        {
          ...asked({ ...by, keep }),
          groups: [{ kind: "time", interval: "day" }],
        },
        rows,
        fields.map((field) => ({ ...field, distinct })),
      );
    expect(daily(329)).toBeNull();
    expect(daily(330)).toMatchObject({ count: 330 * 91 });
    expect(daily(1_000)).toMatchObject({ count: 2 * MAX_SAMPLES });
    // Nothing says how many pages an object has records on.
    const pages = (keep: "latest" | "max") =>
      refused(
        { ...asked({ ...by, keep }), groups: [{ kind: "page" }] },
        rows,
        fields,
      );
    expect(pages("latest")).toBeNull();
    expect(pages("max")).toMatchObject({ count: 2 * MAX_SAMPLES });
    // And what is the highest in each plan is a value for each plan.
    const plans = (keep: "latest" | "max") =>
      refused(
        {
          ...asked({ ...by, keep }),
          groups: [{ kind: "field", path: "/plan" }],
        },
        rows.map((row, index) => ({ ...row, plan: "ab"[index % 2]! })),
        fieldsOf(
          rows.map((row, index) => ({ ...row, plan: "ab"[index % 2]! })),
        ).map((field) => ({
          ...field,
          events: 4 * MAX_SAMPLES,
          ...(field.path === "/account_id" ? { distinct: MAX_SAMPLES } : {}),
        })),
      );
    expect(plans("latest")).toBeNull();
    expect(plans("max")).toMatchObject({ count: 2 * MAX_SAMPLES });
  });
});
