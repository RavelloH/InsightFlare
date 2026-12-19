import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { createDatabaseRuntime } from "@/lib/db";
import {
  compileIngestPathRules,
  prepareIngestPath,
} from "@/lib/edge/ingest/processing/path-rules";
import { LogDoEngine, type LogDoHost } from "@/lib/edge/ingest/v2/engine";
import {
  initializeWalMeta,
  initializeWalSchema,
} from "@/lib/edge/ingest/v2/wal";
import type { Env } from "@/lib/edge/types";
import type { EventEnvelopeV1 } from "@/lib/events/protocol";

import { D1Harness, DurableSqlHarness } from "./v2-harness";

/**
 * DO-layer proof for the POST /submit record semantics: every case drives the
 * real LogDO engine (WAL, reducer, D1 flush) with the same envelopes the
 * /submit adapter produces.
 */
const now = 1_800_000_000_000;
function request(client: Record<string, unknown>, at = now, source = "submit") {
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
      trace: { id: "test", source, acceptedAt: at },
    }),
  });
}
const pv = (visitId: string, at = now, source = "submit") =>
  request(
    { kind: "pageview", visitId, hostname: "example.com", pathname: "/page" },
    at,
    source,
  );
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
  const host: LogDoHost = {
    siteId: "site",
    storage,
    env,
    now: Date.now,
    jitterMs: () => 0,
    durable: vi.fn(async () => {}),
    abort: vi.fn(),
    report: vi.fn(),
    resolveDatabase: vi.fn(async () => ({ db, sitePk: 1 })),
    sockets: () => [],
  };
  let engine = new LogDoEngine(host);
  return {
    get engine() {
      return engine;
    },
    restart() {
      engine = new LogDoEngine(host);
    },
    report: host.report,
    d1,
    state: () => engine.storageEngine.state,
    setTime: (time: number) => clock.mockReturnValue(time),
    close() {
      clock.mockRestore();
      storage.close();
      d1.close();
    },
  };
}
type Fixture = ReturnType<typeof fixture>;
const visit = (f: Fixture, id: string) => f.state().visits.get(id);
const perfOf = (f: Fixture, id: string) => {
  const v = visit(f, id);
  return [v?.perfTtfbMs, v?.perfFcpMs, v?.perfLcpMs, v?.perfCls, v?.perfInpMs];
};
const perf = (
  visitId: string,
  revision: number,
  performance: Record<string, number>,
  at = now,
) => request({ kind: "performance", visitId, revision, performance }, at);

describe("submit records in the LogDO engine", () => {
  it("deduplicates a retried visit event by record ID", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(pv("v1"));
      const event = {
        kind: "custom_event",
        visitId: "v1",
        eventId: "rec-1",
        eventName: "signup",
        eventData: { plan: "pro" },
      };
      await f.engine.ingest(request(event));
      await f.engine.ingest(request(event));
      await f.engine.ingest(request(event));
      expect([...f.state().events.keys()]).toEqual(["rec-1"]);
      await f.engine.forceFlush();
      expect(f.d1.db.prepare("SELECT COUNT(*) AS c FROM events").get()).toEqual(
        { c: 1 },
      );
    } finally {
      f.close();
    }
  });

  it("does not create a second attached fact when only its prepared path changes across replay", async () => {
    const f = fixture();
    try {
      const original = "/checkout/start";
      const firstRules = compileIngestPathRules({
        pathAliases: [{ from: original, to: "/checkout/v1" }],
      });
      const secondRules = compileIngestPathRules({
        pathAliases: [{ from: original, to: "/checkout/v2" }],
      });
      const event = {
        kind: "custom_event",
        visitId: "parent",
        eventId: "alias-replay",
        eventName: "begin_checkout",
        eventData: { category: "checkout" },
      };
      const firstPath = prepareIngestPath(original, () => true, firstRules);
      const secondPath = prepareIngestPath(original, () => true, secondRules);
      expect([firstPath, secondPath]).toEqual(["/checkout/v1", "/checkout/v2"]);
      await f.engine.ingest(pv("parent"));
      const send = (pathname: string | null) =>
        f.engine.ingest(
          request({ ...event, hostname: "example.com", pathname }),
        );

      expect((await send(firstPath)).ok).toBe(true);
      const initialSequence = f.state().seq;
      f.restart(); // recover the first accepted event from retained WAL
      expect((await send(secondPath)).ok).toBe(true);
      expect(f.state().seq).toBe(initialSequence);
      await f.engine.forceFlush();
      const query = f.d1.db.prepare(
        "SELECT event_id, visit_id, properties_json FROM events ORDER BY event_id",
      );
      const expected = [
        {
          event_id: "alias-replay",
          visit_id: "parent",
          properties_json: '{"category":"checkout"}',
        },
      ];
      expect(query.all()).toEqual(expected);
      f.engine.storageEngine.checkpoint();
      f.restart();
      expect((await send(secondPath)).ok).toBe(true);
      await f.engine.forceFlush();
      expect(query.all()).toEqual(expected);
    } finally {
      f.close();
    }
  });

  it("stores a Visit-less standalone browser event and deduplicates retries", async () => {
    const f = fixture();
    try {
      const properties = '{"plan":"pro"}';
      const envelope: EventEnvelopeV1 = {
        v: 1,
        eventId: "standalone-1",
        name: "newsletter_signup",
        systemId: null,
        properties,
        nodeCount: 2,
        payloadBytes: properties.length,
        occurredAt: now - 1_000,
        receivedAt: now,
        sequence: null,
        source: "browser",
        visitId: null,
        sessionId: "s-1",
        visitorId: "visitor-1",
        userId: "user-1",
      };
      const send = () =>
        f.engine.ingestEvents(
          new Request("https://internal/events", {
            method: "POST",
            body: JSON.stringify({ siteId: "site", events: [envelope] }),
          }),
        );
      expect((await send()).status).toBe(202);
      expect((await send()).status).toBe(202);
      expect(f.state().visits.size).toBe(0);
      expect(f.state().sessions.size).toBe(0);
      expect([...f.state().events.keys()]).toEqual(["standalone-1"]);
      await f.engine.forceFlush();
      expect(f.d1.db.prepare("SELECT COUNT(*) AS c FROM events").get()).toEqual(
        { c: 1 },
      );
      expect(f.d1.db.prepare("SELECT COUNT(*) AS c FROM visits").get()).toEqual(
        { c: 0 },
      );
    } finally {
      f.close();
    }
  });

  it("keeps the newest visibility revision when reports arrive out of order", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(pv("v1"));
      const vis = (revision: number, state: string, at: number) =>
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision,
            visibilityState: state,
          },
          at,
        );
      // hidden(r1), hidden(r3), then the delayed visible(r2).
      f.setTime(now + 1_000);
      await f.engine.ingest(vis(1, "hidden", now + 1_000));
      f.setTime(now + 2_000);
      await f.engine.ingest(vis(3, "hidden", now + 2_000));
      // Server clock policy gives the delayed r2 a later timestamp, so only
      // the revision can stop it from wrongly reopening the Visit.
      f.setTime(now + 3_000);
      await f.engine.ingest(vis(2, "visible", now + 3_000));
      expect(visit(f, "v1")?.status).toBe("hidden_pending");
      expect(visit(f, "v1")?.revisions?.vis).toBe(3);
      // A retry of r3 carrying different content is also a no-op.
      f.setTime(now + 4_000);
      await f.engine.ingest(vis(3, "visible", now + 4_000));
      expect(visit(f, "v1")?.status).toBe("hidden_pending");
    } finally {
      f.close();
    }
  });

  it("applies performance by revision, keeps unmeasured metrics null and never closes the Visit", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(pv("v1"));
      await f.engine.ingest(
        perf("v1", 2, { ttfb: 10, fcp: 20, lcp: 30, cls: 0.1 }),
      );
      expect(perfOf(f, "v1")).toEqual([10, 20, 30, 0.1, null]);
      // Older and duplicate revisions never regress the snapshot.
      await f.engine.ingest(perf("v1", 1, { ttfb: 99, inp: 5 }));
      await f.engine.ingest(perf("v1", 2, { ttfb: 98, inp: 6 }));
      expect(perfOf(f, "v1")).toEqual([10, 20, 30, 0.1, null]);
      // A newer snapshot replaces the whole group: omitted metrics are null.
      await f.engine.ingest(perf("v1", 3, { lcp: 31 }));
      expect(perfOf(f, "v1")).toEqual([null, null, 31, null, null]);
      expect(visit(f, "v1")?.status).toBe("open");
      await f.engine.forceFlush();
      expect(
        f.d1.db
          .prepare(
            "SELECT perf_ttfb_ms,perf_fcp_ms,perf_lcp_ms,perf_cls,perf_inp_ms FROM visits WHERE visit_id='v1'",
          )
          .get(),
      ).toEqual({
        perf_ttfb_ms: null,
        perf_fcp_ms: null,
        perf_lcp_ms: 31,
        perf_cls: null,
        perf_inp_ms: null,
      });
    } finally {
      f.close();
    }
  });

  it("holds an early performance snapshot and ignores an older one that follows the pageview", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(perf("v1", 4, { lcp: 44 }));
      await f.engine.ingest(perf("v1", 3, { lcp: 33 }));
      await f.engine.ingest(pv("v1"));
      expect(perfOf(f, "v1")).toEqual([null, null, 44, null, null]);
      await f.engine.ingest(perf("v1", 2, { lcp: 22 }));
      expect(perfOf(f, "v1")).toEqual([null, null, 44, null, null]);
      await f.engine.ingest(perf("v1", 5, { lcp: 55 }));
      expect(perfOf(f, "v1")).toEqual([null, null, 55, null, null]);
    } finally {
      f.close();
    }
  });

  it("orders identify by revision, supports clearing it and holds an early report for the pageview", async () => {
    const f = fixture();
    try {
      const identify = (revision: number, userId: string) =>
        request({
          kind: "identify",
          visitId: "v1",
          revision,
          userId,
          clearUser: userId === "" ? true : undefined,
        });
      await f.engine.ingest(identify(2, "user-2"));
      await f.engine.ingest(pv("v1"));
      expect(visit(f, "v1")?.userId).toBe("user-2");
      await f.engine.ingest(identify(1, "user-1"));
      expect(visit(f, "v1")?.userId).toBe("user-2");
      await f.engine.ingest(identify(3, ""));
      expect(visit(f, "v1")?.userId).toBe("");
    } finally {
      f.close();
    }
  });

  it("does not duplicate or corrupt state when a leave arrives before its pageview", async () => {
    const f = fixture();
    try {
      f.setTime(now + 5_000);
      await f.engine.ingest(
        request(
          { kind: "leave", visitId: "v1", revision: 9, exitReason: "pagehide" },
          now + 5_000,
        ),
      );
      expect(f.state().visits.size).toBe(0);
      await f.engine.ingest(pv("v1", now + 1_000));
      await f.engine.ingest(pv("v1", now + 1_000));
      expect(f.state().visits.size).toBe(1);
      expect(visit(f, "v1")).toMatchObject({
        status: "complete",
        endedAt: now + 5_000,
        durationMs: 4_000,
      });
      const seq = f.state().seq;
      await f.engine.ingest(
        request({ kind: "leave", visitId: "v1", revision: 9 }, now + 6_000),
      );
      expect(f.state().seq).toBe(seq);
      await f.engine.forceFlush();
      expect(
        f.d1.db
          .prepare("SELECT status,duration_ms FROM visits WHERE visit_id='v1'")
          .get(),
      ).toEqual({
        status: "complete",
        duration_ms: 4_000,
      });
    } finally {
      f.close();
    }
  });
  it("replays mixed early lifecycle in timestamp order and drops patches before the Visit", async () => {
    const f = fixture();
    try {
      for (const id of ["both", "late-parent"]) {
        // Requests arrive in reverse order. Both are retained across WAL replay.
        f.setTime(now + 6_000);
        await f.engine.ingest(
          request(
            { kind: "leave", visitId: id, revision: 2, exitReason: "pagehide" },
            now + 6_000,
          ),
        );
        await f.engine.ingest(
          request(
            {
              kind: "visibility",
              visitId: id,
              revision: 1,
              visibilityState: "hidden",
            },
            now + 2_000,
          ),
        );
        expect(f.state().pendingSubmitVisits.get(id)).toMatchObject({
          visibility: { r: { revision: 1, eventAt: now + 2_000 } },
          leave: { r: { revision: 2, leaveAt: now + 6_000 } },
        });
      }
      f.restart();
      await f.engine.ingest(pv("both", now + 1_000));
      await f.engine.ingest(pv("late-parent", now + 4_000));
      expect(f.state().pendingSubmitVisits.size).toBe(0);
      expect(visit(f, "both")).toMatchObject({
        status: "complete",
        endedAt: now + 6_000,
        durationMs: 5_000,
        revisions: { vis: 1 },
      });
      expect(visit(f, "late-parent")).toMatchObject({
        status: "complete",
        endedAt: now + 6_000,
        durationMs: 2_000,
      });
      expect(visit(f, "late-parent")?.revisions?.vis).toBeUndefined();
      await f.engine.forceFlush();
      expect(
        f.d1.db
          .prepare("SELECT COUNT(*) AS c FROM visits WHERE status='complete'")
          .get(),
      ).toEqual({ c: 2 });
    } finally {
      f.close();
    }
  });

  it("ignores internal lifecycle records missing their Visit ID", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(pv("v1"));
      const seq = f.state().seq;
      await f.engine.ingest(
        request({ kind: "identify", userId: "ignored", revision: 1 }),
      );
      await f.engine.ingest(
        request({ kind: "performance", performance: { lcp: 42 }, revision: 2 }),
      );
      expect(f.state().seq).toBe(seq);
      expect(visit(f, "v1")?.status).toBe("open");
      expect(visit(f, "v1")?.userId).not.toBe("ignored");
      expect(perfOf(f, "v1")).toEqual([null, null, null, null, null]);
    } finally {
      f.close();
    }
  });

  it("holds only the latest eligible early visibility through WAL replay, D1 flush and a checkpoint", async () => {
    const f = fixture();
    try {
      f.setTime(now + 9_000);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 8,
            visibilityState: "hidden",
          },
          now + 8_000,
        ),
      );
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 4,
            visibilityState: "visible",
          },
          now + 9_000,
        ),
      );
      expect(f.state().seq).toBe(1);
      f.restart(); // no checkpoint: recover the retained normalized input from WAL
      expect(
        f.state().pendingSubmitVisits.get("v1")?.visibility?.r.revision,
      ).toBe(8);
      await f.engine.forceFlush(); // no D1 Visit may exist until its real pageview
      expect(f.state().cursor).toBeGreaterThanOrEqual(1);
      expect(f.d1.db.prepare("SELECT COUNT(*) AS c FROM visits").get()).toEqual(
        { c: 0 },
      );
      f.engine.storageEngine.checkpoint();
      f.restart();
      expect(
        f.state().pendingSubmitVisits.get("v1")?.visibility?.r.revision,
      ).toBe(8);
      await f.engine.ingest(pv("v1", now + 1_000));
      expect(f.state().pendingSubmitVisits.size).toBe(0);
      expect(visit(f, "v1")).toMatchObject({
        status: "hidden_pending",
        hiddenAt: now + 8_000,
        revisions: { vis: 8 },
      });
      expect(f.report).not.toHaveBeenCalled();
      await f.engine.forceFlush();
      expect(
        f.d1.db.prepare("SELECT status FROM visits WHERE visit_id='v1'").get(),
      ).toEqual({ status: "hidden_pending" });
    } finally {
      f.close();
    }
  });

  it("uses the initial deadline, retires expired patches and ignores a legacy parent or sender", async () => {
    const f = fixture();
    try {
      const visibility = (
        visitId: string,
        rev: number,
        at: number,
        source = "submit",
      ) =>
        request(
          {
            kind: "visibility",
            visitId,
            revision: rev,
            visibilityState: "hidden",
          },
          at,
          source,
        );
      f.setTime(now + 1_000);
      await f.engine.ingest(
        visibility("legacy-sender", 1, now + 1_000, "collect"),
      );
      expect(f.state().pendingSubmitVisits.size).toBe(0);
      await f.engine.ingest(visibility("legacy-parent", 3, now + 1_000));
      await f.engine.ingest(pv("legacy-parent", now, "collect"));
      expect(visit(f, "legacy-parent")?.status).toBe("open");
      expect(f.state().pendingSubmitVisits.has("legacy-parent")).toBe(false);
      await f.engine.ingest(visibility("expired", 1, now + 1_000));
      const deadline = now + 1_000 + 30 * 60_000;
      f.setTime(deadline - 1000);
      await f.engine.ingest(visibility("expired", 2, deadline - 1000));
      expect(f.state().pendingSubmitVisits.get("expired")?.expiresAt).toBe(
        deadline,
      );
      f.setTime(deadline);
      const pruned = f.engine.storageEngine.pruneWithDeadline(deadline);
      expect(pruned.line?.submitPending).toEqual(["expired"]);
      f.restart();
      expect(f.state().pendingSubmitVisits.has("expired")).toBe(false);
      await f.engine.ingest(pv("expired", deadline));
      expect(visit(f, "expired")?.status).toBe("open");
    } finally {
      f.close();
    }
  });
});
