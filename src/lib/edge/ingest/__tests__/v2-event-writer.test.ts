import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { D1Harness } from "@/lib/edge/ingest/__tests__/v2-harness";
import { expandCustomEventDataJson } from "@/lib/edge/ingest/custom-event-json";
import type { LegacyEventRecord } from "@/lib/edge/ingest/v2/lines";
import { makeStreamBatchPlan } from "@/lib/edge/ingest/v2/stream-receipt";
import {
  LegacyEventWriter,
  type M3EventRecord,
  M3EventWriter,
} from "@/lib/edge/ingest/v2/writers/event-writer";

describe("LogDO LegacyEventWriter", () => {
  it("uses the V1 structured event statement shape and preserves sequence", () => {
    const writer = new LegacyEventWriter();
    const record: LegacyEventRecord = {
      siteId: "site",
      visitId: "visit",
      eventId: "event",
      eventName: "click",
      eventDataJson: '{"button":"buy"}',
      occurredAt: 1_000,
      receivedAt: 2_345,
      sequence: 7,
      userId: "user",
      source: "browser",
      sessionId: null,
      visitorId: null,
    };
    const expanded = expandCustomEventDataJson(record.eventDataJson);
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;
    const statements = writer.plan(record, {
      sitePk: 1,
      expanded: expanded.data,
    });
    expect(writer.requiresParentVisit).toBe(true);
    expect(writer.estimate(record)).toBe(statements.length);
    const event = statements.find(
      (statement) => statement.tag === "ingest.custom_events.insert",
    );
    expect(statements[0]?.tag).toBe("ingest.custom_events.parent_guard");
    expect(statements[1]?.tag).toBe("ingest.dictionary.name.upsert");
    expect(event?.bindings?.[8]).toBe(7);
    expect(event?.bindings?.[12]).toBe(2);
    expect(event?.sql).toContain("SELECT id FROM custom_event_names");
    expect(statements.map((statement) => statement.tag)).toContain(
      "ingest.custom_event_json_values.insert",
    );
  });

  it("distinguishes an absent parent from an existing duplicate", () => {
    const writer = new LegacyEventWriter();
    expect(
      writer.classifyZeroChanges({ parentExists: false, eventExists: false }),
    ).toBe("waiting_for_visit");
    expect(
      writer.classifyZeroChanges({ parentExists: true, eventExists: true }),
    ).toBe("duplicate");
    expect(
      writer.classifyZeroChanges({ parentExists: true, eventExists: false }),
    ).toBe("unexpected");
  });

  it("creates dictionaries and structured event rows in one atomic D1 batch", async () => {
    const d1 = new D1Harness();
    try {
      d1.db.exec(`
        CREATE TABLE visits(site_pk INTEGER, visit_id TEXT);
        INSERT INTO visits VALUES (1, 'visit');
        CREATE TABLE ingest_streams(site_pk INTEGER PRIMARY KEY, epoch INTEGER, to_seq INTEGER);
        INSERT INTO ingest_streams VALUES (1, 1, 0);
        CREATE TABLE custom_event_names(id INTEGER PRIMARY KEY, site_id TEXT, site_pk INTEGER,
          name TEXT, created_at INTEGER, last_seen_at INTEGER, UNIQUE(site_pk, name));
        CREATE TABLE custom_event_json_keys(id INTEGER PRIMARY KEY, site_id TEXT, site_pk INTEGER,
          "key" TEXT, created_at INTEGER, last_seen_at INTEGER, UNIQUE(site_pk, "key"));
        CREATE TABLE custom_event_json_paths(id INTEGER PRIMARY KEY, site_id TEXT, site_pk INTEGER,
          path TEXT, created_at INTEGER, last_seen_at INTEGER, UNIQUE(site_pk, path));
        CREATE TABLE custom_events(event_pk INTEGER PRIMARY KEY, event_id TEXT UNIQUE,
          site_id TEXT, site_pk INTEGER, visit_id TEXT, event_name_id INTEGER,
          occurred_at INTEGER, received_at INTEGER, sequence INTEGER, node_count INTEGER,
          value_count INTEGER, user_id TEXT, ae_synced_at INTEGER, created_at INTEGER);
        CREATE TABLE custom_event_json_nodes(event_pk INTEGER, node_id INTEGER,
          parent_node_id INTEGER, key_id INTEGER, path_id INTEGER, value_type INTEGER,
          member_order INTEGER, array_index INTEGER, depth INTEGER,
          UNIQUE(event_pk, node_id));
        CREATE TABLE custom_event_json_values(event_pk INTEGER, node_id INTEGER,
          site_id TEXT, site_pk INTEGER, event_name_id INTEGER, path_id INTEGER,
          occurred_at INTEGER, scope_node_id INTEGER, value_type INTEGER,
          string_value TEXT, string_hash TEXT, number_value REAL, boolean_value INTEGER,
          UNIQUE(event_pk, node_id));
      `);
      const writer = new LegacyEventWriter();
      const record: LegacyEventRecord = {
        siteId: "site",
        visitId: "visit",
        eventId: "event",
        eventName: "click",
        eventDataJson: '{"button":"buy"}',
        occurredAt: 1_000,
        receivedAt: 2_345,
        sequence: 0,
        userId: "",
        source: "browser",
        sessionId: null,
        visitorId: null,
      };
      const expanded = expandCustomEventDataJson(record.eventDataJson);
      if (!expanded.ok) throw new Error(expanded.error);
      const plan = writer.plan(record, { sitePk: 1, expanded: expanded.data });
      const fenced = makeStreamBatchPlan({
        sitePk: 1,
        epoch: 1,
        from: 1,
        to: 1,
        business: plan,
      });
      const execute = (batchPlan = fenced) =>
        d1.batch(
          batchPlan.statements.map((statement) =>
            d1
              .prepare(statement.sql)
              .bind(
                ...((statement.bindings ?? []) as Array<
                  string | number | null
                >),
              ),
          ),
        );
      await execute();
      expect(
        d1.db
          .prepare(
            "SELECT event_id, sequence, node_count, value_count FROM custom_events",
          )
          .get(),
      ).toEqual({
        event_id: "event",
        sequence: 0,
        node_count: 2,
        value_count: 1,
      });
      expect(
        d1.db
          .prepare("SELECT name, last_seen_at FROM custom_event_names")
          .get(),
      ).toEqual({ name: "click", last_seen_at: 2 });
      expect(
        d1.db
          .prepare("SELECT count(*) AS n FROM custom_event_json_nodes")
          .get(),
      ).toEqual({ n: 2 });
      expect(
        d1.db
          .prepare("SELECT count(*) AS n FROM custom_event_json_values")
          .get(),
      ).toEqual({ n: 1 });
      await expect(execute()).rejects.toThrow();
      expect(d1.db.prepare("SELECT to_seq FROM ingest_streams").get()).toEqual({
        to_seq: 1,
      });
      expect(
        d1.db.prepare("SELECT last_seen_at FROM custom_event_names").get(),
      ).toEqual({ last_seen_at: 2 });
      d1.db.exec("DELETE FROM visits");
      const missingParent = makeStreamBatchPlan({
        sitePk: 1,
        epoch: 1,
        from: 2,
        to: 2,
        business: writer.plan(
          { ...record, eventId: "event-2", receivedAt: 4_000 },
          { sitePk: 1, expanded: expanded.data },
        ),
      });
      await expect(execute(missingParent)).rejects.toThrow();
      expect(d1.db.prepare("SELECT to_seq FROM ingest_streams").get()).toEqual({
        to_seq: 1,
      });
      expect(
        d1.db.prepare("SELECT last_seen_at FROM custom_event_names").get(),
      ).toEqual({ last_seen_at: 2 });
    } finally {
      d1.close();
    }
  });
});

describe("M3EventWriter", () => {
  const writer = new M3EventWriter();
  const record: M3EventRecord = {
    eventId: "m3-event",
    eventName: "click",
    eventDataJson: '{"z":[true,null,3],"a":"测试"}',
    occurredAt: 3_600_001,
    receivedAt: 3_600_002,
    sequence: 7,
    source: "browser",
    visitId: "missing-parent",
    sessionId: null,
    visitorId: null,
    userId: null,
  };
  it("persists independently, preserves first receipt, and atomically invalidates only new facts", async () => {
    const d1 = new D1Harness();
    try {
      d1.db.exec(
        "CREATE TABLE site_identities(site_pk INTEGER PRIMARY KEY, site_id TEXT NOT NULL UNIQUE); INSERT INTO site_identities VALUES(1,'site'),(2,'other');",
      );
      d1.db.exec(
        readFileSync("migrations/0052_event_m3_foundation.sql", "utf8"),
      );
      d1.db.exec(`
        CREATE TABLE ingest_streams(site_pk INTEGER PRIMARY KEY,epoch INTEGER,to_seq INTEGER);
        INSERT INTO ingest_streams VALUES(1,1,0),(2,1,0);
        INSERT INTO event_hourly_aggregation_state(site_pk,aggregated_until_hour,claim_hour,claim_mode,claim_token,lease_expires_at,phase,step,checkpoint_json)
        VALUES(1,1,1,'repair','claim',9999999999,'catalog',4,'{"stale":true}');
      `);
      const execute = (r: M3EventRecord, seq: number, sitePk = 1) =>
        d1.batch(
          makeStreamBatchPlan({
            sitePk,
            epoch: 1,
            from: seq,
            to: seq,
            business: writer.plan(r, { sitePk }),
          }).statements.map((s) =>
            d1
              .prepare(s.sql)
              .bind(...((s.bindings ?? []) as Array<string | number | null>)),
          ),
        );
      await execute(record, 1);
      const data = '{"a":"测试","z":[true,null,3]}';
      expect(
        d1.db
          .prepare(
            "SELECT visit_id,received_at,sequence,properties_json,node_count,payload_bytes FROM events",
          )
          .get(),
      ).toEqual({
        visit_id: "missing-parent",
        received_at: 3_600_002,
        sequence: 7,
        properties_json: data,
        node_count: 6,
        payload_bytes: new TextEncoder().encode(data).byteLength,
      });
      expect(
        d1.db
          .prepare(
            "SELECT fact_revision,step,phase,checkpoint_json FROM event_hourly_aggregation_state",
          )
          .get(),
      ).toEqual({
        fact_revision: 1,
        step: 0,
        phase: "compute",
        checkpoint_json: "{}",
      });
      expect(
        d1.db
          .prepare("SELECT site_pk,hour_bucket FROM event_dirty_hours")
          .all(),
      ).toEqual([{ site_pk: 1, hour_bucket: 1 }]);
      await execute(
        { ...record, eventDataJson: data, receivedAt: 9_000_000 },
        2,
      );
      expect(d1.db.prepare("SELECT received_at FROM events").get()).toEqual({
        received_at: 3_600_002,
      });
      expect(
        d1.db
          .prepare("SELECT fact_revision FROM event_hourly_aggregation_state")
          .get(),
      ).toEqual({ fact_revision: 1 });
      await expect(
        execute({ ...record, eventName: "conflict" }, 3),
      ).rejects.toThrow();
      expect(
        d1.db
          .prepare("SELECT to_seq FROM ingest_streams WHERE site_pk=1")
          .get(),
      ).toEqual({ to_seq: 2 });
      expect(
        d1.db
          .prepare(
            "SELECT count(*) AS n FROM event_names WHERE name='conflict'",
          )
          .get(),
      ).toEqual({ n: 0 });
      await execute(
        { ...record, source: "server", visitId: null, userId: "user" },
        1,
        2,
      );
      expect(d1.db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({
        n: 2,
      });
      expect(d1.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      d1.close();
    }
  });
  it("rejects unauthorized system names and invalid identity or payloads", () => {
    expect(writer.requiresParentVisit).toBe(false);
    const system = {
      ...record,
      eventName: "@purchase",
      source: "server" as const,
      visitId: null,
      eventDataJson: '{"orderId":"o","currency":"USD","amountMinor":123}',
    };
    expect(() => writer.plan(system, { sitePk: 1 })).toThrow(
      "unauthorized_system_event",
    );
    expect(() =>
      writer.plan(
        { ...system, source: "browser" },
        { sitePk: 1, systemEventAuthorized: true },
      ),
    ).toThrow("unauthorized_system_event");
    expect(() =>
      writer.plan(
        { ...system, eventName: "@unknown" },
        { sitePk: 1, systemEventAuthorized: true },
      ),
    ).toThrow("unauthorized_system_event");
    expect(() =>
      writer.plan(
        {
          ...system,
          eventDataJson: '{"orderId":"o","currency":"USD","amountMinor":1.5}',
        },
        { sitePk: 1, systemEventAuthorized: true },
      ),
    ).toThrow("invalid_system_event_payload");
    expect(
      writer.plan(system, { sitePk: 1, systemEventAuthorized: true }),
    ).toHaveLength(4);
    expect(() =>
      writer.plan({ ...record, userId: "duplicate-context" }, { sitePk: 1 }),
    ).toThrow("invalid_m3_event");
    expect(() =>
      writer.plan({ ...record, eventDataJson: "[]" }, { sitePk: 1 }),
    ).toThrow("event_payload_not_object");
    expect(() =>
      writer.plan({ ...record, eventDataJson: '{"n":1e999}' }, { sitePk: 1 }),
    ).toThrow("event_payload_number");
  });

  it("coalesces a 64-record WAL batch across SQL chunks and rejects conflicts atomically", async () => {
    const d1 = new D1Harness();
    try {
      d1.db.exec(
        "CREATE TABLE site_identities(site_pk INTEGER PRIMARY KEY,site_id TEXT NOT NULL UNIQUE); INSERT INTO site_identities VALUES(1,'site');",
      );
      d1.db.exec(
        readFileSync("migrations/0052_event_m3_foundation.sql", "utf8"),
      );
      d1.db.exec(`
        CREATE TABLE ingest_streams(site_pk INTEGER PRIMARY KEY,epoch INTEGER,to_seq INTEGER);
        INSERT INTO ingest_streams VALUES(1,1,0);
        INSERT INTO event_hourly_aggregation_state(site_pk,aggregated_until_hour,claim_hour,claim_mode,claim_token,lease_expires_at,phase,step,checkpoint_json)
        VALUES(1,2,1,'repair','claim',1,'catalog',4,'{"stale":true}');
      `);
      const records = Array.from({ length: 64 }, (_, i) => ({
        ...record,
        eventId: "batch-" + i,
        eventName: "name-" + (i % 35),
        occurredAt: ((i % 3) + 1) * 3_600_000 + 1,
      }));
      const plan = writer.planBatch(records, { sitePk: 1 });
      expect(plan.filter((s) => s.tag === "ingest.m3.name")).toHaveLength(2);
      expect(plan.filter((s) => s.tag === "ingest.m3.insert")).toHaveLength(10);
      expect(
        plan.filter((s) => s.tag === "ingest.m3.conflict_guard"),
      ).toHaveLength(10);
      expect(plan.filter((s) => s.tag === "ingest.m3.dirty")).toHaveLength(1);
      expect(
        plan.filter((s) => s.tag === "ingest.m3.invalidate_claim"),
      ).toHaveLength(1);
      expect(
        Math.max(...plan.map((s) => s.bindings?.length ?? 0)),
      ).toBeLessThanOrEqual(100);
      const execute = (rs: readonly M3EventRecord[], seq: number) =>
        d1.batch(
          makeStreamBatchPlan({
            sitePk: 1,
            epoch: 1,
            from: seq,
            to: seq,
            business: writer.planBatch(rs, { sitePk: 1 }),
          }).statements.map((s) =>
            d1
              .prepare(s.sql)
              .bind(...((s.bindings ?? []) as Array<string | number | null>)),
          ),
        );
      await execute(records, 1);
      expect(d1.db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({
        n: 64,
      });
      expect(
        d1.db
          .prepare("SELECT count(*) AS n FROM event_names WHERE site_pk=1")
          .get(),
      ).toEqual({ n: 35 });
      expect(
        d1.db
          .prepare(
            "SELECT hour_bucket FROM event_dirty_hours ORDER BY hour_bucket",
          )
          .all(),
      ).toEqual([{ hour_bucket: 1 }, { hour_bucket: 2 }]);
      expect(
        d1.db
          .prepare(
            "SELECT fact_revision,step,phase FROM event_hourly_aggregation_state",
          )
          .get(),
      ).toEqual({ fact_revision: 1, step: 0, phase: "compute" });
      // A repaired hour must not be dirtied again by a replay.
      d1.db.exec(
        "DELETE FROM event_dirty_hours; UPDATE event_hourly_aggregation_state SET step=2,checkpoint_json='{}'",
      );
      await execute(
        records.map((r) => ({ ...r, receivedAt: r.receivedAt + 100 })),
        2,
      );
      expect(
        d1.db.prepare("SELECT count(*) AS n FROM event_dirty_hours").get(),
      ).toEqual({ n: 0 });
      expect(
        d1.db
          .prepare(
            "SELECT fact_revision,step FROM event_hourly_aggregation_state",
          )
          .get(),
      ).toEqual({ fact_revision: 1, step: 2 });
      // Failure in the last guard must rollback new names, facts and receipt.
      const conflict = [
        ...Array.from({ length: 8 }, (_, i) => ({
          ...record,
          eventId: "new-" + i,
          eventName: "new-name",
        })),
        { ...records[63]!, eventDataJson: '{"different":true}' },
      ];
      await expect(execute(conflict, 3)).rejects.toThrow();
      expect(d1.db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({
        n: 64,
      });
      expect(
        d1.db
          .prepare(
            "SELECT count(*) AS n FROM event_names WHERE name='new-name'",
          )
          .get(),
      ).toEqual({ n: 0 });
      expect(d1.db.prepare("SELECT to_seq FROM ingest_streams").get()).toEqual({
        to_seq: 2,
      });
      expect(
        d1.db
          .prepare(
            "SELECT fact_revision,step FROM event_hourly_aggregation_state",
          )
          .get(),
      ).toEqual({ fact_revision: 1, step: 2 });
      await execute(
        [
          { ...record, eventId: "new" },
          {
            ...record,
            eventId: "new",
            receivedAt: 99_000_000,
            eventDataJson: '{"a":"测试","z":[true,null,3]}',
          },
        ],
        3,
      );
      expect(
        d1.db
          .prepare("SELECT received_at FROM events WHERE event_id='new'")
          .get(),
      ).toEqual({ received_at: record.receivedAt });
      expect(
        d1.db
          .prepare("SELECT fact_revision FROM event_hourly_aggregation_state")
          .get(),
      ).toEqual({ fact_revision: 2 });
      expect(d1.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      d1.close();
    }
  });

  it("rejects conflicting duplicate inputs and bounds planner work", () => {
    expect(writer.planBatch([], { sitePk: 1 })).toEqual([]);
    expect(() =>
      writer.planBatch(
        [record, { ...record, eventDataJson: '{"conflict":true}' }],
        { sitePk: 1 },
      ),
    ).toThrow("conflicting_event_id");
    expect(() =>
      writer.planBatch(
        Array.from({ length: 65 }, () => record),
        { sitePk: 1 },
      ),
    ).toThrow("m3_batch_row_budget");
    const p = JSON.stringify({
      a: Array.from({ length: 14 }, () => "测".repeat(400)),
    });
    expect(() =>
      writer.planBatch(
        Array.from({ length: 5 }, (_, i) => ({
          ...record,
          eventId: "big-" + i,
          eventDataJson: p,
        })),
        { sitePk: 1 },
      ),
    ).toThrow("m3_batch_payload_budget");
  });
});
