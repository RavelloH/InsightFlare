import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  D1_MAX_BOUND_PARAMETERS,
  D1_MAX_SQL_UTF8_BYTES,
  D1StatementBudgetError,
} from "@/lib/db/d1-budget";

import { D1_MAX_COMPOUND_SELECT_TERMS } from "./d1-limits";
import { createSqliteD1Database } from "./sqlite-d1";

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

function buildCompoundSelect(terms: number, operator = "UNION ALL"): string {
  return Array.from({ length: terms }, (_, i) => `SELECT ${i + 1} AS n`).join(
    ` ${operator} `,
  );
}

describe("createSqliteD1Database D1 limit parity", () => {
  it("accepts exact boundary inputs for parameters, UTF-8 SQL bytes, and compound SELECT terms", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      const db = createSqliteD1Database(sqlite);

      const placeholders = Array.from(
        { length: D1_MAX_BOUND_PARAMETERS },
        () => "?",
      ).join(" + ");
      const values = Array.from({ length: D1_MAX_BOUND_PARAMETERS }, () => 1);
      const sumRow = await db
        .prepare(`SELECT ${placeholders} AS total`)
        .bind(...values)
        .first<{ total: number }>();
      expect(sumRow).toEqual({ total: D1_MAX_BOUND_PARAMETERS });

      const exactAsciiSql = buildExactUtf8Sql(D1_MAX_SQL_UTF8_BYTES, "a");
      expect(await db.prepare(exactAsciiSql).first<{ ok: number }>()).toEqual({
        ok: 1,
      });

      const exactMultibyteSql = buildExactUtf8Sql(D1_MAX_SQL_UTF8_BYTES, "é");
      expect(
        await db.prepare(exactMultibyteSql).first<{ ok: number }>(),
      ).toEqual({ ok: 1 });

      const compound = await db
        .prepare(buildCompoundSelect(D1_MAX_COMPOUND_SELECT_TERMS))
        .all<{ n: number }>();
      expect(compound.results).toHaveLength(D1_MAX_COMPOUND_SELECT_TERMS);
    } finally {
      sqlite.close();
    }
  });

  it("rejects SQL exceeding 100,000 UTF-8 bytes synchronously in prepare()", () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      const db = createSqliteD1Database(sqlite);

      const overAscii = buildExactUtf8Sql(D1_MAX_SQL_UTF8_BYTES + 1, "a");
      expect(() => db.prepare(overAscii)).toThrowError(D1StatementBudgetError);

      const overMultibyte = buildExactUtf8Sql(D1_MAX_SQL_UTF8_BYTES + 2, "é");
      expect(() => db.prepare(overMultibyte)).toThrowError(
        expect.objectContaining({
          code: "d1_statement_budget_exceeded",
          item: "sql_bytes",
          actual: D1_MAX_SQL_UTF8_BYTES + 2,
          limit: D1_MAX_SQL_UTF8_BYTES,
        }),
      );
    } finally {
      sqlite.close();
    }
  });

  it("rejects 6-term compound SELECT queries synchronously in prepare()", () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      const db = createSqliteD1Database(sqlite);

      for (const operator of ["UNION ALL", "UNION", "INTERSECT", "EXCEPT"]) {
        expect(() =>
          db.prepare(
            buildCompoundSelect(D1_MAX_COMPOUND_SELECT_TERMS + 1, operator),
          ),
        ).toThrow("too many terms in compound SELECT: SQLITE_ERROR");
      }
    } finally {
      sqlite.close();
    }
  });

  it("rejects 101 bound parameters synchronously in bind() without leaking values", () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      const db = createSqliteD1Database(sqlite);
      const secret = "sensitive-binding-value";
      const placeholders = Array.from(
        { length: D1_MAX_BOUND_PARAMETERS + 1 },
        () => "?",
      ).join(", ");
      const values = Array.from(
        { length: D1_MAX_BOUND_PARAMETERS + 1 },
        () => secret,
      );

      let caught: unknown;
      try {
        db.prepare(`SELECT ${placeholders}`).bind(...values);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(D1StatementBudgetError);
      expect(caught).toMatchObject({
        code: "d1_statement_budget_exceeded",
        item: "bindings",
        actual: D1_MAX_BOUND_PARAMETERS + 1,
        limit: D1_MAX_BOUND_PARAMETERS,
      });
      expect((caught as Error).message).not.toContain(secret);
    } finally {
      sqlite.close();
    }
  });

  it("rejects undefined bindings eagerly in bind() with a value-free D1_TYPE_ERROR", () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      const db = createSqliteD1Database(sqlite);
      const secret = "must-not-leak-in-type-error";
      const prepared = db.prepare("SELECT ?, ? AS v");

      let caught: unknown;
      try {
        prepared.bind(secret, undefined as unknown as null);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error).message).toContain("D1_TYPE_ERROR");
      expect((caught as Error).message).not.toContain(secret);
    } finally {
      sqlite.close();
    }
  });
});
