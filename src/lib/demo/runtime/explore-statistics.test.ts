import { describe, expect, it } from "vitest";

import type { ExploreStatisticSample } from "@/lib/analytics/explore-statistic-values";

import {
  demoRollupSample,
  demoStatistics,
  demoStatisticUnits,
  demoUnitStatisticReader,
} from "./explore-statistics";

type Item = { readonly visitor?: string; readonly amount: number | null };
const sample = (item: Item): ExploreStatisticSample =>
  item.amount === null
    ? { kind: "null" }
    : {
        kind: "value",
        value: Number.isSafeInteger(item.amount)
          ? BigInt(item.amount)
          : item.amount,
      };

describe("Demo per-visitor statistic rollup", () => {
  const items: Item[] = [
    { visitor: "v1", amount: 10 },
    { visitor: "v2", amount: 7 },
    { visitor: "v1", amount: 5 },
    { visitor: "v3", amount: null },
    { amount: 100 },
    { amount: 200 },
  ];

  it("groups by visitor in first-seen order and keeps visitorless facts together", () => {
    const units = demoStatisticUnits(
      items,
      { by: "visitor", operation: "sum" },
      (item) => item.visitor,
    );
    expect(units.map((unit) => [unit.id, unit.items.length])).toEqual([
      ["v1", 2],
      ["v2", 1],
      ["v3", 1],
      [undefined, 2],
    ]);
    expect(
      demoStatisticUnits(items, undefined, (item) => item.visitor),
    ).toHaveLength(items.length);
  });

  it("mirrors the SQLite reducers", () => {
    const samples = [sample(items[0]!), sample(items[2]!), { kind: "null" }];
    expect(
      demoRollupSample(samples as ExploreStatisticSample[], "sum"),
    ).toEqual({ kind: "value", value: 15n });
    expect(
      demoRollupSample(samples as ExploreStatisticSample[], "count"),
    ).toEqual({ kind: "value", value: 2n });
    expect(
      demoRollupSample(samples as ExploreStatisticSample[], "avg"),
    ).toEqual({ kind: "value", value: 7.5 });
    expect(
      demoRollupSample(samples as ExploreStatisticSample[], "min"),
    ).toEqual({ kind: "value", value: 5n });
    expect(demoRollupSample([{ kind: "null" }], "sum")).toEqual({
      kind: "null",
    });
  });

  it("computes statistics across visitors, with visitorless facts as one missing value", () => {
    const rollup = { by: "visitor", operation: "sum" } as const;
    const read = demoUnitStatisticReader(
      rollup,
      (item: Item, _field: "amount") => sample(item),
    );
    const result = demoStatistics(
      [{ id: "median", operation: "median", field: "amount" }],
      demoStatisticUnits(items, rollup, (item) => item.visitor),
      read,
    );
    expect(result.measures).toEqual({ median: "11" });
    expect(result.statistics?.median?.sample).toEqual({
      total: 4,
      valid: 2,
      null: 1,
      missing: 1,
    });
  });
});
