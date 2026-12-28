// @vitest-environment node
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { unionSelects } from "@/lib/edge/analytics/providers/d1/internal/union-rows";

describe("unionSelects", () => {
  let database: DatabaseSync;
  beforeEach(() => {
    database = new DatabaseSync(":memory:");
  });
  afterEach(() => database.close());

  const values = async (sql: string) =>
    (
      await createSqliteD1Database(database)
        .prepare(sql)
        .all<{ value: number }>()
    ).results.map(({ value }) => value);

  it.each([1, 5, 6, 26, 131])(
    "keeps the rows of %i SELECTs within the limit of D1",
    async (count) => {
      const numbers = Array.from({ length: count }, (_, index) => index);
      const selects = numbers.map((value) => `SELECT ${value} AS value`);
      expect(await values(unionSelects(selects))).toEqual(numbers);
      expect(
        (await values(unionSelects([...selects, ...selects], "UNION"))).sort(
          (left, right) => left - right,
        ),
      ).toEqual(numbers);
    },
  );
});
