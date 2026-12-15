import type { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import {
  createDatabaseRuntime,
  type DatabaseRuntime,
  type DatabaseStatement,
} from "@/lib/db";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  addEvent,
  AGGREGATION_LIMITS,
  catalogCandidates,
  emptyCheckpoint,
  parseCheckpoint,
  pointerSegment,
  serializeCheckpoint,
} from "@/lib/edge/events/aggregation/accumulator";
import { readEventCounts } from "@/lib/edge/events/aggregation/hybrid";
import {
  HOUR_MS,
  LEASE_MS,
  runAggregationStep,
} from "@/lib/edge/events/aggregation/pipeline";
import {
  runEventAggregation,
  runEventAggregationTask,
} from "@/lib/edge/events/aggregation/task";
import { M3EventWriter } from "@/lib/edge/ingest/v2/writers/event-writer";
import { SCHEDULED_TASKS } from "@/lib/edge/scheduled-tasks/registry";

import { createMigratedDatabase } from "./database";

const H = HOUR_MS;
const dbs: DatabaseSync[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function setup(sites = [1]) {
  const db = createMigratedDatabase();
  dbs.push(db);
  db.exec("PRAGMA foreign_keys = ON");
  for (const site of sites)
    db.prepare(
      "INSERT INTO site_identities(site_pk, site_id) VALUES (?, ?)",
    ).run(site, `site-${site}`);
  const names = new Map<string, number>();
  const nameId = (site: number, name: string) => {
    const key = `${site}:${name}`;
    let id = names.get(key);
    if (id === undefined) {
      id = Number(
        db
          .prepare("INSERT INTO event_names(site_pk, name) VALUES (?, ?)")
          .run(site, name).lastInsertRowid,
      );
      names.set(key, id);
    }
    return id;
  };
  let seq = 0;
  const insert = (
    site: number,
    name: string,
    at: number,
    props: unknown = {},
    meta: { nodes?: number; bytes?: number } = {},
  ) => {
    seq += 1;
    const json = JSON.stringify(props);
    db.prepare(
      `INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, source,
        properties_json, node_count, payload_bytes) VALUES (?,?,?,?,?,'server',?,?,?)`,
    ).run(
      site,
      `e${seq}`,
      nameId(site, name),
      at,
      at,
      json,
      meta.nodes ?? 1,
      meta.bytes ?? json.length,
    );
  };
  const runtime = createDatabaseRuntime(createSqliteD1Database(db));
  const state = (site = 1) =>
    db
      .prepare("SELECT * FROM event_hourly_aggregation_state WHERE site_pk = ?")
      .get(site) as Record<string, unknown> | undefined;
  const rollups = (site = 1) =>
    db
      .prepare(
        "SELECT event_name_id, hour_bucket, event_count, field_stats_json, field_stats_complete, numeric_stats_json FROM event_hourly_rollups WHERE site_pk = ? ORDER BY hour_bucket, event_name_id",
      )
      .all(site) as Array<Record<string, unknown>>;
  return { db, runtime, insert, nameId, state, rollups };
}

async function drain(runtime: DatabaseRuntime, now: number, rounds = 20) {
  const totals = { steps: 0, published: 0 };
  for (let i = 0; i < rounds; i += 1) {
    // Test-only multi-step drain simulates repeated bounded RPCs without waiting.
    const summary = await runEventAggregation({
      db: runtime,
      now,
      limits: { steps: 48 },
    });
    totals.steps += summary.steps;
    totals.published += summary.published;
    if (summary.steps === 0) break;
  }
  return totals;
}

const NOW = 30 * H + 1; // hours <= 17 are closed with the 12h lag.

async function rawCounts(db: DatabaseSync, from: number, to: number) {
  return new Map(
    (
      db
        .prepare(
          "SELECT event_name_id AS n, count(*) AS c FROM events WHERE site_pk = 1 AND occurred_at >= ? AND occurred_at < ? GROUP BY n",
        )
        .all(from, to) as Array<{ n: number; c: number }>
    ).map((row) => [row.n, row.c]),
  );
}

describe("Event hourly aggregation", () => {
  it("advances, skips empty hours and publishes exact rollups", async () => {
    const { runtime, insert, nameId, state, rollups } = setup();
    insert(1, "buy", 10 * H + 5, {
      price: 9007199254740991,
      tags: ["a", "b"],
      user: { id: "u1" },
    });
    insert(1, "buy", 10 * H + 6, { price: 9007199254740991, tags: [] });
    insert(1, "view", 10 * H + 7, { ratio: 0.5, "a/b~c": true });
    insert(1, "view", 13 * H, { ratio: 1.25 });
    insert(1, "late", 20 * H); // not closed yet
    await drain(runtime, NOW);
    expect(state()).toMatchObject({
      aggregated_until_hour: 17,
      claim_token: null,
      last_error: null,
    });
    const rows = rollups();
    expect(
      rows.map((r) => [r.hour_bucket, r.event_name_id, r.event_count]),
    ).toEqual([
      [10, nameId(1, "buy"), 2],
      [10, nameId(1, "view"), 1],
      [13, nameId(1, "view"), 1],
    ]);
    const buy = rows[0]!;
    expect(JSON.parse(String(buy.field_stats_json))).toEqual({
      "2:/price": [2, 2],
      "5:/tags": [2, 2],
      "1:/tags/~2": [1, 2],
      "4:/user": [1, 1],
      "1:/user/id": [1, 1],
    });
    expect(JSON.parse(String(buy.numeric_stats_json))).toEqual({
      "/price": {
        c: 2,
        s: "18014398509481982",
        f: 0,
        min: 9007199254740991,
        max: 9007199254740991,
        x: false,
      },
    });
    expect(buy.field_stats_complete).toBe(1);
    const view = JSON.parse(String(rows[1]!.numeric_stats_json));
    expect(view["/ratio"]).toMatchObject({ c: 1, s: "0", f: 0.5, x: true });
    expect(JSON.parse(String(rows[1]!.field_stats_json))).toHaveProperty(
      "3:/a~1b~0c",
    );
  });

  it("repairs a late fact in a published hour through the writer's dirty mark", async () => {
    const { db, runtime, insert, nameId, state, rollups } = setup();
    insert(1, "buy", 10 * H);
    await drain(runtime, NOW);
    expect(state()?.aggregated_until_hour).toBe(17);
    const late = new M3EventWriter().planBatch(
      [
        {
          eventId: "late-1",
          eventName: "buy",
          systemId: null,
          eventDataJson: '{"k":1}',
          nodeCount: 2,
          payloadBytes: 7,
          occurredAt: 10 * H + 9,
          receivedAt: NOW,
          sequence: null,
          source: "server",
          visitId: null,
          sessionId: null,
          visitorId: null,
          userId: null,
        },
      ],
      { sitePk: 1 },
    );
    await runtime.batch(late);
    expect(
      db.prepare("SELECT hour_bucket FROM event_dirty_hours").all(),
    ).toEqual([{ hour_bucket: 10 }]);
    // Raw is authoritative for the dirty hour before repair.
    expect(
      (
        await readEventCounts(runtime, { sitePk: 1, fromMs: 0, toMs: 18 * H })
      ).get(nameId(1, "buy")),
    ).toBe(2);
    await drain(runtime, NOW);
    expect(
      db.prepare("SELECT count(*) AS c FROM event_dirty_hours").get(),
    ).toEqual({ c: 0 });
    expect(rollups()[0]).toMatchObject({ hour_bucket: 10, event_count: 2 });
    // Replay of the same fact neither dirties nor changes anything.
    await runtime.batch(late);
    expect(
      db.prepare("SELECT count(*) AS c FROM event_dirty_hours").get(),
    ).toEqual({ c: 0 });
  });

  it("restarts compute when a fact lands in the claimed hour mid-step", async () => {
    const { db, runtime, insert, state, rollups } = setup();
    for (let i = 0; i < 100; i += 1) insert(1, "tick", 10 * H + i);
    const tokens = new Map<number, string>();
    const step = (rt: DatabaseRuntime = runtime) =>
      runAggregationStep({ db: rt, sitePk: 1, now: NOW, tokens });
    expect(await step()).toBe("initialized");
    expect(await step()).toBe("claimed");
    expect(await step()).toBe("computed");
    expect(state()).toMatchObject({
      step: 1,
      phase: "compute",
      claim_hour: 10,
    });
    // Inject a concurrent writer commit between the slice read and its CAS.
    const racing: DatabaseRuntime = {
      ...runtime,
      all: async (statement) => {
        const result = await runtime.all(statement);
        if (statement.tag === "events.aggregation.slice_facts")
          await runtime.batch(
            new M3EventWriter().planBatch(
              [
                {
                  eventId: "race",
                  eventName: "tick",
                  systemId: null,
                  eventDataJson: "{}",
                  nodeCount: 1,
                  payloadBytes: 2,
                  occurredAt: 10 * H + 500,
                  receivedAt: NOW,
                  sequence: null,
                  source: "server",
                  visitId: null,
                  sessionId: null,
                  visitorId: null,
                  userId: null,
                },
              ],
              { sitePk: 1 },
            ),
          );
        return result as never;
      },
    };
    expect(await step(racing)).toBe("stale");
    expect(state()).toMatchObject({
      fact_revision: 1,
      step: 0,
      cursor_event_pk: null,
      checkpoint_json: "{}",
    });
    // The same run keeps its token and resumes from the reset checkpoint.
    for (let i = 0; i < 10 && state()?.claim_token; i += 1) await step();
    expect(rollups()[0]).toMatchObject({ event_count: 101 });
    expect(
      db.prepare("SELECT count(*) AS c FROM event_dirty_hours").get(),
    ).toEqual({ c: 0 });
  });

  it("takes over an expired lease and keeps valid progress", async () => {
    const { runtime, insert, state, rollups } = setup();
    for (let i = 0; i < 150; i += 1) insert(1, "same", 10 * H); // identical timestamps
    const first = new Map<number, string>();
    let id = 0;
    const token = () => `t${++id}`;
    const step = (tokens: Map<number, string>, now = NOW) =>
      runAggregationStep({
        db: runtime,
        sitePk: 1,
        now,
        tokens,
        newToken: token,
      });
    await step(first);
    await step(first);
    await step(first);
    expect(state()).toMatchObject({ claim_token: "t1", step: 1 });
    const second = new Map<number, string>();
    expect(await step(second)).toBe("idle"); // lease still active
    const later = NOW + LEASE_MS + 1;
    expect(await step(second, later)).toBe("computed");
    expect(state()).toMatchObject({ claim_token: "t2", step: 2 });
    expect(await step(first, later)).toBe("idle"); // old owner lost the claim
    for (let i = 0; i < 10; i += 1) await step(second, later);
    expect(rollups()[0]).toMatchObject({ event_count: 150 });
  });

  it("handles an empty site and loses claims safely when another invocation wins the CAS", async () => {
    const { db, runtime, insert, state } = setup();
    const tokens = new Map<number, string>();
    const step = (rt: DatabaseRuntime = runtime, now = NOW) =>
      runAggregationStep({ db: rt, sitePk: 1, now, tokens });
    expect(await step()).toBe("idle");
    insert(1, "x", 10 * H, { n: 2 });
    insert(1, "x", 10 * H + 1, { n: 1 });
    expect(await step()).toBe("initialized");
    const racing = {
      ...runtime,
      run: async (statement: DatabaseStatement) => {
        if (statement.tag === "events.aggregation.claim") {
          await runAggregationStep({
            db: runtime,
            sitePk: 1,
            now: NOW,
            tokens: new Map(),
          });
        }
        return runtime.run(statement);
      },
    };
    expect(await step(racing)).toBe("stale");
    expect(tokens.size).toBe(0);
    const later = NOW + LEASE_MS + 1;
    const takeover = {
      ...runtime,
      run: async (statement: DatabaseStatement) => {
        if (statement.tag === "events.aggregation.takeover") {
          db.prepare(
            "UPDATE event_hourly_aggregation_state SET claim_token='other',lease_expires_at=? WHERE site_pk=1",
          ).run(later + LEASE_MS);
        }
        return runtime.run(statement);
      },
    };
    expect(await step(takeover, later)).toBe("stale");
    expect(state()?.claim_token).toBe("other");
    expect(tokens.size).toBe(0);
    await drain(runtime, later + LEASE_MS + 1);
    const row = db
      .prepare(
        "SELECT event_count,numeric_stats_json FROM event_hourly_rollups WHERE site_pk=1",
      )
      .get()!;
    expect(row.event_count).toBe(2);
    expect(JSON.parse(String(row.numeric_stats_json))["/n"]).toMatchObject({
      min: 1,
      max: 2,
    });
  });

  it("atomically publishes a small catalog and retries a failed combined transaction", async () => {
    const { db, runtime, insert, state, rollups } = setup();
    insert(1, "buy", 10 * H, { plan: "pro", n: 2, ok: true });
    const tokens = new Map<number, string>();
    const step = (rt: DatabaseRuntime = runtime) =>
      runAggregationStep({ db: rt, sitePk: 1, now: NOW, tokens });
    expect(await step()).toBe("initialized");
    expect(await step()).toBe("claimed");
    expect(await step()).toBe("computed");
    expect(state()?.phase).toBe("catalog");
    const failing: DatabaseRuntime = {
      ...runtime,
      batch: (statements) =>
        runtime.batch([
          ...statements,
          {
            sql: "INSERT INTO event_dirty_hours(site_pk,hour_bucket) VALUES(1,-1)",
          },
        ]),
    };
    // Inject a non-claim error after the final state write; nothing commits.
    await expect(step(failing)).rejects.toThrow(/CHECK constraint/i);
    expect(state()?.phase).toBe("catalog");
    expect(rollups()).toEqual([]);
    expect(
      db.prepare("SELECT count(*) AS c FROM event_property_definitions").get(),
    ).toEqual({ c: 0 });
    expect(await step()).toBe("published");
    expect(state()?.claim_token).toBeNull();
    expect(rollups()[0]).toMatchObject({
      event_count: 1,
      field_stats_complete: 1,
    });
    expect(
      db.prepare("SELECT count(*) AS c FROM event_property_definitions").get(),
    ).toEqual({ c: 3 });
  });

  it("keeps a dirty hour and rejects a stale combined catalog publication", async () => {
    const { db, runtime, insert, state, rollups } = setup();
    insert(1, "buy", 10 * H, { n: 1 });
    await drain(runtime, NOW);
    const late = (id: string, n: number) =>
      new M3EventWriter().planBatch(
        [
          {
            eventId: id,
            eventName: "buy",
            systemId: null,
            eventDataJson: JSON.stringify({ n }),
            nodeCount: 2,
            payloadBytes: 7,
            occurredAt: 10 * H + n,
            receivedAt: NOW,
            sequence: null,
            source: "server",
            visitId: null,
            sessionId: null,
            visitorId: null,
            userId: null,
          },
        ],
        { sitePk: 1 },
      );
    await runtime.batch(late("late-first", 2));
    const tokens = new Map<number, string>();
    const step = (rt: DatabaseRuntime = runtime) =>
      runAggregationStep({ db: rt, sitePk: 1, now: NOW, tokens });
    expect(await step()).toBe("claimed");
    expect(await step()).toBe("computed");
    expect(state()?.phase).toBe("catalog");
    let injected = false;
    const racing: DatabaseRuntime = {
      ...runtime,
      batch: async (statements) => {
        if (
          !injected &&
          statements.some((s) => s.tag === "events.aggregation.publish_rows")
        ) {
          injected = true;
          await runtime.batch(late("late-second", 3));
        }
        return runtime.batch(statements);
      },
    };
    expect(await step(racing)).toBe("stale");
    expect(injected).toBe(true);
    expect(rollups()[0]).toMatchObject({ event_count: 1 });
    expect(
      db.prepare("SELECT hour_bucket FROM event_dirty_hours").all(),
    ).toEqual([{ hour_bucket: 10 }]);
    expect(await step()).toBe("computed");
    expect(await step()).toBe("published");
    expect(rollups()[0]).toMatchObject({ event_count: 3 });
    expect(
      db.prepare("SELECT hour_bucket FROM event_dirty_hours").all(),
    ).toEqual([]);
  });

  it("keeps larger catalog publication separate", async () => {
    const { runtime, insert, state, rollups } = setup();
    insert(1, "wide", 10 * H, { a: 1, b: 2, c: 3, d: 4, e: 5 });
    const tokens = new Map<number, string>();
    const step = () =>
      runAggregationStep({ db: runtime, sitePk: 1, now: NOW, tokens });
    await step();
    await step();
    expect(await step()).toBe("computed");
    expect(await step()).toBe("cataloged");
    expect(state()?.phase).toBe("publish");
    expect(rollups()).toEqual([]);
    expect(await step()).toBe("published");
    expect(rollups()[0]).toMatchObject({ event_count: 1 });
  });

  it("reuses a fully known wide catalog without repeating discovery writes", async () => {
    const { db, runtime, insert, rollups, state } = setup();
    const props = { a: 1, b: 2, c: 3, d: 4, e: "seen", ok: true };
    insert(1, "wide", 10 * H, props);
    insert(1, "wide", 11 * H, props);
    insert(1, "wide", 12 * H, { ...props, e: "new" });
    const tokens = new Map<number, string>();
    const step = (rt: DatabaseRuntime = runtime) =>
      runAggregationStep({ db: rt, sitePk: 1, now: NOW, tokens });
    await step();
    await step();
    await step();
    expect(await step()).toBe("cataloged");
    expect(await step()).toBe("published");
    await step();
    await step();
    const tags: string[] = [];
    const traced = {
      ...runtime,
      batch: (statements: DatabaseStatement[]) => {
        tags.push(...statements.map((s) => s.tag ?? ""));
        return runtime.batch(statements);
      },
    };
    expect(await step(traced)).toBe("published");
    expect(tags).toContain("events.aggregation.catalog_reuse_guard");
    expect(tags).not.toContain("events.aggregation.catalog_definition");
    expect(tags).not.toContain("events.aggregation.catalog_values");
    await step();
    await step();
    expect(await step()).toBe("cataloged"); // unseen enum value is not reusable
    expect(state()?.phase).toBe("publish");
    expect(await step()).toBe("published");
    expect(rollups().map((r) => r.event_count)).toEqual([1, 1, 1]);
    expect(
      db
        .prepare(
          "SELECT value_json FROM event_property_value_catalog c JOIN event_property_paths p ON p.site_pk=c.site_pk AND p.id=c.path_id WHERE p.path='/e' ORDER BY value_json",
        )
        .all(),
    ).toEqual([{ value_json: '"new"' }, { value_json: '"seen"' }]);
  });

  it("rechecks a reused catalog in the publish transaction", async () => {
    const { db, runtime, insert, rollups, state } = setup();
    const props = { a: 1, b: 2, c: 3, d: 4, e: "seen" };
    insert(1, "wide", 10 * H, props);
    insert(1, "wide", 11 * H, props);
    const tokens = new Map<number, string>();
    const step = (rt: DatabaseRuntime = runtime) =>
      runAggregationStep({ db: rt, sitePk: 1, now: NOW, tokens });
    await step();
    await step();
    await step();
    await step();
    await step();
    await step();
    await step();
    let injected = false;
    const racing = {
      ...runtime,
      batch: (statements: DatabaseStatement[]) => {
        if (
          !injected &&
          statements.some(
            (s) => s.tag === "events.aggregation.catalog_reuse_guard",
          )
        ) {
          injected = true;
          db.exec("DELETE FROM event_property_value_catalog");
        }
        return runtime.batch(statements);
      },
    };
    expect(await step(racing)).toBe("stale");
    expect(injected).toBe(true);
    expect(rollups()).toHaveLength(1);
    expect(state()?.phase).toBe("catalog");
    expect(await step()).toBe("cataloged");
    expect(await step()).toBe("published");
    expect(rollups()).toHaveLength(2);
    expect(
      db.prepare("SELECT value_json FROM event_property_value_catalog").all(),
    ).toEqual([{ value_json: '"seen"' }]);
  });

  it("counts oversized facts without payload and flags caps as incomplete", async () => {
    const { runtime, insert, rollups } = setup();
    insert(1, "huge", 10 * H, { a: 1 }, { nodes: 5000, bytes: 70_000 });
    for (let i = 0; i < 70; i += 1) insert(1, `n${i}`, 11 * H + i, { k: i });
    await drain(runtime, NOW, 40);
    const rows = rollups();
    expect(rows.find((r) => r.hour_bucket === 10)).toMatchObject({
      event_count: 1,
      field_stats_complete: 0,
    });
    const hour11 = rows.filter((r) => r.hour_bucket === 11);
    expect(hour11).toHaveLength(70);
    expect(hour11.reduce((sum, r) => sum + Number(r.event_count), 0)).toBe(70);
    expect(hour11.filter((r) => r.field_stats_complete === 0)).toHaveLength(6);
  });

  it("bounds field definitions, checkpoint size and value suggestions", () => {
    const checkpoint = emptyCheckpoint();
    addEvent(
      checkpoint,
      1,
      Object.fromEntries(
        Array.from(
          { length: AGGREGATION_LIMITS.fieldDefinitions + 5 },
          (_, i) => [`f${i}`, i],
        ),
      ),
    );
    expect(checkpoint.names["1"]).toMatchObject({
      count: 1,
      fieldsComplete: false,
    });
    addEvent(checkpoint, 1, { more: 1 });
    expect(checkpoint.names["1"]!.count).toBe(2);
    const deep = emptyCheckpoint();
    let nested: unknown = 1;
    for (let i = 0; i < 30; i += 1) nested = { d: nested };
    addEvent(deep, 2, nested);
    expect(deep.names["2"]!.fieldsComplete).toBe(false);
    const longPath = emptyCheckpoint();
    addEvent(longPath, 3, { ["k".repeat(600)]: 1 });
    expect(longPath.names["3"]!.fieldsComplete).toBe(false);
    const values = emptyCheckpoint();
    for (let i = 0; i < 12; i += 1)
      addEvent(values, 4, {
        s: `v${i}`,
        b: i % 2 === 0,
        n: null,
        long: "x".repeat(200),
      });
    expect(values.names["4"]!.values["1:/s"]).toHaveLength(8);
    expect(values.names["4"]!.overflow.sort()).toEqual(["1:/long", "1:/s"]);
    expect(
      catalogCandidates(values).map((c) => [c.path, c.type, c.overflow]),
    ).toEqual(
      [
        ["/b", 3, false],
        ["/long", 1, true],
        ["/s", 1, true],
        ["/n", 0, false],
      ].sort((a, b) => `${a[1]}:${a[0]}`.localeCompare(`${b[1]}:${b[0]}`)),
    );
    const big = emptyCheckpoint();
    for (let i = 0; i < 60; i += 1)
      addEvent(
        big,
        i,
        Object.fromEntries(
          Array.from({ length: 8 }, (_, j) => [
            `k${j}`,
            "v".repeat(120) + i + j,
          ]),
        ),
      );
    const json = serializeCheckpoint(big);
    expect(new TextEncoder().encode(json).byteLength).toBeLessThanOrEqual(
      AGGREGATION_LIMITS.checkpointBytes,
    );
    const huge = emptyCheckpoint();
    for (let i = 0; i < 60; i += 1)
      addEvent(
        huge,
        i,
        Object.fromEntries(
          Array.from({ length: 8 }, (_, j) => [`${"p".repeat(400)}${j}`, i]),
        ),
      );
    const reduced = parseCheckpoint(serializeCheckpoint(huge));
    expect(Object.values(reduced.names).every((n) => !n.fieldsComplete)).toBe(
      true,
    );
    expect(Object.values(reduced.names).every((n) => n.count === 1)).toBe(true);
    expect(parseCheckpoint("not json")).toEqual(emptyCheckpoint());
    expect(parseCheckpoint('{"v":0,"names":{}}')).toEqual(emptyCheckpoint());
    expect(pointerSegment("a/~b")).toBe("a~1~0b");
    expect(pointerSegment("~2")).toBe("~02");
  });

  it("writes a bounded field catalog with enum overflow and a site cap", async () => {
    const { db, runtime, insert, nameId } = setup();
    for (let i = 0; i < 10; i += 1)
      insert(1, "pick", 10 * H + i, {
        color: `c${i}`,
        ok: i % 2 === 0,
        none: null,
        n: i,
      });
    await drain(runtime, NOW, 40);
    const defs = db
      .prepare(
        `SELECT p.path, d.value_type, d.enum_state,
          (SELECT count(*) FROM event_property_value_catalog c WHERE c.site_pk = d.site_pk
            AND c.event_name_id = d.event_name_id AND c.path_id = d.path_id AND c.value_type = d.value_type) AS vals
         FROM event_property_definitions d JOIN event_property_paths p ON p.id = d.path_id
         WHERE d.event_name_id = ? ORDER BY p.path`,
      )
      .all(nameId(1, "pick"));
    expect(defs).toEqual([
      { path: "/color", value_type: 1, enum_state: 2, vals: 8 },
      { path: "/n", value_type: 2, enum_state: 0, vals: 0 },
      { path: "/none", value_type: 0, enum_state: 1, vals: 1 },
      { path: "/ok", value_type: 3, enum_state: 1, vals: 2 },
    ]);
    // Site-wide definition cap: nothing new is added once it is reached.
    db.exec(`
      WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ${AGGREGATION_LIMITS.catalogPerSite})
      INSERT INTO event_property_paths(site_pk, path) SELECT 1, '/fill' || i FROM s;
      INSERT INTO event_property_definitions(site_pk, event_name_id, path_id, value_type)
        SELECT 1, ${nameId(1, "pick")}, id, 1 FROM event_property_paths WHERE path LIKE '/fill%';
    `);
    insert(1, "pick", 14 * H, { fresh: "x" });
    await drain(runtime, NOW, 40);
    expect(
      db
        .prepare(
          "SELECT count(*) AS c FROM event_property_definitions d JOIN event_property_paths p ON p.id = d.path_id WHERE p.path = '/fresh'",
        )
        .get(),
    ).toEqual({ c: 0 });
  });

  it("matches raw counts for any window via the hybrid reader", async () => {
    const { db, runtime, insert, nameId } = setup();
    const names = ["a", "b", "c"];
    let x = 7;
    for (let i = 0; i < 300; i += 1) {
      x = (x * 1103515245 + 12345) % 2147483648;
      insert(1, names[x % 3]!, 2 * H + (x % (24 * H)));
    }
    await drain(runtime, NOW, 60);
    // A late fact makes hour 5 dirty; hours > 17 stay unpublished.
    db.prepare(
      "INSERT INTO event_dirty_hours(site_pk, hour_bucket) VALUES (1, 5)",
    ).run();
    insert(1, "a", 5 * H + 1);
    const windows: Array<[number, number]> = [
      [0, 40 * H],
      [2 * H + 123, 9 * H - 7],
      [5 * H, 6 * H],
      [5 * H + 10, 5 * H + 20],
      [16 * H + 1, 21 * H],
      [18 * H, 26 * H],
    ];
    for (const [from, to] of windows)
      expect(
        await readEventCounts(runtime, { sitePk: 1, fromMs: from, toMs: to }),
      ).toEqual(await rawCounts(db, from, to));
    expect(nameId(1, "a")).toBeGreaterThan(0);
    const empty = await readEventCounts(runtime, {
      sitePk: 1,
      fromMs: 1,
      toMs: 2,
    });
    expect(empty.size).toBe(0);
    await expect(
      readEventCounts(runtime, { sitePk: 1, fromMs: 5, toMs: 5 }),
    ).rejects.toThrow("invalid_event_count_window");
  });

  it("seeks bounded rowid payloads and resumes equal-timestamp slices without loss", async () => {
    const { db, runtime, insert, rollups } = setup([1, 2]);
    for (let i = 0; i < 140; i++) insert(1, "same-time", 10 * H + 7, { n: i });
    for (let i = 0; i < 100; i++) insert(2, "other-site", 10 * H + i);
    const plans: string[] = [];
    const traced: DatabaseRuntime = {
      ...runtime,
      async all<T extends object>(statement: DatabaseStatement) {
        if (statement.tag === "events.aggregation.slice_facts") {
          const result = await runtime.all<{ detail: string }>({
            ...statement,
            sql: "EXPLAIN QUERY PLAN " + statement.sql,
          });
          plans.push(...(result.results ?? []).map((row) => row.detail));
        }
        return runtime.all<T>(statement);
      },
    };
    await drain(traced, NOW, 40);
    expect(rollups(1)).toHaveLength(1);
    expect(rollups(1)[0]?.event_count).toBe(140);
    expect(rollups(2)[0]?.event_count).toBe(100);
    expect(
      plans.filter((p) => /SEARCH events USING INTEGER PRIMARY KEY/.test(p))
        .length,
    ).toBe(5);
    expect(plans.some((p) => /SCAN events|idx_events_site_time/.test(p))).toBe(
      false,
    );
  });

  it("seeks the raw event indexes by time range after resolving coverage", async () => {
    const { runtime, insert, db } = setup();
    for (let i = 0; i < 40; i++) insert(1, "a", 10 * H + i);
    await drain(runtime, NOW, 40);
    const details: string[] = [];
    const traced: DatabaseRuntime = {
      ...runtime,
      async all<T extends object>(statement: DatabaseStatement) {
        const plan = await runtime.all<{ detail: string }>({
          ...statement,
          sql: "EXPLAIN QUERY PLAN " + statement.sql,
        });
        details.push(...(plan.results ?? []).map((row) => row.detail));
        return runtime.all<T>(statement);
      },
    };
    expect(
      await readEventCounts(traced, { sitePk: 1, fromMs: 9 * H, toMs: 12 * H }),
    ).toEqual(await rawCounts(db, 9 * H, 12 * H));
    const factLookups = details.filter((detail) =>
      /SEARCH e USING/.test(detail),
    );
    expect(factLookups).toHaveLength(4);
    for (const detail of factLookups) {
      expect(detail).toMatch(/idx_events_site_(name_)?time/);
      expect(detail).toMatch(/occurred_at>\? AND occurred_at<\?/);
    }
  });

  it("serves sites fairly within the step budget and records failures", async () => {
    const { runtime, insert, state } = setup([1, 2, 3]);
    for (const site of [1, 2, 3]) insert(site, "x", 10 * H);
    const summary = await runEventAggregation({
      db: runtime,
      now: NOW,
      limits: { steps: 6 },
    });
    expect(summary).toMatchObject({ sites: 3, steps: 6 });
    for (const site of [1, 2, 3])
      expect(state(site)?.claim_token).not.toBeNull();
    // The next cron run starts after the 2-minute leases expired.
    await drain(runtime, NOW + LEASE_MS + 1);
    for (const site of [1, 2, 3])
      expect(state(site)).toMatchObject({ aggregated_until_hour: 17 });
    const failing: DatabaseRuntime = {
      ...runtime,
      all: async <T extends object>(statement: DatabaseStatement) => {
        if (
          statement.tag === "events.aggregation.state" &&
          statement.bindings?.[0] === 2
        )
          throw new Error("boom");
        return runtime.all<T>(statement);
      },
    };
    insert(2, "x", 20 * H);
    const failed = await runEventAggregation({
      db: failing,
      now: 40 * H,
      limits: { steps: 48 },
    });
    expect(failed.failed).toBe(1);
    expect(state(2)).toMatchObject({ last_error: "boom" });
    expect(Number(state(2)?.backoff_until)).toBeGreaterThan(40 * H);
    // A site in backoff is idle until it expires.
    expect(
      await runAggregationStep({
        db: runtime,
        sitePk: 2,
        now: 40 * H,
        tokens: new Map(),
      }),
    ).toBe("idle");
  });

  it("registers the scheduled task and reports run summaries", async () => {
    expect(
      SCHEDULED_TASKS.find((task) => task.key === "event_hourly_rollup"),
    ).toMatchObject({
      enabled: true,
      internalSchedule: { kind: "interval", everyMinutes: 30 },
    });
    const { db, insert } = setup();
    const logs: unknown[] = [];
    const context = {
      env: { DB: createSqliteD1Database(db) },
      scheduledTime: null,
      startedAt: NOW,
      logger: {
        info: async (...args: unknown[]) => {
          logs.push(args);
        },
      },
    } as unknown as Parameters<typeof runEventAggregationTask>[0];
    expect(await runEventAggregationTask(context)).toMatchObject({
      status: "skipped",
    });
    insert(1, "x", 10 * H);
    let published = 0;
    let ticks = 0;
    for (; ticks < 12 && published === 0; ticks += 1) {
      const outcome = await runEventAggregationTask({
        ...context,
        startedAt: NOW + ticks * 30 * 60_000,
      });
      expect(outcome).toMatchObject({
        status: "success",
        summary: { sites: 1, steps: 1, calls: 1, loopback: 0 },
      });
      published += Number(outcome.summary?.published ?? 0);
    }
    expect(published).toBe(1);
    expect(ticks).toBeGreaterThan(1);
    expect(logs).toHaveLength(ticks + 1);
    expect(
      db.prepare("SELECT event_count FROM event_hourly_rollups").all(),
    ).toEqual([{ event_count: 1 }]);
  });

  it("splits slices by node budget and propagates non-claim batch errors", async () => {
    const { runtime, insert, state, rollups } = setup();
    for (let i = 0; i < 5; i += 1)
      insert(1, "wide", 10 * H + i, { i }, { nodes: 900 });
    const tokens = new Map<number, string>();
    const step = (rt: DatabaseRuntime = runtime) =>
      runAggregationStep({ db: rt, sitePk: 1, now: NOW, tokens });
    await step();
    await step();
    expect(await step()).toBe("computed");
    // 2048-node budget: two 900-node facts per slice.
    expect(state()).toMatchObject({ cursor_occurred_at: 10 * H + 1 });
    const broken: DatabaseRuntime = {
      ...runtime,
      batch: async () => {
        throw new Error("D1_ERROR: disk full");
      },
    };
    await expect(step(broken)).rejects.toThrow("disk full");
    for (let i = 0; i < 10 && state()?.claim_token; i += 1) await step();
    expect(rollups()[0]).toMatchObject({ event_count: 5 });
  });

  it("stops mid-round when the step budget is exhausted", async () => {
    const { runtime, insert } = setup([1, 2, 3]);
    for (const site of [1, 2, 3]) insert(site, "x", 10 * H);
    const summary = await runEventAggregation({
      db: runtime,
      now: NOW,
      limits: { steps: 4 },
    });
    expect(summary).toMatchObject({ sites: 3, steps: 4 });
  });
});
