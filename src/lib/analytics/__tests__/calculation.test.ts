import { describe, expect, it } from "vitest";

import {
  accumulateSessionBounceRate,
  ARITHMETIC_SYMBOLS,
  arithmeticOperatorBySymbol,
  averageNumbers,
  calculateArithmetic,
  countDistinctBy,
  finalizeSessionBounceRate,
  finiteNumber,
  mergeSessionBounceRates,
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
    const a = accumulateSessionBounceRate(1, 1)!;
    const b = accumulateSessionBounceRate(0, 4)!;
    const c = accumulateSessionBounceRate(2, 5)!;
    const empty = accumulateSessionBounceRate(0, 0)!;
    for (const [x, y, z] of [
      [a, b, c],
      [c, a, b],
      [b, c, a],
    ] as const) {
      const firstTwo = mergeSessionBounceRates(x, y)!;
      const lastTwo = mergeSessionBounceRates(y, z)!;
      expect(mergeSessionBounceRates(firstTwo, z)).toEqual(
        mergeSessionBounceRates(x, lastTwo),
      );
      expect(
        finalizeSessionBounceRate(mergeSessionBounceRates(firstTwo, z)!),
      ).toBe(0.3);
    }
    expect(finalizeSessionBounceRate(mergeSessionBounceRates(a, b)!)).toBe(0.2);
    expect(finalizeSessionBounceRate(empty)).toBeNull();
    expect(finalizeSessionBounceRate(b)).toBe(0);
    const max = accumulateSessionBounceRate(1, Number.MAX_SAFE_INTEGER)!;
    expect(finalizeSessionBounceRate(max)).toBe(1 / Number.MAX_SAFE_INTEGER);
    expect(mergeSessionBounceRates(max, a)).toBeNull();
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
      expect(accumulateSessionBounceRate(bounces, sessions)).toBeNull();
    }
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
