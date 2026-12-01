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
    const opts = (version) => ({
      modules: true,
      scriptPath: entry,
      compatibilityDate: "2026-03-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: {
        INGEST_DO: { className: "IngestDurableObject", useSQLite: true },
      },
      durableObjectsPersist: path.join(dir, "do"),
      d1Databases: { DB: "logdo-smoke" },
      d1Persist: path.join(dir, "d1"),
      bindings: {
        INGEST_ENGINE: version,
        DAILY_SALT_SECRET: "test-secret",
        SESSION_WINDOW_MINUTES: "30",
        INSIGHTFLARE_E2E: "1",
      },
    });
    const open = (version) =>
      new Miniflare({
        ...convertV4MiniflareOptions(opts(version)),
        resourcePersistencePath: path.join(dir, "persist"),
      });
    let mf = open("v1");
    try {
      const db = await mf.getD1Database("DB");
      const sql = fs
        .readFileSync(path.join(root, "docs/schema.sql"), "utf8")
        .replace(/^--.*$/gm, "");
      // Full schema generated in statement order; D1 exec handles statements individually.
      const statements = sql
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean);
      for (let i = 0; i < statements.length; i += 40)
        await db.batch(statements.slice(i, i + 40).map((s) => db.prepare(s)));
      await db
        .prepare(
          "INSERT INTO site_identities(site_pk,site_id) VALUES(1,'site')",
        )
        .run();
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
      mf = open("v2");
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
      mf = open("v2");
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
      mf = open("v2");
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
