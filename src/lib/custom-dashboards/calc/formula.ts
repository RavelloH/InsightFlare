import { z } from "zod";

import { dataSourceSchema } from "@/lib/custom-dashboards/contract/config";
import { FILTER_DSL_MAX_LENGTH } from "@/lib/filter-contract/filter-dsl";

/**
 * Calculated metrics: named operands (A–F) combined by a one-line formula of
 * letters, finite constants, + - * / and parentheses. No functions, no
 * cross-card references, no code. Shared by browser and server validation.
 */
export const OPERAND_KEYS = ["A", "B", "C", "D", "E", "F"] as const;
export type OperandKey = (typeof OPERAND_KEYS)[number];
export const MAX_FORMULA_NODES = 32;
export const MAX_FORMULA_DEPTH = 8;
export const MAX_FORMULA_LENGTH = 200;

export type FormulaNode =
  | { readonly kind: "operand"; readonly key: OperandKey }
  | { readonly kind: "constant"; readonly value: number }
  | {
      readonly kind: "binary";
      readonly op: "+" | "-" | "*" | "/";
      readonly left: FormulaNode;
      readonly right: FormulaNode;
    }
  | { readonly kind: "negate"; readonly child: FormulaNode };

export type FormulaParseResult =
  | {
      readonly ok: true;
      readonly node: FormulaNode;
      readonly operands: OperandKey[];
    }
  | { readonly ok: false; readonly offset: number };

type Token =
  | { kind: "operand"; key: OperandKey; offset: number }
  | { kind: "number"; value: number; offset: number }
  | { kind: "op"; op: "+" | "-" | "*" | "/" | "(" | ")"; offset: number };

function tokenize(source: string): Token[] | number {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index] as string;
    if (char === " " || char === "\t") {
      index++;
      continue;
    }
    if ((OPERAND_KEYS as readonly string[]).includes(char.toUpperCase())) {
      const next = source[index + 1];
      if (next && /[A-Za-z0-9_.]/.test(next)) return index;
      tokens.push({
        kind: "operand",
        key: char.toUpperCase() as OperandKey,
        offset: index,
      });
      index++;
      continue;
    }
    if (/[0-9.]/.test(char)) {
      const match = /^(?:\d+(?:\.\d+)?|\.\d+)/.exec(source.slice(index));
      if (!match) return index;
      const value = Number(match[0]);
      if (!Number.isFinite(value) || value > 1e12) return index;
      tokens.push({ kind: "number", value, offset: index });
      index += match[0].length;
      continue;
    }
    if ("+-*/()".includes(char)) {
      tokens.push({ kind: "op", op: char as "+", offset: index });
      index++;
      continue;
    }
    return index;
  }
  return tokens;
}

export function parseFormula(source: string): FormulaParseResult {
  if (source.length > MAX_FORMULA_LENGTH)
    return { ok: false, offset: MAX_FORMULA_LENGTH };
  const tokens = tokenize(source);
  if (typeof tokens === "number") return { ok: false, offset: tokens };
  let position = 0;
  let nodes = 0;
  const operands = new Set<OperandKey>();
  class Failure extends Error {
    constructor(readonly offset: number) {
      super("formula");
    }
  }
  const fail = (): never => {
    throw new Failure(tokens[position]?.offset ?? source.length);
  };
  const count = (depth: number) => {
    nodes++;
    if (nodes > MAX_FORMULA_NODES || depth > MAX_FORMULA_DEPTH) fail();
  };
  const peekOp = () => {
    const token = tokens[position];
    return token?.kind === "op" ? token.op : null;
  };
  // expression := term (("+"|"-") term)*
  const expression = (depth: number): FormulaNode => {
    let node = term(depth);
    for (let op = peekOp(); op === "+" || op === "-"; op = peekOp()) {
      position++;
      count(depth);
      node = { kind: "binary", op, left: node, right: term(depth) };
    }
    return node;
  };
  // term := factor (("*"|"/") factor)*
  const term = (depth: number): FormulaNode => {
    let node = factor(depth);
    for (let op = peekOp(); op === "*" || op === "/"; op = peekOp()) {
      position++;
      count(depth);
      node = { kind: "binary", op, left: node, right: factor(depth) };
    }
    return node;
  };
  // factor := "-" factor | operand | number | "(" expression ")"
  const factor = (depth: number): FormulaNode => {
    const token = tokens[position];
    if (!token) return fail();
    if (token.kind === "op" && token.op === "-") {
      position++;
      count(depth + 1);
      return { kind: "negate", child: factor(depth + 1) };
    }
    if (token.kind === "operand") {
      position++;
      count(depth);
      operands.add(token.key);
      return { kind: "operand", key: token.key };
    }
    if (token.kind === "number") {
      position++;
      count(depth);
      return { kind: "constant", value: token.value };
    }
    if (token.kind === "op" && token.op === "(") {
      position++;
      if (depth + 1 > MAX_FORMULA_DEPTH) fail();
      const node = expression(depth + 1);
      if (peekOp() !== ")") return fail();
      position++;
      return node;
    }
    return fail();
  };
  try {
    const node = expression(0);
    if (position !== tokens.length) fail();
    if (operands.size === 0) return { ok: false, offset: 0 };
    return { ok: true, node, operands: [...operands].sort() as OperandKey[] };
  } catch (error) {
    if (error instanceof Failure) return { ok: false, offset: error.offset };
    throw error;
  }
}

/**
 * Evaluates with operand values; any missing operand or a division by zero
 * yields null (never Infinity, NaN or a silent zero).
 */
export function evaluateFormula(
  node: FormulaNode,
  values: Readonly<Partial<Record<OperandKey, number | null>>>,
): number | null {
  switch (node.kind) {
    case "constant":
      return node.value;
    case "operand": {
      const value = values[node.key];
      return value === undefined || value === null || !Number.isFinite(value)
        ? null
        : value;
    }
    case "negate": {
      const value = evaluateFormula(node.child, values);
      return value === null ? null : -value;
    }
    case "binary": {
      const left = evaluateFormula(node.left, values);
      const right = evaluateFormula(node.right, values);
      if (left === null || right === null) return null;
      if (node.op === "/") return right === 0 ? null : left / right;
      const result =
        node.op === "+"
          ? left + right
          : node.op === "-"
            ? left - right
            : left * right;
      return Number.isFinite(result) ? result : null;
    }
  }
}

export const CALCULATED_DEFINITION_ID = "calculated";

export const calculatedOperandSchema = z
  .object({
    definitionId: z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/),
    semanticParams: z.record(z.string().max(64), z.unknown()).default({}),
    /** Operand-only condition, ANDed with the binding's filter. */
    filterDsl: z.string().max(FILTER_DSL_MAX_LENGTH).default(""),
    /** "inherit" follows the binding's source; otherwise a fixed source. */
    source: z
      .union([z.literal("inherit"), dataSourceSchema])
      .default("inherit"),
    goalId: z.string().max(120).optional(),
  })
  .strict();
export type CalculatedOperand = z.infer<typeof calculatedOperandSchema>;

export const CALCULATED_FORMATS = [
  "number",
  "percent",
  "duration",
  "decimal",
] as const;

export const calculatedParamsSchema = z
  .object({
    operands: z
      .partialRecord(z.enum(OPERAND_KEYS), calculatedOperandSchema)
      .refine((operands) => Object.keys(operands).length >= 1),
    formula: z.string().min(1).max(MAX_FORMULA_LENGTH),
    format: z
      .object({
        kind: z.enum(CALCULATED_FORMATS),
        decimals: z.number().int().min(0).max(4).default(1),
      })
      .strict()
      .default({ kind: "number", decimals: 1 }),
    polarity: z
      .enum(["higher-better", "lower-better", "neutral"])
      .default("neutral"),
  })
  .strict()
  .superRefine((params, ctx) => {
    const parsed = parseFormula(params.formula);
    if (!parsed.ok) {
      ctx.addIssue({ code: "custom", message: "invalid formula" });
      return;
    }
    for (const key of parsed.operands)
      if (!params.operands[key])
        ctx.addIssue({
          code: "custom",
          message: `formula uses undefined operand ${key}`,
        });
    for (const operand of Object.values(params.operands))
      if (operand?.definitionId === CALCULATED_DEFINITION_ID)
        ctx.addIssue({
          code: "custom",
          message: "operands cannot nest calculations",
        });
  });
export type CalculatedParams = z.infer<typeof calculatedParamsSchema>;

/** Presets fill the formula; users can still edit it freely. */
export const FORMULA_PRESETS = {
  ratio: "A / B",
  share: "A / B",
  difference: "A - B",
  sum: "A + B",
  relativeChange: "(A - B) / B",
} as const;
