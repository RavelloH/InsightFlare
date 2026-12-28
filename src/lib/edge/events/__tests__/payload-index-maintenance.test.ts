import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createDatabaseRuntime, type DatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { reconcilePayloadIndexOwnership } from "@/lib/edge/events/payload-index-lifecycle";
import { managePayloadIndexes } from "@/lib/edge/events/payload-index-maintenance";
import { runDatabaseMaintenance } from "@/lib/edge/scheduled-tasks/database-maintenance";

const DAY = 86_400_000;
const NOW = Date.now();
const FIXTURE_DAY = Math.floor(NOW / DAY);
const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function recentDemand(managed: boolean) {
  const day = {
    requests: 64,
    statements: 80,
    rowsRead: 160_000,
    costedStatements: 80,
    managedRequests: managed ? 64 : 0,
  };
  return JSON.stringify({ [FIXTURE_DAY - 2]: day, [FIXTURE_DAY - 1]: day });
}

function setup(
  options: { sizeProof?: boolean; interruptCreate?: boolean } = {},
) {
  const sqlite = createMigratedDatabase();
  databases.push(sqlite);
  sqlite.exec(`
    INSERT INTO site_identities(site_pk,site_id) VALUES(1,'one'),(2,'two');
    INSERT INTO event_names(id,site_pk,name) VALUES(11,1,'checkout'),(12,2,'checkout');
  `);
  const seed = sqlite.prepare(`
    WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM i WHERE n<256)
    INSERT INTO events(site_pk,event_name_id,event_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes)
    SELECT ?,?,cast(n AS TEXT),?-100000+n,?-100000+n,'server',
        json_object('plan', CASE WHEN n%3=1 THEN 'one' WHEN n%3=2 THEN 'two' ELSE 'three' END),2,30 FROM i
  `);
  const add = (site = 1, managed = true) => {
    const name = site + 10;
    seed.run(site, name, NOW, NOW);
    sqlite
      .prepare(
        `
      INSERT INTO event_payload_indexes(site_pk,event_name_id,path,value_type,
        first_observed_at,last_observed_at,observed_requests,observed_sql_rows_read,observation_buckets_json)
      VALUES(?,?,'/plan',1,?,?,128,320000,?)
    `,
      )
      .run(site, name, NOW - 2 * DAY, NOW - 100, recentDemand(managed));
  };

  const trace = { preparedSql: [] as string[], bindings: [] as never[][] };
  const binding = createSqliteD1Database(sqlite, trace);
  const underlying = createDatabaseRuntime(binding);
  // SQLite supplies real results and query plans. The adapter supplies fixed D1
  // metadata to exercise policy; Workerd and Cloud fixtures measure actual cost.
  const runtime: DatabaseRuntime = {
    ...underlying,
    async all<T extends object>(
      statement: Parameters<DatabaseRuntime["all"]>[0],
    ) {
      const result = await underlying.all<T>(statement);
      const rows =
        statement.tag === "events.payload_index.eval_baseline" ? 60_000 : 20;
      return {
        ...result,
        meta: {
          ...result.meta,
          rows_read: rows,
          ...(options.sizeProof === false ? {} : { size_after: 800_000 }),
        },
      };
    },
    async batch(statements) {
      if (
        options.interruptCreate &&
        statements.some(
          (statement) => statement.tag === "events.payload_index.create",
        )
      )
        throw new Error("fixture DDL interruption");
      const results = await underlying.batch(statements);
      return results.map((result, index) =>
        statements[index]?.tag === "events.payload_index.create"
          ? { ...result, meta: { ...result.meta, rows_written: 257 } }
          : result,
      );
    },
  };
  const registry = () =>
    sqlite
      .prepare(
        `
    SELECT site_pk AS site,status,physical_status AS physical,policy,physical_index_name AS name,
      observed_index_plan_uses AS matches,observed_build_rows_written AS writes
    FROM event_payload_indexes ORDER BY site_pk
  `,
      )
      .all();
  const indexes = () =>
    sqlite
      .prepare(
        `
    SELECT name FROM sqlite_schema WHERE type='index' AND name LIKE 'idx_evt_payload_v1_%'
      ORDER BY name
  `,
      )
      .all();
  return { add, binding, sqlite, runtime, registry, indexes, trace };
}

describe("scheduled payload index management", () => {
  it("creates and promotes only measured eligible demand, admits one DDL per day and honors pinning", async () => {
    const { add, sqlite, runtime, registry, indexes } = setup();
    add(1, false);
    expect(await managePayloadIndexes(runtime, NOW)).toBe("idle");
    expect(indexes()).toEqual([]);
    sqlite
      .prepare("UPDATE event_payload_indexes SET observation_buckets_json=?")
      .run(recentDemand(true));
    expect(await managePayloadIndexes(runtime, NOW)).toBe("created");
    expect(registry()).toMatchObject([
      { site: 1, status: "evaluating", physical: "ready", writes: 257 },
    ]);
    expect(await managePayloadIndexes(runtime, NOW)).toBe("effective");
    expect(registry()).toMatchObject([
      { site: 1, status: "effective", physical: "ready", matches: 2 },
    ]);
    add(2);
    expect(await managePayloadIndexes(runtime, NOW)).toBe("idle");
    expect(indexes()).toHaveLength(1);

    sqlite.exec(
      "UPDATE event_payload_indexes SET policy='pinned', last_observed_at=0 WHERE site_pk=1; DELETE FROM event_payload_indexes WHERE site_pk=2",
    );
    expect(await managePayloadIndexes(runtime, NOW + DAY)).toBe("idle");
    expect(indexes()).toHaveLength(1);
    sqlite.exec(
      "UPDATE event_payload_indexes SET policy='disabled', revision=revision+1",
    );
    expect(await managePayloadIndexes(runtime, NOW + DAY)).toBe("dropped");
    expect(registry()).toMatchObject([
      { site: 1, status: "deprecated", physical: "absent", name: null },
    ]);
    expect(indexes()).toEqual([]);
  });

  it("leaves DDL off when a scheduled task was not opted in", async () => {
    const { add, binding, trace, registry, indexes } = setup();
    add();
    const logger = {
      info: async () => undefined,
      warn: async () => undefined,
    };
    const result = await runDatabaseMaintenance({
      env: { DB: binding },
      logger,
      shouldStop: () => null,
    } as never);
    expect(result.status).toBe("success");
    expect(registry()).toMatchObject([
      { status: "candidate", physical: "absent" },
    ]);
    expect(indexes()).toEqual([]);
    expect(
      trace.preparedSql.every(
        (sql) => !sql.includes("smart_index_build_budget"),
      ),
    ).toBe(true);
  });

  it("keeps maintenance usable if every Smart Index phase cannot reach D1", async () => {
    const { binding, registry, add } = setup();
    add();
    const faults = [
      "DELETE FROM event_payload_indexes WHERE id IN",
      "config_key > coalesce((",
      "WITH owned AS MATERIALIZED",
    ];
    const warnings: string[] = [];
    const faultyBinding = {
      ...binding,
      prepare(sql: string) {
        if (faults.some((fragment) => sql.includes(fragment)))
          throw new Error("fixture D1 failure");
        return binding.prepare(sql);
      },
    };
    const result = await runDatabaseMaintenance({
      env: { DB: faultyBinding, INSIGHTFLARE_SMART_INDEX_MODE: "managed" },
      logger: {
        info: async () => undefined,
        warn: async (code: string) => {
          warnings.push(code);
        },
      },
      shouldStop: () => null,
    } as never);
    expect(result.status).toBe("success");
    expect(warnings).toEqual([
      "smart_index_cleanup_failed",
      "smart_index_reconcile_failed",
      "smart_index_maintenance_failed",
    ]);
    expect(registry()).toMatchObject([
      { status: "candidate", physical: "absent" },
    ]);
  });

  it("requires storage evidence and refuses an oversized payload before claiming DDL", async () => {
    const unmeasured = setup({ sizeProof: false });
    unmeasured.add();
    expect(await managePayloadIndexes(unmeasured.runtime, NOW)).toBe("idle");
    expect(unmeasured.indexes()).toEqual([]);
    const oversized = setup();
    oversized.add();
    oversized.sqlite.exec(
      "UPDATE events SET payload_bytes=4097 WHERE event_id='1'",
    );
    expect(await managePayloadIndexes(oversized.runtime, NOW)).toBe("idle");
    expect(oversized.registry()).toMatchObject([
      { status: "candidate", name: null },
    ]);
    expect(oversized.indexes()).toEqual([]);
  });

  it("recovers an interrupted create and releases the absent owner after cooldown", async () => {
    const { add, sqlite, runtime, registry, indexes } = setup({
      interruptCreate: true,
    });
    add();
    await expect(managePayloadIndexes(runtime, NOW)).rejects.toThrow(
      "fixture DDL interruption",
    );
    expect(registry()).toMatchObject([
      { status: "evaluating", physical: "creating" },
    ]);
    expect(indexes()).toEqual([]);
    const repairAt = NOW + 10 * 60 * 1000;
    expect(
      await reconcilePayloadIndexOwnership(runtime, repairAt),
    ).toMatchObject({ repaired: 1 });
    expect(registry()).toMatchObject([
      { physical: "absent", name: expect.any(String) },
    ]);
    sqlite.exec(
      "UPDATE event_payload_indexes SET observation_buckets_json='{}'",
    );
    expect(await managePayloadIndexes(runtime, repairAt + DAY)).toBe("idle");
    expect(registry()).toMatchObject([
      { status: "candidate", physical: "absent", name: null },
    ]);
    expect(
      sqlite
        .prepare(
          "SELECT config_key FROM configs WHERE config_key LIKE 'events.payload-index.owned.%'",
        )
        .all(),
    ).toEqual([]);
  });

  it("reclaims only the verified index when the owning project has been deleted", async () => {
    const { add, sqlite, runtime, indexes } = setup();
    add();
    expect(await managePayloadIndexes(runtime, NOW)).toBe("created");
    expect(indexes()).toHaveLength(1);
    sqlite.exec(`
      CREATE INDEX idx_unrelated_customer ON events(received_at);
      DELETE FROM event_payload_indexes WHERE site_pk=1;
      DELETE FROM events WHERE site_pk=1;
      DELETE FROM event_names WHERE site_pk=1;
      DELETE FROM site_identities WHERE site_pk=1;
    `);
    expect(await managePayloadIndexes(runtime, NOW + DAY)).toBe("dropped");
    expect(indexes()).toEqual([]);
    expect(
      sqlite
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name='idx_unrelated_customer'",
        )
        .get(),
    ).toEqual({
      name: "idx_unrelated_customer",
    });
  });
});
