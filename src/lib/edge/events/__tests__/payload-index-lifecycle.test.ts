import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  payloadIndexOwnership,
  reconcilePayloadIndexOwnership,
} from "@/lib/edge/events/payload-index-lifecycle";

const now = 10_000_000;
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

async function setup(claimedUntil = now - 1) {
  const sqlite = createMigratedDatabase();
  databases.push(sqlite);
  const db = createDatabaseRuntime(createSqliteD1Database(sqlite));
  sqlite.exec(`
    INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'one');
    INSERT INTO event_names(id, site_pk, name) VALUES (11, 1, 'checkout');
  `);
  const ownership = await payloadIndexOwnership(
    { sitePk: 1, eventNameId: 11, path: "/plan", valueType: 1 },
    claimedUntil,
  );
  sqlite
    .prepare(
      `INSERT INTO event_payload_indexes(site_pk, event_name_id, path,
    value_type, status, physical_status, physical_index_name, definition_hash,
    phase_changed_at)
    VALUES (1, 11, '/plan', 1, 'evaluating', 'creating', ?, ?, ?)`,
    )
    .run(ownership.name, ownership.hash, now - 500_000);
  sqlite
    .prepare("INSERT INTO configs(config_key, value_json) VALUES (?, ?)")
    .run(ownership.ownerKey, ownership.ownerJson);
  const registry = () =>
    sqlite
      .prepare(
        `SELECT status, physical_status, last_error_code, revision
    FROM event_payload_indexes`,
      )
      .get();
  const physical = () =>
    sqlite
      .prepare("SELECT sql FROM sqlite_schema WHERE name = ?")
      .get(ownership.name);
  return { sqlite, db, ownership, registry, physical };
}

describe("managed Smart Index ownership reconciliation", () => {
  it("recovers completed CREATE without promoting the logical evaluation", async () => {
    const { sqlite, db, ownership, registry } = await setup();
    sqlite.exec(ownership.sqliteSchemaSql);
    expect(await reconcilePayloadIndexOwnership(db, now)).toMatchObject({
      repaired: 1,
    });
    expect(registry()).toEqual({
      status: "evaluating",
      physical_status: "ready",
      last_error_code: null,
      revision: 1,
    });
    expect(
      await reconcilePayloadIndexOwnership(db, now + 500_000),
    ).toMatchObject({ repaired: 0 });
  });

  it("marks a missing formerly effective index as deprecated, retaining its owner", async () => {
    const { sqlite, db, ownership, registry } = await setup();
    sqlite.exec(
      "UPDATE event_payload_indexes SET status = 'effective', physical_status = 'ready'",
    );
    expect(await reconcilePayloadIndexOwnership(db, now)).toMatchObject({
      repaired: 1,
    });
    expect(registry()).toEqual({
      status: "deprecated",
      physical_status: "absent",
      last_error_code: "physical_missing",
      revision: 1,
    });
    expect(
      sqlite
        .prepare("SELECT value_json FROM configs WHERE config_key = ?")
        .get(ownership.ownerKey),
    ).toEqual({ value_json: ownership.ownerJson });
  });

  it("keeps ownership through project deletion and retires its record after physical removal", async () => {
    const { sqlite, db, ownership, physical } = await setup();
    sqlite.exec(ownership.sqliteSchemaSql);
    sqlite.exec(
      "DELETE FROM event_payload_indexes; DELETE FROM event_names WHERE id = 11; DELETE FROM site_identities WHERE site_pk = 1;",
    );
    expect(await reconcilePayloadIndexOwnership(db, now)).toMatchObject({
      orphaned: 1,
    });
    expect(physical()).toBeDefined();
    sqlite.exec("DROP INDEX " + ownership.name);
    expect(
      await reconcilePayloadIndexOwnership(db, now + 500_000),
    ).toMatchObject({ orphaned: 0 });
    expect(
      sqlite
        .prepare("SELECT 1 FROM configs WHERE config_key = ?")
        .get(ownership.ownerKey),
    ).toBeUndefined();
  });

  it("respects active leases and identifies a name collision without dropping it", async () => {
    const { sqlite, db, ownership, registry, physical } = await setup(
      now + 10_000,
    );
    sqlite.exec("CREATE INDEX " + ownership.name + " ON events(event_name_id)");
    expect(await reconcilePayloadIndexOwnership(db, now)).toEqual({
      repaired: 0,
      orphaned: 0,
      conflicts: 0,
    });
    expect(registry()).toMatchObject({
      physical_status: "creating",
      revision: 0,
    });
    expect(
      await reconcilePayloadIndexOwnership(db, now + 500_000),
    ).toMatchObject({ repaired: 1, conflicts: 1 });
    expect(registry()).toMatchObject({
      physical_status: "error",
      last_error_code: "definition_conflict",
      revision: 1,
    });
    expect(physical()).toMatchObject({
      sql: expect.stringContaining("ON events(event_name_id)"),
    });
  });

  it("rejects untrusted SQL fragments before generating a definition", async () => {
    await expect(
      payloadIndexOwnership(
        { sitePk: 1, eventNameId: 11, path: "/quote'--", valueType: 1 },
        now,
      ),
    ).rejects.toThrow();
    await expect(
      payloadIndexOwnership(
        { sitePk: 1, eventNameId: 0, path: "/plan", valueType: 2 },
        now,
      ),
    ).rejects.toThrow();
  });

  it("checkpoints across a bounded page of older invalid ownership entries", async () => {
    const { sqlite, db, ownership, registry } = await setup();
    sqlite.exec(ownership.sqliteSchemaSql);
    const add = sqlite.prepare(
      "INSERT INTO configs(config_key, value_json) VALUES (?, '{}')",
    );
    for (let index = 0; index < 4; index++)
      add.run("events.payload-index.owned.000" + index);
    expect(await reconcilePayloadIndexOwnership(db, now)).toEqual({
      repaired: 0,
      orphaned: 0,
      conflicts: 4,
    });
    expect(await reconcilePayloadIndexOwnership(db, now)).toMatchObject({
      repaired: 1,
    });
    expect(registry()).toMatchObject({ physical_status: "ready" });
  });
});
