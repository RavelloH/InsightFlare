import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { assertD1Bindings, assertD1PreparedSql } from "./d1-limits";

export interface SqliteD1Trace {
  readonly preparedSql: string[];
  readonly bindings: SQLInputValue[][];
  readonly batchStatements?: string[][];
}

export function createSqliteD1Database(
  database: DatabaseSync,
  trace?: SqliteD1Trace,
): D1Database {
  const statementSql = new WeakMap<object, string>();
  let batchQueue: Promise<unknown> = Promise.resolve();
  return {
    prepare(sql: string) {
      trace?.preparedSql.push(sql);
      assertD1PreparedSql(sql);
      const statement = database.prepare(sql);
      let bindings: SQLInputValue[] = [];
      const prepared = {
        bind(...values: SQLInputValue[]) {
          assertD1Bindings(values);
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
    batch(statements: D1PreparedStatement[]) {
      const runBatch = async () => {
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
      };
      const next = batchQueue.then(runBatch, runBatch);
      batchQueue = next.catch(() => {});
      return next;
    },
  } as D1Database;
}
