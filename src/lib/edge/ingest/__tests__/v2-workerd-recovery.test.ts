import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";

import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = require(
  require.resolve("miniflare", {
    paths: [dirname(require.resolve("wrangler"))],
  }),
) as {
  Miniflare: new (options: Record<string, unknown>) => {
    dispatchFetch: (
      input: string,
      init?: RequestInit,
    ) => Promise<globalThis.Response>;
    getD1Database: (binding: string) => Promise<D1Database>;
    dispose: () => Promise<void>;
  };
  convertV4MiniflareOptions: (
    options: Record<string, unknown>,
  ) => Record<string, unknown>;
};

let bundledScript = "";

async function bundleWorkerdHarness(): Promise<string> {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
import { IngestDurableObject } from "./src/lib/edge/ingest/durable-object";

let instanceCounter = 0;
let failD1 = false;
const alarmHistoryBySite = new Map();

function wrapDynamicDb(db) {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (failD1 && (prop === "prepare" || prop === "batch" || prop === "exec")) {
        return () => {
          throw new Error("injected workerd D1 outage");
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export class WorkerdRecoveryIngestDO extends IngestDurableObject {
  constructor(state, env) {
    super(state, { ...env, DB: wrapDynamicDb(env.DB) });
    this._testState = state;
    this._instanceId = ++instanceCounter;
    this._siteKey = state.id?.name ?? state.id?.toString() ?? "default";
    if (!alarmHistoryBySite.has(this._siteKey)) {
      alarmHistoryBySite.set(this._siteKey, []);
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/__test/state") {
      const alarmAt = await this._testState.storage.getAlarm();
      let retryMeta = null;
      try {
        const rows = this._testState.storage.sql
          .exec("SELECT v FROM meta WHERE k = 2")
          .toArray();
        retryMeta = rows[0] ? JSON.parse(String(rows[0].v)) : null;
      } catch {
        retryMeta = null;
      }
      return Response.json({
        instanceId: this._instanceId,
        alarmAt,
        retryMeta,
        alarmObservations: alarmHistoryBySite.get(this._siteKey) ?? [],
      });
    }
    if (url.pathname === "/__test/trigger-alarm" && request.method === "POST") {
      const delayMs = Number(url.searchParams.get("delayMs") ?? "25");
      await this._testState.storage.setAlarm(Date.now() + delayMs);
      await this._testState.storage.sync();
      return Response.json({ ok: true, instanceId: this._instanceId });
    }
    if (url.pathname === "/__test/abort" && request.method === "POST") {
      this._testState.abort("simulated cold restart");
      return Response.json({ aborted: true });
    }
    if (url.pathname === "/__test/clear-retry-delay" && request.method === "POST") {
      try {
        const rows = this._testState.storage.sql
          .exec("SELECT v FROM meta WHERE k = 2")
          .toArray();
        if (rows[0]) {
          const parsed = JSON.parse(String(rows[0].v));
          parsed.retryAt = Date.now() - 1;
          this._testState.storage.sql
            .exec("UPDATE meta SET v = ? WHERE k = 2", JSON.stringify(parsed))
            .toArray();
          await this._testState.storage.sync();
        }
      } catch {
        // Ignore when meta table does not exist yet (e.g. V1 pre-migration).
      }
      return Response.json({ ok: true });
    }
    return super.fetch(request);
  }

  async alarm(alarmInfo) {
    const alarmAtEntry = await this._testState.storage.getAlarm();
    const record = {
      instanceId: this._instanceId,
      alarmAtEntry,
      alarmAtExit: null,
      threw: false,
      error: null,
    };
    alarmHistoryBySite.get(this._siteKey).push(record);
    try {
      await super.alarm(alarmInfo);
    } catch (error) {
      record.threw = true;
      record.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      try {
        record.alarmAtExit = await this._testState.storage.getAlarm();
      } catch {
        record.alarmAtExit = null;
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/__control/fail-d1" && request.method === "POST") {
      failD1 = url.searchParams.get("enabled") === "1";
      return Response.json({ failD1 });
    }
    const siteId = url.searchParams.get("siteId") ?? "site";
    const id = env.INGEST_DO.idFromName(siteId);
    const stub = env.INGEST_DO.get(id);
    return stub.fetch(request);
  },
};
`,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    external: ["cloudflare:workers", "node:*"],
    define: {
      "import.meta.env.VITE_DEMO_MODE": '"0"',
    },
  });
  return result.outputFiles[0]!.text;
}

function createMiniflare() {
  return new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "ingest-recovery-test",
          modules: true,
          script: bundledScript,
          compatibilityDate: "2026-03-01",
          compatibilityFlags: ["nodejs_compat"],
          bindings: {
            DAILY_SALT_SECRET: "test-secret-with-enough-entropy",
            SESSION_WINDOW_MINUTES: "30",
            INSIGHTFLARE_E2E: "1",
          },
          d1Databases: {
            DB: "test-db",
          },
          durableObjects: {
            INGEST_DO: {
              className: "WorkerdRecoveryIngestDO",
              useSQLite: true,
            },
          },
        },
      ],
    }),
  );
}

async function seedD1Schema(db: D1Database, siteId = "site"): Promise<void> {
  const schema = readFileSync("docs/schema.sql", "utf8")
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  const statements = schema
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const sql of statements) {
    await db.prepare(sql).run();
  }
  await db
    .prepare(
      "INSERT OR IGNORE INTO site_identities (site_pk, site_id) VALUES (1, ?)",
    )
    .bind(siteId)
    .run();
}

function eventPayload(siteId: string, eventId: string, at: number) {
  return JSON.stringify({
    siteId,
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
  });
}

async function pollUntil<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await read();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 40));
    last = await read();
  }
  return last;
}

interface TestDoState {
  instanceId: number;
  alarmAt: number | null;
  retryMeta: { failures: number; retryAt: number; lastError?: string } | null;
  alarmObservations: Array<{
    instanceId: number;
    alarmAtEntry: number | null;
    alarmAtExit: number | null;
    threw: boolean;
    error: string | null;
  }>;
}

describe("LogDO workerd consumed-alarm cold recovery", () => {
  beforeAll(async () => {
    bundledScript = await bundleWorkerdHarness();
  }, 30_000);

  afterAll(() => {
    bundledScript = "";
  });

  it("observes getAlarm() === null inside executing workerd alarm and recovers across a cold DO restart after same-epoch cursor regression", async () => {
    const siteId = "site";
    const mf = createMiniflare();

    try {
      const db = await mf.getD1Database("DB");
      await seedD1Schema(db, siteId);

      const now = Date.now();
      const ingest1 = await mf.dispatchFetch(
        `https://ingest.internal/events?siteId=${siteId}`,
        {
          method: "POST",
          body: eventPayload(siteId, "evt-w-1", now - 120_000),
        },
      );
      expect(ingest1.status).toBe(202);

      // Force-flush evt-w-1 so ingest_streams has (site_pk=1, epoch=1, to_seq=cursor).
      const flush1 = await mf.dispatchFetch(
        `https://ingest.internal/flush?siteId=${siteId}&force=1`,
        { method: "POST" },
      );
      expect(flush1.status).toBe(200);
      const streamRow1 = await db
        .prepare("SELECT epoch, to_seq FROM ingest_streams WHERE site_pk = 1")
        .first<{ epoch: number; to_seq: number }>();
      expect(streamRow1).not.toBeNull();
      expect(streamRow1!.to_seq).toBeGreaterThan(0);

      // Ingest evt-w-2, regress to_seq on the SAME epoch in D1, and cold-restart the DO
      // so the next executing alarm enters sync with needsSync=true and to_seq < state.cursor.
      const ingest2 = await mf.dispatchFetch(
        `https://ingest.internal/events?siteId=${siteId}`,
        {
          method: "POST",
          body: eventPayload(siteId, "evt-w-2", now - 120_000),
        },
      );
      expect(ingest2.status).toBe(202);
      await db
        .prepare("UPDATE ingest_streams SET to_seq = 0 WHERE site_pk = 1")
        .run();

      await mf
        .dispatchFetch(
          `https://ingest.internal/__test/abort?siteId=${siteId}`,
          {
            method: "POST",
          },
        )
        .catch(() => {});

      const preAlarmState = (await (
        await mf.dispatchFetch(
          `https://ingest.internal/__test/state?siteId=${siteId}`,
        )
      ).json()) as TestDoState;
      const coldInstanceBeforeAlarm = preAlarmState.instanceId;
      expect(coldInstanceBeforeAlarm).toBeGreaterThan(1);

      // Trigger a real workerd alarm (workerd consumes the alarm -> getAlarm() === null).
      const trigger1 = await mf.dispatchFetch(
        `https://ingest.internal/__test/trigger-alarm?siteId=${siteId}&delayMs=25`,
        { method: "POST" },
      );
      expect(trigger1.status).toBe(200);

      const afterFailedAlarm = await pollUntil<TestDoState>(
        async () => {
          const res = await mf.dispatchFetch(
            `https://ingest.internal/__test/state?siteId=${siteId}`,
          );
          return (await res.json()) as TestDoState;
        },
        (s) => s.alarmObservations.length >= 1 && s.retryMeta !== null,
      );

      // Prove workerd consumed the alarm before invoking alarm() (getAlarm() === null).
      expect(afterFailedAlarm.alarmObservations[0]?.alarmAtEntry).toBeNull();
      expect(afterFailedAlarm.alarmObservations[0]?.threw).toBe(false);
      // Same-epoch inconsistency must NOT abort the DO isolate.
      expect(afterFailedAlarm.instanceId).toBe(coldInstanceBeforeAlarm);
      // Durable backoff and a replacement recovery alarm were persisted on disk!
      expect(afterFailedAlarm.retryMeta?.failures).toBe(1);
      expect(afterFailedAlarm.alarmAt).not.toBeNull();
      expect(afterFailedAlarm.alarmAt!).toBeGreaterThan(Date.now());
      const persistedRetryAlarm = afterFailedAlarm.alarmAt!;

      // Evict the DO again (cold restart) and repair D1 receipt cursor.
      await mf
        .dispatchFetch(
          `https://ingest.internal/__test/abort?siteId=${siteId}`,
          {
            method: "POST",
          },
        )
        .catch(() => {});
      await db
        .prepare("UPDATE ingest_streams SET to_seq = ? WHERE site_pk = 1")
        .bind(streamRow1!.to_seq)
        .run();

      // Verify persisted recovery alarm and retry metadata survived the cold restart.
      const coldState = (await (
        await mf.dispatchFetch(
          `https://ingest.internal/__test/state?siteId=${siteId}`,
        )
      ).json()) as TestDoState;
      expect(coldState.instanceId).toBeGreaterThan(coldInstanceBeforeAlarm);
      expect(coldState.alarmAt).toBe(persistedRetryAlarm);
      expect(coldState.retryMeta?.failures).toBe(1);

      // Expire the backoff timer and let a real workerd alarm complete cold recovery.
      await mf.dispatchFetch(
        `https://ingest.internal/__test/clear-retry-delay?siteId=${siteId}`,
        { method: "POST" },
      );
      await mf.dispatchFetch(
        `https://ingest.internal/__test/trigger-alarm?siteId=${siteId}&delayMs=25`,
        { method: "POST" },
      );

      const afterRecovery = await pollUntil<TestDoState>(
        async () => {
          const res = await mf.dispatchFetch(
            `https://ingest.internal/__test/state?siteId=${siteId}`,
          );
          return (await res.json()) as TestDoState;
        },
        (s) => s.alarmObservations.length >= 2 && s.retryMeta === null,
      );

      expect(afterRecovery.alarmObservations[1]?.alarmAtEntry).toBeNull();
      expect(afterRecovery.alarmObservations[1]?.instanceId).toBe(
        coldState.instanceId,
      );
      expect(afterRecovery.retryMeta).toBeNull();

      const committed = await db
        .prepare("SELECT event_id FROM events ORDER BY event_id")
        .all<{ event_id: string }>();
      expect(committed.results).toEqual([
        { event_id: "evt-w-1" },
        { event_id: "evt-w-2" },
      ]);
    } finally {
      await mf.dispose();
    }
  }, 30_000);

  it("persists a bounded recovery alarm when workerd alarm() fails during cold initialization (getAlarm() === null) and recovers after cold restart", async () => {
    const siteId = "site-init";
    const mf = createMiniflare();

    try {
      const db = await mf.getD1Database("DB");
      await seedD1Schema(db, siteId);

      // Fail D1 so cold initialization inside the executing workerd alarm fails.
      await mf.dispatchFetch(
        "https://ingest.internal/__control/fail-d1?enabled=1",
        {
          method: "POST",
        },
      );
      await mf.dispatchFetch(
        `https://ingest.internal/__test/trigger-alarm?siteId=${siteId}&delayMs=25`,
        { method: "POST" },
      );

      const afterInitFailure = await pollUntil<TestDoState>(
        async () => {
          const res = await mf.dispatchFetch(
            `https://ingest.internal/__test/state?siteId=${siteId}`,
          );
          return (await res.json()) as TestDoState;
        },
        (s) => s.alarmObservations.length >= 1,
      );

      // Inside workerd's executing alarm(), getAlarm() was null, init threw,
      // and scheduleInitRecoveryAlarm persisted a bounded future recovery alarm.
      expect(afterInitFailure.alarmObservations[0]?.alarmAtEntry).toBeNull();
      expect(afterInitFailure.alarmObservations[0]?.threw).toBe(true);
      expect(afterInitFailure.alarmObservations[0]?.alarmAtExit).not.toBeNull();
      expect(afterInitFailure.alarmAt).not.toBeNull();
      const recoveryAlarmAt = afterInitFailure.alarmAt!;
      const failedInstanceId = afterInitFailure.instanceId;

      // Cold restart the DO with D1 healthy: persisted recovery alarm survives.
      await mf.dispatchFetch(
        "https://ingest.internal/__control/fail-d1?enabled=0",
        {
          method: "POST",
        },
      );
      await mf
        .dispatchFetch(
          `https://ingest.internal/__test/abort?siteId=${siteId}`,
          {
            method: "POST",
          },
        )
        .catch(() => {});

      const coldState = (await (
        await mf.dispatchFetch(
          `https://ingest.internal/__test/state?siteId=${siteId}`,
        )
      ).json()) as TestDoState;
      expect(coldState.instanceId).toBeGreaterThan(failedInstanceId);
      expect(coldState.alarmAt).toBe(recoveryAlarmAt);

      // Ingest an event on the recovered cold isolate and verify end-to-end flush.
      const ingestRes = await mf.dispatchFetch(
        `https://ingest.internal/events?siteId=${siteId}`,
        {
          method: "POST",
          body: eventPayload(siteId, "evt-init-recovered", Date.now()),
        },
      );
      expect(ingestRes.status).toBe(202);
      const flushRes = await mf.dispatchFetch(
        `https://ingest.internal/flush?siteId=${siteId}&force=1`,
        { method: "POST" },
      );
      expect(flushRes.status).toBe(200);

      const committed = await db
        .prepare("SELECT event_id FROM events ORDER BY event_id")
        .all<{ event_id: string }>();
      expect(committed.results).toEqual([{ event_id: "evt-init-recovered" }]);
    } finally {
      await mf.dispose();
    }
  }, 30_000);

  it("aborts a truly fenced DO isolate in workerd when remote epoch is strictly higher without writing retry backoff", async () => {
    const siteId = "site-fence";
    const mf = createMiniflare();

    try {
      const db = await mf.getD1Database("DB");
      await seedD1Schema(db, siteId);

      const ingest1 = await mf.dispatchFetch(
        `https://ingest.internal/events?siteId=${siteId}`,
        {
          method: "POST",
          body: eventPayload(siteId, "evt-f-1", Date.now()),
        },
      );
      expect(ingest1.status).toBe(202);

      // A newer isolate already registered epoch 99 in D1.
      await db
        .prepare(
          "INSERT INTO ingest_streams (site_pk, epoch, to_seq) VALUES (1, 99, 0)",
        )
        .run();

      const beforeState = (await (
        await mf.dispatchFetch(
          `https://ingest.internal/__test/state?siteId=${siteId}`,
        )
      ).json()) as TestDoState;

      // Force-flush hits true registration epoch fence -> throws StreamEpochFencedError -> state.abort().
      const fencedFlush = await mf.dispatchFetch(
        `https://ingest.internal/flush?siteId=${siteId}&force=1`,
        { method: "POST" },
      );
      expect(fencedFlush.status).toBeGreaterThanOrEqual(500);

      // Subsequent request lands on a fresh cold DO instance (proving state.abort() took effect)
      // and no retry backoff metadata was written by the fenced isolate.
      const afterState = (await (
        await mf.dispatchFetch(
          `https://ingest.internal/__test/state?siteId=${siteId}`,
        )
      ).json()) as TestDoState;
      expect(afterState.instanceId).toBeGreaterThan(beforeState.instanceId);
      expect(afterState.retryMeta).toBeNull();
    } finally {
      await mf.dispose();
    }
  }, 30_000);
});
