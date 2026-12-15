import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { WS_PRESENCE_LEAVE_EVENT } from "@/lib/edge/ingest/constants";
import { initializeIngestSqlSchema } from "@/lib/edge/ingest/schema";
import { D1FlushCoordinator } from "@/lib/edge/ingest/v2/d1-flush";
import { hasPendingD1Work } from "@/lib/edge/ingest/v2/d1-planner";
import { LogDoStorageEngine } from "@/lib/edge/ingest/v2/engine-storage";
import {
  importV1,
  prepareV1Migration,
  readMigrationMarker,
} from "@/lib/edge/ingest/v2/migrate-v1";
import { rollbackToV1 } from "@/lib/edge/ingest/v2/rollback-v1";
import { readWalMeta } from "@/lib/edge/ingest/v2/wal";

import { D1Harness, DurableSqlHarness } from "./v2-harness";

const NOW = 1_800_000_000_000;
function fixture() {
  const storage = new DurableSqlHarness();
  initializeIngestSqlSchema(storage.sql, {
    transactionSync: (cb) => storage.transactionSync(cb),
  });
  const d1 = new D1Harness();
  d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
  d1.db.exec("INSERT INTO site_identities(site_pk,site_id) VALUES(1,'site')");
  const db = createDatabaseRuntime(d1 as unknown as D1Database);
  const seedVisit = (id: string, dirty: number, status = "open") =>
    storage.db
      .prepare(
        `INSERT INTO buffered_visits(visit_id,site_id,visitor_id,session_id,status,started_at,last_activity_at,pathname,hostname,
    country,user_id,user_name,dirty,flush_attempts,created_at,updated_at)
    VALUES(?,'site','visitor','session',?,?,?,'/page','example.com','JP','uid','name',?,2,?,?)`,
      )
      .run(
        id,
        status,
        NOW - 2000,
        NOW - 1000,
        dirty,
        NOW / 1000 - 2,
        NOW / 1000 - 1,
      );
  const seedEvent = (
    id: string,
    parent: string,
    dirty: number,
    error: string | null = null,
    eventName = "click",
  ) =>
    storage.db
      .prepare(
        `INSERT INTO buffered_custom_events(event_id,site_id,visit_id,occurred_at,received_at,sequence,event_name,event_data_json,
    user_id,dirty,flush_attempts,last_flush_error,flush_due_at,created_at)
    VALUES(?,'site',?,?,?,0,?,'{"button":"buy"}','uid',?,2,?,?,?)`,
      )
      .run(
        id,
        parent,
        NOW - 900,
        NOW - 800,
        eventName,
        dirty,
        error,
        NOW,
        NOW / 1000 - 1,
      );
  const seedD1 = (id: string, last = NOW - 1000) =>
    d1.db
      .prepare(
        `INSERT INTO visits(visit_id,site_id,site_pk,visitor_id,session_id,status,started_at,last_activity_at,pathname,hostname)
    VALUES(?,'site',1,'visitor','persisted-session','open',?,?,'/persisted','example.com')`,
      )
      .run(id, last, last);
  const prepare = () =>
    prepareV1Migration({ db, siteId: "site", sitePk: 1, now: NOW });
  const close = () => {
    storage.close();
    d1.close();
  };
  return { storage, d1, db, seedVisit, seedEvent, seedD1, prepare, close };
}

describe("LogDO initial V1 migration", () => {
  it("preserves V1 row order within equal-time realtime sources and special-event priority", async () => {
    const f = fixture();
    try {
      f.seedVisit("z-first", 0);
      f.seedVisit("a-second", 0);
      f.seedEvent("a-special", "z-first", 0, null, WS_PRESENCE_LEAVE_EVENT);
      f.seedEvent("z-normal", "z-first", 0, null, "purchase");
      f.seedEvent("a-normal", "z-first", 0, null, "signup");
      const prepared = await f.prepare();
      importV1(f.storage, prepared, NOW);
      const engine = new LogDoStorageEngine(f.storage.restart(), () => {});

      expect(engine.realtime.events(0, NOW).map((entry) => entry.id)).toEqual([
        "z-normal",
        "a-normal",
        "a-special",
        "z-first",
        "a-second",
      ]);
    } finally {
      f.close();
    }
  });

  it("imports exact retained state, dirty work, waiting events and D1-only candidates without replay effects", async () => {
    const f = fixture();
    try {
      f.seedVisit("dirty", 1, "hidden_pending");
      f.seedVisit("clean", 0);
      f.storage.db
        .prepare(
          "UPDATE buffered_visits SET hidden_at=?,perf_lcp_ms=321,flush_due_at=? WHERE visit_id='dirty'",
        )
        .run(NOW - 1500, NOW);
      f.seedD1("clean");
      f.seedD1("persisted", NOW - 23 * 60 * 60_000);
      f.seedD1("too-old", NOW - 25 * 60 * 60_000);
      f.seedEvent("dirty-event", "dirty", 1);
      f.seedEvent("clean-event", "clean", 0);
      f.seedEvent("waiting-event", "missing", 1, "waiting_for_visit");
      f.storage.db
        .prepare(
          "INSERT INTO analytics_sessions VALUES('site','session','visitor',?,?,7,'/entry','/last','clean',?)",
        )
        .run(NOW - 6000, NOW - 1000, NOW + 1_800_000);
      f.d1.db.exec(
        "INSERT INTO event_names(id,site_pk,name,created_at) VALUES(1,1,'click',123)",
      );
      f.d1.db
        .prepare(
          `INSERT INTO events(event_id,site_pk,visit_id,event_name_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes)
        VALUES('clean-event',1,'clean',1,?,?,'browser','{}',1,2)`,
        )
        .run(NOW - 900, NOW - 800);
      const prepared = await f.prepare();
      expect(prepared.candidates.map((c) => c.visitId)).toEqual([
        "persisted",
        "clean",
      ]);
      const marker = importV1(f.storage, prepared, NOW);
      expect(marker).toMatchObject({
        phase: "v2",
        visits: 2,
        events: 3,
        sessions: 1,
        candidates: 1,
      });
      expect(readMigrationMarker(f.storage)).toEqual(marker);
      expect(importV1(f.storage, prepared, NOW + 10)).toEqual(marker);
      expect(readWalMeta(f.storage)?.seq).toBe(marker.importedSeq);
      expect(
        f.storage.db.prepare("SELECT count(*) AS n FROM buffered_visits").get(),
      ).toEqual({ n: 2 });
      const engine = new LogDoStorageEngine(f.storage.restart(), () => {});
      expect(engine.recoveryMetrics.walLinesRead).toBe(0);
      expect(engine.state.visits.get("dirty")).toMatchObject({
        status: "hidden_pending",
        hiddenAt: NOW - 1500,
        perfLcpMs: 321,
        userId: "uid",
      });
      expect(engine.state.openByVisitor.get("site\u0000visitor")).toBe(1);
      expect(engine.state.sessions.get("session")).toMatchObject({
        pageCount: 7,
        entryPath: "/entry",
        lastPath: "/last",
      });
      expect([...engine.state.dirtyWatermark.keys()]).toEqual(["dirty"]);
      expect(engine.state.events.get("clean-event")?.importedClean).toBe(true);
      expect(engine.state.dependencies.size).toBe(1);
      expect(
        engine.indexes.findVisitor({
          siteId: "site",
          visitorId: "visitor",
          visitId: "new",
          startedAt: NOW,
          sessionWindowMs: 1440 * 60_000,
        })?.candidate.source,
      ).toBe("local");
      expect(engine.state.detachedVisitorCandidates.has("persisted")).toBe(
        true,
      );
      const result = await new D1FlushCoordinator().flush({
        db: f.db,
        storage: f.storage,
        engine,
        sitePk: 1,
        now: () => NOW,
      });
      expect(result.dependencies?.retried).toBe(1);
      expect(
        f.d1.db
          .prepare(
            "SELECT visit_id,status,perf_lcp_ms,created_at,updated_at FROM visits WHERE visit_id='dirty'",
          )
          .get(),
      ).toEqual({
        visit_id: "dirty",
        status: "hidden_pending",
        perf_lcp_ms: 321,
        created_at: NOW / 1000 - 2,
        updated_at: NOW / 1000 - 1,
      });
      expect(
        f.d1.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      ).toEqual([
        { event_id: "clean-event" },
        { event_id: "dirty-event" },
        // An M3 fact does not wait for its Visit; only effects stay pending.
        { event_id: "waiting-event" },
      ]);
      expect(engine.state.dirtyWatermark.size).toBe(0);
      expect(engine.state.dependencies.size).toBe(1);
    } finally {
      f.close();
    }
  });
  it("retains already-confirmed history without treating it as new D1 work", async () => {
    const f = fixture();
    try {
      f.seedVisit("clean", 0);
      f.seedEvent("clean-event", "clean", 0);
      const prepared = await f.prepare();
      importV1(f.storage, prepared, NOW);
      const engine = new LogDoStorageEngine(f.storage, () => {});
      expect(hasPendingD1Work(engine.state)).toBe(false);
      const result = await new D1FlushCoordinator().flush({
        db: f.db,
        storage: f.storage,
        engine,
        sitePk: 1,
        now: () => NOW,
      });
      expect(result.batches).toBe(0);
      expect(f.d1.batchCalls).toBe(0);
      expect(engine.realtime.events(0, NOW).map((e) => e.id)).toContain(
        "clean-event",
      );
      const pruned = engine.prune(NOW + 31 * 60_000);
      expect(pruned?.events).toEqual(["clean-event"]);
    } finally {
      f.close();
    }
  });
  it("rolls back WAL, marker and checkpoint together if activation fails, then retries", async () => {
    const f = fixture();
    try {
      f.seedVisit("dirty", 1);
      const prepared = await f.prepare();
      const original = f.storage.sql.exec;
      const sql = vi.spyOn(f.storage.sql, "exec");
      sql.mockImplementation((query, ...args) => {
        if (query.includes("INSERT INTO meta(k,v) VALUES (1"))
          throw new Error("injected marker failure");
        return original(query, ...args);
      });
      expect(() => importV1(f.storage, prepared, NOW)).toThrow(
        "injected marker failure",
      );
      sql.mockRestore();
      expect(readMigrationMarker(f.storage)).toBeNull();
      expect(readWalMeta(f.storage)).toBeNull();
      expect(
        f.storage.db.prepare("SELECT count(*) AS n FROM wal").get(),
      ).toEqual({ n: 0 });
      expect(
        f.storage.db.prepare("SELECT count(*) AS n FROM ckpt").get(),
      ).toEqual({ n: 0 });
      expect(
        f.storage.db.prepare("SELECT count(*) AS n FROM buffered_visits").get(),
      ).toEqual({ n: 1 });
      expect(importV1(f.storage, prepared, NOW).visits).toBe(1);
    } finally {
      f.close();
    }
  });
  it("paginates equal-timestamp D1 candidates and rejects previous streams or incomplete preparation", async () => {
    const f = fixture();
    try {
      for (let i = 0; i < 501; i++) f.seedD1("v" + String(i).padStart(4, "0"));
      const prepared = await f.prepare();
      expect(prepared.candidates).toHaveLength(501);
      expect(new Set(prepared.candidates.map((c) => c.visitId)).size).toBe(501);
      await expect(
        prepareV1Migration({
          db: f.db,
          siteId: "site",
          sitePk: 1,
          now: NOW,
          maxCandidates: 500,
        }),
      ).rejects.toThrow("capacity exceeded");
      f.d1.db.exec(
        "INSERT INTO ingest_streams(site_pk,epoch,to_seq) VALUES(1,3,20)",
      );
      await expect(f.prepare()).rejects.toThrow("previous stream");
      f.d1.db.exec("DELETE FROM ingest_streams WHERE site_pk=1");
      const failing = {
        ...f.db,
        all: async () => {
          throw new Error("D1 unavailable");
        },
      } as typeof f.db;
      await expect(
        prepareV1Migration({
          db: failing,
          siteId: "site",
          sitePk: 1,
          now: NOW,
        }),
      ).rejects.toThrow("D1 unavailable");
      expect(
        f.storage.db
          .prepare("SELECT name FROM sqlite_master WHERE name='meta'")
          .get(),
      ).toBeUndefined();
    } finally {
      f.close();
    }
  });
});

describe("LogDO rollback and re-entry", () => {
  const input = (
    f: ReturnType<typeof fixture>,
    engine: LogDoStorageEngine,
    now = NOW,
  ) => ({
    storage: f.storage,
    engine,
    db: f.db,
    siteId: "site",
    sitePk: 1,
    now,
  });
  it("preserves the pending stream backoff when exporting dirty rows", async () => {
    const f = fixture();
    try {
      f.seedVisit("visit", 1);
      f.seedEvent("event", "visit", 1);
      importV1(f.storage, await f.prepare(), NOW);
      const engine = new LogDoStorageEngine(f.storage, () => {});
      const retryAt = NOW + 90_000;
      f.storage.db.prepare("INSERT INTO meta(k,v) VALUES(2,?)").run(
        JSON.stringify({
          failures: 3,
          retryAt,
          lastError: "D1 temporarily unavailable",
        }),
      );
      await rollbackToV1(input(f, engine));
      for (const table of ["buffered_visits", "buffered_custom_events"]) {
        expect(
          f.storage.db
            .prepare(
              "SELECT flush_attempts,flush_due_at,last_flush_error FROM " +
                table,
            )
            .get(),
        ).toEqual({
          flush_attempts: 3,
          flush_due_at: retryAt,
          last_flush_error: "D1 temporarily unavailable",
        });
      }
    } finally {
      f.close();
    }
  });
  it("exports hot and cold pending work, replaces stale V1 rows, then reactivates with monotonic sequence and epoch", async () => {
    const f = fixture();
    try {
      f.seedVisit("cold", 1);
      f.seedVisit("hot", 1);
      f.seedEvent("pending", "hot", 1);
      f.seedEvent("waiting", "absent", 1, "waiting_for_visit");
      f.storage.db
        .prepare(
          "INSERT INTO analytics_sessions VALUES('site','session','visitor',?,?,7,'/entry','/last','hot',?)",
        )
        .run(NOW - 6000, NOW - 1000, NOW + 1800000);
      const first = importV1(f.storage, await f.prepare(), NOW);
      const engine = new LogDoStorageEngine(f.storage, () => {});
      const at = NOW + 31 * 60_000;
      engine.demote(["cold"], at);
      engine.append({
        k: "id",
        t: at,
        r: {
          kind: "identify",
          siteId: "site",
          visitId: "hot",
          userId: "new",
          userName: "",
          receivedAt: at,
        },
      });
      f.seedVisit("stale", 0);
      const back = await rollbackToV1(input(f, engine, at));
      expect(back.phase).toBe("v1");
      expect(back.exportedSeq).toBeGreaterThan(first.importedSeq);
      expect(readMigrationMarker(f.storage)).toEqual(back);
      expect(
        f.storage.db
          .prepare(
            "SELECT visit_id,dirty,user_id FROM buffered_visits ORDER BY visit_id",
          )
          .all(),
      ).toEqual([
        { visit_id: "cold", dirty: 1, user_id: "uid" },
        { visit_id: "hot", dirty: 1, user_id: "new" },
      ]);
      expect(
        f.storage.db
          .prepare(
            "SELECT event_id,dirty FROM buffered_custom_events ORDER BY event_id",
          )
          .all(),
      ).toEqual([
        { event_id: "pending", dirty: 1 },
        { event_id: "waiting", dirty: 1 },
      ]);
      expect(
        f.storage.db.prepare("SELECT page_count FROM analytics_sessions").get(),
      ).toEqual({ page_count: 7 });
      expect(await rollbackToV1(input(f, engine, at))).toEqual(back);
      // V1 continues accepting data after rollback.
      f.seedVisit("new-v1", 1);
      const prepared = await prepareV1Migration({
        db: f.db,
        siteId: "site",
        sitePk: 1,
        now: at + 1,
        base: back,
      });
      expect(
        f.d1.db.prepare("SELECT epoch,to_seq FROM ingest_streams").get(),
      ).toEqual({ epoch: back.epoch, to_seq: back.exportedSeq });
      const second = importV1(f.storage, prepared, at + 1);
      expect(second.importedSeq).toBeGreaterThan(back.exportedSeq);
      const recovered = new LogDoStorageEngine(f.storage.restart(), () => {});
      expect(recovered.state.cursor).toBe(back.exportedSeq);
      expect(recovered.state.epoch).toBe(back.epoch);
      expect(recovered.state.visits.size).toBe(3);
      await new D1FlushCoordinator().flush({
        db: f.db,
        storage: f.storage,
        engine: recovered,
        sitePk: 1,
        now: () => at + 1,
      });
      expect(recovered.state.epoch).toBeGreaterThan(back.epoch);
      expect(
        f.d1.db.prepare("SELECT visit_id FROM visits ORDER BY visit_id").all(),
      ).toEqual([
        { visit_id: "cold" },
        { visit_id: "hot" },
        { visit_id: "new-v1" },
      ]);
      expect(
        f.d1.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      ).toEqual([{ event_id: "pending" }, { event_id: "waiting" }]);
      expect(recovered.state.dependencies.size).toBe(1);
    } finally {
      f.close();
    }
  });

  it("reconciles a committed D1 batch when its local acknowledgement was lost", async () => {
    const f = fixture();
    try {
      f.seedVisit("visit", 1);
      f.seedEvent("event", "visit", 1);
      importV1(f.storage, await f.prepare(), NOW);
      const engine = new LogDoStorageEngine(f.storage, () => {});
      // Epoch is appended immediately before the first batch; fail only ack.
      f.storage.db.exec(
        "CREATE TRIGGER fail_ack BEFORE UPDATE ON wal WHEN instr(substr(new.p, length(old.p) + 1), '\"k\":\"ack\"') > 0 BEGIN SELECT RAISE(ABORT, 'ack failure'); END",
      );
      await expect(
        new D1FlushCoordinator().flush({
          db: f.db,
          storage: f.storage,
          engine,
          sitePk: 1,
          now: () => NOW,
        }),
      ).rejects.toThrow("ack failure");
      f.storage.db.exec("DROP TRIGGER fail_ack");
      expect(f.d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "event" },
      ]);
      const recovered = new LogDoStorageEngine(f.storage.restart(), () => {});
      const back = await rollbackToV1(input(f, recovered, NOW + 1));
      expect(back.cursor).toBe(4);
      expect(
        f.storage.db.prepare("SELECT dirty FROM buffered_visits").get(),
      ).toEqual({ dirty: 0 });
      expect(
        f.storage.db.prepare("SELECT dirty FROM buffered_custom_events").get(),
      ).toEqual({ dirty: 0 });
    } finally {
      f.close();
    }
  });

  it("keeps V2 authoritative on export failure, rejects unresolved patches, and retries a lost re-entry receipt", async () => {
    const f = fixture();
    try {
      f.seedVisit("visit", 1);
      importV1(f.storage, await f.prepare(), NOW);
      let engine = new LogDoStorageEngine(f.storage, () => {});
      const original = f.storage.sql.exec;
      const sql = vi.spyOn(f.storage.sql, "exec");
      sql.mockImplementation((query, ...args) => {
        if (query.includes("UPDATE meta SET v = ? WHERE k = 1"))
          throw new Error("export marker fault");
        return original(query, ...args);
      });
      await expect(rollbackToV1(input(f, engine))).rejects.toThrow(
        "export marker fault",
      );
      sql.mockRestore();
      expect(readMigrationMarker(f.storage)?.phase).toBe("v2");
      expect(
        f.storage.db.prepare("SELECT visit_id FROM buffered_visits").all(),
      ).toEqual([{ visit_id: "visit" }]);
      engine = new LogDoStorageEngine(f.storage.restart(), () => {});
      const back = await rollbackToV1(input(f, engine, NOW + 1));
      f.d1.loseResponseAfterCommit = true;
      await expect(
        prepareV1Migration({
          db: f.db,
          siteId: "site",
          sitePk: 1,
          now: NOW + 2,
          base: back,
        }),
      ).rejects.toThrow("lost D1 response");
      expect(readMigrationMarker(f.storage)).toEqual(back);
      const prepared = await prepareV1Migration({
        db: f.db,
        siteId: "site",
        sitePk: 1,
        now: NOW + 2,
        base: back,
      });
      importV1(f.storage, prepared, NOW + 2);
      engine = new LogDoStorageEngine(f.storage, () => {});
      engine.append({
        k: "id",
        t: NOW + 3,
        r: {
          kind: "identify",
          siteId: "site",
          visitId: "absent",
          userId: "x",
          userName: "",
          receivedAt: NOW + 3,
        },
      });
      await expect(rollbackToV1(input(f, engine, NOW + 3))).rejects.toThrow(
        "unresolved patches",
      );
      expect(readMigrationMarker(f.storage)?.phase).toBe("v2");
    } finally {
      f.close();
    }
  });
});

describe("LogDO rollback dependency reconciliation", () => {
  it("recognizes an already persisted dependency event and defers rollback during D1 outage", async () => {
    const f = fixture();
    try {
      f.seedD1("parent");
      f.seedEvent("waiting", "parent", 1, "waiting_for_visit");
      importV1(f.storage, await f.prepare(), NOW);
      const engine = new LogDoStorageEngine(f.storage, () => {});
      // Simulate a committed dependency whose local outcome did not survive.
      f.d1.db.exec(
        "INSERT INTO event_names(id,site_pk,name,created_at) VALUES(1,1,'click',123)",
      );
      f.d1.db
        .prepare(
          `INSERT INTO events(event_id,site_pk,visit_id,event_name_id,occurred_at,received_at,source,properties_json,node_count,payload_bytes)
        VALUES('waiting',1,'parent',1,?,?,'browser','{}',1,2)`,
        )
        .run(NOW - 900, NOW - 800);
      const args = {
        storage: f.storage,
        engine,
        db: f.db,
        siteId: "site",
        sitePk: 1,
        now: NOW,
      };
      const failing = {
        ...f.db,
        all: async () => {
          throw new Error("D1 unavailable");
        },
      } as typeof f.db;
      await expect(rollbackToV1({ ...args, db: failing })).rejects.toThrow(
        "D1 unavailable",
      );
      expect(readMigrationMarker(f.storage)?.phase).toBe("v2");
      expect(
        f.storage.db.prepare("SELECT dirty FROM buffered_custom_events").get(),
      ).toEqual({ dirty: 1 });
      const recovered = new LogDoStorageEngine(f.storage.restart(), () => {});
      await rollbackToV1({ ...args, engine: recovered });
      expect(
        f.storage.db
          .prepare("SELECT dirty,last_flush_error FROM buffered_custom_events")
          .get(),
      ).toEqual({ dirty: 0, last_flush_error: null });
      expect(
        f.d1.db.prepare("SELECT created_at FROM event_names WHERE id=1").get(),
      ).toEqual({ created_at: 123 });
    } finally {
      f.close();
    }
  });
});

describe("LogDO rollback after collection", () => {
  it("preserves cold Visit export timestamps and retires only unreferenced confirmed blocks", async () => {
    const f = fixture();
    try {
      f.seedVisit("live", 1);
      importV1(f.storage, await f.prepare(), NOW);
      const engine = new LogDoStorageEngine(f.storage, () => {});
      const consumer = new D1FlushCoordinator();
      await consumer.flush({
        db: f.db,
        storage: f.storage,
        engine,
        sitePk: 1,
        now: () => NOW,
      });
      engine.checkpoint();
      const pv = engine.realtime.pageview(engine.state.visits.get("live")!);
      for (let i = 0; i < 5; i++) {
        engine.append({ k: "pv", r: pv, t: NOW, w: 30 * 60_000 });
        engine.checkpoint();
      }
      await consumer.flush({
        db: f.db,
        storage: f.storage,
        engine,
        sitePk: 1,
        now: () => NOW,
        retireControlTail: true,
      });
      const at = NOW + 31 * 60_000;
      engine.demote(["live"], at);
      engine.checkpoint();
      const collected = engine.collect({
        realtimeSeqs: [],
        inFlightRanges: [],
        coldSegmentIds: [],
        walAfter: 0,
        coldAfter: 0,
        limit: 32,
      });
      expect(collected.wal.deleted).toBeGreaterThan(0);
      const recovered = new LogDoStorageEngine(f.storage.restart(), () => {});
      expect(recovered.state.coldDirectory.has("live")).toBe(true);
      const back = await rollbackToV1({
        storage: f.storage,
        engine: recovered,
        db: f.db,
        siteId: "site",
        sitePk: 1,
        now: at,
      });
      expect(back.phase).toBe("v1");
      expect(
        f.storage.db
          .prepare(
            "SELECT visit_id,dirty,created_at,updated_at FROM buffered_visits",
          )
          .all(),
      ).toEqual([
        {
          visit_id: "live",
          dirty: 0,
          created_at: NOW / 1000 - 2,
          updated_at: NOW / 1000 - 1,
        },
      ]);
    } finally {
      f.close();
    }
  });
});

describe("LogDO deterministic historical payload isolation", () => {
  it("preserves invalid V1 event data without blocking valid D1 work or falsely reporting a lossless rollback", async () => {
    const f = fixture();
    try {
      f.seedVisit("parent", 1);
      f.seedEvent("bad", "parent", 1);
      f.seedEvent("good", "parent", 1);
      f.storage.db
        .prepare(
          "UPDATE buffered_custom_events SET event_data_json=? WHERE event_id='bad'",
        )
        .run("{broken");
      const marker = importV1(f.storage, await f.prepare(), NOW);
      expect(marker).toMatchObject({ events: 1, quarantined: 1 });
      const engine = new LogDoStorageEngine(f.storage.restart(), () => {});
      const [[seq, error]] = Array.from(engine.state.quarantined.entries());
      expect(error).toBe("eventData must be valid JSON");
      expect(engine.state.events.has("bad")).toBe(false);
      const isolated = f.storage.db
        .prepare("SELECT p,err FROM quarantine WHERE s=?")
        .get(seq) as { p: string; err: string };
      expect(JSON.parse(isolated.p)).toMatchObject({
        event_id: "bad",
        event_data_json: "{broken",
        dirty: 1,
      });
      expect(isolated.err).toBe(error);
      await new D1FlushCoordinator().flush({
        db: f.db,
        storage: f.storage,
        engine,
        sitePk: 1,
        now: () => NOW,
      });
      expect(f.d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: "good" },
      ]);
      expect(engine.state.dirtyWatermark.size).toBe(0);
      engine.checkpoint();
      engine.collect({
        realtimeSeqs: [],
        inFlightRanges: [],
        coldSegmentIds: [],
        walAfter: 0,
        coldAfter: 0,
        limit: 32,
      });
      const recovered = new LogDoStorageEngine(f.storage.restart(), () => {});
      expect(recovered.state.quarantined.get(seq)).toBe(error);
      await expect(
        rollbackToV1({
          storage: f.storage,
          engine: recovered,
          db: f.db,
          siteId: "site",
          sitePk: 1,
          now: NOW,
        }),
      ).rejects.toThrow("quarantine");
      expect(readMigrationMarker(f.storage)?.phase).toBe("v2");
    } finally {
      f.close();
    }
  });
});

describe("LogDO migration rejection boundaries", () => {
  it("rejects invalid input, preexisting receipts and stale activation time without consuming V1 rows", async () => {
    const f = fixture();
    try {
      f.seedVisit("visit", 1);
      await expect(
        prepareV1Migration({ db: f.db, siteId: "site", sitePk: 0, now: NOW }),
      ).rejects.toThrow("Invalid LogDO migration input");
      const prepared = await f.prepare();
      expect(() => importV1(f.storage, prepared, NOW - 1)).toThrow(
        "activation time",
      );
      expect(readMigrationMarker(f.storage)).toBeNull();
      f.d1.db.exec(
        "INSERT INTO ingest_streams(site_pk,epoch,to_seq) VALUES(1,1,0)",
      );
      await expect(f.prepare()).rejects.toThrow("previous stream");
      f.d1.db.exec("DELETE FROM ingest_streams");
      expect(
        f.storage.db
          .prepare("SELECT visit_id,dirty FROM buffered_visits")
          .all(),
      ).toEqual([{ visit_id: "visit", dirty: 1 }]);
      const marker = importV1(f.storage, await f.prepare(), NOW);
      expect(() =>
        importV1(f.storage, { ...prepared, siteId: "other" }, NOW),
      ).toThrow("site mismatch");
      expect(importV1(f.storage, prepared, NOW)).toEqual(marker);
    } finally {
      f.close();
    }
  });
  it.each([
    [
      "empty identifier",
      "UPDATE buffered_visits SET visit_id=''",
      "Invalid empty V1 primary identifier",
    ],
    [
      "foreign visit",
      "UPDATE buffered_visits SET site_id='other'",
      "Cross-site V1 migration record",
    ],
    [
      "unknown state",
      "UPDATE buffered_visits SET status='unknown'",
      "Unknown V1 visit status",
    ],
  ])(
    "preserves the old buffer after rejecting %s",
    async (_name, sql, error) => {
      const f = fixture();
      try {
        f.seedVisit("visit", 1);
        f.storage.db.exec(sql);
        const before = f.storage.db
          .prepare("SELECT * FROM buffered_visits")
          .all();
        const awaited = await f.prepare();
        expect(() => importV1(f.storage, awaited, NOW)).toThrow(error);
        expect(readMigrationMarker(f.storage)).toBeNull();
        expect(
          f.storage.db.prepare("SELECT * FROM buffered_visits").all(),
        ).toEqual(before);
      } finally {
        f.close();
      }
    },
  );
});

describe("LogDO rollback receipt and admission boundaries", () => {
  it("defers export on a remote receipt beyond the local durable head", async () => {
    const f = fixture();
    try {
      f.seedVisit("visit", 1);
      importV1(f.storage, await f.prepare(), NOW);
      const engine = new LogDoStorageEngine(f.storage, () => {});
      const args = {
        storage: f.storage,
        engine,
        db: f.db,
        siteId: "site",
        sitePk: 1,
        now: NOW,
      };
      await expect(rollbackToV1({ ...args, siteId: "other" })).rejects.toThrow(
        "marker mismatch",
      );
      f.d1.db.exec(
        "INSERT INTO ingest_streams(site_pk,epoch,to_seq) VALUES(1,1,999)",
      );
      await expect(rollbackToV1(args)).rejects.toThrow("receipt mismatch");
      expect(readMigrationMarker(f.storage)?.phase).toBe("v2");
      expect(
        f.storage.db
          .prepare("SELECT visit_id,dirty FROM buffered_visits")
          .all(),
      ).toEqual([{ visit_id: "visit", dirty: 1 }]);
    } finally {
      f.close();
    }
  });
  it("rejects cross-site sessions and candidates atomically", async () => {
    const f = fixture();
    try {
      f.seedVisit("visit", 1);
      const prepared = await f.prepare();
      f.storage.db
        .prepare(
          "INSERT INTO analytics_sessions(site_id,session_id,visitor_id,started_at,last_activity_at,page_count,entry_path,last_path,last_visit_id,next_due_at) VALUES('other','s','v',?,?,1,'/','/','visit',?)",
        )
        .run(NOW, NOW, NOW + 1000);
      expect(() => importV1(f.storage, prepared, NOW)).toThrow(
        "Cross-site V1 migration session",
      );
      expect(readMigrationMarker(f.storage)).toBeNull();
      f.storage.db.exec("DELETE FROM analytics_sessions");
      f.seedD1("candidate");
      const second = await f.prepare();
      expect(second.candidates).toHaveLength(1);
      expect(() =>
        importV1(
          f.storage,
          {
            ...second,
            candidates: [{ ...second.candidates[0]!, siteId: "other" }],
          },
          NOW,
        ),
      ).toThrow("Invalid LogDO migrated candidate");
      expect(readMigrationMarker(f.storage)).toBeNull();
      expect(importV1(f.storage, second, NOW).phase).toBe("v2");
    } finally {
      f.close();
    }
  });
});

describe("LogDO V1 visibility watermarks", () => {
  it("uses a conservative fallback for old V1 rows and preserves exact or absent watermarks through rollback and re-entry", async () => {
    const f = fixture();
    try {
      f.seedVisit("legacy", 1);
      f.seedVisit("exact", 1);
      f.seedVisit("absent", 1);
      f.seedVisit("hidden", 1, "hidden_pending");
      f.storage.db.exec(
        "UPDATE buffered_visits SET visibility_at=started_at+500 WHERE visit_id='exact'; UPDATE buffered_visits SET visibility_at=0 WHERE visit_id='absent'; UPDATE buffered_visits SET hidden_at=started_at+250 WHERE visit_id='hidden'",
      );
      importV1(f.storage, await f.prepare(), NOW);
      const engine = new LogDoStorageEngine(f.storage, () => {});
      const state = engine.state;
      expect(state.visits.get("legacy")?.visibilityAt).toBe(NOW - 1000);
      expect(state.visits.get("exact")?.visibilityAt).toBe(NOW - 1500);
      expect(state.visits.get("absent")?.visibilityAt).toBeNull();
      expect(state.visits.get("hidden")?.visibilityAt).toBe(NOW - 1000);
      const hide = (visitId: string, eventAt: number) =>
        engine.append({
          k: "vis",
          t: NOW,
          r: {
            kind: "visibility",
            siteId: "site",
            visitId,
            visibilityState: "hidden",
            eventAt,
            receivedAt: NOW,
          },
        });
      expect(hide("legacy", NOW - 1500).result.changed).toBe(false);
      expect(state.visits.get("legacy")?.status).toBe("open");
      // Known precise watermark must not be confused with more recent
      // non-visibility activity.
      expect(hide("exact", NOW - 1250).result.changed).toBe(true);
      expect(state.visits.get("exact")?.visibilityAt).toBe(NOW - 1250);
      expect(hide("absent", NOW - 1750).result.changed).toBe(true);
      const back = await rollbackToV1({
        storage: f.storage,
        engine,
        db: f.db,
        siteId: "site",
        sitePk: 1,
        now: NOW,
      });
      expect(
        f.storage.db
          .prepare(
            "SELECT visibility_at FROM buffered_visits WHERE visit_id='exact'",
          )
          .get(),
      ).toEqual({ visibility_at: NOW - 1250 });
      const prepared = await prepareV1Migration({
        db: f.db,
        siteId: "site",
        sitePk: 1,
        now: NOW + 1,
        base: back,
      });
      importV1(f.storage, prepared, NOW + 1);
      const recovered = new LogDoStorageEngine(f.storage.restart(), () => {});
      expect(recovered.state.visits.get("legacy")?.visibilityAt).toBe(
        NOW - 1000,
      );
      expect(recovered.state.visits.get("exact")).toMatchObject({
        visibilityAt: NOW - 1250,
        status: "hidden_pending",
      });
      expect(recovered.state.visits.get("absent")?.visibilityAt).toBe(
        NOW - 1750,
      );
    } finally {
      f.close();
    }
  });
});
