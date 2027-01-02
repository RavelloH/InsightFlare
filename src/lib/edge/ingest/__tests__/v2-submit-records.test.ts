import { readFileSync } from "node:fs";

import type { EventEnvelopeV1 } from "@insightflare/sdk-core/protocol";
import { describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createDatabaseRuntime } from "@/lib/db";
import { TRAFFIC_FACT_TYPES } from "@/lib/edge/analytics-engine/traffic-schema";
import {
  TRAFFIC_FLAG_CLS_PRESENT,
  TRAFFIC_FLAG_INP_PRESENT,
} from "@/lib/edge/analytics-engine/traffic-writer";
import { handleCollectRequest } from "@/lib/edge/collector/collect";
import { handleSubmitRequest } from "@/lib/edge/collector/submit";
import { HOUR_MS } from "@/lib/edge/events/aggregation/pipeline";
import { runEventAggregation } from "@/lib/edge/events/aggregation/task";
import { HIDDEN_LEAVE_GRACE_MS } from "@/lib/edge/ingest/constants";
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

import { D1Harness, DurableSqlHarness } from "./v2-harness";

/**
 * DO-layer proof for the POST /submit record semantics: every case drives the
 * real LogDO engine (WAL, reducer, D1 flush) with the same envelopes the
 * /submit adapter produces.
 */
const now = 1_800_000_000_000;
/** Submit, then wait for the delivery left running behind the response. */
async function submitAndSettle(
  request: Request,
  env: Env,
  handle: typeof handleSubmitRequest = handleSubmitRequest,
) {
  const work: Promise<unknown>[] = [];
  const response = await handle(request, env, {
    waitUntil: (promise: Promise<unknown>) => void work.push(promise),
  } as unknown as ExecutionContext);
  await Promise.all(work);
  return response;
}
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
function fixture(realtime = false, migrated = false) {
  const socketSend = vi.fn<(message: string) => void>();
  const socket = {
    readyState: 1,
    send: socketSend,
    close: vi.fn(),
    deserializeAttachment: () => ({
      version: 2,
      userId: "viewer",
      connectedAtMs: now,
      leaseUntilMs: Number.MAX_SAFE_INTEGER,
    }),
  } as unknown as WebSocket;
  const storage = new DurableSqlHarness();
  initializeWalSchema(storage);
  initializeWalMeta(storage);
  const d1 = new D1Harness(migrated ? createMigratedDatabase() : undefined);
  if (!migrated) d1.db.exec(readFileSync("docs/schema.sql", "utf8"));
  d1.db.exec("INSERT INTO site_identities(site_pk,site_id) VALUES (1,'site')");
  const db = createDatabaseRuntime(d1 as unknown as D1Database);
  const writeDataPoint =
    vi.fn<
      (point: {
        indexes?: string[];
        blobs?: string[];
        doubles?: number[];
      }) => void
    >();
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
    sockets: () => (realtime ? [socket] : []),
  };
  let engine = new LogDoEngine(host);
  return {
    storage,
    host,
    get engine() {
      return engine;
    },
    restart() {
      engine = new LogDoEngine(host);
    },
    report: host.report,
    writeDataPoint,
    socketSend,
    env,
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

describe("repeated deliveries", () => {
  const context = { hostname: "example.com", pathname: "/page" };
  const visitRecord = (kind: string, rest: object) => ({
    kind,
    recordId: kind,
    occurredAt: now,
    visitId: "v",
    context,
    ...rest,
  });
  const submitted = [
    visitRecord("pageview", { startedAt: now, navigation: "initial" }),
    {
      kind: "event",
      recordId: "attached",
      occurredAt: now,
      context,
      name: "signup",
      properties: { plan: "pro" },
      identity: { kind: "visit", visitId: "v" },
    },
    {
      kind: "event",
      recordId: "standalone",
      occurredAt: now,
      context,
      name: "signup",
      properties: { plan: "pro" },
      identity: { kind: "standalone" },
    },
    visitRecord("identify", { revision: 1, userId: "user" }),
    visitRecord("visibility", { revision: 2, state: "hidden" }),
    visitRecord("performance", {
      revision: 3,
      metrics: { ttfb: 12, fcp: 20, lcp: 40, cls: null, inp: null },
    }),
    visitRecord("leave", { revision: 4, reason: "pagehide", durationMs: 1500 }),
  ];
  const legacy = (kind: string, rest: object = {}) => ({
    siteId: "site",
    kind,
    visitId: "v",
    timestamp: now,
    ...context,
    ...rest,
  });
  const collected = [
    legacy("pageview", { startedAt: now }),
    // Without an ID, as a page that calls /collect by itself may send it.
    legacy("custom_event", { eventName: "signup", eventData: { plan: "pro" } }),
    legacy("identify", { userId: "user" }),
    legacy("visibility", { visibilityState: "hidden" }),
    legacy("leave", {
      durationMs: 1500,
      performance: { ttfb: 12, fcp: 20, lcp: 40 },
    }),
  ];

  async function run(path: "/submit" | "/collect", loseReplies: boolean) {
    const f = fixture(false, true);
    // Skip the waits between attempts, but not the limit on an attempt.
    const schedule = globalThis.setTimeout;
    const timer = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((callback: () => void, ms = 0) =>
        schedule(callback, ms < 3_000 ? 0 : ms)) as typeof setTimeout);
    try {
      let calls = 0;
      const env = {
        ...f.env,
        SITE_SETTINGS_KV: {
          get: async () =>
            JSON.stringify({
              siteDomain: "example.com",
              botProtectionEnabled: false,
            }),
        },
        INGEST_DO: {
          idFromName: (id: string) => id,
          get: () => ({
            fetch: async (url: string, init: RequestInit) => {
              const next = new Request(url, init);
              const reply = await (new URL(url).pathname === "/events"
                ? f.engine.ingestEvents(next)
                : f.engine.ingest(next));
              expect(reply.status).toBe(202);
              // Stored, but the Worker does not learn of it.
              if (loseReplies && calls++ % 2 === 0)
                throw new Error("Network connection lost.");
              return reply;
            },
          }),
        },
      } as unknown as Env;
      const bodies =
        path === "/submit"
          ? [{ version: 1, siteId: "site", records: submitted }]
          : collected;
      for (const body of bodies) {
        const response = await submitAndSettle(
          new Request("https://collector.example" + path, {
            method: "POST",
            body: JSON.stringify(body),
          }),
          env,
          path === "/submit" ? handleSubmitRequest : handleCollectRequest,
        );
        expect(response.status).toBe(204);
      }
      await f.engine.forceFlush();
      const rows = (table: string, order: string) =>
        f.d1.db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all();
      return {
        calls,
        visits: rows("visits", "visit_id").map(
          ({ last_ingest_seq: _, ...row }) => row,
        ),
        events: rows("events", "occurred_at").map(({ event_id, ...row }) => ({
          ...row,
          event_id: path === "/submit" ? event_id : typeof event_id,
        })),
        analytics: f.writeDataPoint.mock.calls.length,
      };
    } finally {
      timer.mockRestore();
      f.close();
    }
  }

  it.each(["/submit", "/collect"] as const)(
    "stores a record of %s once if the reply to its delivery was lost",
    async (path) => {
      const expected = await run(path, false);
      expect(expected.visits).toHaveLength(1);
      expect(expected.events).toHaveLength(path === "/submit" ? 2 : 1);

      const { calls, ...stored } = await run(path, true);
      const { calls: _, ...once } = expected;
      // /collect does not repeat the user report.
      expect(calls).toBe(path === "/submit" ? 14 : 8);
      expect(stored).toEqual(once);
    },
  );
});

describe("submit records in the LogDO engine", () => {
  it.each([
    {
      label: "exact",
      path: "/catalog/one",
      normalized: "/catalog/section",
      pathAliases: [{ from: "/catalog/one", to: "/catalog/section" }],
      numericPathRules: [],
    },
    {
      label: "numeric",
      path: "/catalog/23",
      normalized: "/catalog/:id",
      pathAliases: [],
      numericPathRules: [{ from: "/catalog/{id}", to: "/catalog/:id" }],
    },
  ])(
    "keeps $label path-policy rejections out of WAL, D1, analytics and realtime after a settings update",
    async ({ path, normalized, pathAliases, numericPathRules }) => {
      const f = fixture(true, true);
      try {
        let blockedPaths: string[] = [];
        let policyReads = 0;
        const forward = vi.fn((url: string, init: RequestInit) => {
          const next = new Request(url, init);
          return new URL(url).pathname === "/events"
            ? f.engine.ingestEvents(next)
            : f.engine.ingest(next);
        });
        const env = {
          ...f.env,
          SITE_SETTINGS_KV: {
            get: async () => {
              policyReads++;
              return JSON.stringify({
                siteDomain: "example.com",
                trackingStrength: "strong",
                botProtectionEnabled: false,
                autoTrackOutboundLinks: true,
                pathBlacklist: blockedPaths,
                ingestPathRules: { pathAliases, numericPathRules },
              });
            },
          },
          INGEST_DO: {
            idFromName: (id: string) => id,
            get: () => ({ fetch: forward }),
          },
        } as unknown as Env;
        const ip = "203.0.113.5";
        const send = (records: Record<string, unknown>[]) =>
          submitAndSettle(
            new Request("https://collector.example/submit", {
              method: "POST",
              headers: {
                origin: "https://example.com",
                "cf-connecting-ip": ip,
              },
              body: JSON.stringify({
                version: 1,
                siteId: "site",
                records,
              }),
            }),
            env,
          );
        const context = { hostname: "example.com", pathname: path };
        const page = (visitId: string) => ({
          kind: "pageview",
          recordId: "page-" + visitId,
          visitId,
          startedAt: Date.now(),
          occurredAt: Date.now(),
          visitorId: "visitor",
          navigation: "initial",
          context,
        });
        const event = (recordId: string, visitId?: string, system = false) => ({
          kind: "event",
          recordId,
          occurredAt: Date.now(),
          context,
          identity: visitId
            ? { kind: "visit", visitId }
            : { kind: "standalone" },
          name: system ? "#outbound_click" : "signup",
          properties: system
            ? { domain: "docs.example", url: "https://docs.example/guide" }
            : { plan: "pro" },
        });
        expect(
          (
            await send([
              page("previously-authorized"),
              event("ordinary-fact", "previously-authorized"),
              event("registered-fact", "previously-authorized", true),
              event("standalone-fact"),
            ])
          ).status,
        ).toBe(204);
        await f.engine.forceFlush();
        const visits = () =>
          f.d1.db
            .prepare("SELECT visit_id,pathname FROM visits ORDER BY visit_id")
            .all();
        const facts = () =>
          f.d1.db
            .prepare(
              "SELECT event_id,event_name_id,visit_id FROM events ORDER BY event_id",
            )
            .all();
        expect(visits()).toEqual([
          { visit_id: "previously-authorized", pathname: normalized },
        ]);
        expect(facts().map((r) => r.event_id)).toEqual([
          "ordinary-fact",
          "registered-fact",
          "standalone-fact",
        ]);
        expect(
          facts().find((row) => row.event_id === "registered-fact"),
        ).toMatchObject({
          event_name_id: -100,
          visit_id: "previously-authorized",
        });
        expect(
          facts().find((row) => row.event_id === "standalone-fact")?.visit_id,
        ).toBeNull();
        expect(f.writeDataPoint).toHaveBeenCalled();
        const persisted = { visits: visits(), facts: facts() };

        // A cached SDK token still uses the current server-side authorization.
        f.setTime(now + 1000);
        for (const blockedPath of [path, normalized]) {
          blockedPaths = [blockedPath];
          const seq = f.state().seq;
          forward.mockClear();
          f.writeDataPoint.mockClear();
          f.socketSend.mockClear();
          const blocked = await send([
            page("not-authorized"),
            event("not-authorized-new-visit", "not-authorized", true),
            event("not-authorized-prior-visit", "previously-authorized", true),
            event("not-authorized-ordinary", "previously-authorized"),
            event("not-authorized-standalone"),
            event("not-authorized-independent-observation", undefined, true),
            {
              kind: "visibility",
              recordId: "not-authorized-lifecycle",
              occurredAt: Date.now(),
              context,
              visitId: "previously-authorized",
              revision: 1,
              state: "hidden",
            },
          ]);
          expect(blocked.status).toBe(204);
          expect(await blocked.text()).toBe("");
          expect(forward).not.toHaveBeenCalled();
          expect(f.state().seq).toBe(seq);
          expect(f.writeDataPoint).not.toHaveBeenCalled();
          expect(f.socketSend).not.toHaveBeenCalled();
          await f.engine.forceFlush();
          expect(f.writeDataPoint).not.toHaveBeenCalled();
          expect(f.socketSend).not.toHaveBeenCalled();
          expect({ visits: visits(), facts: facts() }).toEqual(persisted);
        }
        expect(policyReads).toBe(3);
        f.restart();
        expect({ visits: visits(), facts: facts() }).toEqual(persisted);
      } finally {
        f.close();
      }
    },
  );

  it.each([
    { mode: "exact", olderPath: "/older", otherPath: "/another" },
    { mode: "numeric", olderPath: "/products/18", otherPath: "/products/19" },
  ])(
    "normalizes $mode paths on first /submit and preserves identity across rule edits, WAL recovery and D1 flush",
    async ({ mode, olderPath, otherPath }) => {
      const f = fixture();
      try {
        let destination = "/group";
        let reads = 0;
        const env = {
          ...f.env,
          SITE_SETTINGS_KV: {
            get: async (key: string) => {
              ++reads;
              expect(key).toBe("site");
              return JSON.stringify({
                siteDomain: "example.com",
                trackingStrength: "strong",
                botProtectionEnabled: false,
                ingestPathRules: {
                  pathAliases:
                    mode === "exact"
                      ? [
                          { from: olderPath, to: destination },
                          { from: otherPath, to: destination },
                        ]
                      : [],
                  ...(mode === "numeric"
                    ? {
                        numericPathRules: [
                          { from: "/products/{id}", to: destination },
                        ],
                      }
                    : {}),
                },
              });
            },
          },
          INGEST_DO: {
            idFromName: (s: string) => s,
            get: () => ({
              fetch: (url: string, init: RequestInit) =>
                f.engine.ingest(new Request(url, init)),
            }),
          },
        } as unknown as Env;
        const ip = "203.0.113.5";
        const send = async (records: Record<string, unknown>[]) => {
          const request = new Request("https://collector.example/submit", {
            method: "POST",
            headers: { origin: "https://example.com", "cf-connecting-ip": ip },
            body: JSON.stringify({
              version: 1,
              siteId: "site",
              records,
            }),
          });
          const response = await submitAndSettle(request, env);
          expect(response.status).toBe(204);
        };
        const pv = (
          visitId: string,
          pathname: string,
          at: number,
          visitorId = "visitor",
          navigation = "initial",
          previousVisitId?: string,
          referrerUrl?: string,
        ) => ({
          kind: "pageview",
          recordId: "pv-" + visitId,
          occurredAt: at,
          visitId,
          startedAt: at,
          navigation,
          previousVisitId,
          visitorId,
          context: { hostname: "example.com", pathname, referrerUrl },
        });
        const first = pv("first", olderPath, now);
        const twin = pv("twin", otherPath, now, "visitor");
        const other = pv("other", olderPath, now, "another-person");
        const event = {
          kind: "event",
          recordId: "stable-event",
          occurredAt: now,
          context: { hostname: "example.com", pathname: olderPath },
          name: "cta",
          properties: { plan: "pro" },
          identity: { kind: "visit", visitId: "first" },
        };
        await send([first, twin, other, event]);
        expect(reads).toBe(1);
        expect(visit(f, "first")?.pageview.pathname).toBe("/group");
        expect(visit(f, "twin")?.pageview.pathname).toBe("/group");
        expect(visit(f, "other")?.pageview.pathname).toBe("/group");

        destination = "/changed-group";
        f.restart();
        const seq = f.state().seq;
        await send([first, event]);
        expect(f.state().seq).toBe(seq);
        await f.engine.forceFlush();
        f.engine.storageEngine.checkpoint();
        f.restart();
        await send([first, event]);
        await f.engine.forceFlush();
        expect(
          f.d1.db
            .prepare(
              "SELECT visit_id,pathname FROM visits WHERE visit_id IN ('first','twin','other') ORDER BY visit_id",
            )
            .all(),
        ).toEqual([
          { visit_id: "first", pathname: "/group" },
          { visit_id: "other", pathname: "/group" },
          { visit_id: "twin", pathname: "/group" },
        ]);
        expect(
          f.d1.db
            .prepare(
              "SELECT e.event_id,v.pathname FROM events e JOIN visits v USING(visit_id)",
            )
            .all(),
        ).toEqual([{ event_id: "stable-event", pathname: "/group" }]);

        f.setTime(now + 1000);
        await send([
          pv(
            "wrong-parent",
            "/landing",
            now + 500,
            "visitor",
            "route",
            "other",
            "https://example.com" + olderPath,
          ),
        ]);
        await send([
          pv(
            "unbound",
            "/landing",
            now + 750,
            "visitor",
            "route",
            undefined,
            "https://example.com/group",
          ),
        ]);
        expect(visit(f, "other")?.status).toBe("open");
        expect(visit(f, "first")?.status).toBe("open");
        expect(visit(f, "twin")?.status).toBe("open");
        await send([
          pv(
            "next",
            "/landing",
            now + 1000,
            "visitor",
            "route",
            "first",
            "https://example.com" + olderPath,
          ),
        ]);
        expect(visit(f, "first")?.status).toBe("complete");
        expect(visit(f, "twin")?.status).toBe("open");
        expect(visit(f, "next")?.pageview.sessionId).toBe(
          visit(f, "first")?.pageview.sessionId,
        );
        f.setTime(now + 2000);
        await send([pv("future", otherPath, now + 1800)]);
        await send([
          pv(
            "delayed",
            "/landing",
            now + 1500,
            "visitor",
            "route",
            "future",
            "https://example.com" + otherPath,
          ),
        ]);
        expect(visit(f, "future")?.status).toBe("open");
      } finally {
        f.close();
      }
    },
  );

  it.each(["visit", "standalone"] as const)(
    "projects opt-in %s ordinary input once through real /submit, WAL and D1, including changed and removed rules",
    async (kind) => {
      const f = fixture(true, true);
      try {
        let rules: object | undefined;
        let blockedPaths: string[] = [];
        const logical = "ordinary-visit";
        const forwarded: string[] = [];
        const env = {
          ...f.env,
          SITE_SETTINGS_KV: {
            get: async () =>
              JSON.stringify({
                siteDomain: "example.com",
                trackingStrength: "strong",
                botProtectionEnabled: false,
                ingestEventRules: rules,
                pathBlacklist: blockedPaths,
              }),
          },
          INGEST_DO: {
            idFromName: (id: string) => id,
            get: () => ({
              fetch: (url: string, init: RequestInit) => {
                forwarded.push(String(init.body));
                const next = new Request(url, init);
                return new URL(url).pathname === "/events"
                  ? f.engine.ingestEvents(next)
                  : f.engine.ingest(next);
              },
            }),
          },
        } as unknown as Env;
        const ip = "203.0.113.5";
        const send = async (records: Record<string, unknown>[]) => {
          forwarded.length = 0;
          const request = new Request("https://collector.example/submit", {
            method: "POST",
            headers: { origin: "https://example.com", "cf-connecting-ip": ip },
            body: JSON.stringify({
              version: 1,
              siteId: "site",
              records,
            }),
          });
          const response = await submitAndSettle(request, env);
          expect(response.status).toBe(204);
          expect(await response.text()).toBe("");
        };
        const page = (visitId: string) => ({
          kind: "pageview",
          recordId: "page-" + visitId,
          occurredAt: Date.now(),
          visitId,
          startedAt: Date.now(),
          navigation: "initial",
          visitorId: "visitor",
          context: { hostname: "example.com", pathname: "/form" },
        });
        const event = (
          recordId: string,
          name = "cta",
          pathname = "/form",
          plan = "pro",
          occurredAt = now,
          visitId = logical,
        ) => ({
          kind: "event",
          recordId,
          occurredAt,
          name,
          properties: { plan, text: "fixture-private-unlisted" },
          identity:
            kind === "visit"
              ? { kind, visitId }
              : {
                  kind,
                  visitorId: "approved-visitor",
                  sessionId: "approved-session",
                  userId: "approved-user",
                },
          context: { hostname: "example.com", pathname },
        });
        const setProjection = (to: string) => {
          rules = {
            rules: [
              {
                from: "cta",
                to,
                fields: [
                  {
                    from: "plan",
                    to: "tier",
                    values: [
                      { from: "pro", to: "public_paid" },
                      { from: "free", to: "public_free" },
                    ],
                  },
                ],
              },
            ],
          };
        };
        const fact = (id: string) =>
          f.d1.db
            .prepare(
              "SELECT n.name,e.properties_json FROM events e JOIN event_names n ON n.id=e.event_name_id WHERE e.site_pk=1 AND e.event_id=?",
            )
            .get(id);
        const effects = (id: string) =>
          f.writeDataPoint.mock.calls.flatMap(([row]) =>
            row?.blobs?.[1] === id ? [row.blobs[0]] : [],
          );
        // A site without rules stores the ordinary event as sent.
        await send([page(logical), event("legacy-off", "cta_before_opt_in")]);
        await f.engine.forceFlush();
        expect(fact("legacy-off")).toEqual({
          name: "cta_before_opt_in",
          properties_json: '{"plan":"pro","text":"fixture-private-unlisted"}',
        });

        setProjection("cta_public");
        blockedPaths = ["/private"];
        const accepted = event("mapped-once");
        await send([
          accepted,
          event("unknown-name", "unmatched"),
          event("raw-blocked", "cta", "/private"),
          event("unmatched-blocked", "unmatched", "/private"),
          event("target-direct", "cta_public"),
        ]);
        expect(forwarded).toHaveLength(2);
        const mapped = forwarded.find((body) => body.includes("mapped-once"))!;
        expect(mapped).toContain("public_paid");
        expect(mapped).not.toMatch(/fixture-private-unlisted|"plan"|private/);
        await f.engine.forceFlush();
        expect(fact("mapped-once")).toEqual({
          name: "cta_public",
          properties_json: '{"tier":"public_paid"}',
        });
        expect(fact("unknown-name")).toEqual({
          name: "unmatched",
          properties_json: '{"plan":"pro","text":"fixture-private-unlisted"}',
        });
        for (const id of ["raw-blocked", "unmatched-blocked", "target-direct"])
          expect(fact(id)).toBeUndefined();

        // A retry after the rules changed keeps the first stored fact.
        const stored = fact("mapped-once");
        setProjection("cta_second");
        await send([accepted]);
        await send([event("mapped-once", "cta", "/form", "free")]);
        f.restart();
        await send([accepted]);
        await f.engine.forceFlush();
        expect(fact("mapped-once")).toEqual(stored);
        expect(effects("mapped-once")).toEqual(["cta_public"]);

        blockedPaths = ["/form"];
        await send([event("privacy-revoked", "unmatched")]);
        expect(forwarded).toEqual([]);
        blockedPaths = [];
        const nextLogical = "fresh-ordinary-visit";
        await send([
          page(nextLogical),
          event("new-mapping", "cta", "/form", "free", Date.now(), nextLogical),
        ]);
        await f.engine.forceFlush();
        expect(fact("new-mapping")).toEqual({
          name: "cta_second",
          properties_json: '{"tier":"public_free"}',
        });

        rules = { rules: [] };
        await send([
          event(
            "after-disable",
            "cta",
            "/form",
            "free",
            Date.now(),
            nextLogical,
          ),
        ]);
        expect(forwarded).toHaveLength(1);
        await f.engine.forceFlush();
        expect(fact("after-disable")).toEqual({
          name: "cta",
          properties_json: '{"plan":"free","text":"fixture-private-unlisted"}',
        });
        expect(effects("mapped-once")).toEqual(["cta_public"]);
        expect(
          f.socketSend.mock.calls.filter(([msg]) =>
            msg.includes("mapped-once"),
          ),
        ).toHaveLength(kind === "visit" ? 1 : 0);
        expect(
          f.d1.db
            .prepare(
              "SELECT visit_id,session_id,visitor_id,user_id FROM events WHERE event_id='mapped-once'",
            )
            .get(),
        ).toEqual(
          kind === "visit"
            ? {
                visit_id: logical,
                session_id: null,
                visitor_id: null,
                user_id: null,
              }
            : {
                visit_id: null,
                session_id: "approved-session",
                visitor_id: "approved-visitor",
                user_id: "approved-user",
              },
        );
      } finally {
        f.close();
      }
    },
  );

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

  it.each([
    // First setting, setting at cold retry, approved identity, storage fault.
    [false, "absent", "anonymous", "none"],
    [true, "active", "anonymous", "none"],
    [true, "active", "anonymous", "D1 outage"],
    [true, "active", "anonymous", "lost response"],
    [true, "cleared", "all", "none"],
    [true, "absent", "all", "none"],
    [false, "absent", "all", "none"],
    [false, "absent", "visitor", "D1 outage"],
    [false, "absent", "user", "lost response"],
    [false, "absent", "derived", "none"],
  ] as const)(
    "persists a v7 standalone fact once without a Visit or Session (configured %s, cold %s, identity %s, fault %s)",
    async (configured, cold, identity, fault) => {
      const f = fixture(true, true);
      try {
        const eventId = "standalone-ordinary";
        const name = "newsletter_signup";
        const properties = { plan: "pro", channel: "newsletter" };
        const projectedName = "newsletter_public";
        const storedName = configured ? projectedName : name;
        const expectedAE = fault === "lost response" ? [] : [storedName];
        const hasAll = identity === "all" || identity === "derived";
        const visitorId =
          hasAll || identity === "visitor" ? "audit-visitor" : null;
        const sessionId = hasAll ? "audit-session" : null;
        const userId = hasAll || identity === "user" ? "audit-user" : null;
        let setting: "active" | "cleared" | "absent" = configured
          ? "active"
          : "absent";
        const rules = {
          rules: [
            {
              from: name,
              to: projectedName,
              fields: [
                {
                  from: "plan",
                  to: "tier",
                  values: [{ from: "pro", to: "paid" }],
                },
              ],
            },
          ],
        };
        const env = {
          ...f.env,
          SITE_SETTINGS_KV: {
            get: async () =>
              JSON.stringify({
                siteDomain: "example.com",
                trackingStrength: identity === "derived" ? "weak" : "strong",
                botProtectionEnabled: false,
                ...(setting !== "absent"
                  ? {
                      ingestEventRules:
                        setting === "active" ? rules : { rules: [] },
                    }
                  : {}),
              }),
          },
          INGEST_DO: {
            idFromName: (id: string) => id,
            get: () => ({
              fetch: async (url: string, init: RequestInit) => {
                expect(new URL(url).pathname).toBe("/events");
                return f.engine.ingestEvents(new Request(url, init));
              },
            }),
          },
        } as unknown as Env;
        const ip = "203.0.113.5";
        const body = (id: string, at: number) =>
          JSON.stringify({
            version: 1,
            siteId: "site",
            records: [
              {
                kind: "event",
                recordId: id,
                occurredAt: at,
                name,
                properties,
                identity: {
                  kind: "standalone",
                  ...(visitorId ? { visitorId } : {}),
                  ...(sessionId ? { sessionId } : {}),
                  ...(userId ? { userId } : {}),
                },
                context: { hostname: "example.com", pathname: "/newsletter" },
              },
            ],
          });
        const submit = async (id = eventId, at = now) => {
          const response = await submitAndSettle(
            new Request("https://collector.example/submit", {
              method: "POST",
              headers: {
                origin: "https://example.com",
                "cf-connecting-ip": ip,
              },
              body: body(id, at),
            }),
            env,
          );
          expect(response.status).toBe(204);
          expect(await response.text()).toBe("");
        };
        const analytics = () =>
          f.writeDataPoint.mock.calls
            .filter(([row]) => row.blobs?.[1] === eventId)
            .map(([row]) => row.blobs?.[0]);
        await Promise.all([submit(), submit()]);
        expect.soft(analytics()).toEqual([]);
        expect(f.state().events.has(eventId)).toBe(true);
        // Recover the deferred effect from the newly marked, unflushed WAL.
        f.restart();
        if (fault === "D1 outage") {
          f.d1.failBeforeBatch = true;
          await expect(f.engine.forceFlush()).rejects.toThrow(
            "injected D1 outage",
          );
          expect(f.d1.db.prepare("SELECT event_id FROM events").all()).toEqual(
            [],
          );
          expect(analytics()).toEqual([]);
          f.d1.failBeforeBatch = false;
          await submit();
        }
        if (fault === "lost response") f.d1.loseResponseAfterCommit = true;
        await f.engine.forceFlush();
        expect(analytics()).toEqual(expectedAE);
        f.engine.storageEngine.checkpoint();
        f.restart();
        expect(f.state().events.has(eventId)).toBe(true);
        f.setTime(now + 2_000);
        await submit(); // retransmit after a checkpoint/restart, within retention
        await f.engine.forceFlush();

        expect(f.state().visits.size).toBe(0);
        expect(f.state().sessions.size).toBe(0);
        expect(f.d1.db.prepare("SELECT visit_id FROM visits").all()).toEqual(
          [],
        );
        expect(
          f.d1.db
            .prepare(
              `SELECT e.event_id,n.name,e.occurred_at,e.received_at,e.source,
                e.visit_id,e.session_id,e.visitor_id,e.user_id,e.properties_json
              FROM events e JOIN event_names n ON n.id=e.event_name_id
              WHERE e.site_pk=1`,
            )
            .all(),
        ).toEqual([
          {
            event_id: eventId,
            name: storedName,
            occurred_at: now,
            received_at: now,
            source: "browser",
            visit_id: null,
            session_id: identity === "derived" ? null : sessionId,
            visitor_id:
              identity === "derived"
                ? expect.stringMatching(/^[0-9a-f]{64}$/)
                : visitorId,
            user_id: userId,
            properties_json: JSON.stringify(
              configured ? { tier: "paid" } : properties,
            ),
          },
        ]);
        expect(
          f.writeDataPoint.mock.calls
            .filter(([row]) => row.blobs?.[1] === eventId)
            .map(([row]) => row.blobs?.[0]),
        ).toEqual(expectedAE);

        const readFact = () =>
          f.d1.db
            .prepare("SELECT * FROM events WHERE event_id = ?")
            .get(eventId);
        const originalFact = readFact();
        // Count the first authorized fact in its original report hour only.
        const hour = Math.floor(now / HOUR_MS);
        const aggregation = await runEventAggregation({
          db: createDatabaseRuntime(env.DB),
          now: (hour + 13) * HOUR_MS,
          limits: { steps: 24 },
        });
        expect(aggregation.failed).toBe(0);
        expect(
          f.d1.db
            .prepare(
              `SELECT n.name,r.hour_bucket,r.event_count
              FROM event_hourly_rollups r JOIN event_names n ON n.id=r.event_name_id
              WHERE r.site_pk=1`,
            )
            .all(),
        ).toEqual([{ name: storedName, hour_bucket: hour, event_count: 1 }]);

        f.setTime(now + 31 * 60_000);
        await f.engine.alarm();
        f.engine.storageEngine.checkpoint();
        f.restart();
        expect(f.state().events.has(eventId)).toBe(false);
        setting = cold;
        await submit();
        expect.soft(analytics()).toEqual(expectedAE);
        await expect(f.engine.forceFlush()).rejects.toThrow(
          "quarantined records",
        );
        expect.soft(analytics()).toEqual(expectedAE);
        expect(readFact()).toEqual(originalFact);
        expect(
          f.d1.db.prepare("SELECT occurred_at,received_at FROM events").all(),
        ).toEqual([{ occurred_at: now, received_at: now }]);
        expect(
          f.d1.db.prepare("SELECT event_count FROM event_hourly_rollups").all(),
        ).toEqual([{ event_count: 1 }]);
        expect(
          f.d1.db.prepare("SELECT hour_bucket FROM event_dirty_hours").all(),
        ).toEqual([]);
        expect(
          f.socketSend.mock.calls.filter(([message]) =>
            message.includes(eventId),
          ),
        ).toEqual([]);
        // A replay beyond hot retention and the client timestamp window cannot
        // be matched. Quarantine is terminal for this WAL item only.
        const isolated = [...f.state().quarantined];
        expect(isolated).toEqual([
          [expect.any(Number), "conflicting_event_id"],
        ]);
        const next = "later-standalone";
        const nextTime = now + 31 * 60_000;
        await submit(next, nextTime);
        await expect(f.engine.forceFlush()).rejects.toThrow(
          "quarantined records",
        );
        expect(
          f.d1.db
            .prepare("SELECT event_id FROM events WHERE event_id = ?")
            .get(next),
        ).toEqual({ event_id: next });
        expect(
          f.writeDataPoint.mock.calls.filter(
            ([row]) => row.blobs?.[1] === next,
          ),
        ).toHaveLength(1);
        const cursor = f.state().cursor;
        await f.engine.alarm();
        expect(f.state().cursor).toBe(cursor);
        expect([...f.state().quarantined]).toEqual(isolated);
        expect.soft(analytics()).toEqual(expectedAE);
      } finally {
        f.close();
      }
    },
  );

  const standaloneBrowserEvent = (id: string): EventEnvelopeV1 => ({
    v: 1,
    eventId: id,
    name: "newsletter_signup",
    systemId: null,
    properties: "{}",
    nodeCount: 1,
    payloadBytes: 2,
    occurredAt: now,
    receivedAt: now,
    sequence: null,
    source: "browser",
    visitId: null,
    sessionId: null,
    visitorId: null,
    userId: null,
  });

  function sendEvents(f: Fixture, ...events: EventEnvelopeV1[]) {
    return f.engine.ingestEvents(
      new Request("https://internal/events", {
        method: "POST",
        body: JSON.stringify({ siteId: "site", events }),
      }),
    );
  }

  it("retains the first standalone fact during a D1 outage and publishes after the scheduled retry", async () => {
    const f = fixture();
    try {
      const event = standaloneBrowserEvent("retry-on-alarm");
      f.d1.failBeforeBatch = true;
      expect((await sendEvents(f, event)).status).toBe(202);
      await expect(f.engine.forceFlush()).rejects.toThrow("injected D1 outage");
      expect(f.writeDataPoint).not.toHaveBeenCalled();
      expect(f.state().events.has(event.eventId)).toBe(true);
      expect(f.d1.db.prepare("SELECT event_id FROM events").all()).toEqual([]);

      f.d1.failBeforeBatch = false;
      f.setTime(now + 4 * 60_000);
      await f.engine.alarm();
      expect(f.d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: event.eventId },
      ]);
      expect(f.writeDataPoint).toHaveBeenCalledTimes(1);
      expect((await sendEvents(f, event)).status).toBe(202);
      await f.engine.forceFlush();
      expect(f.writeDataPoint).toHaveBeenCalledTimes(1);
    } finally {
      f.close();
    }
  });

  it.each(["lost response", "missing insert rows"])(
    "does not guess newly inserted standalone IDs from only a stream receipt (%s)",
    async (failure) => {
      const f = fixture();
      try {
        const event = standaloneBrowserEvent("lost-insert-result");
        expect((await sendEvents(f, event)).status).toBe(202);
        if (failure === "lost response") {
          f.d1.loseResponseAfterCommit = true;
        } else {
          const batch = f.d1.batch.bind(f.d1);
          vi.spyOn(f.d1, "batch").mockImplementationOnce(async (statements) => {
            const result = await batch(statements);
            return result.map((row, index) =>
              statements[index]?.query.includes("RETURNING event_id")
                ? { success: true, results: [] }
                : row,
            );
          });
        }
        await f.engine.forceFlush();
        expect(f.d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
          { event_id: event.eventId },
        ]);
        expect(f.writeDataPoint).not.toHaveBeenCalled();
        f.restart();
        expect((await sendEvents(f, event)).status).toBe(202);
        await f.engine.forceFlush();
        expect(f.writeDataPoint).not.toHaveBeenCalled();
      } finally {
        f.close();
      }
    },
  );

  it("does not re-emit staged unmarked WAL and preserves non-target event effects", async () => {
    const f = fixture();
    try {
      const { properties, name, ...old } =
        standaloneBrowserEvent("old-unmarked");
      f.engine.storageEngine.append({
        k: "ev",
        t: now,
        r: {
          ...old,
          v: 4,
          siteId: "site",
          eventName: name,
          eventDataJson: properties,
        },
      });
      f.restart();
      expect(
        (
          await sendEvents(
            f,
            standaloneBrowserEvent("new-marked"),
            { ...standaloneBrowserEvent("trusted-server"), source: "server" },
            {
              ...standaloneBrowserEvent("browser-with-identity"),
              userId: "known",
            },
          )
        ).status,
      ).toBe(202);
      const delivered = () =>
        f.writeDataPoint.mock.calls.map(([row]) => row.blobs?.[1]);
      expect(delivered()).toEqual(["trusted-server"]);
      await f.engine.forceFlush();
      expect(delivered()).toEqual([
        "trusted-server",
        "new-marked",
        "browser-with-identity",
      ]);
      expect(
        f.d1.db
          .prepare(
            "SELECT user_id FROM events WHERE event_id = 'browser-with-identity'",
          )
          .get(),
      ).toEqual({ user_id: "known" });
      expect(
        f.d1.db.prepare("SELECT event_id FROM events ORDER BY event_id").all(),
      ).toEqual([
        { event_id: "browser-with-identity" },
        { event_id: "new-marked" },
        { event_id: "old-unmarked" },
        { event_id: "trusted-server" },
      ]);
    } finally {
      f.close();
    }
  });

  it("keeps committed facts and rollups without guessing standalone analytics after a local WAL acknowledgment fails", async () => {
    const f = fixture(true, true);
    try {
      const first = standaloneBrowserEvent("wal-ack-uncertain");
      expect((await sendEvents(f, first)).status).toBe(202);
      f.storage.db.exec(
        `CREATE TRIGGER fault_ack BEFORE UPDATE ON wal
         WHEN instr(substr(new.p, length(old.p) + 1), '"k":"ack"') > 0
         BEGIN SELECT RAISE(ABORT, 'ack_fault'); END`,
      );
      await expect(f.engine.forceFlush()).rejects.toThrow("ack_fault");
      expect(f.d1.db.prepare("SELECT event_id FROM events").all()).toEqual([
        { event_id: first.eventId },
      ]);
      expect(f.writeDataPoint).not.toHaveBeenCalled();
      expect(f.state().cursor).toBe(0);
      f.storage.db.exec("DROP TRIGGER fault_ack");
      f.restart();
      await f.engine.forceFlush();
      expect((await sendEvents(f, first, first)).status).toBe(202);
      await f.engine.forceFlush();
      f.engine.storageEngine.checkpoint();
      f.restart();
      const second = standaloneBrowserEvent("after-ack-recovery");
      expect((await sendEvents(f, second)).status).toBe(202);
      await f.engine.forceFlush();
      expect(
        f.writeDataPoint.mock.calls.map(([point]) => point.blobs?.[1]),
      ).toEqual([second.eventId]);
      expect(
        f.socketSend.mock.calls.filter(
          ([body]) =>
            body.includes(first.eventId) || body.includes(second.eventId),
        ),
      ).toEqual([]);
      const hour = Math.floor(now / HOUR_MS);
      expect(
        (
          await runEventAggregation({
            db: createDatabaseRuntime(f.env.DB),
            now: (hour + 13) * HOUR_MS,
            limits: { steps: 24 },
          })
        ).failed,
      ).toBe(0);
      expect(
        f.d1.db.prepare("SELECT event_count FROM event_hourly_rollups").all(),
      ).toEqual([{ event_count: 2 }]);
      expect(
        f.d1.db
          .prepare(
            "SELECT COUNT(*) AS n FROM events WHERE visit_id IS NULL AND session_id IS NULL AND visitor_id IS NULL AND user_id IS NULL",
          )
          .get(),
      ).toEqual({ n: 2 });
    } finally {
      f.close();
    }
  });

  it.each([false, true])(
    "keeps public batch validation, site-local identity and independently counted standalone effects across cold replay (opt-in: %s)",
    async (configured) => {
      const f = fixture(true, true);
      const otherStorage = new DurableSqlHarness();
      try {
        const otherSite = "another-site";
        f.d1.db
          .prepare("INSERT INTO site_identities(site_pk,site_id) VALUES (2,?)")
          .run(otherSite);
        initializeWalSchema(otherStorage);
        initializeWalMeta(otherStorage);
        const db = createDatabaseRuntime(f.env.DB);
        const otherHost: LogDoHost = {
          ...f.host,
          storage: otherStorage,
          siteId: otherSite,
          resolveDatabase: async () => ({ db, sitePk: 2 }),
        };
        let other = new LogDoEngine(otherHost);
        const forward = vi.fn(
          async (id: string, url: string, init: RequestInit) => {
            if (new URL(url).pathname !== "/events")
              throw Error("unexpected destination");
            const res = await (id === "site" ? f.engine : other).ingestEvents(
              new Request(url, init),
            );
            return res;
          },
        );
        const env = {
          ...f.env,
          SITE_SETTINGS_KV: {
            get: async () =>
              JSON.stringify({
                siteDomain: "example.com",
                trackingStrength: "strong",
                botProtectionEnabled: false,
                ...(configured
                  ? {
                      ingestEventRules: {
                        rules: [
                          {
                            from: "newsletter_signup",
                            to: "newsletter_public",
                            fields: [],
                          },
                        ],
                      },
                    }
                  : {}),
              }),
          },
          INGEST_DO: {
            idFromName: (id: string) => id,
            get: (id: string) => ({
              fetch: (url: string, init: RequestInit) => forward(id, url, init),
            }),
          },
        } as unknown as Env;
        const ip = "203.0.113.5";
        const shared = "same-local-event";
        const record = {
          kind: "event",
          recordId: shared,
          occurredAt: now,
          name: "newsletter_signup",
          properties: {},
          identity: { kind: "standalone" },
          context: { hostname: "example.com", pathname: "/newsletter" },
        };
        const send = async (id: string, records: (typeof record)[]) => {
          return submitAndSettle(
            new Request("https://collector.example/submit", {
              method: "POST",
              headers: {
                origin: "https://example.com",
                "cf-connecting-ip": ip,
              },
              body: JSON.stringify({
                version: 1,
                siteId: id,
                records,
              }),
            }),
            env,
          );
        };
        const invalid = await send("site", [record, record]);
        expect(invalid.status).toBe(422);
        expect(await invalid.text()).toContain("duplicate_record_id");
        expect(forward).not.toHaveBeenCalled();
        for (const id of ["site", otherSite]) {
          expect((await send(id, [record])).status).toBe(204);
          expect((await send(id, [record])).status).toBe(204);
        }
        expect(forward).toHaveBeenCalledTimes(4);
        expect(f.writeDataPoint).not.toHaveBeenCalled();
        const sql: { query: string; binds: number }[] = [];
        const prepare = f.d1.prepare.bind(f.d1);
        const traced = vi.spyOn(f.d1, "prepare").mockImplementation((query) => {
          const row = { query, binds: 0 };
          sql.push(row);
          const statement = prepare(query);
          const bind = statement.bind.bind(statement);
          vi.spyOn(statement, "bind").mockImplementation((...params) => {
            row.binds = params.length;
            return bind(...params);
          });
          return statement;
        });
        const beforeBatches = f.d1.batchCalls;
        await f.engine.forceFlush();
        await other.forceFlush();
        traced.mockRestore();
        const flushBatches = f.d1.batchCalls - beforeBatches;
        expect(flushBatches).toBe(2);
        expect(
          sql.filter(({ query }) => query.includes("RETURNING event_id")),
        ).toHaveLength(2);
        expect(
          sql.filter(({ query }) => query.includes("e.event_id IN (")),
        ).toHaveLength(2);
        expect(Math.max(...sql.map(({ binds }) => binds))).toBeLessThanOrEqual(
          100,
        );
        // Resource evidence describes these two fresh local flushes only.
        if (process.env.INSIGHTFLARE_E2E_COST_TRACE === "1")
          console.info("standalone-fresh-two-sites", {
            statements: sql.length,
            batches: flushBatches,
            totalBinds: sql.reduce((total, row) => total + row.binds, 0),
            maxBinds: Math.max(...sql.map(({ binds }) => binds)),
          });
        const effects = () =>
          f.writeDataPoint.mock.calls
            .filter(([row]) => row.blobs?.[1] === shared)
            .map(([row]) => row.indexes?.[0])
            .sort();
        expect(effects()).toEqual([otherSite, "site"]);
        const facts = () =>
          f.d1.db
            .prepare(
              "SELECT site_pk, event_id,visit_id,session_id,visitor_id,user_id FROM events ORDER BY site_pk",
            )
            .all();
        const expected = [1, 2].map((site_pk) => ({
          site_pk,
          event_id: shared,
          visit_id: null,
          session_id: null,
          visitor_id: null,
          user_id: null,
        }));
        expect(facts()).toEqual(expected);
        f.setTime(now + 31 * 60_000);
        await f.engine.alarm();
        await other.alarm();
        f.engine.storageEngine.checkpoint();
        other.storageEngine.checkpoint();
        f.restart();
        other = new LogDoEngine(otherHost);
        expect([
          f.state().events.has(shared),
          other.storageEngine.state.events.has(shared),
        ]).toEqual([false, false]);
        // Replay the earlier prepared facts to exercise D1
        // deduplication without client timestamp normalization.
        const duplicate = {
          ...standaloneBrowserEvent(shared),
          ...(configured ? { name: "newsletter_public" } : {}),
        };
        for (const [id, engine] of [
          ["site", f.engine],
          [otherSite, other],
        ] as const) {
          const r = await engine.ingestEvents(
            new Request("https://internal/events", {
              method: "POST",
              body: JSON.stringify({
                siteId: id,
                events: [duplicate, duplicate],
              }),
            }),
          );
          expect(r.status).toBe(202);
          await engine.forceFlush();
        }
        expect(effects()).toEqual([otherSite, "site"]);
        expect(facts()).toEqual(expected);
        expect(
          f.socketSend.mock.calls.filter(([body]) => body.includes(shared)),
        ).toEqual([]);
        const hour = Math.floor(now / HOUR_MS);
        expect(
          (
            await runEventAggregation({
              db,
              now: (hour + 13) * HOUR_MS,
              limits: { steps: 24 },
            })
          ).failed,
        ).toBe(0);
        expect(
          f.d1.db
            .prepare(
              "SELECT site_pk,event_count FROM event_hourly_rollups ORDER BY site_pk",
            )
            .all(),
        ).toEqual([
          { site_pk: 1, event_count: 1 },
          { site_pk: 2, event_count: 1 },
        ]);
      } finally {
        otherStorage.close();
        f.close();
      }
    },
  );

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

  it("persists open-visit visible watermarks across WAL replay and checkpoints to block delayed hidden beacons", async () => {
    const f = fixture(true);
    try {
      await f.engine.ingest(pv("v1", now));
      f.socketSend.mockClear();

      // Out-of-order visible(r2) arrives on hot open visit before delayed hidden(r1).
      f.setTime(now + 2_000);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 2,
            visibilityState: "visible",
          },
          now + 2_000,
        ),
      );
      expect(visit(f, "v1")).toMatchObject({
        status: "open",
        visibilityAt: now + 2_000,
        revisions: { vis: 2 },
      });
      expect(f.socketSend).not.toHaveBeenCalled();

      // Survives WAL replay without checkpoint.
      f.restart();
      expect(visit(f, "v1")).toMatchObject({
        status: "open",
        visibilityAt: now + 2_000,
        revisions: { vis: 2 },
      });

      // Survives checkpoint + restart.
      f.engine.storageEngine.checkpoint();
      f.restart();
      expect(visit(f, "v1")).toMatchObject({
        status: "open",
        visibilityAt: now + 2_000,
        revisions: { vis: 2 },
      });

      // Delayed hidden(r1) arrives after restart/checkpoint and must be rejected.
      const seqBefore = f.state().seq;
      f.setTime(now + 3_000);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 1,
            visibilityState: "hidden",
          },
          now + 3_000,
        ),
      );
      expect(f.state().seq).toBe(seqBefore);
      expect(visit(f, "v1")?.status).toBe("open");
      expect(visit(f, "v1")?.hiddenAt).toBeNull();

      // Advancing past HIDDEN_LEAVE_GRACE_MS must not prematurely finalize with hidden_timeout.
      f.setTime(now + 3_000 + HIDDEN_LEAVE_GRACE_MS + 1_000);
      await f.engine.alarm();
      expect(f.state().frozen.has("v1")).toBe(false);
      expect(
        visit(f, "v1")?.status ??
          f.state().coldDirectory.get("v1")?.candidate.status,
      ).toBe("open");
      await f.engine.forceFlush();
      expect(
        f.d1.db
          .prepare("SELECT status, exit_reason FROM visits WHERE visit_id='v1'")
          .get(),
      ).toEqual({ status: "open", exit_reason: null });
    } finally {
      f.close();
    }
  });

  it("records visible watermarks replayed from pendingSubmitVisits so retried hidden beacons cannot trigger hidden_timeout", async () => {
    const f = fixture(true);
    try {
      // Pre-pageview hidden(r1) is superseded by visible(r2) in pendingSubmitVisits.
      f.setTime(now + 2_000);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 1,
            visibilityState: "hidden",
          },
          now + 2_000,
        ),
      );
      f.setTime(now + 3_000);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 2,
            visibilityState: "visible",
          },
          now + 3_000,
        ),
      );
      expect(
        f.state().pendingSubmitVisits.get("v1")?.visibility?.r,
      ).toMatchObject({
        revision: 2,
        visibilityState: "visible",
      });

      // Pageview arrives and replays pending visible(r2) onto the newly open visit.
      f.setTime(now + 4_000);
      await f.engine.ingest(pv("v1", now + 1_000));
      expect(f.state().pendingSubmitVisits.size).toBe(0);
      expect(visit(f, "v1")).toMatchObject({
        status: "open",
        visibilityAt: now + 3_000,
        revisions: { vis: 2 },
      });

      // Survives WAL replay and checkpoint.
      f.restart();
      expect(visit(f, "v1")).toMatchObject({
        status: "open",
        visibilityAt: now + 3_000,
        revisions: { vis: 2 },
      });
      f.engine.storageEngine.checkpoint();
      f.restart();
      expect(visit(f, "v1")).toMatchObject({
        status: "open",
        visibilityAt: now + 3_000,
        revisions: { vis: 2 },
      });

      // Retried hidden(r1) arrives after pageview + restart/checkpoint and must not hide or finalize the visit.
      const seqBefore = f.state().seq;
      f.setTime(now + 5_000);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 1,
            visibilityState: "hidden",
          },
          now + 5_000,
        ),
      );
      expect(f.state().seq).toBe(seqBefore);
      expect(visit(f, "v1")?.status).toBe("open");

      f.setTime(now + 5_000 + HIDDEN_LEAVE_GRACE_MS + 1_000);
      await f.engine.alarm();
      expect(f.state().frozen.has("v1")).toBe(false);
      expect(
        visit(f, "v1")?.status ??
          f.state().coldDirectory.get("v1")?.candidate.status,
      ).toBe("open");
      await f.engine.forceFlush();
      expect(
        f.d1.db
          .prepare("SELECT status, exit_reason FROM visits WHERE visit_id='v1'")
          .get(),
      ).toEqual({ status: "open", exit_reason: null });
    } finally {
      f.close();
    }
  });

  it("admits clock-skewed hidden revision after open-visit visible watermark across WAL/checkpoint and enforces stale, duplicate, and legacy controls", async () => {
    const f = fixture(true);
    try {
      await f.engine.ingest(pv("v1", now));
      f.socketSend.mockClear();

      // Open visit receives visible revision 2 at T+300.
      f.setTime(now + 300);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 2,
            visibilityState: "visible",
            timestamp: now + 300,
          },
          now + 300,
        ),
      );
      expect(visit(f, "v1")).toMatchObject({
        status: "open",
        visibilityAt: now + 300,
        hiddenAt: null,
        revisions: { vis: 2 },
      });
      expect(f.state().openByVisitor.size).toBe(1);
      expect(f.socketSend).not.toHaveBeenCalled();

      // Survives WAL replay + checkpoint before the clock-skewed hidden transition arrives.
      f.engine.storageEngine.checkpoint();
      f.restart();
      expect(visit(f, "v1")).toMatchObject({
        status: "open",
        visibilityAt: now + 300,
        revisions: { vis: 2 },
      });

      // Clock moves backward: hidden revision 3 arrives with eventAt T+250 (received at T+350).
      f.setTime(now + 350);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 3,
            visibilityState: "hidden",
            timestamp: now + 250,
          },
          now + 350,
        ),
      );
      expect(visit(f, "v1")).toMatchObject({
        status: "hidden_pending",
        hiddenAt: now + 250,
        visibilityAt: now + 300,
        revisions: { vis: 3 },
      });
      expect(f.state().openByVisitor.size).toBe(0);

      // Survives WAL replay and checkpoint.
      f.restart();
      expect(visit(f, "v1")).toMatchObject({
        status: "hidden_pending",
        hiddenAt: now + 250,
        visibilityAt: now + 300,
        revisions: { vis: 3 },
      });
      f.engine.storageEngine.checkpoint();
      f.restart();
      expect(visit(f, "v1")).toMatchObject({
        status: "hidden_pending",
        hiddenAt: now + 250,
        visibilityAt: now + 300,
        revisions: { vis: 3 },
      });

      // Stale (rev 1), duplicate (rev 3), and stale legacy (no revision, T+275 < T+300) controls are rejected without WAL writes.
      const seqBefore = f.state().seq;
      f.setTime(now + 400);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 1,
            visibilityState: "visible",
            timestamp: now + 400,
          },
          now + 400,
        ),
      );
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 3,
            visibilityState: "hidden",
            timestamp: now + 400,
          },
          now + 400,
        ),
      );
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            visibilityState: "visible",
            timestamp: now + 275,
          },
          now + 400,
          "collect",
        ),
      );
      expect(f.state().seq).toBe(seqBefore);
      expect(visit(f, "v1")?.status).toBe("hidden_pending");

      // Legacy control visit: without revisions, visible at T+300 still blocks hidden at T+250.
      await f.engine.ingest(pv("v-legacy", now, "collect"));
      f.setTime(now + 300);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v-legacy",
            visibilityState: "visible",
            timestamp: now + 300,
          },
          now + 300,
          "collect",
        ),
      );
      const legacySeqBefore = f.state().seq;
      f.setTime(now + 350);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v-legacy",
            visibilityState: "hidden",
            timestamp: now + 250,
          },
          now + 350,
          "collect",
        ),
      );
      expect(f.state().seq).toBe(legacySeqBefore);
      expect(visit(f, "v-legacy")?.status).toBe("open");

      // Advancing past hiddenAt + HIDDEN_LEAVE_GRACE_MS finalizes v1 with hidden_timeout while v-legacy stays open.
      f.setTime(now + 250 + HIDDEN_LEAVE_GRACE_MS + 1_000);
      await f.engine.alarm();
      await f.engine.forceFlush();
      expect(
        f.d1.db
          .prepare(
            "SELECT visit_id, status, exit_reason FROM visits ORDER BY visit_id",
          )
          .all(),
      ).toEqual([
        { visit_id: "v-legacy", status: "open", exit_reason: null },
        { visit_id: "v1", status: "complete", exit_reason: "hidden_timeout" },
      ]);
    } finally {
      f.close();
    }
  });

  it("persists same-state hidden watermarks across WAL, checkpoint, restart, and SQLite to block delayed lower-revision visible reports", async () => {
    const f = fixture(true);
    try {
      await f.engine.ingest(pv("v1", now));
      f.socketSend.mockClear();
      f.writeDataPoint.mockClear();

      // Arrive hidden r2 @ T+300.
      f.setTime(now + 300);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 2,
            visibilityState: "hidden",
            timestamp: now + 300,
          },
          now + 300,
        ),
      );
      expect(visit(f, "v1")).toMatchObject({
        status: "hidden_pending",
        hiddenAt: now + 300,
        lastActivityAt: now + 300,
        visibilityAt: now + 300,
        revisions: { vis: 2 },
      });
      expect(f.state().openByVisitor.size).toBe(0);
      const lastSeqAfterR2 = visit(f, "v1")?.lastSeq;
      f.socketSend.mockClear();
      f.writeDataPoint.mockClear();

      // Arrive same-state hidden r4 @ T+250 (backward clock skew, eventAt <= lastActivityAt).
      // Watermark r4 must persist without resetting hiddenAt/grace, duration, presence, or emitting effects.
      f.setTime(now + 350);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 4,
            visibilityState: "hidden",
            timestamp: now + 250,
          },
          now + 350,
        ),
      );
      expect(visit(f, "v1")).toMatchObject({
        status: "hidden_pending",
        hiddenAt: now + 300,
        lastActivityAt: now + 300,
        visibilityAt: now + 300,
        lastSeq: lastSeqAfterR2,
        revisions: { vis: 4 },
      });
      expect(f.state().openByVisitor.size).toBe(0);
      expect(f.socketSend).not.toHaveBeenCalled();
      expect(f.writeDataPoint).not.toHaveBeenCalled();

      // Survives WAL replay (without checkpoint) in SQLite.
      f.restart();
      expect(visit(f, "v1")).toMatchObject({
        status: "hidden_pending",
        hiddenAt: now + 300,
        lastActivityAt: now + 300,
        visibilityAt: now + 300,
        revisions: { vis: 4 },
      });
      expect(f.state().openByVisitor.size).toBe(0);

      // Survives SQLite checkpoint + restart.
      f.engine.storageEngine.checkpoint();
      f.restart();
      expect(visit(f, "v1")).toMatchObject({
        status: "hidden_pending",
        hiddenAt: now + 300,
        lastActivityAt: now + 300,
        visibilityAt: now + 300,
        revisions: { vis: 4 },
      });
      expect(f.state().openByVisitor.size).toBe(0);

      // Delayed visible r3 @ T+240 and duplicate hidden r4 are rejected before WAL writes.
      const seqBefore = f.state().seq;
      const writesBefore = f.storage.counters.rowsWritten;
      f.setTime(now + 400);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 3,
            visibilityState: "visible",
            timestamp: now + 240,
          },
          now + 400,
        ),
      );
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v1",
            revision: 4,
            visibilityState: "hidden",
            timestamp: now + 500,
          },
          now + 400,
        ),
      );
      expect(f.state().seq).toBe(seqBefore);
      expect(f.storage.counters.rowsWritten).toBe(writesBefore);
      expect(visit(f, "v1")).toMatchObject({
        status: "hidden_pending",
        hiddenAt: now + 300,
        lastActivityAt: now + 300,
        visibilityAt: now + 300,
        revisions: { vis: 4 },
      });
      expect(f.state().openByVisitor.size).toBe(0);
      expect(f.socketSend).not.toHaveBeenCalled();

      // Legacy control visit: duplicate and older same-state hidden are rejected without WAL writes.
      await f.engine.ingest(pv("v-legacy", now, "collect"));
      f.setTime(now + 300);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v-legacy",
            visibilityState: "hidden",
            timestamp: now + 300,
          },
          now + 300,
          "collect",
        ),
      );
      const legacySeqBefore = f.state().seq;
      f.setTime(now + 350);
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v-legacy",
            visibilityState: "hidden",
            timestamp: now + 250,
          },
          now + 350,
          "collect",
        ),
      );
      await f.engine.ingest(
        request(
          {
            kind: "visibility",
            visitId: "v-legacy",
            visibilityState: "hidden",
            timestamp: now + 300,
          },
          now + 350,
          "collect",
        ),
      );
      expect(f.state().seq).toBe(legacySeqBefore);

      // Finalizing past original hiddenAt + HIDDEN_LEAVE_GRACE_MS flushes exact duration and hidden_timeout to SQLite D1.
      f.setTime(now + 300 + HIDDEN_LEAVE_GRACE_MS + 1_000);
      await f.engine.alarm();
      await f.engine.forceFlush();
      expect(
        f.d1.db
          .prepare(
            "SELECT visit_id, status, exit_reason, duration_ms, duration_source, ended_at FROM visits ORDER BY visit_id",
          )
          .all(),
      ).toEqual([
        {
          visit_id: "v-legacy",
          status: "complete",
          exit_reason: "hidden_timeout",
          duration_ms: 300,
          duration_source: "hidden",
          ended_at: now + 300,
        },
        {
          visit_id: "v1",
          status: "complete",
          exit_reason: "hidden_timeout",
          duration_ms: 300,
          duration_source: "hidden",
          ended_at: now + 300,
        },
      ]);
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

  it("persists measured zero and excludes impossible latency from D1 and finalized AE facts", async () => {
    const f = fixture();
    try {
      await f.engine.ingest(pv("v1"));
      await f.engine.ingest(perf("v1", 1, { inp: 1_998_593_992 }));
      await f.engine.ingest(
        request(
          {
            kind: "performance",
            visitId: "v1",
            revision: 2,
            performance: { cls: 0, inp: 1009, lcp: 1000 },
            performanceQuality: { version: 2, documentAgeMs: 1000 },
          },
          now,
        ),
      );
      expect(perfOf(f, "v1")).toEqual([null, null, 1000, 0, null]);
      f.setTime(now + 2000);
      await f.engine.ingest(
        request(
          {
            kind: "leave",
            visitId: "v1",
            revision: 3,
            durationMs: 2000,
          },
          now + 2000,
        ),
      );
      await f.engine.forceFlush();
      expect(
        f.d1.db
          .prepare(
            "SELECT perf_lcp_ms, perf_cls, perf_inp_ms FROM visits WHERE visit_id='v1'",
          )
          .get(),
      ).toEqual({ perf_lcp_ms: 1000, perf_cls: 0, perf_inp_ms: null });
      const finalized = f.writeDataPoint.mock.calls.find(
        ([point]) => point.doubles?.[0] === TRAFFIC_FACT_TYPES.visit_finalized,
      )?.[0].doubles;
      expect(finalized).toBeDefined();
      expect(finalized?.slice(14, 17)).toEqual([1000, 0, 0]);
      expect(finalized![18] & TRAFFIC_FLAG_CLS_PRESENT).toBe(
        TRAFFIC_FLAG_CLS_PRESENT,
      );
      expect(finalized![18] & TRAFFIC_FLAG_INP_PRESENT).toBe(0);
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
