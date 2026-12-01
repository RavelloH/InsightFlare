// Isolated D1 binding experiment, not a production migration.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";

const resolve = createRequire(import.meta.url).resolve;
const { Miniflare, convertV4MiniflareOptions } = await import(
  pathToFileURL(
    resolve("miniflare", { paths: [path.dirname(resolve("wrangler"))] }),
  ).href
);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "logdo-cutover-"));
let mf;
try {
  // Reuse the actual V1/V2 SQL builders, including dictionary/event payloads.
  const builders = path.join(dir, "builders.mjs");
  await build({
    stdin: {
      contents: `
    export {prepareVisitStatements} from "@/lib/edge/ingest/visit-statement-builder";
    export {prepareDictionaryUpsertStatement,prepareCustomEventStatements,prepareAtomicCustomEventStatements} from "@/lib/edge/ingest/legacy-event-statement-builder";
    export {expandCustomEventDataJson} from "@/lib/edge/ingest/custom-event-json";
    export {makeStreamBatchPlan} from "@/lib/edge/ingest/v2/stream-receipt";
  `,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    outfile: builders,
    bundle: true,
    platform: "node",
    format: "esm",
    tsconfig: path.resolve("tsconfig.json"),
  });
  const {
    prepareVisitStatements,
    prepareDictionaryUpsertStatement,
    prepareCustomEventStatements,
    prepareAtomicCustomEventStatements,
    expandCustomEventDataJson,
    makeStreamBatchPlan,
  } = await import(pathToFileURL(builders).href);
  mf = new Miniflare({
    ...convertV4MiniflareOptions({
      modules: true,
      script: "export default {fetch(){return new Response('ok')}}",
      compatibilityDate: "2026-03-01",
      d1Databases: { DB: "cutover-test" },
    }),
    resourcePersistencePath: path.join(dir, "persist"),
  });
  const db = await mf.getD1Database("DB");
  const schema = fs
    .readFileSync("docs/schema.sql", "utf8")
    .replace(/^--.*$/gm, "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  for (let i = 0; i < schema.length; i += 40)
    await db.batch(schema.slice(i, i + 40).map((s) => db.prepare(s)));
  const query = (sql, ...args) => db.prepare(sql).bind(...args);
  const run = (sql, ...args) => query(sql, ...args).run();
  const first = (sql, ...args) => query(sql, ...args).first();
  const batch = (statements) =>
    db.batch(statements.map((s) => query(s.sql, ...(s.bindings ?? []))));
  const stmt = (sql, ...bindings) => ({ sql, bindings });
  const metrics = (results) =>
    results.reduce(
      (sum, r) => ({
        reads: sum.reads + (r.meta?.rows_read ?? 0),
        writes: sum.writes + (r.meta?.rows_written ?? 0),
      }),
      { reads: 0, writes: 0 },
    );
  await run(
    "INSERT INTO site_identities(site_pk,site_id) VALUES(1,'site'),(2,'other')",
  );
  const visit = (id, user, siteId = "site") => ({
    visitId: id,
    siteId,
    visitorId: "visitor",
    sessionId: "session",
    status: "complete",
    startedAt: 1000,
    lastActivityAt: 2000,
    endedAt: 2000,
    finalizedAt: 2000,
    durationMs: 1000,
    durationSource: "server",
    exitReason: "pagehide",
    pathname: "/",
    queryString: "",
    hashFragment: "",
    hostname: "example.com",
    title: "",
    referrerUrl: "",
    referrerHost: "",
    utmSource: "",
    utmMedium: "",
    utmCampaign: "",
    utmTerm: "",
    utmContent: "",
    isEU: 0,
    country: "JP",
    region: "",
    regionCode: "",
    city: "",
    continent: "",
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
    language: "",
    userId: user,
    userName: user,
    perfTtfbMs: null,
    perfFcpMs: null,
    perfLcpMs: 321,
    perfCls: null,
    perfInpMs: null,
    createdAt: 1,
    updatedAt: user === "old" ? 2 : 3,
  });
  const old = prepareVisitStatements(visit("visit", "old"), 1);
  const fresh = prepareVisitStatements(visit("visit", "new"), 1);
  const expanded = expandCustomEventDataJson('{"button":"buy","count":2}');
  assert.equal(expanded.ok, true);
  const event = {
    eventId: "event",
    siteId: "site",
    visitId: "visit",
    eventName: "click",
    occurredAt: 1500,
    receivedAt: 2000,
    sequence: 1,
    userId: "old",
    createdAt: 2,
  };
  // V1 commits dictionary upserts separately from the parent+child batch.
  const dictionaries = [
    ["name", "click"],
    ...expanded.data.keys.map((k) => ["key", k]),
    ...expanded.data.paths.map((p) => ["path", p]),
  ];
  for (const [kind, value] of dictionaries)
    await batch([prepareDictionaryUpsertStatement(kind, "site", 1, value, 2)]);
  const map = async (table, column, values) =>
    new Map(
      await Promise.all(
        values.map(async (value) => [
          value,
          (
            await first(
              `SELECT id FROM ${table} WHERE site_pk=1 AND ${column}=?`,
              value,
            )
          ).id,
        ]),
      ),
    );
  const ids = {
    eventNameId: (
      await first(
        "SELECT id FROM custom_event_names WHERE site_pk=1 AND name='click'",
      )
    ).id,
    keyIds: await map("custom_event_json_keys", '"key"', expanded.data.keys),
    pathIds: await map("custom_event_json_paths", "path", expanded.data.paths),
  };
  const lateEvent = prepareCustomEventStatements(event, expanded.data, ids, 1);
  await batch(old);
  const readVisit = () =>
    first(
      "SELECT user_id,status,perf_lcp_ms FROM visits WHERE visit_id='visit'",
    );
  const baseline = makeStreamBatchPlan({
    sitePk: 1,
    epoch: 1,
    from: 1,
    to: 1,
    business: fresh,
  });
  await run("INSERT INTO ingest_streams(site_pk,epoch,to_seq) VALUES(1,1,0)");
  const baselineMetrics = metrics(await batch(baseline.statements));
  // Reset the isolated credential to simulate first activation.
  await run("DELETE FROM ingest_streams");
  await batch(old);
  // The fence is permanent for an activated site, even after logical rollback.
  // Only the owner mode/epoch changes; the gate is never opened across batches.
  await run(
    "ALTER TABLE ingest_streams ADD COLUMN writer_mode TEXT NOT NULL DEFAULT 'v2' CHECK(writer_mode IN ('v1','v2'))",
  );
  await run(
    "ALTER TABLE ingest_streams ADD COLUMN permit INTEGER NOT NULL DEFAULT 0 CHECK(permit IN (0,1))",
  );
  const trigger = async (name, action, table, siteExpression) =>
    run(`CREATE TRIGGER ${name} BEFORE ${action} ON ${table}
    WHEN EXISTS(SELECT 1 FROM ingest_streams WHERE site_pk=${siteExpression} AND permit=0)
    BEGIN SELECT RAISE(ABORT,'legacy ingest fenced'); END`);
  await trigger("fence_visit_insert", "INSERT", "visits", "NEW.site_pk");
  // The old two-statement Visit writer always sets updated_at; direct
  // identify and performance paths are covered too. Rollup does not set them.
  await trigger(
    "fence_visit_update",
    "UPDATE OF updated_at,user_id,user_name,perf_ttfb_ms,perf_fcp_ms,perf_lcp_ms,perf_cls,perf_inp_ms",
    "visits",
    "OLD.site_pk",
  );
  for (const table of [
    "custom_event_names",
    "custom_event_json_keys",
    "custom_event_json_paths",
  ]) {
    await trigger("fence_" + table + "_insert", "INSERT", table, "NEW.site_pk");
    await trigger(
      "fence_" + table + "_update",
      "UPDATE OF last_seen_at",
      table,
      "OLD.site_pk",
    );
  }
  // Legacy event/children are always a single batch with the event INSERT
  // first. BEFORE INSERT also runs for INSERT OR IGNORE duplicates.
  await trigger("fence_event_insert", "INSERT", "custom_events", "NEW.site_pk");
  const late = async () => batch(old);
  await run(
    "INSERT INTO ingest_streams(site_pk,epoch,to_seq,writer_mode,permit) VALUES(1,1,0,'v2',0)",
  );
  const authorized = (from, to, business, epoch = 1, mode = "v2") => [
    stmt(
      "SELECT CASE WHEN EXISTS(SELECT 1 FROM ingest_streams WHERE site_pk=1 AND epoch=? AND to_seq=? AND writer_mode=? AND permit=0) THEN 1 ELSE json('cutover_fenced') END",
      epoch,
      from - 1,
      mode,
    ),
    stmt(
      "UPDATE ingest_streams SET to_seq=?,permit=1 WHERE site_pk=1 AND epoch=? AND to_seq=? AND writer_mode=? AND permit=0",
      to,
      epoch,
      from - 1,
      mode,
    ),
    ...business,
    stmt(
      "UPDATE ingest_streams SET permit=0 WHERE site_pk=1 AND epoch=? AND to_seq=? AND writer_mode=? AND permit=1 RETURNING epoch,to_seq,writer_mode,permit",
      epoch,
      to,
      mode,
    ),
  ];
  const result = await batch(authorized(1, 1, fresh));
  const fencedMetrics = metrics(result);
  assert.deepEqual(result.at(-1).results, [
    { epoch: 1, to_seq: 1, writer_mode: "v2", permit: 0 },
  ]);
  await assert.rejects(late, /legacy ingest fenced/);
  assert.deepEqual(await readVisit(), {
    user_id: "new",
    status: "complete",
    perf_lcp_ms: 321,
  });
  await assert.rejects(
    run("UPDATE visits SET user_id='late' WHERE visit_id='visit'"),
    /legacy ingest fenced/,
  );
  for (const [kind, value] of dictionaries) {
    await assert.rejects(
      batch([prepareDictionaryUpsertStatement(kind, "site", 1, value, 2)]),
      /legacy ingest fenced/,
    );
  }
  await assert.rejects(batch(lateEvent), /legacy ingest fenced/);
  const eventResult = await batch(
    authorized(
      2,
      2,
      prepareAtomicCustomEventStatements(
        { ...event, userId: "new", receivedAt: 3000, createdAt: 3 },
        expanded.data,
        1,
      ),
    ),
  );
  assert.equal(
    (await first("SELECT user_id FROM custom_events WHERE event_id='event'"))
      .user_id,
    "new",
  );
  const payloadBefore = await first(
    "SELECT count(*) AS n FROM custom_event_json_nodes",
  );
  await assert.rejects(batch(lateEvent), /legacy ingest fenced/);
  assert.deepEqual(
    await first("SELECT count(*) AS n FROM custom_event_json_nodes"),
    payloadBefore,
  );
  assert.equal(
    (
      await first(
        "SELECT last_seen_at FROM custom_event_names WHERE id=?",
        ids.eventNameId,
      )
    ).last_seen_at,
    3,
  );
  // Error after permit is set must roll back both business and permit.
  await assert.rejects(
    batch(authorized(3, 3, [...old, stmt("SELECT json('bad')")])),
  );
  assert.deepEqual(await readVisit(), {
    user_id: "new",
    status: "complete",
    perf_lcp_ms: 321,
  });
  assert.deepEqual(
    await first(
      "SELECT epoch,to_seq,writer_mode,permit FROM ingest_streams WHERE site_pk=1",
    ),
    { epoch: 1, to_seq: 2, writer_mode: "v2", permit: 0 },
  );
  await batch(prepareVisitStatements(visit("other", "old", "other"), 2));
  await run(
    "UPDATE visits SET status='timeout',last_activity_at=4000,ended_at=4000,finalized_at=4000,duration_ms=NULL,duration_source='timeout' WHERE visit_id='visit'",
  );
  await run("UPDATE visits SET ae_synced_at=5000 WHERE visit_id='visit'");
  await run(
    "UPDATE custom_events SET ae_synced_at=5000 WHERE event_id='event'",
  );
  // Model rollback only after local export is durable. Never restore legacy
  // unguarded writes: the updated V1 owner must be explicitly authorized.
  await run(
    "UPDATE ingest_streams SET epoch=2,writer_mode='v1' WHERE site_pk=1 AND epoch=1 AND permit=0",
  );
  await assert.rejects(batch(authorized(3, 3, old)));
  await assert.rejects(late, /legacy ingest fenced/);
  await batch(
    authorized(
      3,
      2, // V1 has no LogDO sequence; preserve the old committed cursor.
      prepareVisitStatements(visit("visit", "rollback"), 1),
      2,
      "v1",
    ),
  );
  assert.equal((await readVisit()).user_id, "rollback");
  assert.deepEqual(
    await first(
      "SELECT epoch,to_seq,writer_mode,permit FROM ingest_streams WHERE site_pk=1",
    ),
    { epoch: 2, to_seq: 2, writer_mode: "v1", permit: 0 },
  );
  // Simulate re-entry after V1 owns the exported data; stale V1 owner now fails.
  await run(
    "UPDATE ingest_streams SET epoch=3,writer_mode='v2' WHERE site_pk=1 AND epoch=2 AND permit=0",
  );
  await assert.rejects(batch(authorized(3, 2, old, 2, "v1")));
  await batch(authorized(3, 3, fresh, 3, "v2"));
  // Dependency-only writes use the same fence without advancing the cursor.
  await batch(
    authorized(
      4,
      3,
      [stmt("UPDATE visits SET user_id='dependency' WHERE visit_id='visit'")],
      3,
      "v2",
    ),
  );
  assert.equal((await readVisit()).user_id, "dependency");
  assert.deepEqual(
    await first(
      "SELECT epoch,to_seq,writer_mode,permit FROM ingest_streams WHERE site_pk=1",
    ),
    { epoch: 3, to_seq: 3, writer_mode: "v2", permit: 0 },
  );
  console.log(
    "REAL_D1_CUTOVER_FENCE_PASS",
    JSON.stringify({
      baseline: baselineMetrics,
      fenced: fencedMetrics,
      event: metrics(eventResult),
      eventNodes: payloadBefore.n,
      receipt: result.at(-1).results[0],
    }),
  );
} finally {
  if (mf) await mf.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
}
