import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { preflightEvents } from "@/lib/edge/ingest/v2/event-preflight";

import {
  canRun,
  load,
  removeTemporaryDirectories,
  temporaryDirectory,
} from "./support";

const migrations = fileURLToPath(
  new URL("../../../migrations", import.meta.url),
);

describe.runIf(canRun)("readers of the database", () => {
  let readers: Record<string, any>;
  let db: DatabaseSync;

  beforeAll(async () => {
    readers = await load("readers.mjs");
    const file = path.join(temporaryDirectory(), "main.sqlite");
    const { migrate } = await load("migrate.mjs");
    await migrate({ file, migrations });
    db = new DatabaseSync(file, { readOnly: true });
  });
  afterAll(() => {
    db.close();
    removeTemporaryDirectories();
  });

  it("knows of every table whether it is a large one", () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map(({ name }) => String(name));
    // A table is missing? Add it to one of the lists in readers.mjs.
    expect([...readers.SHORT_TABLES, ...readers.LARGE_TABLES].sort()).toEqual(
      tables.sort(),
    );
  });

  it.each([
    ["SELECT pathname FROM visits WHERE visit_id = 'a'", true],
    [
      "SELECT pathname FROM visits WHERE visit_id IN (SELECT value FROM json_each('[]'))",
      true,
    ],
    ["SELECT 1 FROM events WHERE event_pk = 7", true],
    ["SELECT 1 FROM events WHERE site_pk = 1 AND event_id = 'a'", true],
    // Only a part of the key, and an index that is not unique.
    ["SELECT 1 FROM events WHERE site_pk = 1", false],
    [
      "SELECT 1 FROM events WHERE site_pk = 1 AND event_name_id = 2 AND occurred_at = 3",
      false,
    ],
    ["SELECT 1 FROM visits WHERE visit_id > 'a'", false],
    ["SELECT 1 FROM visits", false],
    // One row of a large table for each row of another.
    ["SELECT 1 FROM sites JOIN visits ON visit_id = sites.id", false],
  ])("finds rows by their key: %s", (sql, expected) => {
    expect(readers.findsRowsByKey(db, sql, [])).toBe(expected);
  });

  it("does not let collection wait for reports before it writes", async () => {
    const asked: [string, unknown[]][] = [];
    const statement = (sql: string, values: unknown[] = []) => ({
      bind: (...bound: unknown[]) => statement(sql, bound),
      all: async () => {
        asked.push([sql, values]);
        return { results: [] };
      },
    });
    const event = (systemId: number | null, data: object) => ({
      seq: 1,
      record: {
        eventId: `event${systemId}`,
        systemId,
        eventDataJson: JSON.stringify(data),
      },
    });
    await preflightEvents(
      createDatabaseRuntime({ prepare: statement } as unknown as D1Database),
      1,
      [
        event(null, {}),
        event(-1, { orderId: "o", currency: "EUR", value: 1 }),
        event(-2, { refundId: "r", orderId: "o", currency: "EUR", value: 1 }),
      ] as never,
    );
    expect(asked).toHaveLength(3);
    for (const [sql, values] of asked)
      expect(readers.findsRowsByKey(db, sql, values), sql).toBe(true);
  });

  it.each([
    ["version 2 with a limit", { "cpu.max": "150000 100000\n" }, 1.5],
    ["version 2 without one", { "cpu.max": "max 100000\n" }, Infinity],
    [
      "version 1 with a limit",
      {
        "cpu/cpu.cfs_quota_us": "50000\n",
        "cpu/cpu.cfs_period_us": "100000\n",
      },
      0.5,
    ],
    [
      "version 1 without one",
      { "cpu/cpu.cfs_quota_us": "-1\n", "cpu/cpu.cfs_period_us": "100000\n" },
      Infinity,
    ],
    ["neither", {}, Infinity],
  ])(
    "sees the processors of the container: %s",
    (_name, files: Record<string, string>, limit) => {
      const directory = temporaryDirectory();
      mkdirSync(path.join(directory, "cpu"));
      for (const [name, text] of Object.entries(files))
        writeFileSync(path.join(directory, name), text);
      expect(readers.processors(directory)).toBe(
        Math.min(os.availableParallelism(), limit),
      );
    },
  );
});
