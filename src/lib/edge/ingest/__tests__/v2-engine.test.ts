import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { LogDoEngine, type LogDoHost } from "@/lib/edge/ingest/v2/engine";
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
function fixture() {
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
    sockets: () => [],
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
    setTime,
    close,
  };
}

describe("LogDO host engine", () => {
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
      expect(
        await (await f.engine.ingest(request(ev("late", "event")))).text(),
      ).toBe("ignored:waiting_for_visit");
      expect(
        await (await f.engine.ingest(request(ev("late", "event")))).text(),
      ).toBe("ignored:waiting_for_visit");
      expect(f.engine.storageEngine.state.seq).toBe(1);
      expect(await (await f.engine.ingest(request(pv("late")))).text()).toBe(
        "ok",
      );
      expect(f.resolveDatabase).not.toHaveBeenCalled();
      expect(f.writeDataPoint).toHaveBeenCalledTimes(1);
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
        logdo: { cursorLag: 2, dependencies: 1, hotVisits: 1, coldVisits: 0 },
      });
      expect((await f.engine.reconcile()).status).toBe(200);
      f.setTime(now + 60_000);
      f.storage.alarmAt = null;
      await f.engine.alarm();
      expect(f.resolveDatabase).toHaveBeenCalledTimes(1);
      expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual([
        { visit_id: "late" },
      ]);
      expect(
        f.d1.db.prepare("SELECT event_id FROM custom_events").all(),
      ).toEqual([{ event_id: "event" }]);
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
          schedule: { failures: 1, retryAt: now + 90_000 },
        },
      });
      expect(f.storage.counters.rowsRead - reads).toBe(1);
      expect(f.report).toHaveBeenCalledWith("d1", expect.any(Error));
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
      expect(f.storage.alarmAt).toBe(now + 60_000);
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
