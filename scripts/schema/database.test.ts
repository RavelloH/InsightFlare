import { describe, expect, it } from "vitest";

import { loadMigrations, validateMigrationSequence } from "./database";

function migration(number: number, name = "example") {
  return `${String(number).padStart(4, "0")}_${name}.sql`;
}

const history = Array.from({ length: 56 }, (_, index) => index + 1)
  .filter((number) => number !== 18 && number !== 52)
  .map((number) => migration(number));

describe("migration sequence", () => {
  it("accepts the current history and consecutive appended migrations", () => {
    expect(() => loadMigrations()).not.toThrow();
    expect(() =>
      validateMigrationSequence([...history, migration(57), migration(58)]),
    ).not.toThrow();
  });

  it("rejects a newly skipped number", () => {
    expect(() =>
      validateMigrationSequence([...history, migration(58)]),
    ).toThrow(/expected 0057, found 0058_example\.sql/);
  });

  it("rejects duplicate numbers from concurrent branches", () => {
    expect(() =>
      validateMigrationSequence([
        ...history,
        migration(57, "first"),
        migration(57, "second"),
      ]),
    ).toThrow(/expected 0058, found 0057_second\.sql/);
  });

  it.each([18, 52])("rejects backfilling historical gap %i", (number) => {
    expect(() =>
      validateMigrationSequence([...history, migration(number)]),
    ).toThrow(/backfills historical gap/);
  });

  it("rejects a missing migration inside the existing sequence", () => {
    expect(() =>
      validateMigrationSequence(
        history.filter((file) => file !== migration(51)),
      ),
    ).toThrow(/expected 0051, found 0053_example\.sql/);
  });

  it("rejects malformed filenames", () => {
    expect(() =>
      validateMigrationSequence([...history, "57_example.sql"]),
    ).toThrow(/Invalid migration filename/);
  });

  it("rejects an empty sequence", () => {
    expect(() => validateMigrationSequence([])).toThrow(/empty/);
  });
});
