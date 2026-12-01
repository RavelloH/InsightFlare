import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { applyAckLine, writeReceiptAck } from "@/lib/edge/ingest/v2/control";
import { D1FlushCoordinator } from "@/lib/edge/ingest/v2/d1-flush";
import { hasPendingD1Work, planD1Flush } from "@/lib/edge/ingest/v2/d1-planner";
import { LogDoStorageEngine } from "@/lib/edge/ingest/v2/engine-storage";
import type { LegacyEventRecord } from "@/lib/edge/ingest/v2/lines";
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

  it("recovers the old owner's committed prefix after local acknowledgement failed", async () => {
    const { storage, engine, pv, ev } = setup();
    const { d1, db } = database();
    try {
      pv("visit");
      ev(event("event", "visit"));
      storage.db.exec(
        "CREATE TRIGGER fail_ack BEFORE UPDATE ON meta WHEN json_extract(new.v, '$.seq') = 5 BEGIN SELECT RAISE(ABORT, 'ack_fault'); END",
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
