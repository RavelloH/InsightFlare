import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { legacyCleanupStatements } from "../../src/lib/edge/events/legacy-cleanup";

// These numbers were skipped in main before sequence validation was introduced.
// They must remain unused: backfilling would change the migration execution order
// between fresh installations and existing databases.
const HISTORICAL_GAPS = new Set([18, 52]);

function formatNumber(number: number) {
  return String(number).padStart(4, "0");
}

/** Validate migration numbering, preserving the known historical gaps. */
export function validateMigrationSequence(files: readonly string[]): void {
  if (files.length === 0) {
    throw new Error("Migration sequence is empty; expected 0001.");
  }

  let expected = 1;
  for (const file of [...files].sort()) {
    const match = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(file);
    if (!match) {
      throw new Error(
        `Invalid migration filename: ${file}; expected NNNN_name.sql.`,
      );
    }

    const number = Number(match[1]);
    if (HISTORICAL_GAPS.has(number)) {
      throw new Error(
        `Migration ${file} backfills historical gap ${formatNumber(number)}; append it at the end of the migration history instead.`,
      );
    }

    while (HISTORICAL_GAPS.has(expected)) expected++;
    if (number !== expected) {
      throw new Error(
        `Invalid migration sequence: expected ${formatNumber(expected)}, found ${file}. Do not skip or reuse migration numbers; synchronize with main and renumber new migrations.`,
      );
    }
    expected++;
  }
}

export function loadMigrations(root = resolve(import.meta.dirname, "../..")) {
  const directory = join(root, "migrations");
  const files = readdirSync(directory)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  validateMigrationSequence(files);

  return files.map((file) => ({
    file,
    sql: readFileSync(join(directory, file), "utf8").replaceAll("\r\n", "\n"),
  }));
}

/** Replay the canonical migration history exactly once for all schema outputs. */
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

/** Initialize a fresh in-memory database directly from docs/schema.sql. */
export function createFreshSchemaDatabase(
  root = resolve(import.meta.dirname, "../.."),
): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(
      readFileSync(join(root, "docs", "schema.sql"), "utf8").replaceAll(
        "\r\n",
        "\n",
      ),
    );
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
