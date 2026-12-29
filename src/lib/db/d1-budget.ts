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
  readonly bodyStart: number;
  readonly bodyEnd: number;
  readonly materialized: boolean;
  readonly scope: ReadonlyMap<string, CteEntry>;
  state: "unvisited" | "visiting" | "resolved";
  cost: number;
  materializedDeps: ReadonlySet<CteEntry>;
}

interface ExpansionSummary {
  readonly cost: number;
  readonly materializedDeps: Set<CteEntry>;
}

const FROM_CLAUSE_TERMINATORS = new Set([
  "where",
  "group",
  "having",
  "window",
  "order",
  "limit",
  "union",
  "intersect",
  "except",
  "returning",
  "set",
  "values",
  "into",
  "for",
]);

const JOIN_OPERATOR_KEYWORDS = new Set([
  "join",
  "inner",
  "left",
  "right",
  "full",
  "outer",
  "cross",
  "natural",
]);

const NON_ALIAS_KEYWORDS = new Set([
  ...FROM_CLAUSE_TERMINATORS,
  ...JOIN_OPERATOR_KEYWORDS,
  "on",
  "using",
  "indexed",
  "not",
]);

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

function resolveCte(tokens: readonly SqlToken[], entry: CteEntry): void {
  if (entry.state !== "unvisited") return;
  entry.state = "visiting";
  const body = countExpandedTokens(
    tokens,
    entry.bodyStart,
    entry.bodyEnd,
    entry.scope,
  );
  entry.cost = body.cost;
  entry.materializedDeps = body.materializedDeps;
  entry.state = "resolved";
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

  const addSubExpansion = (subStart: number, subEnd: number): void => {
    const sub = countExpandedTokens(tokens, subStart, subEnd, currentCtes);
    total = saturatingAdd(total, sub.cost);
    for (const dep of sub.materializedDeps) {
      reachedMaterialized.add(dep);
    }
  };

  const recordCteReference = (name: string): void => {
    const cte = currentCtes.get(name);
    if (!cte || cte.state === "visiting") return;
    if (cte.state === "unvisited") {
      resolveCte(tokens, cte);
    }
    if (cte.materialized) {
      reachedMaterialized.add(cte);
    } else {
      total = saturatingAdd(total, cte.cost);
    }
    for (const dep of cte.materializedDeps) {
      reachedMaterialized.add(dep);
    }
  };

  const parseFromClause = (fromStart: number, fromEnd: number): number => {
    let pos = fromStart;

    while (pos < fromEnd) {
      const current = tokens[pos]!;
      if (
        current.kind === "semicolon" ||
        (current.kind === "word" && FROM_CLAUSE_TERMINATORS.has(current.value))
      ) {
        break;
      }

      if (current.kind === "paren_open") {
        const closeIndex = findMatchingParen(tokens, pos);
        const firstInside = tokens[pos + 1];
        if (
          firstInside?.kind === "word" &&
          (firstInside.value === "select" ||
            firstInside.value === "with" ||
            firstInside.value === "values")
        ) {
          addSubExpansion(pos + 1, closeIndex);
        } else {
          const consumed = parseFromClause(pos + 1, closeIndex);
          if (consumed < closeIndex) {
            addSubExpansion(consumed, closeIndex);
          }
        }
        pos = closeIndex + 1;
      } else if (current.kind === "word" || current.kind === "quoted") {
        const afterFirst = tokens[pos + 1];
        if (afterFirst?.kind === "dot") {
          pos += 2;
          if (
            pos < fromEnd &&
            (tokens[pos]!.kind === "word" || tokens[pos]!.kind === "quoted")
          ) {
            pos++;
          }
          if (pos < fromEnd && tokens[pos]!.kind === "paren_open") {
            const closeIndex = findMatchingParen(tokens, pos);
            addSubExpansion(pos + 1, closeIndex);
            pos = closeIndex + 1;
          }
        } else if (afterFirst?.kind === "paren_open") {
          const closeIndex = findMatchingParen(tokens, pos + 1);
          addSubExpansion(pos + 2, closeIndex);
          pos = closeIndex + 1;
        } else {
          recordCteReference(current.value);
          pos++;
        }
      } else {
        break;
      }

      // Skip optional table alias: [AS] alias
      if (pos < fromEnd) {
        const aliasTok = tokens[pos]!;
        if (aliasTok.kind === "word" && aliasTok.value === "as") {
          pos++;
          if (
            pos < fromEnd &&
            (tokens[pos]!.kind === "word" || tokens[pos]!.kind === "quoted")
          ) {
            pos++;
          }
        } else if (
          aliasTok.kind === "quoted" ||
          (aliasTok.kind === "word" && !NON_ALIAS_KEYWORDS.has(aliasTok.value))
        ) {
          pos++;
        }
      }

      // Skip optional INDEXED BY <index> / NOT INDEXED
      if (
        pos + 2 < fromEnd &&
        tokens[pos]!.kind === "word" &&
        tokens[pos]!.value === "indexed" &&
        tokens[pos + 1]!.kind === "word" &&
        tokens[pos + 1]!.value === "by" &&
        (tokens[pos + 2]!.kind === "word" || tokens[pos + 2]!.kind === "quoted")
      ) {
        pos += 3;
      } else if (
        pos + 1 < fromEnd &&
        tokens[pos]!.kind === "word" &&
        tokens[pos]!.value === "not" &&
        tokens[pos + 1]!.kind === "word" &&
        tokens[pos + 1]!.value === "indexed"
      ) {
        pos += 2;
      }

      // Consume optional join constraint: USING (...) or ON <expr>
      if (pos < fromEnd && tokens[pos]!.kind === "word") {
        if (tokens[pos]!.value === "using") {
          pos++;
          if (pos < fromEnd && tokens[pos]!.kind === "paren_open") {
            pos = findMatchingParen(tokens, pos) + 1;
          }
        } else if (tokens[pos]!.value === "on") {
          pos++;
          while (pos < fromEnd) {
            const onTok = tokens[pos]!;
            if (onTok.kind === "comma" || onTok.kind === "semicolon") {
              break;
            }
            if (onTok.kind === "paren_open") {
              const closeIndex = findMatchingParen(tokens, pos);
              addSubExpansion(pos + 1, closeIndex);
              pos = closeIndex + 1;
              continue;
            }
            const prevKind =
              pos > fromStart ? tokens[pos - 1]!.kind : undefined;
            if (
              onTok.kind === "word" &&
              prevKind !== "dot" &&
              (FROM_CLAUSE_TERMINATORS.has(onTok.value) ||
                JOIN_OPERATOR_KEYWORDS.has(onTok.value))
            ) {
              break;
            }
            pos++;
          }
        }
      }

      // Advance across comma or join-operator to the next table-or-subquery
      if (pos >= fromEnd) {
        break;
      }
      const sep = tokens[pos]!;
      if (sep.kind === "comma") {
        pos++;
        continue;
      }
      if (sep.kind === "word" && JOIN_OPERATOR_KEYWORDS.has(sep.value)) {
        while (
          pos < fromEnd &&
          tokens[pos]!.kind === "word" &&
          JOIN_OPERATOR_KEYWORDS.has(tokens[pos]!.value)
        ) {
          pos++;
        }
        continue;
      }
      break;
    }

    return pos;
  };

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
        const entry: CteEntry = {
          bodyStart: index + 1,
          bodyEnd: bodyClose,
          materialized,
          scope: scopedCtes,
          state: "unvisited",
          cost: 0,
          materializedDeps: new Set(),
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
      addSubExpansion(index + 1, closeIndex);
      index = closeIndex + 1;
      continue;
    }

    if (token.kind === "word" && token.value === "select") {
      total = saturatingAdd(total, 1);
      index++;
      continue;
    }

    if (token.kind === "word" && token.value === "from") {
      index = parseFromClause(index + 1, end);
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
