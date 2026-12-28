export type DatabaseBinding = Parameters<D1PreparedStatement["bind"]>[number];

/** Values that the typed SQL expression API accepts as SQLite parameters. */
export type SqlBinding =
  string | number | boolean | ArrayBuffer | ArrayBufferView | null;

export interface DatabaseStatement {
  readonly sql: string;
  readonly bindings?: readonly DatabaseBinding[];
  readonly tag?: string;
  /** Prepares the statement in a context, which gives it a name in the metrics
   * when several statements are sent together. */
  readonly prepareIn?: <T>(prepare: () => T) => T;
}

/** What is enough to read, and all that a D1 session offers. */
export interface DatabaseReader {
  all<T extends object = Record<string, unknown>>(
    statement: DatabaseStatement,
  ): Promise<D1Result<T>>;
  first<T = Record<string, unknown>>(
    statement: DatabaseStatement,
    columnName?: string,
  ): Promise<T | null>;
  batch(statements: readonly DatabaseStatement[]): Promise<readonly D1Result[]>;
}

export interface DatabaseRuntime extends DatabaseReader {
  run(statement: DatabaseStatement): Promise<D1Result>;
  exec(sql: string): Promise<D1ExecResult>;
}
