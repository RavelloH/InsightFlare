import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createDatabaseRuntime, type DatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  payloadIndexOwnership,
  reconcilePayloadIndexOwnership,
} from "@/lib/edge/events/payload-index-lifecycle";
import {
  managePayloadIndexes,
  payloadIndexBuildLimits,
} from "@/lib/edge/events/payload-index-maintenance";
import { changeSmartIndexSiteAutomation } from "@/lib/edge/events/smart-index-diagnostics";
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
  options: {
    sizeProof?: boolean;
    interruptCreate?: boolean;
    beforeCreate?: (sqlite: DatabaseSync) => void;
    loseCreateReply?: boolean;
  } = {},
) {
  const sqlite = createMigratedDatabase();
  databases.push(sqlite);
  sqlite.exec(`
    INSERT INTO site_identities(site_pk,site_id) VALUES(1,'one'),(2,'two');
    INSERT INTO event_names(id,site_pk,name) VALUES(11,1,'checkout'),(12,2,'checkout');
    INSERT INTO configs(config_key,value_json) VALUES('events.payload-index.enabled','true');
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
      const creating = statements.some(
        (statement) => statement.tag === "events.payload_index.create",
      );
      if (creating) {
        if (options.interruptCreate)
          throw new Error("fixture DDL interruption");
        options.beforeCreate?.(sqlite);
      }
      const results = await underlying.batch(statements);
      if (creating && options.loseCreateReply)
        throw new Error("fixture lost committed DDL reply");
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

function projectIndex() {
  return payloadIndexOwnership(
    { sitePk: 1, eventNameId: 11, path: "/plan", valueType: 1 },
    NOW,
  );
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

  it("builds only demand that can repay the writes, unless pinned", async () => {
    const { add, sqlite, runtime, registry, indexes } = setup();
    add();
    const small = {
      requests: 8,
      statements: 8,
      rowsRead: 1_600,
      costedStatements: 8,
      managedRequests: 8,
    };
    sqlite
      .prepare("UPDATE event_payload_indexes SET observation_buckets_json=?")
      .run(
        JSON.stringify({ [FIXTURE_DAY - 2]: small, [FIXTURE_DAY - 1]: small }),
      );
    expect(await managePayloadIndexes(runtime, NOW)).toBe("idle");
    expect(indexes()).toEqual([]);
    expect(
      sqlite
        .prepare(
          "SELECT last_error_code AS code,cooldown_until AS until FROM event_payload_indexes",
        )
        .get(),
    ).toEqual({ code: "build_low_benefit", until: NOW + DAY });
    sqlite.exec("UPDATE event_payload_indexes SET policy='pinned'");
    expect(await managePayloadIndexes(runtime, NOW + DAY)).toBe("created");
    expect(registry()).toMatchObject([{ physical: "ready" }]);
  });

  it("waits a whole window before rebuilding a trial that failed", async () => {
    const { add, sqlite, runtime } = setup();
    add();
    expect(await managePayloadIndexes(runtime, NOW)).toBe("created");
    sqlite.exec(
      "UPDATE event_payload_indexes SET observation_buckets_json='{}'",
    );
    expect(await managePayloadIndexes(runtime, NOW + DAY)).toBe("dropped");
    expect(
      sqlite
        .prepare("SELECT cooldown_until AS until FROM event_payload_indexes")
        .get(),
    ).toEqual({ until: NOW + 15 * DAY });
  });

  it("is not starved by candidates without enough demand", async () => {
    const { add, sqlite, runtime } = setup();
    add();
    const idle = sqlite.prepare(`INSERT INTO event_payload_indexes(site_pk,
      event_name_id,path,value_type,last_observed_at,observed_sql_rows_read)
      VALUES(1,11,?,1,?,320000)`);
    for (let n = 0; n < 9; n += 1) idle.run(`/idle${n}`, NOW - 1);
    expect(await managePayloadIndexes(runtime, NOW)).toBe("created");
  });

  it("stops building for a site with automation off and keeps its used index", async () => {
    const { add, runtime, registry, indexes } = setup();
    add(1);
    expect(await changeSmartIndexSiteAutomation(runtime, "gone", false)).toBe(
      false,
    );
    expect(await changeSmartIndexSiteAutomation(runtime, "one", false)).toBe(
      true,
    );
    expect(await managePayloadIndexes(runtime, NOW)).toBe("idle");
    expect(indexes()).toEqual([]);
    await changeSmartIndexSiteAutomation(runtime, "one", true);
    expect(await managePayloadIndexes(runtime, NOW)).toBe("created");
    expect(await managePayloadIndexes(runtime, NOW)).toBe("effective");
    await changeSmartIndexSiteAutomation(runtime, "one", false);
    expect(await managePayloadIndexes(runtime, NOW + 8 * DAY)).toBe("idle");
    expect(registry()).toMatchObject([
      { status: "effective", physical: "ready" },
    ]);
    expect(indexes()).toHaveLength(1);
  });

  it("retires an unproven trial once site automation is off", async () => {
    const { add, runtime, indexes } = setup();
    add();
    expect(await managePayloadIndexes(runtime, NOW)).toBe("created");
    await changeSmartIndexSiteAutomation(runtime, "one", false);
    expect(await managePayloadIndexes(runtime, NOW + DAY)).toBe("dropped");
    expect(indexes()).toEqual([]);
  });

  it("does not build once the master switch was turned off mid-run", async () => {
    const { add, runtime, indexes } = setup({
      beforeCreate: (db) =>
        db.exec(
          "DELETE FROM configs WHERE config_key='events.payload-index.enabled'",
        ),
    });
    add();
    await expect(managePayloadIndexes(runtime, NOW)).rejects.toThrow();
    expect(indexes()).toEqual([]);
  });

  it("keeps a trial retryable when its DROP fails", async () => {
    const { add, sqlite, runtime, registry, indexes } = setup();
    add();
    expect(await managePayloadIndexes(runtime, NOW)).toBe("created");
    sqlite.exec(
      "UPDATE event_payload_indexes SET observation_buckets_json='{}'",
    );
    const failing: DatabaseRuntime = {
      ...runtime,
      batch: async () => {
        throw new Error("fixture DROP failure");
      },
    };
    await expect(managePayloadIndexes(failing, NOW + DAY)).rejects.toThrow(
      "fixture DROP failure",
    );
    expect(registry()).toMatchObject([
      { status: "evaluating", physical: "dropping" },
    ]);
    const later = NOW + 2 * DAY;
    await reconcilePayloadIndexOwnership(runtime, later);
    expect(await managePayloadIndexes(runtime, later)).toBe("dropped");
    expect(indexes()).toEqual([]);
  });

  it("allows larger builds only on a database past the Free size", () => {
    const free = {
      facts: 16_384,
      payloadBytes: 4 * 1024 * 1024,
      databaseBytes: 400_000_000,
    };
    expect(payloadIndexBuildLimits(800_000)).toEqual(free);
    expect(payloadIndexBuildLimits(524_288_000)).toEqual(free);
    expect(payloadIndexBuildLimits(524_288_001)).toEqual({
      facts: 65_536,
      payloadBytes: 16 * 1024 * 1024,
      databaseBytes: 9_000_000_000,
    });
  });

  it("leaves DDL off when a scheduled task was not opted in", async () => {
    const { add, binding, sqlite, trace, registry, indexes } = setup();
    add();
    sqlite.exec(
      "DELETE FROM configs WHERE config_key='events.payload-index.enabled'",
    );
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
        (sql) =>
          !sql.includes(
            "WHERE physical_status='ready' AND (status='evaluating'",
          ),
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
      env: { DB: faultyBinding },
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

  it("drops unpinned indexes once switched off and builds nothing", async () => {
    const { add, runtime, registry, indexes, sqlite } = setup();
    add();
    expect(await managePayloadIndexes(runtime, NOW)).toBe("created");
    const later = NOW + 2 * DAY;
    sqlite.exec("UPDATE event_payload_indexes SET policy='pinned'");
    expect(await managePayloadIndexes(runtime, later, undefined, false)).toBe(
      "idle",
    );
    expect(indexes()).toHaveLength(1);
    sqlite.exec("UPDATE event_payload_indexes SET policy='auto'");
    expect(await managePayloadIndexes(runtime, later, undefined, false)).toBe(
      "dropped",
    );
    expect(indexes()).toEqual([]);
    expect(
      await managePayloadIndexes(runtime, later + 2 * DAY, undefined, false),
    ).toBe("idle");
    expect(registry()).toMatchObject([{ physical: "absent" }]);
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

  it("admits a measured larger table and avoids candidate scans beyond the whole-table budget", async () => {
    const { add, sqlite, runtime, registry, trace } = setup();
    add();
    const fillForeign =
      sqlite.prepare(`WITH RECURSIVE seq(n) AS (SELECT ? UNION ALL SELECT n+1 FROM seq WHERE n<?)
      INSERT INTO events(site_pk,event_name_id,event_id,occurred_at,received_at,source,node_count,payload_bytes)
      SELECT 2,12,'foreign-'||n,1,1,'server',1,2 FROM seq`);
    fillForeign.run(1, 32_768);
    expect(await managePayloadIndexes(runtime, NOW)).toBe("created");
    expect(registry()).toMatchObject([
      { status: "evaluating", physical: "ready" },
    ]);
    const rejected = setup();
    rejected.add();
    rejected.sqlite
      .exec(`INSERT INTO events(event_pk,site_pk,event_name_id,event_id,occurred_at,received_at,source,node_count,payload_bytes)
      VALUES(1100000,2,12,'foreign',1,1,'server',1,2)`);
    expect(await managePayloadIndexes(rejected.runtime, NOW)).toBe("idle");
    expect(
      rejected.sqlite
        .prepare("SELECT last_error_code FROM event_payload_indexes")
        .get(),
    ).toEqual({ last_error_code: "build_scan_budget" });
    expect(
      rejected.trace.preparedSql.some((sql) =>
        sql.includes("CAST(properties_json AS BLOB)"),
      ),
    ).toBe(false);
    expect(
      trace.preparedSql.some((sql) =>
        sql.includes("CAST(properties_json AS BLOB)"),
      ),
    ).toBe(true);
  });

  it("checks the scoped payload budget again in the CREATE transaction", async () => {
    const { add, runtime, registry, indexes } = setup({
      beforeCreate: (db) =>
        db.exec("UPDATE events SET payload_bytes=4097 WHERE event_id='1'"),
    });
    add();
    await expect(managePayloadIndexes(runtime, NOW)).rejects.toThrow();
    expect(indexes()).toEqual([]);
    expect(registry()).toMatchObject([
      { status: "evaluating", physical: "creating" },
    ]);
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

  it("leaves a preexisting matching index unclaimed and untouched", async () => {
    const owner = await projectIndex();
    const { add, sqlite, runtime, registry, indexes } = setup();
    add();
    sqlite.exec(owner.sqliteSchemaSql);
    expect(await managePayloadIndexes(runtime, NOW)).toBe("idle");
    expect(registry()).toMatchObject([
      { status: "candidate", physical: "absent", name: null },
    ]);
    expect(
      sqlite
        .prepare("SELECT 1 FROM configs WHERE config_key=?")
        .get(owner.ownerKey),
    ).toBeUndefined();
    expect(
      await reconcilePayloadIndexOwnership(runtime, NOW + DAY),
    ).toMatchObject({ repaired: 0 });
    expect(indexes()).toEqual([{ name: owner.name }]);
  });

  it("never adopts or drops a matching index created after reservation", async () => {
    const owner = await projectIndex();
    const { add, sqlite, runtime, registry, indexes } = setup({
      beforeCreate: (db) => db.exec(owner.sqliteSchemaSql),
    });
    add();
    await expect(managePayloadIndexes(runtime, NOW)).rejects.toThrow();
    expect(
      sqlite
        .prepare(
          "SELECT json_extract(value_json,'$.proof') AS proof FROM configs WHERE config_key=?",
        )
        .get(owner.ownerKey),
    ).toEqual({ proof: "pending" });
    const repairAt = NOW + 10 * 60 * 1000;
    expect(
      await reconcilePayloadIndexOwnership(runtime, repairAt),
    ).toMatchObject({ repaired: 1, conflicts: 1 });
    expect(registry()).toMatchObject([
      { status: "evaluating", physical: "error" },
    ]);
    sqlite.exec(`
      DELETE FROM event_payload_indexes WHERE site_pk=1;
      DELETE FROM events WHERE site_pk=1;
      DELETE FROM event_names WHERE site_pk=1;
      DELETE FROM site_identities WHERE site_pk=1;
    `);
    expect(await managePayloadIndexes(runtime, repairAt + DAY)).toBe("idle");
    expect(indexes()).toEqual([{ name: owner.name }]);
  });

  it("reconciles a committed and proven CREATE after its D1 reply is lost", async () => {
    const owner = await projectIndex();
    const { add, sqlite, runtime, registry, indexes } = setup({
      loseCreateReply: true,
    });
    add();
    await expect(managePayloadIndexes(runtime, NOW)).rejects.toThrow(
      "fixture lost committed DDL reply",
    );
    expect(registry()).toMatchObject([
      { status: "evaluating", physical: "creating" },
    ]);
    expect(
      sqlite
        .prepare(
          "SELECT json_extract(value_json,'$.proof') AS proof FROM configs WHERE config_key=?",
        )
        .get(owner.ownerKey),
    ).toEqual({ proof: "owned" });
    expect(indexes()).toEqual([{ name: owner.name }]);
    expect(
      await reconcilePayloadIndexOwnership(runtime, NOW + 10 * 60 * 1000),
    ).toMatchObject({ repaired: 1, conflicts: 0 });
    expect(registry()).toMatchObject([
      { status: "evaluating", physical: "ready", writes: 0 },
    ]);
    expect(await managePayloadIndexes(runtime, NOW + 10 * 60 * 1000)).toBe(
      "effective",
    );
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
    `);
    // Site deletion keeps the identity row.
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
