import type { DatabaseSync, SQLInputValue } from "node:sqlite";

export interface SqliteD1Trace {
  readonly preparedSql: string[];
  readonly bindings: SQLInputValue[][];
  readonly batchStatements?: string[][];
}

const COMPOUND_SELECT_LIMIT = 5;

/** Fails like D1, whose limit is far below the 500 terms of a local SQLite. */
function assertCompoundSelectLimit(sql: string) {
  const terms = [1];
  const tokens =
    /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|[();]|\b(?:UNION|INTERSECT|EXCEPT)\b/gi;
  for (const [token] of sql.matchAll(tokens)) {
    if (token === "(") terms.push(1);
    else if (token === ")") terms.pop();
    else if (token === ";") terms[terms.length - 1] = 1;
    else if (/^[a-z]/i.test(token)) {
      terms[terms.length - 1]! += 1;
      if (terms.at(-1)! > COMPOUND_SELECT_LIMIT)
        throw new Error("too many terms in compound SELECT: SQLITE_ERROR");
    }
  }
}

export function createSqliteD1Database(
  database: DatabaseSync,
  trace?: SqliteD1Trace,
): D1Database {
  const statementSql = new WeakMap<object, string>();
  return {
    prepare(sql: string) {
      trace?.preparedSql.push(sql);
      assertCompoundSelectLimit(sql);
      const statement = database.prepare(sql);
      let bindings: SQLInputValue[] = [];
      const prepared = {
        bind(...values: SQLInputValue[]) {
          bindings = values;
          trace?.bindings.push(values);
          return prepared;
        },
        async first<Row>() {
          return (statement.get(...bindings) as Row | undefined) ?? null;
        },
        async all<Row>() {
          return {
            success: true,
            results: statement.all(...bindings) as Row[],
          } as D1Result<Row>;
        },
        async run() {
          if (statement.columns().length) {
            const results = statement.all(...bindings);
            return {
              success: true,
              results,
              meta: { changes: results.length },
            } as D1Result;
          }
          const result = statement.run(...bindings);
          return {
            success: true,
            meta: { changes: Number(result.changes) },
          } as D1Result;
        },
      };
      statementSql.set(prepared, sql);
      return prepared as unknown as D1PreparedStatement;
    },
    async batch(statements: D1PreparedStatement[]) {
      trace?.batchStatements?.push(
        statements.map((prepared) => statementSql.get(prepared) ?? ""),
      );
      database.exec("BEGIN");
      try {
        const results: D1Result[] = [];
        for (const prepared of statements) {
          results.push(await prepared.run());
        }
        database.exec("COMMIT");
        return results;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  } as D1Database;
}
