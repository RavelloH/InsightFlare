import { describe, expect, it } from "vitest";

import {
  type InsightShape,
  insightShape,
  type ShapedInsight,
} from "@/lib/insights/shape";

const START = 100;

/** Four ordinary weeks of about 10 a day, then the days from the start on. */
function insight(
  after: readonly number[],
  { before = Array<number>(28).fill(10), value = 60, expected = 10 } = {},
): ShapedInsight {
  return {
    family: "traffic",
    startDay: START,
    lastDay: START,
    signals: [
      {
        metric: "visitors",
        name: "",
        window: "day",
        value,
        expected,
        change: value / expected - 1,
        strong: true,
      },
    ],
    series: { first: START - before.length, values: [...before, ...after] },
  };
}

describe("insightShape", () => {
  it.each<[string, readonly number[], InsightShape | undefined]>([
    ["a day that passed", [60, 10, 11, 9], "brief"],
    ["a few days that passed", [60, 70, 55, 10, 11, 9], "brief"],
    ["a day later than the start", [10, 12, 60, 10, 11, 9], "brief"],
    ["a day that just happened", [60, 10], undefined],
    ["a level that was kept", [60, 58, 62, 61, 59, 60], "step"],
    ["a level that is still new", [60, 58, 62], undefined],
    ["days that go up and down", [60, 10, 10, 60, 10, 60, 10], undefined],
  ])("reads %s", (_, after, shape) => {
    expect(insightShape(insight(after))).toBe(shape);
  });

  it("reads a fall", () => {
    const fall = insight([0, 10, 11, 9], { value: 0, expected: 10 });
    expect(insightShape(fall)).toBe("brief");
  });

  it("sees the weeks that climbed towards a change", () => {
    const before = [10, 20, 30, 40].flatMap((level) =>
      Array<number>(7).fill(level),
    );
    expect(insightShape(insight([60], { before }))).toBe("gradual");
  });

  it("says nothing about a small change", () => {
    const small = insight([14, 10, 10, 10], { value: 14 });
    expect(insightShape(small)).toBeUndefined();
  });

  it("says nothing without enough days before", () => {
    const young = insight([60, 10, 10, 10], { before: [10, 10, 10] });
    expect(insightShape(young)).toBeUndefined();
  });
});
