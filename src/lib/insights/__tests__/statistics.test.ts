import { describe, expect, it } from "vitest";

import {
  countTailScore,
  fitBaseline,
  normalTails,
  shareTailScore,
} from "@/lib/insights/statistics";

// The reference numbers come from an independent implementation in Python.
describe("insight statistics", () => {
  it("fits weekdays and level without following an old spike", () => {
    const values = Array.from({ length: 28 }, (_, index) => {
      if (index === 10) return 400;
      return [40, 42, 38, 41, 39, 20, 18][index % 7]!;
    });
    const weekdays = values.map((_, index) => (index + 4) % 7);
    const { level, weekday, dispersion } = fitBaseline(values, weekdays);

    expect(level).toBeCloseTo(46.821429, 5);
    expect(dispersion).toBeCloseTo(1.723775, 5);
    [
      2.195017, 0.888635, 0.618103, 0.589626, 0.902873, 0.93135, 0.874396,
    ].forEach((factor, day) => expect(weekday[day]).toBeCloseTo(factor, 5));
  });

  it.each([
    [5, 20, 0.05, 6.404202313343028e-3],
    [60, 20, 0.05, 1.6335070218032044e-5],
    [0, 12, 0.1, 1.2562099826100817e-3],
    [20, 20, 0.02, 1],
    [700, 500, 0.03, 5.2447772378792834e-2],
  ])("scores a count of %i for %i expected", (value, mean, spread, score) => {
    expect(countTailScore(value, mean, spread) / score).toBeCloseTo(1, 6);
  });

  it("scores very large counts without counting up to them", () => {
    expect(countTailScore(30_000, 30_000, 0.01)).toBeCloseTo(1, 6);
    expect(countTailScore(90_000, 30_000, 0.01)).toBeLessThan(1e-6);
  });

  it.each([
    [0, 100, 4, 96, 0.11876642093718866],
    [12, 100, 4, 96, 0.030132340096681885],
    [300, 2000, 30, 270, 0.014800727179364571],
  ])("scores %i of %i", (value, total, alpha, beta, score) => {
    expect(shareTailScore(value, total, alpha, beta) / score).toBeCloseTo(1, 6);
  });

  it("scores a share where everyone or no one is usual", () => {
    expect(shareTailScore(50, 50, 96, 4)).toBeGreaterThan(0.1);
    expect(shareTailScore(50, 50, 4, 96)).toBeLessThan(1e-9);
  });

  it.each([
    [0.5, 0.6170750774519739],
    [-2, 0.04550026389635843],
    [3.5, 4.6525815807105003e-4],
    [6, 1.9731752900754032e-9],
  ])("knows the tails of a normal distribution at %f", (z, tails) => {
    expect(normalTails(z) / tails).toBeCloseTo(1, 5);
  });
});
