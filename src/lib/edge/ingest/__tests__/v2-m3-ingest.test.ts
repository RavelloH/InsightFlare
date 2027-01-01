import { readFileSync } from "node:fs";

import {
  type EventEnvelopeV1,
  SYSTEM_EVENT_IDS,
} from "@insightflare/sdk-core/protocol";
import { describe, expect, it, vi } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { deleteSiteData } from "@/lib/edge/admin/sites/handler";
import { FLUSHED_BUFFER_RETENTION_MS } from "@/lib/edge/ingest/constants";
import { IngestDurableObject } from "@/lib/edge/ingest/durable-object";
import { initializeIngestSqlSchema } from "@/lib/edge/ingest/schema";
import { quarantineInvalidEvent } from "@/lib/edge/ingest/v2/control";
import { D1FlushCoordinator } from "@/lib/edge/ingest/v2/d1-flush";
import type { PlannedEvent } from "@/lib/edge/ingest/v2/d1-planner";
import { LogDoEngine, type LogDoHost } from "@/lib/edge/ingest/v2/engine";
import { LogDoStorageEngine } from "@/lib/edge/ingest/v2/engine-storage";
import {
  jsonSemanticEqual,
  preflightEvents,
} from "@/lib/edge/ingest/v2/event-preflight";
import type { EventRecordV4 } from "@/lib/edge/ingest/v2/lines";
import { importV1, prepareV1Migration } from "@/lib/edge/ingest/v2/migrate-v1";
import { rollbackToV1 } from "@/lib/edge/ingest/v2/rollback-v1";
import {
  DELETED_STREAM_EPOCH,
  fenceDeletedSiteStreams,
} from "@/lib/edge/ingest/v2/stream-receipt";
import {
  initializeWalMeta,
  initializeWalSchema,
  readWalRange,
} from "@/lib/edge/ingest/v2/wal";
import type { M3EventRecord } from "@/lib/edge/ingest/v2/writers/event-writer";
import type { Env, NormalizedPageview } from "@/lib/edge/types";

import { D1Harness, DurableSqlHarness } from "./v2-harness";

function database() {
  const d1 = new D1Harness();
  d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
  d1.db.exec(
    "INSERT INTO site_identities (site_pk, site_id) VALUES (1, 'site'), (2, 'other')",
  );
  return { d1, db: createDatabaseRuntime(d1 as unknown as D1Database) };
}

function fact(overrides: Partial<M3EventRecord> = {}): M3EventRecord {
  const eventDataJson = overrides.eventDataJson ?? '{"b":1,"a":0.5}';
  return {
    eventId: "e",
    eventName: "click",
    systemId: null,
    eventDataJson,
    nodeCount: 3,
    payloadBytes: new TextEncoder().encode(eventDataJson).byteLength,
    occurredAt: 1_000,
    receivedAt: 2_000,
    sequence: null,
    source: "browser",
    visitId: "visit",
    sessionId: null,
    visitorId: null,
    userId: null,
    ...overrides,
  };
}

const purchase = (eventId: string, orderId: string, amount = 100) =>
  fact({
    eventId,
    eventName: "@purchase",
    systemId: -1,
    source: "server",
    visitId: null,
    userId: "u",
    eventDataJson: JSON.stringify({
      orderId,
      amountMinor: amount,
      currency: "USD",
    }),
  });

const refund = (eventId: string, refundId: string, amount = 10) =>
  fact({
    eventId,
    eventName: "@refund",
    systemId: -2,
    source: "server",
    visitId: null,
    eventDataJson: JSON.stringify({
      refundId,
      orderId: "o1",
      amountMinor: amount,
      currency: "USD",
    }),
  });

function insertFact(d1: D1Harness, record: M3EventRecord, source?: string) {
  if (record.systemId === null)
    d1.db
      .prepare(
        "INSERT INTO event_names(site_pk,name,created_at) VALUES (1,?,1) ON CONFLICT DO NOTHING",
      )
      .run(record.eventName);
  d1.db
    .prepare(
      `INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,sequence,source,
        visit_id,session_id,visitor_id,user_id,properties_json,node_count,payload_bytes)
      VALUES (1,?,(SELECT id FROM event_names WHERE owner_scope=? AND name=?),?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      record.eventId,
      record.systemId === null ? 1 : 0,
      record.eventName,
      record.occurredAt,
      record.receivedAt,
      record.sequence,
      source ?? record.source,
      record.visitId,
      record.sessionId,
      record.visitorId,
      record.userId,
      record.eventDataJson,
      record.nodeCount,
      record.payloadBytes,
    );
}

const planned = (...records: M3EventRecord[]): PlannedEvent[] =>
  records.map((record, index) => ({ seq: index + 1, record }));

describe("M3 D1 pre-flight classification", () => {
  it("compares JSON semantically, ignoring key order and number spelling", () => {
    expect(
      jsonSemanticEqual({ a: [1, { b: null }] }, { a: [1, { b: null }] }),
    ).toBe(true);
    expect(
      jsonSemanticEqual(
        JSON.parse('{"x":1.0,"y":2}'),
        JSON.parse('{"y":2,"x":1}'),
      ),
    ).toBe(true);
    expect(jsonSemanticEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(jsonSemanticEqual({ a: 1 }, { b: 1 })).toBe(false);
    expect(jsonSemanticEqual([1], { 0: 1 })).toBe(false);
    expect(jsonSemanticEqual([1, 2], [1])).toBe(false);
    expect(jsonSemanticEqual(null, {})).toBe(false);
    expect(jsonSemanticEqual("1", 1)).toBe(false);
  });

  it("classifies transport duplicates (incl. migrated history) and conflicts", async () => {
    const { d1, db } = database();
    try {
      // SQL-migrated history: different member order and number text.
      insertFact(
        d1,
        fact({ eventId: "migrated", eventDataJson: '{"a":0.50,"b":1}' }),
        "unknown",
      );
      insertFact(d1, fact({ eventId: "live" }));
      insertFact(d1, fact({ eventId: "changed" }));
      const result = await preflightEvents(
        db,
        1,
        planned(
          fact({ eventId: "migrated" }),
          fact({ eventId: "live" }),
          fact({ eventId: "changed", eventDataJson: '{"b":2,"a":0.5}' }),
          fact({ eventId: "fresh" }),
          fact({ eventId: "live", occurredAt: 9 }),
        ),
      );
      expect(result.duplicates).toEqual([1, 2]);
      expect(result.conflicts).toEqual([
        {
          seq: 3,
          eventId: "changed",
          error: "conflicting_event_id",
          recordedEventId: null,
        },
        {
          seq: 5,
          eventId: "live",
          error: "conflicting_event_id",
          recordedEventId: null,
        },
      ]);
      expect(await preflightEvents(db, 1, [])).toEqual({
        duplicates: [],
        conflicts: [],
      });
      // Site-scoped: the same id on another site is a new fact.
      expect(
        (await preflightEvents(db, 2, planned(fact({ eventId: "live" }))))
          .duplicates,
      ).toEqual([]);
    } finally {
      d1.close();
    }
  });

  it("enforces business idempotency for purchases and refunds", async () => {
    const { d1, db } = database();
    try {
      insertFact(d1, purchase("p1", "o1"));
      insertFact(d1, refund("r1", "ref-1"));
      const result = await preflightEvents(
        db,
        1,
        planned(
          purchase("p2", "o1"), // same business fact, new eventId
          purchase("p3", "o1", 999), // same order, different amount
          purchase("p4", "o2"), // new order in this plan
          purchase("p5", "o2"), // within-plan duplicate
          purchase("p6", "o2", 1), // within-plan conflict
          refund("r2", "ref-1"), // duplicate partial refund
          refund("r3", "ref-1", 11), // conflicting refund
          refund("r4", "ref-2"), // a second partial refund is new
        ),
      );
      expect(result.duplicates).toEqual([1, 4, 6]);
      expect(result.conflicts).toEqual([
        {
          seq: 2,
          eventId: "p3",
          error: "conflicting_business_event",
          recordedEventId: "p1",
        },
        {
          seq: 5,
          eventId: "p6",
          error: "conflicting_business_event",
          recordedEventId: "p4",
        },
        {
          seq: 7,
          eventId: "r3",
          error: "conflicting_business_event",
          recordedEventId: "r1",
        },
      ]);
      // An existing eventId is decided by transport identity alone.
      expect(
        (await preflightEvents(db, 1, planned(purchase("p1", "o1"))))
          .duplicates,
      ).toEqual([1]);
      // Unless it says the same thing: a redelivery may carry a later time.
      const replayed = await preflightEvents(
        db,
        1,
        planned(
          { ...purchase("p1", "o1"), occurredAt: 9 },
          { ...purchase("p1", "o1", 5), occurredAt: 9 },
        ),
      );
      expect(replayed.duplicates).toEqual([1]);
      expect(replayed.conflicts).toEqual([
        {
          seq: 2,
          eventId: "p1",
          error: "conflicting_event_id",
          recordedEventId: "p1",
        },
      ]);
    } finally {
      d1.close();
    }
  });
});

function pageview(id: string): NormalizedPageview {
  return {
    kind: "pageview",
    siteId: "site",
    visitId: id,
    visitorId: "visitor",
    sessionId: "session",
    previousVisitId: "",
    previousVisitStartedAt: null,
    startedAt: 1_000,
    receivedAt: 1_050,
    pathname: "/page",
    queryString: "",
    hashFragment: "",
    hostname: "example.com",
    title: "",
    referrerUrl: "",
    referrerHost: "",
    utmSource: "",
    utmMedium: "",
    utmCampaign: "",
    utmTerm: "",
    utmContent: "",
    isEU: false,
    country: "US",
    region: "",
    regionCode: "",
    city: "",
    continent: "",
    latitude: null,
    longitude: null,
    postalCode: "",
    metroCode: "",
    timezone: "",
    asOrganization: "",
    uaRaw: "",
    browser: "",
    browserVersion: "",
    os: "",
    osVersion: "",
    deviceType: "desktop",
    screenWidth: null,
    screenHeight: null,
    language: "en",
    userId: "",
    userName: "",
  } as NormalizedPageview;
}

function v4(id: string, overrides: Partial<EventRecordV4> = {}): EventRecordV4 {
  const eventDataJson = overrides.eventDataJson ?? '{"k":1}';
  return {
    v: 4,
    siteId: "site",
    eventId: id,
    eventName: "click",
    eventDataJson,
    nodeCount: 2,
    payloadBytes: new TextEncoder().encode(eventDataJson).byteLength,
    occurredAt: 2_000,
    receivedAt: 2_345,
    sequence: null,
    source: "browser",
    systemId: null,
    visitId: null,
    sessionId: "s",
    visitorId: null,
    userId: null,
    ...overrides,
  };
}

const serverPurchase = (id: string, orderId: string, amount = 100) =>
  v4(id, {
    eventName: "@purchase",
    systemId: -1,
    source: "server",
    sessionId: null,
    eventDataJson: JSON.stringify({
      orderId,
      amountMinor: amount,
      currency: "USD",
    }),
  });

function storageFixture() {
  const storage = new DurableSqlHarness();
  initializeWalSchema(storage);
  initializeWalMeta(storage);
  const engine = new LogDoStorageEngine(storage, () => {});
  return { storage, engine };
}

describe("M3 flush pre-flight loop", () => {
  it.each([true, false])(
    "skips proven duplicates without dirty hours and quarantines conflicts without stalling (conflict noted: %s)",
    async (noted) => {
      const { storage, engine } = storageFixture();
      const { d1, db } = database();
      try {
        d1.db.exec(
          "INSERT INTO event_hourly_aggregation_state(site_pk,aggregated_until_hour) VALUES (1,100)",
        );
        insertFact(d1, purchase("seen", "o1"));
        if (!noted) d1.db.exec("DROP TABLE revenue_conflicts");
        engine.append({
          k: "pv",
          t: 1_050,
          r: pageview("visit"),
          w: 30 * 60_000,
        });
        engine.append({ k: "ev", t: 2_000, r: serverPurchase("retry", "o1") });
        const conflict = engine.append({
          k: "ev",
          t: 2_000,
          r: serverPurchase("other", "o1", 7),
        }).line;
        engine.append({
          k: "ev",
          t: 2_000,
          r: v4("linked", { visitId: "visit", sessionId: null }),
        });
        engine.append({ k: "ev", t: 2_000, r: serverPurchase("new", "o2") });
        const confirmEpoch = vi.fn(async () => {});
        const result = await new D1FlushCoordinator().flush({
          db,
          storage,
          engine,
          sitePk: 1,
          now: () => 3_000,
          confirmEpoch,
        });
        expect(result.pending).toBe(false);
        expect(engine.state.cursor).toBeGreaterThan(conflict.s + 2);
        expect(engine.state.quarantined.get(conflict.s)).toBe(
          "conflicting_business_event",
        );
        expect(
          d1.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
        ).toEqual([
          { event_id: "linked" },
          { event_id: "new" },
          { event_id: "seen" },
        ]);
        // Only the hour of genuinely new facts is invalidated (hour 0).
        expect(
          d1.db.prepare("SELECT hour_bucket FROM event_dirty_hours").all(),
        ).toEqual([{ hour_bucket: 0 }]);
        expect(d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
          { visit_id: "visit" },
        ]);
        const row = storage.db
          .prepare("SELECT err FROM quarantine WHERE s=?")
          .get(conflict.s);
        expect(row).toEqual({ err: "conflicting_business_event" });
        if (noted)
          expect(
            d1.db
              .prepare(
                "SELECT recorded_event_id, order_id, amount_minor FROM revenue_conflicts",
              )
              .all(),
          ).toEqual([
            { recorded_event_id: "seen", order_id: "o1", amount_minor: 7 },
          ]);
        // The conflicting fact survives a restart as quarantined.
        const recovered = new LogDoStorageEngine(storage.restart(), () => {});
        expect(recovered.state.quarantined.has(conflict.s)).toBe(true);
      } finally {
        storage.close();
        d1.close();
      }
    },
  );

  it("does not extend a preflighted prefix when duplicate removal frees batch capacity", async () => {
    const { storage, engine } = storageFixture();
    const { d1, db } = database();
    try {
      insertFact(d1, purchase("seen", "existing"));
      engine.append({
        k: "ev",
        t: 2_000,
        r: serverPurchase("winner", "new-order"),
      });
      let lastChecked = 0;
      for (let i = 0; i < 7; i++) {
        lastChecked = engine.append({
          k: "ev",
          t: 2_000,
          r: serverPurchase(`retry-${i}`, "existing"),
        }).line.s;
      }
      const duplicate = engine.append({
        k: "ev",
        t: 2_000,
        r: serverPurchase("later-duplicate", "new-order"),
      }).line;
      const conflict = engine.append({
        k: "ev",
        t: 2_000,
        r: serverPurchase("later-conflict", "new-order", 999),
      }).line;
      const coordinator = new D1FlushCoordinator();
      const options = {
        db,
        storage,
        engine,
        sitePk: 1,
        now: () => 3_000,
        batchStatements: 9,
        flushStatements: 9,
      };
      const first = await coordinator.flush(options);
      expect(first.cursor).toBe(lastChecked);
      expect(first.pending).toBe(true);
      expect(first.cursor).toBeLessThan(duplicate.s);
      expect(engine.state.quarantined.has(conflict.s)).toBe(false);
      const second = await coordinator.flush(options);
      expect(second.cursor).toBeGreaterThanOrEqual(conflict.s);
      expect(second.pending).toBe(false);
      expect(engine.state.quarantined.get(conflict.s)).toBe(
        "conflicting_business_event",
      );
      expect(
        d1.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      ).toEqual([{ event_id: "seen" }, { event_id: "winner" }]);
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("does not commit an unchecked event when invalid-event retry budget is exhausted", async () => {
    const { storage, engine } = storageFixture();
    const { d1, db } = database();
    try {
      insertFact(d1, purchase("seen", "existing"));
      for (let i = 0; i < 8; i++) {
        engine.append({
          k: "ev",
          t: 2_000,
          r: v4(`invalid-${i}`, { systemId: -1, eventName: "@purchase" }),
        });
      }
      const conflict = engine.append({
        k: "ev",
        t: 2_000,
        r: serverPurchase("conflict", "existing", 999),
      }).line;
      engine.append({
        k: "ev",
        t: 2_000,
        r: serverPurchase("good", "new-order"),
      });
      const coordinator = new D1FlushCoordinator();
      const options = { db, storage, engine, sitePk: 1, now: () => 3_000 };
      expect(await coordinator.flush(options)).toMatchObject({
        batches: 0,
        pending: true,
      });
      expect(engine.state.cursor).toBeLessThan(conflict.s);
      expect(engine.state.quarantined.has(conflict.s)).toBe(false);
      expect(d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "seen" },
      ]);
      expect(await coordinator.flush(options)).toMatchObject({
        pending: false,
      });
      expect(engine.state.quarantined.get(conflict.s)).toBe(
        "conflicting_business_event",
      );
      expect(
        d1.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      ).toEqual([{ event_id: "good" }, { event_id: "seen" }]);
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("isolates a deterministically invalid M3 record with its proven reason", async () => {
    const { storage, engine } = storageFixture();
    const { d1, db } = database();
    try {
      const bad = engine.append({
        k: "ev",
        t: 2_000,
        r: v4("bad", { systemId: -1, eventName: "@purchase" }),
      }).line;
      engine.append({ k: "ev", t: 2_000, r: v4("good") });
      await new D1FlushCoordinator().flush({
        db,
        storage,
        engine,
        sitePk: 1,
        now: () => 3_000,
      });
      expect(engine.state.quarantined.get(bad.s)).toBe(
        "unauthorized_system_event",
      );
      expect(d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "good" },
      ]);
      // A valid M3 record still cannot be quarantined without a proof.
      const good = engine.append({ k: "ev", t: 2_000, r: v4("valid") }).line;
      expect(() =>
        quarantineInvalidEvent(storage, engine.state, good.s, "valid", 4_000),
      ).toThrow();
      expect(
        quarantineInvalidEvent(
          storage,
          engine.state,
          good.s,
          "valid",
          4_000,
          "conflicting_event_id",
        ),
      ).toBe(true);
      expect(engine.state.quarantined.get(good.s)).toBe("conflicting_event_id");
    } finally {
      storage.close();
      d1.close();
    }
  });
});

const now = 1_800_000_000_000;

function engineFixture() {
  const storage = new DurableSqlHarness();
  initializeWalSchema(storage);
  initializeWalMeta(storage);
  const { d1, db } = database();
  const writeDataPoint = vi.fn();
  const sockets: WebSocket[] = [];
  const env = {
    DAILY_SALT_SECRET: "test-secret",
    TRAFFIC_ANALYTICS: { writeDataPoint },
    EVENT_ANALYTICS: { writeDataPoint },
    DB: d1 as unknown as D1Database,
  } as unknown as Env;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const host: LogDoHost = {
    siteId: "site",
    storage,
    env,
    now: Date.now,
    jitterMs: () => 0,
    durable: vi.fn(async () => {}),
    abort: vi.fn(),
    report: vi.fn(),
    resolveDatabase: vi.fn(async () => ({ db, sitePk: 1 })),
    sockets: () => sockets,
  };
  return {
    storage,
    d1,
    db,
    host,
    writeDataPoint,
    engine: new LogDoEngine(host),
    close() {
      clock.mockRestore();
      storage.close();
      d1.close();
    },
  };
}

function envelope(overrides: Partial<EventEnvelopeV1> = {}): EventEnvelopeV1 {
  const properties = overrides.properties ?? '{"plan":"pro"}';
  return {
    v: 1,
    eventId: "srv-1",
    name: "subscription_started",
    systemId: null,
    properties,
    nodeCount: 2,
    payloadBytes: new TextEncoder().encode(properties).byteLength,
    occurredAt: now - 1_000,
    receivedAt: now,
    sequence: null,
    source: "server",
    visitId: null,
    sessionId: null,
    visitorId: null,
    userId: "user-1",
    ...overrides,
  };
}

const events = (body: unknown) =>
  new Request("https://ingest.internal/events", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

describe("LogDO authorized server events", () => {
  it("validates the internal request and persists server facts once", async () => {
    const f = engineFixture();
    try {
      for (const body of [
        "{",
        { siteId: "other", events: [envelope()] },
        { siteId: "site", events: [] },
        { siteId: "site", events: [{ ...envelope(), v: 2 }] },
        { siteId: "site", events: [envelope({ name: "@forged" })] },
        {
          siteId: "site",
          events: [envelope({ name: "@purchase", systemId: -2 })],
        },
        {
          siteId: "site",
          events: [envelope({ visitId: "v", userId: "u" })],
        },
      ])
        expect((await f.engine.ingestEvents(events(body))).status).toBe(400);
      expect(f.engine.storageEngine.state.seq).toBe(0);

      const system = envelope({
        eventId: "pay-1",
        name: "@purchase",
        systemId: -1,
        properties: '{"orderId":"o1","amountMinor":19900,"currency":"CNY"}',
        nodeCount: 4,
      });
      const accepted = await f.engine.ingestEvents(
        events({ siteId: "site", events: [envelope(), system] }),
      );
      expect(accepted.status).toBe(202);
      expect(await accepted.json()).toEqual({
        ok: true,
        results: [
          { eventId: "srv-1", durable: "wal" },
          { eventId: "pay-1", durable: "wal" },
        ],
      });
      const seq = f.engine.storageEngine.state.seq;
      // A retry with the same eventIds is a durable no-op.
      expect(
        (
          await f.engine.ingestEvents(
            events({ siteId: "site", events: [envelope(), system] }),
          )
        ).status,
      ).toBe(202);
      expect(f.engine.storageEngine.state.seq).toBe(seq);
      const lines = readWalRange(f.storage, 1, seq, 16).lines;
      expect(lines.filter((line) => line.k === "ev")).toHaveLength(2);
      expect(f.engine.storageEngine.state.events.get("pay-1")?.system).toBe(
        true,
      );
      // Only the ordinary server event reaches AE; system facts never do.
      expect(f.writeDataPoint).toHaveBeenCalledTimes(1);
      const snapshot = (await f.engine
        .snapshot(new URL("https://internal/snapshot"))
        .json()) as { events: Array<{ eventId?: string }> };
      expect(snapshot.events.map((event) => event.eventId)).not.toContain(
        "pay-1",
      );

      await f.engine.forceFlush();
      expect(
        f.d1.db
          .prepare(
            "SELECT event_id,event_name_id,source,visit_id,user_id,purchase_amount_minor_gen AS amount FROM events ORDER BY event_id",
          )
          .all(),
      ).toEqual([
        {
          event_id: "pay-1",
          event_name_id: -1,
          source: "server",
          visit_id: null,
          user_id: "user-1",
          amount: 19900,
        },
        {
          event_id: "srv-1",
          event_name_id: expect.any(Number),
          source: "server",
          visit_id: null,
          user_id: "user-1",
          amount: null,
        },
      ]);
    } finally {
      f.close();
    }
  });
});

describe("LogDO replayed revenue events", () => {
  const payment = (amountMinor: number, occurredAt = now - 1_000) =>
    envelope({
      eventId: "pay-1",
      name: "@purchase",
      systemId: -1,
      properties: JSON.stringify({
        orderId: "o1",
        amountMinor,
        currency: "USD",
      }),
      nodeCount: 4,
      occurredAt,
    });

  it("notes a replay that changes the amount, but not one that only moves in time", async () => {
    const f = engineFixture();
    try {
      const send = async (event: EventEnvelopeV1) =>
        (
          await f.engine.ingestEvents(
            events({ siteId: "site", events: [event] }),
          )
        ).status;
      const noted = () =>
        f.d1.db
          .prepare(
            "SELECT order_id, amount_minor, recorded_event_id FROM revenue_conflicts",
          )
          .all();

      await send(payment(100));
      await send(payment(100));
      await send(payment(100, now - 500));
      expect(noted()).toEqual([]);

      expect(await send(payment(120))).toBe(202);
      await send(payment(120));
      expect(noted()).toEqual([
        { order_id: "o1", amount_minor: 120, recorded_event_id: "pay-1" },
      ]);

      // The note is best effort: the replay is still accepted without it.
      vi.mocked(f.host.resolveDatabase).mockRejectedValueOnce(new Error("d1"));
      expect(await send(payment(130))).toBe(202);
      expect(noted()).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  it("matches D1 preflight revenue_conflicts rows across hot and cold eventId reuse", async () => {
    const purchaseEnvelope = (
      eventId: string,
      orderId: string,
      amountMinor: number,
      occurredAt = now - 1_000,
    ) =>
      envelope({
        eventId,
        name: "@purchase",
        systemId: SYSTEM_EVENT_IDS["@purchase"],
        properties: JSON.stringify({
          orderId,
          amountMinor,
          currency: "USD",
        }),
        nodeCount: 4,
        occurredAt,
      });

    const refundEnvelope = (
      eventId: string,
      refundId: string,
      amountMinor: number,
      occurredAt = now - 1_000,
    ) =>
      envelope({
        eventId,
        name: "@refund",
        systemId: SYSTEM_EVENT_IDS["@refund"],
        properties: JSON.stringify({
          refundId,
          orderId: "o1",
          amountMinor,
          currency: "USD",
        }),
        nodeCount: 5,
        occurredAt,
      });

    const observationEnvelope = (eventId: string, occurredAt = now - 1_000) =>
      envelope({
        eventId,
        name: "#site_search",
        systemId: SYSTEM_EVENT_IDS["#site_search"],
        source: "browser",
        visitId: null,
        userId: null,
        properties: JSON.stringify({
          method: "form",
          query: "analytics",
        }),
        nodeCount: 3,
        occurredAt,
      });

    const queryConflicts = (f: ReturnType<typeof engineFixture>) =>
      f.d1.db
        .prepare(
          `SELECT event_name_id, order_id, refund_id, currency, amount_minor, occurred_at, recorded_event_id
            FROM revenue_conflicts
            ORDER BY event_name_id, order_id, refund_id, amount_minor`,
        )
        .all();

    const runHot = async (first: EventEnvelopeV1, second: EventEnvelopeV1) => {
      const f = engineFixture();
      try {
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [first] }),
            )
          ).status,
        ).toBe(202);
        expect(f.engine.storageEngine.state.events.has(first.eventId)).toBe(
          true,
        );
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [second] }),
            )
          ).status,
        ).toBe(202);
        return queryConflicts(f);
      } finally {
        f.close();
      }
    };

    const runCold = async (first: EventEnvelopeV1, second: EventEnvelopeV1) => {
      const f = engineFixture();
      const coordinator = new D1FlushCoordinator();
      const afterRetention = now + FLUSHED_BUFFER_RETENTION_MS + 1;
      try {
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [first] }),
            )
          ).status,
        ).toBe(202);
        await coordinator.flush({
          db: f.db,
          storage: f.storage,
          engine: f.engine.storageEngine,
          sitePk: 1,
          now: () => now,
          forceKeys: new Set<string>(),
        });
        f.engine.storageEngine.prune(afterRetention);
        expect(f.engine.storageEngine.state.events.has(first.eventId)).toBe(
          false,
        );
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [second] }),
            )
          ).status,
        ).toBe(202);
        await coordinator.flush({
          db: f.db,
          storage: f.storage,
          engine: f.engine.storageEngine,
          sitePk: 1,
          now: () => afterRetention,
          forceKeys: new Set<string>(),
        });
        return queryConflicts(f);
      } finally {
        f.close();
      }
    };

    const cases: Array<{
      name: string;
      first: EventEnvelopeV1;
      second: EventEnvelopeV1;
      expected: Array<Record<string, unknown>>;
    }> = [
      {
        name: "custom event -> @purchase",
        first: envelope({
          eventId: "shared-custom-purchase",
          name: "checkout_started",
        }),
        second: purchaseEnvelope("shared-custom-purchase", "o1", 250),
        expected: [
          {
            event_name_id: SYSTEM_EVENT_IDS["@purchase"],
            order_id: "o1",
            refund_id: "",
            currency: "USD",
            amount_minor: 250,
            occurred_at: now - 1_000,
            recorded_event_id: null,
          },
        ],
      },
      {
        name: "custom event -> @refund",
        first: envelope({
          eventId: "shared-custom-refund",
          name: "support_ticket",
        }),
        second: refundEnvelope("shared-custom-refund", "r1", 50),
        expected: [
          {
            event_name_id: SYSTEM_EVENT_IDS["@refund"],
            order_id: "o1",
            refund_id: "r1",
            currency: "USD",
            amount_minor: 50,
            occurred_at: now - 1_000,
            recorded_event_id: null,
          },
        ],
      },
      {
        name: "# observation -> @purchase",
        first: observationEnvelope("shared-obs-purchase"),
        second: purchaseEnvelope("shared-obs-purchase", "o2", 400),
        expected: [
          {
            event_name_id: SYSTEM_EVENT_IDS["@purchase"],
            order_id: "o2",
            refund_id: "",
            currency: "USD",
            amount_minor: 400,
            occurred_at: now - 1_000,
            recorded_event_id: null,
          },
        ],
      },
      {
        name: "# observation -> @refund",
        first: observationEnvelope("shared-obs-refund"),
        second: refundEnvelope("shared-obs-refund", "r2", 75),
        expected: [
          {
            event_name_id: SYSTEM_EVENT_IDS["@refund"],
            order_id: "o1",
            refund_id: "r2",
            currency: "USD",
            amount_minor: 75,
            occurred_at: now - 1_000,
            recorded_event_id: null,
          },
        ],
      },
      {
        name: "@refund identical replay with shifted time",
        first: refundEnvelope("shared-refund-same", "r3", 60, now - 2_000),
        second: refundEnvelope("shared-refund-same", "r3", 60, now - 500),
        expected: [],
      },
      {
        name: "@refund changed-amount replay",
        first: refundEnvelope("shared-refund-diff", "r4", 60),
        second: refundEnvelope("shared-refund-diff", "r4", 90),
        expected: [
          {
            event_name_id: SYSTEM_EVENT_IDS["@refund"],
            order_id: "o1",
            refund_id: "r4",
            currency: "USD",
            amount_minor: 90,
            occurred_at: now - 1_000,
            recorded_event_id: "shared-refund-diff",
          },
        ],
      },
      {
        name: "@purchase -> @refund eventId reuse",
        first: purchaseEnvelope("shared-purchase-refund", "o1", 100),
        second: refundEnvelope("shared-purchase-refund", "r5", 100),
        expected: [
          {
            event_name_id: SYSTEM_EVENT_IDS["@refund"],
            order_id: "o1",
            refund_id: "r5",
            currency: "USD",
            amount_minor: 100,
            occurred_at: now - 1_000,
            recorded_event_id: "shared-purchase-refund",
          },
        ],
      },
      {
        name: "@refund -> @purchase eventId reuse",
        first: refundEnvelope("shared-refund-purchase", "r6", 100),
        second: purchaseEnvelope("shared-refund-purchase", "o1", 100),
        expected: [
          {
            event_name_id: SYSTEM_EVENT_IDS["@purchase"],
            order_id: "o1",
            refund_id: "",
            currency: "USD",
            amount_minor: 100,
            occurred_at: now - 1_000,
            recorded_event_id: "shared-refund-purchase",
          },
        ],
      },
      {
        name: "@purchase -> custom event writes no revenue_conflicts row",
        first: purchaseEnvelope("shared-purchase-custom", "o1", 100),
        second: envelope({
          eventId: "shared-purchase-custom",
          name: "checkout_finished",
        }),
        expected: [],
      },
      {
        name: "@purchase -> # observation writes no revenue_conflicts row",
        first: purchaseEnvelope("shared-purchase-obs", "o1", 100),
        second: observationEnvelope("shared-purchase-obs"),
        expected: [],
      },
    ];

    for (const testCase of cases) {
      const hotRows = await runHot(testCase.first, testCase.second);
      const coldRows = await runCold(testCase.first, testCase.second);
      expect(hotRows, `${testCase.name} (hot)`).toEqual(testCase.expected);
      expect(coldRows, `${testCase.name} (cold)`).toEqual(testCase.expected);
      expect(hotRows, `${testCase.name} (hot vs cold)`).toEqual(coldRows);
    }
  });

  it("does not emit a false revenue_conflicts row when a provisional ordinary WAL event shadows a flushed-and-pruned purchase or refund", async () => {
    const scenarios = [
      {
        label: "@purchase",
        eventId: "retained-purchase-x",
        systemId: SYSTEM_EVENT_IDS["@purchase"],
        amountMinor: 250,
        original: envelope({
          eventId: "retained-purchase-x",
          name: "@purchase",
          systemId: SYSTEM_EVENT_IDS["@purchase"],
          properties: JSON.stringify({
            orderId: "o1",
            amountMinor: 250,
            currency: "USD",
          }),
          nodeCount: 4,
          occurredAt: now - 1_000,
        }),
        shadow: envelope({
          eventId: "retained-purchase-x",
          name: "checkout_started",
          occurredAt: now - 500,
        }),
      },
      {
        label: "@refund",
        eventId: "retained-refund-x",
        systemId: SYSTEM_EVENT_IDS["@refund"],
        amountMinor: 75,
        original: envelope({
          eventId: "retained-refund-x",
          name: "@refund",
          systemId: SYSTEM_EVENT_IDS["@refund"],
          properties: JSON.stringify({
            refundId: "r1",
            orderId: "o1",
            amountMinor: 75,
            currency: "USD",
          }),
          nodeCount: 5,
          occurredAt: now - 1_000,
        }),
        shadow: envelope({
          eventId: "retained-refund-x",
          name: "support_ticket",
          occurredAt: now - 500,
        }),
      },
    ];

    for (const scenario of scenarios) {
      const f = engineFixture();
      const coordinator = new D1FlushCoordinator();
      const afterRetention = now + FLUSHED_BUFFER_RETENTION_MS + 1;
      try {
        // 1. Ingest and flush the authoritative business fact, then prune hot retention.
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [scenario.original] }),
            )
          ).status,
        ).toBe(202);
        await coordinator.flush({
          db: f.db,
          storage: f.storage,
          engine: f.engine.storageEngine,
          sitePk: 1,
          now: () => now,
          forceKeys: new Set<string>(),
        });
        f.engine.storageEngine.prune(afterRetention);
        expect(
          f.engine.storageEngine.state.events.has(scenario.eventId),
          `${scenario.label}: pruned from hot retention`,
        ).toBe(false);

        // 2. Ingest an ordinary event with the same eventId into WAL and leave it unflushed.
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [scenario.shadow] }),
            )
          ).status,
        ).toBe(202);
        const provisional = f.engine.storageEngine.state.events.get(
          scenario.eventId,
        );
        expect(provisional).toBeDefined();
        expect(provisional!.seq).toBeGreaterThan(
          f.engine.storageEngine.state.cursor,
        );

        // 3. Replay the exact original business fact, then flush.
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [scenario.original] }),
            )
          ).status,
        ).toBe(202);
        expect(
          f.d1.db.prepare("SELECT * FROM revenue_conflicts").all(),
          `${scenario.label}: no false conflict before flush`,
        ).toEqual([]);

        await coordinator.flush({
          db: f.db,
          storage: f.storage,
          engine: f.engine.storageEngine,
          sitePk: 1,
          now: () => afterRetention,
          forceKeys: new Set<string>(),
        });

        // Confirmed persisted fact is the only row; no conflicts, no duplicate facts, exact aggregates.
        expect(
          f.d1.db.prepare("SELECT * FROM revenue_conflicts").all(),
          `${scenario.label}: no false conflict after flush`,
        ).toEqual([]);
        expect(
          f.d1.db
            .prepare(
              `SELECT event_id, event_name_id, properties_json
                FROM events
                WHERE site_pk = 1`,
            )
            .all(),
          `${scenario.label}: single confirmed fact`,
        ).toEqual([
          {
            event_id: scenario.eventId,
            event_name_id: scenario.systemId,
            properties_json: scenario.original.properties,
          },
        ]);
        expect(
          f.d1.db
            .prepare(
              `SELECT count(*) AS count,
                  sum(CAST(json_extract(properties_json, '$.amountMinor') AS INTEGER)) AS total_amount_minor
                FROM events
                WHERE site_pk = 1 AND event_name_id = ?`,
            )
            .get(scenario.systemId),
          `${scenario.label}: aggregate totals`,
        ).toEqual({
          count: 1,
          total_amount_minor: scenario.amountMinor,
        });
        expect(
          f.engine.storageEngine.state.quarantined.get(provisional!.seq),
          `${scenario.label}: provisional shadow quarantined on flush`,
        ).toBe("conflicting_event_id");
      } finally {
        f.close();
      }
    }
  });

  it("attributes genuine changed-amount conflicts to the confirmed D1 fact and avoids preflight reads on normal writes and identical replays", async () => {
    const f = engineFixture();
    const coordinator = new D1FlushCoordinator();
    const afterRetention = now + FLUSHED_BUFFER_RETENTION_MS + 1;
    const preflightReads: string[] = [];
    const businessPreflightReads: string[] = [];
    const originalAll = f.db.all.bind(f.db);
    vi.spyOn(f.db, "all").mockImplementation((stmt) => {
      if (stmt.tag === "ingest.m3.revenue_conflict.preflight")
        preflightReads.push(stmt.tag);
      if (stmt.tag === "ingest.m3.revenue_conflict.preflight.business")
        businessPreflightReads.push(stmt.tag);
      return originalAll(stmt);
    });

    try {
      const original = envelope({
        eventId: "retained-purchase-changed",
        name: "@purchase",
        systemId: SYSTEM_EVENT_IDS["@purchase"],
        properties: JSON.stringify({
          orderId: "o1",
          amountMinor: 250,
          currency: "USD",
        }),
        nodeCount: 4,
        occurredAt: now - 1_000,
      });
      const changed = envelope({
        eventId: "retained-purchase-changed",
        name: "@purchase",
        systemId: SYSTEM_EVENT_IDS["@purchase"],
        properties: JSON.stringify({
          orderId: "o1",
          amountMinor: 400,
          currency: "USD",
        }),
        nodeCount: 4,
        occurredAt: now - 1_000,
      });
      const shadow = envelope({
        eventId: "retained-purchase-changed",
        name: "checkout_started",
        occurredAt: now - 500,
      });

      // Normal ingest does zero preflight reads.
      await f.engine.ingestEvents(
        events({ siteId: "site", events: [original] }),
      );
      expect(preflightReads).toHaveLength(0);
      expect(businessPreflightReads).toHaveLength(0);

      await coordinator.flush({
        db: f.db,
        storage: f.storage,
        engine: f.engine.storageEngine,
        sitePk: 1,
        now: () => now,
        forceKeys: new Set<string>(),
      });

      // Identical hot replay does zero preflight reads.
      await f.engine.ingestEvents(
        events({ siteId: "site", events: [original] }),
      );
      expect(preflightReads).toHaveLength(0);
      expect(businessPreflightReads).toHaveLength(0);

      // Changed hot collision against a flushed event with its own D1 row uses a
      // single batched event_id lookup and zero business-key lookups.
      await f.engine.ingestEvents(
        events({
          siteId: "site",
          events: [
            envelope({
              ...original,
              properties: JSON.stringify({
                orderId: "o1",
                amountMinor: 300,
                currency: "USD",
              }),
            }),
          ],
        }),
      );
      expect(preflightReads).toHaveLength(1);
      expect(businessPreflightReads).toHaveLength(0);

      // Prune hot retention, then ingest an unflushed shadow event (normal write: 0 preflight reads).
      f.engine.storageEngine.prune(afterRetention);
      await f.engine.ingestEvents(events({ siteId: "site", events: [shadow] }));
      expect(preflightReads).toHaveLength(1);
      expect(businessPreflightReads).toHaveLength(0);

      // Replaying a changed amount against the provisional shadow uses a single batched preflight read
      // and attributes recorded_event_id to the confirmed D1 purchase rather than null.
      await f.engine.ingestEvents(
        events({ siteId: "site", events: [changed] }),
      );
      expect(preflightReads).toHaveLength(2);
      expect(businessPreflightReads).toHaveLength(0);
      expect(
        f.d1.db
          .prepare(
            `SELECT order_id, amount_minor, recorded_event_id
              FROM revenue_conflicts
              ORDER BY amount_minor`,
          )
          .all(),
      ).toEqual([
        {
          order_id: "o1",
          amount_minor: 300,
          recorded_event_id: "retained-purchase-changed",
        },
        {
          order_id: "o1",
          amount_minor: 400,
          recorded_event_id: "retained-purchase-changed",
        },
      ]);

      // After flushing and quarantining the shadow, replaying the identical original purchase
      // against the still-retained quarantined entry still emits no new conflict.
      await coordinator.flush({
        db: f.db,
        storage: f.storage,
        engine: f.engine.storageEngine,
        sitePk: 1,
        now: () => afterRetention,
        forceKeys: new Set<string>(),
      });
      await f.engine.ingestEvents(
        events({ siteId: "site", events: [original] }),
      );
      expect(
        f.d1.db
          .prepare(
            `SELECT order_id, amount_minor, recorded_event_id
              FROM revenue_conflicts
              ORDER BY amount_minor`,
          )
          .all(),
      ).toEqual([
        {
          order_id: "o1",
          amount_minor: 300,
          recorded_event_id: "retained-purchase-changed",
        },
        {
          order_id: "o1",
          amount_minor: 400,
          recorded_event_id: "retained-purchase-changed",
        },
      ]);
      expect(
        f.d1.db
          .prepare(
            `SELECT count(*) AS count,
                sum(CAST(json_extract(properties_json, '$.amountMinor') AS INTEGER)) AS total_amount_minor
              FROM events
              WHERE site_pk = 1 AND event_name_id = ?`,
          )
          .get(SYSTEM_EVENT_IDS["@purchase"]),
      ).toEqual({
        count: 1,
        total_amount_minor: 250,
      });
    } finally {
      f.close();
    }
  });

  it("matches hot and cold conflict attribution for identical and quarantined business-key aliases across purchase and refund", async () => {
    const makePurchase = (
      eventId: string,
      orderId: string,
      amountMinor: number,
    ) =>
      envelope({
        eventId,
        name: "@purchase",
        systemId: SYSTEM_EVENT_IDS["@purchase"],
        properties: JSON.stringify({
          orderId,
          amountMinor,
          currency: "USD",
        }),
        nodeCount: 4,
        occurredAt: now - 1_000,
      });

    const makeRefund = (
      eventId: string,
      refundId: string,
      amountMinor: number,
    ) =>
      envelope({
        eventId,
        name: "@refund",
        systemId: SYSTEM_EVENT_IDS["@refund"],
        properties: JSON.stringify({
          refundId,
          orderId: "o1",
          amountMinor,
          currency: "USD",
        }),
        nodeCount: 5,
        occurredAt: now - 1_000,
      });

    const kinds = [
      {
        label: "@purchase",
        systemId: SYSTEM_EVENT_IDS["@purchase"],
        make: (eventId: string, amountMinor: number, key = "o1") =>
          makePurchase(eventId, key, amountMinor),
        expectedRow: (amountMinor: number, recordedEventId: string | null) => ({
          event_name_id: SYSTEM_EVENT_IDS["@purchase"],
          order_id: "o1",
          refund_id: "",
          currency: "USD",
          amount_minor: amountMinor,
          recorded_event_id: recordedEventId,
        }),
      },
      {
        label: "@refund",
        systemId: SYSTEM_EVENT_IDS["@refund"],
        make: (eventId: string, amountMinor: number, key = "r1") =>
          makeRefund(eventId, key, amountMinor),
        expectedRow: (amountMinor: number, recordedEventId: string | null) => ({
          event_name_id: SYSTEM_EVENT_IDS["@refund"],
          order_id: "o1",
          refund_id: "r1",
          currency: "USD",
          amount_minor: amountMinor,
          recorded_event_id: recordedEventId,
        }),
      },
    ] as const;

    const aliasModes = [
      {
        label: "identical business-key alias",
        aliasAmount: 100,
        expectQuarantined: false,
        expectedConflicts: (
          row: (
            amountMinor: number,
            recordedEventId: string | null,
          ) => Record<string, unknown>,
          eventA: string,
        ) => [row(300, eventA)],
      },
      {
        label: "quarantined conflicting alias",
        aliasAmount: 200,
        expectQuarantined: true,
        expectedConflicts: (
          row: (
            amountMinor: number,
            recordedEventId: string | null,
          ) => Record<string, unknown>,
          eventA: string,
        ) => [row(200, eventA), row(300, eventA)],
      },
    ] as const;

    const runScenario = async (
      kind: (typeof kinds)[number],
      aliasMode: (typeof aliasModes)[number],
      retention: "hot" | "cold",
    ) => {
      const f = engineFixture();
      const coordinator = new D1FlushCoordinator();
      const afterRetention = now + FLUSHED_BUFFER_RETENTION_MS + 1;
      const eventA = `${kind.label.slice(1)}-a`;
      const eventB = `${kind.label.slice(1)}-b`;
      try {
        // 1. Persist event A=100 and flush to D1.
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [kind.make(eventA, 100)] }),
            )
          ).status,
        ).toBe(202);
        await coordinator.flush({
          db: f.db,
          storage: f.storage,
          engine: f.engine.storageEngine,
          sitePk: 1,
          now: () => now,
          forceKeys: new Set<string>(),
        });

        // 2. Submit alias event B (100 or 200) for the same business key and flush.
        expect(
          (
            await f.engine.ingestEvents(
              events({
                siteId: "site",
                events: [kind.make(eventB, aliasMode.aliasAmount)],
              }),
            )
          ).status,
        ).toBe(202);
        await coordinator.flush({
          db: f.db,
          storage: f.storage,
          engine: f.engine.storageEngine,
          sitePk: 1,
          now: () => now,
          forceKeys: new Set<string>(),
        });

        const aliasEntry = f.engine.storageEngine.state.events.get(eventB);
        expect(aliasEntry).toBeDefined();
        expect(
          f.engine.storageEngine.state.quarantined.has(aliasEntry!.seq),
        ).toBe(aliasMode.expectQuarantined);

        if (retention === "cold") {
          f.engine.storageEngine.prune(afterRetention);
          expect(f.engine.storageEngine.state.events.has(eventB)).toBe(false);
        } else {
          expect(f.engine.storageEngine.state.events.has(eventB)).toBe(true);
        }

        // 3. Retry B=300 (hot hits LogDO eventId collision; cold goes through WAL + D1 preflight).
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [kind.make(eventB, 300)] }),
            )
          ).status,
        ).toBe(202);
        if (retention === "cold") {
          await coordinator.flush({
            db: f.db,
            storage: f.storage,
            engine: f.engine.storageEngine,
            sitePk: 1,
            now: () => afterRetention,
            forceKeys: new Set<string>(),
          });
        }

        const conflicts = f.d1.db
          .prepare(
            `SELECT event_name_id, order_id, refund_id, currency, amount_minor, recorded_event_id
              FROM revenue_conflicts
              ORDER BY event_name_id, order_id, refund_id, amount_minor`,
          )
          .all();
        const facts = f.d1.db
          .prepare(
            `SELECT event_id, event_name_id,
                CAST(json_extract(properties_json, '$.amountMinor') AS INTEGER) AS amount_minor
              FROM events
              WHERE site_pk = 1 AND event_name_id = ?
              ORDER BY event_id`,
          )
          .all(kind.systemId);
        return { conflicts, facts, eventA };
      } finally {
        f.close();
      }
    };

    // 8 cases: (purchase | refund) x (identical alias | quarantined alias) x (hot | cold).
    for (const kind of kinds) {
      for (const aliasMode of aliasModes) {
        const hot = await runScenario(kind, aliasMode, "hot");
        const cold = await runScenario(kind, aliasMode, "cold");
        const expected = aliasMode.expectedConflicts(
          kind.expectedRow,
          hot.eventA,
        );
        const label = `${kind.label} / ${aliasMode.label}`;

        expect(hot.conflicts, `${label} (hot conflicts)`).toEqual(expected);
        expect(cold.conflicts, `${label} (cold conflicts)`).toEqual(expected);
        expect(hot.conflicts, `${label} (hot vs cold parity)`).toEqual(
          cold.conflicts,
        );
        expect(hot.facts, `${label} (hot single business fact)`).toEqual([
          {
            event_id: hot.eventA,
            event_name_id: kind.systemId,
            amount_minor: 100,
          },
        ]);
        expect(cold.facts, `${label} (cold single business fact)`).toEqual([
          {
            event_id: cold.eventA,
            event_name_id: kind.systemId,
            amount_minor: 100,
          },
        ]);
      }
    }

    // Additional quarantined alias edge cases:
    // - replaying the persisted amount (100) under quarantined event B is omitted as a duplicate;
    // - replaying an unmatched business key under quarantined event B records recorded_event_id = null.
    const f = engineFixture();
    const coordinator = new D1FlushCoordinator();
    try {
      await f.engine.ingestEvents(
        events({ siteId: "site", events: [makePurchase("pay-a", "o1", 100)] }),
      );
      await coordinator.flush({
        db: f.db,
        storage: f.storage,
        engine: f.engine.storageEngine,
        sitePk: 1,
        now: () => now,
        forceKeys: new Set<string>(),
      });
      await f.engine.ingestEvents(
        events({ siteId: "site", events: [makePurchase("pay-b", "o1", 200)] }),
      );
      await coordinator.flush({
        db: f.db,
        storage: f.storage,
        engine: f.engine.storageEngine,
        sitePk: 1,
        now: () => now,
        forceKeys: new Set<string>(),
      });

      // Same business fingerprint as persisted pay-a -> omitted as duplicate.
      await f.engine.ingestEvents(
        events({ siteId: "site", events: [makePurchase("pay-b", "o1", 100)] }),
      );
      // Different business key not present in D1 -> recorded_event_id is null, never nonexistent pay-b.
      await f.engine.ingestEvents(
        events({ siteId: "site", events: [makePurchase("pay-b", "o2", 300)] }),
      );

      expect(
        f.d1.db
          .prepare(
            `SELECT order_id, amount_minor, recorded_event_id
              FROM revenue_conflicts
              ORDER BY order_id, amount_minor`,
          )
          .all(),
      ).toEqual([
        { order_id: "o1", amount_minor: 200, recorded_event_id: "pay-a" },
        { order_id: "o2", amount_minor: 300, recorded_event_id: null },
      ]);
      expect(
        f.d1.db
          .prepare(
            "SELECT event_id FROM events WHERE site_pk = 1 ORDER BY event_id",
          )
          .all(),
      ).toEqual([{ event_id: "pay-a" }]);
    } finally {
      f.close();
    }
  });

  it("derives canonical pending WAL facts before first flush for same-business-key purchase and refund replays without normal-write D1 reads", async () => {
    const kinds = [
      {
        label: "@purchase",
        systemId: SYSTEM_EVENT_IDS["@purchase"],
        eventA: "preflush-purchase-a",
        eventB: "preflush-purchase-b",
        make: (eventId: string, amountMinor: number) =>
          envelope({
            eventId,
            name: "@purchase",
            systemId: SYSTEM_EVENT_IDS["@purchase"],
            properties: JSON.stringify({
              orderId: "o1",
              amountMinor,
              currency: "USD",
            }),
            nodeCount: 4,
            occurredAt: now - 1_000,
          }),
        expectedRow: (amountMinor: number, recordedEventId: string | null) => ({
          event_name_id: SYSTEM_EVENT_IDS["@purchase"],
          order_id: "o1",
          refund_id: "",
          currency: "USD",
          amount_minor: amountMinor,
          recorded_event_id: recordedEventId,
        }),
      },
      {
        label: "@refund",
        systemId: SYSTEM_EVENT_IDS["@refund"],
        eventA: "preflush-refund-a",
        eventB: "preflush-refund-b",
        make: (eventId: string, amountMinor: number) =>
          envelope({
            eventId,
            name: "@refund",
            systemId: SYSTEM_EVENT_IDS["@refund"],
            properties: JSON.stringify({
              refundId: "r1",
              orderId: "o1",
              amountMinor,
              currency: "USD",
            }),
            nodeCount: 5,
            occurredAt: now - 1_000,
          }),
        expectedRow: (amountMinor: number, recordedEventId: string | null) => ({
          event_name_id: SYSTEM_EVENT_IDS["@refund"],
          order_id: "o1",
          refund_id: "r1",
          currency: "USD",
          amount_minor: amountMinor,
          recorded_event_id: recordedEventId,
        }),
      },
    ] as const;

    for (const kind of kinds) {
      const f = engineFixture();
      const coordinator = new D1FlushCoordinator();
      const d1Reads: string[] = [];
      const originalAll = f.db.all.bind(f.db);
      vi.spyOn(f.db, "all").mockImplementation((stmt) => {
        if (stmt.tag?.startsWith("ingest.m3.revenue_conflict.preflight"))
          d1Reads.push(stmt.tag);
        return originalAll(stmt);
      });
      try {
        // 1. Submit A=100 and B=200 for the same business key; do NOT flush.
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [kind.make(kind.eventA, 100)] }),
            )
          ).status,
        ).toBe(202);
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [kind.make(kind.eventB, 200)] }),
            )
          ).status,
        ).toBe(202);
        // Normal writes perform zero D1 preflight reads.
        expect(d1Reads, `${kind.label}: normal writes zero D1 reads`).toEqual(
          [],
        );

        // Identical hot replay of A=100 also performs zero D1 preflight reads.
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [kind.make(kind.eventA, 100)] }),
            )
          ).status,
        ).toBe(202);
        expect(
          d1Reads,
          `${kind.label}: identical hot replay zero D1 reads`,
        ).toEqual([]);

        // 2. Before flush, submit B=300 then B=100 (same amount as canonical A=100).
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [kind.make(kind.eventB, 300)] }),
            )
          ).status,
        ).toBe(202);
        expect(
          (
            await f.engine.ingestEvents(
              events({ siteId: "site", events: [kind.make(kind.eventB, 100)] }),
            )
          ).status,
        ).toBe(202);

        const queryConflicts = () =>
          f.d1.db
            .prepare(
              `SELECT event_name_id, order_id, refund_id, currency, amount_minor, recorded_event_id
                FROM revenue_conflicts
                ORDER BY event_name_id, order_id, refund_id, amount_minor`,
            )
            .all();

        // Before flush: only 300 -> A; no false conflict for canonical 100, no nonexistent B.
        expect(
          queryConflicts(),
          `${kind.label}: conflicts before flush`,
        ).toEqual([kind.expectedRow(300, kind.eventA)]);

        // 3. Flush D1: only A=100 is persisted; B=200 is quarantined with 200 -> A.
        await coordinator.flush({
          db: f.db,
          storage: f.storage,
          engine: f.engine.storageEngine,
          sitePk: 1,
          now: () => now,
          forceKeys: new Set<string>(),
        });

        expect(
          queryConflicts(),
          `${kind.label}: conflicts after flush`,
        ).toEqual([
          kind.expectedRow(200, kind.eventA),
          kind.expectedRow(300, kind.eventA),
        ]);
        expect(
          f.d1.db
            .prepare(
              `SELECT event_id, event_name_id,
                  CAST(json_extract(properties_json, '$.amountMinor') AS INTEGER) AS amount_minor
                FROM events
                WHERE site_pk = 1 AND event_name_id = ?
                ORDER BY event_id`,
            )
            .all(kind.systemId),
          `${kind.label}: single confirmed business fact A=100`,
        ).toEqual([
          {
            event_id: kind.eventA,
            event_name_id: kind.systemId,
            amount_minor: 100,
          },
        ]);
        const entryB = f.engine.storageEngine.state.events.get(kind.eventB);
        expect(entryB).toBeDefined();
        expect(
          f.engine.storageEngine.state.quarantined.get(entryB!.seq),
          `${kind.label}: B quarantined on flush`,
        ).toBe("conflicting_business_event");
      } finally {
        f.close();
      }
    }

    // Companion pre-first-flush edge case: when earlier WAL event A's eventId
    // already exists in D1 as a flushed-and-pruned non-revenue event, A will be
    // quarantined on flush and B=200 becomes the canonical pending WAL winner.
    const f = engineFixture();
    const coordinator = new D1FlushCoordinator();
    const afterRetention = now + FLUSHED_BUFFER_RETENTION_MS + 1;
    try {
      await f.engine.ingestEvents(
        events({
          siteId: "site",
          events: [
            envelope({
              eventId: "preflush-shadowed-a",
              name: "checkout_started",
              occurredAt: now - 2_000,
            }),
          ],
        }),
      );
      await coordinator.flush({
        db: f.db,
        storage: f.storage,
        engine: f.engine.storageEngine,
        sitePk: 1,
        now: () => now,
        forceKeys: new Set<string>(),
      });
      f.engine.storageEngine.prune(afterRetention);

      // Submit A=@purchase(o1, 100) then B=@purchase(o1, 200) without flushing.
      await f.engine.ingestEvents(
        events({
          siteId: "site",
          events: [
            kinds[0].make("preflush-shadowed-a", 100),
            kinds[0].make("preflush-winner-b", 200),
          ],
        }),
      );
      // Replay B=300 before flush: A will be quarantined by existing non-revenue D1 row,
      // so B=200 is the canonical winner -> 300 -> B.
      await f.engine.ingestEvents(
        events({
          siteId: "site",
          events: [kinds[0].make("preflush-winner-b", 300)],
        }),
      );
      await coordinator.flush({
        db: f.db,
        storage: f.storage,
        engine: f.engine.storageEngine,
        sitePk: 1,
        now: () => afterRetention,
        forceKeys: new Set<string>(),
      });
      expect(
        f.d1.db
          .prepare(
            `SELECT event_name_id, order_id, refund_id, currency, amount_minor, recorded_event_id
              FROM revenue_conflicts
              ORDER BY amount_minor`,
          )
          .all(),
      ).toEqual([
        kinds[0].expectedRow(100, null),
        kinds[0].expectedRow(300, "preflush-winner-b"),
      ]);
      expect(
        f.d1.db
          .prepare(
            `SELECT event_id, CAST(json_extract(properties_json, '$.amountMinor') AS INTEGER) AS amount_minor
              FROM events
              WHERE site_pk = 1 AND event_name_id = ?`,
          )
          .all(SYSTEM_EVENT_IDS["@purchase"]),
      ).toEqual([{ event_id: "preflush-winner-b", amount_minor: 200 }]);
    } finally {
      f.close();
    }
  });
});

describe("LogDO of a deleted site", () => {
  const rows = (f: ReturnType<typeof engineFixture>) =>
    f.d1.db
      .prepare(
        "SELECT (SELECT count(*) FROM events) AS events, (SELECT count(*) FROM revenue_conflicts) AS conflicts",
      )
      .get();

  it("writes nothing it still held and clears its storage", async () => {
    const f = engineFixture();
    f.host.discard = vi.fn(async () => {});
    try {
      await f.engine.ingestEvents(
        events({ siteId: "site", events: [envelope()] }),
      );
      await deleteSiteData(f.host.env, "site");
      await expect(f.engine.forceFlush()).rejects.toThrow("fenced");
      expect(f.host.discard).toHaveBeenCalledTimes(1);
      expect(rows(f)).toEqual({ events: 0, conflicts: 0 });
    } finally {
      f.close();
    }
  });

  it("recognises the deletion from a batch of waiting events", async () => {
    const { storage, engine } = storageFixture();
    const { d1, db } = database();
    try {
      engine.append({
        k: "ev",
        t: 2_000,
        r: {
          siteId: "site",
          eventId: "waiting",
          visitId: "missing",
          eventName: "click",
          eventDataJson: "{}",
          occurredAt: 2_000,
          receivedAt: 2_000,
          sequence: 0,
          userId: "",
          source: "browser",
          sessionId: null,
          visitorId: null,
        },
      });
      const coordinator = new D1FlushCoordinator();
      const flush = () =>
        coordinator.flush({
          db,
          storage,
          engine,
          sitePk: 1,
          now: () => 3_000,
          forceKeys: new Set<string>(),
        });
      await flush();
      expect(engine.state.dependencies.size).toBe(1);
      await fenceDeletedSiteStreams(db, ["site"]);
      await expect(flush()).rejects.toMatchObject({
        name: "StreamEpochFencedError",
        remoteEpoch: DELETED_STREAM_EPOCH,
      });
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("does not note a replay that arrives after the deletion", async () => {
    const f = engineFixture();
    try {
      const payment = (amountMinor: number) => {
        const properties = JSON.stringify({
          orderId: "o1",
          amountMinor,
          currency: "USD",
        });
        return envelope({
          eventId: "pay-1",
          name: "@purchase",
          systemId: -1,
          properties,
          nodeCount: 4,
        });
      };
      const send = (amount: number) =>
        f.engine.ingestEvents(
          events({ siteId: "site", events: [payment(amount)] }),
        );
      await send(100);
      await deleteSiteData(f.host.env, "site");
      await send(120);
      expect(rows(f)).toEqual({ events: 0, conflicts: 0 });
    } finally {
      f.close();
    }
  });

  function v1DeletedSiteFixture(options?: {
    opaqueId?: boolean;
    seedRows?: boolean;
    initialAlarmAt?: number | null;
  }) {
    const now = Date.now();
    const { d1 } = database();
    let storage = new DurableSqlHarness();
    storage.alarmAt =
      options?.initialAlarmAt !== undefined
        ? options.initialAlarmAt
        : now + 60_000;
    const trafficWriteDataPoint = vi.fn();
    const eventWriteDataPoint = vi.fn();
    const makeId = (siteName: string) => {
      const token = `opaque:${siteName}`;
      return {
        ...(options?.opaqueId ? {} : { name: siteName }),
        toString: () => token,
        equals: (other: { toString(): string }) => other.toString() === token,
      };
    };
    const makeState = (targetStorage: DurableSqlHarness) =>
      ({
        id: makeId("site"),
        storage: targetStorage,
        waitUntil: vi.fn(),
        getWebSockets: () => [],
        blockConcurrencyWhile: vi.fn((callback: () => void | Promise<void>) =>
          Promise.resolve(callback()),
        ),
      }) as unknown as DurableObjectState;
    const env = {
      DB: d1 as unknown as D1Database,
      INGEST_DO: {
        idFromName: (siteName: string) => makeId(siteName),
      } as unknown as DurableObjectNamespace,
      DAILY_SALT_SECRET: "test-secret-with-enough-entropy",
      TRAFFIC_ANALYTICS: {
        writeDataPoint: trafficWriteDataPoint,
      } as unknown as AnalyticsEngineDataset,
      EVENT_ANALYTICS: {
        writeDataPoint: eventWriteDataPoint,
      } as unknown as AnalyticsEngineDataset,
    } as Env;
    const object = new IngestDurableObject(makeState(storage), env);
    if (options?.seedRows !== false) {
      storage.sql
        .exec(
          `
            INSERT INTO buffered_visits (
              visit_id,
              site_id,
              visitor_id,
              session_id,
              status,
              started_at,
              last_activity_at,
              hidden_at,
              pathname,
              hostname,
              dirty,
              next_due_at,
              flush_due_at,
              created_at,
              updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          "v1-visit-1",
          "site",
          "visitor-1",
          "session-1",
          "complete",
          now - 10_000,
          now - 1_000,
          null,
          "/",
          "example.com",
          1,
          now - 1_000,
          now - 1_000,
          now - 10_000,
          now - 1_000,
        )
        .toArray();
      storage.sql
        .exec(
          `
            INSERT INTO buffered_custom_events (
              event_id,
              site_id,
              visit_id,
              occurred_at,
              received_at,
              sequence,
              event_name,
              event_data_json,
              user_id,
              dirty,
              next_due_at,
              flush_due_at,
              created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
          "v1-event-1",
          "site",
          "v1-visit-1",
          now - 5_000,
          now - 5_000,
          1,
          "signup",
          '{"plan":"pro"}',
          "",
          1,
          now - 1_000,
          now - 1_000,
          now - 5_000,
        )
        .toArray();
    }

    const d1Counts = () =>
      d1.db
        .prepare(
          `SELECT
            (SELECT count(*) FROM visits) AS visits,
            (SELECT count(*) FROM events) AS events`,
        )
        .get();
    const localTables = () =>
      storage.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        )
        .all();
    const bufferedCounts = () => ({
      visits: (
        storage.db
          .prepare("SELECT count(*) AS c FROM buffered_visits")
          .get() as { c: number }
      ).c,
      events: (
        storage.db
          .prepare("SELECT count(*) AS c FROM buffered_custom_events")
          .get() as { c: number }
      ).c,
    });

    return {
      d1,
      get storage() {
        return storage;
      },
      env,
      object,
      trafficWriteDataPoint,
      eventWriteDataPoint,
      d1Counts,
      localTables,
      bufferedCounts,
      restart() {
        storage = storage.restart();
        return {
          storage,
          object: new IngestDurableObject(makeState(storage), env),
        };
      },
      close() {
        storage.close();
        d1.close();
      },
    };
  }

  it("discards V1 buffered storage and alarm on alarm() without writing back to D1", async () => {
    const f = v1DeletedSiteFixture();
    try {
      await deleteSiteData(f.env, "site");
      await f.object.alarm();

      expect(f.d1Counts()).toEqual({ visits: 0, events: 0 });
      expect(f.trafficWriteDataPoint).not.toHaveBeenCalled();
      expect(f.eventWriteDataPoint).not.toHaveBeenCalled();
      expect(f.localTables()).toEqual([]);
      expect(f.storage.alarmAt).toBeNull();

      const flushRes = await f.object.fetch(
        new Request("https://ingest.internal/flush", { method: "POST" }),
      );
      expect(flushRes.status).toBe(200);
      expect(await flushRes.json()).toEqual({ ok: true });

      const reconcileRes = await f.object.fetch(
        new Request("https://ingest.internal/reconcile?diagnostic=summary", {
          method: "POST",
        }),
      );
      expect(reconcileRes.status).toBe(200);
      expect(await reconcileRes.json()).toEqual({ ok: true });

      for (const [method, path] of [
        ["POST", "/ingest"],
        ["POST", "/events"],
        ["GET", "/snapshot"],
        ["GET", "/active"],
        ["GET", "/widget-realtime"],
        ["GET", "/diagnostic"],
        ["GET", "/ws"],
      ] as const) {
        const res = await f.object.fetch(
          new Request(`https://ingest.internal${path}`, { method }),
        );
        expect(res.status, `${method} ${path}`).toBe(410);
      }

      expect(f.d1Counts()).toEqual({ visits: 0, events: 0 });
      expect(f.trafficWriteDataPoint).not.toHaveBeenCalled();
      expect(f.eventWriteDataPoint).not.toHaveBeenCalled();
      expect(f.storage.alarmAt).toBeNull();
    } finally {
      f.close();
    }
  });

  it.each([
    ["POST", "/flush", 200],
    ["POST", "/reconcile?diagnostic=summary", 200],
    ["POST", "/ingest", 410],
  ] as const)(
    "discards V1 storage on first %s %s after site deletion",
    async (method, path, expectedStatus) => {
      const f = v1DeletedSiteFixture();
      try {
        await deleteSiteData(f.env, "site");
        const res = await f.object.fetch(
          new Request(`https://ingest.internal${path}`, { method }),
        );
        expect(res.status).toBe(expectedStatus);
        if (expectedStatus === 200) {
          expect(await res.json()).toEqual({ ok: true });
        }
        expect(f.d1Counts()).toEqual({ visits: 0, events: 0 });
        expect(f.trafficWriteDataPoint).not.toHaveBeenCalled();
        expect(f.eventWriteDataPoint).not.toHaveBeenCalled();
        expect(f.localTables()).toEqual([]);
        expect(f.storage.alarmAt).toBeNull();
      } finally {
        f.close();
      }
    },
  );

  it("retries V1 storage discard on alarm() after a transient storage failure", async () => {
    const f = v1DeletedSiteFixture();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await deleteSiteData(f.env, "site");
      vi.spyOn(f.storage, "deleteAll").mockRejectedValueOnce(
        new Error("transient storage failure"),
      );

      await expect(f.object.alarm()).rejects.toThrow(
        "transient storage failure",
      );
      expect(f.d1Counts()).toEqual({ visits: 0, events: 0 });
      expect(f.trafficWriteDataPoint).not.toHaveBeenCalled();
      expect(f.eventWriteDataPoint).not.toHaveBeenCalled();
      expect(f.storage.alarmAt).not.toBeNull();

      await f.object.alarm();
      expect(f.d1Counts()).toEqual({ visits: 0, events: 0 });
      expect(f.trafficWriteDataPoint).not.toHaveBeenCalled();
      expect(f.eventWriteDataPoint).not.toHaveBeenCalled();
      expect(f.localTables()).toEqual([]);
      expect(f.storage.alarmAt).toBeNull();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      logSpy.mockRestore();
      f.close();
    }
  });

  it.each(["/flush", "/reconcile?diagnostic=summary"] as const)(
    "durably schedules and completes V1 cleanup after request-triggered %s failure and restart without further requests",
    async (path) => {
      const f = v1DeletedSiteFixture({ initialAlarmAt: 1234 });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await deleteSiteData(f.env, "site");
        vi.spyOn(f.storage, "deleteAll").mockRejectedValueOnce(
          new Error("transient storage failure"),
        );

        await expect(
          f.object.fetch(
            new Request(`https://ingest.internal${path}`, { method: "POST" }),
          ),
        ).rejects.toThrow("transient storage failure");

        expect(f.d1Counts()).toEqual({ visits: 0, events: 0 });
        expect(f.trafficWriteDataPoint).not.toHaveBeenCalled();
        expect(f.eventWriteDataPoint).not.toHaveBeenCalled();
        expect(f.bufferedCounts()).toEqual({ visits: 1, events: 1 });
        expect(f.storage.alarmAt).not.toBeNull();
        expect(f.storage.alarmAt!).toBeGreaterThan(1234);

        // Simulate isolate restart with no further external requests; only the
        // durably scheduled recovery alarm fires.
        const restarted = f.restart();
        expect(restarted.storage.alarmAt).not.toBeNull();
        await restarted.object.alarm();

        expect(f.d1Counts()).toEqual({ visits: 0, events: 0 });
        expect(f.trafficWriteDataPoint).not.toHaveBeenCalled();
        expect(f.eventWriteDataPoint).not.toHaveBeenCalled();
        expect(f.localTables()).toEqual([]);
        expect(restarted.storage.alarmAt).toBeNull();
      } finally {
        warnSpy.mockRestore();
        errorSpy.mockRestore();
        logSpy.mockRestore();
        f.close();
      }
    },
  );

  it("retries V1 cleanup on a warm isolate when deleteAlarm fails transiently after deleteAll", async () => {
    const f = v1DeletedSiteFixture({ initialAlarmAt: 1234 });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await deleteSiteData(f.env, "site");
      vi.spyOn(f.storage, "deleteAlarm").mockRejectedValueOnce(
        new Error("transient alarm delete failure"),
      );

      await expect(
        f.object.fetch(
          new Request("https://ingest.internal/flush", { method: "POST" }),
        ),
      ).rejects.toThrow("transient alarm delete failure");

      expect(f.storage.alarmAt).not.toBeNull();
      expect(f.storage.alarmAt!).toBeGreaterThan(1234);
      expect(f.d1Counts()).toEqual({ visits: 0, events: 0 });
      expect(f.trafficWriteDataPoint).not.toHaveBeenCalled();
      expect(f.eventWriteDataPoint).not.toHaveBeenCalled();

      await f.object.alarm();
      expect(f.localTables()).toEqual([]);
      expect(f.storage.alarmAt).toBeNull();
      expect(f.d1Counts()).toEqual({ visits: 0, events: 0 });
      expect(f.trafficWriteDataPoint).not.toHaveBeenCalled();
      expect(f.eventWriteDataPoint).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      logSpy.mockRestore();
      f.close();
    }
  });

  it("durably retries cleanup for an old opaque-ID V1 object after request failure and restart", async () => {
    const f = v1DeletedSiteFixture({ opaqueId: true, initialAlarmAt: 1234 });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await deleteSiteData(f.env, "site");
      vi.spyOn(f.storage, "deleteAll").mockRejectedValueOnce(
        new Error("transient storage failure"),
      );

      await expect(
        f.object.fetch(
          new Request("https://ingest.internal/flush", { method: "POST" }),
        ),
      ).rejects.toThrow("transient storage failure");

      expect(f.bufferedCounts()).toEqual({ visits: 1, events: 1 });
      expect(f.storage.alarmAt).not.toBeNull();
      expect(f.storage.alarmAt!).toBeGreaterThan(1234);
      expect(f.d1Counts()).toEqual({ visits: 0, events: 0 });
      expect(f.trafficWriteDataPoint).not.toHaveBeenCalled();
      expect(f.eventWriteDataPoint).not.toHaveBeenCalled();

      // After restart with no external requests, readLegacySiteId() recovers
      // the site from the still-buffered rows and alarm() finishes cleanup.
      const restarted = f.restart();
      await restarted.object.alarm();

      expect(f.localTables()).toEqual([]);
      expect(restarted.storage.alarmAt).toBeNull();
      expect(f.d1Counts()).toEqual({ visits: 0, events: 0 });
      expect(f.trafficWriteDataPoint).not.toHaveBeenCalled();
      expect(f.eventWriteDataPoint).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      logSpy.mockRestore();
      f.close();
    }
  });

  it("keeps an empty old opaque-ID V1 object idle without D1 queries or forwarding facts", async () => {
    const f = v1DeletedSiteFixture({
      opaqueId: true,
      seedRows: false,
      initialAlarmAt: 1234,
    });
    const prepareSpy = vi.spyOn(f.d1, "prepare");
    try {
      const reconcileRes = await f.object.fetch(
        new Request("https://ingest.internal/reconcile", { method: "POST" }),
      );
      expect(reconcileRes.status).toBe(200);
      expect(await reconcileRes.json()).toEqual({ ok: true });
      expect(f.storage.alarmAt).toBeNull();

      const flushRes = await f.object.fetch(
        new Request("https://ingest.internal/flush", { method: "POST" }),
      );
      expect(flushRes.status).toBe(200);
      expect(await flushRes.json()).toEqual({ ok: true });

      await f.object.alarm();
      expect(f.storage.alarmAt).toBeNull();

      const ingestRes = await f.object.fetch(
        new Request("https://ingest.internal/ingest", { method: "POST" }),
      );
      expect(ingestRes.status).toBe(503);

      expect(prepareSpy).not.toHaveBeenCalled();
      expect(f.d1Counts()).toEqual({ visits: 0, events: 0 });
      expect(f.trafficWriteDataPoint).not.toHaveBeenCalled();
      expect(f.eventWriteDataPoint).not.toHaveBeenCalled();
    } finally {
      prepareSpy.mockRestore();
      f.close();
    }
  });
});

describe("LogDO rollback with M3 events", () => {
  async function migrated() {
    const storage = new DurableSqlHarness();
    initializeIngestSqlSchema(storage.sql);
    const { d1, db } = database();
    const prepared = await prepareV1Migration({
      db,
      siteId: "site",
      sitePk: 1,
      now: 10_000,
    });
    importV1(storage, prepared, 10_000);
    const engine = new LogDoStorageEngine(storage, () => {});
    return { storage, d1, db, engine };
  }

  it("exports linked browser M3 events and defers on unflushed standalone facts", async () => {
    const f = await migrated();
    try {
      f.engine.append({
        k: "pv",
        t: 10_050,
        r: pageview("visit"),
        w: 30 * 60_000,
      });
      f.engine.append({
        k: "ev",
        t: 10_100,
        r: v4("linked", { visitId: "visit", sessionId: null }),
      });
      f.engine.append({ k: "ev", t: 10_100, r: v4("standalone") });
      const input = {
        storage: f.storage,
        engine: f.engine,
        db: f.db,
        siteId: "site",
        sitePk: 1,
        now: 20_000,
      };
      await expect(rollbackToV1(input)).rejects.toThrow(
        "unflushed standalone M3 events",
      );
      await new D1FlushCoordinator().flush({
        db: f.db,
        storage: f.storage,
        engine: f.engine,
        sitePk: 1,
        now: () => 20_000,
      });
      const marker = await rollbackToV1({ ...input, now: 21_000 });
      expect(marker.phase).toBe("v1");
      expect(
        f.storage.db
          .prepare(
            "SELECT event_id,visit_id,sequence,user_id,event_data_json FROM buffered_custom_events ORDER BY event_id",
          )
          .all(),
      ).toEqual([
        {
          event_id: "linked",
          visit_id: "visit",
          sequence: 0,
          user_id: "",
          event_data_json: '{"k":1}',
        },
      ]);
    } finally {
      f.storage.close();
      f.d1.close();
    }
  });
});
