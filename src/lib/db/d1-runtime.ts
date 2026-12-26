import { assertD1StatementBudget } from "./d1-budget";
import type { DatabaseRuntime, DatabaseStatement } from "./types";

function prepare(database: D1Database, statement: DatabaseStatement) {
  assertD1StatementBudget(statement);
  const prepared = database.prepare(statement.sql);
  return statement.bindings === undefined
    ? prepared
    : prepared.bind(...statement.bindings);
}

export function createDatabaseRuntime(database: D1Database): DatabaseRuntime {
  return {
    all<T extends object>(statement: DatabaseStatement): Promise<D1Result<T>> {
      return prepare(database, statement).all<T>();
    },
    first<T>(
      statement: DatabaseStatement,
      columnName?: string,
    ): Promise<T | null> {
      const prepared = prepare(database, statement);
      return columnName === undefined
        ? prepared.first<T>()
        : prepared.first<T>(columnName);
    },
    run(statement: DatabaseStatement): Promise<D1Result> {
      return prepare(database, statement).run();
    },
    batch(
      statements: readonly DatabaseStatement[],
    ): Promise<readonly D1Result[]> {
      statements.forEach(assertD1StatementBudget);
      return database.batch(
        statements.map((statement) => {
          const prepared = () => prepare(database, statement);
          return statement.prepareIn?.(prepared) ?? prepared();
        }),
      );
    },
    exec(sql: string): Promise<D1ExecResult> {
      // D1 exec accepts multi-statement scripts; statement limits are checked
      // on the prepared-statement path and SQL is intentionally not split here.
      return database.exec(sql);
    },
  };
}
