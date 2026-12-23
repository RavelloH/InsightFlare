import { describe, expect, it } from "vitest";

import {
  accumulateObservedFixedBands,
  accumulateObservedSessionPageMoments,
  accumulateVisitDurationSamples,
  accumulateVisitSiteMetric,
  ARITHMETIC_SYMBOLS,
  arithmeticOperatorBySymbol,
  averageNumbers,
  calculateArithmetic,
  countDistinctBy,
  finalizeObservedFixedBands,
  finalizeObservedSessionPageMoment,
  finalizeVisitDurationStatistic,
  finalizeVisitSiteMetric,
  finiteNumber,
  mergeObservedFixedBands,
  mergeObservedSessionPageMoments,
  mergeVisitDurationSamples,
  mergeVisitSiteMetricStates,
  negateNumber,
  OBSERVED_SESSION_PAGE_MOMENT_FIELDS,
  observedPageRatePrecision,
  scalarExtremum,
  sumNumbers,
  VISIT_DURATION_STATISTIC_FIELDS,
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

  it("distinguishes exact reduced fractions, rounded binary64 and undefined rates", () => {
    expect(observedPageRatePrecision(0, 0)).toBe("not-applicable");
    expect(observedPageRatePrecision(0, 7)).toBe("exact");
    expect(observedPageRatePrecision(7, 7)).toBe("exact");
    expect(observedPageRatePrecision(3, 12)).toBe("exact");
    expect(observedPageRatePrecision(2, 3)).toBe("binary64");
    expect(observedPageRatePrecision(1, 5)).toBe("binary64");
    expect(observedPageRatePrecision(1, 2 ** 52)).toBe("exact");
    expect(
      observedPageRatePrecision(
        Number.MAX_SAFE_INTEGER - 1,
        Number.MAX_SAFE_INTEGER,
      ),
    ).toBe("binary64");
  });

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

  it("merges exact duration atom families, preserves measured zero extrema, and refuses contradictory or unsafe state", () => {
    const empty = accumulateVisitDurationSamples({
      validCount: 0,
      sumMs: 0,
      minMs: null,
      maxMs: null,
    })!;
    const zero = accumulateVisitDurationSamples({
      validCount: 2,
      sumMs: 0,
      minMs: 0,
      maxMs: 0,
    })!;
    const a = accumulateVisitDurationSamples({
      validCount: 3,
      sumMs: 24,
      minMs: 0,
      maxMs: 12,
    })!;
    const b = accumulateVisitDurationSamples({
      validCount: 3,
      sumMs: 460,
      minMs: 100,
      maxMs: 180,
    })!;
    const finish = (value: typeof empty) =>
      VISIT_DURATION_STATISTIC_FIELDS.map((id) =>
        finalizeVisitDurationStatistic(value, id),
      );
    expect(finish(empty)).toEqual([null, null, null]);
    expect(finish(zero)).toEqual([0, 0, 0]);
    expect(mergeVisitDurationSamples(empty, a)).toEqual(a);
    expect(mergeVisitDurationSamples(b, a)).toEqual(
      mergeVisitDurationSamples(a, b),
    );
    expect(finish(mergeVisitDurationSamples(a, b)!)).toEqual([484, 0, 180]);
    expect(
      finish(
        accumulateVisitDurationSamples({
          validCount: 2,
          sumMs: 22,
          minMs: 11,
          maxMs: 11,
        })!,
      ),
    ).toEqual([22, 11, 11]);
    for (const duration of [
      { validCount: 0, sumMs: 0, minMs: 0, maxMs: 0 },
      { validCount: 1, sumMs: 1, minMs: null, maxMs: 1 },
      { validCount: 1, sumMs: 1, minMs: 0, maxMs: 1 },
      { validCount: 3, sumMs: 4, minMs: 1, maxMs: 3 },
      { validCount: 3, sumMs: 140, minMs: 50, maxMs: 40 },
      { validCount: 2, sumMs: 1, minMs: 0.5, maxMs: 0.5 },
      { validCount: 1, sumMs: -1, minMs: -1, maxMs: -1 },
      { validCount: 1, sumMs: Infinity, minMs: Infinity, maxMs: Infinity },
      { validCount: 1, sumMs: Number.MAX_SAFE_INTEGER + 1, minMs: 1, maxMs: 1 },
    ])
      expect(accumulateVisitDurationSamples(duration)).toBeNull();
    const max = accumulateVisitDurationSamples({
      validCount: 1,
      sumMs: Number.MAX_SAFE_INTEGER,
      minMs: Number.MAX_SAFE_INTEGER,
      maxMs: Number.MAX_SAFE_INTEGER,
    })!;
    expect(mergeVisitDurationSamples(a, max)).toBeNull();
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

  it("preserves integer moments for Page-weighted size and explicitly population/sample variance", () => {
    const read = (
      state: NonNullable<
        ReturnType<typeof accumulateObservedSessionPageMoments>
      >,
    ) =>
      OBSERVED_SESSION_PAGE_MOMENT_FIELDS.map((field) =>
        finalizeObservedSessionPageMoment(state, field),
      );
    const empty = accumulateObservedSessionPageMoments({
      sessions: 0,
      pages: 0,
      squaredPages: 0,
    })!;
    const one = accumulateObservedSessionPageMoments({
      sessions: 1,
      pages: 1,
      squaredPages: 1,
    })!;
    const another = accumulateObservedSessionPageMoments({
      sessions: 1,
      pages: 3,
      squaredPages: 9,
    })!;
    expect(read(empty)).toEqual([null, null, null]);
    expect(read(one)).toEqual([1, 0, null]);
    expect(mergeObservedSessionPageMoments(empty, one)).toEqual(one);
    expect(mergeObservedSessionPageMoments(one, another)).toEqual(
      mergeObservedSessionPageMoments(another, one),
    );
    expect(read(mergeObservedSessionPageMoments(one, another)!)).toEqual([
      2.5, 1, 2,
    ]);
    expect(
      read(
        accumulateObservedSessionPageMoments({
          sessions: 2,
          pages: 19999,
          squaredPages: 199980001,
        })!,
      ),
    ).toEqual([199980001 / 19999, 0.25, 0.5]);
    expect(
      read(
        accumulateObservedSessionPageMoments({
          sessions: 2,
          pages: 20000,
          squaredPages: 399960002,
        })!,
      ),
    ).toEqual([399960002 / 20000, 99980001, 199960002]);
    for (const invalid of [
      { sessions: 0, pages: 1, squaredPages: 1 },
      { sessions: 2, pages: 1, squaredPages: 1 },
      { sessions: 2, pages: 4, squaredPages: 9 },
      { sessions: 2, pages: 4, squaredPages: 12 },
      { sessions: 2, pages: 4.5, squaredPages: 17 },
      { sessions: 1, pages: 20001, squaredPages: 400040001 },
      { sessions: 1, pages: 3, squaredPages: Infinity },
    ])
      expect(accumulateObservedSessionPageMoments(invalid)).toBeNull();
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
