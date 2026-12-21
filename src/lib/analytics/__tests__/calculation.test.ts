import { describe, expect, it } from "vitest";

import {
  accumulateObservedFixedBands,
  accumulateVisitSiteMetric,
  ARITHMETIC_SYMBOLS,
  arithmeticOperatorBySymbol,
  averageNumbers,
  calculateArithmetic,
  countDistinctBy,
  finalizeObservedFixedBands,
  finalizeVisitSiteMetric,
  finiteNumber,
  mergeObservedFixedBands,
  mergeVisitSiteMetricStates,
  negateNumber,
  scalarExtremum,
  sumNumbers,
} from "@/lib/analytics/calculation";

import { arithmeticFixtures } from "./arithmetic-fixtures";

describe("shared analytics calculation", () => {
  it.each(arithmeticFixtures)(
    "$operator($left, $right) = $expected",
    ({ operator, left, right, expected }) => {
      expect(calculateArithmetic(operator, left, right)).toBe(expected);
      expect(arithmeticOperatorBySymbol[ARITHMETIC_SYMBOLS[operator]]).toBe(
        operator,
      );
    },
  );

  it("does not coerce values, erase signed zero, or claim exact integers", () => {
    for (const value of [
      null,
      undefined,
      false,
      "2",
      Infinity,
      -Infinity,
      NaN,
    ]) {
      expect(finiteNumber(value)).toBeNull();
      expect(negateNumber(value)).toBeNull();
      expect(calculateArithmetic("add", value, 1)).toBeNull();
    }
    const approximate = Number.MAX_SAFE_INTEGER + 1;
    expect(Number.isSafeInteger(approximate)).toBe(false);
    expect(finiteNumber(approximate)).toBe(approximate);
    expect(negateNumber(0)).toBe(-0);
    expect(negateNumber(-0)).toBe(0);
    expect(calculateArithmetic("mul", -0, 3)).toBe(-0);
  });

  it("uses explicit empty sum policies and ignores non-finite or nonnumeric inputs", () => {
    const empty = [null, undefined, "1", false, Infinity];
    expect(sumNumbers(empty, "zero")).toBe(0);
    expect(sumNumbers(empty, "null")).toBeNull();
    expect(averageNumbers(empty)).toBeNull();
    expect(sumNumbers([0], "null")).toBe(0);
    expect(sumNumbers([...empty, 1.5, -3], "null")).toBe(-1.5);
    expect(averageNumbers([...empty, 0, 1, 4])).toBeCloseTo(5 / 3);
    expect(sumNumbers([1e308, 1e308], "zero")).toBeNull();
    expect(averageNumbers([1e308, 1e308])).toBeNull();
  });

  it("merges raw ratio atoms associatively within exact bounds, then finalizes only once", () => {
    const a = accumulateVisitSiteMetric("bounceRate", 1, 1)!;
    const b = accumulateVisitSiteMetric("bounceRate", 0, 4)!;
    const c = accumulateVisitSiteMetric("bounceRate", 2, 5)!;
    const empty = accumulateVisitSiteMetric("bounceRate", 0, 0)!;
    for (const [x, y, z] of [
      [a, b, c],
      [c, a, b],
      [b, c, a],
    ] as const) {
      const firstTwo = mergeVisitSiteMetricStates(x, y)!;
      const lastTwo = mergeVisitSiteMetricStates(y, z)!;
      expect(mergeVisitSiteMetricStates(firstTwo, z)).toEqual(
        mergeVisitSiteMetricStates(x, lastTwo),
      );
      expect(
        finalizeVisitSiteMetric(mergeVisitSiteMetricStates(firstTwo, z)!),
      ).toBe(0.3);
    }
    expect(finalizeVisitSiteMetric(mergeVisitSiteMetricStates(a, b)!)).toBe(
      0.2,
    );
    expect(finalizeVisitSiteMetric(empty)).toBeNull();
    expect(finalizeVisitSiteMetric(b)).toBe(0);
    const max = accumulateVisitSiteMetric(
      "bounceRate",
      1,
      Number.MAX_SAFE_INTEGER,
    )!;
    expect(finalizeVisitSiteMetric(max)).toBe(1 / Number.MAX_SAFE_INTEGER);
    expect(mergeVisitSiteMetricStates(max, a)).toBeNull();
    for (const [bounces, sessions] of [
      [-1, 1],
      [1, -1],
      [1, 0],
      [0.5, 1],
      [0, 1.5],
      [NaN, 0],
      [0, Infinity],
      [0, Number.MAX_SAFE_INTEGER + 1],
    ] as const) {
      expect(
        accumulateVisitSiteMetric("bounceRate", bounces, sessions),
      ).toBeNull();
    }
  });

  it("uses duration samples, not sessions, and rejects non-exact, undefined, or cross-metric atoms", () => {
    const a = accumulateVisitSiteMetric("durationSampleMeanMs", 100, 1)!;
    const b = accumulateVisitSiteMetric("durationSampleMeanMs", 60, 3)!;
    const zero = accumulateVisitSiteMetric("durationSampleMeanMs", 0, 1)!;
    const empty = accumulateVisitSiteMetric("durationSampleMeanMs", 0, 0)!;
    expect(finalizeVisitSiteMetric(mergeVisitSiteMetricStates(a, b)!)).toBe(40);
    expect(mergeVisitSiteMetricStates(a, b)).toEqual(
      mergeVisitSiteMetricStates(b, a),
    );
    expect(finalizeVisitSiteMetric(zero)).toBe(0);
    expect(finalizeVisitSiteMetric(empty)).toBeNull();
    expect(
      mergeVisitSiteMetricStates(
        a,
        accumulateVisitSiteMetric("bounceRate", 1, 2)!,
      ),
    ).toBeNull();
    for (const [sum, count] of [
      [-1, 1],
      [0, -1],
      [1, 0],
      [0.5, 2],
      [0, 1.5],
      [NaN, 0],
      [0, Infinity],
    ] as const)
      expect(
        accumulateVisitSiteMetric("durationSampleMeanMs", sum, count),
      ).toBeNull();
    expect(
      mergeVisitSiteMetricStates(
        a,
        accumulateVisitSiteMetric(
          "durationSampleMeanMs",
          Number.MAX_SAFE_INTEGER,
          1,
        )!,
      ),
    ).toBeNull();
  });

  it("uses a bounded true raw View count, not a disguised ratio state", () => {
    const a = accumulateVisitSiteMetric("views", 2)!;
    const b = accumulateVisitSiteMetric("views", 5)!;
    expect(a).toMatchObject({ metric: "views", count: 2 });
    expect(a).not.toHaveProperty("denominator");
    expect(accumulateVisitSiteMetric("views", 2, 1)).toBeNull();
    expect(finalizeVisitSiteMetric(mergeVisitSiteMetricStates(a, b)!)).toBe(7);
    expect(
      finalizeVisitSiteMetric(accumulateVisitSiteMetric("views", 0)!),
    ).toBe(0);
    expect(
      mergeVisitSiteMetricStates(
        a,
        accumulateVisitSiteMetric("bounceRate", 1, 2)!,
      ),
    ).toBeNull();
    const max = accumulateVisitSiteMetric("views", Number.MAX_SAFE_INTEGER)!;
    expect(finalizeVisitSiteMetric(max)).toBe(Number.MAX_SAFE_INTEGER);
    expect(mergeVisitSiteMetricStates(a, max)).toBeNull();
    for (const invalid of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(accumulateVisitSiteMetric("views", invalid)).toBeNull();
  });

  it("merges only exact fixed Session bands without mistaking an empty population for measured zero bins", () => {
    const part = { one: 1, two: 0, threeToFive: 2, sixPlus: 0 };
    const a = accumulateObservedFixedBands("session", part)!;
    const b = accumulateObservedFixedBands("session", {
      ...part,
      one: 3,
      threeToFive: 0,
    })!;
    const empty = accumulateObservedFixedBands("session", {
      one: 0,
      two: 0,
      threeToFive: 0,
      sixPlus: 0,
    })!;
    expect(mergeObservedFixedBands(a, b)).toEqual(
      mergeObservedFixedBands(b, a),
    );
    expect(mergeObservedFixedBands(empty, a)).toEqual(a);
    expect(finalizeObservedFixedBands(mergeObservedFixedBands(a, b)!)).toEqual({
      observedCount: 6,
      buckets: { one: 4, two: 0, threeToFive: 2, sixPlus: 0 },
    });
    expect(finalizeObservedFixedBands(empty)).toEqual({
      observedCount: 0,
      buckets: null,
    });
    for (const invalid of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER])
      expect(
        accumulateObservedFixedBands("session", { ...part, one: invalid }),
      ).toBeNull();
    const max = accumulateObservedFixedBands("session", {
      one: Number.MAX_SAFE_INTEGER,
      two: 0,
      threeToFive: 0,
      sixPlus: 0,
    })!;
    expect(mergeObservedFixedBands(a, max)).toBeNull();
  });

  it("does not merge same-looking but incompatible Session and Visitor band definitions", () => {
    const session = accumulateObservedFixedBands("session", {
      one: 1,
      two: 0,
      threeToFive: 0,
      sixPlus: 0,
    })!;
    const visitor = accumulateObservedFixedBands("visitor", {
      zero: 2,
      one: 0,
      two: 0,
      threePlus: 0,
    })!;
    expect(mergeObservedFixedBands(session, visitor)).toBeNull();
    expect(mergeObservedFixedBands(visitor, session)).toBeNull();
    expect(accumulateObservedFixedBands("visitor", session.counts)).toBeNull();
    expect(finalizeObservedFixedBands(visitor)).toEqual({
      observedCount: 2,
      buckets: { zero: 2, one: 0, two: 0, threePlus: 0 },
    });
  });

  it("keeps distinct admissibility and scalar order under adapter control", () => {
    const values = [1, "1", false, 1, null, null, undefined];
    const key = (value: (typeof values)[number]) =>
      value === undefined ? undefined : `${typeof value}:${value}`;
    expect(countDistinctBy(values, key)).toBe(4);
    expect(
      countDistinctBy(values, (value) =>
        value === null ? undefined : key(value),
      ),
    ).toBe(3);
    expect(countDistinctBy([], key)).toBe(0);

    const words = ["a", "cc", "dd", "b"];
    const byLength = (left: string, right: string) =>
      left.length - right.length;
    expect(scalarExtremum(words, "min", byLength)).toBe("a");
    expect(scalarExtremum(words, "max", byLength)).toBe("dd");
    expect(scalarExtremum([], "max", byLength)).toBeNull();
  });
});
