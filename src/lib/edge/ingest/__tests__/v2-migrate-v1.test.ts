import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import { initializeIngestSqlSchema } from "@/lib/edge/ingest/schema";
import { D1FlushCoordinator } from "@/lib/edge/ingest/v2/d1-flush";
import { hasPendingD1Work } from "@/lib/edge/ingest/v2/d1-planner";
import { LogDoStorageEngine } from "@/lib/edge/ingest/v2/engine-storage";
import {
  importV1,
  prepareV1Migration,
  readMigrationMarker,
} from "@/lib/edge/ingest/v2/migrate-v1";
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
  ) =>
    storage.db
      .prepare(
        `INSERT INTO buffered_custom_events(event_id,site_id,visit_id,occurred_at,received_at,sequence,event_name,event_data_json,
    user_id,dirty,flush_attempts,last_flush_error,flush_due_at,created_at)
    VALUES(?,'site',?,?,?,0,'click','{"button":"buy"}','uid',?,2,?,?,?)`,
      )
      .run(id, parent, NOW - 900, NOW - 800, dirty, error, NOW, NOW / 1000 - 1);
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
        "INSERT INTO custom_event_names(id,site_id,site_pk,name,last_seen_at) VALUES(1,'site',1,'click',123)",
      );
      f.d1.db
        .prepare(
          `INSERT INTO custom_events(event_id,site_id,site_pk,visit_id,event_name_id,occurred_at,received_at,node_count,value_count)
        VALUES('clean-event','site',1,'clean',1,?,?,0,0)`,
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
        f.d1.db
          .prepare("SELECT event_id FROM custom_events ORDER BY event_id")
          .all(),
      ).toEqual([{ event_id: "clean-event" }, { event_id: "dirty-event" }]);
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
