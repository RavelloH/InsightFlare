import type { DatabaseStatement } from "./types";

export const D1_MAX_SQL_UTF8_BYTES = 100_000;
export const D1_MAX_BOUND_PARAMETERS = 100;
export const D1_MAX_EXPANDED_SELECTS = 800;

export type D1StatementBudgetItem =
  "sql_bytes" | "bindings" | "expanded_selects";

/** A stable, value-free error for statements that cannot be sent to D1. */
export class D1StatementBudgetError extends Error {
  readonly code = "d1_statement_budget_exceeded";

  constructor(
    readonly item: D1StatementBudgetItem,
    readonly actual: number,
    readonly limit: number,
    readonly tag?: string,
  ) {
    super(
      item === "sql_bytes"
        ? `D1 SQL statement is ${actual} UTF-8 bytes; the limit is ${limit}.`
        : item === "bindings"
          ? `D1 statement has ${actual} bound parameters; the limit is ${limit}.`
          : `D1 SQL statement expands to ${actual} SELECT clauses; the limit is ${limit}.`,
    );
    this.name = "D1StatementBudgetError";
  }
}

interface SqlToken {
  readonly kind:
    | "word"
    | "quoted"
    | "paren_open"
    | "paren_close"
    | "comma"
    | "dot"
    | "semicolon";
  readonly value: string;
}

interface CteEntry {
  readonly cost: number;
  readonly materialized: boolean;
  readonly materializedDeps: ReadonlySet<CteEntry>;
}

interface ExpansionSummary {
  readonly cost: number;
  readonly materializedDeps: Set<CteEntry>;
}

const SQL_TOKEN_PATTERN =
  /--[^\n]*|\/\*[\s\S]*?\*\/|[xX]?'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[(),.;]|[A-Za-z_][A-Za-z0-9_$]*/g;

function unquoteIdentifier(raw: string): string {
  const first = raw[0];
  if (first === '"') return raw.slice(1, -1).replace(/""/g, '"').toLowerCase();
  if (first === "`") return raw.slice(1, -1).replace(/``/g, "`").toLowerCase();
  if (first === "[") return raw.slice(1, -1).toLowerCase();
  return raw.toLowerCase();
}

function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  for (const [raw] of sql.matchAll(SQL_TOKEN_PATTERN)) {
    const first = raw[0]!;
    if (
      first === "'" ||
      (first === "-" && raw[1] === "-") ||
      (first === "/" && raw[1] === "*") ||
      ((first === "x" || first === "X") && raw[1] === "'")
    ) {
      continue;
    }
    if (first === "(") tokens.push({ kind: "paren_open", value: "(" });
    else if (first === ")") tokens.push({ kind: "paren_close", value: ")" });
    else if (first === ",") tokens.push({ kind: "comma", value: "," });
    else if (first === ".") tokens.push({ kind: "dot", value: "." });
    else if (first === ";") tokens.push({ kind: "semicolon", value: ";" });
    else if (first === '"' || first === "`" || first === "[")
      tokens.push({ kind: "quoted", value: unquoteIdentifier(raw) });
    else tokens.push({ kind: "word", value: raw.toLowerCase() });
  }
  return tokens;
}

function findMatchingParen(
  tokens: readonly SqlToken[],
  openIndex: number,
): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i++) {
    const kind = tokens[i]!.kind;
    if (kind === "paren_open") depth++;
    else if (kind === "paren_close") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

function saturatingAdd(left: number, right: number): number {
  const sum = left + right;
  return sum > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : sum;
}

function countExpandedTokens(
  tokens: readonly SqlToken[],
  start: number,
  end: number,
  outerCtes: ReadonlyMap<string, CteEntry>,
): ExpansionSummary {
  let total = 0;
  let index = start;
  let currentCtes: Map<string, CteEntry> | ReadonlyMap<string, CteEntry> =
    outerCtes;
  const localMaterialized = new Set<CteEntry>();
  const reachedMaterialized = new Set<CteEntry>();

  const flushLocalMaterialized = (): void => {
    for (const cte of localMaterialized) {
      if (reachedMaterialized.has(cte)) {
        total = saturatingAdd(total, cte.cost);
        reachedMaterialized.delete(cte);
      }
    }
    localMaterialized.clear();
  };

  while (index < end) {
    const token = tokens[index]!;

    if (token.kind === "semicolon") {
      flushLocalMaterialized();
      currentCtes = outerCtes;
      index++;
      continue;
    }

    if (token.kind === "word" && token.value === "with") {
      const scopedCtes: Map<string, CteEntry> = new Map(currentCtes);
      index++;
      if (
        index < end &&
        tokens[index]!.kind === "word" &&
        tokens[index]!.value === "recursive"
      ) {
        index++;
      }

      while (index < end) {
        const nameToken = tokens[index];
        if (
          !nameToken ||
          (nameToken.kind !== "word" && nameToken.kind !== "quoted")
        ) {
          break;
        }
        const cteName = nameToken.value;
        index++;

        // Optional CTE column list: cte_name (col1, col2) AS (...)
        if (index < end && tokens[index]!.kind === "paren_open") {
          index = findMatchingParen(tokens, index) + 1;
        }

        if (
          index >= end ||
          tokens[index]!.kind !== "word" ||
          tokens[index]!.value !== "as"
        ) {
          break;
        }
        index++;

        let materialized = false;
        if (
          index < end &&
          tokens[index]!.kind === "word" &&
          tokens[index]!.value === "not" &&
          index + 1 < end &&
          tokens[index + 1]!.kind === "word" &&
          tokens[index + 1]!.value === "materialized"
        ) {
          index += 2;
        } else if (
          index < end &&
          tokens[index]!.kind === "word" &&
          tokens[index]!.value === "materialized"
        ) {
          materialized = true;
          index++;
        }

        if (index >= end || tokens[index]!.kind !== "paren_open") {
          break;
        }
        const bodyClose = findMatchingParen(tokens, index);
        const body = countExpandedTokens(
          tokens,
          index + 1,
          bodyClose,
          scopedCtes,
        );
        const entry: CteEntry = {
          cost: body.cost,
          materialized,
          materializedDeps: body.materializedDeps,
        };
        scopedCtes.set(cteName, entry);
        if (materialized) {
          localMaterialized.add(entry);
        }
        index = bodyClose + 1;

        if (index < end && tokens[index]!.kind === "comma") {
          index++;
          continue;
        }
        break;
      }

      currentCtes = scopedCtes;
      continue;
    }

    if (token.kind === "paren_open") {
      const closeIndex = findMatchingParen(tokens, index);
      const sub = countExpandedTokens(
        tokens,
        index + 1,
        closeIndex,
        currentCtes,
      );
      total = saturatingAdd(total, sub.cost);
      for (const dep of sub.materializedDeps) {
        reachedMaterialized.add(dep);
      }
      index = closeIndex + 1;
      continue;
    }

    if (token.kind === "word" && token.value === "select") {
      total = saturatingAdd(total, 1);
      index++;
      continue;
    }

    if (
      token.kind === "word" &&
      (token.value === "from" || token.value === "join")
    ) {
      const next = tokens[index + 1];
      const afterNext = tokens[index + 2];
      if (
        next &&
        (next.kind === "word" || next.kind === "quoted") &&
        afterNext?.kind !== "dot" &&
        afterNext?.kind !== "paren_open"
      ) {
        const cte = currentCtes.get(next.value);
        if (cte) {
          if (cte.materialized) {
            reachedMaterialized.add(cte);
          } else {
            total = saturatingAdd(total, cte.cost);
          }
          for (const dep of cte.materializedDeps) {
            reachedMaterialized.add(dep);
          }
        }
      }
      index++;
      continue;
    }

    index++;
  }

  flushLocalMaterialized();

  return { cost: total, materializedDeps: reachedMaterialized };
}

/** Count CTE-expanded SELECT clauses in a SQL statement to guard SQLite prepare limits. */
export function countExpandedD1Selects(sql: string): number {
  const tokens = tokenizeSql(sql);
  return countExpandedTokens(tokens, 0, tokens.length, new Map()).cost;
}

/** Validate one prepared D1 statement without inspecting SQL or binding values. */
export function assertD1StatementBudget(statement: DatabaseStatement): void {
  const sqlBytes = new TextEncoder().encode(statement.sql).byteLength;
  if (sqlBytes > D1_MAX_SQL_UTF8_BYTES)
    throw new D1StatementBudgetError(
      "sql_bytes",
      sqlBytes,
      D1_MAX_SQL_UTF8_BYTES,
      statement.tag,
    );

  const bindingCount = statement.bindings?.length ?? 0;
  if (bindingCount > D1_MAX_BOUND_PARAMETERS)
    throw new D1StatementBudgetError(
      "bindings",
      bindingCount,
      D1_MAX_BOUND_PARAMETERS,
      statement.tag,
    );

  const expandedSelects = countExpandedD1Selects(statement.sql);
  if (expandedSelects > D1_MAX_EXPANDED_SELECTS)
    throw new D1StatementBudgetError(
      "expanded_selects",
      expandedSelects,
      D1_MAX_EXPANDED_SELECTS,
      statement.tag,
    );
}
