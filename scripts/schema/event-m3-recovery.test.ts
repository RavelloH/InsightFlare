import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { systemEventRegistry } from "@insightflare/sdk-core/registry";
import { afterEach, describe, expect, it } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { readEventCounts } from "@/lib/edge/events/aggregation/hybrid";
import { runAggregationStep } from "@/lib/edge/events/aggregation/pipeline";
import {
  EVENT_M3_MIGRATION,
  runLegacyEventCleanup,
} from "@/lib/edge/events/legacy-cleanup";
import {
  LEGACY_MIGRATION_COPY_CHUNKS,
  legacyMigrationCopyView,
} from "@/lib/edge/events/legacy-copy-sql";
import {
  LEGACY_EVENT_FENCE_TRIGGERS,
  legacyFenceStatements,
  legacyUnfenceSql,
  runLegacyCatchUp,
  runLegacyRepair,
} from "@/lib/edge/events/legacy-recovery";

import { createMigratedDatabase } from "./database";
import {
  legacyDatabase,
  m3Migration,
  writeLegacyEvent,
} from "./event-m3-fixtures";

const NOW = Date.parse("2026-12-13T00:00:00Z");
const HOUR = 3_600_000;
const dbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

/** Fenced database right after 0059, with two migrated legacy events. */
function upgraded(): DatabaseSync {
  const db = legacyDatabase();
  dbs.push(db);
  for (const [index, json] of ['{"a":1}', '{"b":[true,null]}'].entries())
    writeLegacyEvent(db, {
      sitePk: 1,
      siteId: "one",
      visitId: "v1",
      eventId: `before-${index}`,
      eventName: "signup",
      json,
      occurredAt: NOW - 10 * HOUR + index,
    });
  db.exec(m3Migration());
  db.exec(`
    CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);
    INSERT INTO d1_migrations(name) VALUES ('${EVENT_M3_MIGRATION}');
  `);
  return db;
}

/** One atomic D1 query: all statements commit or none. */
function atomic(db: DatabaseSync, sql: string): void {
  db.exec("BEGIN");
  try {
    db.exec(sql);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const tick = (db: DatabaseSync, now = NOW) =>
  runLegacyEventCleanup(createDatabaseRuntime(createSqliteD1Database(db)), now);

const fences = (db: DatabaseSync) =>
  (
    db
      .prepare(
        "SELECT count(*) AS c FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'event_m3_fence_%'",
      )
      .get() as { c: number }
  ).c;

const phase = (db: DatabaseSync) =>
  db.prepare("SELECT phase, recoveries FROM event_m3_upgrade_state").get() as {
    phase: string;
    recoveries: number;
  };

describe("Event M3 controlled recovery", () => {
  it("keeps the migration copy statements identical to the shared rebuild", () => {
    const migration = readFileSync(
      resolve(import.meta.dirname, "../../migrations", EVENT_M3_MIGRATION),
      "utf8",
    ).replaceAll("\r\n", "\n");
    expect(migration.split(legacyMigrationCopyView()).length - 1).toBe(1);
    expect(
      migration.split("SELECT * FROM event_m3_copy_batch;").length - 1,
    ).toBe(LEGACY_MIGRATION_COPY_CHUNKS);
    for (const statement of legacyFenceStatements())
      expect(migration).toContain(
        `${statement.replace("CREATE TRIGGER IF NOT EXISTS", "CREATE TRIGGER")};`,
      );
  });

  it("seeds every registered system event in the schema", () => {
    const db = createMigratedDatabase();
    dbs.push(db);
    const rows = db
      .prepare("SELECT id, name FROM event_names WHERE id < 0 ORDER BY id DESC")
      .all();
    expect(rows).toEqual(
      systemEventRegistry.definitions
        .map(({ id, name }) => ({ id, name }))
        .sort((a, b) => b.id - a.id),
    );
  });

  it("unfences, lets the old writer resume and catches up on the next M3 tick", async () => {
    const db = upgraded();
    expect(() =>
      writeLegacyEvent(db, {
        sitePk: 1,
        siteId: "one",
        visitId: "v1",
        eventId: "blocked",
        eventName: "signup",
        json: "{}",
        occurredAt: NOW,
      }),
    ).toThrow("event_m3_legacy_writer_fenced");

    atomic(db, legacyUnfenceSql());
    expect(fences(db)).toBe(0);
    expect(phase(db)).toEqual({ phase: "unfenced", recoveries: 1 });
    // Old Worker resumes: a new name, a nested payload, and one event that the
    // M3 Worker also replays from its WAL before the catch-up tick.
    writeLegacyEvent(db, {
      sitePk: 1,
      siteId: "one",
      visitId: "v1",
      eventId: "after-0",
      eventName: "checkout",
      json: '{"items":[{"sku":"a","qty":2}],"total":9.5}',
      occurredAt: NOW - 2 * HOUR,
    });
    writeLegacyEvent(db, {
      sitePk: 2,
      siteId: "two",
      visitId: "v2",
      eventId: "after-1",
      eventName: "signup",
      json: '{"plan":"pro"}',
      occurredAt: NOW - HOUR,
    });
    db.exec(`
      INSERT INTO event_hourly_aggregation_state(site_pk, aggregated_until_hour) VALUES (1, ${Math.floor(NOW / HOUR)});
      INSERT INTO event_names(site_pk, name) VALUES (2, 'signup');
      INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source, visit_id,
        properties_json, node_count, payload_bytes)
      VALUES (2, 'after-1', (SELECT id FROM event_names WHERE site_pk = 2 AND name = 'signup'),
        ${NOW - HOUR}, ${NOW}, 'browser', 'v2', '{"plan":"pro"}', 2, 14);
    `);

    expect(await tick(db)).toEqual({ status: "recovered", copied: 1 });
    expect(fences(db)).toBe(LEGACY_EVENT_FENCE_TRIGGERS.length);
    expect(phase(db)).toEqual({ phase: "fenced", recoveries: 1 });
    expect(
      db
        .prepare(
          `SELECT e.event_id, n.name, e.properties_json, e.source FROM events e
            JOIN event_names n ON n.id = e.event_name_id ORDER BY e.event_id`,
        )
        .all(),
    ).toEqual([
      {
        event_id: "after-0",
        name: "checkout",
        properties_json: '{"items":[{"sku":"a","qty":2}],"total":9.5}',
        source: "unknown",
      },
      {
        event_id: "after-1",
        name: "signup",
        properties_json: '{"plan":"pro"}',
        source: "browser",
      },
      {
        event_id: "before-0",
        name: "signup",
        properties_json: '{"a":1}',
        source: "unknown",
      },
      {
        event_id: "before-1",
        name: "signup",
        properties_json: '{"b":[true,null]}',
        source: "unknown",
      },
    ]);
    expect(
      db.prepare("SELECT site_pk, hour_bucket FROM event_dirty_hours").all(),
    ).toEqual([
      { site_pk: 1, hour_bucket: Math.floor((NOW - 2 * HOUR) / HOUR) },
    ]);
    // Fenced again; verify overlaps before beginning the cleanup window.
    expect(await tick(db, NOW + HOUR)).toEqual({
      status: "verifying",
      pending: false,
    });
    expect(await tick(db, NOW + 2 * HOUR)).toEqual({
      status: "waiting",
      reason: "runtime_observation_window",
      detail: 0,
    });
  });

  it("refuses to unfence once M3 has an independent fact, atomically", () => {
    const db = upgraded();
    db.exec(`
      INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
        session_id, properties_json, node_count, payload_bytes, user_id)
      VALUES (1, 'server-1', -1, ${NOW}, ${NOW}, 'server', NULL,
        '{"orderId":"o","amountMinor":1,"currency":"USD"}', 4, 46, NULL);
    `);
    expect(() => atomic(db, legacyUnfenceSql())).toThrow(
      "event_m3_unfence_refused_m3_only_facts",
    );
    expect(fences(db)).toBe(LEGACY_EVENT_FENCE_TRIGGERS.length);
    expect(phase(db)).toEqual({ phase: "fenced", recoveries: 0 });

    const named = upgraded();
    named.exec("INSERT INTO event_names(site_pk, name) VALUES (1, 'm3-only')");
    expect(() => atomic(named, legacyUnfenceSql())).toThrow(
      "event_m3_unfence_refused_m3_only_facts",
    );
  });

  it("refuses a second unfence and an unfence after the cleanup", async () => {
    const db = upgraded();
    atomic(db, legacyUnfenceSql());
    expect(() => atomic(db, legacyUnfenceSql())).toThrow(
      "event_m3_unfence_requires_fenced_phase",
    );
    const dropped = createMigratedDatabase();
    dbs.push(dropped);
    expect(() => atomic(dropped, legacyUnfenceSql())).toThrow(/no such table/);
  });

  it("repairs missing fenced facts in bounded batches and invalidates only affected hours", async () => {
    const db = upgraded();
    // Simulate a partial external recovery of a completed schema, not a
    // failure of the atomic 0059 itself.
    db.exec("DELETE FROM events");
    db.exec(`INSERT INTO event_hourly_aggregation_state(site_pk,aggregated_until_hour,claim_hour,claim_mode,claim_token,lease_expires_at,phase,step,checkpoint_json)
      VALUES (1,${Math.floor(NOW / HOUR)},${Math.floor(NOW / HOUR) - 10},'repair','claim',${NOW + HOUR},'publish',3,'{}')`);
    const runtime = createDatabaseRuntime(createSqliteD1Database(db));
    await expect(runLegacyRepair(runtime, 0)).rejects.toThrow(
      "Invalid legacy repair limit",
    );
    expect(await runLegacyRepair(runtime, 1)).toEqual({
      copied: 1,
      pending: true,
    });
    expect(
      db.prepare("SELECT repair_batch_json FROM event_m3_upgrade_state").get(),
    ).toEqual({ repair_batch_json: null });
    expect(db.prepare("SELECT count(*) AS c FROM events").get()).toEqual({
      c: 1,
    });
    expect(
      db
        .prepare(
          "SELECT fact_revision, step, phase FROM event_hourly_aggregation_state",
        )
        .get(),
    ).toEqual({ fact_revision: 1, step: 0, phase: "compute" });
    expect(
      db.prepare("SELECT site_pk,hour_bucket FROM event_dirty_hours").all(),
    ).toEqual([{ site_pk: 1, hour_bucket: Math.floor(NOW / HOUR) - 10 }]);
    expect(await runLegacyRepair(runtime, 1)).toEqual({
      copied: 1,
      pending: false,
    });
    expect(await runLegacyRepair(runtime, 1)).toEqual({
      copied: 0,
      pending: false,
    });
    expect(
      db.prepare("SELECT repair_batch_json FROM event_m3_upgrade_state").get(),
    ).toEqual({ repair_batch_json: null });
    expect(db.prepare("SELECT count(*) AS c FROM events").get()).toEqual({
      c: 2,
    });
    expect(db.prepare("SELECT count(*) AS c FROM custom_events").get()).toEqual(
      { c: 2 },
    );
    expect(fences(db)).toBe(12);
  });

  it("repairs fenced history automatically and then resumes the cleanup observation", async () => {
    const db = upgraded();
    db.exec("DELETE FROM events WHERE event_id='before-0'");
    expect(await tick(db)).toEqual({
      status: "repairing",
      copied: 1,
      pending: false,
    });
    expect(await tick(db, NOW + HOUR)).toEqual({
      status: "verifying",
      pending: false,
    });
    expect(await tick(db, NOW + 2 * HOUR)).toEqual({
      status: "waiting",
      reason: "runtime_observation_window",
      detail: 0,
    });
    expect(db.prepare("SELECT count(*) AS c FROM events").get()).toEqual({
      c: 2,
    });
    expect(fences(db)).toBe(12);
  });

  it("blocks cleanup on conflicting overlapping facts after repair", async () => {
    const db = upgraded();
    db.exec("DELETE FROM events WHERE event_id='before-0'");
    db.exec(
      "UPDATE events SET properties_json='{\x22b\x22:[false,null]}' WHERE event_id='before-1'",
    );
    expect(await tick(db)).toMatchObject({ status: "repairing", copied: 1 });
    expect(await tick(db, NOW + HOUR)).toEqual({
      status: "blocked",
      reason: "legacy_fact_conflict",
    });
    expect(await tick(db, NOW + 48 * HOUR)).toEqual({
      status: "blocked",
      reason: "legacy_fact_conflict",
    });
    expect(db.prepare("SELECT count(*) AS c FROM custom_events").get()).toEqual(
      { c: 2 },
    );
    expect(fences(db)).toBe(12);
  });

  it("accepts semantically equal reordered JSON and numeric representation", async () => {
    const db = upgraded();
    atomic(db, legacyUnfenceSql());
    writeLegacyEvent(db, {
      sitePk: 1,
      siteId: "one",
      visitId: "v1",
      eventId: "equivalent",
      eventName: "signup",
      json: '{"a":1,"b":"ok"}',
      occurredAt: NOW,
    });
    db.prepare(
      "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,properties_json,node_count,payload_bytes) VALUES(1,'equivalent',(SELECT id FROM event_names WHERE site_pk=1 AND name='signup'),?,?,'browser','v1',?,3,?)",
    ).run(NOW, NOW, '{"b":"ok","a":1.0}', 18);
    expect(await tick(db)).toEqual({ status: "recovered", copied: 0 });
    expect(await tick(db, NOW + HOUR)).toEqual({
      status: "verifying",
      pending: false,
    });
  });

  it("repairs earlier, claimed, and future hours while aggregation stays exact", async () => {
    const db = legacyDatabase();
    dbs.push(db);
    const base = NOW - 30 * HOUR;
    for (const [id, h] of [
      ["early", 0],
      ["present", 1],
      ["gap", 2],
      ["active", 3],
      ["active-late", 3],
      ["next", 4],
      ["future", 5],
    ] as const)
      writeLegacyEvent(db, {
        sitePk: 1,
        siteId: "one",
        visitId: "v1",
        eventId: id,
        eventName: "signup",
        json: '{"n":1}',
        occurredAt: base + h * HOUR,
      });
    db.exec(m3Migration());
    db.exec(`CREATE TABLE d1_migrations(name TEXT UNIQUE);
      INSERT INTO d1_migrations VALUES ('${EVENT_M3_MIGRATION}');
      DELETE FROM events WHERE event_id IN ('early','gap','active-late','future');`);
    const runtime = createDatabaseRuntime(createSqliteD1Database(db));
    const tokens = new Map<number, string>();
    const step = () =>
      runAggregationStep({ db: runtime, sitePk: 1, now: NOW, tokens });
    const state = () =>
      db
        .prepare(
          "SELECT aggregated_until_hour,claim_hour,fact_revision,phase FROM event_hourly_aggregation_state WHERE site_pk=1",
        )
        .get();
    const counts = async (n: number) => {
      const raw = db
        .prepare(
          "SELECT event_name_id,count(*) AS c FROM events GROUP BY event_name_id",
        )
        .all();
      const hybrid = await readEventCounts(runtime, {
        sitePk: 1,
        fromMs: base,
        toMs: base + 6 * HOUR,
      });
      expect([...hybrid]).toEqual(raw.map((x) => [x.event_name_id, x.c]));
      expect([...hybrid.values()].reduce((a, b) => a + b, 0)).toBe(n);
    };
    const hour = base / HOUR;
    for (let i = 0; i < 40 && state()?.claim_hour !== hour + 3; i++)
      await step();
    expect(state()?.claim_hour).toBe(hour + 3);
    await step();
    const revision = Number(state()?.fact_revision);
    await counts(3);
    expect(await runLegacyRepair(runtime, 2)).toEqual({
      copied: 2,
      pending: true,
    });
    await counts(5);
    expect(state()?.fact_revision).toBe(revision);
    expect(await runLegacyRepair(runtime, 2)).toEqual({
      copied: 2,
      pending: false,
    });
    expect(state()?.fact_revision).toBe(revision + 1);
    expect(state()?.phase).toBe("compute");
    await counts(7);
    for (let i = 0; i < 100; i++) {
      if (
        Number(state()?.aggregated_until_hour) >= hour + 5 &&
        db.prepare("SELECT count(*) AS c FROM event_dirty_hours").get()?.c === 0
      )
        break;
      await step();
    }
    await counts(7);
    expect(
      db
        .prepare(
          "SELECT hour_bucket,event_count FROM event_hourly_rollups ORDER BY hour_bucket",
        )
        .all(),
    ).toEqual(
      [0, 1, 2, 3, 4, 5].map((h) => ({
        hour_bucket: hour + h,
        event_count: h === 3 ? 2 : 1,
      })),
    );
    expect(
      db.prepare("SELECT count(*) AS c FROM event_dirty_hours").get(),
    ).toEqual({ c: 0 });
  });

  it("initializes from the earliest fact even if a repair races state creation", async () => {
    const db = upgraded();
    const base = NOW - 10 * HOUR;
    db.exec("DELETE FROM events WHERE event_id='before-0'");
    const runtime = createDatabaseRuntime(createSqliteD1Database(db));
    const original = runtime.run.bind(runtime);
    const racing = {
      ...runtime,
      run: async (statement: Parameters<typeof runtime.run>[0]) => {
        if (statement.tag === "events.aggregation.init") {
          // Simulate a newly received earlier fact before the state exists.
          db.prepare(
            "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes) VALUES(1,'earlier',(SELECT id FROM event_names WHERE site_pk=1 AND name='signup'),?,?,'server','{}',1,2)",
          ).run(base - HOUR, NOW);
        }
        return original(statement);
      },
    };
    expect(
      await runAggregationStep({
        db: racing,
        sitePk: 1,
        now: NOW,
        tokens: new Map(),
      }),
    ).toBe("initialized");
    expect(
      db
        .prepare(
          "SELECT aggregated_until_hour FROM event_hourly_aggregation_state",
        )
        .get(),
    ).toEqual({ aggregated_until_hour: base / HOUR - 2 });
  });

  it("rolls back a bounded repair if a legacy tree cannot be reconstructed", async () => {
    const db = upgraded();
    db.exec("DELETE FROM events");
    db.exec("DELETE FROM custom_event_json_values");
    const runtime = createDatabaseRuntime(createSqliteD1Database(db));
    await expect(runLegacyRepair(runtime, 1)).rejects.toThrow();
    expect(
      db
        .prepare(
          "SELECT repair_batch_json,verification_cursor FROM event_m3_upgrade_state",
        )
        .get(),
    ).toEqual({ repair_batch_json: null, verification_cursor: null });
    expect(db.prepare("SELECT count(*) AS c FROM events").get()).toEqual({
      c: 0,
    });
    expect(
      db.prepare("SELECT count(*) AS c FROM event_dirty_hours").get(),
    ).toEqual({ c: 0 });
    expect(fences(db)).toBe(12);
  });

  it("refuses an oversized recovery before attempting any copy or fence", async () => {
    const db = upgraded();
    atomic(db, legacyUnfenceSql());
    const runtime = createDatabaseRuntime(createSqliteD1Database(db));
    const pending = 200_001;
    const limited = {
      ...runtime,
      first: async <T>() => ({ pending }) as T,
      batch: async () => {
        throw new Error("unexpected recovery write");
      },
    };
    expect(await runLegacyCatchUp(limited, NOW)).toEqual({
      status: "blocked",
      reason: "catch_up_volume_exceeded",
      detail: pending,
    });
    expect(phase(db)).toEqual({ phase: "unfenced", recoveries: 1 });
    expect(fences(db)).toBe(0);
  });

  it("rolls the catch-up back and stays unfenced when a legacy tree is invalid", async () => {
    const db = upgraded();
    atomic(db, legacyUnfenceSql());
    writeLegacyEvent(db, {
      sitePk: 1,
      siteId: "one",
      visitId: "v1",
      eventId: "broken",
      eventName: "signup",
      json: '{"x":1}',
      occurredAt: NOW,
    });
    db.exec(
      "DELETE FROM custom_event_json_values WHERE event_pk = (SELECT event_pk FROM custom_events WHERE event_id = 'broken')",
    );
    await expect(tick(db)).rejects.toThrow();
    expect(phase(db)).toEqual({ phase: "unfenced", recoveries: 1 });
    expect(fences(db)).toBe(0);
    expect(
      db
        .prepare("SELECT count(*) AS c FROM events WHERE event_id = 'broken'")
        .get(),
    ).toEqual({ c: 0 });
  });
});
