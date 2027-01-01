import {
  approximateCanvasNumeric,
  arithmeticCanvasNumeric,
  CANVAS_DIMENSIONLESS,
  type CanvasNumeric,
  type CanvasNumericError,
  canvasNumericValue,
  type CanvasUnit,
  compareCanvasNumeric,
  convertCanvasNumeric,
  negateCanvasNumeric,
  parseCanvasNumeric,
  powerCanvasNumeric,
  resolveCanvasUnit,
  roundCanvasNumeric,
} from "./canvas-units";
import {
  type DatasetColumn,
  type DatasetValue,
  MISSING_DATASET_VALUE,
  NULL_DATASET_VALUE,
} from "./dataset";

export const CANVAS_FORMULA_LIMITS = {
  variables: 12,
  outputs: 4,
  length: 256,
  nodes: 32,
  depth: 8,
} as const;

const PRECEDENCE = {
  "||": 1,
  "&&": 2,
  "==": 3,
  "!=": 3,
  "<": 4,
  "<=": 4,
  ">": 4,
  ">=": 4,
  "+": 5,
  "-": 5,
  "*": 6,
  "/": 6,
  "%": 6,
} as const;
type Binary = keyof typeof PRECEDENCE;

const ARITY = {
  mod: [2, 2],
  pow: [2, 2],
  sqrt: [1, 1],
  abs: [1, 1],
  round: [1, 2],
  floor: [1, 1],
  ceil: [1, 1],
  log: [2, 2],
  ln: [1, 1],
  log10: [1, 1],
  min: [2, 8],
  max: [2, 8],
  clamp: [3, 3],
  if: [3, 3],
  and: [2, 8],
  or: [2, 8],
  not: [1, 1],
  coalesce: [2, 8],
  isNull: [1, 1],
  isMissing: [1, 1],
} as const;
type Call = keyof typeof ARITY;
/** Discovery/help reads the executable grammar, not a redundant registry. */
export const CANVAS_FORMULA_FUNCTIONS: Readonly<typeof ARITY> = ARITY;
export const CANVAS_FORMULA_BINARY_OPERATORS: Readonly<typeof PRECEDENCE> =
  PRECEDENCE;

type Node =
  | { kind: "number"; value: number; literal: string; offset: number }
  | { kind: "boolean"; value: boolean; offset: number }
  | { kind: "null"; offset: number }
  | { kind: "name"; name: string; offset: number }
  | { kind: "unary"; operator: "-" | "!"; child: Node; offset: number }
  | {
      kind: "binary";
      operator: Binary;
      left: Node;
      right: Node;
      offset: number;
    }
  | { kind: "call"; name: Call; args: Node[]; offset: number };

type FormulaType =
  | { kind: "number"; unit: CanvasUnit }
  | { kind: "boolean" | "string" | "absent" };
type NumberType = Extract<FormulaType, { kind: "number" }>;
type UnknownValue = { kind: "null" | "missing" };
type FormulaValue =
  | UnknownValue
  | { kind: "number"; value: CanvasNumeric; unit: CanvasUnit; literal?: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "string"; value: string };

type FormulaIssueCode =
  | CanvasNumericError
  | "syntax"
  | "formula_limit"
  | "unknown_variable"
  | "invalid_type";
export interface CanvasFormulaIssue {
  readonly code: FormulaIssueCode;
  readonly offset: number;
}
class FormulaFailure extends Error {
  constructor(readonly issue: CanvasFormulaIssue) {
    super(issue.code);
  }
}
const fail = (code: FormulaIssueCode, offset: number): never => {
  throw new FormulaFailure({ code, offset });
};

export interface CanvasFormulaProgram {
  readonly type: FormulaType;
  readonly variables: readonly string[];
  readonly work: number;
  evaluate(values: Readonly<Record<string, DatasetValue>>): {
    readonly value: DatasetValue;
    readonly issue?: CanvasFormulaIssue;
  };
}

export function isCanvasFormulaVariable(name: string): boolean {
  return (
    /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(name) &&
    !Object.hasOwn(ARITY, name) &&
    name !== "true" &&
    name !== "false" &&
    name !== "null" &&
    name !== "__proto__" &&
    name !== "prototype" &&
    name !== "constructor"
  );
}

function parse(source: string, declarations?: ReadonlySet<string>): Node {
  if (source.length > CANVAS_FORMULA_LIMITS.length)
    fail("formula_limit", CANVAS_FORMULA_LIMITS.length);
  const tokens: { text: string; offset: number }[] = [];
  for (let offset = 0; offset < source.length;) {
    if (/\s/.test(source[offset] ?? "")) {
      offset++;
      continue;
    }
    const token =
      /^(?:\d+(?:\.\d+)?|\.\d+|[A-Za-z_][A-Za-z0-9_]*|\|\||&&|==|!=|<=|>=|[()!,<>+*/%-])/.exec(
        source.slice(offset),
      )?.[0];
    if (!token) return fail("syntax", offset);
    tokens.push({ text: token, offset });
    offset += token.length;
  }
  let index = 0;
  let count = 0;
  const take = () => tokens[index++];
  const peek = () => tokens[index]?.text;
  const requireToken = (expected: string) => {
    const token = take();
    if (token?.text !== expected)
      fail("syntax", token?.offset ?? source.length);
  };
  const create = (node: Node): Node => {
    if (++count > CANVAS_FORMULA_LIMITS.nodes)
      fail("formula_limit", node.offset);
    return node;
  };
  function prefix(depth: number): Node {
    const token = take();
    if (!token) return fail("syntax", source.length);
    if (depth > CANVAS_FORMULA_LIMITS.depth)
      return fail("formula_limit", token.offset);
    const { text, offset } = token;
    if (text === "-" || text === "!") {
      return create({
        kind: "unary",
        operator: text,
        child: prefix(depth + 1),
        offset,
      });
    }
    if (text === "(") {
      const node = expression(1, depth + 1);
      requireToken(")");
      return node;
    }
    if (text === "null") return create({ kind: "null", offset });
    if (text === "true" || text === "false")
      return create({ kind: "boolean", value: text === "true", offset });
    if (/^[.\d]/.test(text)) {
      const value = Number(text);
      if (!Number.isFinite(value) || Math.abs(value) > 1e12)
        return fail("domain", offset);
      return create({
        kind: "number",
        value,
        literal: text.startsWith(".") ? "0" + text : text,
        offset,
      });
    }
    if (peek() === "(" && Object.hasOwn(ARITY, text)) {
      const name = text as Call;
      const args: Node[] = [];
      take();
      if (peek() !== ")") {
        do {
          args.push(expression(1, depth + 1));
          if (peek() !== ",") break;
          take();
        } while (index <= tokens.length);
      }
      requireToken(")");
      const [min, max] = ARITY[name];
      if (args.length < min || args.length > max) return fail("syntax", offset);
      return create({ kind: "call", name, args, offset });
    }
    if (isCanvasFormulaVariable(text)) {
      if (declarations && !declarations.has(text))
        return fail("unknown_variable", offset);
      return create({ kind: "name", name: text, offset });
    }
    return fail("syntax", offset);
  }
  function expression(min: number, depth: number): Node {
    let left = prefix(depth);
    while (true) {
      const op = peek() as Binary | undefined;
      if (!op || !Object.hasOwn(PRECEDENCE, op) || PRECEDENCE[op] < min)
        return left;
      const offset = take()?.offset ?? source.length;
      left = create({
        kind: "binary",
        operator: op,
        left,
        right: expression(PRECEDENCE[op] + 1, depth + 1),
        offset,
      });
    }
  }
  const node = expression(1, 1);
  if (peek()) return fail("syntax", tokens[index]?.offset ?? source.length);
  function height(root: Node): number {
    switch (root.kind) {
      case "binary":
        return 1 + Math.max(height(root.left), height(root.right));
      case "unary":
        return 1 + height(root.child);
      case "call":
        return 1 + Math.max(...root.args.map(height));
      default:
        return 1;
    }
  }
  if (height(node) > CANVAS_FORMULA_LIMITS.depth)
    return fail("formula_limit", node.offset);
  return node;
}

const numberType = (unit = CANVAS_DIMENSIONLESS): NumberType => ({
  kind: "number",
  unit,
});
const absentType = { kind: "absent" } as const;
const booleanType = { kind: "boolean" } as const;
function compatible(
  left: FormulaType,
  right: FormulaType,
  offset: number,
): FormulaType {
  if (left.kind === "absent") return right;
  if (right.kind === "absent") return left;
  if (left.kind !== right.kind) return fail("invalid_type", offset);
  if (
    left.kind === "number" &&
    right.kind === "number" &&
    left.unit.dimension !== right.unit.dimension
  ) {
    return fail("incompatible_units", offset);
  }
  return left;
}
function expectNumber(type: FormulaType, offset: number): NumberType {
  if (type.kind === "absent") return numberType();
  if (type.kind !== "number") return fail("invalid_type", offset);
  return type;
}
function expectBoolean(type: FormulaType, offset: number) {
  if (type.kind !== "absent" && type.kind !== "boolean")
    fail("invalid_type", offset);
}
function expectDimensionless(type: FormulaType, offset: number) {
  if (expectNumber(type, offset).unit.dimension !== "dimensionless")
    fail("incompatible_units", offset);
}
function numberOperation(
  operator: Binary,
  left: FormulaType,
  right: FormulaType,
  offset: number,
): FormulaType {
  const a = expectNumber(left, offset);
  const b = expectNumber(right, offset);
  if (left.kind === "absent" || right.kind === "absent")
    return left.kind === "absent" ? right : left;
  if (
    operator === "-" &&
    a.unit.dimension === "instant" &&
    b.unit.dimension === "instant"
  ) {
    return numberType(resolveCanvasUnit("ms")!);
  }
  if (
    (operator === "+" || operator === "-") &&
    a.unit.dimension === "instant" &&
    b.unit.dimension === "duration"
  )
    return a;
  if (
    operator === "+" &&
    a.unit.dimension === "duration" &&
    b.unit.dimension === "instant"
  )
    return b;
  if (a.unit.dimension === "instant" || b.unit.dimension === "instant")
    return fail("incompatible_units", offset);
  if (operator === "*" || operator === "/") {
    if (
      a.unit.dimension === "dimensionless" &&
      b.unit.dimension === "dimensionless"
    ) {
      return numberType(
        operator === "/" ? resolveCanvasUnit("ratio")! : CANVAS_DIMENSIONLESS,
      );
    }
    if (b.unit.dimension === "dimensionless") return a;
    if (operator === "*" && a.unit.dimension === "dimensionless") return b;
    if (operator === "/" && a.unit.dimension === b.unit.dimension)
      return numberType(resolveCanvasUnit("ratio")!);
    if (
      operator === "/" &&
      a.unit.dimension === "data-size" &&
      b.unit.dimension === "duration"
    ) {
      return numberType(resolveCanvasUnit("B/s")!);
    }
    if (
      operator === "*" &&
      [a.unit.dimension, b.unit.dimension].includes("data-rate") &&
      [a.unit.dimension, b.unit.dimension].includes("duration")
    )
      return numberType(resolveCanvasUnit("B")!);
    return fail("incompatible_units", offset);
  }
  return compatible(a, b, offset);
}
function columnType(
  column: Pick<DatasetColumn, "type" | "unit">,
  offset: number,
): FormulaType {
  if (column.type === "boolean" || column.type === "string")
    return { kind: column.type };
  if (column.type === "interval") return fail("invalid_type", offset);
  const unit = resolveCanvasUnit(
    column.type === "instant" ? "instant" : column.unit,
  );
  if (!unit) return fail("incompatible_units", offset);
  // How many there are is a plain number: Explore counts carry no unit while
  // reports say "count", and both go with each other and with literals.
  return numberType(
    unit.dimension === "count" ? { ...unit, dimension: "dimensionless" } : unit,
  );
}
const isAbsent = (value: FormulaValue): value is UnknownValue =>
  value.kind === "null" || value.kind === "missing";
const absent = (values: FormulaValue[]): UnknownValue => ({
  kind: values.some((v) => v.kind === "missing") ? "missing" : "null",
});
function getNumber(value: FormulaValue, offset: number) {
  if (value.kind !== "number") return fail("invalid_type", offset);
  return value;
}
function exactLiteral(
  value: Extract<FormulaValue, { kind: "number" }>,
  offset: number,
) {
  if (value.literal === undefined || value.value.kind === "exact") return value;
  const parsed = parseCanvasNumeric(value.literal);
  return parsed.ok
    ? { ...value, value: parsed.value }
    : fail(parsed.error, offset);
}
const fnum = (value: number, unit = CANVAS_DIMENSIONLESS): FormulaValue => ({
  kind: "number",
  value: { kind: "float", value },
  unit,
});
const bool = (value: boolean): FormulaValue => ({ kind: "boolean", value });

/** Syntax, arity, limits and binding names are knowable before dynamic
 * pivot fields supply types/units; use the same parser in either case. */
export function canvasFormulaDeclarationIssue(
  expression: string,
  names: readonly string[],
): CanvasFormulaIssue | undefined {
  try {
    parse(expression, new Set(names));
  } catch (error) {
    if (error instanceof FormulaFailure) return error.issue;
    throw error;
  }
}

export function compileCanvasFormula(
  expression: string,
  columns: Readonly<Record<string, Pick<DatasetColumn, "type" | "unit">>>,
):
  | { ok: true; program: CanvasFormulaProgram }
  | { ok: false; issue: CanvasFormulaIssue } {
  try {
    if (Object.keys(columns).length > CANVAS_FORMULA_LIMITS.variables)
      fail("formula_limit", 0);
    const root = parse(expression);
    const inferred = new WeakMap<Node, FormulaType>();
    const names = new Set<string>();
    let work = 0;
    function infer(node: Node): FormulaType {
      work++;
      const offset = node.offset;
      let type: FormulaType;
      switch (node.kind) {
        case "number":
          type = numberType();
          break;
        case "boolean":
          type = booleanType;
          break;
        case "null":
          type = absentType;
          break;
        case "name": {
          const column = Object.hasOwn(columns, node.name)
            ? columns[node.name]
            : undefined;
          if (!column) return fail("unknown_variable", offset);
          names.add(node.name);
          type = columnType(column, offset);
          break;
        }
        case "unary": {
          type = infer(node.child);
          if (node.operator === "!") {
            expectBoolean(type, offset);
            type = booleanType;
          } else if (expectNumber(type, offset).unit.dimension === "instant")
            return fail("incompatible_units", offset);
          break;
        }
        case "binary": {
          const l = infer(node.left);
          const r = infer(node.right);
          if (node.operator === "&&" || node.operator === "||") {
            expectBoolean(l, offset);
            expectBoolean(r, offset);
            type = booleanType;
          } else if (PRECEDENCE[node.operator] <= 4) {
            const joint = compatible(l, r, offset);
            if (
              !["==", "!="].includes(node.operator) &&
              joint.kind === "boolean"
            )
              return fail("invalid_type", offset);
            type = booleanType;
          } else type = numberOperation(node.operator, l, r, offset);
          break;
        }
        case "call": {
          const args = node.args.map(infer);
          const first = args[0] ?? absentType;
          const second = args[1] ?? absentType;
          const third = args[2] ?? absentType;
          if (node.name === "if") {
            expectBoolean(first, offset);
            type = compatible(second, third, offset);
          } else if (
            node.name === "and" ||
            node.name === "or" ||
            node.name === "not"
          ) {
            args.forEach((arg) => expectBoolean(arg, offset));
            type = booleanType;
          } else if (node.name === "isNull" || node.name === "isMissing")
            type = booleanType;
          else if (node.name === "coalesce")
            type = args.reduce((a, b) => compatible(a, b, offset));
          else if (node.name === "mod")
            type = numberOperation("%", first, second, offset);
          else if (["pow", "sqrt", "log", "ln", "log10"].includes(node.name)) {
            args.forEach((arg) => expectDimensionless(arg, offset));
            type = numberType();
          } else if (
            node.name === "min" ||
            node.name === "max" ||
            node.name === "clamp"
          ) {
            args.forEach((arg) => expectNumber(arg, offset));
            type = args.reduce((a, b) => compatible(a, b, offset));
          } else {
            type = expectNumber(first, offset);
            if (type.unit.dimension === "instant")
              return fail("incompatible_units", offset);
            if (node.name === "round" && args.length > 1)
              expectDimensionless(second, offset);
          }
          break;
        }
      }
      inferred.set(node, type);
      return type;
    }
    const type = infer(root);
    function converted(
      value: FormulaValue,
      goal: CanvasUnit,
      offset: number,
    ): CanvasNumeric {
      const input = getNumber(value, offset);
      const result = convertCanvasNumeric(input.value, input.unit, goal);
      return result.ok ? result.value : fail(result.error, offset);
    }
    const cast = (
      value: FormulaValue,
      dest: FormulaType,
      offset: number,
    ): FormulaValue =>
      value.kind === "number" && dest.kind === "number"
        ? {
            kind: "number",
            value: converted(value, dest.unit, offset),
            unit: dest.unit,
          }
        : value;
    function runArithmetic(
      operator: Binary,
      left: FormulaValue,
      right: FormulaValue,
      result: NumberType,
      offset: number,
    ): FormulaValue {
      const leftNumber = getNumber(left, offset);
      const rightNumber = getNumber(right, offset);
      const l =
        rightNumber.value.kind === "exact"
          ? exactLiteral(leftNumber, offset)
          : leftNumber;
      const r =
        leftNumber.value.kind === "exact"
          ? exactLiteral(rightNumber, offset)
          : rightNumber;
      let a = l.value;
      let b = r.value;
      if (l.unit.dimension === "instant" && r.unit.dimension === "duration") {
        b = converted(r, resolveCanvasUnit("ms")!, offset);
      } else if (
        l.unit.dimension === "duration" &&
        r.unit.dimension === "instant"
      ) {
        a = converted(l, resolveCanvasUnit("ms")!, offset);
      } else if (
        l.unit.dimension === "data-size" &&
        r.unit.dimension === "duration" &&
        operator === "/"
      ) {
        a = converted(l, resolveCanvasUnit("B")!, offset);
        b = converted(r, resolveCanvasUnit("s")!, offset);
      } else if (
        [l.unit.dimension, r.unit.dimension].includes("data-rate") &&
        [l.unit.dimension, r.unit.dimension].includes("duration") &&
        operator === "*"
      ) {
        a = converted(
          l,
          resolveCanvasUnit(l.unit.dimension === "duration" ? "s" : "B/s")!,
          offset,
        );
        b = converted(
          r,
          resolveCanvasUnit(r.unit.dimension === "duration" ? "s" : "B/s")!,
          offset,
        );
      } else if (operator === "*" || operator === "/") {
        if (
          l.unit.dimension === "dimensionless" &&
          r.unit.dimension === "dimensionless"
        ) {
          a = converted(l, CANVAS_DIMENSIONLESS, offset);
          b = converted(r, CANVAS_DIMENSIONLESS, offset);
        } else if (r.unit.dimension === "dimensionless")
          b = converted(r, CANVAS_DIMENSIONLESS, offset);
        else if (l.unit.dimension === "dimensionless" && operator === "*")
          a = converted(l, CANVAS_DIMENSIONLESS, offset);
        else if (operator === "/") b = converted(r, l.unit, offset);
      } else b = converted(r, l.unit, offset);
      const value = arithmeticCanvasNumeric(
        operator as "+" | "-" | "*" | "/" | "%",
        a,
        b,
      );
      if (!value.ok) return fail(value.error, offset);
      return { kind: "number", value: value.value, unit: result.unit };
    }
    function compare(a: FormulaValue, b: FormulaValue, offset: number): number {
      if (a.kind === "number" && b.kind === "number") {
        const relation = compareCanvasNumeric(
          a.value,
          converted(b, a.unit, offset),
        );
        return relation.ok ? relation.value : fail(relation.error, offset);
      }
      if (a.kind === "boolean" && b.kind === "boolean")
        return a.value === b.value ? 0 : a.value ? 1 : -1;
      if (a.kind === "string" && b.kind === "string")
        return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
      return fail("invalid_type", offset);
    }
    function evaluate(input: Readonly<Record<string, DatasetValue>>) {
      function logic(args: Node[], and: boolean): FormulaValue {
        const missing: FormulaValue[] = [];
        for (const arg of args) {
          const value = run(arg);
          if (isAbsent(value)) missing.push(value);
          else if (value.kind === "boolean" && value.value !== and)
            return bool(!and);
        }
        return missing.length ? absent(missing) : bool(and);
      }
      function run(node: Node): FormulaValue {
        const offset = node.offset;
        const result = inferred.get(node) ?? absentType;
        switch (node.kind) {
          case "null":
            return { kind: "null" };
          case "boolean":
            return bool(node.value);
          case "number":
            return {
              kind: "number",
              value: { kind: "float", value: node.value },
              unit: CANVAS_DIMENSIONLESS,
              literal: node.literal,
            };
          case "name": {
            const data = Object.hasOwn(input, node.name)
              ? input[node.name]
              : undefined;
            if (!data || data.kind !== "value")
              return { kind: data?.kind ?? "missing" };
            if (result.kind === "boolean" && typeof data.value === "boolean")
              return bool(data.value);
            if (result.kind === "string" && typeof data.value === "string")
              return { kind: "string", value: data.value };
            if (
              result.kind !== "number" ||
              !["string", "number"].includes(typeof data.value)
            )
              return fail("invalid_type", offset);
            const parsed = parseCanvasNumeric(data.value as string | number);
            return parsed.ok
              ? { kind: "number", unit: result.unit, value: parsed.value }
              : fail(parsed.error, offset);
          }
          case "unary": {
            const value = run(node.child);
            if (isAbsent(value)) return value;
            if (node.operator === "!" && value.kind === "boolean")
              return bool(!value.value);
            const numeric = getNumber(value, offset);
            return {
              ...numeric,
              value: negateCanvasNumeric(numeric.value),
              ...(numeric.literal === undefined
                ? {}
                : {
                    literal: numeric.literal.startsWith("-")
                      ? numeric.literal.slice(1)
                      : "-" + numeric.literal,
                  }),
            };
          }
          case "binary": {
            const op = node.operator;
            if (op === "&&" || op === "||")
              return logic([node.left, node.right], op === "&&");
            const left = run(node.left);
            const right = run(node.right);
            if (isAbsent(left) || isAbsent(right)) return absent([left, right]);
            if (PRECEDENCE[op] >= 5)
              return runArithmetic(
                op,
                left,
                right,
                expectNumber(result, offset),
                offset,
              );
            const order = compare(left, right, offset);
            return bool(
              op === "=="
                ? order === 0
                : op === "!="
                  ? order !== 0
                  : op === "<"
                    ? order < 0
                    : op === "<="
                      ? order <= 0
                      : op === ">"
                        ? order > 0
                        : order >= 0,
            );
          }
          case "call": {
            const first = node.args[0]!;
            if (node.name === "if") {
              const condition = run(first);
              if (isAbsent(condition)) return condition;
              if (condition.kind !== "boolean")
                return fail("invalid_type", offset);
              return cast(
                run(node.args[condition.value ? 1 : 2]!),
                result,
                offset,
              );
            }
            if (node.name === "and" || node.name === "or")
              return logic(node.args, node.name === "and");
            if (node.name === "coalesce") {
              let explicitNull = false;
              for (const arg of node.args) {
                const value = run(arg);
                if (!isAbsent(value)) return cast(value, result, offset);
                explicitNull ||= value.kind === "null";
              }
              return { kind: explicitNull ? "null" : "missing" };
            }
            const args = node.args.map(run);
            const a = args[0]!;
            const b = args[1]!;
            const c = args[2]!;
            if (node.name === "isNull") return bool(a.kind === "null");
            if (node.name === "isMissing") return bool(a.kind === "missing");
            if (args.some(isAbsent)) return absent(args);
            if (node.name === "not" && a.kind === "boolean")
              return bool(!a.value);
            if (node.name === "mod")
              return runArithmetic(
                "%",
                a,
                b,
                expectNumber(result, offset),
                offset,
              );
            if (node.name === "min" || node.name === "max") {
              const isMin = node.name === "min";
              return cast(
                args.reduce((best, value) =>
                  (
                    isMin
                      ? compare(value, best, offset) < 0
                      : compare(value, best, offset) > 0
                  )
                    ? value
                    : best,
                ),
                result,
                offset,
              );
            }
            if (node.name === "clamp") {
              if (compare(b, c, offset) > 0) return fail("domain", offset);
              return cast(
                compare(a, b, offset) < 0
                  ? b
                  : compare(a, c, offset) > 0
                    ? c
                    : a,
                result,
                offset,
              );
            }
            const value = getNumber(a, offset);
            if (node.name === "abs") {
              const sign = compareCanvasNumeric(value.value, {
                kind: "float",
                value: 0,
              });
              return sign.ok
                ? sign.value < 0
                  ? {
                      kind: "number",
                      unit: value.unit,
                      value: negateCanvasNumeric(value.value),
                    }
                  : value
                : fail(sign.error, offset);
            }
            if (
              node.name === "round" ||
              node.name === "floor" ||
              node.name === "ceil"
            ) {
              const digits = b
                ? approximateCanvasNumeric(
                    converted(b, CANVAS_DIMENSIONLESS, offset),
                  )
                : { value: 0, approximate: false };
              if (digits.value === null || digits.approximate)
                return fail("precision", offset);
              const rounded = roundCanvasNumeric(
                value.value,
                digits.value,
                node.name === "round" ? "nearest" : node.name,
              );
              return rounded.ok
                ? { ...value, value: rounded.value }
                : fail(rounded.error, offset);
            }
            const x = converted(a, CANVAS_DIMENSIONLESS, offset);
            if (node.name === "pow") {
              const exponent = powerCanvasNumeric(
                x,
                converted(b, CANVAS_DIMENSIONLESS, offset),
              );
              return exponent.ok
                ? {
                    kind: "number",
                    value: exponent.value,
                    unit: CANVAS_DIMENSIONLESS,
                  }
                : fail(exponent.error, offset);
            }
            if (x.kind !== "float") return fail("precision", offset);
            if (node.name === "sqrt") {
              if (x.value < 0) return fail("domain", offset);
              return fnum(Math.sqrt(x.value));
            }
            if (x.value <= 0) return fail("domain", offset);
            if (node.name === "ln") return fnum(Math.log(x.value));
            if (node.name === "log10") return fnum(Math.log10(x.value));
            const base = converted(b, CANVAS_DIMENSIONLESS, offset);
            if (base.kind !== "float") return fail("precision", offset);
            if (base.value <= 0 || base.value === 1)
              return fail("domain", offset);
            const logarithm = Math.log(x.value) / Math.log(base.value);
            return Number.isFinite(logarithm)
              ? fnum(logarithm)
              : fail("non_finite", offset);
          }
        }
      }
      try {
        const value = run(root);
        switch (value.kind) {
          case "null":
            return { value: NULL_DATASET_VALUE };
          case "missing":
            return { value: MISSING_DATASET_VALUE };
          case "number":
            return {
              value: { kind: "value", value: canvasNumericValue(value.value) },
            } as const;
          default:
            return { value: { kind: "value", value: value.value } } as const;
        }
      } catch (error) {
        if (error instanceof FormulaFailure)
          return { value: NULL_DATASET_VALUE, issue: error.issue };
        throw error;
      }
    }
    return {
      ok: true,
      program: { type, variables: [...names], work, evaluate },
    };
  } catch (error) {
    if (error instanceof FormulaFailure)
      return { ok: false, issue: error.issue };
    throw error;
  }
}
