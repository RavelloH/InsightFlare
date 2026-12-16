import { describe, expect, it } from "vitest";

import {
  CANVAS_FORMULA_LIMITS,
  compileCanvasFormula,
  isCanvasFormulaVariable,
} from "@/lib/analytics/canvas-formula";
import {
  approximateCanvasNumeric,
  arithmeticCanvasNumeric,
  canvasNumericValue,
  compareCanvasNumeric,
  convertCanvasNumeric,
  parseCanvasNumeric,
  powerCanvasNumeric,
  resolveCanvasUnit,
  roundCanvasNumeric,
} from "@/lib/analytics/canvas-units";
import type { DatasetColumn, DatasetValue } from "@/lib/analytics/dataset";

const col = (
  type: DatasetColumn["type"] = "number",
  unit: string | null = null,
) => ({ type, unit });
const value = (v: string | number | boolean): DatasetValue => ({
  kind: "value",
  value: v,
});
const missing = { kind: "missing" } as const;
const nullValue = { kind: "null" } as const;

function evalFormula(
  expression: string,
  scope: Readonly<Record<string, DatasetValue>> = {},
  columns: Readonly<Record<string, ReturnType<typeof col>>> = {},
) {
  const compiled = compileCanvasFormula(expression, columns);
  if (!compiled.ok) throw Error(JSON.stringify(compiled.issue));
  return compiled.program.evaluate(scope);
}

function parse(text: string | number) {
  const parsed = parseCanvasNumeric(text);
  if (!parsed.ok) throw Error(parsed.error);
  return parsed.value;
}

describe("Canvas exact unit operations", () => {
  it("preserves unsafe integers and original decimal order without Number coercion", () => {
    const big = parse("9007199254740993");
    const sum = arithmeticCanvasNumeric("+", big, parse(2));
    expect(sum.ok && canvasNumericValue(sum.value)).toBe("9007199254740995");
    expect(approximateCanvasNumeric(big)).toEqual({
      value: 9007199254740992,
      approximate: true,
    });
    expect(parseCanvasNumeric(9007199254740992)).toEqual({
      ok: false,
      error: "precision",
    });
    expect(parseCanvasNumeric("1.2e99")).toEqual({
      ok: false,
      error: "precision",
    });
    expect(parseCanvasNumeric("0.1234567890123456789")).toEqual({
      ok: false,
      error: "precision",
    });
  });

  it("keeps exact conversions for duration, SI and IEC data, rate, currency and ratio", () => {
    const cases = [
      ["2.5", "s", "ms", "2500"],
      ["1000", "ns", "us", "1"],
      ["1024", "KiB", "MiB", "1"],
      ["1", "MB", "B", "1000000"],
      ["1", "Mbps", "B/s", "125000"],
      ["75", "percent", "ratio", "0.75"],
      ["105", "currency-minor:USD", "currency:USD", "1.05"],
    ] as const;
    for (const [v, from, to, result] of cases) {
      const converted = convertCanvasNumeric(
        parse(v),
        resolveCanvasUnit(from)!,
        resolveCanvasUnit(to)!,
      );
      expect(converted.ok && canvasNumericValue(converted.value), from).toBe(
        result,
      );
    }
    expect(
      convertCanvasNumeric(
        parse("1"),
        resolveCanvasUnit("USD")!,
        resolveCanvasUnit("EUR")!,
      ),
    ).toEqual({ ok: false, error: "incompatible_units" });
    expect(resolveCanvasUnit("custom:credits")).toMatchObject({
      dimension: "custom:credits",
    });
    expect(resolveCanvasUnit("unknown")).toBeNull();
  });

  it("defines exact division, modulo, rounding and precision rejection", () => {
    const scaled = arithmeticCanvasNumeric("/", parse("7"), parse("4"));
    expect(scaled.ok && canvasNumericValue(scaled.value)).toBe("1.75");
    expect(arithmeticCanvasNumeric("/", parse("1"), parse("3"))).toEqual({
      ok: false,
      error: "precision",
    });
    expect(arithmeticCanvasNumeric("/", parse("10"), parse(0))).toEqual({
      ok: false,
      error: "domain",
    });
    const signed = arithmeticCanvasNumeric("%", parse("-5.5"), parse("2"));
    expect(signed.ok && canvasNumericValue(signed.value)).toBe("-1.5");
    for (const [mode, expected] of [
      ["nearest", "-2"],
      ["floor", "-2"],
      ["ceil", "-1"],
    ] as const) {
      const rounded = roundCanvasNumeric(parse("-1.5"), 0, mode);
      expect(rounded.ok && canvasNumericValue(rounded.value)).toBe(expected);
    }
  });
});

describe("Canvas expr-v1 golden evaluations", () => {
  it.each([
    ["1 + 2 * 3", 7],
    ["(1 + 2) * 3", 9],
    ["mod(-7, 3)", -1],
    ["pow(2, 3)", 8],
    ["sqrt(16)", 4],
    ["abs(-6)", 6],
    ["round(1.25, 1)", 1.3],
    ["round(-1.5)", -2],
    ["floor(-1.2)", -2],
    ["ceil(-1.2)", -1],
    ["log(8, 2)", 3],
    ["ln(1)", 0],
    ["log10(100)", 2],
    ["min(3, 2, 8)", 2],
    ["max(3, 2, 8)", 8],
    ["clamp(10, 3, 8)", 8],
    ["if(false, 1 / 0, 5)", 5],
    ["and(false, 1 / 0 > 2)", false],
    ["or(true, 1 / 0 > 2)", true],
    ["not(true)", false],
    ["1 < 2 && 3 >= 3", true],
    ["1 == 1 && 2 != 1", true],
    ["2 > 1 && 1 <= 2", true],
    ["!false", true],
    ["coalesce(null, 0, 1 / 0)", 0],
  ])("computes %s without changing the legacy dialect", (formula, result) => {
    expect(evalFormula(formula)).toEqual({ value: value(result) });
  });

  it("distinguishes tagged absence and Kleene short circuit", () => {
    expect(evalFormula("isMissing(a)", { a: missing }, { a: col() })).toEqual({
      value: value(true),
    });
    expect(evalFormula("isNull(a)", { a: nullValue }, { a: col() })).toEqual({
      value: value(true),
    });
    expect(evalFormula("isNull(a)", {}, { a: col() })).toEqual({
      value: value(false),
    });
    expect(
      evalFormula("a && false", { a: missing }, { a: col("boolean") }),
    ).toEqual({ value: value(false) });
    expect(
      evalFormula("a || false", { a: missing }, { a: col("boolean") }),
    ).toEqual({ value: missing });
    expect(evalFormula("coalesce(a, b)", {}, { a: col(), b: col() })).toEqual({
      value: missing,
    });
    expect(evalFormula("coalesce(a, null)", {}, { a: col() })).toEqual({
      value: nullValue,
    });
    expect(
      evalFormula("if(a, 1 / 0, 1 / 0)", {}, { a: col("boolean") }),
    ).toEqual({ value: missing });
  });

  it("enforces typed compatible units and returns recoverable domain/precision diagnostics", () => {
    const durations = { a: col("number", "ms"), b: col("number", "s") };
    expect(
      evalFormula("a + b", { a: value(500), b: value(1) }, durations),
    ).toEqual({ value: value(1500) });
    expect(
      evalFormula("a / b", { a: value(500), b: value(1) }, durations),
    ).toEqual({ value: value(0.5) });
    expect(
      evalFormula(
        "a / b",
        { a: value(50), b: value(0.25) },
        { a: col("number", "percent"), b: col("number", "ratio") },
      ),
    ).toEqual({ value: value(2) });
    expect(
      evalFormula(
        "a + b",
        { a: value("9007199254740993"), b: value("0.5") },
        { a: col("decimal", "USD"), b: col("decimal", "USD") },
      ),
    ).toEqual({ value: value("9007199254740993.5") });
    expect(
      compileCanvasFormula("a + b", {
        a: col("decimal", "USD"),
        b: col("decimal", "EUR"),
      }),
    ).toMatchObject({ ok: false, issue: { code: "incompatible_units" } });
    expect(evalFormula("log(-1, 2)")).toMatchObject({
      value: nullValue,
      issue: { code: "domain" },
    });
    expect(evalFormula("clamp(2, 3, 1)")).toMatchObject({
      value: nullValue,
      issue: { code: "domain" },
    });
    expect(evalFormula("1 / 0")).toMatchObject({
      value: nullValue,
      issue: { code: "domain" },
    });
    expect(
      evalFormula("a / 3", { a: value("1") }, { a: col("decimal") }),
    ).toMatchObject({ value: nullValue, issue: { code: "precision" } });
  });

  it("rejects arbitrary syntax, forward/unknown names, bad types and resource overflow", () => {
    expect(isCanvasFormulaVariable("named_12")).toBe(true);
    expect(isCanvasFormulaVariable("__proto__")).toBe(false);
    for (const formula of [
      "a.constructor",
      "a[0]",
      "fetch(1)",
      "1;2",
      "sqrt(1,2)",
      "a === b",
      "a +",
    ]) {
      expect(
        compileCanvasFormula(formula, { a: col(), b: col() }).ok,
        formula,
      ).toBe(false);
    }
    expect(compileCanvasFormula("unknown + 1", {}).ok).toBe(false);
    expect(compileCanvasFormula("true + 1", {})).toMatchObject({
      ok: false,
      issue: { code: "invalid_type" },
    });
    expect(
      compileCanvasFormula("1".repeat(CANVAS_FORMULA_LIMITS.length + 1), {}),
    ).toMatchObject({ ok: false, issue: { code: "formula_limit" } });
    expect(
      compileCanvasFormula("(".repeat(10) + "1" + ")".repeat(10), {}).ok,
    ).toBe(false);
    expect(compileCanvasFormula(Array(20).fill("1").join("+"), {}).ok).toBe(
      false,
    );
    expect(
      compileCanvasFormula(
        "1",
        Object.fromEntries(
          Array.from({ length: 13 }, (_, i) => ["v" + i, col()]),
        ),
      ).ok,
    ).toBe(false);
  });
});

describe("authored exact literals and derived units", () => {
  it("uses base-ten authored factors without rounding monetary operands", () => {
    const amount = { a: col("decimal", "USD") };
    expect(evalFormula("a * .1", { a: value("19.99") }, amount)).toEqual({
      value: value("1.999"),
    });
    expect(evalFormula("a * -.1", { a: value("19.99") }, amount)).toEqual({
      value: value("-1.999"),
    });
    expect(evalFormula("a / 2.5", { a: value("5") }, amount)).toEqual({
      value: value("2"),
    });
  });
  it("maintains explicit derived data and count dimensions", () => {
    expect(
      evalFormula(
        "e / s",
        { e: value(2), s: value(4) },
        { e: col("number", "events"), s: col("number", "sessions") },
      ),
    ).toEqual({ value: value(0.5) });
    expect(
      evalFormula(
        "d / t",
        { d: value(750), t: value(1500) },
        { d: col("number", "B"), t: col("number", "ms") },
      ),
    ).toEqual({ value: value(500) });
    expect(
      evalFormula(
        "r * t",
        { r: value(100), t: value(5000) },
        { r: col("number", "B/s"), t: col("number", "ms") },
      ),
    ).toEqual({ value: value(500) });
    expect(
      evalFormula(
        "i - t",
        { i: value(10000), t: value(3) },
        { i: col("instant"), t: col("number", "s") },
      ),
    ).toEqual({ value: value(7000) });
    expect(
      evalFormula(
        "i - j",
        { i: value(10000), j: value(7000) },
        { i: col("instant"), j: col("instant") },
      ),
    ).toEqual({ value: value(3000) });
    expect(
      compileCanvasFormula("i + j", { i: col("instant"), j: col("instant") })
        .ok,
    ).toBe(false);
  });
});

describe("exact source mixes and authored presentation", () => {
  it("normalizes base-ten zeros, parses currency codes, and bounds literal input", () => {
    expect(canvasNumericValue(parse("1.2300"))).toBe("1.23");
    expect(canvasNumericValue(parse("-0.000"))).toBe("0");
    expect(resolveCanvasUnit("currency:QQQ")).toBeNull();
    expect(parseCanvasNumeric("0".repeat(70))).toEqual({
      ok: false,
      error: "precision",
    });
    expect(parseCanvasNumeric(Number.POSITIVE_INFINITY)).toEqual({
      ok: false,
      error: "non_finite",
    });
  });

  it("compares exact decimals at aligned scales without pretending binary fractions are exact", () => {
    expect(compareCanvasNumeric(parse("1.2"), parse("1.21"))).toEqual({
      ok: true,
      value: -1,
    });
    expect(compareCanvasNumeric(parse("2.00"), parse(2))).toEqual({
      ok: true,
      value: 0,
    });
    expect(compareCanvasNumeric(parse("0.5"), parse(0.5))).toEqual({
      ok: false,
      error: "precision",
    });
    expect(arithmeticCanvasNumeric("+", parse("0.5"), parse(0.5))).toEqual({
      ok: false,
      error: "precision",
    });
    const debt = arithmeticCanvasNumeric("-", parse("2.01"), parse("4.76"));
    expect(debt.ok && canvasNumericValue(debt.value)).toBe("-2.75");
  });

  it("handles exact rounding, positive powers, reciprocal powers, and non-representable exponents", () => {
    const rounded = roundCanvasNumeric(parse("1.234"), 2, "ceil");
    expect(rounded.ok && canvasNumericValue(rounded.value)).toBe("1.24");
    expect(roundCanvasNumeric(parse("1.2"), 4)).toMatchObject({
      ok: true,
      value: { coefficient: 12n, scale: 1 },
    });
    expect(roundCanvasNumeric(parse("1.2"), -1)).toEqual({
      ok: false,
      error: "domain",
    });
    const square = powerCanvasNumeric(parse("1.5"), parse(2));
    const reciprocal = powerCanvasNumeric(parse("2"), parse(-3));
    expect(square.ok && canvasNumericValue(square.value)).toBe("2.25");
    expect(reciprocal.ok && canvasNumericValue(reciprocal.value)).toBe("0.125");
    expect(powerCanvasNumeric(parse("2"), parse("0.5"))).toEqual({
      ok: false,
      error: "precision",
    });
    expect(powerCanvasNumeric(parse("2"), parse(33))).toEqual({
      ok: false,
      error: "precision",
    });
    expect(powerCanvasNumeric(parse(0), parse(-1))).toEqual({
      ok: false,
      error: "domain",
    });
  });
});

describe("typed formula selectors and non-representable functions", () => {
  it("maintains string and boolean comparisons and preserves malformed cell diagnostics", () => {
    const strings = { a: col("string"), b: col("string") };
    expect(
      evalFormula("a < b", { a: value("alpha"), b: value("beta") }, strings),
    ).toEqual({ value: value(true) });
    expect(
      evalFormula("a > b", { a: value("beta"), b: value("alpha") }, strings),
    ).toEqual({ value: value(true) });
    expect(
      evalFormula("a == b", { a: value("alpha"), b: value("alpha") }, strings),
    ).toEqual({ value: value(true) });
    const flags = { a: col("boolean"), b: col("boolean") };
    expect(
      evalFormula("a != b", { a: value(true), b: value(false) }, flags),
    ).toEqual({ value: value(true) });
    expect(
      evalFormula("a == b", { a: value(false), b: value(false) }, flags),
    ).toEqual({ value: value(true) });
    expect(
      evalFormula("a == b", { a: value(false), b: value(true) }, flags),
    ).toEqual({ value: value(false) });
    expect(compileCanvasFormula("a < b", flags)).toMatchObject({
      ok: false,
      issue: { code: "invalid_type" },
    });
    expect(evalFormula("!a", { a: nullValue }, { a: col("boolean") })).toEqual({
      value: nullValue,
    });
    expect(
      evalFormula("a + 1", { a: value(false) }, { a: col() }),
    ).toMatchObject({ value: nullValue, issue: { code: "invalid_type" } });
  });

  it("distinguishes authored null propagation from domain and precision", () => {
    expect(evalFormula("null + 3")).toEqual({ value: nullValue });
    expect(evalFormula("sqrt(a)", { a: missing }, { a: col() })).toEqual({
      value: missing,
    });
    expect(evalFormula("sqrt(-1)")).toMatchObject({
      value: nullValue,
      issue: { code: "domain" },
    });
    expect(evalFormula("log(2, 1)")).toMatchObject({
      value: nullValue,
      issue: { code: "domain" },
    });
    expect(
      evalFormula("log(2, a)", { a: value("2.0") }, { a: col("decimal") }),
    ).toMatchObject({ value: nullValue, issue: { code: "precision" } });
    expect(
      evalFormula(
        "round(1.25, a)",
        { a: value("9007199254740993") },
        { a: col("decimal") },
      ),
    ).toMatchObject({ value: nullValue, issue: { code: "precision" } });
  });

  it("converts both multiplication orders and duration plus instant in physical units", () => {
    expect(
      evalFormula(
        "duration + at",
        { duration: value(1.25), at: value(1000) },
        { duration: col("number", "s"), at: col("instant") },
      ),
    ).toEqual({ value: value(2250) });
    expect(
      evalFormula(
        "half * price",
        { half: value(50), price: value(25) },
        { half: col("number", "percent"), price: col("number", "USD") },
      ),
    ).toEqual({ value: value(12.5) });
    expect(
      compileCanvasFormula("price * seconds", {
        price: col("number", "USD"),
        seconds: col("number", "s"),
      }),
    ).toMatchObject({ ok: false, issue: { code: "incompatible_units" } });
    expect(
      compileCanvasFormula("sqrt(seconds)", { seconds: col("number", "s") }),
    ).toMatchObject({ ok: false, issue: { code: "incompatible_units" } });
    expect(compileCanvasFormula("-at", { at: col("instant") })).toMatchObject({
      ok: false,
      issue: { code: "incompatible_units" },
    });
    expect(
      compileCanvasFormula("round(at)", { at: col("instant") }),
    ).toMatchObject({ ok: false, issue: { code: "incompatible_units" } });
    expect(
      compileCanvasFormula("bad", { bad: col("number", "currency:QQQ") }),
    ).toMatchObject({ ok: false, issue: { code: "incompatible_units" } });
    expect(compileCanvasFormula("if(1, 2, 3)", {})).toMatchObject({
      ok: false,
      issue: { code: "invalid_type" },
    });
    expect(compileCanvasFormula("if(true, 1, false)", {})).toMatchObject({
      ok: false,
      issue: { code: "invalid_type" },
    });
  });
});

describe("syntax boundaries preserve useful editor error locations", () => {
  it("distinguishes an unfinished group, an unexpected closing token, and an out-of-range literal", () => {
    expect(compileCanvasFormula("(1 + 2", {})).toMatchObject({
      ok: false,
      issue: { code: "syntax", offset: 6 },
    });
    expect(compileCanvasFormula("1+)", {})).toMatchObject({
      ok: false,
      issue: { code: "syntax", offset: 2 },
    });
    expect(compileCanvasFormula("1000000000001", {})).toMatchObject({
      ok: false,
      issue: { code: "domain", offset: 0 },
    });
  });

  it("does not let a short left-associative chain bypass the expression tree-depth budget", () => {
    const chain = Array.from(
      { length: CANVAS_FORMULA_LIMITS.depth + 1 },
      () => "1",
    ).join("+");
    expect(chain.length).toBeLessThan(CANVAS_FORMULA_LIMITS.length);
    expect(compileCanvasFormula(chain, {})).toMatchObject({
      ok: false,
      issue: { code: "formula_limit" },
    });
  });
});
