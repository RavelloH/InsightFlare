import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import {
  D1_FLUSH_INTERVAL_MS,
  RECENT_EVENT_RETENTION_MS,
} from "@/lib/edge/ingest/constants";
import { IngestDurableObject } from "@/lib/edge/ingest/durable-object";
import { D1FlushCoordinator } from "@/lib/edge/ingest/v2/d1-flush";
import { LogDoEngine, type LogDoHost } from "@/lib/edge/ingest/v2/engine";
import { LogDoStorageEngine } from "@/lib/edge/ingest/v2/engine-storage";
import { readD1RetryState } from "@/lib/edge/ingest/v2/scheduler";
import { StreamEpochFencedError } from "@/lib/edge/ingest/v2/stream-receipt";
import {
  initializeWalMeta,
  initializeWalSchema,
} from "@/lib/edge/ingest/v2/wal";
import {
  createInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";

import { D1Harness, DurableSqlHarness } from "./v2-harness";

const NOW = 1_800_000_000_000;

function standaloneEventRequest(eventId: string, at = NOW) {
  return new Request("https://internal/events", {
    method: "POST",
    body: JSON.stringify({
      siteId: "site",
      events: [
        {
          v: 1,
          eventId,
          name: "order_completed",
          properties: JSON.stringify({ amount: 42 }),
          nodeCount: 1,
          payloadBytes: 13,
          occurredAt: at,
          receivedAt: at,
          sequence: null,
          source: "server",
          systemId: null,
          visitId: null,
          sessionId: null,
          visitorId: null,
          userId: null,
        },
      ],
    }),
  });
}

function pageviewRequest(visitId: string, at = NOW) {
  return new Request("https://internal/ingest", {
    method: "POST",
    body: JSON.stringify({
      client: {
        siteId: "site",
        visitorId: `visitor-${visitId}`,
        kind: "pageview",
        visitId,
        hostname: "example.com",
        pathname: "/page",
        timestamp: at,
        startedAt: at,
      },
      request: {
        method: "POST",
        url: "https://example.com",
        headers: { "user-agent": "Mozilla/5.0" },
        body: "",
        receivedAt: at,
        cf: { country: "JP" },
      },
      trace: { id: "test", source: "test", acceptedAt: at },
    }),
  });
}

function viewer(until = Number.MAX_SAFE_INTEGER) {
  return {
    readyState: 1,
    send: vi.fn(),
    close: vi.fn(),
    deserializeAttachment: () => ({
      version: 2,
      userId: "viewer",
      connectedAtMs: NOW,
      leaseUntilMs: until,
    }),
  } as unknown as WebSocket;
}

function createFixture(viewed = true) {
  const sockets: WebSocket[] = viewed ? [viewer()] : [];
  const storage = new DurableSqlHarness();
  initializeWalSchema(storage);
  initializeWalMeta(storage);
  const d1 = new D1Harness();
  d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
  d1.db.exec("INSERT INTO site_identities(site_pk,site_id) VALUES (1,'site')");
  const db = createDatabaseRuntime(d1 as unknown as D1Database);
  const writeDataPoint = vi.fn();
  const env = {
    DAILY_SALT_SECRET: "test-secret",
    SESSION_WINDOW_MINUTES: "30",
    TRAFFIC_ANALYTICS: { writeDataPoint },
    EVENT_ANALYTICS: { writeDataPoint },
    DB: d1 as unknown as D1Database,
    INGEST_DO: {} as DurableObjectNamespace,
  } as Env;
  const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
  const durable = vi.fn(async () => {});
  const abort = vi.fn();
  const report = vi.fn();
  const resolveDatabase = vi.fn(async () => ({ db, sitePk: 1 }));
  const host: LogDoHost = {
    siteId: "site",
    storage,
    env,
    now: Date.now,
    jitterMs: () => 0,
    durable,
    abort,
    report,
    resolveDatabase,
    sockets: () => sockets,
  };
  const engine = new LogDoEngine(host);
  return {
    storage,
    d1,
    db,
    env,
    host,
    engine,
    durable,
    abort,
    report,
    resolveDatabase,
    setTime: (time: number) => clock.mockReturnValue(time),
    close: () => {
      clock.mockRestore();
      storage.close();
      d1.close();
    },
  };
}

describe("LogDO recovery contract: in-flight alarm preservation and manual flush guard", () => {
  it("preserves a pre-existing physical alarm during an in-flight D1 await and across restart", async () => {
    const f = createFixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running: Promise<void> | undefined;
    try {
      await f.engine.ingestEvents(standaloneEventRequest("evt-1"));
      const existingAlarm = f.storage.alarmAt!;
      expect(existingAlarm).toBe(NOW + D1_FLUSH_INTERVAL_MS);

      const deleteSpy = vi.spyOn(f.storage, "deleteAlarm");
      const setSpy = vi.spyOn(f.storage, "setAlarm");
      let entered = false;
      f.resolveDatabase.mockImplementationOnce(async () => {
        entered = true;
        await blocked;
        return { db: f.db, sitePk: 1 };
      });

      // Advance past retention so after D1 commits evt-1 and prunes it, the DO is truly idle.
      const flushAt = NOW + RECENT_EVENT_RETENTION_MS + D1_FLUSH_INTERVAL_MS;
      f.setTime(flushAt);
      running = f.engine.alarm();
      await vi.waitFor(() => expect(entered).toBe(true));

      expect(deleteSpy).toHaveBeenCalledTimes(0);
      expect(setSpy).toHaveBeenCalledTimes(0);
      expect(await f.storage.getAlarm()).toBe(existingAlarm);

      // Simulate mid-flush isolate eviction: alarm survives on disk with uncommitted WAL.
      const restarted = f.storage.restart();
      expect(await restarted.getAlarm()).toBe(existingAlarm);
      const recovered = new LogDoEngine({ ...f.host, storage: restarted });
      expect(recovered.storageEngine.state.seq).toBeGreaterThan(
        recovered.storageEngine.state.cursor,
      );

      // Completing D1 with no pending work remaining deletes the preserved alarm in finally.
      release();
      await running;
      expect(await f.storage.getAlarm()).toBeNull();
      expect(deleteSpy).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await running?.catch(() => {});
      f.close();
    }
  });

  it("arms a 60s fallback alarm on manual POST /flush when storage alarm is null and deletes it when idle", async () => {
    const f = createFixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running: Promise<void> | undefined;
    try {
      await f.engine.ingestEvents(standaloneEventRequest("evt-manual"));
      // Advance past retention so after D1 commits evt-manual and prunes it, the DO is idle.
      const flushAt = NOW + RECENT_EVENT_RETENTION_MS + D1_FLUSH_INTERVAL_MS;
      f.setTime(flushAt);
      // Simulate no physical alarm currently on disk.
      f.storage.alarmAt = null;
      const deleteSpy = vi.spyOn(f.storage, "deleteAlarm");
      let entered = false;
      f.resolveDatabase.mockImplementationOnce(async () => {
        entered = true;
        await blocked;
        return { db: f.db, sitePk: 1 };
      });

      running = f.engine.manualFlush();
      await vi.waitFor(() => expect(entered).toBe(true));

      const expectedFallback = flushAt + D1_FLUSH_INTERVAL_MS;
      expect(deleteSpy).toHaveBeenCalledTimes(0);
      expect(await f.storage.getAlarm()).toBe(expectedFallback);

      // Survives mid-flush isolate eviction.
      const restarted = f.storage.restart();
      expect(await restarted.getAlarm()).toBe(expectedFallback);

      release();
      await running;
      // Idle LogDO clears the fallback alarm once D1 succeeds.
      expect(await f.storage.getAlarm()).toBeNull();
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(f.d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "evt-manual" },
      ]);
    } finally {
      release();
      await running?.catch(() => {});
      f.close();
    }
  });

  it("preserves an existing physical alarm on manual POST /flush with zero extra alarm writes", async () => {
    const f = createFixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running: Promise<void> | undefined;
    try {
      await f.engine.ingestEvents(standaloneEventRequest("evt-manual-keep"));
      const flushAt = NOW + RECENT_EVENT_RETENTION_MS + D1_FLUSH_INTERVAL_MS;
      const preExisting = flushAt + 120_000;
      f.storage.alarmAt = preExisting;
      f.setTime(flushAt);

      const setSpy = vi.spyOn(f.storage, "setAlarm");
      const deleteSpy = vi.spyOn(f.storage, "deleteAlarm");
      let entered = false;
      f.resolveDatabase.mockImplementationOnce(async () => {
        entered = true;
        await blocked;
        return { db: f.db, sitePk: 1 };
      });

      running = f.engine.manualFlush();
      await vi.waitFor(() => expect(entered).toBe(true));

      expect(setSpy).toHaveBeenCalledTimes(0);
      expect(deleteSpy).toHaveBeenCalledTimes(0);
      expect(await f.storage.getAlarm()).toBe(preExisting);

      release();
      await running;
      expect(await f.storage.getAlarm()).toBeNull();
      expect(deleteSpy).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await running?.catch(() => {});
      f.close();
    }
  });

  it("keeps preserved/fallback alarm during concurrent ingest and still arms an earlier local lifecycle deadline", async () => {
    const f = createFixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running: Promise<void> | undefined;
    try {
      await f.engine.ingestEvents(standaloneEventRequest("evt-concurrent"));
      const flushAt = NOW + D1_FLUSH_INTERVAL_MS;
      // Start with a pre-existing far-future physical alarm (2 hours out) so a
      // 30-minute hidden-visit lifecycle deadline is strictly earlier.
      const farAlarm = flushAt + 2 * 60 * 60_000;
      f.storage.alarmAt = farAlarm;
      f.setTime(flushAt);
      const deleteSpy = vi.spyOn(f.storage, "deleteAlarm");
      let entered = false;
      f.resolveDatabase.mockImplementationOnce(async () => {
        entered = true;
        await blocked;
        return { db: f.db, sitePk: 1 };
      });

      running = f.engine.manualFlush();
      await vi.waitFor(() => expect(entered).toBe(true));
      expect(await f.storage.getAlarm()).toBe(farAlarm);

      // Concurrent standalone event ingest does not delete the preserved alarm.
      await f.engine.ingestEvents(
        standaloneEventRequest("evt-concurrent-2", flushAt + 100),
      );
      expect(deleteSpy).toHaveBeenCalledTimes(0);
      expect(await f.storage.getAlarm()).toBe(farAlarm);

      // Concurrent open visit with an earlier local lifecycle deadline arms it.
      await f.engine.ingest(pageviewRequest("visit-local", flushAt + 1_000));
      await f.engine.ingest(
        new Request("https://internal/ingest", {
          method: "POST",
          body: JSON.stringify({
            client: {
              siteId: "site",
              visitorId: "visitor-visit-local",
              kind: "visibility",
              visitId: "visit-local",
              visibilityState: "hidden",
              timestamp: flushAt + 1_000,
            },
            request: {
              method: "POST",
              url: "https://example.com",
              headers: { "user-agent": "Mozilla/5.0" },
              body: "",
              receivedAt: flushAt + 1_000,
              cf: { country: "JP" },
            },
            trace: { id: "test", source: "test", acceptedAt: flushAt + 1_000 },
          }),
        }),
      );
      expect(deleteSpy).toHaveBeenCalledTimes(0);
      const armed = (await f.storage.getAlarm())!;
      expect(armed).toBeLessThan(farAlarm);
      expect(armed).toBeGreaterThanOrEqual(flushAt + 30 * 60_000);

      release();
      await running;
    } finally {
      release();
      await running?.catch(() => {});
      f.close();
    }
  });

  it("routes IngestDurableObject POST /flush through manualFlush and arms the fallback alarm", async () => {
    const storage = new DurableSqlHarness();
    const d1 = new D1Harness();
    d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
    d1.db.exec(
      "INSERT INTO site_identities(site_pk,site_id) VALUES (1,'site')",
    );
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    let interceptBatch = false;
    const originalBatch = d1.batch.bind(d1);
    d1.batch = async (statements) => {
      if (interceptBatch && !entered) {
        entered = true;
        await blocked;
      }
      return originalBatch(statements);
    };
    const state = {
      id: { name: "site" },
      storage: {
        sql: storage.sql,
        transactionSync: storage.transactionSync.bind(storage),
        getAlarm: storage.getAlarm.bind(storage),
        setAlarm: storage.setAlarm.bind(storage),
        deleteAlarm: storage.deleteAlarm.bind(storage),
        sync: async () => {},
      },
      waitUntil: () => {},
      getWebSockets: () => [viewer()],
      abort: vi.fn(),
    } as unknown as DurableObjectState;
    const env = {
      DAILY_SALT_SECRET: "test-secret",
      SESSION_WINDOW_MINUTES: "30",
      DB: d1 as unknown as D1Database,
      INGEST_DO: {} as DurableObjectNamespace,
    } as Env;
    let flushing: Promise<Response> | undefined;

    try {
      const obj = new IngestDurableObject(state, env);
      const res = await obj.fetch(standaloneEventRequest("evt-do-flush"));
      expect(res.status).toBe(202);
      const flushAt = NOW + RECENT_EVENT_RETENTION_MS + D1_FLUSH_INTERVAL_MS;
      clock.mockReturnValue(flushAt);
      storage.alarmAt = null;
      interceptBatch = true;

      flushing = obj.fetch(
        new Request("https://ingest.internal/flush", { method: "POST" }),
      );
      await vi.waitFor(() => expect(entered).toBe(true));
      expect(await storage.getAlarm()).toBe(flushAt + D1_FLUSH_INTERVAL_MS);

      release();
      const flushRes = await flushing;
      expect(flushRes.status).toBe(200);
      expect(await storage.getAlarm()).toBeNull();
    } finally {
      release();
      await flushing?.catch(() => {});
      clock.mockRestore();
      storage.close();
      d1.close();
    }
  });
});

describe("LogDO recovery contract: typed StreamEpochFencedError and isolate abort", () => {
  it("aborts fenced isolate on registration fence without recording retry backoff", async () => {
    const f = createFixture();
    try {
      await f.engine.ingestEvents(standaloneEventRequest("evt-reg-fence"));
      // A newer isolate already registered epoch 5 in D1.
      f.d1.db.exec(
        "INSERT INTO ingest_streams (site_pk, epoch, to_seq) VALUES (1, 5, 0)",
      );
      f.setTime(NOW + D1_FLUSH_INTERVAL_MS);
      const logger = createInvocationLogger({
        source: "do",
        trigger: "alarm",
      });

      await runWithInvocationLogger(logger, async () => {
        await expect(f.engine.alarm()).rejects.toBeInstanceOf(
          StreamEpochFencedError,
        );
      });

      expect(f.abort).toHaveBeenCalledTimes(1);
      expect(f.abort.mock.calls[0]?.[0]).toBeInstanceOf(StreamEpochFencedError);
      expect(f.report).toHaveBeenCalledWith(
        "fatal",
        expect.any(StreamEpochFencedError),
      );
      expect(f.engine.maintenance.diagnostics().failures).toBe(0);
      expect(f.engine.maintenance.diagnostics().retryAt).toBeNull();
      expect(readD1RetryState(f.storage)).toBeNull();
      expect(logger.build().performance.logdoFenced).toBe(1);
    } finally {
      f.close();
    }
  });

  it("resets D1FlushCoordinator epoch state on sync fence so a valid higher epoch recovers cleanly", async () => {
    const freshStorage = new DurableSqlHarness();
    initializeWalSchema(freshStorage);
    initializeWalMeta(freshStorage);
    const freshEngine = new LogDoStorageEngine(freshStorage, vi.fn());
    const freshD1 = new D1Harness();
    freshD1.db.exec(readFileSync("docs/schema.sql", "utf8"));
    freshD1.db.exec(
      "INSERT INTO site_identities(site_pk,site_id) VALUES (1,'site')",
    );
    const freshDb = createDatabaseRuntime(freshD1 as unknown as D1Database);
    const coordinator = new D1FlushCoordinator();
    try {
      const appendEvent = (eventId: string, t: number) =>
        freshEngine.append({
          k: "ev",
          t,
          r: {
            v: 4,
            siteId: "site",
            eventId,
            eventName: "order_completed",
            eventDataJson: JSON.stringify({ amount: 1 }),
            nodeCount: 1,
            payloadBytes: 12,
            occurredAt: t,
            receivedAt: t,
            sequence: null,
            source: "server",
            systemId: null,
            visitId: null,
            sessionId: null,
            visitorId: null,
            userId: null,
          },
        });

      // First flush registers epoch 1 and commits evt-a.
      appendEvent("evt-a", NOW);
      await coordinator.flush({
        db: freshDb,
        storage: freshStorage,
        engine: freshEngine,
        sitePk: 1,
        now: () => NOW,
      });

      // Append evt-b and inject a transient D1 failure so needsSync=true while registered=true.
      appendEvent("evt-b", NOW + 1);
      freshD1.failBeforeBatch = true;
      await expect(
        coordinator.flush({
          db: freshDb,
          storage: freshStorage,
          engine: freshEngine,
          sitePk: 1,
          now: () => NOW + 1,
        }),
      ).rejects.toThrow("injected D1 outage");
      freshD1.failBeforeBatch = false;

      // Another isolate bumps epoch to 2 in D1 before next sync -> sync fence!
      freshD1.db.exec("UPDATE ingest_streams SET epoch = 2 WHERE site_pk = 1");
      await expect(
        coordinator.flush({
          db: freshDb,
          storage: freshStorage,
          engine: freshEngine,
          sitePk: 1,
          now: () => NOW + 2,
        }),
      ).rejects.toBeInstanceOf(StreamEpochFencedError);

      // Coordinator reset its cached epoch state; advancing local epoch lets epoch 3 register & commit evt-b.
      freshEngine.advanceEpoch(NOW + 3); // state.epoch = 2; next flush advances to 3
      await coordinator.flush({
        db: freshDb,
        storage: freshStorage,
        engine: freshEngine,
        sitePk: 1,
        now: () => NOW + 4,
      });
      expect(
        freshD1.db
          .prepare("SELECT event_id FROM events ORDER BY event_id")
          .all(),
      ).toEqual([{ event_id: "evt-a" }, { event_id: "evt-b" }]);
    } finally {
      freshStorage.close();
      freshD1.close();
    }
  });

  it("aborts fenced isolate on commit fence and does not abort on transient D1 outage", async () => {
    const f = createFixture();
    try {
      await f.engine.ingestEvents(standaloneEventRequest("evt-commit-fence"));
      // First: transient D1 outage backs off normally without aborting.
      f.d1.failBeforeBatch = true;
      f.setTime(NOW + D1_FLUSH_INTERVAL_MS);
      await f.engine.alarm();
      expect(f.abort).not.toHaveBeenCalled();
      expect(f.engine.maintenance.diagnostics().failures).toBe(1);
      expect(f.engine.maintenance.diagnostics().retryAt).not.toBeNull();
      f.d1.failBeforeBatch = false;

      // Second: recover from transient outage, then trigger a commit-time epoch fence.
      const retryAt = f.engine.maintenance.diagnostics().retryAt!;
      f.setTime(retryAt);
      await f.engine.alarm();
      expect(f.engine.maintenance.diagnostics().failures).toBe(0);
      expect(f.abort).not.toHaveBeenCalled();

      await f.engine.ingestEvents(
        standaloneEventRequest("evt-commit-fence-2", retryAt + 1_000),
      );
      f.d1.beforeBatch = () => {
        f.d1.db.exec("UPDATE ingest_streams SET epoch = 99 WHERE site_pk = 1");
      };
      f.setTime(retryAt + 1_000 + D1_FLUSH_INTERVAL_MS);
      await expect(f.engine.alarm()).rejects.toBeInstanceOf(
        StreamEpochFencedError,
      );
      expect(f.abort).toHaveBeenCalledTimes(1);
      expect(f.report).toHaveBeenCalledWith(
        "fatal",
        expect.any(StreamEpochFencedError),
      );
      // No retry backoff persisted for a fenced isolate.
      expect(f.engine.maintenance.diagnostics().failures).toBe(0);
      expect(readD1RetryState(f.storage)).toBeNull();

      // Also verify forceFlush aborts on fence instead of recording backoff.
      f.d1.beforeBatch = null;
      await expect(f.engine.forceFlush()).rejects.toBeInstanceOf(
        StreamEpochFencedError,
      );
      expect(f.abort).toHaveBeenCalledTimes(2);
      expect(readD1RetryState(f.storage)).toBeNull();
    } finally {
      f.close();
    }
  });

  it("persists recoverable backoff without aborting on same-epoch regressed cursor and recovers cleanly", async () => {
    const f = createFixture();
    try {
      // Commit evt-1 so local state.cursor > 0 and ingest_streams has (epoch=1, to_seq=cursor).
      await f.engine.ingestEvents(standaloneEventRequest("evt-same-1"));
      const firstFlushAt = NOW + D1_FLUSH_INTERVAL_MS;
      f.setTime(firstFlushAt);
      await f.engine.alarm();
      const committedCursor = f.engine.storageEngine.state.cursor;
      expect(committedCursor).toBeGreaterThan(0);

      // Enqueue evt-2 and inject a transient D1 failure so needsSync=true on next alarm.
      await f.engine.ingestEvents(
        standaloneEventRequest("evt-same-2", firstFlushAt + 1_000),
      );
      f.d1.failBeforeBatch = true;
      const failAt = firstFlushAt + 1_000 + D1_FLUSH_INTERVAL_MS;
      f.setTime(failAt);
      await f.engine.alarm();
      f.d1.failBeforeBatch = false;
      expect(f.engine.maintenance.diagnostics().failures).toBe(1);

      // Regress to_seq on the SAME epoch (epoch=1, to_seq=0 < state.cursor).
      f.d1.db.exec("UPDATE ingest_streams SET to_seq = 0 WHERE site_pk = 1");
      const retry1At = f.engine.maintenance.diagnostics().retryAt!;
      f.setTime(retry1At);
      const logger = createInvocationLogger({
        source: "do",
        trigger: "alarm",
      });
      await runWithInvocationLogger(logger, async () => {
        await expect(f.engine.alarm()).resolves.toBeUndefined();
      });

      // Must NOT abort or record fencing; must persist durable backoff and schedule retry alarm.
      expect(f.abort).not.toHaveBeenCalled();
      expect(f.report).not.toHaveBeenCalledWith("fatal", expect.anything());
      expect(f.report).toHaveBeenCalledWith("d1", expect.any(Error));
      expect(logger.build().performance.logdoFenced).toBeUndefined();
      expect(f.engine.maintenance.diagnostics().failures).toBe(2);
      const retryState = readD1RetryState(f.storage);
      expect(retryState?.failures).toBe(2);
      expect(retryState?.retryAt).toBeGreaterThan(retry1At);
      expect(await f.storage.getAlarm()).toBe(retryState?.retryAt);

      // Also verify a cold-started isolate re-registering epoch (which bumps epoch
      // without changing to_seq) still treats regressed to_seq as recoverable backoff
      // rather than aborting in a cold-start loop.
      const restarted = f.storage.restart();
      const coldAbort = vi.fn();
      const coldReport = vi.fn();
      const coldEngine = new LogDoEngine({
        ...f.host,
        storage: restarted,
        abort: coldAbort,
        report: coldReport,
      });
      const retry2At = retryState!.retryAt;
      f.setTime(retry2At);
      await expect(coldEngine.alarm()).resolves.toBeUndefined();
      expect(coldAbort).not.toHaveBeenCalled();
      expect(coldReport).not.toHaveBeenCalledWith("fatal", expect.anything());
      expect(coldReport).toHaveBeenCalledWith("d1", expect.any(Error));
      expect(readD1RetryState(restarted)?.failures).toBe(3);
      expect(await restarted.getAlarm()).toBe(
        readD1RetryState(restarted)?.retryAt,
      );

      // Repair the regressed cursor; next retry commits evt-2 cleanly with no duplicates.
      f.d1.db
        .prepare("UPDATE ingest_streams SET to_seq = ? WHERE site_pk = 1")
        .run(committedCursor);
      const retry3At = readD1RetryState(restarted)!.retryAt;
      f.setTime(retry3At);
      await coldEngine.alarm();
      expect(coldAbort).not.toHaveBeenCalled();
      expect(readD1RetryState(restarted)).toBeNull();
      expect(
        f.d1.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      ).toEqual([{ event_id: "evt-same-1" }, { event_id: "evt-same-2" }]);
    } finally {
      f.close();
    }
  });

  it("treats same-epoch ahead cursor, missing receipt, and lower remote epoch as recoverable failures", async () => {
    const f = createFixture();
    try {
      // Seed and flush evt-a so registered=true at epoch=1.
      await f.engine.ingestEvents(standaloneEventRequest("evt-inc-1"));
      const t1 = NOW + D1_FLUSH_INTERVAL_MS;
      f.setTime(t1);
      await f.engine.alarm();

      // Trigger needsSync=true via a transient batch failure on evt-b.
      await f.engine.ingestEvents(
        standaloneEventRequest("evt-inc-2", t1 + 1_000),
      );
      f.d1.failBeforeBatch = true;
      const t2 = t1 + 1_000 + D1_FLUSH_INTERVAL_MS;
      f.setTime(t2);
      await f.engine.alarm();
      f.d1.failBeforeBatch = false;

      // 1. Same-epoch ahead cursor (to_seq > state.seq) -> recoverable backoff, no abort.
      const aheadSeq = f.engine.storageEngine.state.seq + 10;
      f.d1.db
        .prepare("UPDATE ingest_streams SET to_seq = ? WHERE site_pk = 1")
        .run(aheadSeq);
      f.setTime(f.engine.maintenance.diagnostics().retryAt!);
      await f.engine.alarm();
      expect(f.abort).not.toHaveBeenCalled();
      expect(f.engine.maintenance.diagnostics().failures).toBe(2);
      expect(readD1RetryState(f.storage)?.failures).toBe(2);

      // 2. Lower remote epoch (epoch=0 < localEpoch=1) -> recoverable backoff, resets registered.
      const cursor = f.engine.storageEngine.state.cursor;
      f.d1.db
        .prepare(
          "UPDATE ingest_streams SET epoch = 0, to_seq = ? WHERE site_pk = 1",
        )
        .run(cursor);
      f.setTime(f.engine.maintenance.diagnostics().retryAt!);
      await f.engine.alarm();
      expect(f.abort).not.toHaveBeenCalled();
      expect(f.engine.maintenance.diagnostics().failures).toBe(3);

      // Next retry re-registers epoch=1 because registered was reset, and commits evt-inc-2!
      f.setTime(f.engine.maintenance.diagnostics().retryAt!);
      await f.engine.alarm();
      expect(f.abort).not.toHaveBeenCalled();
      expect(f.engine.maintenance.diagnostics().failures).toBe(0);
      expect(readD1RetryState(f.storage)).toBeNull();

      // 3. Missing receipt while registered=true -> recoverable backoff, resets registered.
      const t3 = f.engine.maintenance.diagnostics().retryAt ?? t2 + 10_000_000;
      f.setTime(t3);
      await f.engine.ingestEvents(standaloneEventRequest("evt-inc-3", t3));
      f.d1.failBeforeBatch = true;
      f.setTime(t3 + D1_FLUSH_INTERVAL_MS);
      await f.engine.alarm();
      f.d1.failBeforeBatch = false;
      f.d1.db.exec("DELETE FROM ingest_streams WHERE site_pk = 1");
      f.setTime(f.engine.maintenance.diagnostics().retryAt!);
      await f.engine.alarm();
      expect(f.abort).not.toHaveBeenCalled();
      expect(readD1RetryState(f.storage)?.failures).toBe(2);

      // After missing receipt reset registered=false, re-insert cursor row (or let register create it)
      // and verify evt-inc-3 commits cleanly with replay/idempotency intact.
      const cursorBefore3 = f.engine.storageEngine.state.cursor;
      f.d1.db
        .prepare(
          "INSERT INTO ingest_streams (site_pk, epoch, to_seq) VALUES (1, 1, ?)",
        )
        .run(cursorBefore3);
      f.setTime(f.engine.maintenance.diagnostics().retryAt!);
      await f.engine.alarm();
      expect(f.abort).not.toHaveBeenCalled();
      expect(readD1RetryState(f.storage)).toBeNull();
      expect(
        f.d1.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      ).toEqual([
        { event_id: "evt-inc-1" },
        { event_id: "evt-inc-2" },
        { event_id: "evt-inc-3" },
      ]);
    } finally {
      f.close();
    }
  });
});
