import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { IngestDurableObject } from "@/lib/edge/ingest/durable-object";
import { LogDoEngine, type LogDoHost } from "@/lib/edge/ingest/v2/engine";
import { readMigrationMarker } from "@/lib/edge/ingest/v2/migrate-v1";
import {
  createLogDoRuntime,
  instrumentLogDoStorage,
} from "@/lib/edge/ingest/v2/runtime-host";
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

const now = 1_800_000_000_000;
function request(client: Record<string, unknown>, at = now) {
  return new Request("https://internal/ingest", {
    method: "POST",
    body: JSON.stringify({
      client: {
        siteId: "site",
        visitorId: "visitor",
        timestamp: at,
        startedAt: at,
        ...client,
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
const pv = (visitId: string) => ({
  kind: "pageview",
  visitId,
  hostname: "example.com",
  pathname: "/page",
});
const ev = (visitId: string, eventId: string) => ({
  kind: "custom_event",
  visitId,
  eventId,
  eventName: "click",
  eventData: { button: "buy" },
});
function viewer(until = Number.MAX_SAFE_INTEGER, readyState = 1) {
  return {
    readyState,
    send: vi.fn(),
    close: vi.fn(),
    deserializeAttachment: () => ({
      version: 2,
      userId: "viewer",
      connectedAtMs: now,
      leaseUntilMs: until,
    }),
  } as unknown as WebSocket;
}

// Existing 60s tests exercise the observed-site contract. New tests also
// cover the real unattended default with no valid sockets.
function fixture(viewed = true) {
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
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const durable = vi.fn(async () => {}),
    abort = vi.fn(),
    report = vi.fn();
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
  const setTime = (time: number) => clock.mockReturnValue(time);
  const close = () => {
    clock.mockRestore();
    storage.close();
    d1.close();
  };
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
    writeDataPoint,
    sockets,
    setTime,
    close,
  };
}

describe("LogDO host engine", () => {
  it.each([1, 257])(
    "keeps report reconciliation bounded and free of extra SQL for %i buffered visits",
    async (count) => {
      const f = fixture(false);
      try {
        for (let i = 0; i < count; i++)
          await f.engine.ingest(request(pv("private-visit-" + i)));
        await f.engine.reconcile();
        const before = { ...f.storage.counters };
        const alarmWrites = f.storage.alarmWrites;
        const databaseCalls = f.resolveDatabase.mock.calls.length;
        const response = await f.engine.reconcile(true);
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body).toMatchObject({
          ok: true,
          diagnostic: {
            engine: "v2",
            complete: count === 1,
            metrics: { bufferedVisits: count, hotVisits: count },
          },
        });
        expect(JSON.stringify(body)).not.toContain("private-visit-");
        expect(f.storage.counters).toEqual(before);
        expect(f.storage.alarmWrites).toBe(alarmWrites);
        expect(f.resolveDatabase).toHaveBeenCalledTimes(databaseCalls);
        expect(f.abort).not.toHaveBeenCalled();
      } finally {
        f.close();
      }
    },
  );

  it("preserves prior metrics in explicit leave AE without changing the D1 replacement group", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(request(pv("one")));
      f.setTime(now + 1000);
      await f.engine.ingest(
        request(
          {
            kind: "leave",
            visitId: "missing",
            performanceVisitId: "one",
            performance: { ttfb: 11, fcp: 22, lcp: 33, cls: 0.1, inp: 55 },
          },
          Date.now(),
        ),
      );
      f.setTime(now + 2000);
      await f.engine.ingest(
        request(
          {
            kind: "leave",
            visitId: "one",
            performanceVisitId: "one",
            performance: { lcp: 123 },
          },
          Date.now(),
        ),
      );
      const facts = f.writeDataPoint.mock.calls
        .map(([point]) => point)
        .filter((p) => p.doubles?.[0] === 2);
      expect(facts).toHaveLength(1);
      expect(facts[0].doubles.slice(12, 17)).toEqual([11, 22, 123, 0.1, 55]);
      await f.engine.forceFlush();
      expect(
        f.d1.db
          .prepare(
            "SELECT perf_ttfb_ms,perf_fcp_ms,perf_lcp_ms,perf_cls,perf_inp_ms FROM visits WHERE visit_id='one'",
          )
          .get(),
      ).toEqual({
        perf_ttfb_ms: null,
        perf_fcp_ms: null,
        perf_lcp_ms: 123,
        perf_cls: null,
        perf_inp_ms: null,
      });
      expect(f.abort).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it("writes browser events as Visit-independent M3 records and reserves the # and @ namespaces", async () => {
    const f = fixture();
    try {
      expect(
        await (
          await f.engine.ingest(
            request({ ...ev("visit", "forged"), eventName: "@purchase" }),
          )
        ).text(),
      ).toBe("ignored:reserved_event_name");
      // Unregistered "#" observations are reserved as well.
      expect(
        await (
          await f.engine.ingest(
            request({ ...ev("visit", "forged-hash"), eventName: "#scroll" }),
          )
        ).text(),
      ).toBe("ignored:reserved_event_name");
      expect(f.engine.storageEngine.state.seq).toBe(0);
      expect(
        await (
          await f.engine.ingest(
            request({
              ...ev("unknown-visit", "e1"),
              eventData: { b: 1, a: [true] },
            }),
          )
        ).text(),
      ).toBe("ok");
      const line = f.engine.storageEngine.state.events.get("e1");
      expect(line).toMatchObject({
        waitingForVisit: false,
        visitId: "unknown-visit",
      });
      expect(f.engine.storageEngine.state.dependencies.size).toBe(0);
      const { readWalRange } = await import("@/lib/edge/ingest/v2/wal");
      expect(readWalRange(f.storage, 1, 1, 1).lines[0]).toMatchObject({
        k: "ev",
        r: {
          v: 4,
          eventId: "e1",
          eventDataJson: '{"b":1,"a":[true]}',
          nodeCount: 4,
          payloadBytes: 18,
          sequence: null,
          source: "browser",
          systemId: null,
          visitId: "unknown-visit",
          userId: null,
        },
      });
    } finally {
      f.close();
    }
  });

  it("accepts normalized requests, retains ignored response semantics and resolves D1 only from maintenance", async () => {
    const f = fixture();
    try {
      const malformed = await f.engine.ingest(
        new Request("https://internal/ingest", { method: "POST", body: "{" }),
      );
      expect(malformed.status).toBe(400);
      const cross = await f.engine.ingest(
        request({ ...pv("cross"), siteId: "another" }),
      );
      expect(cross.status).toBe(400);
      expect(
        await (await f.engine.ingest(request({ kind: "unsupported" }))).text(),
      ).toBe("ignored:unsupported_kind");
      expect(f.engine.storageEngine.state.seq).toBe(0);
      // M3 facts never wait for their Visit; a retry is a durable duplicate.
      expect(
        await (await f.engine.ingest(request(ev("late", "event")))).text(),
      ).toBe("ok");
      expect(
        await (await f.engine.ingest(request(ev("late", "event")))).text(),
      ).toBe("ok");
      expect(f.engine.storageEngine.state.seq).toBe(1);
      expect(await (await f.engine.ingest(request(pv("late")))).text()).toBe(
        "ok",
      );
      expect(f.resolveDatabase).not.toHaveBeenCalled();
      // The Visit-less event is delivered to AE at ingest, before its Visit.
      expect(f.writeDataPoint).toHaveBeenCalledTimes(2);
      expect(await f.engine.active().json()).toEqual({
        ok: true,
        activeNow: 1,
      });
      expect(
        await f.engine.snapshot(new URL("https://internal/snapshot")).json(),
      ).toMatchObject({
        ok: true,
        activeNow: 1,
        buffered: 0,
        events: [expect.anything(), expect.anything()],
      });
      const diag = (await (await f.engine.diagnostic()).json()) as Record<
        string,
        unknown
      >;
      expect(diag).toMatchObject({
        ok: true,
        visits: { total: 1, byStatus: { open: 1 }, dirty: { total: 1 } },
        customEvents: { total: 1, dirty: 1 },
        logdo: { cursorLag: 2, dependencies: 0, hotVisits: 1, coldVisits: 0 },
      });
      expect((await f.engine.reconcile()).status).toBe(200);
      f.setTime(now + 60_000);
      f.storage.alarmAt = null;
      await f.engine.alarm();
      expect(f.resolveDatabase).toHaveBeenCalledTimes(1);
      expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
        { visit_id: "late" },
      ]);
      expect(f.d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "event" },
      ]);
      expect(f.writeDataPoint).toHaveBeenCalledTimes(2);
      expect(f.abort).not.toHaveBeenCalled();
      expect(f.report).not.toHaveBeenCalled();
      const recovered = new LogDoEngine({
        ...f.host,
        storage: f.storage.restart(),
      });
      expect(await recovered.active().json()).toEqual({
        ok: true,
        activeNow: 1,
      });
      expect(await (await recovered.diagnostic()).json()).toMatchObject({
        visits: { dirty: { total: 0 } },
        customEvents: { dirty: 0 },
        logdo: {
          dependencies: 0,
          recovery: { walLinesRead: expect.any(Number) },
        },
      });
      expect(f.writeDataPoint).toHaveBeenCalledTimes(2);
    } finally {
      f.close();
    }
  });

  it("serializes concurrent normalization and preserves the active/widget cache rules", async () => {
    const f = fixture();
    try {
      expect(await f.engine.widget().json()).toMatchObject({ activeNow: 0 });
      const first = f.engine.ingest(request(pv("one")));
      const second = f.engine.ingest(request(pv("two")));
      await Promise.all([first, second]);
      expect(
        f.engine.storageEngine.state.visits.get("one")?.pageview.sessionId,
      ).toBe(
        f.engine.storageEngine.state.visits.get("two")?.pageview.sessionId,
      );
      expect(f.engine.storageEngine.state.sessions.size).toBe(1);
      expect(await f.engine.active().json()).toEqual({
        ok: true,
        activeNow: 1,
      });
      expect(await f.engine.widget().json()).toMatchObject({ activeNow: 0 });
      f.setTime(now + 15_000);
      expect(await f.engine.widget().json()).toMatchObject({ activeNow: 1 });
      const reads = f.storage.counters.rowsRead;
      await f.engine.widget().json();
      await f.engine.active().json();
      expect(f.storage.counters.rowsRead).toBe(reads);
      expect(f.resolveDatabase).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it("reports hot and cold state and a failed D1 retry without scanning WAL history", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(request(pv("one")));
      f.resolveDatabase.mockRejectedValueOnce(new Error("offline"));
      f.setTime(now + 60_000);
      f.storage.alarmAt = null;
      await f.engine.alarm();
      f.engine.storageEngine.demote(["one"], now + 31 * 60_000);
      f.setTime(now + 31 * 60_000);
      const reads = f.storage.counters.rowsRead;
      expect(await (await f.engine.diagnostic()).json()).toMatchObject({
        visits: {
          total: 1,
          byStatus: { open: 1 },
          open: { total: 1, stale: 1 },
          dirty: { total: 1, maxFlushAttempts: 1 },
        },
        logdo: {
          hotVisits: 0,
          coldVisits: 1,
          flushAttemptsScope: "stream",
          schedule: {
            failures: 1,
            retryAt: now + 90_000,
            lastError: "offline",
          },
        },
      });
      expect(f.storage.counters.rowsRead - reads).toBe(0);
      expect(f.report).toHaveBeenCalledWith("d1", expect.any(Error));
    } finally {
      f.close();
    }
  });

  it("retains D1 retry deadline and lastError across reconstruction and clears them after success", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(request(pv("one")));
      f.resolveDatabase.mockRejectedValueOnce(new Error("offline"));
      f.setTime(now + 60_000);
      f.storage.alarmAt = null;
      await f.engine.alarm();
      const retry = f.engine.maintenance.diagnostics().retryAt;
      expect(retry).toBe(now + 90_000);
      expect(f.engine.maintenance.diagnostics().lastError).toBe("offline");
      const recovered = new LogDoEngine({
        ...f.host,
        storage: f.storage.restart(),
      });
      expect(recovered.maintenance.diagnostics()).toMatchObject({
        failures: 1,
        retryAt: retry,
        lastError: "offline",
      });
      expect(await (await recovered.diagnostic()).json()).toMatchObject({
        logdo: {
          schedule: {
            failures: 1,
            retryAt: retry,
            lastError: "offline",
          },
        },
      });
      f.setTime(now + 61_000);
      await recovered.alarm();
      expect(f.resolveDatabase).toHaveBeenCalledTimes(1);
      f.setTime(retry!);
      await recovered.alarm();
      expect(f.resolveDatabase).toHaveBeenCalledTimes(2);
      expect(recovered.maintenance.diagnostics()).toMatchObject({
        failures: 0,
        retryAt: null,
        lastError: null,
      });
      expect(await (await recovered.diagnostic()).json()).toMatchObject({
        logdo: {
          schedule: {
            failures: 0,
            retryAt: null,
            lastError: null,
          },
        },
      });
      expect(
        f.storage.db.prepare("SELECT v FROM meta WHERE k=2").get(),
      ).toBeUndefined();
      expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
        { visit_id: "one" },
      ]);
    } finally {
      f.close();
    }
  });

  it("sanitizes, truncates, overwrites, and recovers persisted D1 lastError edge cases", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(request(pv("one")));

      // 1. Control-character sanitization, whitespace trimming, and 512-char truncation
      const rawMessage = ` \t\r\nD1\u0000err\u001b\u007f${"x".repeat(600)}\n `;
      const expectedSanitized = `D1 err  ${"x".repeat(600)}`.slice(0, 512);
      f.resolveDatabase.mockRejectedValueOnce(new Error(rawMessage));
      f.setTime(now + 60_000);
      f.storage.alarmAt = null;
      await f.engine.alarm();

      expect(f.engine.maintenance.diagnostics().lastError).toBe(
        expectedSanitized,
      );
      expect(f.engine.maintenance.diagnostics().lastError).toHaveLength(512);
      const persistedAfterFirst = JSON.parse(
        String(
          (
            f.storage.db.prepare("SELECT v FROM meta WHERE k=2").get() as {
              v: string;
            }
          ).v,
        ),
      ) as Record<string, unknown>;
      expect(persistedAfterFirst.lastError).toBe(expectedSanitized);

      // 2. Non-Error failure overwrites stale lastError with null and omits key from meta(k=2)
      const secondRetryAt = f.engine.maintenance.diagnostics().retryAt!;
      f.resolveDatabase.mockRejectedValueOnce("non-error string failure");
      f.setTime(secondRetryAt);
      f.storage.alarmAt = null;
      await f.engine.alarm();

      expect(f.engine.maintenance.diagnostics()).toMatchObject({
        failures: 2,
        lastError: null,
      });
      const persistedAfterNonError = JSON.parse(
        String(
          (
            f.storage.db.prepare("SELECT v FROM meta WHERE k=2").get() as {
              v: string;
            }
          ).v,
        ),
      ) as Record<string, unknown>;
      expect("lastError" in persistedAfterNonError).toBe(false);

      // 3. Control-char-only Error message also normalizes to null and omits key
      const thirdRetryAt = f.engine.maintenance.diagnostics().retryAt!;
      f.resolveDatabase.mockRejectedValueOnce(
        new Error(" \n\r\t\u0000\u007f "),
      );
      f.setTime(thirdRetryAt);
      f.storage.alarmAt = null;
      await f.engine.alarm();
      expect(f.engine.maintenance.diagnostics().lastError).toBeNull();
      const persistedAfterBlank = JSON.parse(
        String(
          (
            f.storage.db.prepare("SELECT v FROM meta WHERE k=2").get() as {
              v: string;
            }
          ).v,
        ),
      ) as Record<string, unknown>;
      expect("lastError" in persistedAfterBlank).toBe(false);

      // 4. Persisted unsanitized meta(k=2) is sanitized and truncated on constructor recovery
      f.storage.db.prepare("UPDATE meta SET v=? WHERE k=2").run(
        JSON.stringify({
          failures: 3,
          retryAt: thirdRetryAt + 120_000,
          lastError: `\nlegacy\t\u0007error ${"y".repeat(600)}`,
        }),
      );
      const recoveredLegacy = new LogDoEngine({
        ...f.host,
        storage: f.storage.restart(),
      });
      expect(recoveredLegacy.maintenance.diagnostics().lastError).toBe(
        `legacy  error ${"y".repeat(600)}`.slice(0, 512),
      );
      expect(recoveredLegacy.maintenance.diagnostics().lastError).toHaveLength(
        512,
      );

      // 5. Malformed meta(k=2) rebuilds with lastError: null
      f.storage.db
        .prepare("UPDATE meta SET v=? WHERE k=2")
        .run("{malformed-json");
      const recoveredMalformed = new LogDoEngine({
        ...f.host,
        storage: f.storage.restart(),
      });
      expect(recoveredMalformed.maintenance.diagnostics()).toMatchObject({
        failures: 1,
        lastError: null,
      });
    } finally {
      f.close();
    }
  });

  it("uses actual runtime storage sync, abort and alarm plumbing without creating a new namespace", async () => {
    const f = fixture();
    try {
      const sync = vi.fn(async () => {}),
        abort = vi.fn();
      const state = {
        storage: {
          sql: f.storage.sql,
          transactionSync: f.storage.transactionSync.bind(f.storage),
          getAlarm: f.storage.getAlarm.bind(f.storage),
          setAlarm: f.storage.setAlarm.bind(f.storage),
          deleteAlarm: f.storage.deleteAlarm.bind(f.storage),
          sync,
        },
        abort,
        getWebSockets: () => [],
      } as unknown as DurableObjectState;
      const engine = createLogDoRuntime(state, f.env, "site");
      await engine.ingest(request(pv("one")));
      expect(sync).toHaveBeenCalled();
      expect(f.storage.alarmAt).toBe(now + 180_000);
      sync.mockRejectedValueOnce(new Error("sync fault"));
      await expect(engine.ingest(request(pv("two")))).rejects.toThrow(
        "sync fault",
      );
      expect(abort).toHaveBeenCalledWith("sync fault");
      const empty = new DurableSqlHarness();
      try {
        expect(
          () =>
            new LogDoEngine({
              ...f.host,
              storage: instrumentLogDoStorage(empty),
            }),
        ).toThrow();
      } finally {
        empty.close();
      }
    } finally {
      f.close();
    }
  });
});

describe("LogDO host metrics", () => {
  it("records cursor metrics once after consumption and counts each alarm call", async () => {
    const storage = new DurableSqlHarness();
    try {
      const logger = createInvocationLogger({
        source: "do",
        trigger: "request",
      });
      const record = vi.spyOn(logger, "recordDoSqlOperation");
      const increment = vi.spyOn(logger, "increment");
      const measured = instrumentLogDoStorage(storage);
      await runWithInvocationLogger(logger, async () => {
        const cursor = measured.sql.exec("SELECT 1 AS n");
        expect(record).not.toHaveBeenCalled();
        expect(cursor.toArray()).toEqual([{ n: 1 }]);
        cursor.toArray();
        expect(record).toHaveBeenCalledExactlyOnceWith({
          rowsRead: 1,
          rowsWritten: 0,
        });
        expect(storage.counters.statements).toBe(1);
        await measured.getAlarm();
        await measured.setAlarm(1234);
        await measured.deleteAlarm();
        expect(
          increment.mock.calls.filter((c) => c[0] === "doAlarmOperations"),
        ).toHaveLength(3);
        expect(increment).toHaveBeenCalledWith("doAlarmGets");
        expect(increment).toHaveBeenCalledWith("doAlarmSets");
        expect(increment).toHaveBeenCalledWith("doAlarmDeletes");
      });
    } finally {
      storage.close();
    }
  });
});

describe("LogDO formal Durable Object routing", () => {
  function fixture() {
    const storage = new DurableSqlHarness();
    const d1 = new D1Harness();
    d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
    d1.db.exec(
      "INSERT INTO site_identities(site_pk,site_id) VALUES (1,'site')",
    );
    const writeDataPoint = vi.fn();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const base = {
      DB: d1 as unknown as D1Database,
      INGEST_DO: {} as DurableObjectNamespace,
      DAILY_SALT_SECRET: "test-secret",
      SESSION_WINDOW_MINUTES: "30",
      TRAFFIC_ANALYTICS: { writeDataPoint },
      EVENT_ANALYTICS: { writeDataPoint },
      INSIGHTFLARE_E2E: "1",
    } as Env;
    const open = (
      overrides: Partial<Env> & Record<string, unknown> = {},
      name: string | null = "site",
    ) => {
      const state = {
        id: {
          name: name ?? undefined,
          equals: (other: { name?: string }) => other.name === "site",
        },
        storage: {
          sql: storage.sql,
          transactionSync: storage.transactionSync.bind(storage),
          getAlarm: storage.getAlarm.bind(storage),
          setAlarm: storage.setAlarm.bind(storage),
          deleteAlarm: storage.deleteAlarm.bind(storage),
          sync: async () => {},
        },
        blockConcurrencyWhile: (work: () => Promise<unknown>) => work(),
        waitUntil: () => {},
        getWebSockets: () => [],
        abort: (reason: string) => {
          throw new Error(reason);
        },
      } as unknown as DurableObjectState;
      return new IngestDurableObject(state, {
        ...base,
        INGEST_DO: {
          idFromName: (site: string) => ({ name: site }),
        } as unknown as DurableObjectNamespace,
        ...overrides,
      });
    };
    const get = (object: IngestDurableObject, path: string) =>
      object.fetch(new Request("https://internal" + path));
    const post = (object: IngestDurableObject, path: string) =>
      object.fetch(new Request("https://internal" + path, { method: "POST" }));
    return {
      storage,
      d1,
      open,
      get,
      post,
      writeDataPoint,
      clock,
      close: () => {
        clock.mockRestore();
        storage.close();
        d1.close();
      },
    };
  }

  function seedLegacyVisit(f: ReturnType<typeof fixture>) {
    f.open({}, null);
    f.storage.db
      .prepare(
        `INSERT INTO buffered_visits
       (visit_id, site_id, visitor_id, session_id, status, started_at,
        last_activity_at, pathname, hostname, created_at, updated_at)
       VALUES ('old', 'site', 'visitor', 'old-session', 'open',
        ?, ?, '/', 'example.com', ?, ?)`,
      )
      .run(now, now, now, now);
  }

  it("never routes an unidentifiable opaque namespace to the legacy writer", async () => {
    const f = fixture();
    try {
      const opaque = f.open({}, null);
      expect((await opaque.fetch(request(pv("new")))).status).toBe(503);
      expect(
        f.storage.db.prepare("SELECT visit_id FROM buffered_visits").all(),
      ).toEqual([]);
      expect(readMigrationMarker(f.storage)).toBeNull();
    } finally {
      f.close();
    }
  });

  it("activates an unnamed legacy instance from its verified persisted site", async () => {
    const f = fixture();
    try {
      seedLegacyVisit(f);
      const upgraded = f.open({}, null);
      expect(await (await f.get(upgraded, "/diagnostic")).json()).toMatchObject(
        { visits: { total: 1, dirty: { total: 1 } }, logdo: { engine: "v2" } },
      );
      expect(readMigrationMarker(f.storage)).toMatchObject({
        phase: "v2",
        siteId: "site",
      });
      await f.post(upgraded, "/flush?force=1");
      expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
        { visit_id: "old" },
      ]);
    } finally {
      f.close();
    }
  });

  it("routes actual V1 -> V2 and ignores obsolete rollback requests, forces D1, and reconstructs from the durable marker", async () => {
    const f = fixture();
    try {
      seedLegacyVisit(f);
      const v2 = f.open({
        INGEST_ENGINE: "v2",
        INGEST_ENGINE_V2_SITES: "site",
      });
      const responses = await Promise.all([
        v2.fetch(request(pv("new"))),
        v2.fetch(request(ev("absent", "waiting"))),
        f.get(v2, "/diagnostic"),
      ]);
      expect(responses[0].status).toBe(202);
      expect(await responses[1].text()).toBe("ok");
      expect(await responses[2].json()).toHaveProperty("logdo");
      expect(readMigrationMarker(f.storage)?.phase).toBe("v2");
      expect(await (await f.get(v2, "/active")).json()).toEqual({
        ok: true,
        activeNow: 1,
      });
      expect(await (await f.get(v2, "/snapshot")).json()).toMatchObject({
        ok: true,
        events: expect.any(Array),
      });
      expect(await (await f.get(v2, "/widget-realtime")).json()).toHaveProperty(
        "activeNow",
      );
      expect((await f.post(v2, "/reconcile")).status).toBe(200);
      expect(await (await f.post(v2, "/flush?force=1")).json()).toEqual({
        ok: true,
      });
      expect(
        f.d1.db.prepare("SELECT visit_id FROM visits ORDER BY visit_id").all(),
      ).toEqual([{ visit_id: "new" }, { visit_id: "old" }]);
      const reconstructed = f.open();
      expect(
        await (await f.get(reconstructed, "/diagnostic")).json(),
      ).toMatchObject({ logdo: { dependencies: 0 } });
      f.clock.mockReturnValue(now + 60_000);
      f.storage.alarmAt = null;
      await reconstructed.alarm();
      const withOldConfig = f.open({
        INGEST_ENGINE: "v1",
        INGEST_ENGINE_V2_SITES: "",
      });
      expect(
        await (await f.get(withOldConfig, "/diagnostic")).json(),
      ).toHaveProperty("logdo");
      expect(readMigrationMarker(f.storage)?.phase).toBe("v2");
      expect(
        f.d1.db.prepare("SELECT visit_id FROM visits ORDER BY visit_id").all(),
      ).toEqual([{ visit_id: "new" }, { visit_id: "old" }]);
    } finally {
      f.close();
    }
  });

  it("keeps the authoritative engine during D1 outages and retries on the same instance", async () => {
    const f = fixture();
    try {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const prepare = vi.spyOn(f.d1, "prepare").mockImplementation(() => {
          throw new Error("D1 unavailable");
        });
        seedLegacyVisit(f);
        const deferred = f.open();
        await expect(deferred.fetch(request(pv("new")))).rejects.toThrow(
          "D1 unavailable",
        );
        expect(readMigrationMarker(f.storage)).toBeNull();
        expect(
          f.storage.db.prepare("SELECT visit_id FROM buffered_visits").all(),
        ).toEqual([{ visit_id: "old" }]);
        prepare.mockRestore();
        f.clock.mockReturnValue(now + 60_000);
        expect(
          (await deferred.fetch(request(pv("new"), now + 60_000))).status,
        ).toBe(202);
        expect(await (await f.post(deferred, "/flush?force=1")).json()).toEqual(
          { ok: true },
        );
        expect(
          f.d1.db
            .prepare("SELECT visit_id FROM visits ORDER BY visit_id")
            .all(),
        ).toEqual([{ visit_id: "new" }, { visit_id: "old" }]);
      } finally {
        warn.mockRestore();
      }
    } finally {
      f.close();
    }
  });

  it("reports forced D1 errors instead of returning false success and preserves new ingress", async () => {
    const f = fixture();
    try {
      const v2 = f.open();
      await v2.fetch(request(pv("old")));
      f.d1.failBeforeBatch = true;
      await expect(f.post(v2, "/flush?force=1")).rejects.toThrow();
      f.d1.failBeforeBatch = false;
      await v2.fetch(request(pv("new")));
      expect(await (await f.post(v2, "/flush?force=1")).json()).toEqual({
        ok: true,
      });
      expect(
        f.d1.db.prepare("SELECT visit_id FROM visits ORDER BY visit_id").all(),
      ).toEqual([{ visit_id: "new" }, { visit_id: "old" }]);
    } finally {
      f.close();
    }
  });
});

describe("LogDO E2E exclusive force boundary", () => {
  it("defers later ingest while force flush resolves its original input set", async () => {
    const f = fixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await f.engine.ingest(request(pv("first")));
      f.resolveDatabase.mockImplementationOnce(async () => {
        await blocked;
        return { db: f.db, sitePk: 1 };
      });
      const flushing = f.engine.forceFlush();
      await vi.waitFor(() =>
        expect(f.resolveDatabase).toHaveBeenCalledTimes(1),
      );
      const next = f.engine.ingest(request(pv("second")));
      expect(f.engine.storageEngine.state.visits.has("second")).toBe(false);
      release();
      expect(await (await flushing).json()).toEqual({ ok: true });
      await next;
      expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
        { visit_id: "first" },
      ]);
      expect(f.engine.storageEngine.state.dirtyWatermark.has("second")).toBe(
        true,
      );
      await f.engine.forceFlush();
      expect(
        f.d1.db.prepare("SELECT visit_id FROM visits ORDER BY visit_id").all(),
      ).toEqual([{ visit_id: "first" }, { visit_id: "second" }]);
    } finally {
      release();
      f.close();
    }
  });
});

describe("LogDO production collection", () => {
  it("retires a large no-op suffix, resumes GC pages on reconstruction, and preserves live references", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(request(pv("live")));
      await f.engine.forceFlush();
      const core = f.engine.storageEngine;
      const live = core.state.visits.get("live")!;
      const record = core.realtime.pageview(live);
      core.checkpoint();
      for (let i = 0; i < 40; i++) {
        core.append({ k: "pv", r: record, t: now, w: 30 * 60_000 });
        core.checkpoint();
      }
      const count = () =>
        Number(
          (
            f.storage.db.prepare("SELECT count(*) AS n FROM wal").get() as {
              n: number;
            }
          ).n,
        );
      const initial = count();
      expect(initial).toBeGreaterThan(40);
      f.setTime(now + 15 * 60_000);
      await f.engine.alarm();
      expect(core.state.seq - core.state.cursor).toBeLessThan(32);
      expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
        { visit_id: "live" },
      ]);
      expect(count()).toBeLessThan(initial);
      const progress = JSON.parse(
        (
          f.storage.db.prepare("SELECT v FROM meta WHERE k=3").get() as {
            v: string;
          }
        ).v,
      );
      expect(progress.walDone).toBe(false);
      expect(progress.walAfter).toBeGreaterThan(0);
      f.setTime(now + 30 * 60_000);
      const recovered = new LogDoEngine({
        ...f.host,
        storage: f.storage.restart(),
      });
      await recovered.alarm();
      expect(count()).toBeLessThan(6);
      expect(
        recovered.storageEngine.realtime
          .events(0, now + 30 * 60_000)
          .map((e) => e.id),
      ).toContain("live");
      expect(recovered.storageEngine.state.coldDirectory.has("live")).toBe(
        true,
      );
      expect(
        recovered.storageEngine.realtime.visitContext("live")?.pageview.visitId,
      ).toBe("live");
      const done = JSON.parse(
        (
          f.storage.db.prepare("SELECT v FROM meta WHERE k=3").get() as {
            v: string;
          }
        ).v,
      );
      expect(done).toMatchObject({ walDone: true, coldDone: true });
      const calls = f.resolveDatabase.mock.calls.length;
      await recovered.alarm();
      expect(f.resolveDatabase).toHaveBeenCalledTimes(calls);
      expect(f.abort).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it("never collects uncommitted history during D1 outage and reclaims expired history after recovery", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(request(pv("old")));
      await f.engine.ingest(
        request(
          {
            kind: "leave",
            visitId: "old",
            performanceVisitId: "old",
            performance: { lcp: 123 },
          },
          now + 1000,
        ),
      );
      f.engine.storageEngine.checkpoint();
      f.resolveDatabase.mockRejectedValue(new Error("offline"));
      f.setTime(now + 60_000);
      await f.engine.alarm();
      f.setTime(now + 31 * 60_000);
      await f.engine.alarm();
      const before = new LogDoEngine({
        ...f.host,
        storage: f.storage.restart(),
      });
      await before.alarm();
      expect(before.storageEngine.state.dirtyWatermark.has("old")).toBe(true);
      expect(
        before.storageEngine.realtime.visitContext("old")?.visit.perfLcpMs,
      ).toBe(123);
      f.resolveDatabase.mockResolvedValue({ db: f.db, sitePk: 1 });
      await before.forceFlush();
      f.setTime(now + 62 * 60_000);
      await before.alarm();
      f.setTime(now + 78 * 60_000);
      await before.alarm();
      const after = new LogDoEngine({
        ...f.host,
        storage: f.storage.restart(),
      });
      expect(after.storageEngine.state.visits.size).toBe(0);
      expect(after.storageEngine.state.coldDirectory.size).toBe(0);
      expect(
        f.d1.db.prepare("SELECT visit_id,perf_lcp_ms FROM visits").all(),
      ).toEqual([{ visit_id: "old", perf_lcp_ms: 123 }]);
      expect(f.abort).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
});

describe("LogDO bounded traffic cost regression", () => {
  it.each([
    { count: 300, gap: 1000, writeBudget: 5 },
    { count: 3, gap: 2 * 60 * 60_000, writeBudget: 8 },
    { count: 1, gap: 2 * 60 * 60_000, writeBudget: 8 },
  ])(
    "stays within logical DO row budgets for $count pageview/leave pairs at $gap ms intervals",
    async ({ count, gap, writeBudget }) => {
      const f = fixture();
      try {
        const startWrites = f.storage.counters.rowsWritten;
        const startReads = f.storage.counters.rowsRead;
        const startAlarms = f.storage.alarmWrites;
        const advance = async (at: number) => {
          for (
            let i = 0;
            i < 2000 && f.storage.alarmAt !== null && f.storage.alarmAt <= at;
            i++
          ) {
            const due = f.storage.alarmAt;
            f.setTime(due);
            f.storage.alarmAt = null;
            await f.engine.alarm();
          }
          expect(f.storage.alarmAt === null || f.storage.alarmAt > at).toBe(
            true,
          );
          f.setTime(at);
        };
        for (let i = 0; i < count; i++) {
          const at = now + i * gap;
          const id = "v" + i;
          await advance(at);
          await f.engine.ingest(
            request({ ...pv(id), visitorId: "visitor-" + i }, at),
          );
          await f.engine.ingest(
            request(
              { kind: "leave", visitId: id, performanceVisitId: id },
              at + 100,
            ),
          );
        }
        await advance(now + (count - 1) * gap + 65 * 60_000);
        const rowsWritten = f.storage.counters.rowsWritten - startWrites;
        const rowsRead = f.storage.counters.rowsRead - startReads;
        const alarmWrites = f.storage.alarmWrites - startAlarms;
        const metrics = {
          pageviews: count,
          rowsWritten,
          rowsRead,
          alarmWrites,
          writesPerPV: (rowsWritten + alarmWrites) / count,
          readsPerPV: rowsRead / count,
        };
        console.info("LOGDO_LOGICAL_COST", JSON.stringify(metrics));
        expect(
          f.d1.db.prepare("SELECT count(*) AS n FROM visits").get(),
        ).toEqual({ n: count });
        expect(f.engine.storageEngine.state.dirtyWatermark.size).toBe(0);
        expect(f.engine.storageEngine.state.visits.size).toBe(0);
        expect(f.abort).not.toHaveBeenCalled();
        // Harness reports affected/returned rows, not Cloudflare billed
        // index traversal. These bounds guard regressions, not quota claims.
        expect(metrics.writesPerPV).toBeLessThanOrEqual(writeBudget);
        expect(metrics.readsPerPV).toBeLessThanOrEqual(8);
      } finally {
        f.close();
      }
    },
  );
});

describe("LogDO development closeout", () => {
  it("skips duplicate pageviews and events without promoting cold state or appending WAL", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(request(pv("one")));
      await f.engine.ingest(request(ev("one", "event")));
      const core = f.engine.storageEngine;
      core.demote(["one"], now + 31 * 60_000);
      const seq = core.state.seq;
      const writes = f.storage.counters.rowsWritten;
      const effects = f.writeDataPoint.mock.calls.length;
      const logger = createInvocationLogger({
        source: "do",
        trigger: "request",
      });
      await runWithInvocationLogger(logger, async () => {
        expect(await (await f.engine.ingest(request(pv("one")))).text()).toBe(
          "ok",
        );
        expect(
          await (await f.engine.ingest(request(ev("one", "event")))).text(),
        ).toBe("ok");
      });
      expect(core.state.seq).toBe(seq);
      expect(core.state.coldDirectory.has("one")).toBe(true);
      expect(f.storage.counters.rowsWritten).toBe(writes);
      expect(f.writeDataPoint).toHaveBeenCalledTimes(effects);
      expect(logger.build().performance).toMatchObject({
        logdoDuplicateSkips: 2,
      });
      const recovered = new LogDoEngine({
        ...f.host,
        storage: f.storage.restart(),
      });
      expect(recovered.storageEngine.state.coldDirectory.has("one")).toBe(true);
      expect(recovered.storageEngine.state.seq).toBe(seq);
    } finally {
      f.close();
    }
  });

  it("emits LogDO invocation metrics without adding storage reads", async () => {
    const f = fixture();
    try {
      const logger = createInvocationLogger({
        source: "do",
        trigger: "request",
      });
      await runWithInvocationLogger(logger, () =>
        f.engine.ingest(request(pv("one"))),
      );
      expect(logger.build().performance).toMatchObject({
        logdoAppends: 1,
        logdoCursorLag: 1,
        logdoHotVisits: 1,
        logdoColdVisits: 0,
        logdoDependencies: 0,
        logdoHotOverflow: false,
        logdoTailBytes: expect.any(Number),
      });
      const recoveryLogger = createInvocationLogger({
        source: "do",
        trigger: "request",
      });
      await runWithInvocationLogger(recoveryLogger, async () => {
        new LogDoEngine({ ...f.host, storage: f.storage.restart() });
      });
      expect(recoveryLogger.build().performance).toMatchObject({
        logdoRecoveryWalLines: 1,
        logdoRecoveryWalBytes: expect.any(Number),
        logdoRecoveryColdBytes: 0,
      });
    } finally {
      f.close();
    }
  });
});

describe("LogDO runtime failure and lifecycle boundaries", () => {
  it("normalizes identity and visibility through the host, and serves a leased initial snapshot", async () => {
    const f = fixture();
    try {
      const bad = await f.engine.ingest(
        new Request("https://internal/ingest", { method: "POST", body: "{}" }),
      );
      expect(bad.status).toBe(400);
      await f.engine.ingest(request(pv("visit")));
      expect(
        await (
          await f.engine.ingest(
            request({
              kind: "identify",
              visitId: "visit",
              userId: "account",
              userName: "Display",
            }),
          )
        ).text(),
      ).toBe("ok");
      f.setTime(now + 1000);
      expect(
        await (
          await f.engine.ingest(
            request(
              {
                kind: "visibility",
                visitId: "visit",
                visibilityState: "hidden",
              },
              now + 1000,
            ),
          )
        ).text(),
      ).toBe("ok");
      expect(f.engine.storageEngine.state.visits.get("visit")).toMatchObject({
        status: "hidden_pending",
        userId: "account",
        userName: "Display",
      });
      expect(await (await f.engine.diagnostic()).json()).toMatchObject({
        visits: { byStatus: { hidden_pending: 1 }, open: { total: 0 } },
      });
      const send = vi.fn(),
        close = vi.fn();
      const socket = {
        send,
        close,
        deserializeAttachment: () => ({
          version: 2,
          userId: "user",
          leaseUntilMs: now + 10000,
          connectedAtMs: now,
        }),
      } as unknown as WebSocket;
      expect(await f.engine.initialSnapshot(socket, "legacy")).toBe(true);
      expect(JSON.parse(send.mock.calls[0]![0]).data.events[0]).toMatchObject({
        id: "visit",
      });
      f.setTime(now + 10001);
      expect(await f.engine.initialSnapshot(socket, "compact-v1")).toBe(false);
      expect(close).toHaveBeenCalled();
      await f.engine.forceFlush();
      expect(
        f.d1.db.prepare("SELECT status,user_id,user_name FROM visits").all(),
      ).toEqual([
        { status: "hidden_pending", user_id: "account", user_name: "Display" },
      ]);
    } finally {
      f.close();
    }
  });

  it("aborts on durability failure before emitting effects and recovers the written WAL", async () => {
    const f = fixture();
    try {
      const error = new Error("output gate unavailable");
      f.durable.mockRejectedValueOnce(error);
      await expect(f.engine.ingest(request(pv("visit")))).rejects.toThrow(
        "output gate unavailable",
      );
      expect(f.abort).toHaveBeenCalledWith(error);
      expect(f.report).toHaveBeenCalledWith("fatal", error);
      expect(f.writeDataPoint).not.toHaveBeenCalled();
      const recovered = new LogDoEngine({
        ...f.host,
        storage: f.storage.restart(),
      });
      expect(recovered.storageEngine.state.visits.has("visit")).toBe(true);
      expect(f.writeDataPoint).not.toHaveBeenCalled();
      f.durable.mockRejectedValueOnce(error);
      await expect(recovered.reconcile()).rejects.toThrow(
        "output gate unavailable",
      );
      expect(f.abort).toHaveBeenCalledTimes(2);
      await recovered.forceFlush();
      expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
        { visit_id: "visit" },
      ]);
    } finally {
      f.close();
    }
  });

  it("retains pending work if persisting D1 backoff fails", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(request(pv("visit")));
      f.storage.db.exec(
        "CREATE TRIGGER fail_retry BEFORE INSERT ON meta WHEN new.k=2 BEGIN SELECT RAISE(ABORT,'retry write failed'); END",
      );
      f.resolveDatabase.mockRejectedValueOnce(new Error("D1 offline"));
      f.setTime(now + 60_000);
      await expect(f.engine.alarm()).rejects.toThrow("retry write failed");
      expect(f.report).toHaveBeenCalledWith("fatal", expect.any(Error));
      expect(f.abort).toHaveBeenCalled();
      f.storage.db.exec("DROP TRIGGER fail_retry");
      const recovered = new LogDoEngine({
        ...f.host,
        storage: f.storage.restart(),
      });
      expect(recovered.storageEngine.state.dirtyWatermark.has("visit")).toBe(
        true,
      );
      await recovered.forceFlush();
      expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
        { visit_id: "visit" },
      ]);
    } finally {
      f.close();
    }
  });

  it.each([false, true])(
    "rebuilds corrupt GC metadata without trusting its sweep cursor (sealed: %s)",
    async (sealed) => {
      const f = fixture();
      try {
        await f.engine.ingest(request(pv("visit")));
        if (sealed) {
          await f.engine.forceFlush();
          f.engine.storageEngine.checkpoint();
        }
        f.storage.db
          .prepare(
            "INSERT INTO meta(k,v) VALUES(3,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
          )
          .run(
            JSON.stringify({
              targetSeq: 9999,
              walAfter: 0,
              coldAfter: 0,
              walDone: false,
              coldDone: false,
            }),
          );
        const recovered = new LogDoEngine({
          ...f.host,
          storage: f.storage.restart(),
        });
        expect(recovered.storageEngine.state.visits.has("visit")).toBe(true);
        expect(
          f.storage.db.prepare("SELECT v FROM meta WHERE k=3").get(),
        ).toBeUndefined();
        // Without a sealed confirmed prefix there is nothing collectible.
        if (sealed)
          expect(recovered.maintenance.diagnostics().gcAt).not.toBeNull();
        else expect(recovered.maintenance.diagnostics().gcAt).toBeNull();
        await recovered.forceFlush();
        expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
          { visit_id: "visit" },
        ]);
      } finally {
        f.close();
      }
    },
  );

  it("serializes two forced flush callers without duplicating D1 business writes", async () => {
    const f = fixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await f.engine.ingest(request(pv("visit")));
      f.resolveDatabase.mockImplementationOnce(async () => {
        await blocked;
        return { db: f.db, sitePk: 1 };
      });
      const first = f.engine.forceFlush();
      await vi.waitFor(() =>
        expect(f.resolveDatabase).toHaveBeenCalledTimes(1),
      );
      const second = f.engine.forceFlush();
      release();
      expect(await (await first).json()).toEqual({ ok: true });
      expect(await (await second).json()).toEqual({ ok: true });
      expect(f.resolveDatabase).toHaveBeenCalledTimes(1);
      expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
        { visit_id: "visit" },
      ]);
    } finally {
      release();
      f.close();
    }
  });
});

describe("LogDO sustained outage recovery", () => {
  it.each([90, 300])(
    "preserves accepted visits and events through %i minutes of D1 outage with repeated restarts",
    async (minutes) => {
      const f = fixture();
      try {
        let engine = f.engine;
        let storage = f.storage;
        const expected: string[] = [];
        const expectedEvents: string[] = [];
        f.resolveDatabase.mockRejectedValue(new Error("D1 offline"));
        const advance = async (at: number) => {
          for (
            let i = 0;
            i < 2000 && storage.alarmAt !== null && storage.alarmAt <= at;
            i++
          ) {
            const due = storage.alarmAt;
            f.setTime(due);
            storage.alarmAt = null;
            await engine.alarm();
          }
          expect(storage.alarmAt === null || storage.alarmAt > at).toBe(true);
          f.setTime(at);
        };
        for (let minute = 0; minute < minutes; minute += 5) {
          const at = now + minute * 60_000;
          await advance(at);
          const id = "visit-" + minute;
          const eventId = "event-" + minute;
          expect(
            (await engine.ingest(request({ ...pv(id), visitorId: id }, at)))
              .status,
          ).toBe(202);
          expect(
            await (
              await engine.ingest(request(ev(id, eventId), at + 1))
            ).text(),
          ).toBe("ok");
          expect(
            (
              await engine.ingest(
                request(
                  {
                    kind: "leave",
                    visitId: id,
                    performanceVisitId: id,
                    performance: { lcp: 321 },
                  },
                  at + 1000,
                ),
              )
            ).status,
          ).toBe(202);
          expected.push(id);
          expectedEvents.push(eventId);
          if (minute % 15 === 10) {
            storage = storage.restart();
            engine = new LogDoEngine({
              ...f.host,
              storage,
            });
            await engine.reconcile();
          }
        }
        await advance(now + minutes * 60_000);
        expect(
          f.d1.db.prepare("SELECT count(*) AS n FROM visits").get(),
        ).toEqual({ n: 0 });
        expect(engine.storageEngine.state.dirtyWatermark.size).toBe(
          expected.length,
        );
        storage = storage.restart();
        engine = new LogDoEngine({
          ...f.host,
          storage,
        });
        f.resolveDatabase.mockResolvedValue({ db: f.db, sitePk: 1 });
        // Recover using the persisted backoff and ordinary scheduled alarms,
        // not the E2E force-flush bypass. Include the maximum retry jitter.
        const restoredAt = now + minutes * 60_000;
        await engine.reconcile();
        await advance(restoredAt + 16 * 60_000);
        expect(
          f.d1.db
            .prepare("SELECT visit_id FROM visits ORDER BY visit_id")
            .all(),
        ).toEqual(expected.sort().map((visit_id) => ({ visit_id })));
        expect(
          f.d1.db
            .prepare("SELECT event_id FROM events ORDER BY event_id")
            .all(),
        ).toEqual(expectedEvents.sort().map((event_id) => ({ event_id })));
        expect(
          f.d1.db
            .prepare(
              "SELECT count(*) AS n FROM visits WHERE status='complete' AND perf_lcp_ms=321",
            )
            .get(),
        ).toEqual({ n: expected.length });
        expect(engine.storageEngine.state.dirtyWatermark.size).toBe(0);
        expect(engine.storageEngine.state.dependencies.size).toBe(0);
        expect(f.abort).not.toHaveBeenCalled();
      } finally {
        f.close();
      }
    },
  );
});

describe("LogDO alarm concurrency and maintenance closeout", () => {
  it("re-reads a physical alarm consumed while its initial storage read is in flight", async () => {
    const f = fixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await f.engine.ingest(request(pv("visit")));
      const storage = f.storage.restart();
      const engine = new LogDoEngine({ ...f.host, storage });
      const read = vi
        .spyOn(storage, "getAlarm")
        .mockImplementationOnce(async () => {
          const old = storage.alarmAt;
          await blocked;
          return old;
        });
      const reconciling = engine.reconcile();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      f.setTime(now + 60_000);
      storage.alarmAt = null;
      const fired = engine.alarm();
      // The owner now confirms the next local alarm before D1. It must
      // not start D1 behind a blocked alarm reconciliation.
      expect(f.resolveDatabase).not.toHaveBeenCalled();
      release();
      await Promise.all([reconciling, fired]);
      expect(f.resolveDatabase).toHaveBeenCalledTimes(1);
      expect(read.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(storage.alarmAt).not.toBeNull();
      expect(storage.alarmAt).toBeGreaterThan(Date.now());
      expect(storage.alarmAt).toBe(
        engine.maintenance.diagnostics().nextAlarmAt,
      );
      expect(engine.storageEngine.state.dirtyWatermark.size).toBe(0);
    } finally {
      release();
      f.close();
    }
  });

  it("invalidates a consumed overlapping callback and avoids sliding its continuation on every ingress", async () => {
    const f = fixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await f.engine.ingest(request(pv("one")));
      f.resolveDatabase.mockImplementationOnce(async () => {
        await blocked;
        return { db: f.db, sitePk: 1 };
      });
      f.setTime(now + 60_000);
      f.storage.alarmAt = null;
      const running = f.engine.alarm();
      await vi.waitFor(() =>
        expect(f.resolveDatabase).toHaveBeenCalledTimes(1),
      );
      await f.engine.ingest(
        request({ ...pv("two"), visitorId: "v2" }, Date.now()),
      );
      const scheduled = f.storage.alarmAt!;
      expect(scheduled).toBeGreaterThan(Date.now());
      const writes = f.storage.alarmWrites;
      for (let i = 1; i <= 10; i++) {
        f.setTime(now + 60_000 + i);
        await f.engine.ingest(
          request({ ...pv("extra" + i), visitorId: "v" + i }, Date.now()),
        );
      }
      expect(f.storage.alarmAt).toBe(scheduled);
      expect(f.storage.alarmWrites).toBe(writes);
      f.setTime(scheduled);
      f.storage.alarmAt = null;
      const read = vi.spyOn(f.storage, "getAlarm");
      await f.engine.alarm();
      expect(f.resolveDatabase).toHaveBeenCalledTimes(1);
      release();
      await running;
      expect(read).toHaveBeenCalled();
      expect(f.storage.alarmAt).not.toBeNull();
      expect(f.storage.alarmAt).toBeGreaterThanOrEqual(Date.now());
      // Idle demotion/GC are deferred while D1 owns its horizon. They
      // may become immediately due after the long wait, but must not
      // repeatedly re-arm the same consumed deadline.
      if (f.storage.alarmAt === Date.now()) {
        f.storage.alarmAt = null;
        await f.engine.alarm();
        expect(f.storage.alarmAt).not.toBeNull();
        expect(f.storage.alarmAt).toBeGreaterThan(Date.now());
      }
      expect(f.engine.storageEngine.state.dirtyWatermark.size).toBe(0);
    } finally {
      release();
      f.close();
    }
  });

  it("coalesces exact minute-boundary session expiry with adjacent local deadlines", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(request(pv("visit")));
      await f.engine.forceFlush();
      // An open visit and its session reach the 30-minute idle/session
      // deadline at exactly a minute boundary.
      f.setTime(now + 15 * 60_000);
      f.storage.alarmAt = null;
      await f.engine.alarm();
      expect(f.storage.alarmAt).toBe(now + 31 * 60_000);
      f.setTime(now + 31 * 60_000);
      f.storage.alarmAt = null;
      await f.engine.alarm();
      expect(f.engine.storageEngine.state.coldDirectory.has("visit")).toBe(
        true,
      );
      expect(f.engine.storageEngine.state.sessions.size).toBe(0);
    } finally {
      f.close();
    }
  });
});

describe("LogDO late admission after a D1 receipt", () => {
  it("keeps the flush deadline if new ingress arrives before maintenance consumes the completed result", async () => {
    const f = fixture();
    const { D1FlushCoordinator } =
      await import("@/lib/edge/ingest/v2/d1-flush");
    const original = D1FlushCoordinator.prototype.flush;
    const spy = vi
      .spyOn(D1FlushCoordinator.prototype, "flush")
      .mockImplementationOnce(async function (
        this: InstanceType<typeof D1FlushCoordinator>,
        input,
      ) {
        const result = await original.call(this, input);
        expect(result.pending).toBe(false);
        await f.engine.ingest(
          request({ ...pv("late"), visitorId: "late-visitor" }, Date.now()),
        );
        return result;
      });
    try {
      await f.engine.ingest(request(pv("first")));
      f.setTime(now + 60_000);
      f.storage.alarmAt = null;
      await f.engine.alarm();
      expect(f.engine.storageEngine.state.dirtyWatermark.has("late")).toBe(
        true,
      );
      expect(f.engine.maintenance.diagnostics().d1At).toBe(Date.now() + 1000);
      expect(f.storage.alarmAt).toBe(Date.now() + 1000);
      f.setTime(f.storage.alarmAt!);
      f.storage.alarmAt = null;
      await f.engine.alarm();
      expect(f.engine.storageEngine.state.dirtyWatermark.size).toBe(0);
      expect(
        f.d1.db.prepare("SELECT visit_id FROM visits ORDER BY visit_id").all(),
      ).toEqual([{ visit_id: "first" }, { visit_id: "late" }]);
    } finally {
      spy.mockRestore();
      f.close();
    }
  });
});

describe("LogDO single-pass retention scheduling", () => {
  it("schedules newly detached candidates and eventually retires them without more ingress", async () => {
    const f = fixture();
    const { VISITOR_CANDIDATE_RETENTION_MS } =
      await import("@/lib/edge/ingest/v2/visitor-index");
    try {
      await f.engine.ingest(request(pv("visit")));
      await f.engine.ingest(
        request(
          { kind: "leave", visitId: "visit", performanceVisitId: "visit" },
          now + 100,
        ),
      );
      const advance = async (at: number) => {
        for (
          let i = 0;
          i < 1000 && f.storage.alarmAt !== null && f.storage.alarmAt <= at;
          i++
        ) {
          f.setTime(f.storage.alarmAt);
          f.storage.alarmAt = null;
          await f.engine.alarm();
        }
        expect(f.storage.alarmAt === null || f.storage.alarmAt > at).toBe(true);
        f.setTime(at);
      };
      await advance(now + 65 * 60_000);
      const state = f.engine.storageEngine.state;
      expect(state.visits.size).toBe(0);
      const candidate = state.detachedVisitorCandidates.get("visit");
      expect(candidate).toBeDefined();
      const expiry =
        candidate!.lastActivityAt + VISITOR_CANDIDATE_RETENTION_MS + 1;
      expect(f.engine.maintenance.diagnostics().retentionAt).toBe(expiry);
      // Pruning alone may wait up to 15 minutes for another wakeup.
      expect(f.storage.alarmAt).toBeGreaterThan(expiry + 15 * 60_000);
      expect(f.storage.alarmAt).toBeLessThanOrEqual(expiry + 16 * 60_000);
      await advance(expiry + 17 * 60_000);
      expect(state.detachedVisitorCandidates.size).toBe(0);
      expect(f.engine.maintenance.diagnostics().retentionAt).toBeNull();
      expect(f.abort).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
  it("still wakes to seal an emptied state whose closing pass was interrupted", async () => {
    const f = fixture();
    const { VISITOR_CANDIDATE_RETENTION_MS } =
      await import("@/lib/edge/ingest/v2/visitor-index");
    try {
      await f.engine.ingest(request(pv("visit")));
      await f.engine.ingest(
        request(
          { kind: "leave", visitId: "visit", performanceVisitId: "visit" },
          now + 100,
        ),
      );
      const run = async (engine: LogDoEngine, storage: typeof f.storage) => {
        f.setTime(storage.alarmAt!);
        storage.alarmAt = null;
        await engine.alarm();
      };
      while (f.storage.alarmAt! < now + VISITOR_CANDIDATE_RETENTION_MS)
        await run(f.engine, f.storage);
      vi.spyOn(
        f.engine.storageEngine,
        "checkpointIfDue",
      ).mockImplementationOnce(() => {
        throw new Error("interrupted before sealing");
      });
      await expect(run(f.engine, f.storage)).rejects.toThrow(
        "interrupted before sealing",
      );
      const storage = f.storage.restart();
      storage.alarmAt = null;
      const recovered = new LogDoEngine({ ...f.host, storage });
      expect(recovered.storageEngine.closingCheckpointDue).toBe(true);
      await recovered.reconcile();
      expect(storage.alarmAt).not.toBeNull();
      await run(recovered, storage);
      expect(recovered.storageEngine.isIdleCollectionComplete()).toBe(true);
      expect(storage.alarmAt).toBeNull();
    } finally {
      f.close();
    }
  });
  // Only control lines are left: nothing is retained, yet the checkpoint is
  // behind. Each case may take a few wakeups but must not keep itself awake.
  it.each([
    { name: "a control line", lines: 1 },
    { name: "a control tail that D1 has to retire", lines: 40 },
    { name: "a control tail while D1 keeps failing", lines: 40, d1Down: true },
    { name: "a quarantined entry", lines: 1, left: "quarantined" as const },
    { name: "a frozen visit", lines: 1, left: "frozen" as const },
    {
      name: "a quarantined entry while D1 keeps failing",
      lines: 40,
      left: "quarantined" as const,
      d1Down: true,
    },
  ])(
    "does not keep an emptied site awake with $name",
    async ({ lines, left, d1Down }) => {
      for (const cold of [false, true]) {
        const f = fixture(false);
        try {
          let { storage, engine } = f;
          const { state } = engine.storageEngine;
          if (left === "quarantined") state.quarantined.set(1, "conflict");
          if (left === "frozen") state.frozen.set("visit", {} as never);
          const appendControlLine = () =>
            engine.storageEngine.append({
              k: "fin",
              t: now,
              ids: [],
              cold: [],
              sess: [],
            });
          appendControlLine();
          engine.storageEngine.checkpoint();
          for (let i = 0; i < lines; i++) appendControlLine();
          expect(engine.storageEngine.closingCheckpointDue).toBe(true);
          await engine.reconcile();
          // Fails after the epoch line is appended, as a real outage does.
          const outage = d1Down
            ? vi.spyOn(f.d1, "prepare").mockImplementation(() => {
                throw new Error("D1 down");
              })
            : null;
          let last = now;
          const drain = async (until: number) => {
            const gaps: number[] = [];
            while (storage.alarmAt !== null && storage.alarmAt <= until) {
              const at = Math.max(storage.alarmAt, last);
              gaps.push(at - last);
              expect(gaps.length).toBeLessThan(100);
              last = at;
              f.setTime(at);
              storage.alarmAt = null;
              if (cold) {
                storage = storage.restart();
                engine = new LogDoEngine({ ...f.host, storage });
              }
              await engine.alarm();
              expect(engine.storageEngine.closingCheckpointDue).toBe(false);
              if (left) expect(engine.storageEngine.state[left].size).toBe(1);
            }
            return gaps;
          };
          const gaps = await drain(now + 6 * 60 * 60_000);
          if (outage) {
            // Only the D1 backoff wakes it, growing to 15 minutes.
            expect(gaps.slice(1).every((gap) => gap >= 30_000)).toBe(true);
            expect(gaps.slice(-10).every((gap) => gap >= 15 * 60_000)).toBe(
              true,
            );
            outage.mockRestore();
            await drain(last + 60 * 60_000);
          } else expect(gaps.length).toBeLessThanOrEqual(2);
          expect(storage.alarmAt).toBeNull();
        } finally {
          f.close();
        }
      }
    },
  );
  it("does not repeat a full retention scan when an idle alarm changes no state", async () => {
    const f = fixture();
    try {
      const scan = vi.spyOn(f.engine.storageEngine, "pruneWithDeadline");
      await f.engine.alarm();
      expect(scan).toHaveBeenCalledTimes(1);
      expect(f.storage.alarmAt).toBeNull();
      expect(f.resolveDatabase).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });
});

describe("LogDO full retention-window cost", () => {
  it.each([
    { count: 1, gap: 1, events: 0 },
    { count: 3, gap: 2 * 60 * 60_000, events: 0 },
    { count: 300, gap: 1000, events: 0 },
    { count: 100, gap: 1000, events: 3 },
  ])(
    "measures full lifetime for $count PV and $events events/PV",
    async ({ count, gap, events }) => {
      const f = fixture();
      const { VISITOR_CANDIDATE_RETENTION_MS } =
        await import("@/lib/edge/ingest/v2/visitor-index");
      try {
        const start = { ...f.storage.counters };
        const alarmStart = f.storage.alarmWrites;
        const d1Start = Number(
          f.d1.db.prepare("SELECT total_changes() AS n").get()!.n,
        );
        let callbacks = 0;
        const advance = async (at: number) => {
          for (
            let i = 0;
            i < 4000 && f.storage.alarmAt !== null && f.storage.alarmAt <= at;
            i++
          ) {
            f.setTime(f.storage.alarmAt);
            f.storage.alarmAt = null;
            callbacks++;
            await f.engine.alarm();
          }
          expect(f.storage.alarmAt === null || f.storage.alarmAt > at).toBe(
            true,
          );
          f.setTime(at);
        };
        for (let i = 0; i < count; i++) {
          const at = now + i * gap,
            id = "lifetime-" + i;
          await advance(at);
          expect(
            (await f.engine.ingest(request({ ...pv(id), visitorId: id }, at)))
              .status,
          ).toBe(202);
          for (let j = 0; j < events; j++)
            expect(
              (
                await f.engine.ingest(
                  request(ev(id, id + "-event-" + j), at + 1),
                )
              ).status,
            ).toBe(202);
          expect(
            (
              await f.engine.ingest(
                request(
                  { kind: "leave", visitId: id, performanceVisitId: id },
                  at + 100,
                ),
              )
            ).status,
          ).toBe(202);
        }
        await advance(now + (count - 1) * gap + 65 * 60_000);
        const sample = () => ({
          rowsWritten: f.storage.counters.rowsWritten - start.rowsWritten,
          rowsRead: f.storage.counters.rowsRead - start.rowsRead,
          alarmWrites: f.storage.alarmWrites - alarmStart,
          callbacks,
          d1Changes:
            Number(f.d1.db.prepare("SELECT total_changes() AS n").get()!.n) -
            d1Start,
          d1Batches: f.d1.batchCalls,
        });
        const short = sample();
        await advance(
          now +
            (count - 1) * gap +
            VISITOR_CANDIDATE_RETENTION_MS +
            65 * 60_000,
        );
        const full = sample();
        const state = f.engine.storageEngine.state;
        const remainingWal = f.storage.db
          .prepare(
            "SELECT count(*) AS blocks,coalesce(sum(length(p)),0) AS chars FROM wal",
          )
          .get();
        console.info(
          "LOGDO_FULL_LIFETIME_COST",
          JSON.stringify({
            count,
            events,
            short,
            full,
            writesPerPV: (full.rowsWritten + full.alarmWrites) / count,
            remainingWal,
            cursor: state.cursor,
            seq: state.seq,
            alarm: f.storage.alarmAt,
          }),
        );
        expect(
          f.d1.db.prepare("SELECT count(*) AS n FROM visits").get(),
        ).toEqual({ n: count });
        expect(
          f.d1.db.prepare("SELECT count(*) AS n FROM events").get(),
        ).toEqual({ n: count * events });
        expect(
          state.visits.size +
            state.coldDirectory.size +
            state.events.size +
            state.sessions.size +
            state.detachedVisitorCandidates.size +
            state.dirtyWatermark.size +
            state.dependencies.size,
        ).toBe(0);
        expect(f.storage.alarmAt).toBeNull();
        expect(f.abort).not.toHaveBeenCalled();
        // A completely retired site retains only the unconsumed control
        // suffix, never the acknowledged business payload.
        const rows = f.storage.db
          .prepare("SELECT first,p FROM wal ORDER BY first")
          .all() as Array<{ first: number; p: string }>;
        expect(rows.every((r) => r.first > state.cursor)).toBe(true);
        expect(
          rows
            .flatMap((r) =>
              r.p
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line).k),
            )
            .every((k) =>
              ["ack", "prune", "fin", "epoch", "demote", "dep"].includes(k),
            ),
        ).toBe(true);
        expect(full.d1Batches).toBe(short.d1Batches);
        // Full-window budgets include deferred candidate expiry and GC.
        expect(
          (full.rowsWritten + full.alarmWrites) / count,
        ).toBeLessThanOrEqual(
          count === 1 ? 12 : count === 3 ? 10 : events ? 6 : 5,
        );
        const recovered = new LogDoEngine({
          ...f.host,
          storage: f.storage.restart(),
        });
        expect(recovered.storageEngine.state.seq).toBe(state.seq);
        expect(recovered.storageEngine.state.cursor).toBe(state.cursor);
        await recovered.ingest(request(pv("after-retirement"), Date.now()));
        await recovered.forceFlush();
        expect(
          f.d1.db.prepare("SELECT count(*) AS n FROM visits").get(),
        ).toEqual({ n: count + 1 });
      } finally {
        f.close();
      }
    },
  );
});

describe("LogDO terminal GC closeout", () => {
  it("finishes the idle checkpoint and collection in one alarm without a completion marker", async () => {
    const f = fixture();
    const { VISITOR_CANDIDATE_RETENTION_MS } =
      await import("@/lib/edge/ingest/v2/visitor-index");
    try {
      await f.engine.ingest(request(pv("visit")));
      await f.engine.ingest(
        request(
          { kind: "leave", visitId: "visit", performanceVisitId: "visit" },
          now + 100,
        ),
      );
      const advance = async (at: number) => {
        for (
          let i = 0;
          i < 1000 && f.storage.alarmAt !== null && f.storage.alarmAt <= at;
          i++
        ) {
          f.setTime(f.storage.alarmAt);
          f.storage.alarmAt = null;
          await f.engine.alarm();
        }
        expect(f.storage.alarmAt === null || f.storage.alarmAt > at).toBe(true);
        f.setTime(at);
      };
      await advance(now + 65 * 60_000);
      const engine = f.engine.storageEngine;
      expect(engine.state.detachedVisitorCandidates.size).toBe(1);
      const expiry =
        engine.state.detachedVisitorCandidates.get("visit")!.lastActivityAt +
        VISITOR_CANDIDATE_RETENTION_MS +
        1;
      const finalAt = f.storage.alarmAt!;
      expect(finalAt).toBeGreaterThanOrEqual(expiry);
      const marker = () =>
        f.storage.db.prepare("SELECT v FROM meta WHERE k=3").get();
      expect(marker()).toBeUndefined();
      f.setTime(finalAt);
      f.storage.alarmAt = null;
      const writes = f.storage.alarmWrites;
      await f.engine.alarm();
      expect(engine.fullyCheckpointedIdle).toBe(true);
      expect(engine.isIdleCollectionComplete()).toBe(true);
      expect(marker()).toBeUndefined();
      expect(f.storage.alarmAt).toBeNull();
      expect(f.storage.alarmWrites).toBe(writes);
      // A stale valid marker from a previous sweep is also harmless.
      f.storage.db.prepare("INSERT INTO meta(k,v) VALUES(3,?)").run(
        JSON.stringify({
          targetSeq: 1,
          walAfter: 0,
          coldAfter: 0,
          walDone: false,
          coldDone: false,
        }),
      );
      const storage = f.storage.restart();
      const recovered = new LogDoEngine({ ...f.host, storage });
      await recovered.reconcile();
      expect(storage.alarmAt).toBeNull();
      expect(recovered.maintenance.diagnostics().gcAt).toBeNull();
      await recovered.ingest(request(pv("next"), Date.now()));
      await recovered.forceFlush();
      expect(
        f.d1.db.prepare("SELECT visit_id FROM visits ORDER BY visit_id").all(),
      ).toEqual([{ visit_id: "next" }, { visit_id: "visit" }]);
    } finally {
      f.close();
    }
  });

  it.each([false, true])(
    "restarts a terminal collection after interruption (old completed marker: %s)",
    async (oldMarker) => {
      const f = fixture();
      const { VISITOR_CANDIDATE_RETENTION_MS } =
        await import("@/lib/edge/ingest/v2/visitor-index");
      try {
        await f.engine.ingest(request(pv("visit")));
        await f.engine.ingest(
          request(
            { kind: "leave", visitId: "visit", performanceVisitId: "visit" },
            now + 100,
          ),
        );
        for (
          let i = 0;
          i < 1000 &&
          f.storage.alarmAt !== null &&
          f.storage.alarmAt < now + VISITOR_CANDIDATE_RETENTION_MS;
          i++
        ) {
          f.setTime(f.storage.alarmAt);
          f.storage.alarmAt = null;
          await f.engine.alarm();
        }
        const at = f.storage.alarmAt!;
        expect(at).toBeGreaterThanOrEqual(now + VISITOR_CANDIDATE_RETENTION_MS);
        f.setTime(at);
        f.storage.alarmAt = null;
        const failure = vi
          .spyOn(f.engine.storageEngine, "collect")
          .mockImplementationOnce(() => {
            throw new Error("interrupted before GC");
          });
        await expect(f.engine.alarm()).rejects.toThrow("interrupted before GC");
        failure.mockRestore();
        expect(f.engine.storageEngine.fullyCheckpointedIdle).toBe(true);
        expect(f.engine.storageEngine.isIdleCollectionComplete()).toBe(false);
        expect(
          f.storage.db.prepare("SELECT v FROM meta WHERE k=3").get(),
        ).toBeUndefined();
        if (oldMarker)
          f.storage.db.prepare("INSERT INTO meta(k,v) VALUES(3,?)").run(
            JSON.stringify({
              targetSeq: f.engine.storageEngine.state.seq,
              walAfter: 0,
              coldAfter: 0,
              walDone: true,
              coldDone: true,
            }),
          );
        const storage = f.storage.restart();
        const recovered = new LogDoEngine({ ...f.host, storage });
        await recovered.reconcile();
        expect(storage.alarmAt).not.toBeNull();
        const d1Calls = f.d1.batchCalls;
        f.setTime(storage.alarmAt!);
        storage.alarmAt = null;
        await recovered.alarm();
        expect(recovered.storageEngine.isIdleCollectionComplete()).toBe(true);
        expect(storage.alarmAt).toBeNull();
        expect(f.d1.batchCalls).toBe(d1Calls);
        expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
          { visit_id: "visit" },
        ]);
      } finally {
        f.close();
      }
    },
  );
});

describe("LogDO redundant lifecycle admission", () => {
  it("skips missing, stale and terminal lifecycle reports but retains performance patches and cold active transitions", async () => {
    const f = fixture();
    try {
      const core = f.engine.storageEngine;
      const visibility = (
        visitId: string,
        visibilityState: "hidden" | "visible",
        at: number,
      ) =>
        request(
          { kind: "visibility", visitId, visibilityState, timestamp: at },
          at,
        );
      const leave = (
        visitId: string,
        at: number,
        performance?: { lcp: number },
      ) =>
        request(
          {
            kind: "leave",
            visitId,
            performanceVisitId: visitId,
            timestamp: at,
            performance,
          },
          at,
        );
      const skip = async (req: Request) => {
        const seq = core.state.seq,
          writes = f.storage.counters.rowsWritten,
          effects = f.writeDataPoint.mock.calls.length;
        expect(await (await f.engine.ingest(req)).text()).toBe("ok");
        expect(core.state.seq).toBe(seq);
        expect(f.storage.counters.rowsWritten).toBe(writes);
        expect(f.writeDataPoint.mock.calls.length).toBe(effects);
      };
      await skip(visibility("missing", "hidden", now));
      await skip(leave("missing", now));
      await f.engine.ingest(request(pv("visit")));
      const effectsBeforeVisible = f.writeDataPoint.mock.calls.length;
      expect(
        await (
          await f.engine.ingest(visibility("visit", "visible", now))
        ).text(),
      ).toBe("ok");
      expect(core.state.visits.get("visit")?.visibilityAt).toBe(now);
      expect(f.writeDataPoint.mock.calls.length).toBe(effectsBeforeVisible);
      await skip(visibility("visit", "visible", now));
      f.setTime(now + 2000);
      await f.engine.ingest(visibility("visit", "hidden", now + 2000));
      expect(core.state.visits.get("visit")?.status).toBe("hidden_pending");
      await skip(visibility("visit", "hidden", now + 2000));
      await skip(visibility("visit", "visible", now + 1000));
      f.setTime(now + 3000);
      await f.engine.ingest(visibility("visit", "visible", now + 3000));
      expect(core.state.visits.get("visit")?.status).toBe("open");
      f.setTime(now + 4000);
      await f.engine.ingest(leave("visit", now + 4000));
      await skip(leave("visit", now + 4000));
      await skip(visibility("visit", "hidden", now + 4000));
      await f.engine.ingest(leave("visit", now + 4000, { lcp: 321 }));
      expect(core.state.visits.get("visit")?.perfLcpMs).toBe(321);
      await f.engine.ingest(leave("missing", now + 4000, { lcp: 222 }));
      expect(core.state.pendingPerformanceByVisit.has("missing")).toBe(true);
      await f.engine.ingest(request(pv("missing"), now + 4000));
      expect(core.state.visits.get("missing")?.perfLcpMs).toBe(222);
      core.demote(["missing"], now + 31 * 60_000 + 4000);
      expect(core.state.coldDirectory.has("missing")).toBe(true);
      f.setTime(now + 31 * 60_000 + 4000);
      await f.engine.ingest(visibility("missing", "hidden", Date.now()));
      expect(core.state.visits.get("missing")?.status).toBe("hidden_pending");
      const recovered = new LogDoEngine({
        ...f.host,
        storage: f.storage.restart(),
      });
      expect(recovered.storageEngine.state.visits.get("missing")?.status).toBe(
        "hidden_pending",
      );
      await recovered.forceFlush();
      expect(
        f.d1.db
          .prepare("SELECT visit_id,perf_lcp_ms FROM visits ORDER BY visit_id")
          .all(),
      ).toEqual([
        { visit_id: "missing", perf_lcp_ms: 222 },
        { visit_id: "visit", perf_lcp_ms: 321 },
      ]);
    } finally {
      f.close();
    }
  });
});

describe("LogDO demand-aware D1 deadlines", () => {
  it("arms 180s unattended, accelerates on first viewer, then uses 60s without sliding or extending a batch", async () => {
    const f = fixture(false);
    try {
      await f.engine.ingest(request(pv("one")));
      expect(f.storage.alarmAt).toBe(now + 180_000);
      f.setTime(now + 90_000);
      await f.engine.ingest(
        request(
          { kind: "leave", visitId: "one", performanceVisitId: "one" },
          Date.now(),
        ),
      );
      expect(f.storage.alarmAt).toBe(now + 180_000);
      expect(f.d1.batchCalls).toBe(0);
      const socket = viewer(now + 15 * 60_000);
      f.sockets.push(socket);
      const before = f.storage.alarmWrites;
      await f.engine.viewerConnected();
      expect(f.storage.alarmAt).toBe(Date.now());
      expect(f.storage.alarmWrites - before).toBe(1);
      expect(f.d1.batchCalls).toBe(0);
      await f.engine.viewerConnected();
      expect(f.storage.alarmWrites - before).toBe(1);
      expect(await f.engine.initialSnapshot(socket, "compact-v1")).toBe(true);
      expect(socket.send).toHaveBeenCalled();
      f.storage.alarmAt = null;
      await f.engine.alarm();
      expect(
        f.d1.db.prepare("SELECT status FROM visits WHERE visit_id='one'").get(),
      ).toEqual({ status: "complete" });
      const cleanWrites = f.storage.alarmWrites;
      await f.engine.viewerConnected();
      expect(f.storage.alarmWrites).toBe(cleanWrites);
      await f.engine.ingest(
        request({ ...pv("two"), visitorId: "two" }, Date.now()),
      );
      const observed = Date.now() + 60_000;
      expect(f.engine.maintenance.diagnostics().d1At).toBe(observed);
      f.sockets.length = 0;
      f.setTime(Date.now() + 1000);
      await f.engine.ingest(
        request({ ...pv("three"), visitorId: "three" }, Date.now()),
      );
      expect(f.engine.maintenance.diagnostics().d1At).toBe(observed);
      f.setTime(observed);
      f.storage.alarmAt = null;
      await f.engine.alarm();
      await f.engine.ingest(
        request({ ...pv("four"), visitorId: "four" }, Date.now()),
      );
      expect(f.engine.maintenance.diagnostics().d1At).toBe(observed + 180_000);
      expect(f.abort).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it("ignores expired, closing, revoked and malformed sockets; honors recovered leases", async () => {
    const f = fixture(false);
    try {
      f.sockets.push(viewer(now), viewer(now + 60_000, 2), viewer(0), {
        readyState: 1,
        deserializeAttachment: () => null,
        send: vi.fn(),
        close: vi.fn(),
      } as unknown as WebSocket);
      await f.engine.ingest(request(pv("one")));
      expect(f.engine.maintenance.diagnostics().d1At).toBe(now + 180_000);
      f.sockets.length = 0;
      f.sockets.push(viewer(now + 15 * 60_000));
      const storage = f.storage.restart();
      const recovered = new LogDoEngine({ ...f.host, storage });
      await recovered.reconcile();
      expect(storage.alarmAt).toBe(now + 60_000);
      f.setTime(now + 60_000);
      storage.alarmAt = null;
      await recovered.alarm();
      await recovered.ingest(
        request({ ...pv("two"), visitorId: "two" }, Date.now()),
      );
      expect(recovered.maintenance.diagnostics().d1At).toBe(now + 120_000);
      expect(f.abort).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it("does not bypass D1 retry or block a snapshot on an in-flight flush", async () => {
    const f = fixture(false);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await f.engine.ingest(request(pv("one")));
      f.setTime(now + 180_000);
      f.resolveDatabase.mockRejectedValueOnce(new Error("offline"));
      f.storage.alarmAt = null;
      await f.engine.alarm();
      const retry = f.engine.maintenance.diagnostics().retryAt!;
      expect(retry).toBe(now + 210_000);
      const socket = viewer(now + 15 * 60_000);
      f.sockets.push(socket);
      await f.engine.viewerConnected();
      expect(f.storage.alarmAt).toBe(retry);
      expect(f.resolveDatabase).toHaveBeenCalledTimes(1);
      f.setTime(retry);
      f.resolveDatabase.mockImplementationOnce(async () => {
        await blocked;
        return { db: f.db, sitePk: 1 };
      });
      f.storage.alarmAt = null;
      const running = f.engine.alarm();
      await vi.waitFor(() =>
        expect(f.resolveDatabase).toHaveBeenCalledTimes(2),
      );
      await f.engine.viewerConnected();
      expect(await f.engine.initialSnapshot(socket, "compact-v1")).toBe(true);
      release();
      await running;
      expect(f.engine.maintenance.diagnostics().retryAt).toBeNull();
      expect(f.engine.storageEngine.state.dirtyWatermark.size).toBe(0);
    } finally {
      release();
      f.close();
    }
  });
});

describe("LogDO lifecycle during slow D1", () => {
  it.each(["resolve", "batch"] as const)(
    "finalizes hidden visits and emits AE while %s is still pending",
    async (where) => {
      const f = fixture();
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = false;
      let running: Promise<void> | undefined;
      const original = f.db.batch.bind(f.db);
      const spy = vi
        .spyOn(f.db, "batch")
        .mockImplementation(async (statements) => {
          if (
            where === "batch" &&
            !entered &&
            statements.some((s) => s.tag === "ingest.visits.upsert_state")
          ) {
            entered = true;
            await blocked;
          }
          return original(statements);
        });
      try {
        await f.engine.ingest(request(pv("slow")));
        f.setTime(now + 1000);
        await f.engine.ingest(
          request(
            { kind: "visibility", visitId: "slow", visibilityState: "hidden" },
            Date.now(),
          ),
        );
        if (where === "resolve")
          f.resolveDatabase.mockImplementationOnce(async () => {
            entered = true;
            await blocked;
            return { db: f.db, sitePk: 1 };
          });
        const finalized = () =>
          f.writeDataPoint.mock.calls.filter(
            ([point]) => point.doubles?.[0] === 2,
          ).length;
        expect(finalized()).toBe(0);
        f.setTime(now + 60_000);
        f.storage.alarmAt = null;
        running = f.engine.alarm();
        await vi.waitFor(() => expect(entered).toBe(true));
        // No extra ingress: the first alarm itself must durably schedule the
        // local expiry while the D1 owner remains suspended.
        const deadline = f.storage.alarmAt!;
        expect(deadline).toBeGreaterThanOrEqual(now + 30 * 60_000 + 1000);
        expect(deadline).toBeLessThanOrEqual(now + 31 * 60_000);
        const before = f.d1.batchCalls;
        f.setTime(deadline);
        f.storage.alarmAt = null;
        await f.engine.alarm();
        const state = f.engine.storageEngine.state;
        expect(state.visits.get("slow")).toMatchObject({
          status: "complete",
          exitReason: "hidden_timeout",
        });
        expect(finalized()).toBe(1);
        expect(f.resolveDatabase).toHaveBeenCalledTimes(1);
        expect(f.d1.batchCalls).toBe(before);
        // A duplicate local alarm must neither send the fact again nor
        // start a second D1 owner.
        await f.engine.alarm();
        expect(finalized()).toBe(1);
        expect(f.d1.batchCalls).toBe(before);
        release();
        await running;
        if (where === "batch")
          expect(state.dirtyWatermark.has("slow")).toBe(true);
        await f.engine.forceFlush();
        expect(
          f.d1.db
            .prepare(
              "SELECT status,exit_reason FROM visits WHERE visit_id='slow'",
            )
            .get(),
        ).toEqual({ status: "complete", exit_reason: "hidden_timeout" });
        expect(state.dirtyWatermark.size).toBe(0);
        expect(finalized()).toBe(1);
        expect(f.abort).not.toHaveBeenCalled();
      } finally {
        release();
        await running?.catch(() => {});
        spy.mockRestore();
        f.close();
      }
    },
  );
});

describe("LogDO production recovery scheduling", () => {
  it("does not inherit a legacy alarm when first activating V2", async () => {
    const f = fixture(false);
    try {
      await f.engine.ingest(request(pv("one")));
      const storage = f.storage.restart();
      const activated = new LogDoEngine({
        ...f.host,
        storage,
        resumeImmediately: true,
      });
      await activated.reconcile();
      expect(activated.maintenance.diagnostics().d1At).toBe(now);
      expect(storage.alarmAt).toBe(now);
      storage.alarmAt = null;
      await activated.alarm();
      expect(activated.storageEngine.state.dirtyWatermark.size).toBe(0);
    } finally {
      f.close();
    }
  });

  it("preserves the unattended batch through repeated wakes without registering a consumer", async () => {
    const f = fixture(false);
    try {
      await f.engine.ingest(request(pv("one")));
      let storage = f.storage;
      const deadline = now + 180_000;
      const writes = storage.alarmWrites;
      let recovered = f.engine;
      for (const seconds of [15, 30, 60, 90, 120, 150]) {
        f.setTime(now + seconds * 1000);
        storage = storage.restart();
        recovered = new LogDoEngine({ ...f.host, storage });
        await recovered.reconcile();
        expect(recovered.maintenance.diagnostics().d1At).toBe(deadline);
        expect(storage.alarmAt).toBe(deadline);
        expect(storage.alarmWrites).toBe(writes);
        expect(f.resolveDatabase).not.toHaveBeenCalled();
      }
      f.setTime(deadline);
      storage.alarmAt = null;
      await recovered.alarm();
      expect(f.resolveDatabase).toHaveBeenCalledTimes(1);
      expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
        { visit_id: "one" },
      ]);
      expect(recovered.storageEngine.state.dirtyWatermark.size).toBe(0);
    } finally {
      f.close();
    }
  });

  it.each(["missing", "late"] as const)(
    "recovers immediately when the physical alarm is %s and the window expired",
    async (mode) => {
      const f = fixture(false);
      try {
        await f.engine.ingest(request(pv("one")));
        f.setTime(now + 181_000);
        f.storage.alarmAt = mode === "missing" ? null : now + 360_000;
        const storage = f.storage.restart();
        const recovered = new LogDoEngine({ ...f.host, storage });
        await recovered.reconcile();
        expect(recovered.maintenance.diagnostics().d1At).toBe(Date.now());
        expect(storage.alarmAt).toBe(Date.now());
        storage.alarmAt = null;
        await recovered.alarm();
        expect(recovered.storageEngine.state.dirtyWatermark.size).toBe(0);
      } finally {
        f.close();
      }
    },
  );

  it.each(["{", "null", JSON.stringify({ failures: 0, retryAt: 1 })])(
    "recovers malformed retry metadata %s with bounded backoff",
    async (raw) => {
      const f = fixture(false);
      try {
        await f.engine.ingest(request(pv("one")));
        f.storage.db.prepare("INSERT INTO meta(k,v) VALUES(2,?)").run(raw);
        const storage = f.storage.restart();
        const recovered = new LogDoEngine({ ...f.host, storage });
        await recovered.reconcile();
        expect(recovered.maintenance.diagnostics()).toMatchObject({
          failures: 1,
          retryAt: now + 30_000,
        });
        expect(storage.alarmAt).toBe(now + 30_000);
        expect(f.resolveDatabase).not.toHaveBeenCalled();
        f.setTime(now + 30_000);
        storage.alarmAt = null;
        await recovered.alarm();
        expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
          { visit_id: "one" },
        ]);
        expect(
          f.storage.db.prepare("SELECT v FROM meta WHERE k=2").get(),
        ).toBeUndefined();
        expect(f.abort).not.toHaveBeenCalled();
      } finally {
        f.close();
      }
    },
  );
});
