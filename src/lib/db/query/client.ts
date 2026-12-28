import { createDatabaseRuntime } from "@/lib/db/d1-runtime";
import type { CompiledMutation } from "@/lib/db/mutation/plan";
import type { DatabaseReader, DatabaseRuntime } from "@/lib/db/types";

import type { CompiledQuery } from "./compiled";

export interface DatabaseReadClient {
  all<Row extends object>(query: CompiledQuery<Row>): Promise<D1Result<Row>>;
  first<Row extends object>(query: CompiledQuery<Row>): Promise<Row | null>;
}

export interface DatabaseClient extends DatabaseReadClient {
  run(mutation: CompiledMutation): Promise<D1Result>;
  batch(mutations: readonly CompiledMutation[]): Promise<readonly D1Result[]>;
}

export function createDatabaseReadClient(
  reader: DatabaseReader,
): DatabaseReadClient {
  return {
    all<Row extends object>(query: CompiledQuery<Row>): Promise<D1Result<Row>> {
      return reader.all<Row>(query);
    },
    first<Row extends object>(query: CompiledQuery<Row>): Promise<Row | null> {
      return reader.first<Row>(query);
    },
  };
}

export function createDatabaseClient(runtime: DatabaseRuntime): DatabaseClient {
  return {
    ...createDatabaseReadClient(runtime),
    run(mutation: CompiledMutation): Promise<D1Result> {
      return runtime.run(mutation);
    },
    batch(
      mutations: readonly CompiledMutation[],
    ): Promise<readonly D1Result[]> {
      return runtime.batch(mutations);
    },
  };
}

export function createD1DatabaseClient(database: D1Database): DatabaseClient {
  return createDatabaseClient(createDatabaseRuntime(database));
}
