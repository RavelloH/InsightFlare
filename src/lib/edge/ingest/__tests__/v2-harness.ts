import { DatabaseSync } from "node:sqlite";

import {
  assertD1Bindings,
  assertD1PreparedSql,
} from "@/lib/db/__tests__/d1-limits";

type Binding = string | number | null;
type Row = Record<string, unknown>;

export interface SqlCounters {
  statements: number;
  rowsRead: number;
  rowsWritten: number;
}

/** A fresh wrapper models a new DO instance while retaining its SQLite file. */
export class DurableSqlHarness {
  readonly db: DatabaseSync;
  readonly counters: SqlCounters = {
    statements: 0,
    rowsRead: 0,
    rowsWritten: 0,
  };
  alarmAt: number | null = null;
  alarmWrites = 0;

  constructor(db = new DatabaseSync(":memory:")) {
    this.db = db;
  }

  readonly sql = {
    exec: (query: string, ...bindings: Binding[]) => {
      this.counters.statements += 1;
      const statement = this.db.prepare(query);
      const isRead = statement.columns().length > 0;
      if (isRead) {
        // DO cursor counters become final only after consumption.
        const rows = statement.all(...bindings).map((row) => ({ ...row }));
        let consumed = false;
        return {
          toArray: () => {
            if (!consumed) {
              this.counters.rowsRead += rows.length;
              consumed = true;
            }
            return rows;
          },
          get rowsRead() {
            return consumed ? rows.length : 0;
          },
          get rowsWritten() {
            return 0;
          },
        };
      }
      const written = Number(statement.run(...bindings).changes);
      this.counters.rowsWritten += written;
      return {
        toArray: () => [],
        rowsRead: 0,
        rowsWritten: written,
      };
    },
  };

  transactionSync<T>(callback: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = callback();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }

  async setAlarm(at: number): Promise<void> {
    this.alarmAt = at;
    this.alarmWrites += 1;
  }

  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
    this.alarmWrites += 1;
  }

  async deleteAll(): Promise<void> {
    const previousForeignKeys = (
      this.db.prepare("PRAGMA foreign_keys").get() as
        { foreign_keys?: number } | undefined
    )?.foreign_keys;
    this.db.exec("PRAGMA foreign_keys = OFF");
    try {
      const objects = this.db
        .prepare(
          "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view', 'trigger') AND name NOT LIKE 'sqlite_%'",
        )
        .all() as Array<{ type: string; name: string }>;
      for (const { type, name } of objects) {
        const quoted = `"${name.replaceAll('"', '""')}"`;
        if (type === "trigger")
          this.db.exec(`DROP TRIGGER IF EXISTS ${quoted}`);
        else if (type === "view") this.db.exec(`DROP VIEW IF EXISTS ${quoted}`);
        else if (type === "table")
          this.db.exec(`DROP TABLE IF EXISTS ${quoted}`);
      }
    } finally {
      if (previousForeignKeys) this.db.exec("PRAGMA foreign_keys = ON");
    }
  }

  async sync(): Promise<void> {}

  restart(): DurableSqlHarness {
    const next = new DurableSqlHarness(this.db);
    next.alarmAt = this.alarmAt;
    next.alarmWrites = this.alarmWrites;
    return next;
  }

  close(): void {
    this.db.close();
  }
}

export class D1StatementHarness {
  private bindings: Binding[] = [];

  constructor(
    private readonly owner: D1Harness,
    readonly query: string,
  ) {
    assertD1PreparedSql(query);
  }

  bind(...bindings: Binding[]): this {
    assertD1Bindings(bindings);
    this.bindings = bindings;
    return this;
  }

  runSync(): { success: true; meta: { changes: number } } {
    const result = this.owner.db.prepare(this.query).run(...this.bindings);
    return { success: true, meta: { changes: Number(result.changes) } };
  }

  async run(): Promise<{ success: true; meta: { changes: number } }> {
    return this.runSync();
  }

  allSync<T extends Row>(): { results: T[]; success: true } {
    const results = this.owner.db
      .prepare(this.query)
      .all(...this.bindings)
      .map((row) => ({ ...row }) as T);
    return { results, success: true };
  }

  async all<T extends Row>(): Promise<{ results: T[]; success: true }> {
    return this.allSync<T>();
  }

  async first<T extends Row>(): Promise<T | null> {
    return this.allSync<T>().results[0] ?? null;
  }

  executeSync():
    | { success: true; meta: { changes: number } }
    | {
        success: true;
        results: Row[];
      } {
    return this.owner.db.prepare(this.query).columns().length > 0
      ? this.allSync<Row>()
      : this.runSync();
  }
}

/** D1 batch is atomic; a thrown guard rolls back every statement. */
export class D1Harness {
  constructor(readonly db = new DatabaseSync(":memory:")) {}
  batchCalls = 0;
  failBeforeBatch = false;
  loseResponseAfterCommit = false;
  beforeBatch: (() => void | Promise<void>) | null = null;

  prepare(query: string): D1StatementHarness {
    return new D1StatementHarness(this, query);
  }

  async batch(statements: D1StatementHarness[]): Promise<unknown[]> {
    this.batchCalls += 1;
    if (this.failBeforeBatch) throw new Error("injected D1 outage");
    await this.beforeBatch?.();
    this.db.exec("BEGIN IMMEDIATE");
    let result: unknown[];
    try {
      result = statements.map((statement) => statement.executeSync());
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (this.loseResponseAfterCommit) {
      this.loseResponseAfterCommit = false;
      throw new Error("injected lost D1 response");
    }
    return result;
  }

  close(): void {
    this.db.close();
  }
}

export class EffectRecorder {
  readonly ae: unknown[] = [];
  readonly websocket: unknown[] = [];

  recordAe(point: unknown): void {
    this.ae.push(point);
  }

  recordWebsocket(message: unknown): void {
    this.websocket.push(message);
  }
}
