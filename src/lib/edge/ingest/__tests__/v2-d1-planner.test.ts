import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import type { TrafficAnalyticsEnvironment } from "@/lib/edge/analytics-engine";
import {
  insertBufferedCustomEvent,
  insertVisit,
} from "@/lib/edge/ingest/buffer-store";
import {
  pushInitialRealtimeSnapshotFromSource,
  readActiveRealtimeVisits,
  readActiveRealtimeVisitsWithCoverage,
  readRecentRealtimeEvents,
} from "@/lib/edge/ingest/realtime";
import { readRealtimeWidgetAggregate } from "@/lib/edge/ingest/realtime-widget";
import { initializeIngestSqlSchema } from "@/lib/edge/ingest/schema";
import type { SqlBinding } from "@/lib/edge/ingest/sql";
import { applyAckLine, writeReceiptAck } from "@/lib/edge/ingest/v2/control";
import { D1FlushCoordinator } from "@/lib/edge/ingest/v2/d1-flush";
import { hasPendingD1Work, planD1Flush } from "@/lib/edge/ingest/v2/d1-planner";
import { consumeDependencies } from "@/lib/edge/ingest/v2/dependency-consumer";
import { LogDoEffects } from "@/lib/edge/ingest/v2/effects";
import { LogDoStorageEngine } from "@/lib/edge/ingest/v2/engine-storage";
import type { LegacyEventRecord } from "@/lib/edge/ingest/v2/lines";
import { LogDoMaintenance } from "@/lib/edge/ingest/v2/maintenance";
import { planRetention } from "@/lib/edge/ingest/v2/retention";
import {
  initializeWalMeta,
  initializeWalSchema,
} from "@/lib/edge/ingest/v2/wal";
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

function setup() {
  const storage = new DurableSqlHarness();
  initializeWalSchema(storage);
  initializeWalMeta(storage);
  const engine = new LogDoStorageEngine(storage, () => {});
  engine.advanceEpoch(1_000);
  const pv = (id: string) =>
    engine.append({ k: "pv", t: 1_050, r: pageview(id), w: 30 * 60_000 });
  const ev = (record: LegacyEventRecord) =>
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
        batch.statements.filter((s) => s.tag === "ingest.custom_events.insert"),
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
          .filter((s) => s.tag === "ingest.custom_events.insert"),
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

  it("keeps a legal oversized event atomic and respects the ordinary batch limit", () => {
    const { storage, pv, ev, plan } = setup();
    try {
      pv("visit");
      const large = JSON.stringify(
        Object.fromEntries(Array.from({ length: 70 }, (_, i) => ["k" + i, i])),
      );
      ev(event("large", "visit", large));
      pv("other");
      const flush = plan();
      const eventBatch = flush.batches.find((b) =>
        b.statements.some((s) => s.tag === "ingest.custom_events.insert"),
      )!;
      expect(eventBatch.statements.length).toBeGreaterThan(100);
      expect(eventBatch.from).toBe(eventBatch.to);
      expect(
        eventBatch.statements.filter(
          (s) => s.tag === "ingest.custom_event_json_values.insert",
        ),
      ).toHaveLength(70);
      for (const batch of flush.batches.filter((b) => b !== eventBatch))
        expect(batch.statements.length).toBeLessThanOrEqual(100);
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
      expect(d1.db.prepare("SELECT event_id FROM custom_events").all()).toEqual(
        [{ event_id: "event" }],
      );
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
      expect(d1.db.prepare("SELECT event_id FROM custom_events").all()).toEqual(
        [{ event_id: "event" }],
      );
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
      expect(d1.db.prepare("SELECT event_id FROM custom_events").all()).toEqual(
        [{ event_id: "waiting" }],
      );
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
  it("retries persistently, drops only an expired missing event, and retains unknown Visit patches", async () => {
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
      expect(first.dependencies?.statements).toBe(3);
      expect(d1.batchCalls).toBe(2);
      const recovered = new LogDoStorageEngine(storage.restart(), () => {});
      expect(
        [...recovered.state.dependencies.values()].map((d) => d.attempts),
      ).toEqual([1, 1]);
      now = 13 * 60 * 60_000;
      const second = await coordinator.flush(input);
      expect(second.dependencies?.orphaned).toBe(1);
      expect(second.dependencies?.retried).toBe(1);
      expect(engine.state.events.has("missing")).toBe(false);
      expect(engine.state.dependencies.size).toBe(1);
      expect(engine.state.pendingIdentitiesByVisit.get("absent")?.userId).toBe(
        "u",
      );
    } finally {
      storage.close();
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
        statementBudget: 3,
        allowOversized: false,
      });
      expect(fullyBudgeted.statements).toBe(3);
      expect(fullyBudgeted.retried).toBe(1);
      expect(d1.batchCalls).toBe(callsBefore + 1);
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
      expect(d1.db.prepare("SELECT event_id FROM custom_events").all()).toEqual(
        [{ event_id: "event" }],
      );
      d1.db.exec("UPDATE custom_event_names SET last_seen_at = 500");
      const recovered = new LogDoStorageEngine(storage.restart(), () => {});
      const outcome = await new D1FlushCoordinator().flush({
        ...input,
        storage: storage.restart(),
        engine: recovered,
      });
      expect(outcome.dependencies?.resolved).toBe(1);
      expect(onDependencyReady).toHaveBeenCalledTimes(1);
      expect(
        d1.db.prepare("SELECT last_seen_at FROM custom_event_names").get(),
      ).toEqual({ last_seen_at: 500 });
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
        INSERT INTO custom_event_names (id, site_id, name, last_seen_at, site_pk)
        VALUES (1, 'site', 'click', 1, 1);
        INSERT INTO custom_events (
          event_id, site_id, visit_id, event_name_id, occurred_at, received_at,
          sequence, node_count, value_count, site_pk
        ) VALUES ('already-there', 'site', 'persisted', 1, 1861000, 1861000, 0, 0, 0, 1);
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
      expect(d1.db.prepare("SELECT event_id FROM custom_events").all()).toEqual(
        [{ event_id: "event" }],
      );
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
      expect(d1.db.prepare("SELECT event_id FROM custom_events").all()).toEqual(
        [],
      );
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

/**
 * Test-only cutover experiment. A V2 receipt cannot fence a statement from
 * the pre-LogDO binary, because that binary never references ingest_streams.
 * Explore a database-level gate without enabling triggers in production.
 */
describe("LogDO first-generation cutover fence experiment", () => {
  function fixture() {
    const core = setup();
    const d1 = new D1Harness();
    d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
    d1.db.exec(
      "INSERT INTO site_identities(site_pk,site_id) VALUES(1,'site'),(2,'other')",
    );
    const db = createDatabaseRuntime(d1 as unknown as D1Database);
    core.pv("visit");
    core.engine.append({
      k: "leave",
      t: 2000,
      r: {
        kind: "leave",
        siteId: "site",
        visitId: "visit",
        performanceVisitId: "visit",
        receivedAt: 2000,
        leaveAt: 2000,
        durationMs: null,
        exitReason: "pagehide",
        performance: { lcp: 321 },
      },
    });
    core.engine.append({
      k: "id",
      t: 2100,
      r: {
        kind: "identify",
        siteId: "site",
        visitId: "visit",
        receivedAt: 2100,
        userId: "old",
        userName: "old",
      },
    });
    // These are the same two Visit business statements used by the legacy
    // flush. Strip only the V2-only guard/receipt statements.
    const legacy = core
      .plan()
      .batches[0]!.statements.filter((s) => !s.tag?.startsWith("ingest.v2."));
    core.engine.append({
      k: "id",
      t: 3000,
      r: {
        kind: "identify",
        siteId: "site",
        visitId: "visit",
        receivedAt: 3000,
        userId: "new",
        userName: "new",
      },
    });
    const next = core.plan().batches[0]!;
    const persisted = () =>
      d1.db
        .prepare(
          "SELECT user_id,perf_lcp_ms,status FROM visits WHERE visit_id='visit'",
        )
        .get();
    return {
      core,
      d1,
      db,
      legacy,
      next,
      persisted,
      close: () => {
        core.storage.close();
        d1.close();
      },
    };
  }

  it("demonstrates the old unguarded writer can overwrite V2 even with a valid receipt", async () => {
    const f = fixture();
    try {
      await f.db.batch(f.legacy);
      await f.db.run({
        sql: "INSERT INTO ingest_streams(site_pk,epoch,to_seq) VALUES(1,1,0)",
        tag: "test.receipt",
      });
      await f.db.batch(f.next.statements);
      expect(f.persisted()).toMatchObject({
        user_id: "new",
        perf_lcp_ms: 321,
        status: "complete",
      });
      // A pre-LogDO batch submitted earlier but executed here has no guard.
      await f.db.batch(f.legacy);
      expect(f.persisted()).toMatchObject({ user_id: "old" });
      expect(
        f.d1.db
          .prepare("SELECT epoch,to_seq FROM ingest_streams WHERE site_pk=1")
          .get(),
      ).toEqual({ epoch: 1, to_seq: f.next.to });
    } finally {
      f.close();
    }
  });

  it("proves a per-site transactional database gate rejects late legacy writes while leaving the V2 batch and rollup usable", async () => {
    const f = fixture();
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      // No migration or production schema is modified by this experiment.
      f.d1.db.exec(`
        CREATE TABLE test_cutover_gate(site_pk INTEGER PRIMARY KEY, permit INTEGER NOT NULL CHECK(permit IN (0,1)));
        CREATE TRIGGER test_fence_visit_insert BEFORE INSERT ON visits
        WHEN EXISTS(SELECT 1 FROM test_cutover_gate WHERE site_pk=NEW.site_pk AND permit=0)
        BEGIN SELECT RAISE(ABORT,'legacy ingest fenced'); END;
        CREATE TRIGGER test_fence_visit_details BEFORE UPDATE OF updated_at,user_id,user_name,perf_ttfb_ms,perf_fcp_ms,perf_lcp_ms,perf_cls,perf_inp_ms ON visits
        WHEN EXISTS(SELECT 1 FROM test_cutover_gate WHERE site_pk=OLD.site_pk AND permit=0)
        BEGIN SELECT RAISE(ABORT,'legacy ingest fenced'); END;
        CREATE TRIGGER test_fence_event_insert BEFORE INSERT ON custom_events
        WHEN EXISTS(SELECT 1 FROM test_cutover_gate WHERE site_pk=NEW.site_pk AND permit=0)
        BEGIN SELECT RAISE(ABORT,'legacy ingest fenced'); END;
      `);
      await f.db.batch(f.legacy);
      f.d1.beforeBatch = async () => {
        f.d1.beforeBatch = null;
        await delayed;
      };
      // Capture the rejected promise immediately, without an unhandled rejection.
      const late = f.db.batch(f.legacy).then(
        () => null,
        (error) => error,
      );
      // A cutover gate is committed before the first V2 batch. SQLite
      // serializes writers: a transaction that already won must precede it.
      await f.db.run({
        sql: "INSERT INTO test_cutover_gate VALUES(1,0)",
        tag: "test.fence",
      });
      await f.db.run({
        sql: "INSERT INTO ingest_streams(site_pk,epoch,to_seq) VALUES(1,1,0)",
        tag: "test.receipt",
      });
      const permit = (value: number) => ({
        sql: "UPDATE test_cutover_gate SET permit=? WHERE site_pk=1",
        bindings: [value],
        tag: "test.permit",
      });
      const [guard, advance, ...rest] = f.next.statements;
      const business = rest.slice(0, -1);
      const receipt = rest.at(-1)!;
      await f.db.batch([
        guard!,
        advance!,
        permit(1),
        ...business,
        permit(0),
        receipt,
      ]);
      expect(f.persisted()).toMatchObject({ user_id: "new" });
      release();
      expect(String(await late)).toContain("legacy ingest fenced");
      expect(f.persisted()).toMatchObject({ user_id: "new" });
      await expect(
        f.db.run({
          sql: "UPDATE visits SET user_id='late-identify' WHERE visit_id='visit'",
          tag: "test.legacy.identify",
        }),
      ).rejects.toThrow("legacy ingest fenced");
      // The old V1 event INSERT cannot mutate an already fenced site either.
      f.d1.db.exec(
        "INSERT INTO custom_event_names(id,site_id,site_pk,name,last_seen_at) VALUES(1,'site',1,'click',1)",
      );
      await expect(
        f.db.run({
          sql: `INSERT INTO custom_events(event_id,site_id,site_pk,visit_id,event_name_id,occurred_at,received_at,node_count,value_count)
        VALUES('late-event','site',1,'visit',1,1,1,0,0)`,
          tag: "test.legacy.event",
        }),
      ).rejects.toThrow("legacy ingest fenced");
      // A failed authorized transaction cannot leave a permission active.
      await expect(
        f.db.batch([
          permit(1),
          { sql: "SELECT json('bad')", tag: "test.failure" },
          permit(0),
        ]),
      ).rejects.toThrow();
      expect(
        f.d1.db
          .prepare("SELECT permit FROM test_cutover_gate WHERE site_pk=1")
          .get(),
      ).toEqual({ permit: 0 });
      // Other sites and the existing hourly rollup lifecycle-only SQL are
      // not blocked. Further writer inventory is required before adoption.
      f.d1.db.exec(
        "INSERT INTO visits(visit_id,site_id,site_pk,visitor_id,session_id,status,started_at,last_activity_at,pathname,hostname) VALUES('other','other',2,'v','s','open',1,1,'/','example.com')",
      );
      await f.db.run({
        sql: `UPDATE visits SET status='timeout',last_activity_at=4000,ended_at=4000,finalized_at=4000,duration_ms=NULL,duration_source='timeout' WHERE visit_id='visit'`,
        tag: "test.rollup",
      });
      expect(f.persisted()).toMatchObject({
        status: "timeout",
        user_id: "new",
      });
    } finally {
      release();
      f.close();
    }
  });
});
