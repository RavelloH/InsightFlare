import { assertD1StatementBudget } from "./d1-budget";
import type {
  DatabaseReader,
  DatabaseRuntime,
  DatabaseStatement,
} from "./types";

/** An observed database also takes the tag of a statement, to name it in the
 * metrics. */
export const PREPARE_TAGGED = Symbol("insightflare.prepare-tagged");

type Readable = Pick<D1Database, "prepare" | "batch"> & {
  readonly [PREPARE_TAGGED]?: (
    sql: string,
    tag?: string,
  ) => D1PreparedStatement;
};

function prepare(database: Readable, statement: DatabaseStatement) {
  assertD1StatementBudget(statement);
  const prepared =
    database[PREPARE_TAGGED]?.(statement.sql, statement.tag) ??
    database.prepare(statement.sql);
  return statement.bindings === undefined
    ? prepared
    : prepared.bind(...statement.bindings);
}

export function createDatabaseReader(database: Readable): DatabaseReader {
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
  };
}

export function createDatabaseRuntime(database: D1Database): DatabaseRuntime {
  return {
    ...createDatabaseReader(database),
    run(statement: DatabaseStatement): Promise<D1Result> {
      return prepare(database, statement).run();
    },
    exec(sql: string): Promise<D1ExecResult> {
      // D1 exec accepts multi-statement scripts; statement limits are checked
      // on the prepared-statement path and SQL is intentionally not split here.
      return database.exec(sql);
    },
  };
}
