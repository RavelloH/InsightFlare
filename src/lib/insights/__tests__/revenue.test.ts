import { describe, expect, it } from "vitest";

import type { InsightDay } from "@/lib/insights/day-summary";
import type { InsightRecord } from "@/lib/insights/lifecycle";
import {
  findRevenueChange,
  followRevenue,
  isMostlyOrders,
} from "@/lib/insights/revenue";

import { site } from "./fixtures";

/** Orders and their amount in cents on a day. */
type Sales = readonly [orders: number, amount: number];

const USUAL: Sales = [10, 10_000];

function daysOf(
  length: number,
  sales: (index: number) => Sales = () => USUAL,
): InsightDay[] {
  return site(length).map((day, index): InsightDay => {
    const found = sales(index);
    const revenue: InsightDay["revenue"] = found[0] ? { USD: found } : {};
    return { ...day, revenue };
  });
}

function follow(days: readonly InsightDay[]) {
  const insights: InsightRecord[] = [];
  const changes: string[] = [];
  for (let end = 1; end <= days.length; end += 1)
    followRevenue({
      days: days.slice(0, end),
      insights,
      createId: () => `id-${insights.length}`,
      log: (record, kind) => changes.push(`${record.direction} ${kind}`),
    });
  return { insights, changes };
}

describe("findRevenueChange", () => {
  it("finds many more orders than usual", () => {
    const found = findRevenueChange(
      daysOf(40, (index) => (index === 39 ? [40, 40_000] : USUAL)),
      "USD",
    )!;
    expect(found).toMatchObject({
      direction: "up",
      weekly: false,
      signal: {
        metric: "revenue",
        name: "USD",
        value: 40_000,
        expected: 10_000,
        change: 3,
        orders: { value: 40, expected: 10, usual: 10 },
      },
    });
    expect(isMostlyOrders(found.signal)).toBe(true);
  });

  it("tells that the orders were worth more", () => {
    const found = findRevenueChange(
      daysOf(40, (index) => (index === 39 ? [10, 40_000] : USUAL)),
      "USD",
    )!;
    expect(found.direction).toBe("up");
    expect(isMostlyOrders(found.signal)).toBe(false);
  });

  it("counts the usual orders apart from their amount", () => {
    // Every eighth order is large, which raises what one order is worth.
    const uneven = (index: number): Sales =>
      index % 7 === 0 ? [10, 500_000] : [10, 10_000];
    const found = findRevenueChange(
      daysOf(40, (index) => (index === 39 ? [10, 2_000_000] : uneven(index))),
      "USD",
    )!;
    expect(found.signal.orders!.usual).toBeCloseTo(10);
    expect(found.signal.orders!.expected).not.toBeCloseTo(10);
    expect(isMostlyOrders(found.signal)).toBe(false);
  });

  it("finds a day without any order", () => {
    const found = findRevenueChange(
      daysOf(40, (index) => (index === 39 ? [0, 0] : USUAL)),
      "USD",
    )!;
    expect(found).toMatchObject({ direction: "down", signal: { value: 0 } });
    expect(isMostlyOrders(found.signal)).toBe(true);
  });

  it("does not judge a few orders", () => {
    const days = daysOf(40, (index) =>
      index === 39 ? [2, 90_000] : index % 7 === 0 ? [1, 1000] : [0, 0],
    );
    expect(findRevenueChange(days, "USD")).toBeNull();
  });

  it("does not compare with a long pause", () => {
    const days = daysOf(70, (index) =>
      index < 20 || index === 69 ? [20, 20_000] : [0, 0],
    );
    expect(findRevenueChange(days, "USD")).toBeNull();
  });

  it("does not judge a shop that has only just opened", () => {
    const days = daysOf(40, (index) => (index < 37 ? [0, 0] : [40, 40_000]));
    expect(findRevenueChange(days, "USD")).toBeNull();
  });

  it("does not take days that were not counted for days without orders", () => {
    const days = daysOf(40).map((day, index) =>
      index === 30 ? { ...day, revenue: undefined } : day,
    );
    days[39] = { ...days[39]!, revenue: { USD: [40, 40_000] } };
    expect(findRevenueChange(days, "USD")).toBeNull();
  });
});

describe("followRevenue", () => {
  it("tells of a rise once, and not of coming back from it", () => {
    const { insights, changes } = follow(
      daysOf(70, (index) => (index === 39 ? [60, 60_000] : USUAL)),
    );
    expect(insights).toHaveLength(1);
    expect(insights[0]).toMatchObject({
      family: "revenue",
      direction: "up",
      status: "recovered",
      important: true,
    });
    expect(changes).toEqual(["up new", "up recovered"]);
  });

  it("tells that the new level stayed", () => {
    const { insights, changes } = follow(
      daysOf(70, (index) => (index < 39 ? USUAL : [30, 30_000])),
    );
    expect(insights).toHaveLength(1);
    expect(insights[0]!.status).toBe("level");
    expect(changes).toEqual(["up new", "up level"]);
  });

  it("keeps currencies apart", () => {
    const days = daysOf(40).map((day, index) => ({
      ...day,
      revenue: {
        USD: USUAL,
        EUR: index === 39 ? ([40, 40_000] as const) : USUAL,
      },
    }));
    const { insights } = follow(days);
    expect(insights.map(({ signals }) => signals[0]!.name)).toEqual(["EUR"]);
  });
});
