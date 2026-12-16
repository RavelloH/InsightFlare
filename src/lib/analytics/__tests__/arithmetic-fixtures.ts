import type { ArithmeticOperator } from "@/lib/analytics/calculation";

/** Finite operands suitable for both JS and SQLite binding. */
export const arithmeticFixtures = [
  { operator: "add", left: -2.5, right: 1, expected: -1.5 },
  { operator: "sub", left: 3.5, right: -2, expected: 5.5 },
  { operator: "mul", left: -2.5, right: 2, expected: -5 },
  { operator: "div", left: 1, right: 2, expected: 0.5 },
  { operator: "div", left: -7, right: 4, expected: -1.75 },
  { operator: "div", left: 3, right: 0, expected: null },
  { operator: "div", left: -3, right: -0, expected: null },
  { operator: "add", left: 1e308, right: 1e308, expected: null },
  { operator: "sub", left: -1e308, right: 1e308, expected: null },
  { operator: "mul", left: 1e308, right: 2, expected: null },
  { operator: "div", left: 1e308, right: 0.25, expected: null },
] as const satisfies readonly {
  readonly operator: ArithmeticOperator;
  readonly left: number;
  readonly right: number;
  readonly expected: number | null;
}[];
