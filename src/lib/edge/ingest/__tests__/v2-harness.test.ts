import { describe, expect, it } from "vitest";

import { D1_MAX_COMPOUND_SELECT_TERMS } from "@/lib/db/__tests__/d1-limits";
import {
  D1_MAX_BOUND_PARAMETERS,
  D1_MAX_SQL_UTF8_BYTES,
  D1StatementBudgetError,
} from "@/lib/db/d1-budget";

import { D1Harness, DurableSqlHarness, EffectRecorder } from "./v2-harness";

function buildExactUtf8Sql(targetBytes: number, padChar: string): string {
  const prefix = "SELECT 1 AS ok /* ";
  const suffix = " */";
  const encoder = new TextEncoder();
  const overhead = encoder.encode(prefix + suffix).byteLength;
  const charBytes = encoder.encode(padChar).byteLength;
  const remaining = targetBytes - overhead;
  const repeatCount = Math.floor(remaining / charBytes);
  const tailSpaces = " ".repeat(remaining - repeatCount * charBytes);
  const sql = `${prefix}${padChar.repeat(repeatCount)}${tailSpaces}${suffix}`;
  expect(encoder.encode(sql).byteLength).toBe(targetBytes);
  return sql;
}

describe("LogDO Node harness", () => {
  it("persists SQLite and Alarm across an instance restart and finalizes cursor counts", async () => {
    const first = new DurableSqlHarness();
    try {
      first.sql
        .exec("CREATE TABLE log (seq INTEGER PRIMARY KEY, value TEXT)")
        .toArray();
      first.sql.exec("INSERT INTO log VALUES (?, ?)", 1, "one").toArray();
      await first.setAlarm(123);
      const next = first.restart();
      const cursor = next.sql.exec("SELECT value FROM log WHERE seq = ?", 1);
      expect(cursor.rowsRead).toBe(0);
      expect(cursor.toArray()).toEqual([{ value: "one" }]);
      expect(cursor.rowsRead).toBe(1);
      expect(next.counters.rowsRead).toBe(1);
      expect(await next.getAlarm()).toBe(123);
      expect(next.alarmWrites).toBe(1);
    } finally {
      first.close();
    }
  });

  it("rolls back a failed DO transaction", () => {
    const storage = new DurableSqlHarness();
    try {
      storage.sql.exec("CREATE TABLE log (seq INTEGER PRIMARY KEY)").toArray();
      expect(() =>
        storage.transactionSync(() => {
          storage.sql.exec("INSERT INTO log VALUES (1)").toArray();
          throw new Error("crash");
        }),
      ).toThrow("crash");
      expect(storage.sql.exec("SELECT * FROM log").toArray()).toEqual([]);
    } finally {
      storage.close();
    }
  });

  it("rolls back a failed D1 guard before business SQL", async () => {
    const d1 = new D1Harness();
    try {
      d1.db.exec(
        "CREATE TABLE receipt (seq INTEGER NOT NULL); INSERT INTO receipt VALUES (2)",
      );
      d1.db.exec("CREATE TABLE business (id INTEGER PRIMARY KEY)");
      const batch = [
        d1.prepare(
          "SELECT CASE WHEN EXISTS (SELECT 1 FROM receipt WHERE seq = 1) THEN 1 ELSE json('stream_cas_failed') END",
        ),
        d1.prepare("UPDATE receipt SET seq = 3"),
        d1.prepare("INSERT INTO business VALUES (1)"),
      ];
      await expect(d1.batch(batch)).rejects.toThrow();
      expect(d1.db.prepare("SELECT seq FROM receipt").get()).toEqual({
        seq: 2,
      });
      expect(d1.db.prepare("SELECT * FROM business").all()).toEqual([]);
    } finally {
      d1.close();
    }
  });

  it("can lose a D1 response after an atomic commit", async () => {
    const d1 = new D1Harness();
    try {
      d1.db.exec(
        "CREATE TABLE receipt (seq INTEGER NOT NULL); INSERT INTO receipt VALUES (0)",
      );
      d1.loseResponseAfterCommit = true;
      await expect(
        d1.batch([d1.prepare("UPDATE receipt SET seq = 1")]),
      ).rejects.toThrow("lost D1 response");
      expect(d1.db.prepare("SELECT seq FROM receipt").get()).toEqual({
        seq: 1,
      });
    } finally {
      d1.close();
    }
  });

  it("records AE and WebSocket effects separately", () => {
    const recorder = new EffectRecorder();
    recorder.recordAe({ fact: 1 });
    recorder.recordWebsocket({ type: "event" });
    expect(recorder.ae).toEqual([{ fact: 1 }]);
    expect(recorder.websocket).toEqual([{ type: "event" }]);
  });

  it("enforces D1 parameter, SQL byte, compound SELECT, and eager undefined limits", async () => {
    const d1 = new D1Harness();
    try {
      const placeholders100 = Array.from(
        { length: D1_MAX_BOUND_PARAMETERS },
        () => "?",
      ).join(" + ");
      const values100 = Array.from(
        { length: D1_MAX_BOUND_PARAMETERS },
        () => 1,
      );
      expect(
        await d1
          .prepare(`SELECT ${placeholders100} AS total`)
          .bind(...values100)
          .first<{ total: number }>(),
      ).toEqual({ total: D1_MAX_BOUND_PARAMETERS });

      const exactAsciiSql = buildExactUtf8Sql(D1_MAX_SQL_UTF8_BYTES, "a");
      expect(await d1.prepare(exactAsciiSql).first<{ ok: number }>()).toEqual({
        ok: 1,
      });

      const exactMultibyteSql = buildExactUtf8Sql(D1_MAX_SQL_UTF8_BYTES, "é");
      expect(
        await d1.prepare(exactMultibyteSql).first<{ ok: number }>(),
      ).toEqual({ ok: 1 });

      const fiveTerms = Array.from(
        { length: D1_MAX_COMPOUND_SELECT_TERMS },
        (_, i) => `SELECT ${i + 1} AS n`,
      ).join(" UNION ALL ");
      expect(
        (await d1.prepare(fiveTerms).all<{ n: number }>()).results,
      ).toHaveLength(D1_MAX_COMPOUND_SELECT_TERMS);

      const overSql = buildExactUtf8Sql(D1_MAX_SQL_UTF8_BYTES + 2, "é");
      expect(() => d1.prepare(overSql)).toThrowError(
        expect.objectContaining({
          code: "d1_statement_budget_exceeded",
          item: "sql_bytes",
          actual: D1_MAX_SQL_UTF8_BYTES + 2,
          limit: D1_MAX_SQL_UTF8_BYTES,
        }),
      );

      const sixTerms = Array.from(
        { length: D1_MAX_COMPOUND_SELECT_TERMS + 1 },
        (_, i) => `SELECT ${i + 1} AS n`,
      ).join(" UNION ALL ");
      expect(() => d1.prepare(sixTerms)).toThrow(
        "too many terms in compound SELECT: SQLITE_ERROR",
      );

      const secret = "sensitive-harness-value";
      const placeholders101 = Array.from(
        { length: D1_MAX_BOUND_PARAMETERS + 1 },
        () => "?",
      ).join(", ");
      const values101 = Array.from(
        { length: D1_MAX_BOUND_PARAMETERS + 1 },
        () => secret,
      );
      let paramError: unknown;
      try {
        d1.prepare(`SELECT ${placeholders101}`).bind(...values101);
      } catch (error) {
        paramError = error;
      }
      expect(paramError).toBeInstanceOf(D1StatementBudgetError);
      expect(paramError).toMatchObject({
        code: "d1_statement_budget_exceeded",
        item: "bindings",
        actual: D1_MAX_BOUND_PARAMETERS + 1,
        limit: D1_MAX_BOUND_PARAMETERS,
      });
      expect((paramError as Error).message).not.toContain(secret);

      let typeError: unknown;
      try {
        d1.prepare("SELECT ?, ? AS v").bind(
          secret,
          undefined as unknown as null,
        );
      } catch (error) {
        typeError = error;
      }
      expect(typeError).toBeInstanceOf(TypeError);
      expect((typeError as Error).message).toContain("D1_TYPE_ERROR");
      expect((typeError as Error).message).not.toContain(secret);
    } finally {
      d1.close();
    }
  });
});
