import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { backup, Database } from "node:sqlite";

/**
 * Applies the migrations that a database still lacks, with the bookkeeping of
 * `wrangler d1 migrations`, so that an exported D1 database can continue here.
 */
export async function migrate({
  file,
  migrations,
  backups,
  log = console.log,
}) {
  const db = new Database(file, { timeout: 5_000 });
  try {
    db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
    );
    const known = readdirSync(migrations)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    const applied = new Set(
      db
        .prepare("SELECT name FROM d1_migrations")
        .all()
        .map(({ name }) => name),
    );
    const newer = [...applied].filter((name) => !known.includes(name));
    if (newer.length > 0)
      throw new Error(
        `The database was used by a newer version (it has ${newer.at(-1)}). Start that version again, or restore a backup.`,
      );
    const missing = known.filter((name) => !applied.has(name));
    if (missing.length === 0) return 0;

    if (applied.size > 0) {
      mkdirSync(backups, { recursive: true });
      const copy = path.join(
        backups,
        `before-${path.basename(missing[0], ".sql")}-${Date.now()}.sqlite`,
      );
      await backup(db, copy);
      log(`[start] saved the database to ${copy} before the upgrade`);
    }
    const note = db.prepare("INSERT INTO d1_migrations(name) VALUES (?)");
    for (const name of missing) {
      const sql = readFileSync(path.join(migrations, name), "utf8");
      db.exec("BEGIN IMMEDIATE");
      try {
        // D1 runs migrations with foreign keys checked at the end.
        db.exec("PRAGMA defer_foreign_keys = ON");
        db.exec(sql);
        note.run(name);
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw new Error(`Migration ${name} failed: ${error.message}`, {
          cause: error,
        });
      }
    }
    return missing.length;
  } finally {
    db.close();
  }
}
