import { SQLITE_ECMASCRIPT_TRIM_CHARS } from "@/lib/db";
import type { RegisteredFilterField } from "@/lib/filter-contract/filter-registry";
import { canonicalizeFilterValue } from "@/lib/filter-contract/filter-value-semantics";
import type {
  FilterOperator,
  FilterValue,
} from "@/lib/filter-contract/filters";

import { JSON_EACH_SET_THRESHOLD } from "./filter-sql-set";

export type FilterSqlBinding = string | number;

export interface SqlScalarOperand {
  readonly sql: string;
  readonly bindings: readonly (string | number | null)[];
  readonly field?: RegisteredFilterField;
}

export interface SqlScalarComparison {
  readonly sql: string;
  readonly bindings: readonly (string | number | null)[];
}

const DIRECT_REFERRER_VALUE = "__direct__";

/**
 * Emit a SQLite `TRIM(...)` expression matching ECMAScript
 * `String.prototype.trim()` (including NBSP, tabs, line breaks, and Unicode
 * whitespace) while preserving SQL NULL.
 */
export function sqlTrimExpression(expression: string): string {
  return `TRIM(${expression}, ${SQLITE_ECMASCRIPT_TRIM_CHARS})`;
}

/**
 * Normalize a registered SQL column expression for comparison while preserving
 * SQL NULL so anonymous identities, system events, and missing columns never
 * coerce to empty strings.
 */
export function normalizedSqlColumn(
  field: RegisteredFilterField | undefined,
  expression: string,
): string {
  if (
    !field ||
    field.valueKind === "number" ||
    field.valueKind === "boolean" ||
    field.valueKind === "date" ||
    field.valueKind === "datetime"
  ) {
    return expression;
  }
  const trimmed = sqlTrimExpression(expression);
  return field.comparison === "case-insensitive"
    ? `LOWER(${trimmed})`
    : trimmed;
}

export function scalarBinding(value: FilterValue): FilterSqlBinding {
  if (value === null || typeof value === "boolean") {
    throw new TypeError(
      "This SQL predicate requires a non-null scalar binding.",
    );
  }
  return value;
}

/**
 * Normalize a bound filter scalar using the registered field contract
 * (including case-folding, trimming, and exact direct-referrer sentinel mapping).
 */
export function normalizeSqlComparisonValue(
  field: RegisteredFilterField | undefined,
  value: FilterValue,
  operator: FilterOperator,
): FilterSqlBinding {
  if (value === null) {
    throw new TypeError(
      "This SQL predicate requires a non-null scalar binding.",
    );
  }
  if (field?.valueKind === "boolean") {
    if (typeof value !== "boolean") {
      throw new TypeError("Boolean filter values must be boolean.");
    }
    return value ? 1 : 0;
  }
  if (field?.valueKind === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError("Numeric filter values must be finite numbers.");
    }
    return value;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (field && typeof value === "string") {
    const canonical = canonicalizeFilterValue(value, field.id, operator);
    return scalarBinding(canonical);
  }
  return scalarBinding(value);
}

/**
 * Emit a SQL string-match predicate between two SQL expressions.
 * Guards `endsWith` with an explicit `IS NOT NULL` check so empty patterns
 * never match SQL NULL rows.
 */
export function stringMatchSqlExpression(
  left: string,
  right: string,
  operator: "contains" | "startsWith" | "endsWith",
): string {
  if (operator === "contains") return `INSTR(${left}, ${right}) > 0`;
  if (operator === "startsWith")
    return `SUBSTR(${left}, 1, LENGTH(${right})) = ${right}`;
  return `(${left} IS NOT NULL AND (LENGTH(${right}) = 0 OR SUBSTR(${left}, -LENGTH(${right})) = ${right}))`;
}

function jsonBindingSet(values: readonly (string | number | null)[]): string {
  const encoded = JSON.stringify(values);
  if (encoded === undefined) {
    throw new TypeError("Filter set values must be JSON serializable.");
  }
  return encoded;
}

export function compileSqlScalarComparison(
  left: SqlScalarOperand,
  operator: FilterOperator,
  value: unknown,
  resolveParameter: (
    input: unknown,
    op: FilterOperator,
  ) => string | number | null,
): SqlScalarComparison {
  const field = left.field;
  const raw = left.sql;
  const normalized = normalizedSqlColumn(field, raw);

  if (operator === "exists" || operator === "notNull") {
    return { sql: `${raw} IS NOT NULL`, bindings: left.bindings };
  }
  if (operator === "notExists" || operator === "isNull") {
    return { sql: `${raw} IS NULL`, bindings: left.bindings };
  }
  if (operator === "isEmpty" || operator === "notEmpty") {
    const comparator = operator === "isEmpty" ? "=" : "!=";
    if (left.bindings.length === 0) {
      return {
        sql: `${raw} IS NOT NULL AND ${raw} ${comparator} ''`,
        bindings: left.bindings,
      };
    }
    return {
      sql: `${raw} ${comparator} ''`,
      bindings: left.bindings,
    };
  }
  if (
    field?.profile === "direct-referrer" &&
    typeof value === "string" &&
    value === DIRECT_REFERRER_VALUE &&
    (operator === "eq" || operator === "neq")
  ) {
    return {
      sql: `${normalized} ${operator === "eq" ? "=" : "!="} ''`,
      bindings: left.bindings,
    };
  }
  if (operator === "between") {
    if (!Array.isArray(value) || value.length !== 2) {
      throw new TypeError("SQL BETWEEN requires two endpoints.");
    }
    return {
      sql: `${normalized} BETWEEN ? AND ?`,
      bindings: [
        ...left.bindings,
        resolveParameter(value[0], operator),
        resolveParameter(value[1], operator),
      ],
    };
  }
  if (operator === "in" || operator === "notIn") {
    if (!Array.isArray(value) || !value.length) {
      throw new TypeError("SQL membership requires scalar values.");
    }
    const items = value.map((item) => resolveParameter(item, operator));
    const sqlOperator = operator === "notIn" ? "NOT IN" : "IN";
    if (items.length >= JSON_EACH_SET_THRESHOLD) {
      return {
        sql: `${normalized} ${sqlOperator} (SELECT value FROM json_each(?))`,
        bindings: [...left.bindings, jsonBindingSet(items)],
      };
    }
    return {
      sql: `${normalized} ${sqlOperator} (${items.map(() => "?").join(", ")})`,
      bindings: [...left.bindings, ...items],
    };
  }
  if (
    operator === "contains" ||
    operator === "startsWith" ||
    operator === "endsWith"
  ) {
    if (typeof value !== "string") throw new TypeError("Expected a string.");
    const bound = String(resolveParameter(value, operator));
    if (operator === "contains") {
      return {
        sql: `INSTR(${normalized}, ?) > 0`,
        bindings: [...left.bindings, bound],
      };
    }
    if (operator === "startsWith") {
      return {
        sql: `SUBSTR(${normalized}, 1, LENGTH(?)) = ?`,
        bindings: [...left.bindings, bound, bound],
      };
    }
    if (left.bindings.length > 0) {
      // Evaluate subquery operands once while preserving the explicit IS NOT NULL guard.
      return {
        sql: `(SELECT (scalar_value IS NOT NULL AND (LENGTH(?) = 0 OR SUBSTR(scalar_value, -LENGTH(?)) = ?)) FROM (SELECT ${normalized} AS scalar_value))`,
        bindings: [bound, bound, bound, ...left.bindings],
      };
    }
    return {
      sql: `(${normalized} IS NOT NULL AND (LENGTH(?) = 0 OR SUBSTR(${normalized}, -LENGTH(?)) = ?))`,
      bindings: [bound, bound, bound],
    };
  }
  const right = resolveParameter(value, operator);
  const comparison: Record<string, string> = {
    eq: "=",
    neq: "!=",
    gt: ">",
    gte: ">=",
    lt: "<",
    lte: "<=",
  };
  const symbol = comparison[operator];
  if (!symbol) {
    throw new TypeError(`Unsupported scalar comparison: ${operator}`);
  }
  return {
    sql: `${normalized} ${symbol} ?`,
    bindings: [...left.bindings, right],
  };
}
