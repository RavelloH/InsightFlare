import { describe, expect, it } from "vitest";

import {
  assertD1StatementBudget,
  countExpandedD1Selects,
  D1_MAX_BOUND_PARAMETERS,
  D1_MAX_EXPANDED_SELECTS,
  D1_MAX_SQL_UTF8_BYTES,
  D1StatementBudgetError,
} from "@/lib/db/d1-budget";

describe("D1 statement budget", () => {
  it("accepts the exact SQL byte and bound-parameter limits", () => {
    expect(() =>
      assertD1StatementBudget({
        sql: "x".repeat(D1_MAX_SQL_UTF8_BYTES),
        bindings: Array.from({ length: D1_MAX_BOUND_PARAMETERS }, () => null),
      }),
    ).not.toThrow();
  });

  it("counts SQL as UTF-8 bytes and rejects the first byte above the limit", () => {
    expect(() =>
      assertD1StatementBudget({
        sql: "x".repeat(D1_MAX_SQL_UTF8_BYTES + 1),
      }),
    ).toThrowError(
      expect.objectContaining({
        item: "sql_bytes",
        actual: D1_MAX_SQL_UTF8_BYTES + 1,
        limit: D1_MAX_SQL_UTF8_BYTES,
      }),
    );

    const exactMultibyteSql = "é".repeat(D1_MAX_SQL_UTF8_BYTES / 2);
    expect(new TextEncoder().encode(exactMultibyteSql).byteLength).toBe(
      D1_MAX_SQL_UTF8_BYTES,
    );
    expect(() =>
      assertD1StatementBudget({ sql: exactMultibyteSql }),
    ).not.toThrow();

    const tooLongSql = `${exactMultibyteSql}é`;
    try {
      assertD1StatementBudget({ sql: tooLongSql, tag: "safe.tag" });
      throw new Error("expected SQL byte budget error");
    } catch (error) {
      expect(error).toBeInstanceOf(D1StatementBudgetError);
      expect(error).toMatchObject({
        code: "d1_statement_budget_exceeded",
        item: "sql_bytes",
        actual: D1_MAX_SQL_UTF8_BYTES + 2,
        limit: D1_MAX_SQL_UTF8_BYTES,
        tag: "safe.tag",
      });
    }
  });

  it("rejects the 101st binding without exposing values", () => {
    const secret = "binding-value-must-not-appear";
    try {
      assertD1StatementBudget({
        sql: "SELECT ?",
        bindings: Array.from(
          { length: D1_MAX_BOUND_PARAMETERS + 1 },
          () => secret,
        ),
      });
      throw new Error("expected binding budget error");
    } catch (error) {
      expect(error).toBeInstanceOf(D1StatementBudgetError);
      expect(error).toMatchObject({
        code: "d1_statement_budget_exceeded",
        item: "bindings",
        actual: D1_MAX_BOUND_PARAMETERS + 1,
        limit: D1_MAX_BOUND_PARAMETERS,
      });
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it("counts CTE-expanded SELECT clauses while ignoring comments, strings, and quoted identifiers", () => {
    expect(
      countExpandedD1Selects(
        `-- SELECT ignored
         /* SELECT also ignored */
         SELECT 'SELECT FROM "_d1_shared_0"' AS "SELECT" FROM "visits"`,
      ),
    ).toBe(1);

    const cteChain = `
      WITH
        "_d1_shared_0" AS (SELECT 1 FROM "visits"),
        "_d1_shared_1" AS (
          SELECT * FROM "_d1_shared_0"
          UNION ALL
          SELECT * FROM "_d1_shared_0"
        )
      SELECT * FROM "_d1_shared_1"
      UNION ALL
      SELECT * FROM "_d1_shared_1"
    `;
    // _d1_shared_0 = 1
    // _d1_shared_1 = 2 + 2 * 1 = 4
    // main = 2 + 2 * 4 = 10
    expect(countExpandedD1Selects(cteChain)).toBe(10);

    // Nested WITH inside a subquery (as emitted by insertFromQuery)
    const nestedWith = `
      INSERT INTO "t" ("a")
      SELECT "q0"."a" FROM (
        WITH "_d1_shared_0" AS (SELECT 1 AS "a")
        SELECT "q1"."a" FROM "_d1_shared_0" AS "q1"
        UNION ALL
        SELECT "q2"."a" FROM "_d1_shared_0" AS "q2"
      ) AS "q0"
    `;
    // outer SELECT (1) + inner main SELECTs (2) + 2 refs to _d1_shared_0 (2) = 5
    expect(countExpandedD1Selects(nestedWith)).toBe(5);

    // Materialized CTE is counted once regardless of reference count
    const materialized = `
      WITH "m" AS MATERIALIZED (SELECT 1 UNION ALL SELECT 2)
      SELECT * FROM "m" JOIN "m" ON 1=1
    `;
    expect(countExpandedD1Selects(materialized)).toBe(3);

    // WITH RECURSIVE, column list, NOT MATERIALIZED, backtick/bracket identifiers, unreferenced CTE, and semicolons
    const extraForms = `
      WITH RECURSIVE
        \`c_backtick\` (x) AS NOT MATERIALIZED (SELECT 1),
        [c_bracket] AS (SELECT 2),
        "unused_cte" AS (SELECT 3)
      SELECT * FROM \`c_backtick\` JOIN [c_bracket] ON 1=1;
      SELECT 4
    `;
    // main SELECTs (2) + c_backtick (1) + c_bracket (1) = 4 (SQLite does not expand unreferenced CTEs)
    expect(countExpandedD1Selects(extraForms)).toBe(4);

    // Unreferenced exponential CTEs do not expand in SQLite and must not trip the budget
    const unreferencedExponential = `
      WITH
        "u0" AS (SELECT 1 AS "a"),
        "u1" AS (SELECT * FROM "u0" UNION ALL SELECT * FROM "u0"),
        "u2" AS (SELECT * FROM "u1" UNION ALL SELECT * FROM "u1"),
        "u3" AS (SELECT * FROM "u2" UNION ALL SELECT * FROM "u2"),
        "u4" AS (SELECT * FROM "u3" UNION ALL SELECT * FROM "u3"),
        "u5" AS (SELECT * FROM "u4" UNION ALL SELECT * FROM "u4"),
        "u6" AS (SELECT * FROM "u5" UNION ALL SELECT * FROM "u5"),
        "u7" AS (SELECT * FROM "u6" UNION ALL SELECT * FROM "u6"),
        "u8" AS (SELECT * FROM "u7" UNION ALL SELECT * FROM "u7"),
        "u9" AS (SELECT * FROM "u8" UNION ALL SELECT * FROM "u8")
      SELECT 1
    `;
    expect(countExpandedD1Selects(unreferencedExponential)).toBe(1);
    expect(() =>
      assertD1StatementBudget({ sql: unreferencedExponential }),
    ).not.toThrow();

    // Unreachable MATERIALIZED CTE referenced only by an unused CTE must not be counted
    const materializedOnlyFromUnused = `
      WITH
        "m" AS MATERIALIZED (SELECT 1 UNION ALL SELECT 2),
        "unused" AS (SELECT * FROM "m")
      SELECT 1
    `;
    const materializedWithoutUnused = `
      WITH "m" AS MATERIALIZED (SELECT 1 UNION ALL SELECT 2)
      SELECT 1
    `;
    expect(countExpandedD1Selects(materializedOnlyFromUnused)).toBe(1);
    expect(countExpandedD1Selects(materializedWithoutUnused)).toBe(1);

    // Transitive unreachable MATERIALIZED chain
    const transitiveUnreachableMaterialized = `
      WITH
        "m0" AS MATERIALIZED (SELECT 1 UNION ALL SELECT 2),
        "m1" AS MATERIALIZED (SELECT * FROM "m0"),
        "unused" AS (SELECT * FROM "m1")
      SELECT 1
    `;
    expect(countExpandedD1Selects(transitiveUnreachableMaterialized)).toBe(1);

    // Short constant-root query with unreachable exponential + materialized CTE chain must not be falsely rejected
    const unreachableHighCostChain = `
      WITH
        c0 AS (SELECT 1 UNION ALL SELECT 2),
        c1 AS (SELECT * FROM c0 UNION ALL SELECT * FROM c0),
        c2 AS (SELECT * FROM c1 UNION ALL SELECT * FROM c1),
        c3 AS (SELECT * FROM c2 UNION ALL SELECT * FROM c2),
        c4 AS (SELECT * FROM c3 UNION ALL SELECT * FROM c3),
        c5 AS (SELECT * FROM c4 UNION ALL SELECT * FROM c4),
        c6 AS (SELECT * FROM c5 UNION ALL SELECT * FROM c5),
        c7 AS (SELECT * FROM c6 UNION ALL SELECT * FROM c6),
        c8 AS (SELECT * FROM c7 UNION ALL SELECT * FROM c7),
        m AS MATERIALIZED (SELECT * FROM c8),
        unused AS (SELECT * FROM m)
      SELECT 1
    `;
    expect(
      new TextEncoder().encode(unreachableHighCostChain).byteLength,
    ).toBeLessThan(800);
    expect(countExpandedD1Selects(unreachableHighCostChain)).toBe(1);
    expect(() =>
      assertD1StatementBudget({ sql: unreachableHighCostChain }),
    ).not.toThrow();

    // Reachable MATERIALIZED CTE referenced multiple times via non-materialized CTEs is counted once,
    // while the non-materialized wrapper still expands per reference
    const reachableMaterializedViaNonMaterialized = `
      WITH
        "m" AS MATERIALIZED (SELECT 1 UNION ALL SELECT 2),
        "used" AS (SELECT * FROM "m")
      SELECT * FROM "used" JOIN "used" ON 1=1
    `;
    // root (1) + 2 * used (2) + m once (2) = 5
    expect(
      countExpandedD1Selects(reachableMaterializedViaNonMaterialized),
    ).toBe(5);

    // Transitive reachable MATERIALIZED chain counts each materialized body once
    const transitiveReachableMaterialized = `
      WITH
        "m0" AS MATERIALIZED (SELECT 1 UNION ALL SELECT 2),
        "m1" AS MATERIALIZED (SELECT * FROM "m0")
      SELECT * FROM "m1" JOIN "m1" ON 1=1
    `;
    // root (1) + m1 once (1) + m0 once (2) = 4
    expect(countExpandedD1Selects(transitiveReachableMaterialized)).toBe(4);

    // Reachable MATERIALIZED CTE via nested subquery inside non-materialized CTE
    const reachableMaterializedViaSubquery = `
      WITH
        "m" AS MATERIALIZED (SELECT 1 UNION ALL SELECT 2),
        "used" AS (SELECT * FROM (SELECT * FROM "m"))
      SELECT * FROM "used" JOIN "used" ON 1=1
    `;
    // root (1) + 2 * used (4) + m once (2) = 7
    expect(countExpandedD1Selects(reachableMaterializedViaSubquery)).toBe(7);

    // Semicolon flushes per-statement materialized reachability cleanly
    const multiStatementMaterialized = `
      WITH "m" AS MATERIALIZED (SELECT 1 UNION ALL SELECT 2)
      SELECT * FROM "m";
      WITH "m" AS MATERIALIZED (SELECT 1 UNION ALL SELECT 2), "u" AS (SELECT * FROM "m")
      SELECT 1
    `;
    // statement 1: 1 + 2 = 3; statement 2: 1; total = 4
    expect(countExpandedD1Selects(multiStatementMaterialized)).toBe(4);
  });

  it("enforces D1_MAX_EXPANDED_SELECTS with a value-free error message", () => {
    const buildDoublingCtes = (levels: number) => {
      const defs = ['"c0" AS (SELECT 1 AS "v")'];
      for (let i = 1; i <= levels; i++) {
        defs.push(
          `"c${i}" AS (SELECT * FROM "c${i - 1}" UNION ALL SELECT * FROM "c${i - 1}")`,
        );
      }
      return `WITH ${defs.join(", ")} SELECT * FROM "c${levels}"`;
    };

    // Exact boundary: 1 + 799 UNION ALL branches = 800 SELECTs
    const exactLimitSql = Array.from(
      { length: D1_MAX_EXPANDED_SELECTS },
      () => "SELECT 1",
    ).join(" UNION ALL ");
    expect(countExpandedD1Selects(exactLimitSql)).toBe(D1_MAX_EXPANDED_SELECTS);
    expect(() => assertD1StatementBudget({ sql: exactLimitSql })).not.toThrow();

    // One over the limit
    const overLimitSql = `${exactLimitSql} UNION ALL SELECT 1`;
    expect(countExpandedD1Selects(overLimitSql)).toBe(
      D1_MAX_EXPANDED_SELECTS + 1,
    );
    const secret = "secret-binding-must-not-leak";
    try {
      assertD1StatementBudget({
        sql: overLimitSql,
        bindings: [secret],
        tag: "expanded.selects.limit",
      });
      throw new Error("expected expanded_selects budget error");
    } catch (error) {
      expect(error).toBeInstanceOf(D1StatementBudgetError);
      expect(error).toMatchObject({
        code: "d1_statement_budget_exceeded",
        item: "expanded_selects",
        actual: D1_MAX_EXPANDED_SELECTS + 1,
        limit: D1_MAX_EXPANDED_SELECTS,
        tag: "expanded.selects.limit",
      });
      expect((error as Error).message).not.toContain(secret);
      expect((error as Error).message).toContain(
        String(D1_MAX_EXPANDED_SELECTS),
      );
    }

    // Exponential CTE expansion stays tiny in UTF-8 bytes but trips expanded_selects
    const exponentialCteSql = buildDoublingCtes(10);
    expect(new TextEncoder().encode(exponentialCteSql).byteLength).toBeLessThan(
      D1_MAX_SQL_UTF8_BYTES,
    );
    expect(countExpandedD1Selects(exponentialCteSql)).toBeGreaterThan(
      D1_MAX_EXPANDED_SELECTS,
    );
    expect(() =>
      assertD1StatementBudget({ sql: exponentialCteSql }),
    ).toThrowError(
      expect.objectContaining({
        code: "d1_statement_budget_exceeded",
        item: "expanded_selects",
        limit: D1_MAX_EXPANDED_SELECTS,
      }),
    );
  });
});
