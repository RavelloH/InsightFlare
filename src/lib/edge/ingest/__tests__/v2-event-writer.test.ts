import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { D1Harness } from "@/lib/edge/ingest/__tests__/v2-harness";
import { makeStreamBatchPlan } from "@/lib/edge/ingest/v2/stream-receipt";
import {
  assertM3Record,
  m3BatchStatements,
  type M3EventRecord,
  M3EventWriter,
  m3RecordFromWal,
} from "@/lib/edge/ingest/v2/writers/event-writer";

describe("m3RecordFromWal", () => {
  it("maps a pre-M3 record through the documented legacy adapter", () => {
    const legacy = {
      siteId: "site",
      visitId: "visit",
      eventId: "event",
      eventName: "@purchase",
      eventDataJson: '{"b":1,"a":[true]}',
      occurredAt: 1_000,
      receivedAt: 2_345,
      sequence: 0,
      userId: "snapshot",
      source: "browser" as const,
      sessionId: null,
      visitorId: null,
    };
    expect(m3RecordFromWal(legacy)).toEqual({
      ok: true,
      record: {
        eventId: "event",
        eventName: "@purchase",
        systemId: null,
        eventDataJson: '{"b":1,"a":[true]}',
        nodeCount: 4,
        payloadBytes: 18,
        occurredAt: 1_000,
        receivedAt: 2_345,
        sequence: null,
        source: "browser",
        visitId: "visit",
        sessionId: null,
        visitorId: null,
        userId: null,
      },
    });
    expect(
      m3RecordFromWal({ ...legacy, eventName: "outbound_click" }),
    ).toMatchObject({
      ok: true,
      record: {
        eventId: legacy.eventId,
        eventName: "#outbound_click",
        systemId: -100,
        eventDataJson: legacy.eventDataJson,
      },
    });
    expect(m3RecordFromWal({ ...legacy, sequence: 3 })).toMatchObject({
      record: { sequence: 3 },
    });
    expect(m3RecordFromWal({ ...legacy, eventDataJson: "{" })).toMatchObject({
      ok: false,
    });
  });

  it("passes an M3 record through unchanged", () => {
    const v4 = {
      v: 4 as const,
      siteId: "site",
      eventId: "e",
      eventName: "@refund",
      eventDataJson: "{}",
      nodeCount: 1,
      payloadBytes: 2,
      occurredAt: 1,
      receivedAt: 2,
      sequence: null,
      source: "server" as const,
      systemId: -2,
      visitId: null,
      sessionId: "s",
      visitorId: "v",
      userId: "u",
    };
    expect(m3RecordFromWal(v4)).toEqual({
      ok: true,
      record: {
        eventId: "e",
        eventName: "@refund",
        systemId: -2,
        eventDataJson: "{}",
        nodeCount: 1,
        payloadBytes: 2,
        occurredAt: 1,
        receivedAt: 2,
        sequence: null,
        source: "server",
        visitId: null,
        sessionId: "s",
        visitorId: "v",
        userId: "u",
      },
    });
  });
});

describe("M3EventWriter", () => {
  const writer = new M3EventWriter();
  const data = '{"z":[true,null,3],"a":"测试"}';
  const record: M3EventRecord = {
    eventId: "m3-event",
    eventName: "click",
    systemId: null,
    eventDataJson: data,
    nodeCount: 6,
    payloadBytes: new TextEncoder().encode(data).byteLength,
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
      d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
      d1.db.exec(`
        INSERT INTO site_identities VALUES(1,'site'),(2,'other');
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
            business: writer.planBatch([r], { sitePk }),
          }).statements.map((s) =>
            d1
              .prepare(s.sql)
              .bind(...((s.bindings ?? []) as Array<string | number | null>)),
          ),
        );
      await execute(record, 1);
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
      await execute({ ...record, receivedAt: 9_000_000 }, 2);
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
  it("authorizes system facts per record and rejects invalid identity", () => {
    const system: M3EventRecord = {
      ...record,
      eventName: "@purchase",
      systemId: -1,
      source: "server",
      visitId: null,
      eventDataJson: '{"orderId":"o","currency":"USD","amountMinor":123}',
    };
    expect(writer.planBatch([system], { sitePk: 1 })).toHaveLength(4);
    // A browser record can never borrow a system id, even in a mixed batch.
    expect(() =>
      writer.planBatch(
        [system, { ...system, eventId: "b", source: "browser" }],
        {
          sitePk: 1,
        },
      ),
    ).toThrow("unauthorized_system_event");
    expect(() =>
      writer.planBatch([{ ...system, eventName: "@refund" }], { sitePk: 1 }),
    ).toThrow("unauthorized_system_event");
    expect(() =>
      writer.planBatch([{ ...system, systemId: -99 }], { sitePk: 1 }),
    ).toThrow("unauthorized_system_event");
    expect(() => writer.planBatch([record], { sitePk: 0 })).toThrow(
      "invalid_m3_site",
    );
    for (const invalid of [
      { userId: "duplicate-context" },
      { eventId: "" },
      { eventName: "x".repeat(121) },
      { occurredAt: 0 },
      { receivedAt: 1.5 },
      { sequence: 0.5 },
      { nodeCount: 0 },
      { payloadBytes: 1 },
      { source: "unknown" as never },
      { visitId: "v".repeat(129) },
    ] satisfies Partial<M3EventRecord>[]) {
      expect(() => assertM3Record({ ...record, ...invalid })).toThrow(
        "invalid_m3_event",
      );
    }
    // Historical "@" names are ordinary site events without a system id.
    expect(
      writer.planBatch([{ ...record, eventName: "@legacy" }], { sitePk: 1 }),
    ).toHaveLength(5);
    expect(m3BatchStatements(0, 0)).toBe(0);
    expect(m3BatchStatements(64, 35)).toBe(2 + 10 * 2 + 2);
  });

  it("coalesces a 64-record WAL batch across SQL chunks and rejects conflicts atomically", async () => {
    const d1 = new D1Harness();
    try {
      d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
      d1.db.exec(`
        INSERT INTO site_identities VALUES(1,'site');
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
        {
          ...records[63]!,
          eventDataJson: '{"different":true}',
          payloadBytes: 18,
        },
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
          { ...record, eventId: "new", receivedAt: 99_000_000 },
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
    for (const conflict of [
      { eventDataJson: '{"conflict":true}' },
      { eventName: "other" },
      { occurredAt: 9 },
      { visitId: null, sessionId: "s" },
    ] satisfies Partial<M3EventRecord>[]) {
      expect(() =>
        writer.planBatch([record, { ...record, ...conflict }], { sitePk: 1 }),
      ).toThrow("conflicting_event_id");
    }
    expect(() =>
      writer.planBatch(
        Array.from({ length: 65 }, () => record),
        { sitePk: 1 },
      ),
    ).toThrow("m3_batch_row_budget");
    expect(() =>
      writer.planBatch(
        Array.from({ length: 5 }, (_, i) => ({
          ...record,
          eventId: "big-" + i,
          payloadBytes: 16 * 1024,
        })),
        { sitePk: 1 },
      ),
    ).toThrow("m3_batch_payload_budget");
  });
});
