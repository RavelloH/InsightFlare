// Standalone real workerd smoke test; uses Wrangler's bundled Miniflare.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";

const resolve = createRequire(import.meta.url).resolve;
const miniflare = await import(
  pathToFileURL(
    resolve("miniflare", {
      paths: [path.dirname(resolve("wrangler"))],
    }),
  ).href
);
const { Miniflare, convertV4MiniflareOptions } = miniflare;
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insightflare-logdo-"));
  const entry = path.join(dir, "worker.mjs");
  const root = process.cwd();
  try {
    await build({
      stdin: {
        contents: `
 import {IngestDurableObject} from "@/lib/edge/ingest/durable-object";
 export {IngestDurableObject};
 export default {fetch(req,env){return env.INGEST_DO.get(env.INGEST_DO.idFromName("site")).fetch(req);}};
 `,
        resolveDir: root,
        loader: "ts",
      },
      outfile: entry,
      bundle: true,
      format: "esm",
      platform: "neutral",
      conditions: ["workerd", "worker", "import"],
      external: ["cloudflare:*", "node:*"],
      tsconfig: path.join(root, "tsconfig.json"),
      logLevel: "warning",
    });
    const opts = (version, scope = "migration") => ({
      modules: true,
      scriptPath: entry,
      compatibilityDate: "2026-03-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: {
        INGEST_DO: { className: "IngestDurableObject", useSQLite: true },
      },
      durableObjectsPersist: path.join(dir, scope, "do"),
      d1Databases: { DB: "logdo-smoke" },
      d1Persist: path.join(dir, scope, "d1"),
      bindings: {
        ...(version === undefined ? {} : { INGEST_ENGINE: version }),
        DAILY_SALT_SECRET: "test-secret",
        SESSION_WINDOW_MINUTES: "30",
        INSIGHTFLARE_E2E: "1",
      },
    });
    const open = (version, scope = "migration") => {
      fs.mkdirSync(path.join(dir, scope), { recursive: true });
      return new Miniflare({
        ...convertV4MiniflareOptions(opts(version, scope)),
        resourcePersistencePath: path.join(dir, scope, "persist"),
      });
    };
    const schema = fs
      .readFileSync(path.join(root, "docs/schema.sql"), "utf8")
      .replace(/^--.*$/gm, "");
    const schemaStatements = schema
      .split(";")
      .map((statement) => statement.trim())
      .filter(Boolean);
    const initializeDatabase = async (db) => {
      for (let i = 0; i < schemaStatements.length; i += 40) {
        await db.batch(
          schemaStatements
            .slice(i, i + 40)
            .map((statement) => db.prepare(statement)),
        );
      }
      await db
        .prepare(
          "INSERT INTO site_identities(site_pk,site_id) VALUES(1,'site')",
        )
        .run();
    };
    const startReplayRuntime = async (version, scope, initialize = false) => {
      const replayMf = open(version, scope);
      const db = await replayMf.getD1Database("DB");
      if (initialize) await initializeDatabase(db);
      const ingest = async (kind, visitId, at, extra = {}) => {
        const response = await replayMf.dispatchFetch("http://local/ingest", {
          method: "POST",
          body: JSON.stringify({
            client: {
              kind,
              siteId: "site",
              visitId,
              visitorId: "visitor",
              timestamp: at,
              startedAt: at,
              hostname: "example.com",
              pathname: "/page",
              ...extra,
            },
            request: {
              method: "POST",
              url: "https://example.com",
              headers: { "user-agent": "Mozilla/5.0" },
              body: "",
              receivedAt: at,
              cf: { country: "JP" },
            },
            trace: {
              id: `differential-${kind}-${visitId}-${at}`,
              source: "test",
              acceptedAt: at,
            },
          }),
        });
        const body = await response.text();
        assert.equal(response.status, 202, body);
        return body;
      };
      const get = async (pathname) => {
        const response = await replayMf.dispatchFetch(
          `http://local${pathname}`,
        );
        assert.equal(response.status, 200, await response.clone().text());
        return response.json();
      };
      const flush = async () => {
        const response = await replayMf.dispatchFetch(
          "http://local/flush?force=1",
          { method: "POST" },
        );
        assert.equal(response.status, 200, await response.clone().text());
      };
      return { db, flush, get, ingest, mf: replayMf };
    };

    const runRealtimeOrderProbe = async (version, scope, at) => {
      const runtime = await startReplayRuntime(version, scope, true);
      try {
        await runtime.ingest("pageview", "order-visit", at);
        await runtime.ingest("custom_event", "order-visit", at, {
          eventId: "order-purchase",
          eventName: "purchase",
          eventData: { currency: "USD" },
        });
        await runtime.ingest("leave", "order-visit", at, {
          durationMs: 0,
        });
        const snapshot = await runtime.get(
          `/snapshot?from=${at}&to=${at}&limit=2`,
        );
        return snapshot.events.map((event) => ({
          eventAt: event.eventAt,
          eventKind: event.eventKind,
          eventName: event.eventName,
          eventType: event.eventType,
          id: event.id,
          visitId: event.visitId,
        }));
      } finally {
        await runtime.mf.dispose();
      }
    };

    const runPerformanceProbe = async (version, scope, at) => {
      const runtime = await startReplayRuntime(version, scope, true);
      try {
        await runtime.ingest("pageview", "perf-visit", at);
        await runtime.ingest("leave", "perf-visit", at + 10, {
          performance: { lcp: 321 },
        });
        await runtime.ingest("leave", "perf-visit", at + 20, {
          performance: { fcp: 123 },
        });
        await runtime.flush();
        return await runtime.db
          .prepare(
            "SELECT status,perf_ttfb_ms,perf_fcp_ms,perf_lcp_ms,perf_cls,perf_inp_ms FROM visits WHERE visit_id='perf-visit'",
          )
          .first();
      } finally {
        await runtime.mf.dispose();
      }
    };

    const runD1ParentProbe = async (version, scope, at) => {
      // Seed the legacy D1-only parent, then restart with the selected engine.
      const seed = await startReplayRuntime("v1", scope, true);
      let parentSessionId;
      try {
        await seed.ingest("pageview", "d1-parent", at, {
          visitorId: "d1-visitor",
        });
        await seed.flush();
        parentSessionId = await seed.db
          .prepare("SELECT session_id FROM visits WHERE visit_id='d1-parent'")
          .first("session_id");
      } finally {
        await seed.mf.dispose();
      }

      const runtime = await startReplayRuntime(version, scope, false);
      try {
        await runtime.ingest("custom_event", "d1-parent", at + 60_000, {
          eventId: "d1-parent-event",
          eventName: "purchase",
          eventData: { currency: "USD" },
          visitorId: "d1-visitor",
        });
        await runtime.ingest("pageview", "d1-next", at + 120_000, {
          visitorId: "d1-visitor",
        });
        await runtime.flush();
        const rows = await runtime.db
          .prepare(
            "SELECT visit_id,session_id,last_activity_at FROM visits WHERE visit_id IN ('d1-parent','d1-next') ORDER BY visit_id",
          )
          .all();
        const events = await runtime.db
          .prepare(
            "SELECT e.event_id,n.name AS event_name,e.visit_id FROM custom_events e JOIN custom_event_names n ON n.id=e.event_name_id WHERE e.event_id='d1-parent-event'",
          )
          .all();
        return {
          parentSessionId,
          events: events.results,
          rows: rows.results.map((row) => ({
            lastActivityAt: row.last_activity_at,
            sessionId: row.session_id,
            visitId: row.visit_id,
          })),
        };
      } finally {
        await runtime.mf.dispose();
      }
    };
    // Exercise real SQLite pagination on both sides of the migration.
    // All data lives in an isolated, temporary local persistence scope.
    const runCapacityProbe = async () => {
      const scope = "capacity";
      const visitCount = 520;
      const candidateCount = 530;
      const eventCount = 52;
      const expectedVisits = Array.from(
        { length: visitCount },
        (_, i) => "capacity-" + String(i).padStart(4, "0"),
      );
      const expectedEvents = expectedVisits
        .filter((_, i) => i % 10 === 0)
        .map((id) => "event-" + id);
      const seed = await startReplayRuntime("v1", scope, true);
      let before;
      try {
        const at = Date.now();
        for (let start = 0; start < candidateCount; start += 50) {
          await seed.db.batch(
            Array.from(
              { length: Math.min(50, candidateCount - start) },
              (_, offset) => {
                const id =
                  "candidate-" + String(start + offset).padStart(4, "0");
                return seed.db
                  .prepare(
                    "INSERT INTO visits(visit_id,site_id,site_pk,visitor_id,session_id,status,started_at,last_activity_at,pathname,hostname) VALUES(?,'site',1,?,?,'open',?,?,'/candidate','example.com')",
                  )
                  .bind(id, id, id, at, at);
              },
            ),
          );
        }
        for (const [i, id] of expectedVisits.entries()) {
          await seed.ingest("pageview", id, Date.now(), { visitorId: id });
          if (i % 10 === 0)
            await seed.ingest("custom_event", id, Date.now(), {
              visitorId: id,
              eventId: "event-" + id,
              eventName: "purchase",
              eventData: { index: i },
            });
        }
        before = await seed.get("/diagnostic");
        assert.equal(before.visits.total, visitCount);
        assert.equal(before.customEvents.total, eventCount);
      } finally {
        await seed.mf.dispose();
      }
      const runtime = await startReplayRuntime("v2", scope);
      try {
        const begin = performance.now();
        const migrated = await runtime.get("/diagnostic");
        const migrationMs = performance.now() - begin;
        assert.equal(migrated.logdo.engine, "v2");
        assert.equal(migrated.visits.total, visitCount);
        assert.equal(migrated.customEvents.total, eventCount);
        assert.equal(migrated.logdo.detachedCandidates, candidateCount);
        // Migration schedules overdue dirty work immediately. Observe the
        // actual Workerd alarm path without /flush or a synthetic alarm call.
        const started = Date.now();
        let state = migrated;
        while (state.visits.dirty.total || state.customEvents.dirty) {
          assert.ok(
            Date.now() - started < 60_000,
            "natural Workerd alarm did not drain migration backlog",
          );
          await new Promise((resolve) => setTimeout(resolve, 250));
          state = await runtime.get("/diagnostic");
        }
        const visits = (
          await runtime.db
            .prepare(
              "SELECT visit_id FROM visits WHERE visit_id LIKE 'capacity-%' ORDER BY visit_id",
            )
            .all()
        ).results.map((r) => r.visit_id);
        const events = (
          await runtime.db
            .prepare("SELECT event_id FROM custom_events ORDER BY event_id")
            .all()
        ).results.map((r) => r.event_id);
        assert.deepEqual(visits, expectedVisits);
        assert.deepEqual(events, expectedEvents);
        assert.equal(state.logdo.dependencies, 0);
        console.log(
          "REAL_WORKERD_CAPACITY_PASS",
          JSON.stringify({
            visitCount,
            candidateCount,
            eventCount,
            migrationMs: Math.round(migrationMs),
            drainMs: Date.now() - started,
            dirtyBefore: before.visits.dirty.total,
            dirtyAfter: state.visits.dirty.total,
            checkpointBytes: migrated.logdo.checkpointBytes,
          }),
        );
      } finally {
        await runtime.mf.dispose();
      }
    };
    let mf = open("v1");
    try {
      const db = await mf.getD1Database("DB");
      await initializeDatabase(db);
      const t = Date.now();
      const ingest = async (kind, visitId, extra = {}) => {
        const r = await mf.dispatchFetch("http://local/ingest", {
          method: "POST",
          body: JSON.stringify({
            client: {
              kind,
              siteId: "site",
              visitId,
              visitorId: "visitor",
              timestamp: t,
              startedAt: t,
              hostname: "example.com",
              pathname: "/page",
              ...extra,
            },
            request: {
              method: "POST",
              url: "https://example.com",
              headers: { "user-agent": "Mozilla/5.0" },
              body: "",
              receivedAt: t,
              cf: { country: "JP" },
            },
            trace: { id: "smoke", source: "test", acceptedAt: t },
          }),
        });
        const body = await r.text();
        assert.equal(r.status, 202, body);
        return body;
      };
      const get = async (p) => {
        const r = await mf.dispatchFetch("http://local" + p);
        assert.equal(r.status, 200, await r.clone().text());
        return r.json();
      };
      const flush = async () => {
        const r = await mf.dispatchFetch("http://local/flush?force=1", {
          method: "POST",
        });
        assert.equal(r.status, 200, await r.clone().text());
      };
      await ingest("pageview", "old");
      await ingest("custom_event", "old", {
        eventId: "old-event",
        eventName: "click",
        eventData: { button: "buy" },
      });
      await ingest("identify", "old", {
        userId: "user-old",
        userName: "Old User",
      });
      await ingest("leave", "old", {
        performanceVisitId: "old",
        performance: { lcp: 321 },
      });
      await ingest("pageview", "hidden", { visitorId: "other-visitor" });
      await ingest("visibility", "hidden", { visibilityState: "hidden" });
      assert.equal(
        await ingest("custom_event", "parent", {
          eventId: "waiting-event",
          eventName: "click",
          eventData: { button: "waiting" },
        }),
        "ignored:waiting_for_visit",
      );
      const before = await get("/diagnostic");
      assert.equal(before.visits.total, 2);
      assert.equal(before.visits.dirty.total, 2);
      assert.equal(before.customEvents.total, 2);
      // New isolate, same physical DO/D1 SQLite files. No prior flush.
      await mf.dispose();
      mf = open(undefined);
      const migrated = await get("/diagnostic");
      assert.equal(migrated.logdo.engine, "v2");
      assert.equal(migrated.visits.total, 2);
      assert.equal(migrated.visits.dirty.total, 2);
      assert.equal(migrated.customEvents.total, 2);
      assert.equal(migrated.logdo.dependencies, 1);
      await ingest("pageview", "new", { visitorId: "new-visitor" });
      await ingest("pageview", "parent", { visitorId: "parent-visitor" });
      await flush();
      const db2 = await mf.getD1Database("DB");
      const visits = await db2
        .prepare("SELECT visit_id FROM visits ORDER BY visit_id")
        .all();
      const events = await db2
        .prepare("SELECT event_id FROM custom_events")
        .all();
      assert.deepEqual(
        visits.results.map((x) => x.visit_id),
        ["hidden", "new", "old", "parent"],
      );
      assert.deepEqual(
        events.results.map((x) => x.event_id),
        ["old-event", "waiting-event"],
      );
      const terminal = await db2
        .prepare(
          "SELECT status,user_id,perf_lcp_ms FROM visits WHERE visit_id='old'",
        )
        .first();
      assert.deepEqual(terminal, {
        status: "complete",
        user_id: "user-old",
        perf_lcp_ms: 321,
      });
      assert.equal(
        await db2
          .prepare("SELECT status FROM visits WHERE visit_id='hidden'")
          .first("status"),
        "hidden_pending",
      );
      const receipt = await db2
        .prepare("SELECT epoch,to_seq FROM ingest_streams WHERE site_pk=1")
        .first();
      // A deliberately incorrect cursor guard must roll back the entire batch.
      await assert.rejects(
        db2.batch([
          db2
            .prepare(
              "SELECT CASE WHEN EXISTS (SELECT 1 FROM ingest_streams WHERE site_pk=? AND epoch=? AND to_seq=?) THEN 1 ELSE json('stream_cas_failed') END",
            )
            .bind(1, receipt.epoch, receipt.to_seq + 1),
          db2.prepare(
            "UPDATE visits SET user_id='stale-writer' WHERE visit_id='old'",
          ),
        ]),
      );
      assert.equal(
        await db2
          .prepare("SELECT user_id FROM visits WHERE visit_id='old'")
          .first("user_id"),
        "user-old",
      );
      await mf.dispose();
      mf = open(undefined);
      const restarted = await get("/diagnostic");
      assert.equal(restarted.visits.total, 4);
      assert.equal(restarted.visits.dirty.total, 0);
      await mf.dispose();
      mf = open("v1");
      const rollback = await get("/diagnostic");
      assert.equal(rollback.logdo, undefined);
      assert.equal(rollback.visits.total, 4);
      await ingest("pageview", "after");
      await mf.dispose();
      mf = open(undefined);
      await flush();
      const db3 = await mf.getD1Database("DB");
      assert.deepEqual(
        (
          await db3
            .prepare("SELECT visit_id FROM visits ORDER BY visit_id")
            .all()
        ).results.map((x) => x.visit_id),
        ["after", "hidden", "new", "old", "parent"],
      );
      const differentialAt = Date.now();
      // Each engine gets a fresh store and the same payloads/timestamps.
      const orderV1 = await runRealtimeOrderProbe(
        "v1",
        "differential-order-v1",
        differentialAt,
      );
      const orderV2 = await runRealtimeOrderProbe(
        "v2",
        "differential-order-v2",
        differentialAt,
      );
      assert.deepEqual(
        orderV1.map((event) => event.eventKind),
        ["pageview", "custom_event"],
      );
      assert.deepEqual(orderV2, orderV1);

      const performanceV1 = await runPerformanceProbe(
        "v1",
        "differential-performance-v1",
        differentialAt,
      );
      const performanceV2 = await runPerformanceProbe(
        "v2",
        "differential-performance-v2",
        differentialAt,
      );
      assert.deepEqual(performanceV1, {
        status: "complete",
        perf_ttfb_ms: null,
        perf_fcp_ms: 123,
        perf_lcp_ms: null,
        perf_cls: null,
        perf_inp_ms: null,
      });
      assert.deepEqual(performanceV2, performanceV1);

      const parentV1 = await runD1ParentProbe(
        "v1",
        "differential-parent-v1",
        differentialAt,
      );
      const parentV2 = await runD1ParentProbe(
        "v2",
        "differential-parent-v2",
        differentialAt,
      );
      assert.equal(
        parentV1.rows.find((row) => row.visitId === "d1-next")?.sessionId,
        parentV1.parentSessionId,
      );
      assert.deepEqual(parentV1.events, [
        {
          event_id: "d1-parent-event",
          event_name: "purchase",
          visit_id: "d1-parent",
        },
      ]);
      assert.deepEqual(parentV2, parentV1);
      console.log(
        "REAL_WORKERD_DIFFERENTIAL_PASS",
        JSON.stringify({
          realtimeOrder: orderV1.map((event) => event.eventKind),
          performance: performanceV1,
          d1Parent: parentV1,
        }),
      );
      console.log(
        "REAL_WORKERD_MIGRATION_PASS",
        JSON.stringify({
          before: before.visits,
          migrated: migrated.logdo,
          restarted: restarted.logdo,
          rollback: rollback.visits.total,
        }),
      );
    } finally {
      await mf.dispose();
    }
    await runCapacityProbe();

    // The accepted visibility watermark must survive both migration and
    // ordinary V2 restart, including a later custom-event activity time.
    const visibilityProbe = async (version, scope) => {
      const at = Date.now() - 10_000;
      const seed = await startReplayRuntime(version, scope, true);
      try {
        await seed.ingest("pageview", "visibility-visit", at);
        await seed.ingest("visibility", "visibility-visit", at + 1000, {
          visibilityState: "hidden",
        });
        await seed.ingest("visibility", "visibility-visit", at + 2000, {
          visibilityState: "visible",
        });
        await seed.ingest("custom_event", "visibility-visit", at + 4000, {
          eventId: "visibility-activity",
          eventName: "click",
          eventData: {},
        });
        await seed.flush();
      } finally {
        await seed.mf.dispose();
      }
      const runtime = await startReplayRuntime("v2", scope, false);
      try {
        await runtime.ingest("visibility", "visibility-visit", at + 1500, {
          visibilityState: "hidden",
        });
        await runtime.flush();
        const query = () =>
          runtime.db
            .prepare(
              "SELECT status,last_activity_at FROM visits WHERE visit_id='visibility-visit'",
            )
            .first();
        const stale = await query();
        assert.equal(stale.status, "open");
        assert.equal(stale.last_activity_at, at + 4000);
        // An actual visibility transition may predate non-visibility
        // activity. Do not use last_activity_at for known watermarks.
        await runtime.ingest("visibility", "visibility-visit", at + 3000, {
          visibilityState: "hidden",
        });
        await runtime.flush();
        const valid = await query();
        assert.equal(valid.status, "hidden_pending");
        return { stale: stale.status, valid: valid.status };
      } finally {
        await runtime.mf.dispose();
      }
    };
    const migratedVisibility = await visibilityProbe(
      "v1",
      "visibility-migrated",
    );
    const restartedVisibility = await visibilityProbe(
      "v2",
      "visibility-restarted",
    );
    assert.deepEqual(migratedVisibility, restartedVisibility);
    console.log(
      "REAL_WORKERD_VISIBILITY_WATERMARK_PASS",
      JSON.stringify(migratedVisibility),
    );

    // A real WebSocket upgrade must accelerate an already armed unattended
    // batch. Observe the natural alarm, never /flush or a synthetic callback.
    const demand = await startReplayRuntime("v2", "viewer-demand", true);
    const sockets = [];
    try {
      const at = Date.now();
      await demand.ingest("pageview", "unattended", at);
      await demand.ingest("leave", "unattended", at + 1);
      const before = await demand.get("/diagnostic");
      assert.equal(before.logdo.engine, "v2");
      assert.ok(before.logdo.schedule.d1At >= at + 180_000);
      assert.ok(before.logdo.schedule.d1At <= Date.now() + 180_000);
      assert.equal(before.visits.dirty.total, 1);
      assert.equal(
        (await demand.db.prepare("SELECT count(*) AS n FROM visits").first()).n,
        0,
      );
      const connect = async () => {
        const res = await demand.mf.dispatchFetch("http://local/ws", {
          headers: {
            Upgrade: "websocket",
            "x-insightflare-realtime-user": "viewer",
            "x-insightflare-realtime-lease-until": String(Date.now() + 600_000),
          },
        });
        assert.equal(res.status, 101);
        const socket = res.webSocket;
        assert.ok(socket, "Missing real Workerd WebSocket");
        sockets.push(socket);
        const snapshot = new Promise((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error("No initial snapshot")),
            10_000,
          );
          socket.addEventListener("message", (event) => {
            const payload = JSON.parse(String(event.data));
            if (payload.data?.events) {
              clearTimeout(timeout);
              resolve(payload);
            }
          });
        });
        socket.accept();
        return snapshot;
      };
      const connectedAt = Date.now();
      const snapshot = await connect();
      assert.ok(
        snapshot.data.events.some((event) => event.visitId === "unattended"),
      );
      let state = await demand.get("/diagnostic");
      while (state.visits.dirty.total) {
        assert.ok(
          Date.now() - connectedAt < 15_000,
          "First viewer did not accelerate natural D1 alarm",
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
        state = await demand.get("/diagnostic");
      }
      assert.deepEqual(
        await demand.db.prepare("SELECT visit_id,status FROM visits").first(),
        { visit_id: "unattended", status: "complete" },
      );
      const drainMs = Date.now() - connectedAt;
      const observedAt = Date.now();
      await demand.ingest("pageview", "observed", observedAt);
      const observed = await demand.get("/diagnostic");
      assert.ok(observed.logdo.schedule.d1At >= observedAt + 60_000);
      assert.ok(observed.logdo.schedule.d1At <= Date.now() + 60_000);
      await connect();
      const second = await demand.get("/diagnostic");
      assert.equal(second.logdo.schedule.d1At, observed.logdo.schedule.d1At);
      assert.equal(second.visits.dirty.total, 1);
      console.log(
        "REAL_WORKERD_VIEWER_DEMAND_PASS",
        JSON.stringify({
          unattendedDelayMs: before.logdo.schedule.d1At - at,
          observedDelayMs: observed.logdo.schedule.d1At - observedAt,
          drainMs,
          secondConnectionPreservedDeadline: true,
        }),
      );
    } finally {
      for (const socket of sockets) socket.close(1000, "Probe complete");
      await demand.mf.dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
