import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { legacyCleanupStatements } from "../../src/lib/edge/events/legacy-cleanup";

export function loadMigrations(root = resolve(import.meta.dirname, "../..")) {
  const directory = join(root, "migrations");
  return readdirSync(directory)
    .filter((file) => file.endsWith(".sql"))
    .sort()
    .map((file) => ({
      file,
      sql: readFileSync(join(directory, file), "utf8").replaceAll("\r\n", "\n"),
    }));
}

/**
 * Replay the canonical migration history exactly once for all schema outputs,
 * followed by the post-deploy cleanups the running Worker performs once a
 * release is live. The result is the steady-state schema of a new install.
 */
export function createMigratedDatabase(root?: string): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  try {
    for (const migration of loadMigrations(root)) db.exec(migration.sql);
    for (const statement of legacyCleanupStatements()) db.exec(statement.sql);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
