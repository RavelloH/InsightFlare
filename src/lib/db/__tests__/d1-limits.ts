import {
  D1_MAX_BOUND_PARAMETERS,
  D1_MAX_SQL_UTF8_BYTES,
  D1StatementBudgetError,
} from "@/lib/db/d1-budget";

export const D1_MAX_COMPOUND_SELECT_TERMS = 5;

const utf8Encoder = new TextEncoder();

/** Fails like D1, whose limit is far below the 500 terms of a local SQLite. */
export function assertCompoundSelectLimit(sql: string): void {
  const terms = [1];
  const tokens =
    /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|[();]|\b(?:UNION|INTERSECT|EXCEPT)\b/gi;
  for (const [token] of sql.matchAll(tokens)) {
    if (token === "(") terms.push(1);
    else if (token === ")") {
      if (terms.length > 1) terms.pop();
    } else if (token === ";") terms[terms.length - 1] = 1;
    else if (/^[a-z]/i.test(token)) {
      terms[terms.length - 1]! += 1;
      if (terms.at(-1)! > D1_MAX_COMPOUND_SELECT_TERMS)
        throw new Error("too many terms in compound SELECT: SQLITE_ERROR");
    }
  }
}

/** Validate SQL byte budget and compound SELECT limit during prepare(). */
export function assertD1PreparedSql(sql: string): void {
  const sqlBytes = utf8Encoder.encode(sql).byteLength;
  if (sqlBytes > D1_MAX_SQL_UTF8_BYTES) {
    throw new D1StatementBudgetError(
      "sql_bytes",
      sqlBytes,
      D1_MAX_SQL_UTF8_BYTES,
    );
  }
  assertCompoundSelectLimit(sql);
}

/** Validate bound parameter count and reject undefined eagerly during bind(). */
export function assertD1Bindings(values: readonly unknown[]): void {
  if (values.length > D1_MAX_BOUND_PARAMETERS) {
    throw new D1StatementBudgetError(
      "bindings",
      values.length,
      D1_MAX_BOUND_PARAMETERS,
    );
  }
  for (let index = 0; index < values.length; index += 1) {
    if (values[index] === undefined) {
      throw new TypeError(
        `D1_TYPE_ERROR: Type 'undefined' not supported for bound parameter at index ${index}.`,
      );
    }
  }
}
