/**
 * Shared numeric semantics for analytics consumers. Adapters retain their own
 * presence and unit policies (e.g. DSL Missing, calendar durations or exact
 * monetary text); a non-finite IEEE-754 value never becomes a valid number.
 */
export const ARITHMETIC_SYMBOLS = {
  add: "+",
  sub: "-",
  mul: "*",
  div: "/",
} as const;

export type ArithmeticOperator = keyof typeof ARITHMETIC_SYMBOLS;
export type ArithmeticSymbol = (typeof ARITHMETIC_SYMBOLS)[ArithmeticOperator];

export const arithmeticOperatorBySymbol: Readonly<
  Record<ArithmeticSymbol, ArithmeticOperator>
> = {
  "+": "add",
  "-": "sub",
  "*": "mul",
  "/": "div",
};

export function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function calculateArithmetic(
  operator: ArithmeticOperator,
  left: unknown,
  right: unknown,
): number | null {
  const lhs = finiteNumber(left);
  const rhs = finiteNumber(right);
  if (lhs === null || rhs === null) return null;

  switch (operator) {
    case "add":
      return finiteNumber(lhs + rhs);
    case "sub":
      return finiteNumber(lhs - rhs);
    case "mul":
      return finiteNumber(lhs * rhs);
    case "div":
      return rhs === 0 ? null : finiteNumber(lhs / rhs);
  }
}

/** Nullable session ratio; public presentation adapters own rounding and empty display. */
export function sessionBounceRatio(
  bounces: number,
  sessions: number,
): number | null {
  return sessions > 0 ? calculateArithmetic("div", bounces, sessions) : null;
}

const bounceRateState: unique symbol = Symbol("bounceRateState");

/** Internal exact atoms. Domain/partition proof belongs to the consuming query
 * or dataset, not to this numeric state. A finalized ratio is not a state. */
export type SessionBounceRateState = Readonly<{
  [bounceRateState]: true;
  bounces: number;
  sessions: number;
}>;

export function accumulateSessionBounceRate(
  bounces: number,
  sessions: number,
): SessionBounceRateState | null {
  if (
    !Number.isSafeInteger(bounces) ||
    !Number.isSafeInteger(sessions) ||
    bounces < 0 ||
    sessions < bounces
  )
    return null;
  return Object.freeze({
    [bounceRateState]: true as const,
    bounces: bounces === 0 ? 0 : bounces,
    sessions: sessions === 0 ? 0 : sessions,
  });
}

export function mergeSessionBounceRates(
  left: SessionBounceRateState,
  right: SessionBounceRateState,
): SessionBounceRateState | null {
  return accumulateSessionBounceRate(
    left.bounces + right.bounces,
    left.sessions + right.sessions,
  );
}

export function finalizeSessionBounceRate(
  state: SessionBounceRateState,
): number | null {
  return sessionBounceRatio(state.bounces, state.sessions);
}

export function negateNumber(value: unknown): number | null {
  const number = finiteNumber(value);
  return number === null ? null : -number;
}

/** Names, not semantics for SQL NULL or domain-specific typed projections. */
export const AGGREGATE_OPERATORS = {
  count: "COUNT",
  countDistinct: "COUNT",
  sum: "SUM",
  avg: "AVG",
  min: "MIN",
  max: "MAX",
} as const;

export type AggregateOperator = keyof typeof AGGREGATE_OPERATORS;

function numericSummary(values: Iterable<unknown>) {
  let sum = 0;
  let count = 0;

  for (const value of values) {
    const number = finiteNumber(value);
    if (number === null) continue;
    sum += number;
    count++;
  }

  return { sum, count };
}

export function sumNumbers(
  values: Iterable<unknown>,
  empty: "zero" | "null",
): number | null {
  const { sum, count } = numericSummary(values);
  return count === 0 && empty === "null" ? null : finiteNumber(sum);
}

export function averageNumbers(values: Iterable<unknown>): number | null {
  const { sum, count } = numericSummary(values);
  return calculateArithmetic("div", sum, count);
}

/** An undefined key means excluded; adapters decide how to key explicit null. */
export function countDistinctBy<T>(
  values: Iterable<T>,
  keyOf: (value: T) => string | undefined,
): number {
  const keys = new Set<string>();
  for (const value of values) {
    const key = keyOf(value);
    if (key !== undefined) keys.add(key);
  }
  return keys.size;
}

/** Min retains the first tie and max the last, like a stable sorted sequence. */
export function scalarExtremum<T extends string | number | boolean>(
  values: Iterable<T>,
  operation: "min" | "max",
  compare: (candidate: T, current: T) => number,
): T | null {
  let result: T | null = null;
  for (const value of values) {
    if (result === null) {
      result = value;
      continue;
    }
    const order = compare(value, result);
    if (operation === "min" ? order < 0 : order >= 0) result = value;
  }
  return result;
}
