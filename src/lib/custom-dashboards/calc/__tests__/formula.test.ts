import { describe, expect, it } from "vitest";

import {
  calculatedParamsSchema,
  evaluateFormula,
  MAX_FORMULA_NODES,
  parseFormula,
} from "@/lib/custom-dashboards/calc/formula";

const evaluate = (formula: string, values: Record<string, number | null>) => {
  const parsed = parseFormula(formula);
  if (!parsed.ok) throw new Error(`parse failed at ${parsed.offset}`);
  return evaluateFormula(parsed.node, values);
};

describe("calculated metric formulas", () => {
  it("respects precedence, parentheses and unary minus", () => {
    expect(evaluate("A + B * 2", { A: 1, B: 3 })).toBe(7);
    expect(evaluate("(A + B) * 2", { A: 1, B: 3 })).toBe(8);
    expect(evaluate("(A - B) / B", { A: 150, B: 100 })).toBe(0.5);
    expect(evaluate("-A + 10", { A: 4 })).toBe(6);
    expect(evaluate("a / b", { A: 1, B: 4 })).toBe(0.25);
    expect(parseFormula("A / B")).toMatchObject({
      ok: true,
      operands: ["A", "B"],
    });
  });

  it("returns null for division by zero and missing operands", () => {
    expect(evaluate("A / B", { A: 1, B: 0 })).toBeNull();
    expect(evaluate("A + B", { A: 1, B: null })).toBeNull();
    expect(evaluate("A + B", { A: 1 })).toBeNull();
  });

  it("rejects code, unknown names, functions and runaway expressions", () => {
    for (const bad of [
      "",
      "A +",
      "max(A, B)",
      "G + 1",
      "AB",
      "A.b",
      "1 + 2",
      "A; B",
      "(A",
      "A)",
      "constructor",
    ])
      expect(parseFormula(bad).ok, bad).toBe(false);
    const long = Array.from({ length: MAX_FORMULA_NODES }, () => "A").join("+");
    expect(parseFormula(long).ok).toBe(false);
    expect(parseFormula("((((((((((A))))))))))").ok).toBe(false);
  });

  it("validates params: operands must exist and cannot nest calculations", () => {
    const operand = { definitionId: "traffic.visitors" };
    expect(
      calculatedParamsSchema.safeParse({
        operands: { A: operand, B: operand },
        formula: "A / B",
      }).success,
    ).toBe(true);
    expect(
      calculatedParamsSchema.safeParse({
        operands: { A: operand },
        formula: "A / B",
      }).success,
    ).toBe(false);
    expect(
      calculatedParamsSchema.safeParse({
        operands: { A: { definitionId: "calculated" } },
        formula: "A",
      }).success,
    ).toBe(false);
  });
});
