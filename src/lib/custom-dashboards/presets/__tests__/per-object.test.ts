// @vitest-environment node
/** Events reduced per object, from a card's config to the rows it shows. */
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  assembleAnalysis,
  eventQuery,
  propertyField,
} from "@/lib/custom-dashboards/presets/analyses";
import {
  countOf,
  eventTime,
  percentile,
  reduce,
} from "@/lib/custom-dashboards/presets/recipes";
import { canvasExploreColumns } from "@/lib/custom-dashboards/query/canvas-explore-dataset";
import { eventExploreColumns } from "@/lib/edge/analytics/contract/event-explore-presentation";
import type { EventPerObject } from "@/lib/edge/analytics/contract/operations/events";
import { CanvasExploreEventParamsSchema } from "@/lib/edge/analytics/contract/operations/explore";
import { ExploreEventParamsSchema } from "@/lib/edge/analytics/contract/operations/explore";
import type { Env } from "@/lib/edge/types";

import {
  BUSINESS,
  type BusinessRow,
  recordedAt,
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

const HOUR = 3_600_000;
const amount = propertyField("/amount", "number");
const by = (path: string): EventPerObject["by"] => ({
  kind: "property",
  path,
  valueType: "string",
});
const per = (
  path: string,
  operation: EventPerObject["operation"],
  field: string,
  having?: EventPerObject["having"],
  valueType: "string" | "number" | "boolean" = "number",
) => ({
  by: by(path),
  operation,
  field: propertyField(field, valueType),
  ...(having ? { having } : {}),
});
type Selection = Omit<Parameters<typeof eventQuery>[3] & {}, "measures"> & {
  measures?: Record<string, object>;
};

function build(selection: Selection, interval = false) {
  const names = Object.keys(selection.dimensions ?? {});
  const values = [
    ...Object.keys(selection.measures ?? {}),
    ...Object.keys(selection.statistics ?? {}),
  ];
  return assembleAnalysis(
    { type: "site", siteId: "site-a" },
    [
      {
        id: "card",
        title: "Card",
        size: "fat",
        recipe: {
          chart: interval ? "line" : names.length ? "category-bar" : "metric",
          queries: [
            eventQuery(
              "rows",
              { type: "site", siteId: "site-a" },
              ["custom:business"],
              selection,
            ),
          ],
          bind: interval
            ? { time: ["day"], value: [values[0]!] }
            : names.length
              ? { category: [names[0]!], value: [values[0]!] }
              : { value: [values[0]!] },
        },
      },
    ],
    undefined,
  );
}

async function read(selection: Selection, interval = false) {
  const built = build(selection, interval);
  if (!built.ok) throw new Error(JSON.stringify(built.issues));
  return shownRows(env, built.config, "Card");
}
const byName = (
  rows: readonly Readonly<Record<string, unknown>>[],
  name: string,
  figure: string,
) => Object.fromEntries(rows.map((row) => [row[name], row[figure]]));

const PAID =
  'event.payload("/status") eq "success" AND NOT event.payload("/isTest") eq true';

describe("events reduced per object", () => {
  it("counts an order that was reported twice once", async () => {
    recordEvents(db, "business", BUSINESS.payment);
    const totals = await read({
      context: { filterDsl: PAID },
      dimensions: { currency: propertyField("/currency", "string") },
      measures: { total: reduce("sum", amount), orders: countOf("event") },
      perObject: per("/orderId", "last", "/amount"),
    });
    expect(byName(totals, "currency", "total")).toEqual({
      CNY: 810.5,
      USD: 70.25,
      JPY: 5000,
      KWD: 1.234,
    });
    expect(byName(totals, "currency", "orders").CNY).toBe(7);
  });

  it("adds up what every account has left now", async () => {
    recordEvents(db, "business", BUSINESS.quota);
    const [row] = await read({
      measures: {
        left: reduce("sum", propertyField("/remaining", "number")),
        accounts: countOf("event"),
      },
      perObject: per("/account_id", "last", "/remaining"),
    });
    expect(row).toEqual({ left: 10_600, accounts: 3 });
    const [first] = await read({
      measures: { left: reduce("sum", propertyField("/remaining", "number")) },
      perObject: per("/account_id", "first", "/remaining"),
    });
    const started = BUSINESS.quota.slice(0, 3) as readonly BusinessRow[];
    expect(first!.left).toBe(
      started.reduce((sum, { remaining }) => sum + Number(remaining), 0),
    );
  });

  it("counts the objects that reach a value", async () => {
    recordEvents(db, "business", BUSINESS.quota);
    const low = async (operator: "eq" | "gt" | "gte" | "lt" | "lte") => {
      const [row] = await read({
        measures: { accounts: countOf("event") },
        perObject: per("/account_id", "last", "/remaining", {
          operator,
          value: 3200,
        }),
      });
      return row!.accounts;
    };
    // 100, 3200 and 7300 are left.
    expect(await low("lt")).toBe(1);
    expect(await low("lte")).toBe(2);
    expect(await low("eq")).toBe(1);
    expect(await low("gte")).toBe(2);
    expect(await low("gt")).toBe(1);
  });

  it("adds up ten thousand orders, each of them twice", async () => {
    const rows = times(20_000, (index) => ({
      orderId: `o${index % 10_000}`,
      amount: (index % 10_000) + (index < 10_000 ? 7 : 0.25),
    }));
    recordEvents(db, "business", rows, 1_000);
    const [row] = await read({
      measures: { total: reduce("sum", amount), orders: countOf("event") },
      perObject: per("/orderId", "last", "/amount"),
    });
    expect(row).toEqual({
      total: (9_999 * 10_000) / 2 + 2_500,
      orders: 10_000,
    });
  });

  it("agrees with a calculation of its own on every operation", async () => {
    const rows = times(400, (index) => ({
      // Some orders have no number, and some records no order.
      ...(index % 17 ? { orderId: `o${(index * 7) % 60}` } : {}),
      ...(index % 11 ? { amount: ((index * 37) % 101) - 20 } : {}),
      ...(index % 23 ? {} : { amount: null }),
      ...(index % 29 ? {} : { orderId: "" }),
      plan: ["a", "b", "c"][(index * 5) % 3],
    })) as readonly BusinessRow[];
    recordEvents(db, "business", rows, HOUR / 2);
    const kept = rows.filter(
      ({ orderId, amount }) => orderId && typeof amount === "number",
    );
    const reducers = {
      min: (list: number[]) => Math.min(...list),
      max: (list: number[]) => Math.max(...list),
      sum: (list: number[]) => list.reduce((sum, value) => sum + value, 0),
      count: (list: number[]) => list.length,
      last: (list: number[]) => list.at(-1)!,
      first: (list: number[]) => list[0]!,
    };
    for (const operation of [
      "min",
      "max",
      "sum",
      "count",
      "last",
      "first",
    ] as const) {
      const whole = operation === "last" || operation === "first";
      const objects = new Map<string, BusinessRow[]>();
      for (const row of kept) {
        const key = JSON.stringify([row.orderId, whole ? "" : row.plan]);
        objects.set(key, [...(objects.get(key) ?? []), row]);
      }
      const values: Record<string, number[]> = {};
      for (const list of objects.values()) {
        const place = operation === "last" ? list.at(-1)! : list[0]!;
        (values[String(place.plan)] ??= []).push(
          reducers[operation](list.map((row) => Number(row.amount))),
        );
      }
      const shown = await read({
        dimensions: { plan: propertyField("/plan", "string") },
        measures: {
          total: reduce("sum", amount),
          average: reduce("avg", amount),
          highest: reduce("max", amount),
          orders: countOf("event"),
        },
        statistics: { middle: percentile(amount, 0.5) },
        perObject: per("/orderId", operation, "/amount"),
      });
      const middle = (list: number[]) => {
        const sorted = [...list].sort((a, b) => a - b);
        const at = (sorted.length - 1) / 2;
        return (sorted[Math.floor(at)]! + sorted[Math.ceil(at)]!) / 2;
      };
      const expected = Object.entries(values).map(([plan, list]) => ({
        plan,
        total: reducers.sum(list),
        average: expect.closeTo(reducers.sum(list) / list.length, 9),
        highest: Math.max(...list),
        orders: list.length,
        middle: middle(list),
      }));
      expect(
        [...shown].sort((a, b) => (String(a.plan) < String(b.plan) ? -1 : 1)),
        operation,
      ).toEqual(expected.sort((a, b) => (a.plan < b.plan ? -1 : 1)));
    }
  });

  it("takes the later event of two at one time by its identifier", async () => {
    recordEvents(
      db,
      "business",
      [
        { orderId: "o", amount: 1 },
        { orderId: "o", amount: 2 },
      ],
      0,
    );
    db.exec("UPDATE events SET occurred_at = occurred_at - 1000");
    const newest = (operation: "last" | "first") =>
      read({
        measures: { total: reduce("sum", amount) },
        perObject: per("/orderId", operation, "/amount"),
      });
    expect(await newest("last")).toEqual([{ total: 2 }]);
    expect(await newest("first")).toEqual([{ total: 1 }]);
  });

  it("orders objects by their first event, as one pair", async () => {
    // Both begin at one time: "x" with the first event, "y" with the second,
    // and "y" has the event whose identifier comes first of all.
    recordEvents(
      db,
      "business",
      [
        { orderId: "x", amount: 1 },
        { orderId: "y", amount: 2 },
        { orderId: "y", amount: 40 },
      ],
      HOUR,
    );
    db.exec(`UPDATE events SET event_id = 'a'
      WHERE json_extract(properties_json,'$.amount') = 40`);
    db.exec(`UPDATE events SET occurred_at = (SELECT min(occurred_at) FROM events
        WHERE json_extract(properties_json,'$.amount') = 1)
      WHERE json_extract(properties_json,'$.amount') = 2`);
    const first = async () => {
      const [row] = await read({
        measures: { orders: countOf("event") },
        statistics: { first: { operation: "first", field: amount } },
        perObject: per("/orderId", "sum", "/amount"),
      });
      return row;
    };
    expect(await first()).toEqual({ orders: 2, first: 1 });
    // The whole identifier counts, whatever it holds.
    db.exec(`UPDATE events
      SET event_id = 'n' || char(0) || (3 - json_extract(properties_json,'$.amount'))
      WHERE json_extract(properties_json,'$.amount') < 3`);
    expect(await first()).toEqual({ orders: 2, first: 42 });
  });

  it("keeps the last value of every day", async () => {
    const rows = times(12, (index) => ({ orderId: "o", amount: index }));
    recordEvents(db, "business", rows, 8 * HOUR);
    const days = await read(
      {
        dimensions: { day: eventTime },
        interval: "day",
        measures: { total: reduce("sum", amount) },
        perObject: per("/orderId", "last", "/amount"),
      },
      true,
    );
    const last = new Map<number, number>();
    for (const [index] of rows.entries()) {
      const at = recordedAt(index, rows.length, 8 * HOUR);
      last.set(at - (at % (24 * HOUR)), index);
    }
    expect(
      days.map(({ total }) => total).sort((a, b) => Number(a) - Number(b)),
    ).toEqual([...last.values()]);
  });

  it("keeps a text, or a yes or no, that an object had last", async () => {
    recordEvents(db, "business", [
      { orderId: "a", state: "paid", ok: true },
      { orderId: "b", state: "paid", ok: false },
      { orderId: "a", state: "it's sent", ok: false },
      // Says nothing of its state, and hides nothing.
      { orderId: "b", note: "x" },
      { orderId: "c", state: "paid", ok: true },
    ]);
    const state = propertyField("/state", "string");
    const last = (
      path: string,
      valueType: "string" | "boolean",
      having?: EventPerObject["having"],
      operation: EventPerObject["operation"] = "last",
    ) => per("/orderId", operation, path, having, valueType);
    const orders = { orders: countOf("event") };
    const sorted = (rows: Awaited<ReturnType<typeof read>>) =>
      rows.map((row) => JSON.stringify(row)).sort();
    expect(
      sorted(
        await read({
          dimensions: { state },
          measures: orders,
          perObject: last("/state", "string"),
        }),
      ),
    ).toEqual(
      sorted([
        { state: "it's sent", orders: 1 },
        { state: "paid", orders: 2 },
      ]),
    );
    const those = (
      path: string,
      valueType: "string" | "boolean",
      value: string | boolean,
      operation?: EventPerObject["operation"],
    ) =>
      read({
        measures: orders,
        perObject: last(path, valueType, { operator: "eq", value }, operation),
      });
    expect(await those("/state", "string", "it's sent")).toEqual([
      { orders: 1 },
    ]);
    expect(await those("/state", "string", "paid", "first")).toEqual([
      { orders: 3 },
    ]);
    expect(await those("/ok", "boolean", true)).toEqual([{ orders: 1 }]);
    expect(await those("/ok", "boolean", false)).toEqual([{ orders: 2 }]);
  });

  it("tells a text from a number, and never mixes them up", async () => {
    recordEvents(db, "business", [
      { orderId: "7", amount: 1 },
      { orderId: "7", amount: "n/a" },
    ]);
    await expect(
      read({
        measures: { total: reduce("sum", amount) },
        perObject: per("/orderId", "last", "/amount"),
      }),
    ).rejects.toThrow('"path":"fields"');
    await expect(
      read({
        measures: { total: reduce("sum", amount) },
        perObject: per("/orderId", "sum", "/amount"),
      }),
    ).rejects.toThrow('"path":"fields"');
  });

  it("reduces visitors and sessions as well", async () => {
    recordEvents(db, "business", BUSINESS.payment);
    for (const kind of ["visitor", "session"] as const)
      // Events of the server belong to neither.
      expect(
        await read({
          measures: { orders: countOf("event") },
          perObject: {
            by: { kind },
            operation: "sum",
            field: amount,
          },
        }),
      ).toEqual([{ orders: 0 }]);
  });
});

describe("what may be asked per object", () => {
  const query = {
    source: "event",
    measures: [{ id: "n", ...countOf("event") }],
    perObject: per("/orderId", "last", "/amount"),
  };
  const ok = (extra: object) =>
    CanvasExploreEventParamsSchema.safeParse({ ...query, ...extra }).success;

  it("takes the objects and their one value only", () => {
    expect(ok({})).toBe(true);
    expect(ok({ measures: [{ id: "n", ...countOf("visitor") }] })).toBe(false);
    expect(
      ok({
        measures: [
          { id: "n", ...reduce("sum", propertyField("/fee", "number")) },
        ],
      }),
    ).toBe(false);
    expect(
      ok({
        measures: [{ id: "n", ...reduce("count_distinct", amount) }],
      }),
    ).toBe(false);
    expect(
      ok({
        statistics: [
          { id: "m", ...percentile(propertyField("/fee", "number"), 0.5) },
        ],
      }),
    ).toBe(false);
    expect(ok({ grain: "visit" })).toBe(false);
    expect(
      ok({
        statistics: [{ id: "m", ...percentile(amount, 0.5) }],
        statisticRollup: { by: "visitor", operation: "sum" },
      }),
    ).toBe(false);
  });

  it("compares a text or a yes or no only as the same", () => {
    const text = (
      operation: EventPerObject["operation"],
      having?: EventPerObject["having"],
      valueType: "string" | "boolean" = "string",
    ) =>
      ok({
        perObject: per("/orderId", operation, "/state", having, valueType),
      });
    for (const operation of ["last", "first", "count"] as const)
      expect(text(operation)).toBe(true);
    for (const operation of ["min", "max", "sum"] as const)
      expect(text(operation)).toBe(false);
    expect(text("last", { operator: "eq", value: "paid" })).toBe(true);
    expect(text("last", { operator: "eq", value: true }, "boolean")).toBe(true);
    expect(text("last", { operator: "gt", value: "paid" })).toBe(false);
    expect(text("last", { operator: "eq", value: 1 })).toBe(false);
    expect(text("last", { operator: "eq", value: "true" }, "boolean")).toBe(
      false,
    );
    expect(text("count", { operator: "gte", value: 2 })).toBe(true);
    expect(text("count", { operator: "eq", value: "paid" })).toBe(false);
  });

  it("treats how many events an object has as no amount of money", () => {
    const minor = propertyField("/amountMinor", "number");
    const asked = (
      operation: "count" | "sum",
      measure = "sum" as "sum" | "avg",
    ) => ({
      eventTargets: ["system:@purchase"],
      measures: [{ id: "n", ...reduce(measure, minor) }],
      statistics: [{ id: "m", ...percentile(minor, 0.5) }],
      perObject: { by: { kind: "visitor" }, operation, field: minor },
    });
    expect(ok(asked("count"))).toBe(true);
    expect(ok(asked("count", "avg"))).toBe(true);
    expect(ok(asked("sum"))).toBe(false);
    expect(ok({ ...asked("sum"), statistics: [] })).toBe(false);
    const units = (operation: "count" | "sum") => {
      const input = CanvasExploreEventParamsSchema.parse({
        ...query,
        ...asked(operation),
        statistics: [],
        dimensions: [
          { id: "currency", field: propertyField("/currency", "string") },
        ],
      });
      const columns = eventExploreColumns({
        ...input,
        eventTargets: [{ system: true, name: "@purchase" }],
      });
      return canvasExploreColumns(input, columns).base.map(({ unit }) => unit);
    };
    expect(units("sum")).toEqual([null, "minor-unit"]);
    expect(units("count")).toEqual([null, null]);
  });

  it("is no part of the public query", () => {
    expect(ExploreEventParamsSchema.safeParse(query).success).toBe(false);
  });
});
