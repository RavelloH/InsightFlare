import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import type { TrafficAnalyticsEnvironment } from "@/lib/edge/analytics-engine";
import {
  insertBufferedCustomEvent,
  insertVisit,
} from "@/lib/edge/ingest/buffer-store";
import { prepareDictionaryUpsertStatement } from "@/lib/edge/ingest/legacy-event-statement-builder";
import {
  pushInitialRealtimeSnapshotFromSource,
  readActiveRealtimeVisits,
  readActiveRealtimeVisitsWithCoverage,
  readRecentRealtimeEvents,
} from "@/lib/edge/ingest/realtime";
import { readRealtimeWidgetAggregate } from "@/lib/edge/ingest/realtime-widget";
import { initializeIngestSqlSchema } from "@/lib/edge/ingest/schema";
import type { SqlBinding } from "@/lib/edge/ingest/sql";
import {
  applyAckLine,
  quarantineInvalidEvent,
  writeReceiptAck,
} from "@/lib/edge/ingest/v2/control";
import { D1FlushCoordinator } from "@/lib/edge/ingest/v2/d1-flush";
import { hasPendingD1Work, planD1Flush } from "@/lib/edge/ingest/v2/d1-planner";
import { consumeDependencies } from "@/lib/edge/ingest/v2/dependency-consumer";
import { LogDoEffects } from "@/lib/edge/ingest/v2/effects";
import { LogDoStorageEngine } from "@/lib/edge/ingest/v2/engine-storage";
import type {
  EventRecordV4,
  LegacyEventRecord,
} from "@/lib/edge/ingest/v2/lines";
import { LogDoMaintenance } from "@/lib/edge/ingest/v2/maintenance";
import { planRetention } from "@/lib/edge/ingest/v2/retention";
import {
  initializeWalMeta,
  initializeWalSchema,
  readWalRange,
} from "@/lib/edge/ingest/v2/wal";
import { ConfirmedDictionaryCache } from "@/lib/edge/ingest/v2/writers/dictionary-batch";
import type { NormalizedPageview } from "@/lib/edge/types";

import { D1Harness, DurableSqlHarness } from "./v2-harness";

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
    title: "Page",
    referrerUrl: "",
    referrerHost: "",
    utmSource: "",
    utmMedium: "",
    utmCampaign: "",
    utmTerm: "",
    utmContent: "",
    isEU: true,
    country: "US",
    region: "",
    regionCode: "",
    city: "",
    continent: "NA",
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

function event(
  id: string,
  visitId: string,
  eventDataJson = '{"button":"buy"}',
): LegacyEventRecord {
  return {
    siteId: "site",
    visitId,
    eventId: id,
    eventName: "click",
    eventDataJson,
    occurredAt: 2_000,
    receivedAt: 2_345,
    sequence: 0,
    userId: "",
    source: "browser",
    sessionId: null,
    visitorId: null,
  };
}

/** An M3 browser/server WAL record (`v: 4`). */
function v4(
  id: string,
  visitId: string | null,
  overrides: Partial<EventRecordV4> = {},
): EventRecordV4 {
  const eventDataJson = overrides.eventDataJson ?? '{"button":"buy"}';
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
    visitId,
    sessionId: null,
    visitorId: null,
    userId: null,
    ...overrides,
  };
}

function setup() {
  const storage = new DurableSqlHarness();
  initializeWalSchema(storage);
  initializeWalMeta(storage);
  const engine = new LogDoStorageEngine(storage, () => {});
  engine.advanceEpoch(1_000);
  const pv = (id: string) =>
    engine.append({ k: "pv", t: 1_050, r: pageview(id), w: 30 * 60_000 });
  const ev = (record: LegacyEventRecord | EventRecordV4) =>
    engine.append({ k: "ev", t: record.receivedAt, r: record });
  const plan = (options: Partial<Parameters<typeof planD1Flush>[0]> = {}) =>
    planD1Flush({
      storage,
      state: engine.state,
      sitePk: 1,
      ...options,
    });
  const ack = (upto: number) =>
    applyAckLine(
      engine.state,
      writeReceiptAck(
        storage,
        engine.state,
        { epoch: 1, to_seq: upto },
        upto,
        3_000,
      ),
    );
  return { storage, engine, pv, ev, plan, ack };
}

describe("LogDO immutable D1 flush planner", () => {
  it("coalesces a Visit, plans a known event only once and freezes the horizon", () => {
    const { storage, engine, pv, ev, plan, ack } = setup();
    try {
      expect(plan().batches).toEqual([]);
      pv("visit");
      ev(event("event", "visit"));
      ev(event("event", "visit"));
      const flush = plan();
      expect(flush.horizon).toBe(4);
      expect(flush.batches).toHaveLength(1);
      const batch = flush.batches[0]!;
      expect([batch.from, batch.to]).toEqual([1, 4]);
      expect(
        batch.statements.filter((s) => s.tag === "ingest.visits.upsert_state"),
      ).toHaveLength(1);
      expect(
        batch.statements.filter((s) => s.tag === "ingest.m3.insert"),
      ).toHaveLength(1);
      expect(Object.isFrozen(batch.statements)).toBe(true);
      const serialized = JSON.stringify(batch);
      engine.append({
        k: "vis",
        t: 4_000,
        r: {
          kind: "visibility",
          siteId: "site",
          visitId: "visit",
          visibilityState: "hidden",
          eventAt: 4_000,
          receivedAt: 4_000,
        },
      });
      expect(JSON.stringify(batch)).toBe(serialized);
      ack(batch.to);
      expect(engine.state.dirtyWatermark.get("visit")).toBe(5);
      const next = plan();
      expect(next.batches[0]?.from).toBe(5);
      expect(
        next.batches[0]?.statements.filter(
          (s) => s.tag === "ingest.visits.upsert_state",
        ),
      ).toHaveLength(1);
      ack(next.batches[0]!.to);
      expect(hasPendingD1Work(engine.state)).toBe(false);
      expect(plan().batches).toEqual([]);
    } finally {
      storage.close();
    }
  });

  it("retains missing-parent events as durable dependencies even after consuming the main interval", () => {
    const { storage, engine, ev, pv, plan, ack } = setup();
    try {
      ev(event("waiting", "late"));
      const flush = plan();
      expect(flush.batches[0]?.statements).toHaveLength(3);
      ack(flush.batches[0]!.to);
      expect(engine.state.dependencies.size).toBe(1);
      expect(plan().batches).toEqual([]);
      pv("late");
      const next = plan();
      expect(
        next.batches
          .flatMap((b) => b.statements)
          .filter((s) => s.tag === "ingest.m3.insert"),
      ).toHaveLength(0);
      expect(engine.state.dependencies.size).toBe(1);
      expect(
        next.batches
          .flatMap((b) => b.statements)
          .filter((s) => s.tag === "ingest.visits.upsert_state"),
      ).toHaveLength(1);
    } finally {
      storage.close();
    }
  });

  it("coalesces M3 facts into bounded multi-row batches within the statement limit", () => {
    const { storage, pv, ev, plan } = setup();
    try {
      pv("visit");
      for (let i = 0; i < 70; i++)
        ev(v4("e" + i, i % 2 ? "visit" : null, { eventName: "n" + (i % 3) }));
      pv("other");
      const flush = plan();
      const events = flush.batches.flatMap((b) =>
        b.statements.filter((s) => s.tag === "ingest.m3.insert"),
      );
      // 70 facts, 7 per INSERT, split across batches at 64 rows.
      expect(flush.events).toHaveLength(70);
      expect(events.length).toBeLessThanOrEqual(11);
      expect(
        events.reduce((n, s) => n + (s.bindings!.length - 1) / 14, 0),
      ).toBe(70);
      for (const batch of flush.batches)
        expect(batch.statements.length).toBeLessThanOrEqual(100);
      expect(
        flush.batches.flatMap((b) =>
          b.statements.filter((s) => s.tag === "ingest.m3.name"),
        ).length,
      ).toBeLessThanOrEqual(flush.batches.length);
      // Statement budget forces a seal before a group would overflow.
      const tight = plan({ batchStatements: 10, flushStatements: 400 });
      for (const batch of tight.batches)
        expect(batch.statements.length).toBeLessThanOrEqual(10);
      expect(tight.events.map((e) => e.record.eventId)).toEqual(
        flush.events.map((e) => e.record.eventId).slice(0, tight.events.length),
      );
    } finally {
      storage.close();
    }
  });

  it("maps pre-M3 WAL events through the documented legacy adapter", () => {
    const { storage, pv, ev, plan } = setup();
    try {
      pv("visit");
      ev({ ...event("legacy", "visit"), eventName: "@purchase", userId: "u" });
      ev({ ...event("legacy-seq", "visit"), sequence: 9 });
      const flush = plan();
      expect(flush.events.map((e) => e.record)).toEqual([
        expect.objectContaining({
          eventId: "legacy",
          eventName: "@purchase",
          systemId: null,
          userId: null,
          sequence: null,
          source: "browser",
          visitId: "visit",
          nodeCount: 2,
        }),
        expect.objectContaining({ eventId: "legacy-seq", sequence: 9 }),
      ]);
    } finally {
      storage.close();
    }
  });

  it("skips proven duplicates and isolates an invalid M3 record", () => {
    const { storage, pv, ev, plan, ack } = setup();
    try {
      pv("visit");
      const dup = ev(v4("dup", "visit")).line;
      ev(v4("new", null, { sessionId: "s" }));
      const skipped = plan({ skip: new Set([dup.s]) });
      expect(skipped.events.map((e) => e.record.eventId)).toEqual(["new"]);
      expect(skipped.batches[0]!.to).toBe(4);
      ack(4);
      const bad = ev(
        v4("bad", null, { systemId: -1, eventName: "@purchase" }),
      ).line;
      expect(plan().invalidEvent).toEqual({
        seq: bad.s,
        eventId: "bad",
        error: "unauthorized_system_event",
      });
    } finally {
      storage.close();
    }
  });

  it("makes bounded prefix progress without clearing a later Visit watermark", () => {
    const { storage, engine, pv, plan, ack } = setup();
    try {
      pv("visit");
      engine.append({
        k: "vis",
        t: 4_000,
        r: {
          kind: "visibility",
          siteId: "site",
          visitId: "visit",
          visibilityState: "hidden",
          eventAt: 4_000,
          receivedAt: 4_000,
        },
      });
      const prefix = plan({ lineBudget: 2 });
      expect(prefix.horizon).toBe(3);
      expect(prefix.batches[0]?.to).toBe(2);
      ack(2);
      expect(engine.state.dirtyWatermark.get("visit")).toBe(3);
      const next = plan();
      expect(next.batches[0]?.from).toBe(3);
      ack(next.batches[0]!.to);
      expect(hasPendingD1Work(engine.state)).toBe(false);
      expect(() => plan({ batchStatements: 3 })).toThrow("budget");
    } finally {
      storage.close();
    }
  });

  it("loads a demoted dirty Visit from its exact cold segment", () => {
    const { storage, engine, pv, plan } = setup();
    try {
      pv("visit");
      engine.demote(["visit"], 1_000 + 31 * 60_000);
      const flush = plan();
      expect(
        flush.batches
          .flatMap((b) => b.statements)
          .filter((s) => s.tag === "ingest.visits.upsert_state"),
      ).toHaveLength(1);
      expect(engine.state.coldDirectory.has("visit")).toBe(true);
    } finally {
      storage.close();
    }
  });
});

describe("LogDO D1 flush coordinator", () => {
  function database() {
    const d1 = new D1Harness();
    d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
    d1.db.exec(
      "INSERT INTO site_identities (site_pk, site_id) VALUES (1, 'site')",
    );
    return { d1, db: createDatabaseRuntime(d1 as unknown as D1Database) };
  }

  it("coalesces M3 facts into one atomic batch and matches per-record writes", async () => {
    const f = setup();
    const merged = database();
    const baseline = database();
    try {
      const { M3EventWriter, m3RecordFromWal } =
        await import("@/lib/edge/ingest/v2/writers/event-writer");
      const { makeStreamBatchPlan } =
        await import("@/lib/edge/ingest/v2/stream-receipt");
      const writer = new M3EventWriter();
      f.pv("visit");
      const records = Array.from({ length: 16 }, (_, i) => ({
        ...event("event-" + i, "visit"),
        receivedAt: 50_000 - i * 1000,
        sequence: i,
      }));
      for (const record of records) f.ev(record);
      const plan = f.plan();
      expect(plan.batches).toHaveLength(1);
      const batch = plan.batches[0]!;
      const visitStatements = batch.statements.filter((s) =>
        s.tag?.startsWith("ingest.visits."),
      );
      expect(visitStatements.length).toBe(2);
      const unmerged = makeStreamBatchPlan({
        sitePk: 1,
        epoch: 1,
        from: batch.from,
        to: batch.to,
        business: [
          ...visitStatements,
          ...records.flatMap((record) => {
            const converted = m3RecordFromWal(record);
            if (!converted.ok) throw new Error(converted.error);
            return writer.planBatch([converted.record], { sitePk: 1 });
          }),
        ],
      });
      // 16 facts: 1 name + 3 guards + dirty + claim + 3 inserts.
      expect(
        batch.statements.filter((s) => s.tag?.startsWith("ingest.m3.")),
      ).toHaveLength(9);
      expect(unmerged.statements.length - batch.statements.length).toBe(71);
      for (const f of [merged, baseline])
        f.d1.db.exec(
          "INSERT INTO ingest_streams(site_pk,epoch,to_seq) VALUES(1,1,0)",
        );
      await baseline.db.batch(unmerged.statements);
      merged.d1.db.exec(
        "CREATE TRIGGER fail_last BEFORE INSERT ON events WHEN NEW.event_id='event-15' BEGIN SELECT RAISE(ABORT,'last event fault'); END",
      );
      await expect(merged.db.batch(batch.statements)).rejects.toThrow(
        "last event fault",
      );
      for (const table of ["visits", "events"]) {
        expect(
          merged.d1.db.prepare("SELECT count(*) AS n FROM " + table).get(),
        ).toEqual({ n: 0 });
      }
      expect(
        merged.d1.db
          .prepare("SELECT count(*) AS n FROM event_names WHERE id > 0")
          .get(),
      ).toEqual({ n: 0 });
      expect(
        merged.d1.db.prepare("SELECT to_seq FROM ingest_streams").get(),
      ).toEqual({ to_seq: 0 });
      merged.d1.db.exec("DROP TRIGGER fail_last");
      await merged.db.batch(batch.statements);
      for (const table of ["visits", "event_names", "ingest_streams"]) {
        expect(merged.d1.db.prepare("SELECT * FROM " + table).all()).toEqual(
          baseline.d1.db.prepare("SELECT * FROM " + table).all(),
        );
      }
      const facts = (d1: D1Harness) =>
        d1.db
          .prepare(
            "SELECT event_id,event_name_id,occurred_at,received_at,sequence,visit_id,user_id,properties_json FROM events ORDER BY event_id",
          )
          .all();
      expect(facts(merged.d1)).toEqual(facts(baseline.d1));
      expect(
        merged.d1.db
          .prepare("SELECT created_at FROM event_names WHERE id > 0")
          .get(),
      ).toEqual({ created_at: 50 });
    } finally {
      f.storage.close();
      merged.d1.close();
      baseline.d1.close();
    }
  });
  it("bounds guard bindings and isolates site identities and cache capacity", async () => {
    const { d1, db } = database();
    const cache = new ConfirmedDictionaryCache();
    try {
      // Unit test of the pre-M3 dictionary cache on its own legacy table.
      d1.db.exec(`
        INSERT INTO site_identities (site_pk,site_id) VALUES (2,'other');
        CREATE TABLE custom_event_json_keys (id INTEGER PRIMARY KEY, site_id TEXT NOT NULL,
          key TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          last_seen_at INTEGER NOT NULL, site_pk INTEGER NOT NULL);
        CREATE UNIQUE INDEX idx_keys ON custom_event_json_keys(site_pk, key);
      `);
      const group = Array.from({ length: 205 }, (_, i) =>
        prepareDictionaryUpsertStatement(
          "key",
          "site",
          1,
          "key-" + i + ' / "界😀',
          100,
        ),
      );
      expect(cache.prepare(1, group)).toBe(group);
      await db.batch(group);
      cache.confirm(group);
      const guards = cache.prepare(1, group);
      expect(guards).toHaveLength(3);
      expect(
        guards.every(
          (s) =>
            s.tag === "ingest.v2.dictionary.guard" && s.bindings!.length <= 96,
        ),
      ).toBe(true);
      await db.batch(guards);
      const other = prepareDictionaryUpsertStatement(
        "key",
        "other",
        2,
        String(group[0]!.bindings![2]),
        100,
      );
      expect(cache.prepare(2, [other])).toEqual([other]);
      d1.db
        .prepare(
          'DELETE FROM custom_event_json_keys WHERE site_pk=1 AND "key"=?',
        )
        .run(String(group[204]!.bindings![2]));
      await expect(db.batch(guards)).rejects.toThrow();
      // A bounded FIFO may evict even before the entry count cap, because
      // the aggregate key character budget is independent of the count.
      const many = Array.from({ length: 4100 }, (_, i) =>
        prepareDictionaryUpsertStatement(
          "path",
          "site",
          1,
          "/large-" + i + "x".repeat(100),
          100,
        ),
      );
      cache.confirm(many);
      expect(cache.prepare(1, [many[0]!])).toEqual([many[0]!]);
      expect(cache.prepare(1, [many.at(-1)!])[0]?.tag).toBe(
        "ingest.v2.dictionary.guard",
      );
      cache.clear();
      expect(cache.prepare(1, group)).toBe(group);
    } finally {
      d1.close();
    }
  });

  it("creates an event name once across batches, recovered receipts and restart", async () => {
    const f = setup();
    const { d1, db } = database();
    const calls = vi.spyOn(db, "batch");
    try {
      f.pv("visit");
      f.ev({ ...event("first", "visit"), receivedAt: 50_000 });
      const coordinator = new D1FlushCoordinator();
      const input = {
        db,
        storage: f.storage,
        engine: f.engine,
        sitePk: 1,
        now: () => 60_000,
      };
      d1.loseResponseAfterCommit = true;
      await coordinator.flush(input);
      const first = calls.mock.calls.at(-1)![0];
      expect(first.filter((s) => s.tag === "ingest.m3.name")).toHaveLength(1);
      expect(
        first.filter((s) => s.tag?.startsWith("ingest.dictionary.")),
      ).toHaveLength(0);
      f.ev({ ...event("second", "visit"), receivedAt: 60_000 });
      await coordinator.flush(input);
      const recovered = new LogDoStorageEngine(f.storage.restart(), () => {});
      recovered.append({
        k: "ev",
        t: 70000,
        r: v4("third", "visit", { receivedAt: 70_000 }),
      });
      await new D1FlushCoordinator().flush({
        ...input,
        engine: recovered,
        storage: recovered.walStorage,
      });
      expect(
        d1.db.prepare("SELECT created_at FROM event_names WHERE id > 0").all(),
      ).toEqual([{ created_at: 50 }]);
      expect(
        d1.db.prepare("SELECT event_id FROM events ORDER BY event_pk").all(),
      ).toEqual([
        { event_id: "first" },
        { event_id: "second" },
        { event_id: "third" },
      ]);
    } finally {
      f.storage.close();
      d1.close();
    }
  });
  it("rolls back a failed event batch and replays it without duplicate facts", async () => {
    const f = setup();
    const { d1, db } = database();
    try {
      f.pv("visit");
      f.ev(event("first", "visit"));
      const coordinator = new D1FlushCoordinator();
      const input = {
        db,
        storage: f.storage,
        engine: f.engine,
        sitePk: 1,
        now: () => 6000,
      };
      await coordinator.flush(input);
      const cursor = f.engine.state.cursor;
      d1.db.exec(
        "CREATE TRIGGER fail_second BEFORE INSERT ON events WHEN NEW.event_id='second' BEGIN SELECT RAISE(ABORT,'second fault'); END",
      );
      f.ev(event("second", "visit"));
      await expect(coordinator.flush(input)).rejects.toThrow("second fault");
      expect(f.engine.state.cursor).toBe(cursor);
      expect(d1.db.prepare("SELECT to_seq FROM ingest_streams").get()).toEqual({
        to_seq: cursor,
      });
      expect(
        d1.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      ).toEqual([{ event_id: "first" }]);
      expect(f.engine.state.quarantined.size).toBe(0);
      d1.db.exec("DROP TRIGGER fail_second");
      await coordinator.flush(input);
      expect(
        d1.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      ).toEqual([{ event_id: "first" }, { event_id: "second" }]);
    } finally {
      f.storage.close();
      d1.close();
    }
  });
  it("never carries name creation across a receipt boundary", () => {
    const f = setup();
    try {
      f.pv("visit");
      f.ev({ ...event("first", "visit"), receivedAt: 50_000 });
      f.ev({ ...event("second", "visit"), receivedAt: 10_000 });
      const plan = f.plan({ batchStatements: 10, flushStatements: 100 });
      const eventBatches = plan.batches.filter((b) =>
        b.statements.some((s) => s.tag === "ingest.m3.insert"),
      );
      expect(eventBatches).toHaveLength(2);
      expect(
        eventBatches.map((b) =>
          b.statements
            .find((s) => s.tag === "ingest.m3.name")
            ?.bindings?.slice(2),
        ),
      ).toEqual([[50], [10]]);
    } finally {
      f.storage.close();
    }
  });
  it("isolates only invalid event JSON before receipt advancement and survives restart", async () => {
    const { storage, engine, pv, ev, plan } = setup();
    const { d1, db } = database();
    try {
      pv("visit");
      ev(event("good-before", "visit"));
      const bad = ev(event("bad", "visit", "{")).line;
      ev(event("good-after", "visit"));
      const before = engine.state.seq;
      expect(plan().invalidEvent).toMatchObject({ seq: bad.s, eventId: "bad" });
      expect(engine.state.seq).toBe(before);
      expect(engine.state.quarantined.size).toBe(0);
      const coordinator = new D1FlushCoordinator();
      const confirmEpoch = vi.fn(async () => {});
      const input = {
        db,
        storage,
        engine,
        sitePk: 1,
        now: () => 3000,
        confirmEpoch,
      };
      const result = await coordinator.flush(input);
      expect(result.pending).toBe(false);
      expect(engine.state.cursor).toBeGreaterThanOrEqual(bad.s);
      expect(engine.state.quarantined.has(bad.s)).toBe(true);
      expect(
        d1.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      ).toEqual([{ event_id: "good-after" }, { event_id: "good-before" }]);
      const row = storage.db
        .prepare("SELECT p,err FROM quarantine WHERE s=?")
        .get(bad.s);
      expect(JSON.parse(String(row?.p))).toEqual(bad);
      expect(row?.err).toBeTruthy();
      expect(confirmEpoch).toHaveBeenCalledTimes(2);
      const recovered = new LogDoStorageEngine(storage.restart(), () => {});
      expect(recovered.state.quarantined).toEqual(engine.state.quarantined);
      expect(recovered.state.cursor).toBe(engine.state.cursor);
      expect(recovered.state.events.get("bad")?.waitingForVisit).toBe(false);
      expect(
        recovered.append({ k: "ev", t: 4000, r: event("bad", "visit", "{}") })
          .line,
      ).toMatchObject({ duplicate: true });
      expect(
        (
          await new D1FlushCoordinator().flush({
            ...input,
            engine: recovered,
            storage: recovered.walStorage,
          })
        ).pending,
      ).toBe(false);
      expect(
        storage.db.prepare("SELECT COUNT(*) n FROM quarantine").get(),
      ).toEqual({ n: 1 });
      recovered.prune(31 * 60_000);
      expect(recovered.state.events.has("bad")).toBe(false);
      recovered.checkpoint();
      recovered.collect({
        realtimeSeqs: [],
        inFlightRanges: [],
        coldSegmentIds: [],
        walAfter: 0,
        coldAfter: 0,
        limit: 32,
      });
      expect(
        readWalRange(recovered.walStorage, bad.s, bad.s, 1).lines[0],
      ).toEqual(bad);
      const checkpointed = new LogDoStorageEngine(storage.restart(), () => {});
      expect(checkpointed.state.quarantined.has(bad.s)).toBe(true);
      expect(checkpointed.state.events.has("bad")).toBe(false);
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("atomically rolls back isolation if its WAL append fails and rejects valid payloads", () => {
    const { storage, engine, pv, ev } = setup();
    try {
      pv("visit");
      const good = ev(event("good", "visit")).line;
      const bad = ev(event("bad", "visit", "{")).line;
      const before = engine.state.seq;
      expect(() =>
        quarantineInvalidEvent(storage, engine.state, good.s, "good", 3000),
      ).toThrow("valid LogDO event");
      storage.db.exec(
        "CREATE TRIGGER fail_q BEFORE UPDATE ON wal BEGIN SELECT RAISE(ABORT,'quarantine WAL failure'); END",
      );
      expect(() =>
        quarantineInvalidEvent(storage, engine.state, bad.s, "bad", 3000),
      ).toThrow("quarantine WAL failure");
      expect(
        storage.db.prepare("SELECT COUNT(*) n FROM quarantine").get(),
      ).toEqual({ n: 0 });
      expect(engine.state.seq).toBe(before);
      expect(engine.state.quarantined.size).toBe(0);
      storage.db.exec("DROP TRIGGER fail_q");
      const recovered = new LogDoStorageEngine(storage.restart(), () => {});
      expect(
        quarantineInvalidEvent(
          recovered.walStorage,
          recovered.state,
          bad.s,
          "bad",
          3000,
        ),
      ).toBe(true);
      expect(
        quarantineInvalidEvent(
          recovered.walStorage,
          recovered.state,
          bad.s,
          "bad",
          3001,
        ),
      ).toBe(false);
    } finally {
      storage.close();
    }
  });

  it("bounds local quarantine work per flush and resumes on the next tick", async () => {
    const { storage, engine, pv, ev } = setup();
    const { d1, db } = database();
    try {
      pv("visit");
      for (let i = 0; i < 9; i++) ev(event("bad-" + i, "visit", "{"));
      ev(event("good", "visit"));
      const coordinator = new D1FlushCoordinator();
      const input = { db, storage, engine, sitePk: 1, now: () => 3000 };
      const first = await coordinator.flush(input);
      expect(first.pending).toBe(true);
      expect(first.batches).toBe(0);
      expect(engine.state.quarantined.size).toBe(8);
      expect(engine.state.cursor).toBe(0);
      const second = await coordinator.flush(input);
      expect(second.pending).toBe(false);
      expect(engine.state.quarantined.size).toBe(9);
      expect(d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "good" },
      ]);
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("never quarantines a valid event after a database failure", async () => {
    const { storage, engine, pv, ev } = setup();
    const { d1, db } = database();
    try {
      pv("visit");
      ev(event("valid", "visit"));
      const coordinator = new D1FlushCoordinator();
      const input = { db, storage, engine, sitePk: 1, now: () => 3000 };
      d1.failBeforeBatch = true;
      await expect(coordinator.flush(input)).rejects.toThrow(
        "injected D1 outage",
      );
      expect(engine.state.quarantined.size).toBe(0);
      expect(engine.state.cursor).toBe(0);
      d1.failBeforeBatch = false;
      d1.db.exec(
        "CREATE TRIGGER fail_valid_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'injected SQL constraint'); END",
      );
      await expect(coordinator.flush(input)).rejects.toThrow(
        "injected SQL constraint",
      );
      expect(engine.state.quarantined.size).toBe(0);
      expect(engine.state.cursor).toBe(0);
      d1.db.exec("DROP TRIGGER fail_valid_event");
      await coordinator.flush(input);
      expect(d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "valid" },
      ]);
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("commits actual Visit and Event rows and leaves control-only tails idle", async () => {
    const { storage, engine, pv, ev } = setup();
    const { d1, db } = database();
    try {
      pv("visit");
      ev(event("event", "visit"));
      const coordinator = new D1FlushCoordinator();
      const input = { db, storage, engine, sitePk: 1, now: () => 3_000 };
      const flush = await coordinator.flush(input);
      expect(flush.pending).toBe(false);
      expect(flush.batches).toBe(1);
      expect(d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
        { visit_id: "visit" },
      ]);
      expect(d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "event" },
      ]);
      const before = d1.batchCalls;
      expect((await coordinator.flush(input)).batches).toBe(0);
      expect(d1.batchCalls).toBe(before);
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("confirms the local epoch before registering a D1 fence", async () => {
    const { storage, engine, pv } = setup();
    const { d1, db } = database();
    try {
      pv("visit");
      await expect(
        new D1FlushCoordinator().flush({
          db,
          storage,
          engine,
          sitePk: 1,
          now: () => 3_000,
          confirmEpoch: async () => {
            const restarted = new LogDoStorageEngine(
              storage.restart(),
              () => {},
            );
            expect(restarted.state.epoch).toBe(engine.state.epoch);
            expect(
              d1.db.prepare("SELECT epoch FROM ingest_streams").all(),
            ).toEqual([]);
            throw new Error("epoch confirmation failed");
          },
        }),
      ).rejects.toThrow("epoch confirmation failed");
      expect(d1.batchCalls).toBe(0);
      expect(d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([]);
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("recovers the old owner's committed prefix after local acknowledgement failed", async () => {
    const { storage, engine, pv, ev } = setup();
    const { d1, db } = database();
    try {
      pv("visit");
      ev(event("event", "visit"));
      storage.db.exec(
        "CREATE TRIGGER fail_ack BEFORE UPDATE ON wal WHEN instr(substr(new.p, length(old.p) + 1), '\"k\":\"ack\"') > 0 BEGIN SELECT RAISE(ABORT, 'ack_fault'); END",
      );
      const input = { db, storage, engine, sitePk: 1, now: () => 3_000 };
      await expect(new D1FlushCoordinator().flush(input)).rejects.toThrow(
        "ack_fault",
      );
      expect(engine.state.cursor).toBe(0);
      expect(d1.db.prepare("SELECT to_seq FROM ingest_streams").get()).toEqual({
        to_seq: 4,
      });
      storage.db.exec("DROP TRIGGER fail_ack");
      const restarted = storage.restart();
      const recovered = new LogDoStorageEngine(restarted, () => {});
      const before = d1.batchCalls;
      const flush = await new D1FlushCoordinator().flush({
        ...input,
        storage: restarted,
        engine: recovered,
      });
      expect(flush.cursor).toBe(4);
      expect(flush.pending).toBe(false);
      expect(d1.batchCalls).toBe(before);
      expect(d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "event" },
      ]);
    } finally {
      storage.close();
      d1.close();
    }
  });
});

describe("LogDO dependency flush integration", () => {
  function database() {
    const d1 = new D1Harness();
    d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
    d1.db.exec(
      "INSERT INTO site_identities (site_pk, site_id) VALUES (1, 'site')",
    );
    const seed = (id: string) =>
      d1.db
        .prepare(
          "INSERT INTO visits (visit_id, site_id, site_pk, visitor_id, session_id, status, started_at, last_activity_at, pathname, hostname) VALUES (?, 'site', 1, 'visitor', 'session', 'open', 1000, 1000, '/', 'example.com')",
        )
        .run(id);
    return { d1, db: createDatabaseRuntime(d1 as unknown as D1Database), seed };
  }
  it.each([true, false])(
    "isolates invalid waiting payload without blocking a valid dependency (parent exists: %s)",
    async (hasParent) => {
      const { storage, engine, ev } = setup();
      const { d1, db, seed } = database();
      try {
        if (hasParent) seed("bad-parent");
        seed("good-parent");
        const bad = ev(event("bad-waiting", "bad-parent", "{")).line;
        ev(event("good-waiting", "good-parent"));
        const coordinator = new D1FlushCoordinator();
        const effect = vi.fn();
        await coordinator.flush({
          db,
          storage,
          engine,
          sitePk: 1,
          now: () => 70_000,
          onDependencyReady: effect,
        });
        expect(engine.state.dependencies.size).toBe(0);
        expect(engine.state.pendingEventsByVisit.size).toBe(0);
        expect(engine.state.quarantined.has(bad.s)).toBe(true);
        expect(d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
          { event_id: "good-waiting" },
        ]);
        expect(
          effect.mock.calls.flatMap(([events]) =>
            events.map((e: { record: LegacyEventRecord }) => e.record.eventId),
          ),
        ).toEqual(["good-waiting"]);
        const recovered = new LogDoStorageEngine(storage.restart(), () => {});
        expect(recovered.state.dependencies.size).toBe(0);
        expect(recovered.state.pendingEventsByVisit.size).toBe(0);
        expect(recovered.state.quarantined.has(bad.s)).toBe(true);
      } finally {
        storage.close();
        d1.close();
      }
    },
  );

  it("compares persisted legacy dependency facts semantically before resolving them", async () => {
    const { storage, engine, ev } = setup();
    const { d1, db, seed } = database();
    try {
      seed("persisted");
      d1.db
        .exec(`INSERT INTO event_names(id,site_pk,name,created_at) VALUES (1,1,'click',1);
        INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,received_at,source,visit_id,
          properties_json,node_count,payload_bytes)
        VALUES (1,'migrated',1,2000,2345,'unknown','persisted','{"button":"buy","n":1.0}',3,24),
               (1,'conflict',1,2000,2345,'unknown','persisted','{"button":"other"}',2,18);`);
      const same = ev(
        event("migrated", "persisted", '{"n":1,"button":"buy"}'),
      ).line;
      const conflict = ev(event("conflict", "persisted")).line;
      ev(event("good", "persisted"));
      const onDependencyReady = vi.fn();
      const result = await new D1FlushCoordinator().flush({
        db,
        storage,
        engine,
        sitePk: 1,
        now: () => 70_000,
        onDependencyReady,
      });
      expect(result.pending).toBe(false);
      expect(engine.state.dependencies.size).toBe(0);
      expect(engine.state.quarantined.has(same.s)).toBe(false);
      expect(engine.state.quarantined.get(conflict.s)).toBe(
        "conflicting_event_id",
      );
      expect(
        onDependencyReady.mock.calls.flatMap(([events]) =>
          events.map((e: { record: LegacyEventRecord }) => e.record.eventId),
        ),
      ).toEqual(["good"]);
      expect(
        d1.db
          .prepare(
            "SELECT event_id,properties_json FROM events ORDER BY event_id",
          )
          .all(),
      ).toEqual([
        { event_id: "conflict", properties_json: '{"button":"other"}' },
        { event_id: "good", properties_json: '{"button":"buy"}' },
        { event_id: "migrated", properties_json: '{"button":"buy","n":1.0}' },
      ]);
      const recovered = new LogDoStorageEngine(storage.restart(), () => {});
      expect(recovered.state.quarantined.get(conflict.s)).toBe(
        "conflicting_event_id",
      );
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("flushes a waiting event when its local parent arrives, then recovers the durable outcome", async () => {
    const { storage, engine, pv, ev } = setup();
    const { d1, db } = database();
    try {
      ev(event("waiting", "late"));
      const coordinator = new D1FlushCoordinator();
      const input = { db, storage, engine, sitePk: 1, now: () => 3_000 };
      await coordinator.flush(input);
      expect(engine.state.dependencies.size).toBe(1);
      pv("late");
      const outcome = await coordinator.flush(input);
      expect(outcome.dependencies?.resolved).toBe(1);
      expect(outcome.dependencies?.events.map((e) => e.record.eventId)).toEqual(
        ["waiting"],
      );
      expect(d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "waiting" },
      ]);
      expect(engine.state.dependencies.size).toBe(0);
      const recovered = new LogDoStorageEngine(storage.restart(), () => {});
      expect(recovered.state.dependencies.size).toBe(0);
      expect(recovered.state.events.get("waiting")?.waitingForVisit).toBe(
        false,
      );
      expect(recovered.state.pendingEventsByVisit.size).toBe(0);
    } finally {
      storage.close();
      d1.close();
    }
  });
  it("retries persistently and drops expired missing events and Visit patches", async () => {
    const { storage, engine, ev } = setup();
    const { d1, db } = database();
    try {
      ev(event("missing", "absent"));
      engine.append({
        k: "id",
        t: 2_500,
        r: {
          kind: "identify",
          siteId: "site",
          visitId: "absent",
          userId: "u",
          userName: "",
          receivedAt: 2_500,
        },
      });
      let now = 70_000;
      const coordinator = new D1FlushCoordinator();
      const input = { db, storage, engine, sitePk: 1, now: () => now };
      const first = await coordinator.flush(input);
      expect(first.dependencies?.retried).toBe(2);
      // Two probes, one guard and the five-statement M3 write.
      expect(first.dependencies?.statements).toBe(8);
      expect(d1.batchCalls).toBe(2);
      expect(
        d1.db.prepare("SELECT event_id, visit_id FROM events").all(),
      ).toEqual([{ event_id: "missing", visit_id: "absent" }]);
      const recovered = new LogDoStorageEngine(storage.restart(), () => {});
      expect(
        [...recovered.state.dependencies.values()].map((d) => d.attempts),
      ).toEqual([1, 1]);
      now = 13 * 60 * 60_000;
      const second = await coordinator.flush(input);
      expect(second.dependencies?.orphaned).toBe(2);
      expect(second.dependencies?.retried).toBe(0);
      expect(engine.state.events.has("missing")).toBe(false);
      // The fact outlives its never-arriving Visit: M3 Events are independent.
      expect(d1.db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({
        n: 1,
      });
      expect(engine.state.dependencies.size).toBe(0);
      expect(engine.state.pendingIdentitiesByVisit.size).toBe(0);
      const afterOrphan = new LogDoStorageEngine(storage.restart(), () => {});
      expect(afterOrphan.state.dependencies.size).toBe(0);
      expect(afterOrphan.state.pendingIdentitiesByVisit.size).toBe(0);
    } finally {
      storage.close();
      d1.close();
    }
  });
  it("does not acknowledge a late identity if its D1 parent disappears after probing", async () => {
    const { storage, engine } = setup();
    const { d1, db, seed } = database();
    try {
      seed("persisted");
      engine.append({
        k: "id",
        t: 2500,
        r: {
          kind: "identify",
          siteId: "site",
          visitId: "persisted",
          userId: "u",
          userName: "",
          receivedAt: 2500,
        },
      });
      const coordinator = new D1FlushCoordinator();
      const input = { db, storage, engine, sitePk: 1, now: () => 70_000 };
      await coordinator.flush({ ...input, dependencies: false });
      d1.beforeBatch = () => {
        d1.beforeBatch = null;
        d1.db.exec("DELETE FROM visits WHERE visit_id='persisted'");
      };
      await expect(coordinator.flush(input)).rejects.toThrow();
      expect(engine.state.dependencies.size).toBe(1);
      expect(
        engine.state.pendingIdentitiesByVisit.get("persisted")?.userId,
      ).toBe("u");
      seed("persisted");
      expect((await coordinator.flush(input)).dependencies?.resolved).toBe(1);
      expect(
        d1.db
          .prepare("SELECT user_id FROM visits WHERE visit_id='persisted'")
          .get(),
      ).toEqual({ user_id: "u" });
    } finally {
      storage.close();
      d1.close();
    }
  });
  it("does not drop an expired orphan if its D1 parent appears between probe and commit", async () => {
    const { storage, engine, ev } = setup();
    const { d1, db, seed } = database();
    try {
      ev(event("late", "parent"));
      const coordinator = new D1FlushCoordinator();
      const input = {
        db,
        storage,
        engine,
        sitePk: 1,
        now: () => 13 * 60 * 60_000,
      };
      await coordinator.flush({ ...input, dependencies: false });
      d1.beforeBatch = () => {
        d1.beforeBatch = null;
        seed("parent");
      };
      await expect(coordinator.flush(input)).rejects.toThrow();
      expect(engine.state.events.has("late")).toBe(true);
      expect(engine.state.dependencies.size).toBe(1);
      expect((await coordinator.flush(input)).dependencies?.resolved).toBe(1);
      expect(d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "late" },
      ]);
    } finally {
      storage.close();
      d1.close();
    }
  });
  it("writes only current dependencies in one atomic batch", async () => {
    const { storage, engine, ev } = setup();
    const { d1, db, seed } = database();
    try {
      seed("persisted");
      ev({ ...event("one", "persisted"), receivedAt: 50_000 });
      ev({ ...event("two", "persisted"), receivedAt: 40_000 });
      const coordinator = new D1FlushCoordinator();
      const input = { db, storage, engine, sitePk: 1, now: () => 120_000 };
      await coordinator.flush({ ...input, dependencies: false });
      const result = await coordinator.flush(input);
      expect(result.dependencies?.resolved).toBe(2);
      // Two probes + one guard + 2 × (5 M3 statements + 1 activity update).
      expect(result.dependencies?.statements).toBe(15);
      expect(engine.state.dependencies.size).toBe(0);
      expect(
        d1.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      ).toEqual([{ event_id: "one" }, { event_id: "two" }]);
      expect(
        d1.db
          .prepare("SELECT count(*) AS n FROM event_names WHERE id > 0")
          .get(),
      ).toEqual({ n: 1 });
    } finally {
      storage.close();
      d1.close();
    }
  });
  it("writes main and dependency facts without any legacy dictionary statement", async () => {
    const f = setup();
    const { d1, db, seed } = database();
    const calls = vi.spyOn(db, "batch");
    try {
      f.pv("visit");
      f.ev(event("first", "visit"));
      const coordinator = new D1FlushCoordinator();
      const input = {
        db,
        storage: f.storage,
        engine: f.engine,
        sitePk: 1,
        now: () => 120_000,
      };
      await coordinator.flush(input);
      seed("persisted");
      f.ev(event("waiting", "persisted"));
      calls.mockClear();
      const result = await coordinator.flush(input);
      expect(result.dependencies?.resolved).toBe(1);
      const dependency = calls.mock.calls.find(([ss]) =>
        ss.some((s) => s.tag === "ingest.v2.dependency.guard"),
      )![0];
      expect(
        dependency.filter(
          (s) =>
            s.tag?.startsWith("ingest.dictionary.") ||
            s.tag === "ingest.v2.dictionary.guard",
        ),
      ).toHaveLength(0);
      expect(
        dependency.filter((s) => s.tag === "ingest.m3.insert"),
      ).toHaveLength(1);
      expect(
        d1.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      ).toEqual([{ event_id: "first" }, { event_id: "waiting" }]);
      expect(
        d1.db
          .prepare("SELECT count(*) AS n FROM event_names WHERE id > 0")
          .get(),
      ).toEqual({ n: 1 });
    } finally {
      f.storage.close();
      d1.close();
    }
  });
  it("counts dependency probes against the D1 statement budget", async () => {
    const { storage, engine, ev } = setup();
    const { d1, db } = database();
    try {
      ev(event("waiting", "absent"));
      const coordinator = new D1FlushCoordinator();
      const input = { db, storage, engine, sitePk: 1, now: () => 3_000 };
      await coordinator.flush({ ...input, dependencies: false });
      const callsBefore = d1.batchCalls;
      const tooSmall = await consumeDependencies({
        db,
        storage,
        state: engine.state,
        sitePk: 1,
        now: 70_000,
        statementBudget: 2,
        allowOversized: false,
      });
      expect(tooSmall.statements).toBe(0);
      expect(d1.batchCalls).toBe(callsBefore);
      expect(engine.state.dependencies.size).toBe(1);

      const fullyBudgeted = await consumeDependencies({
        db,
        storage,
        state: engine.state,
        sitePk: 1,
        now: 70_000,
        statementBudget: 8,
        allowOversized: false,
      });
      // Two probes, one guard and the immediate five-statement M3 write.
      expect(fullyBudgeted.statements).toBe(8);
      expect(fullyBudgeted.retried).toBe(1);
      expect(d1.batchCalls).toBe(callsBefore + 1);
      expect(d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "waiting" },
      ]);
    } finally {
      storage.close();
      d1.close();
    }
  });
  it("recovers a lost dependency write response without repeating dictionary writes", async () => {
    const { storage, engine, ev } = setup();
    const { d1, db, seed } = database();
    try {
      seed("persisted");
      ev(event("event", "persisted"));
      let now = 3_000;
      const coordinator = new D1FlushCoordinator();
      const onDependencyReady = vi.fn();
      const input = {
        db,
        storage,
        engine,
        sitePk: 1,
        now: () => now,
        onDependencyReady,
      };
      await coordinator.flush(input);
      now = 70_000;
      d1.beforeBatch = () => {
        expect(onDependencyReady).toHaveBeenCalledTimes(1);
      };
      d1.loseResponseAfterCommit = true;
      await expect(coordinator.flush(input)).rejects.toThrow(
        "lost D1 response",
      );
      expect(onDependencyReady).toHaveBeenCalledTimes(1);
      expect(engine.state.dependencies.size).toBe(1);
      expect(d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "event" },
      ]);
      d1.db.exec("UPDATE event_names SET created_at = 500 WHERE id > 0");
      const recovered = new LogDoStorageEngine(storage.restart(), () => {});
      const outcome = await new D1FlushCoordinator().flush({
        ...input,
        storage: storage.restart(),
        engine: recovered,
      });
      expect(outcome.dependencies?.resolved).toBe(1);
      expect(onDependencyReady).toHaveBeenCalledTimes(1);
      expect(
        d1.db.prepare("SELECT created_at FROM event_names WHERE id > 0").get(),
      ).toEqual({ created_at: 500 });
      expect(d1.db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({
        n: 1,
      });
      expect(recovered.state.dependencies.size).toBe(0);
      expect(
        d1.db.prepare("SELECT last_activity_at FROM visits").get(),
      ).toEqual({ last_activity_at: 2000 });
    } finally {
      storage.close();
      d1.close();
    }
  });
  it("projects a confirmed D1-only event activity update into the visitor candidate", async () => {
    const { storage, engine, ev } = setup();
    const { d1, db, seed } = database();
    try {
      seed("persisted");
      d1.db
        .prepare(
          "UPDATE visits SET session_id = 'session-old' WHERE visit_id = 'persisted'",
        )
        .run();
      engine.state.detachedVisitorCandidates.set("persisted", {
        siteId: "site",
        visitorId: "visitor",
        visitId: "persisted",
        sessionId: "session-old",
        status: "open",
        lastActivityAt: 1_000,
        startedAt: 1_000,
        hostname: "example.com",
        pathname: "/",
        queryString: "",
        hashFragment: "",
        country: "",
        source: "persisted",
      });
      engine.indexes.syncDetachedCandidate("persisted");
      engine.checkpoint();

      ev({
        ...event("late", "persisted"),
        occurredAt: 1_861_000,
        receivedAt: 1_861_000,
      });
      let now = 1_861_000;
      const coordinator = new D1FlushCoordinator();
      const input = {
        db,
        storage,
        engine,
        sitePk: 1,
        now: () => now,
        onCandidateChange: (id: string) =>
          engine.indexes.syncDetachedCandidate(id),
      };
      await coordinator.flush(input);
      now = 1_921_000;
      const outcome = await coordinator.flush(input);

      expect(outcome.dependencies?.resolved).toBe(1);
      expect(
        d1.db.prepare("SELECT last_activity_at FROM visits").get(),
      ).toEqual({ last_activity_at: 1_861_000 });
      expect(
        engine.state.detachedVisitorCandidates.get("persisted"),
      ).toMatchObject({ lastActivityAt: 1_861_000, sessionId: "session-old" });
      expect(
        engine.indexes.findVisitor({
          siteId: "site",
          visitorId: "visitor",
          visitId: "next",
          startedAt: 1_861_050,
          sessionWindowMs: 30 * 60_000,
        })?.candidate.sessionId,
      ).toBe("session-old");

      const recovered = new LogDoStorageEngine(storage.restart(), () => {});
      expect(
        recovered.indexes.findVisitor({
          siteId: "site",
          visitorId: "visitor",
          visitId: "next",
          startedAt: 1_861_050,
          sessionWindowMs: 30 * 60_000,
        })?.candidate.sessionId,
      ).toBe("session-old");
    } finally {
      storage.close();
      d1.close();
    }
  });
  it("does not project event time when an existing D1 event caused no activity update", async () => {
    const { storage, engine, ev } = setup();
    const { d1, db, seed } = database();
    try {
      seed("persisted");
      d1.db.exec(`
        INSERT INTO event_names (id, site_pk, name, created_at) VALUES (1, 1, 'click', 1);
        INSERT INTO events (
          event_id, site_pk, visit_id, event_name_id, occurred_at, received_at,
          source, properties_json, node_count, payload_bytes
        ) VALUES ('already-there', 1, 'persisted', 1, 1861000, 1861000, 'unknown', '{"button":"buy"}', 2, 16);
      `);
      engine.state.detachedVisitorCandidates.set("persisted", {
        siteId: "site",
        visitorId: "visitor",
        visitId: "persisted",
        sessionId: "session",
        status: "open",
        lastActivityAt: 1_000,
        startedAt: 1_000,
        hostname: "example.com",
        pathname: "/",
        queryString: "",
        hashFragment: "",
        source: "persisted",
      });
      engine.indexes.syncDetachedCandidate("persisted");
      engine.checkpoint();
      ev({
        ...event("already-there", "persisted"),
        occurredAt: 1_861_000,
        receivedAt: 1_861_000,
      });

      let now = 1_861_000;
      const coordinator = new D1FlushCoordinator();
      const input = {
        db,
        storage,
        engine,
        sitePk: 1,
        now: () => now,
        onCandidateChange: (id: string) =>
          engine.indexes.syncDetachedCandidate(id),
      };
      await coordinator.flush(input);
      now = 1_921_000;
      const outcome = await coordinator.flush(input);

      expect(outcome.dependencies?.resolved).toBe(1);
      expect(
        engine.state.detachedVisitorCandidates.get("persisted"),
      ).toMatchObject({ lastActivityAt: 1_000 });
      expect(
        engine.indexes.findVisitor({
          siteId: "site",
          visitorId: "visitor",
          visitId: "next",
          startedAt: 1_861_050,
          sessionWindowMs: 30 * 60_000,
        }),
      ).toBeNull();
    } finally {
      storage.close();
      d1.close();
    }
  });
  it("queues dependency effects before D1 and deduplicates an in-instance retry", async () => {
    const { storage, engine, ev } = setup();
    const { d1, db, seed } = database();
    let now = 3_000;
    try {
      seed("persisted");
      ev(event("event", "persisted"));
      await new D1FlushCoordinator().flush({
        db,
        storage,
        engine,
        sitePk: 1,
        now: () => now,
        dependencies: false,
      });
      let delivered = 0;
      const prepareDependencyEffects = vi.fn(() => async () => {
        delivered += 1;
      });
      const maintenance = new LogDoMaintenance({
        engine,
        storage,
        now: () => now,
        jitterMs: () => 0,
        resolveDatabase: async () => ({ db, sitePk: 1 }),
        durable: async () => {},
        prepareDependencyEffects,
        report: vi.fn(),
      });

      now = 70_000;
      let failed = false;
      d1.beforeBatch = () => {
        expect(delivered).toBe(1);
        if (!failed) {
          failed = true;
          throw new Error("injected D1 outage");
        }
      };
      await maintenance.run();
      expect(prepareDependencyEffects).toHaveBeenCalledTimes(1);
      now = 140_000;
      await maintenance.forceFlush();
      expect(prepareDependencyEffects).toHaveBeenCalledTimes(1);
      expect(delivered).toBe(1);
      expect(d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "event" },
      ]);
    } finally {
      storage.close();
      d1.close();
    }
  });
  it("fences dependency writes after a newer owner acquires the stream", async () => {
    const { storage, engine, ev } = setup();
    const { d1, db, seed } = database();
    try {
      seed("persisted");
      ev(event("fenced", "persisted"));
      let now = 3_000;
      const coordinator = new D1FlushCoordinator();
      const input = { db, storage, engine, sitePk: 1, now: () => now };
      await coordinator.flush(input);
      now = 70_000;
      d1.beforeBatch = () => {
        d1.beforeBatch = null;
        d1.db.exec(
          "UPDATE ingest_streams SET epoch = epoch + 1 WHERE site_pk = 1",
        );
      };
      await expect(coordinator.flush(input)).rejects.toThrow();
      expect(engine.state.dependencies.size).toBe(1);
      expect(d1.db.prepare("SELECT event_id FROM events").all()).toEqual([]);
      expect(
        new LogDoStorageEngine(storage.restart(), () => {}).state.dependencies
          .size,
      ).toBe(1);
    } finally {
      storage.close();
      d1.close();
    }
  });

  it("does not reapply a superseded identity when its parent absorbed a newer revision", async () => {
    const { storage, engine, pv } = setup();
    const { d1, db } = database();
    try {
      const identify = (userId: string, at: number) =>
        engine.append({
          k: "id",
          t: at,
          r: {
            kind: "identify",
            siteId: "site",
            visitId: "late",
            userId,
            userName: "",
            receivedAt: at,
          },
        });
      identify("old", 1_000);
      pv("late");
      identify("new", 2_000);
      const outcome = await new D1FlushCoordinator().flush({
        db,
        storage,
        engine,
        sitePk: 1,
        now: () => 3_000,
      });
      expect(outcome.dependencies?.resolved).toBe(1);
      expect(d1.db.prepare("SELECT user_id FROM visits").get()).toEqual({
        user_id: "new",
      });
      expect(engine.state.dependencies.size).toBe(0);
    } finally {
      storage.close();
      d1.close();
    }
  });
  it("writes D1-only identity and performance and persists the latest dependency revision across an await", async () => {
    const { storage, engine } = setup();
    const { d1, db, seed } = database();
    try {
      seed("persisted");
      const identify = (userId: string, at: number) =>
        engine.append({
          k: "id",
          t: at,
          r: {
            kind: "identify",
            siteId: "site",
            visitId: "persisted",
            userId,
            userName: "",
            receivedAt: at,
          },
        });
      identify("first", 1_000);
      engine.append({
        k: "leave",
        t: 2_000,
        r: {
          kind: "leave",
          siteId: "site",
          visitId: "missing",
          performanceVisitId: "persisted",
          receivedAt: 2_000,
          leaveAt: 2_000,
          durationMs: null,
          exitReason: "",
          performance: { lcp: 123 },
        },
      });
      let now = 3_000;
      const coordinator = new D1FlushCoordinator();
      const input = { db, storage, engine, sitePk: 1, now: () => now };
      await coordinator.flush(input);
      now = 70_000;
      d1.beforeBatch = () => {
        d1.beforeBatch = null;
        identify("newest", now);
      };
      await coordinator.flush(input);
      expect(
        engine.state.pendingIdentitiesByVisit.get("persisted")?.userId,
      ).toBe("newest");
      expect(d1.db.prepare("SELECT perf_lcp_ms FROM visits").get()).toEqual({
        perf_lcp_ms: 123,
      });
      now = 140_000;
      await coordinator.flush(input);
      expect(
        d1.db.prepare("SELECT user_id, user_name FROM visits").get(),
      ).toEqual({ user_id: "newest", user_name: null });
      expect(engine.state.dependencies.size).toBe(0);
    } finally {
      storage.close();
      d1.close();
    }
  });
});

describe("LogDO maintenance integration", () => {
  function fixture() {
    const { storage, engine } = setup();
    const d1 = new D1Harness();
    d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
    d1.db.exec(
      "INSERT INTO site_identities (site_pk, site_id) VALUES (1, 'site')",
    );
    const db = createDatabaseRuntime(d1 as unknown as D1Database);
    let now = 1_050;
    const at = (value: number) => {
      now = value;
    };
    const report = vi.fn();
    const durable = vi.fn(async () => {});
    const effects = vi.fn(async () => {});
    const resolveDatabase = vi.fn(async () => ({ db, sitePk: 1 }));
    const maintenance = new LogDoMaintenance({
      storage,
      engine,
      resolveDatabase,
      now: () => now,
      jitterMs: () => 0,
      durable,
      effects,
      report,
      dependencyEffects: async () => {},
    });
    const alarm = async () => {
      storage.alarmAt = null;
      await maintenance.run();
    };
    return {
      storage,
      engine,
      d1,
      db,
      at,
      report,
      durable,
      effects,
      resolveDatabase,
      maintenance,
      alarm,
    };
  }
  it("schedules once for a burst and confirms durability before effects", async () => {
    const f = fixture();
    try {
      f.effects.mockImplementation(async () => {
        expect(f.durable).toHaveBeenCalled();
        expect(f.storage.alarmAt).toBe(61_050);
      });
      await f.maintenance.ingest({
        k: "pv",
        t: 1_050,
        r: pageview("one"),
        w: 30 * 60_000,
      });
      const writes = f.storage.alarmWrites;
      await f.maintenance.ingest({
        k: "pv",
        t: 1_050,
        r: pageview("two"),
        w: 30 * 60_000,
      });
      expect(f.storage.alarmWrites).toBe(writes);
      expect(f.resolveDatabase).not.toHaveBeenCalled();
      f.at(61_050);
      await f.alarm();
      expect(f.d1.db.prepare("SELECT count(*) AS n FROM visits").get()).toEqual(
        { n: 2 },
      );
      expect(f.engine.state.dirtyWatermark.size).toBe(0);
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      f.storage.close();
      f.d1.close();
    }
  });
  it("finalizes hidden Visits and expires sessions during D1 retry backoff", async () => {
    const f = fixture();
    try {
      await f.maintenance.ingest({
        k: "pv",
        t: 1_050,
        r: pageview("hidden"),
        w: 30 * 60_000,
      });
      f.at(1_100);
      await f.maintenance.ingest({
        k: "vis",
        t: 1_100,
        r: {
          kind: "visibility",
          siteId: "site",
          visitId: "hidden",
          visibilityState: "hidden",
          eventAt: 1_100,
          receivedAt: 1_100,
        },
      });
      f.d1.failBeforeBatch = true;
      f.at(61_050);
      await f.alarm();
      expect(f.report.mock.calls[0]?.[0]).toBe("d1");
      // Repeated failed attempts grow the retry deadline past hidden expiry.
      for (const time of [
        91_050, 151_050, 271_050, 511_050, 991_050, 1_791_050,
      ]) {
        f.at(time);
        await f.alarm();
      }
      const attempts = f.resolveDatabase.mock.calls.length;
      f.at(1_801_100);
      await f.alarm();
      expect(f.resolveDatabase.mock.calls.length).toBe(attempts);
      const visit =
        f.engine.state.visits.get("hidden") ??
        f.engine.state.coldDirectory.get("hidden")?.candidate;
      expect(visit?.status).toBe("complete");
      expect(f.engine.state.sessions.size).toBe(0);
      expect(f.engine.state.dirtyWatermark.has("hidden")).toBe(true);
      expect(f.storage.alarmAt).not.toBeNull();
    } finally {
      f.storage.close();
      f.d1.close();
    }
  });
  it("does not deliver effects when the alarm or durable confirmation fails", async () => {
    const f = fixture();
    try {
      f.durable.mockRejectedValueOnce(new Error("durability fault"));
      await expect(
        f.maintenance.ingest({
          k: "pv",
          t: 1_050,
          r: pageview("one"),
          w: 30 * 60_000,
        }),
      ).rejects.toThrow("durability fault");
      expect(f.effects).not.toHaveBeenCalled();
      expect(f.report.mock.calls[0]?.[0]).toBe("fatal");
      expect(
        new LogDoStorageEngine(f.storage.restart(), () => {}).state.visits.has(
          "one",
        ),
      ).toBe(true);
    } finally {
      f.storage.close();
      f.d1.close();
    }
  });
  it("keeps dirty and waiting records, prunes confirmed terminal records, and replays retention", async () => {
    const f = fixture();
    try {
      f.engine.append({
        k: "pv",
        t: 1_050,
        r: pageview("one"),
        w: 30 * 60_000,
      });
      const record = event("event", "one");
      f.engine.append({ k: "ev", t: record.receivedAt, r: record });
      f.engine.append({
        k: "leave",
        t: 3_000,
        r: {
          kind: "leave",
          siteId: "site",
          visitId: "one",
          performanceVisitId: "one",
          receivedAt: 3_000,
          leaveAt: 3_000,
          durationMs: null,
          exitReason: "pagehide",
          performance: null,
        },
      });
      const expiry = 3_000 + 30 * 60_000 + 1;
      expect(f.engine.prune(expiry)).toBeNull();
      const coordinator = new D1FlushCoordinator();
      await coordinator.flush({
        db: f.db,
        storage: f.storage,
        engine: f.engine,
        sitePk: 1,
        now: () => 4_000,
      });
      // The duplicate record can stay behind the confirmed main cursor;
      // pruning the original must not make the next D1 flush fail.
      f.engine.append({ k: "ev", t: 5_000, r: record });
      expect(planRetention(f.engine.state, expiry).visits).toEqual(["one"]);
      const pruned = f.engine.prune(expiry);
      expect(pruned?.visits).toEqual(["one"]);
      expect(pruned?.events).toEqual(["event"]);
      const recovered = new LogDoStorageEngine(f.storage.restart(), () => {});
      expect(recovered.state.visits.size).toBe(0);
      expect(recovered.state.events.size).toBe(0);
      expect(recovered.state.frozen.size).toBe(0);
      expect(recovered.state.detachedVisitorCandidates.has("one")).toBe(true);
      recovered.append({
        k: "pv",
        t: expiry,
        r: { ...pageview("two"), startedAt: expiry, receivedAt: expiry },
        w: 30 * 60_000,
      });
      await new D1FlushCoordinator().flush({
        db: f.db,
        storage: f.storage,
        engine: recovered,
        sitePk: 1,
        now: () => expiry,
      });
      expect(f.d1.db.prepare("SELECT count(*) AS n FROM visits").get()).toEqual(
        { n: 2 },
      );
    } finally {
      f.storage.close();
      f.d1.close();
    }
  });
});

describe("LogDO realtime source parity", () => {
  it("matches actual V1 snapshot, active, widget and coverage queries, before and after recovery", async () => {
    const { storage, engine } = setup();
    const v1 = new DurableSqlHarness();
    initializeIngestSqlSchema(v1.sql, {
      transactionSync: (cb) => v1.transactionSync(cb),
    });
    const ctx = {
      sqlRun: (sql: string, ...bindings: SqlBinding[]) => {
        const result = v1.sql.exec(sql, ...bindings);
        result.toArray();
        return result.rowsWritten;
      },
      sqlAll: <T>(sql: string, ...bindings: SqlBinding[]) =>
        v1.sql.exec(sql, ...bindings).toArray() as T[],
    };
    try {
      const records = [
        { ...pageview("old"), startedAt: 1_000, receivedAt: 1_050 },
        { ...pageview("new"), startedAt: 2_000, receivedAt: 2_050 },
        {
          ...pageview("other"),
          visitorId: "visitor-2",
          sessionId: "session-2",
          startedAt: 2_100,
          receivedAt: 2_150,
        },
        {
          ...pageview("third"),
          visitorId: "visitor-3",
          sessionId: "session-3",
          startedAt: 2_200,
          receivedAt: 2_250,
        },
      ];
      for (const pv of records) {
        await insertVisit(ctx, pv);
        engine.append({ k: "pv", r: pv, t: pv.receivedAt, w: 30 * 60_000 });
      }
      const leave = {
        kind: "leave" as const,
        siteId: "site",
        visitId: "old",
        performanceVisitId: "old",
        receivedAt: 3_000,
        leaveAt: 3_000,
        durationMs: null,
        exitReason: "pagehide",
        performance: { lcp: 42 },
      };
      engine.append({ k: "leave", r: leave, t: 3_000 });
      const old = engine.state.visits.get("old")!;
      ctx.sqlRun(
        "UPDATE buffered_visits SET status=?,last_activity_at=?,ended_at=?,finalized_at=?,duration_ms=?,duration_source=?,exit_reason=?,perf_lcp_ms=? WHERE visit_id=?",
        old.status,
        old.lastActivityAt,
        old.endedAt,
        old.finalizedAt,
        old.durationMs,
        old.durationSource,
        old.exitReason,
        old.perfLcpMs,
        "old",
      );
      for (const record of [
        event("known", "new"),
        {
          ...event("waiting", "missing"),
          occurredAt: 2_500,
          receivedAt: 2_600,
        },
      ]) {
        engine.append({ k: "ev", r: record, t: record.receivedAt });
        insertBufferedCustomEvent(ctx, record);
      }
      ctx.sqlRun(
        "UPDATE buffered_visits SET last_activity_at=? WHERE visit_id=?",
        engine.state.visits.get("new")!.lastActivityAt,
        "new",
      );
      const expected = readRecentRealtimeEvents(ctx, 0, 4_000, 100, true);
      expect(engine.realtime.events(0, 4_000, 100)).toEqual(expected);
      expect(engine.realtime.activeVisits(0)).toEqual(
        readActiveRealtimeVisits(ctx, 0),
      );
      expect(engine.realtime.activeWithCoverage(0, 2_000)).toEqual(
        readActiveRealtimeVisitsWithCoverage(ctx, 0, 2_000),
      );
      const widget = readRealtimeWidgetAggregate(ctx, 4_000);
      const reads = storage.counters.rowsRead;
      expect(engine.realtime.widget(4_000)).toEqual(widget);
      expect(engine.realtime.activeNow(4_000)).toBe(3);
      expect(storage.counters.rowsRead).toBe(reads);
      expect(engine.realtime.events(0, 4_000, 100)).toEqual(expected);
      expect(storage.counters.rowsRead).toBe(reads);
      engine.checkpoint();
      const recovered = new LogDoStorageEngine(storage.restart(), () => {});
      expect(recovered.realtime.events(0, 4_000, 100)).toEqual(expected);
      expect(recovered.realtime.widget(4_000)).toEqual(widget);
      expect(recovered.realtime.activeVisits(0)).toEqual(
        readActiveRealtimeVisits(ctx, 0),
      );
    } finally {
      storage.close();
      v1.close();
    }
  });

  it("includes a cold older Visit's recent leave and keeps event index in sync with retention", async () => {
    const { storage, engine, ack } = setup();
    try {
      engine.append({ k: "pv", r: pageview("old"), t: 1_050, w: 30 * 60_000 });
      const now = 31 * 60_000;
      engine.demote(["old"], now);
      expect(engine.realtime.events(0, 2_000).map((r) => r.id)).toEqual([
        "old",
      ]);
      engine.append({
        k: "leave",
        t: now,
        r: {
          kind: "leave",
          siteId: "site",
          visitId: "old",
          performanceVisitId: "old",
          receivedAt: now,
          leaveAt: now,
          durationMs: null,
          exitReason: "pagehide",
          performance: null,
        },
      });
      expect(engine.realtime.events(now - 100, now).map((r) => r.id)).toEqual([
        "leave:old",
      ]);
      ack(engine.state.seq);
      engine.prune(now + 30 * 60_000 + 1);
      expect(engine.realtime.events(0, now)).toEqual([]);
      expect(
        new LogDoStorageEngine(storage.restart(), () => {}).realtime.events(
          0,
          now,
        ),
      ).toEqual([]);
    } finally {
      storage.close();
    }
  });

  it("shares legacy and compact websocket envelopes and checks leases", async () => {
    const { storage, engine } = setup();
    const clock = vi.spyOn(Date, "now").mockReturnValue(4_000);
    try {
      engine.append({ k: "pv", r: pageview("one"), t: 1_050, w: 30 * 60_000 });
      const send = vi.fn(),
        close = vi.fn();
      const socket = {
        send,
        close,
        deserializeAttachment: () => ({
          version: 2,
          userId: "user",
          leaseUntilMs: 10_000,
          connectedAtMs: 1_000,
        }),
      } as unknown as WebSocket;
      expect(
        await pushInitialRealtimeSnapshotFromSource(
          engine.realtime,
          socket,
          "legacy",
        ),
      ).toBe(true);
      expect(JSON.parse(send.mock.calls[0]![0]).data.events[0].id).toBe("one");
      expect(
        await pushInitialRealtimeSnapshotFromSource(
          engine.realtime,
          socket,
          "compact-v1",
        ),
      ).toBe(true);
      clock.mockReturnValue(10_001);
      expect(
        await pushInitialRealtimeSnapshotFromSource(
          engine.realtime,
          socket,
          "legacy",
        ),
      ).toBe(false);
      expect(send).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      storage.close();
    }
  });
});

describe("LogDO durable effect adapter", () => {
  function fixture() {
    const { storage, engine } = setup();
    const traffic = vi.fn(),
      events = vi.fn(),
      send = vi.fn(),
      report = vi.fn();
    const socket = {
      send,
      close: vi.fn(),
      deserializeAttachment: () => ({
        version: 2,
        userId: "user",
        leaseUntilMs: 100_000_000,
        connectedAtMs: 0,
      }),
    } as unknown as WebSocket;
    const adapter = new LogDoEffects(engine.realtime, {
      env: {
        TRAFFIC_ANALYTICS: { writeDataPoint: traffic },
        EVENT_ANALYTICS: { writeDataPoint: events },
      } as unknown as TrafficAnalyticsEnvironment,
      sockets: () => [socket],
      report,
    });
    const messages = () => send.mock.calls.map((c) => JSON.parse(c[0]));
    return {
      storage,
      engine,
      adapter,
      traffic,
      events,
      send,
      report,
      messages,
    };
  }

  it("freezes identity and context before delivery and does not replay or double deliver", async () => {
    const f = fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(4_000);
    try {
      const pv = f.engine.append({
        k: "pv",
        t: 1_050,
        r: pageview("one"),
        w: 30 * 60_000,
      });
      const p = f.adapter.prepare(pv.line, pv.result.effects);
      const ev = f.engine.append({
        k: "ev",
        t: 2_345,
        r: { ...event("click", "one"), traceId: "event-trace" },
      });
      const e = f.adapter.prepare(ev.line, ev.result.effects);
      const id = f.engine.append({
        k: "id",
        t: 3_000,
        r: {
          kind: "identify",
          siteId: "site",
          visitId: "one",
          userId: "later",
          userName: "Later",
          receivedAt: 3_000,
        },
      });
      const i = f.adapter.prepare(id.line, id.result.effects);
      expect(f.send).not.toHaveBeenCalled();
      await p();
      await e();
      await i();
      await e();
      expect(f.traffic).toHaveBeenCalledTimes(1);
      expect(f.events).toHaveBeenCalledTimes(1);
      expect(f.messages().map((m) => m.data.eventKind)).toEqual([
        "pageview",
        "custom_event",
        "identify",
      ]);
      expect(f.messages()[1].data).toMatchObject({
        userId: "",
        traceId: "event-trace",
        previousVisitId: "",
        visitId: "one",
        sessionId: "session",
      });
      expect(f.messages()[2].data).toMatchObject({
        userId: "later",
        visitorId: "visitor",
        sessionId: "session",
      });
      new LogDoStorageEngine(f.storage.restart(), () => {});
      expect(f.send).toHaveBeenCalledTimes(3);
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      f.storage.close();
    }
  });

  it("delivers visibility, route finalization, explicit leave and expired sessions with the V1 writers", async () => {
    const f = fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(4_000);
    try {
      const deliver = async (
        input: Parameters<LogDoStorageEngine["append"]>[0],
      ) => {
        const a = f.engine.append(input);
        await f.adapter.prepare(a.line, a.result.effects)();
      };
      await deliver({ k: "pv", t: 1_050, r: pageview("one"), w: 30 * 60_000 });
      await deliver({
        k: "vis",
        t: 2_000,
        r: {
          kind: "visibility",
          siteId: "site",
          visitId: "one",
          visibilityState: "hidden",
          receivedAt: 2_000,
          eventAt: 2_000,
        },
      });
      await deliver({
        k: "vis",
        t: 2_500,
        r: {
          kind: "visibility",
          siteId: "site",
          visitId: "one",
          visibilityState: "visible",
          receivedAt: 2_500,
          eventAt: 2_500,
        },
      });
      await deliver({
        k: "pv",
        t: 3_000,
        r: {
          ...pageview("two"),
          startedAt: 3_000,
          receivedAt: 3_000,
          previousVisitId: "one",
          previousVisitStartedAt: 1_000,
        },
        w: 30 * 60_000,
      });
      await deliver({
        k: "leave",
        t: 4_000,
        r: {
          kind: "leave",
          siteId: "site",
          visitId: "two",
          performanceVisitId: "two",
          receivedAt: 4_000,
          leaveAt: 4_000,
          durationMs: null,
          exitReason: "pagehide",
          performance: { lcp: 45 },
        },
      });
      await deliver({
        k: "fin",
        t: 3_000 + 30 * 60_000,
        ids: [],
        cold: [],
        sess: ["session"],
      });
      expect(f.traffic).toHaveBeenCalledTimes(5);
      expect(
        f
          .messages()
          .filter((m) => m.type === "event")
          .map((m) => m.data.eventKind),
      ).toEqual(["pageview", "visibility", "visibility", "pageview", "leave"]);
      expect(f.messages().filter((m) => m.type !== "event")).toHaveLength(2);
      expect(f.messages().at(-1).data).toMatchObject({
        eventKind: "leave",
        status: "complete",
        performance: { lcp: 45 },
        durationMs: 1000,
      });
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      f.storage.close();
    }
  });

  it("delivers a late D1-only event using confirmed parent context", async () => {
    const f = fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(4_000);
    try {
      const record = event("late", "parent");
      const parent = {
        visit_id: "parent",
        site_id: "site",
        visitor_id: "persisted-visitor",
        session_id: "persisted-session",
        started_at: 1000,
        pathname: "/persisted",
        user_id: "stored-user",
        country: "JP",
      };
      const prepared = f.adapter.prepareDependencies([{ record, parent }]);
      parent.pathname = "/changed";
      await prepared();
      expect(f.events).toHaveBeenCalledTimes(1);
      expect(f.messages()[0].data).toMatchObject({
        visitId: "parent",
        visitorId: "persisted-visitor",
        sessionId: "persisted-session",
        pathname: "/persisted",
        userId: "stored-user",
        country: "JP",
      });
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      f.storage.close();
    }
  });

  it("preserves append ordering even if a later durability confirmation resolves first", async () => {
    const f = fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(4_000);
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const durable = vi.fn(() => (++calls === 1 ? wait : Promise.resolve()));
    const maintenance = new LogDoMaintenance({
      engine: f.engine,
      storage: f.storage,
      now: () => 4_000,
      jitterMs: () => 0,
      resolveDatabase: async () => {
        throw new Error("unexpected D1");
      },
      durable,
      prepareEffects: (line, effects) => f.adapter.prepare(line, effects),
      report: (_kind, error) => f.report(error),
    });
    try {
      const first = maintenance.ingest({
        k: "pv",
        t: 1_050,
        r: pageview("one"),
        w: 30 * 60_000,
      });
      const second = maintenance.ingest({
        k: "id",
        t: 2_000,
        r: {
          kind: "identify",
          siteId: "site",
          visitId: "one",
          userId: "new",
          userName: "",
          receivedAt: 2_000,
        },
      });
      await vi.waitFor(() => expect(durable).toHaveBeenCalledTimes(2));
      expect(f.send).not.toHaveBeenCalled();
      release();
      await Promise.all([first, second]);
      expect(f.messages().map((m) => m.data.eventKind)).toEqual([
        "pageview",
        "identify",
      ]);
      expect(f.report).not.toHaveBeenCalled();
    } finally {
      release();
      clock.mockRestore();
      f.storage.close();
    }
  });
});

describe("LogDO retention and context reference boundaries", () => {
  it("retains unconfirmed business records and removes an expired detached candidate only", async () => {
    const f = setup();
    try {
      const { applyRetentionLine } =
        await import("@/lib/edge/ingest/v2/retention");
      const { VISITOR_CANDIDATE_RETENTION_MS } =
        await import("@/lib/edge/ingest/v2/visitor-index");
      f.pv("live");
      f.ev(event("event", "live"));
      const state = f.engine.state;
      const at = 1_000 + VISITOR_CANDIDATE_RETENTION_MS + 1;
      const candidate = {
        siteId: "site",
        visitId: "detached",
        visitorId: "visitor",
        sessionId: "older",
        status: "complete",
        lastActivityAt: 1000,
        startedAt: 900,
        hostname: "example.com",
        pathname: "/",
        queryString: "",
        hashFragment: "",
        source: "persisted" as const,
      };
      state.detachedVisitorCandidates.set(candidate.visitId, candidate);
      f.engine.indexes.syncDetachedCandidate(candidate.visitId);
      const base = {
        k: "prune" as const,
        s: state.seq + 1,
        t: at,
        visits: [],
        events: [],
        candidates: [],
      };
      expect(() => planRetention(state, at, 0)).toThrow(
        "Invalid LogDO retention budget",
      );
      expect(() =>
        applyRetentionLine(state, f.engine.indexes, { ...base, s: base.s + 1 }),
      ).toThrow("Noncontiguous");
      expect(() =>
        applyRetentionLine(state, f.engine.indexes, {
          ...base,
          visits: ["live"],
        }),
      ).toThrow("Unsafe LogDO Visit");
      expect(() =>
        applyRetentionLine(state, f.engine.indexes, {
          ...base,
          events: ["event"],
        }),
      ).toThrow("Unsafe LogDO Event");
      expect(() =>
        applyRetentionLine(state, f.engine.indexes, {
          ...base,
          t: at - 1,
          candidates: ["detached"],
        }),
      ).toThrow("Unsafe LogDO candidate");
      expect(planRetention(state, at)).toMatchObject({
        visits: [],
        events: [],
        candidates: ["detached"],
      });
      applyRetentionLine(state, f.engine.indexes, {
        ...base,
        candidates: ["detached"],
      });
      expect(state.detachedVisitorCandidates.has("detached")).toBe(false);
      expect(state.visits.has("live")).toBe(true);
      expect(state.events.has("event")).toBe(true);
    } finally {
      f.storage.close();
    }
  });

  it("bounds immutable context cache entries and reloads a previously evicted WAL record", async () => {
    const f = setup();
    try {
      const { RealtimeContextCache } =
        await import("@/lib/edge/ingest/v2/realtime-view");
      const first = f.pv("original").line;
      const cache = new RealtimeContextCache(f.storage);
      cache.remember(first);
      for (let i = 0; i < 2050; i++) {
        cache.remember({
          k: "pv",
          s: 100 + i,
          t: 1050,
          r: pageview("synthetic-" + i),
          w: 30 * 60_000,
        });
      }
      const reads = f.storage.counters.rowsRead;
      expect(cache.get(first.s)).toEqual(first);
      expect(f.storage.counters.rowsRead).toBeGreaterThan(reads);
      expect(() => cache.get(1)).toThrow(
        "Invalid LogDO realtime WAL reference",
      );
    } finally {
      f.storage.close();
    }
  });
});

describe("LogDO planning block reuse", () => {
  it("loads a shared historical PV block once for many independently dirty visits", () => {
    const f = setup();
    try {
      for (let i = 0; i < 20; i++) f.pv("visit-" + i);
      f.ack(f.engine.state.seq);
      f.engine.checkpoint();
      for (let i = 0; i < 20; i++)
        f.engine.append({
          k: "id",
          t: 3000 + i,
          r: {
            kind: "identify",
            siteId: "site",
            visitId: "visit-" + i,
            userId: "new",
            userName: "",
            receivedAt: 3000 + i,
          },
        });
      const reads = f.storage.counters.rowsRead;
      const plan = f.plan();
      expect(
        plan.batches
          .flatMap((b) => b.statements)
          .filter((s) => s.tag === "ingest.visits.upsert_state"),
      ).toHaveLength(20);
      expect(f.storage.counters.rowsRead - reads).toBeLessThanOrEqual(2);
    } finally {
      f.storage.close();
    }
  });
});
