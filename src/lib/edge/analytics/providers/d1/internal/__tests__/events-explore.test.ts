import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import { createD1SiteQueryRuntime } from "@/lib/edge/analytics/composition/d1/create-site-runtime";
import {
  attachScopedFilterMetadata,
  createQueryTime,
  createScopedFilterPlan,
  EMPTY_FILTER_DOCUMENT,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import type { EventExploreQuery } from "@/lib/edge/analytics/contract/operations/events";
import {
  ExploreEventParamsSchema,
  type VisitExploreQuery,
} from "@/lib/edge/analytics/contract/operations/explore";
import { VISIT_SOURCE_COLUMNS } from "@/lib/edge/analytics/providers/d1/internal/core-sources";
import { queryEventExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-explore";
import {
  attachExploreStatistics,
  readExploreStatistics,
} from "@/lib/edge/analytics/providers/d1/internal/explore-statistics";
import { visitReportCanOmitEvents } from "@/lib/edge/analytics/providers/d1/internal/scoped-dataset";
import { queryVisitExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/visit-explore";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";
import type { FilterConditionValue } from "@/lib/filter-contract/filters";

import { insertFixtureEvent, M3_EVENT_FIXTURE_DDL } from "./m3-event-fixture";

function fixture(trace?: SqliteD1Trace) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE sites(id TEXT PRIMARY KEY, created_at INTEGER);
    INSERT INTO sites VALUES ('site-a',0),('site-b',0);
    CREATE TABLE site_identities(site_pk INTEGER PRIMARY KEY,site_id TEXT UNIQUE);
    CREATE TABLE visits(${VISIT_SOURCE_COLUMNS.split(",")
      .map((c) => {
        const col = c.trim();
        return (
          col +
          (["site_pk", "started_at", "duration_ms"].includes(col)
            ? " INTEGER"
            : " TEXT")
        );
      })
      .join(",")});
    CREATE INDEX fixture_visit_window ON visits(site_pk, started_at);
    ${M3_EVENT_FIXTURE_DDL}
    INSERT INTO site_identities VALUES(1,'site-a'),(2,'site-b');
    INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at)
      VALUES(1,'site-a','v1','s1','u1','/home',100),(1,'site-a','v2','s1','u1','/other',120);
    INSERT INTO event_names(id,site_pk,name) VALUES (1,1,'@purchase'),(2,1,'score'),(3,2,'score');
  `);
  insertFixtureEvent(db, {
    sitePk: 1,
    eventId: "a",
    eventNameId: 2,
    occurredAt: 130,
    visitId: "v1",
    properties: { score: 2, category: "x" },
  });
  insertFixtureEvent(db, {
    sitePk: 1,
    eventId: "b",
    eventNameId: 2,
    occurredAt: 140,
    visitId: "v1",
    properties: { score: 3, category: null },
  });
  insertFixtureEvent(db, {
    sitePk: 1,
    eventId: "c",
    eventNameId: 2,
    occurredAt: 150,
    visitId: "v2",
    properties: { score: 2 },
  });
  insertFixtureEvent(db, {
    sitePk: 1,
    eventId: "d",
    eventNameId: 2,
    occurredAt: 160,
    properties: { score: 5, category: "x" },
    source: "server",
  });
  insertFixtureEvent(db, {
    sitePk: 1,
    eventId: "ordinary",
    eventNameId: 1,
    occurredAt: 170,
    properties: { amountMinor: 9999, currency: "CNY" },
  });
  insertFixtureEvent(db, {
    sitePk: 1,
    eventId: "trusted-cny",
    eventNameId: -1,
    occurredAt: 180,
    properties: { amountMinor: 19900, currency: "CNY" },
    source: "server",
  });
  insertFixtureEvent(db, {
    sitePk: 1,
    eventId: "trusted-jpy",
    eventNameId: -1,
    occurredAt: 190,
    properties: { amountMinor: 500, currency: "JPY" },
    source: "server",
  });
  insertFixtureEvent(db, {
    sitePk: 2,
    eventId: "foreign",
    eventNameId: 3,
    occurredAt: 150,
    properties: { score: 900, category: "x" },
  });
  insertFixtureEvent(db, {
    sitePk: 1,
    eventId: "outside",
    eventNameId: 2,
    occurredAt: 300,
    properties: { score: 99 },
  });
  return {
    db,
    env: {
      DB: createSqliteD1Database(db, trace),
      MAIN_SECRET: "local-test-secret",
    } as never,
  };
}

function query(overrides: Partial<EventExploreQuery> = {}): EventExploreQuery {
  return {
    context: siteQueryContext("site-a", "private-dashboard"),
    authorizationFingerprint: "fixture-authorized-principal",
    time: createQueryTime(100, 300, "UTC", 400),
    filters: EMPTY_FILTER_DOCUMENT,
    grain: "event",
    eventTargets: ["score"],
    measures: [{ id: "events", operation: "count", entity: "event" }],
    ...overrides,
  };
}

describe("A2 Event Explore SQLite raw oracle", () => {
  it("keeps ordinary and system outbound separate in nested key predicates", async () => {
    const { db, env } = fixture();
    try {
      db.exec(
        "INSERT INTO event_names(id,site_pk,name) VALUES (-100,NULL,'#outbound_click'),(4,1,'#outbound_click'),(5,1,'outbound_click')",
      );
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "registered-outbound",
        eventNameId: -100,
        occurredAt: 180,
        source: "browser",
      });
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "custom-hash-outbound",
        eventNameId: 4,
        occurredAt: 180,
        source: "server",
      });
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "ordinary-outbound",
        eventNameId: 5,
        occurredAt: 180,
        source: "internal",
      });
      const runtime = createD1SiteQueryRuntime({ env, siteId: "site-a" });
      for (const [key, source] of [
        ["custom:outbound_click", "internal"],
        ["system:#outbound_click", "browser"],
        ["custom:#outbound_click", "server"],
      ]) {
        const result = await runtime.execute("explore", {
          ...query({
            eventTargets: undefined,
            filters: parseFilterDsl(
              `EVENT { $.key eq "${key}" AND $.source eq "${source}" } exists`,
              analyticsFilterRegistry,
            ),
          }),
          source: "event",
        });
        expect(result, JSON.stringify(result)).toMatchObject({
          ok: true,
          data: { rows: [{ measures: { events: 1 } }] },
        });
      }
    } finally {
      db.close();
    }
  });

  it("uses proven clean rollups, dirty/incomplete facts and partial edges with truthful source labels", async () => {
    const { db, env } = fixture();
    try {
      const H = 3_600_000;
      const q = (from: number, to: number) =>
        query({
          eventTargets: undefined,
          time: createQueryTime(from, to, "UTC", to),
        });
      // The original facts occupy hour zero. Add a proven empty hour and a raw tail.
      db.exec(`INSERT INTO event_hourly_rollups(site_pk,event_name_id,hour_bucket,event_count,count_complete)
        SELECT site_pk,event_name_id,0,count(*),1 FROM events WHERE site_pk=1 AND occurred_at<3600000 GROUP BY site_pk,event_name_id;
        INSERT INTO event_hourly_aggregation_state VALUES (1,1)`);
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "tail",
        eventNameId: 2,
        occurredAt: 2 * H + 10,
      });
      const rolled = await queryEventExploreFromD1(env, "site-a", q(0, 2 * H));
      expect(rolled.source).toBe("rollup");
      expect(rolled.value.rows[0]?.measures.events).toBe(8);
      const empty = await queryEventExploreFromD1(env, "site-a", q(H, 2 * H));
      expect(empty).toMatchObject({
        source: "rollup",
        value: { rows: [{ measures: { events: 0 } }] },
      });
      const mixed = await queryEventExploreFromD1(env, "site-a", q(0, 3 * H));
      expect(mixed).toMatchObject({
        source: "mixed",
        value: { rows: [{ measures: { events: 9 } }] },
      });
      const tail = await queryEventExploreFromD1(
        env,
        "site-a",
        q(2 * H, 3 * H),
      );
      expect(tail).toMatchObject({
        source: "raw",
        value: { rows: [{ measures: { events: 1 } }] },
      });
      for (const [start, reference, count, referenceCount] of [
        [0, 2 * H, 8, 1],
        [2 * H, 0, 1, 8],
      ] as const) {
        const compared = await queryEventExploreFromD1(env, "site-a", {
          ...q(start, start + H),
          time: createQueryTime(start, start + H, "UTC", 3 * H),
          comparison: {
            referenceTime: createQueryTime(
              reference,
              reference + H,
              "UTC",
              3 * H,
            ),
          },
        });
        expect(compared).toMatchObject({
          source: "mixed",
          value: {
            rows: [{ measures: { events: count } }],
            comparison: { rows: [{ measures: { events: referenceCount } }] },
          },
        });
      }
      db.exec(
        "UPDATE event_hourly_rollups SET event_count=999,count_complete=0 WHERE site_pk=1 AND event_name_id=2",
      );
      expect(
        await queryEventExploreFromD1(env, "site-a", q(0, H)),
      ).toMatchObject({
        source: "mixed",
        value: { rows: [{ measures: { events: 8 } }] },
      });
      db.exec(
        "UPDATE event_hourly_rollups SET count_complete=0 WHERE site_pk=1",
      );
      expect(
        await queryEventExploreFromD1(env, "site-a", q(0, H)),
      ).toMatchObject({
        source: "raw",
        value: { rows: [{ measures: { events: 8 } }] },
      });
      db.exec("INSERT INTO event_dirty_hours VALUES(1,0)");
      expect(
        await queryEventExploreFromD1(env, "site-a", q(0, H)),
      ).toMatchObject({
        source: "raw",
        value: { rows: [{ measures: { events: 8 } }] },
      });
      expect(
        await queryEventExploreFromD1(env, "site-a", q(100, 300)),
      ).toMatchObject({
        source: "raw",
        value: { rows: [{ measures: { events: 7 } }] },
      });
    } finally {
      db.close();
    }
  });

  it("checks the absolute deadline between current and reference reads", async () => {
    const { db, env } = fixture();
    try {
      const input = query({
        comparison: { referenceTime: createQueryTime(100, 200, "UTC", 400) },
      });
      let checks = 0;
      await expect(
        queryEventExploreFromD1(env, "site-a", input, undefined, {
          deadlineMs: 10,
          now: () => (++checks >= 4 ? 10 : 0),
        }),
      ).rejects.toThrow("deadline-exceeded");
      expect(checks).toBe(4);
    } finally {
      db.close();
    }
  });
  it("binds continuations to authorization, query clock and policy instead of only site", async () => {
    const { db, env } = fixture();
    try {
      const input = query({
        dimensions: [
          {
            id: "cat",
            field: { kind: "property", path: "/category", valueType: "string" },
          },
        ],
        page: { limit: 1 },
      });
      const first = await queryEventExploreFromD1(env, "site-a", input);
      const cursor = first.value.pagination.nextCursor;
      expect(cursor).toEqual(expect.any(String));
      for (const change of [
        { authorizationFingerprint: "another-principal" },
        { time: createQueryTime(100, 300, "UTC", 401) },
        { authorizationFingerprint: undefined },
        { sort: { id: "events", direction: "desc" } as const },
      ]) {
        await expect(
          queryEventExploreFromD1(env, "site-a", {
            ...input,
            ...change,
            page: { limit: 1, cursor },
          }),
        ).rejects.toThrow("invalid-cursor");
      }
      await expect(
        queryEventExploreFromD1(env, "site-a", {
          ...input,
          authorizationFingerprint: undefined,
        }),
      ).rejects.toThrow("invalid-input");
    } finally {
      db.close();
    }
  });

  it("keeps large SQLite integer sums as text and rejects overflow without falling back to REAL", async () => {
    const { db, env } = fixture();
    try {
      const amount = Number.MAX_SAFE_INTEGER;
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "big1",
        eventNameId: 2,
        occurredAt: 200,
        properties: { big: amount },
      });
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "big2",
        eventNameId: 2,
        occurredAt: 201,
        properties: { big: amount },
      });
      const input = query({
        measures: [
          {
            id: "total",
            operation: "sum",
            field: { kind: "property", path: "/big", valueType: "number" },
          },
        ],
      });
      expect(
        (await queryEventExploreFromD1(env, "site-a", input)).value.rows[0]
          ?.measures.total,
      ).toBe("18014398509481982");
      db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<1100)
        INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,properties_json,node_count,payload_bytes)
        SELECT 1,'big-'||n,2,202,'{"big":9007199254740991}',2,24 FROM seq`);
      await expect(
        queryEventExploreFromD1(env, "site-a", input),
      ).rejects.toMatchObject({
        domainError: {
          kind: "invalid-input",
          issues: [{ path: "measures", code: "numeric_integer_overflow" }],
        },
      });
    } finally {
      db.close();
    }
  });
  it("runs the registered canonical operation with the existing payload DSL and policy", async () => {
    const { db, env } = fixture();
    try {
      const runtime = createD1SiteQueryRuntime({ env, siteId: "site-a" });
      const input = query({
        filters: parseFilterDsl(
          'event.payload("/score") eq 2',
          analyticsFilterRegistry,
        ),
      });
      const result = await runtime.execute("explore", {
        ...input,
        source: "event",
      });
      expect(result).toMatchObject({
        ok: true,
        data: { rows: [{ measures: { events: 2 } }] },
        meta: { source: "raw" },
      });
      const forbidden = await runtime.execute("explore", {
        ...input,
        source: "event",
        context: siteQueryContext("site-a", "public-share"),
      });
      expect(forbidden).toMatchObject({
        ok: false,
        error: { kind: "capability-denied" },
      });
    } finally {
      db.close();
    }
  });

  it("allows a standalone Event to satisfy its own selector without sharing other standalone evidence", async () => {
    const { db, env } = fixture();
    try {
      db.exec(`
        UPDATE visits SET session_id='s2' WHERE site_pk=1 AND visit_id='v2';
        UPDATE events SET source='server' WHERE site_pk=1 AND event_id IN ('a','b');
      `);
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "standalone-browser",
        eventNameId: 2,
        occurredAt: 165,
        source: "browser",
      });
      // A server Event with the same ID on another site cannot qualify it.
      insertFixtureEvent(db, {
        sitePk: 2,
        eventId: "standalone-browser",
        eventNameId: 3,
        occurredAt: 165,
        source: "server",
      });
      const runtime = createD1SiteQueryRuntime({ env, siteId: "site-a" });
      const input = query({
        filters: parseFilterDsl(
          'EVENT { $.key eq "custom:score" AND $.source eq "server" } exists',
          analyticsFilterRegistry,
        ),
        measures: [
          { id: "events", operation: "count", entity: "event" },
          { id: "visits", operation: "count", entity: "visit" },
        ],
      });
      expect(
        await runtime.execute("explore", { ...input, source: "event" }),
      ).toMatchObject({
        ok: true,
        data: { rows: [{ measures: { events: 3, visits: 1 } }] },
        meta: { source: "raw" },
      });
    } finally {
      db.close();
    }
  });
  it("evaluates the advanced selector separately per period and preserves Boolean and numeric group values", async () => {
    const { db, env } = fixture();
    try {
      for (const [id, at, flag, score] of [
        ["current", 130, true, 7],
        ["ref", 330, false, 9],
      ] as const) {
        insertFixtureEvent(db, {
          sitePk: 1,
          eventId: id,
          eventNameId: 2,
          occurredAt: at,
          properties: { flag, score },
          source: "server",
        });
      }
      const runtime = createD1SiteQueryRuntime({ env, siteId: "site-a" });
      const result = await runtime.execute("explore", {
        ...query({
          filters: parseFilterDsl(
            'EVENT { $.key eq "custom:score" AND $.source eq "server" AND $.payload("/flag") exists } exists',
            analyticsFilterRegistry,
          ),
          dimensions: [
            {
              id: "flag",
              field: { kind: "property", valueType: "boolean", path: "/flag" },
            },
            {
              id: "score",
              field: { kind: "property", valueType: "number", path: "/score" },
            },
          ],
          comparison: { referenceTime: createQueryTime(300, 400, "UTC", 400) },
        }),
        source: "event",
      });
      expect(result).toMatchObject({
        ok: true,
        data: {
          rows: [
            {
              dimensions: {
                flag: { kind: "value", value: true },
                score: { kind: "value", value: 7 },
              },
              measures: { events: 1 },
            },
          ],
          comparison: {
            rows: [
              {
                dimensions: {
                  flag: { kind: "value", value: false },
                  score: { kind: "value", value: 9 },
                },
                measures: { events: 1 },
              },
            ],
          },
        },
      });
    } finally {
      db.close();
    }
  });

  it("never returns oversized or unsafe Event grouping values or infinite numeric sums", async () => {
    const { db, env } = fixture();
    try {
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "extreme-1",
        eventNameId: 2,
        occurredAt: 200,
        properties: {
          category: "汉".repeat(180),
          unsafe: 2 ** 53,
          amount: 1e308,
        },
      });
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "extreme-2",
        eventNameId: 2,
        occurredAt: 201,
        properties: { amount: 1e308 },
      });
      const property = <T extends "string" | "number">(
        path: string,
        valueType: T,
      ) => ({ kind: "property", path, valueType }) as const;
      const overflowRange = { time: createQueryTime(200, 202, "UTC", 400) };
      await expect(
        queryEventExploreFromD1(
          env,
          "site-a",
          query({
            ...overflowRange,
            dimensions: [
              { id: "category", field: property("/category", "string") },
            ],
          }),
        ),
      ).rejects.toMatchObject({ domainError: { kind: "query-cost-exceeded" } });
      await expect(
        queryEventExploreFromD1(
          env,
          "site-a",
          query({
            ...overflowRange,
            dimensions: [
              { id: "unsafe", field: property("/unsafe", "number") },
            ],
          }),
        ),
      ).rejects.toMatchObject({
        domainError: {
          kind: "invalid-input",
          issues: [{ path: "dimensions", code: "unsafe_integer_dimension" }],
        },
      });
      await expect(
        queryEventExploreFromD1(
          env,
          "site-a",
          query({
            ...overflowRange,
            measures: [
              {
                id: "amount",
                operation: "sum",
                field: property("/amount", "number"),
              },
            ],
          }),
        ),
      ).rejects.toMatchObject({
        domainError: {
          kind: "invalid-input",
          issues: [{ path: "measures", code: "non_finite_numeric_result" }],
        },
      });
    } finally {
      db.close();
    }
  });

  it("returns an empty raw total for a newly-created site without a storage identity", async () => {
    const { db, env } = fixture();
    try {
      await expect(
        queryEventExploreFromD1(
          env,
          "empty",
          query({
            context: siteQueryContext("empty", "private-dashboard"),
            eventTargets: undefined,
          }),
        ),
      ).resolves.toMatchObject({
        source: "raw",
        value: { rows: [{ measures: { events: 0 } }] },
      });
    } finally {
      db.close();
    }
  });
  it("reads reference periods independently and preserves half-open time buckets", async () => {
    const { db, env } = fixture();
    try {
      const result = await queryEventExploreFromD1(
        env,
        "site-a",
        query({
          time: createQueryTime(100, 200, "Asia/Tokyo", 400),
          dimensions: [
            { id: "bucket", field: { kind: "event", field: "occurredAt" } },
          ],
          interval: "day",
          comparison: {
            referenceTime: createQueryTime(200, 400, "Asia/Tokyo", 400),
          },
        }),
      );
      expect(result.value.rows[0]?.measures.events).toBe(4);
      expect(result.value.comparison?.rows[0]?.measures.events).toBe(1);
      expect(result.value.rows[0]?.dimensions.bucket).toMatchObject({
        kind: "value",
        value: expect.any(Number),
      });
    } finally {
      db.close();
    }
  });

  it("does not return partial group counts when the raw range exceeds the candidate budget", async () => {
    const { db, env } = fixture();
    try {
      db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<50001)
        INSERT INTO events(site_pk,event_id,event_name_id,occurred_at) SELECT 1,'budget-'||n,2,150 FROM seq`);
      await expect(
        queryEventExploreFromD1(env, "site-a", query()),
      ).rejects.toMatchObject({
        domainError: {
          kind: "query-cost-exceeded",
          exceeded: { resource: "events", limit: 50_000, actual: 50_008 },
        },
      });
    } finally {
      db.close();
    }
  });

  it("counts and reads only the chosen events, unless the filter needs the others", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env } = fixture(trace);
    try {
      db.exec(`INSERT INTO event_names(id,site_pk,name) VALUES (4,1,'noise'),(5,1,'@purchase!');
        WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<50000)
        INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,visit_id) SELECT 1,'noise-'||n,4,150,'v1' FROM seq`);
      const runtime = createD1SiteQueryRuntime({ env, siteId: "site-a" });
      const run = (
        dsl?: string,
        scopePreference: EventExploreQuery["scopePreference"] = "auto",
        overrides: Partial<EventExploreQuery> = {},
      ) =>
        runtime.execute("explore", {
          ...query({
            ...(dsl
              ? { filters: parseFilterDsl(dsl, analyticsFilterRegistry) }
              : {}),
            scopePreference,
            ...overrides,
          }),
          source: "event",
        });
      const counted = (events: number) => ({
        ok: true,
        data: { rows: [{ measures: { events } }] },
      });
      expect(await run()).toMatchObject(counted(4));
      expect(trace.preparedSql).toHaveLength(2);
      for (const sql of trace.preparedSql)
        expect(
          db
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...(trace.bindings[trace.preparedSql.indexOf(sql)] as never[]))
            .map((step) => step.detail),
        ).toContainEqual(expect.stringMatching(/event_name_id=\?/));
      expect(await run('page.path eq "/home"')).toMatchObject(counted(2));
      expect(
        await run(undefined, "auto", {
          eventTargets: ["@purchase", { system: true, name: "@purchase" }],
        }),
      ).toMatchObject(counted(3));
      // The other events tell whether the session or visitor qualifies.
      for (const scope of ["session", "visitor"] as const)
        expect(await run('event.name eq "noise"', scope)).toMatchObject({
          ok: false,
          error: {
            exceeded: { resource: "events", limit: 30_000, actual: 50_007 },
          },
        });
      expect(await run('event.name eq "noise"')).toMatchObject({
        ok: true,
        data: { rows: [{ measures: { events: 0 } }] },
      });
      // The first page of a session takes all its visits, even for one event.
      db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<30000)
        INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,last_activity_at,status) SELECT 1,'site-a','more-'||n,'more','more','/',150,150,'complete' FROM seq`);
      expect(await run('session.entryPath eq "/home"')).toMatchObject({
        ok: false,
        error: { exceeded: { resource: "visits", limit: 30_000 } },
      });
      expect(await run('page.path eq "/home"')).toMatchObject(counted(2));
      // Each sample goes to the Worker.
      expect(
        await run(undefined, "auto", {
          eventTargets: ["noise"],
          measures: [],
          statistics: [
            {
              id: "median",
              operation: "median",
              field: { kind: "property", path: "/score", valueType: "number" },
            },
          ],
        }),
      ).toMatchObject({
        ok: false,
        error: { exceeded: { resource: "samples", limit: 20_000 } },
      });
    } finally {
      db.close();
    }
  });

  it("names a start that fits, and keeps a lower limit for filters that relate activities", async () => {
    const { db, env } = fixture();
    try {
      const second = 1_000;
      const end = 60_000 * second;
      db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<59999)
        INSERT INTO events(site_pk,event_id,event_name_id,occurred_at) SELECT 1,'each-second-'||n,2,n*${second} FROM seq`);
      const runtime = createD1SiteQueryRuntime({ env, siteId: "site-a" });
      const run = (start: number, dsl?: string) =>
        runtime.execute("explore", {
          ...query({
            eventTargets: undefined,
            dimensions: [{ id: "key", field: { kind: "event", field: "key" } }],
            ...(dsl
              ? {
                  filters: parseFilterDsl(dsl, analyticsFilterRegistry),
                  scopePreference: "session",
                }
              : {}),
            time: createQueryTime(start, end, "UTC", end),
          }),
          source: "event",
        });
      // The newest 50,000 start at second 10,000, and minute 167 follows it.
      const fitsFromMs = 167 * 60 * second;
      expect(await run(second)).toMatchObject({
        ok: false,
        error: {
          kind: "query-cost-exceeded",
          exceeded: {
            resource: "events",
            limit: 50_000,
            actual: 59_999,
            fitsFromMs,
          },
        },
      });
      expect(await run(fitsFromMs)).toMatchObject({
        ok: true,
        data: { rows: [{ measures: { events: 49_980 } }] },
      });
      expect(await run(fitsFromMs - 60 * second)).toMatchObject({
        ok: false,
        error: { exceeded: { actual: 50_040 } },
      });

      // Another start is named only if the properties fit from there on.
      db.exec("UPDATE events SET node_count=11");
      const properties = await runtime.execute("explore", {
        ...query({
          eventTargets: undefined,
          measures: [
            {
              id: "scores",
              operation: "count_present",
              field: { kind: "property", path: "/score", valueType: "number" },
            },
          ],
          time: createQueryTime(second, end, "UTC", end),
        }),
        source: "event",
      });
      expect(properties).toMatchObject({
        ok: false,
        error: { exceeded: { resource: "events", actual: 59_999 } },
      });
      expect(properties).not.toHaveProperty("error.exceeded.fitsFromMs");

      const late = end - 25_000 * second;
      // Without a plan, the statement reads every event and keeps the chosen.
      expect(
        await queryEventExploreFromD1(
          env,
          "site-a",
          query({
            eventTargets: ["purchase"],
            measures: [],
            statistics: [
              {
                id: "median",
                operation: "median",
                field: {
                  kind: "property",
                  path: "/score",
                  valueType: "number",
                },
              },
            ],
            time: createQueryTime(late, end, "UTC", end),
          }),
        ),
      ).toHaveProperty("value");

      expect(await run(late, 'event.name eq "score"')).toMatchObject({
        ok: true,
      });
      expect(
        await run(end - 31_000 * second, 'event.name eq "score"'),
      ).toMatchObject({
        ok: false,
        error: { exceeded: { resource: "events", limit: 30_000 } },
      });
      expect(
        await run(late, 'count(EVENT { $.name eq "score" }) gte 2'),
      ).toMatchObject({
        ok: false,
        error: { exceeded: { resource: "events", limit: 20_000 } },
      });
    } finally {
      db.close();
    }
  });

  it("names the comparison period when that is the one to shorten", async () => {
    const { db, env } = fixture();
    try {
      const day = 86_400_000;
      expect(
        await createD1SiteQueryRuntime({ env, siteId: "site-a" }).execute(
          "explore",
          {
            ...query({
              time: createQueryTime(99 * day, 100 * day, "UTC", 100 * day),
              comparison: {
                referenceTime: createQueryTime(day, 92 * day, "UTC", 100 * day),
              },
            }),
            source: "event",
          },
        ),
      ).toMatchObject({
        ok: false,
        error: {
          exceeded: { resource: "days", actual: 91, reference: true },
        },
      });
    } finally {
      db.close();
    }
  });

  it("keeps event and visit grain separate, uses exact distinct and numeric aggregation, excludes foreign and end-boundary events", async () => {
    const { db, env } = fixture();
    try {
      const result = await queryEventExploreFromD1(
        env,
        "site-a",
        query({
          measures: [
            { id: "events", operation: "count", entity: "event" },
            { id: "visits", operation: "count", entity: "visit" },
            { id: "sessions", operation: "count", entity: "session" },
            {
              id: "sum",
              operation: "sum",
              field: { kind: "property", path: "/score", valueType: "number" },
            },
            {
              id: "distinct",
              operation: "count_distinct",
              field: { kind: "property", path: "/score", valueType: "number" },
            },
          ],
        }),
      );
      expect(result.source).toBe("raw");
      expect(result.value.rows[0]?.measures).toEqual({
        events: 4,
        visits: 2,
        sessions: 1,
        sum: "12",
        distinct: 3,
      });
      const visit = await queryEventExploreFromD1(
        env,
        "site-a",
        query({
          grain: "visit",
          dimensions: [
            { id: "page", field: { kind: "visit", field: "pathname" } },
          ],
          measures: [{ id: "visits", operation: "count", entity: "visit" }],
        }),
      );
      expect(visit.value.rows.map((r) => r.measures.visits)).toEqual([1, 1]);
    } finally {
      db.close();
    }
  });
  it("distinguishes null from missing and binds signed cursors to the query", async () => {
    const { db, env } = fixture();
    try {
      const input = query({
        dimensions: [
          {
            id: "category",
            field: { kind: "property", path: "/category", valueType: "string" },
          },
        ],
        page: { limit: 1 },
      });
      const first = await queryEventExploreFromD1(env, "site-a", input);
      expect(first.value.pagination.hasMore).toBe(true);
      const all = await queryEventExploreFromD1(env, "site-a", {
        ...input,
        page: { limit: 10 },
      });
      expect(all.value.rows.map((r) => r.dimensions.category)).toEqual(
        expect.arrayContaining([
          { kind: "null" },
          { kind: "missing" },
          { kind: "value", value: "x" },
        ]),
      );
      const second = await queryEventExploreFromD1(env, "site-a", {
        ...input,
        page: { limit: 1, cursor: first.value.pagination.nextCursor },
      });
      expect(second.value.rows[0]?.key).not.toBe(first.value.rows[0]?.key);
      await expect(
        queryEventExploreFromD1(env, "site-a", {
          ...input,
          eventTargets: ["@purchase"],
          page: { limit: 1, cursor: first.value.pagination.nextCursor },
        }),
      ).rejects.toThrow("invalid-cursor");
    } finally {
      db.close();
    }
  });
  it("separates ordinary and trusted system identities and retains currency minor units", async () => {
    const { db, env } = fixture();
    try {
      const selected = query({
        eventTargets: [{ system: true, name: "@purchase" }],
        dimensions: [
          {
            id: "currency",
            field: { kind: "property", path: "/currency", valueType: "string" },
          },
        ],
        measures: [
          {
            id: "amount",
            operation: "sum",
            field: {
              kind: "property",
              path: "/amountMinor",
              valueType: "number",
            },
          },
        ],
      });
      const trusted = await queryEventExploreFromD1(env, "site-a", selected);
      expect(trusted.value.rows.map((r) => r.measures.amount)).toEqual([
        "19900",
        "500",
      ]);
      expect(trusted.value.columns[1]?.unit).toBe("minor-unit");
      await expect(
        queryEventExploreFromD1(env, "site-a", { ...selected, dimensions: [] }),
      ).rejects.toThrow("invalid-input");
      const identities = await queryEventExploreFromD1(
        env,
        "site-a",
        query({
          eventTargets: ["@purchase", { system: true, name: "@purchase" }],
          dimensions: [{ id: "key", field: { kind: "event", field: "key" } }],
        }),
      );
      expect(identities.value.rows.map((r) => r.dimensions.key)).toEqual([
        { kind: "value", value: "custom:@purchase" },
        { kind: "value", value: "system:@purchase" },
      ]);
    } finally {
      db.close();
    }
  });
  it("fails closed for arrays, unauthorized payload fields and out-of-budget ranges", async () => {
    const { db, env } = fixture();
    try {
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "array",
        eventNameId: 2,
        occurredAt: 220,
        properties: { score: [1, 2] },
      });
      const input = query({
        dimensions: [
          {
            id: "score",
            field: { kind: "property", path: "/score", valueType: "number" },
          },
        ],
      });
      await expect(
        queryEventExploreFromD1(env, "site-a", input),
      ).rejects.toThrow("invalid-input");
      await expect(
        queryEventExploreFromD1(env, "site-a", {
          ...input,
          context: siteQueryContext("site-a", "public-share"),
        }),
      ).rejects.toThrow("capability-denied");
      await expect(
        queryEventExploreFromD1(
          env,
          "site-a",
          query({
            time: createQueryTime(
              100,
              100 + 91 * 86400000,
              "UTC",
              100 + 91 * 86400000,
            ),
          }),
        ),
      ).rejects.toThrow("query-cost-exceeded");
    } finally {
      db.close();
    }
  });
});

describe("P2 Visit Explore SQLite oracle", () => {
  function visit(
    overrides: Partial<VisitExploreQuery> = {},
  ): VisitExploreQuery {
    return {
      source: "visit",
      context: siteQueryContext("site-a", "private-dashboard"),
      authorizationFingerprint: "fixture-principal",
      time: createQueryTime(100, 300, "UTC", 400),
      filters: EMPTY_FILTER_DOCUMENT,
      grain: "visit",
      measures: [
        { id: "n", operation: "metric", metric: "views" },
        { id: "s", operation: "metric", metric: "sessions" },
        { id: "b", operation: "metric", metric: "bounces" },
        { id: "duration", operation: "metric", metric: "avgDurationMs" },
      ],
      ...overrides,
    };
  }
  it("never returns a truncated current or reference population as a complete grouped comparison", async () => {
    const { db, env } = fixture();
    try {
      const populated = createQueryTime(100, 300, "UTC", 600);
      const empty = createQueryTime(400, 600, "UTC", 600);
      for (const [current, reference, currentCount, referenceCount] of [
        [populated, empty, 1, 0],
        [empty, populated, 0, 1],
      ] as const) {
        const runEvent = (limit: number) =>
          queryEventExploreFromD1(
            env,
            "site-a",
            query({
              time: current,
              comparison: { referenceTime: reference },
              dimensions: [
                {
                  id: "category",
                  field: {
                    kind: "property",
                    path: "/category",
                    valueType: "string",
                  },
                },
              ],
              page: { limit },
            }),
          );
        const runVisit = (limit: number) =>
          queryVisitExploreFromD1(
            env,
            "site-a",
            visit({
              time: current,
              comparison: { referenceTime: reference },
              dimensions: [
                { id: "path", field: { kind: "visit", field: "pathname" } },
              ],
              page: { limit },
            }),
            {},
          );
        const exceeded = { domainError: { kind: "query-cost-exceeded" } };
        await expect(runEvent(2)).rejects.toMatchObject(exceeded);
        await expect(runVisit(1)).rejects.toMatchObject(exceeded);

        const event = (await runEvent(3)).value;
        expect(event.rows).toHaveLength(3 * currentCount);
        expect(event.comparison?.rows).toHaveLength(3 * referenceCount);
        const eventCounts = [...event.rows, ...(event.comparison?.rows ?? [])]
          .map((row) => row.measures.events)
          .sort();
        expect(eventCounts).toEqual([1, 1, 2]);
        expect(event.pagination.nextCursor).toBeNull();

        const visits = (await runVisit(2)).value;
        expect(visits.rows).toHaveLength(2 * currentCount);
        expect(visits.comparison?.rows).toHaveLength(2 * referenceCount);
        const paths = [...visits.rows, ...(visits.comparison?.rows ?? [])].map(
          (row) => [row.dimensions.path, row.measures.n],
        );
        expect(paths).toEqual(
          expect.arrayContaining([
            [{ kind: "value", value: "/home" }, 1],
            [{ kind: "value", value: "/other" }, 1],
          ]),
        );
        expect(visits.pagination.nextCursor).toBeNull();
      }
    } finally {
      db.close();
    }
  });

  it("rejects an authentic continuation whose anchor no longer exists instead of replaying the first page", async () => {
    const { db, env } = fixture();
    try {
      const readEvents = (cursor?: string | null) =>
        queryEventExploreFromD1(
          env,
          "site-a",
          query({
            dimensions: [
              {
                id: "category",
                field: {
                  kind: "property",
                  path: "/category",
                  valueType: "string",
                },
              },
            ],
            page: { limit: 1, cursor },
          }),
        );
      const readVisits = (cursor?: string | null) =>
        queryVisitExploreFromD1(
          env,
          "site-a",
          visit({
            dimensions: [
              { id: "path", field: { kind: "visit", field: "pathname" } },
            ],
            page: { limit: 1, cursor },
          }),
          {},
        );
      const eventCursor = (await readEvents()).value.pagination.nextCursor;
      const visitCursor = (await readVisits()).value.pagination.nextCursor;
      expect(eventCursor).toEqual(expect.any(String));
      expect(visitCursor).toEqual(expect.any(String));

      db.exec(`UPDATE events SET occurred_at=301 WHERE site_pk=1 AND occurred_at>=100 AND occurred_at<300;
        UPDATE visits SET started_at=301 WHERE site_pk=1 AND started_at>=100 AND started_at<300`);
      expect((await readEvents()).value.rows).toEqual([]);
      expect((await readVisits()).value.rows).toEqual([]);
      await expect(readEvents(eventCursor)).rejects.toMatchObject({
        cursorKind: "event-explore",
      });
      await expect(readVisits(visitCursor)).rejects.toMatchObject({
        cursorKind: "visit-explore",
      });
    } finally {
      db.close();
    }
  });

  it("aggregates true Visit rows by multiple dimensions, without manufacturing a bounce", async () => {
    const { db, env } = fixture();
    try {
      db.exec(`
        UPDATE visits SET browser='Chrome', duration_ms=1500 WHERE site_pk=1 AND visit_id='v1';
        UPDATE visits SET browser='Firefox', duration_ms=500 WHERE site_pk=1 AND visit_id='v2';
        INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at,browser,duration_ms)
        VALUES(1,'site-a','none','s2','u2','/home',200,'Chrome',NULL),
              (1,'site-a','different','s3','u2','/home',210,'Firefox',0),
              (2,'site-b','v1','s1','u1','/home',120,'Chrome',999),
              (1,'site-a','edge','s9','u9','/home',300,'Chrome',900);
      `);
      const runtime = createD1SiteQueryRuntime({ env, siteId: "site-a" });
      const current = visit({
        filters: parseFilterDsl(
          'page.path eq "/home"',
          analyticsFilterRegistry,
        ),
        scopePreference: "event",
        dimensions: [
          { id: "path", field: { kind: "visit", field: "pathname" } },
          { id: "browser", field: { kind: "visit", field: "browser" } },
        ],
        sort: { id: "browser", direction: "asc" },
      });
      const result = await runtime.execute("explore", current);
      expect(result).toMatchObject({
        ok: true,
        meta: { source: "raw" },
        data: {
          source: "visit",
          rows: [
            {
              dimensions: { browser: { kind: "value", value: "Chrome" } },
              measures: { n: 2, s: 2, b: 1, duration: 750 },
            },
            {
              dimensions: { browser: { kind: "value", value: "Firefox" } },
              measures: { n: 1, s: 1, b: 1, duration: 0 },
            },
          ],
        },
      });
      const plain = await runtime.execute("explore", visit());
      expect(plain).toMatchObject({
        ok: true,
        data: { rows: [{ measures: { n: 4, s: 3, b: 2, duration: 667 } }] },
      });
      const event = await runtime.execute("explore", {
        ...query({
          grain: "visit",
          measures: [{ id: "n", operation: "count", entity: "visit" }],
        }),
        source: "event",
      });
      expect(event).toMatchObject({
        ok: true,
        data: { source: "event", rows: [{ measures: { n: 2 } }] },
      });
      const first = await runtime.execute("explore", {
        ...current,
        page: { limit: 1, cursor: null },
      });
      expect(first.ok).toBe(true);
      if (!first.ok) throw Error("Expected successful first page");
      const cursor = first.data.pagination.nextCursor;
      expect(cursor).toEqual(expect.any(String));
      const second = await runtime.execute("explore", {
        ...current,
        page: { limit: 1, cursor },
      });
      expect(second).toMatchObject({
        ok: true,
        data: {
          pagination: { hasMore: false },
          rows: [{ measures: { n: 1 } }],
        },
      });
      expect(
        await runtime.execute("explore", {
          ...current,
          authorizationFingerprint: "other",
          page: { limit: 1, cursor },
        }),
      ).toMatchObject({ ok: false, error: { kind: "invalid-cursor" } });
    } finally {
      db.close();
    }
  });

  it("agrees with raw SQL for Session versus Visitor behavioral conversion without borrowing standalone or other-site facts", async () => {
    const { db, env } = fixture();
    try {
      db.exec(`UPDATE visits SET session_id='s2' WHERE site_pk=1 AND visit_id='v2';
        INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,pathname,started_at) VALUES
        (1,'site-a','cart','s2','u1','/cart',170),
        (1,'site-a','orphan-home','s3','u3','/home',175),
        (2,'site-b','foreign-v1','s1','u1','/home',100);
        UPDATE events SET visit_id='foreign-v1' WHERE site_pk=2 AND event_id='foreign'`);
      const rt = createD1SiteQueryRuntime({ env, siteId: "site-a" });
      const expression =
        'time gte @range.start AND time lt @range.end AND PAGE { $.path eq "/home" } exists AND EVENT { $.key eq "custom:score" } exists';
      const shared = {
        time: createQueryTime(100, 300, "UTC", 600),
        comparison: { referenceTime: createQueryTime(400, 600, "UTC", 600) },
      };
      for (const [scope, group, expected] of [
        ["session", "session_id", [1, 1, 2]],
        ["visitor", "visitor_id", [3, 2, 3]],
      ] as const) {
        // No provider CTE, filter compiler or fixture-derived expectation:
        // raw tables and independently selected site-local evidence.
        const actual = db
          .prepare(
            `
          WITH p AS (
            SELECT * FROM visits WHERE site_pk=1 AND started_at>=100 AND started_at<300
          ), e AS (
            SELECT p.${group} AS identity, e.event_id
            FROM events e JOIN p ON p.site_pk=e.site_pk AND p.visit_id=e.visit_id
            JOIN event_names n ON n.site_pk=e.site_pk AND n.id=e.event_name_id
            WHERE n.name='score' AND e.occurred_at>=100 AND e.occurred_at<300
          ), qualified AS (
            SELECT ${group} FROM p WHERE pathname='/home'
            INTERSECT SELECT identity FROM e
          )
          SELECT count(*) views, count(DISTINCT session_id) sessions,
            (SELECT count(*) FROM e WHERE identity IN qualified) events
          FROM p WHERE ${group} IN qualified`,
          )
          .get()!;
        expect([actual.views, actual.sessions, actual.events]).toEqual(
          expected,
        );
        const options = {
          ...shared,
          filters: parseFilterDsl(expression, analyticsFilterRegistry),
          scopePreference: scope,
        };
        const visits = await rt.execute(
          "explore",
          visit({
            ...options,
            measures: [
              { id: "views", operation: "metric", metric: "views" },
              { id: "sessions", operation: "metric", metric: "sessions" },
              {
                id: "perSession",
                operation: "metric",
                metric: "viewsPerSession",
              },
            ],
          }),
        );
        expect(visits).toMatchObject({
          ok: true,
          data: {
            rows: [
              {
                measures: {
                  views: actual.views,
                  sessions: actual.sessions,
                  perSession: expected[0] / expected[1],
                },
              },
            ],
            comparison: {
              rows: [{ measures: { views: 0, sessions: 0, perSession: null } }],
            },
          },
        });
        const events = await rt.execute("explore", {
          ...query(options),
          source: "event",
        });
        expect(events).toMatchObject({
          ok: true,
          data: {
            rows: [{ measures: { events: actual.events } }],
            comparison: { rows: [{ measures: { events: 0 } }] },
          },
        });
      }
    } finally {
      db.close();
    }
  });

  it("buckets Visit groups after evaluating advanced Event evidence independently on each comparison window", async () => {
    const { db, env } = fixture();
    try {
      const hour = 3_600_000;
      db.exec(`
        INSERT INTO visits(site_pk,site_id,visit_id,session_id,visitor_id,started_at)
        VALUES(1,'site-a','reference','s-ref','u-ref',${hour + 15});
        UPDATE events SET source='server' WHERE site_pk=1 AND event_id='a';
      `);
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "ref-score",
        eventNameId: 2,
        occurredAt: hour + 20,
        visitId: "reference",
        source: "server",
      });
      const runtime = createD1SiteQueryRuntime({ env, siteId: "site-a" });
      const result = await runtime.execute(
        "explore",
        visit({
          time: createQueryTime(0, hour, "UTC", hour * 2),
          comparison: {
            referenceTime: createQueryTime(hour, hour * 2, "UTC", hour * 2),
          },
          filters: parseFilterDsl(
            'EVENT { $.key eq "custom:score" AND $.source eq "server" } exists',
            analyticsFilterRegistry,
          ),
          interval: "hour",
          dimensions: [
            { id: "bucket", field: { kind: "visit", field: "visitedAt" } },
          ],
          measures: [{ id: "pv", operation: "metric", metric: "views" }],
        }),
      );
      expect(result).toMatchObject({
        ok: true,
        data: {
          rows: [
            {
              dimensions: { bucket: { kind: "value", value: 0 } },
              measures: { pv: 2 },
            },
          ],
          comparison: {
            rows: [
              {
                dimensions: { bucket: { kind: "value", value: hour } },
                measures: { pv: 1 },
              },
            ],
          },
        },
      });
    } finally {
      db.close();
    }
  });

  it("rejects inappropriate authority, unsupported measures and unbound continuations before returning Visit rows", async () => {
    const { db, env } = fixture();
    try {
      const direct = (input: VisitExploreQuery) =>
        queryVisitExploreFromD1(env, "site-a", input, {});
      await expect(
        direct(
          visit({
            context: siteQueryContext("site-b", "private-dashboard"),
          }),
        ),
      ).rejects.toMatchObject({
        domainError: { kind: "capability-denied", capability: "explore" },
      });
      await expect(direct(visit({ measures: [] }))).rejects.toMatchObject({
        domainError: {
          kind: "invalid-input",
          issues: [{ path: "measures", code: "invalid_visit_query" }],
        },
      });
      const input = visit({
        dimensions: [
          { id: "path", field: { kind: "visit", field: "pathname" } },
        ],
        authorizationFingerprint: undefined,
        page: { limit: 1, cursor: null },
      });
      await expect(direct(input)).rejects.toMatchObject({
        domainError: {
          kind: "invalid-input",
          issues: [
            { path: "page", code: "authorization_fingerprint_required" },
          ],
        },
      });
      await expect(
        direct({ ...input, page: { limit: 1, cursor: "unbound" } }),
      ).rejects.toMatchObject({ cursorKind: "visit-explore" });
    } finally {
      db.close();
    }
  });

  it("fails closed for non-temporal comparison operand dependencies in the Visit proof", () => {
    const filters = parseFilterDsl("count(PAGE) eq 1", analyticsFilterRegistry);
    const plan = createScopedFilterPlan("explore", filters, "event")!;
    if (filters.root?.kind !== "condition")
      throw new Error("Expected a condition");
    const eventCount = {
      kind: "reducer",
      reducer: "count",
      input: { kind: "entity-root", entity: "event" },
    };
    expect(visitReportCanOmitEvents({ filters, plan })).toBe(true);
    const temporalFilters = attachScopedFilterMetadata(filters, {
      requestedScope: "event",
      resolvedScope: "event",
      time: {
        ...createQueryTime(100, 300, "UTC", 400),
        filterRange: { startMs: 120 },
      },
      plan,
      siteIds: ["site-a"],
    });
    expect(visitReportCanOmitEvents({ filters: temporalFilters, plan })).toBe(
      false,
    );
    // The canonical public DSL forbids those operands today, but the planner
    // must not infer independence from the left side if the grammar evolves.
    for (const value of [eventCount, [0, eventCount], { kind: "future" }]) {
      expect(
        visitReportCanOmitEvents({
          plan,
          filters: {
            ...filters,
            root: {
              ...filters.root,
              value: value as unknown as FilterConditionValue,
            },
          },
        }),
      ).toBe(false);
    }
  });

  it("does not read or charge Event evidence for Visit-only filters", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env } = fixture(trace);
    try {
      db.exec(`WITH RECURSIVE seq(n) AS (
          SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<50001
        )
        INSERT INTO events(site_pk,event_id,event_name_id,occurred_at)
        SELECT 1,'irrelevant-'||n,2,150 FROM seq;
        UPDATE events SET node_count=200001,payload_bytes=9000000 WHERE event_id='a';
      `);
      const runtime = createD1SiteQueryRuntime({ env, siteId: "site-a" });
      const runVisit = (
        dsl: string,
        scopePreference: VisitExploreQuery["scopePreference"] = "auto",
      ) =>
        runtime.execute(
          "explore",
          visit({
            filters: parseFilterDsl(dsl, analyticsFilterRegistry),
            scopePreference,
          }),
        );
      for (const [dsl, n] of [
        ['page.path eq "/home"', 1],
        ["time(first(PAGE)) between [@range.start, @range.end]", 2],
        ['NOT (page.path eq "/other")', 1],
        ['count(PAGE { $.path eq "/home" }) eq 1', 2],
        [
          'count(window(PAGE { $.path eq "/home" }, @range.start, [-50ms, 25ms])) eq 1',
          2,
        ],
      ] as const) {
        trace.preparedSql.length = 0;
        expect(await runVisit(dsl), dsl).toMatchObject({
          ok: true,
          data: { rows: [{ measures: { n } }] },
        });
        expect(
          trace.preparedSql.some((sql) =>
            /\b(?:FROM|JOIN)\s+events\b/i.test(sql),
          ),
          dsl,
        ).toBe(false);
      }

      for (const [dsl, scope] of [
        ['event.source eq "browser"', "auto"],
        [
          'NOT (count(EVENT { $.key eq "custom:score" AND $.payload("/score") gt 1 }) gte 1)',
          "auto",
        ],
        ["count(EVENT -> source) gte 1", "auto"],
        // The session universe and adjacency can depend on Events even
        // without an explicit Event root.
        ["adjacent(sequence([PAGE, PAGE])) exists", "session"],
      ] as const) {
        trace.preparedSql.length = 0;
        expect(await runVisit(dsl, scope), dsl).toMatchObject({
          ok: false,
          error: { kind: "query-cost-exceeded" },
        });
        expect(
          trace.preparedSql.some((sql) => /\bFROM\s+events\b/i.test(sql)),
          dsl,
        ).toBe(true);
      }
      await expect(
        queryEventExploreFromD1(env, "site-a", query()),
      ).rejects.toThrow("query-cost-exceeded");
    } finally {
      db.close();
    }
  });

  it("rejects Visit group-size, event-evidence, bucket and unsafe-duration budgets instead of returning partial results", async () => {
    const { db, env } = fixture();
    try {
      const runtime = createD1SiteQueryRuntime({ env, siteId: "site-a" });
      const execute = (input: Partial<VisitExploreQuery>) =>
        runtime.execute("explore", visit(input));
      const hour = 3_600_000;
      const expensive = { ok: false, error: { kind: "query-cost-exceeded" } };
      expect(
        await execute({
          interval: "hour",
          time: createQueryTime(0, hour * 1001, "UTC", hour * 1001),
          dimensions: [
            { id: "bucket", field: { kind: "visit", field: "visitedAt" } },
          ],
        }),
      ).toMatchObject(expensive);
      db.prepare(
        "UPDATE visits SET pathname=? WHERE site_pk=1 AND visit_id='v2'",
      ).run("汉".repeat(180));
      expect(
        await execute({
          dimensions: [
            { id: "path", field: { kind: "visit", field: "pathname" } },
          ],
        }),
      ).toMatchObject(expensive);
      db.exec(
        "UPDATE events SET node_count=200001 WHERE site_pk=1 AND event_id='a'",
      );
      expect(
        await execute({
          filters: parseFilterDsl(
            'EVENT { $.payload("/score") gt 1 } exists',
            analyticsFilterRegistry,
          ),
        }),
      ).toMatchObject(expensive);
      db.exec("UPDATE visits SET duration_ms=9007199254740991 WHERE site_pk=1");
      expect(await execute({})).toMatchObject({
        ok: false,
        error: {
          kind: "invalid-input",
          issues: [{ path: "measures", code: "unsafe_measure_value" }],
        },
      });
    } finally {
      db.close();
    }
  });
  it("compares complete groups, counts numeric observations and rejects unauthorised projections", async () => {
    const { db, env } = fixture();
    try {
      db.exec(
        "UPDATE visits SET duration_ms=200 WHERE site_pk=1 AND visit_id='v1'; UPDATE visits SET duration_ms=-1 WHERE site_pk=1 AND visit_id='v2'",
      );
      const runtime = createD1SiteQueryRuntime({ env, siteId: "site-a" });
      const current = visit({
        measures: [
          {
            id: "avg",
            operation: "avg",
            field: { kind: "visit", field: "durationMs" },
          },
          {
            id: "sum",
            operation: "sum",
            field: { kind: "visit", field: "durationMs" },
          },
          {
            id: "paths",
            operation: "count_distinct",
            field: { kind: "visit", field: "pathname" },
          },
          { id: "dv", operation: "metric", metric: "durationViews" },
        ],
        comparison: { referenceTime: createQueryTime(250, 300, "UTC", 400) },
      });
      expect(await runtime.execute("explore", current)).toMatchObject({
        ok: true,
        data: {
          rows: [{ measures: { avg: 200, sum: 200, paths: 2, dv: 1 } }],
          comparison: {
            rows: [{ measures: { avg: null, sum: null, paths: 0, dv: 0 } }],
          },
        },
      });
      const ctx = current.context;
      expect(
        await runtime.execute("explore", {
          ...current,
          context: {
            ...ctx,
            policy: { ...ctx.policy, allowedFilters: new Set(["page.path"]) },
          },
        }),
      ).toMatchObject({ ok: false, error: { kind: "capability-denied" } });
      expect(
        await runtime.execute("explore", {
          ...current,
          time: createQueryTime(0, 91 * 86_400_000, "UTC", 400),
        }),
      ).toMatchObject({ ok: false, error: { kind: "query-cost-exceeded" } });
      expect(
        await runtime.execute("explore", current, {
          deadlineMs: 10,
          now: () => 10,
        }),
      ).toMatchObject({ ok: false, error: { kind: "deadline-exceeded" } });
    } finally {
      db.close();
    }
  });
});

describe("P2 source-discriminated Explore params", () => {
  it("validates tagged event targets and inherited transport fields without weakening strictness", () => {
    const dto = ExploreEventParamsSchema.safeExtend({
      transportField: z.string(),
    });
    const request = {
      transportField: "not a provider input",
      source: "event",
      eventTargets: ["system:@purchase"],
      dimensions: [
        {
          id: "currency",
          field: { kind: "property", path: "/currency", valueType: "string" },
        },
      ],
      measures: [
        {
          id: "amount",
          operation: "sum",
          field: {
            kind: "property",
            path: "/amountMinor",
            valueType: "number",
          },
        },
      ],
    };
    expect(dto.safeParse(request).success).toBe(true);
    expect(dto.safeParse({ ...request, dimensions: [] }).success).toBe(false);
    expect(
      dto.safeParse({ ...request, eventTargets: ["system:@unknown"] }).success,
    ).toBe(false);
    expect(dto.safeParse({ ...request, hidden: "x" }).success).toBe(false);
  });
});

describe("P3 Explore statistics in the real SQLite providers", () => {
  const field = (path: string) =>
    ({ kind: "property", path, valueType: "number" }) as const;
  const duration = { kind: "visit", field: "durationMs" } as const;

  it("computes Type-7 quantiles, stable time ties, weighted average, and independently compares periods", async () => {
    const { db, env } = fixture();
    try {
      db.exec(
        "INSERT INTO event_names(id,site_pk,name) VALUES (4,1,'quantile')",
      );
      for (const [id, at, score, weight] of [
        ["z", 120, 4, 1],
        ["a", 120, -2, 1],
        ["m", 130, 0, 0],
        ["b", 140, 2, 3],
        ["c", 150, 4, 2],
        ["reference", 90, 30, 1],
      ] as const) {
        insertFixtureEvent(db, {
          sitePk: 1,
          eventId: "quantile-" + id,
          eventNameId: 4,
          occurredAt: at,
          properties: { score, weight },
        });
      }
      const values = await queryEventExploreFromD1(
        env,
        "site-a",
        query({
          eventTargets: ["quantile"],
          measures: [],
          statistics: [
            { id: "first", operation: "first", field: field("/score") },
            { id: "last", operation: "last", field: field("/score") },
            { id: "median", operation: "median", field: field("/score") },
            {
              id: "weighted",
              operation: "weighted_avg",
              field: field("/score"),
              weight: field("/weight"),
            },
            {
              id: "variance",
              operation: "variance_sample",
              field: field("/score"),
            },
          ],
          comparison: { referenceTime: createQueryTime(80, 100, "UTC", 400) },
        }),
      );
      expect(values.source).toBe("raw");
      expect(values.value.rows[0]?.measures).toMatchObject({
        first: "-2",
        last: "4",
        median: "2",
      });
      expect(Number(values.value.rows[0]?.measures.weighted)).toBeCloseTo(
        16 / 7,
      );
      expect(Number(values.value.rows[0]?.measures.variance)).toBeCloseTo(6.8);
      expect(values.value.columns.map((c) => c.statistic)).toEqual([
        "first",
        "last",
        "median",
        "weighted_avg",
        "variance_sample",
      ]);
      expect(values.value.comparison?.rows[0]?.measures).toEqual({
        first: "30",
        last: "30",
        median: "30",
        weighted: "30",
        variance: null,
      });
    } finally {
      db.close();
    }
  });

  it("rolls facts up per visitor before the statistic and keeps visitorless facts as one missing observation", async () => {
    const { db, env } = fixture();
    try {
      db.exec("INSERT INTO event_names(id,site_pk,name) VALUES (4,1,'rollup')");
      for (const [id, at, visitorId, properties] of [
        ["a", 100, "v1", { amount: 10 }],
        ["b", 105, "v2", { amount: 7 }],
        ["c", 110, "v1", { amount: 5 }],
        ["d", 120, "v3", { amount: null }],
        ["e", 130, undefined, { amount: 100 }],
        ["f", 140, undefined, { amount: 200 }],
      ] as const)
        insertFixtureEvent(db, {
          sitePk: 1,
          eventId: "rollup-" + id,
          eventNameId: 4,
          occurredAt: at,
          visitorId,
          properties,
        });
      const run = (operation: "sum" | "count") =>
        queryEventExploreFromD1(
          env,
          "site-a",
          query({
            eventTargets: ["rollup"],
            measures: [],
            statistics: [
              { id: "median", operation: "median", field: field("/amount") },
              { id: "first", operation: "first", field: field("/amount") },
            ],
            statisticRollup: { by: "visitor", operation },
          }),
        );
      const summed = (await run("sum")).value.rows[0];
      expect(summed?.measures).toMatchObject({ median: "11", first: "15" });
      expect(summed?.statistics?.median?.sample).toEqual({
        total: 4,
        valid: 2,
        null: 1,
        missing: 1,
      });
      const counted = (await run("count")).value.rows[0];
      expect(counted?.measures).toMatchObject({ median: "1", first: "2" });
      expect(counted?.statistics?.median?.sample).toEqual({
        total: 4,
        valid: 3,
        null: 0,
        missing: 1,
      });
    } finally {
      db.close();
    }
  });

  it("reduces events to one value for each visitor or session", async () => {
    const { db, env } = fixture();
    try {
      db.exec("INSERT INTO event_names(id,site_pk,name) VALUES (4,1,'spent')");
      for (const [id, at, visitorId, sessionId, amount] of [
        ["a", 100, "v1", "s1", 10],
        ["b", 105, "v2", "s2", 7],
        ["c", 110, "v1", "s3", 5],
        // Nothing was said, so the one before still holds.
        ["d", 120, "v2", "s2", null],
        ["e", 130, undefined, undefined, 100],
      ] as const)
        insertFixtureEvent(db, {
          sitePk: 1,
          eventId: "spent-" + id,
          eventNameId: 4,
          occurredAt: at,
          visitorId,
          sessionId,
          properties: { amount },
        });
      const run = async (
        kind: "visitor" | "session",
        operation: "last" | "sum" | "count",
      ) =>
        (
          await queryEventExploreFromD1(
            env,
            "site-a",
            query({
              eventTargets: ["spent"],
              measures: [
                { id: "n", operation: "count", entity: "event" },
                { id: "total", operation: "sum", field: field("/amount") },
              ],
              perObject: { by: { kind }, operation, field: field("/amount") },
            }),
          )
        ).value.rows[0]?.measures;
      expect(await run("visitor", "last")).toEqual({ n: 2, total: "12" });
      expect(await run("visitor", "sum")).toEqual({ n: 2, total: "22" });
      expect(await run("visitor", "count")).toEqual({ n: 2, total: "3" });
      expect(await run("session", "last")).toEqual({ n: 3, total: "22" });
    } finally {
      db.close();
    }
  });

  it("takes each value of a card once, and answers the same", async () => {
    const { db, env } = fixture();
    try {
      db.exec("INSERT INTO event_names(id,site_pk,name) VALUES (4,1,'timed')");
      const shown = [
        3,
        3,
        2.5,
        0.1 + 0.2,
        -7,
        1e-9,
        2 ** 52,
        3,
        null,
        undefined,
      ];
      for (let index = 0; index < 300; index++)
        insertFixtureEvent(db, {
          sitePk: 1,
          eventId: "t" + index,
          eventNameId: 4,
          occurredAt: index % 250,
          visitorId: "u" + (index % 40),
          properties: {
            took: shown[(index * 7) % 10],
            plan: ["a", "b", "", null, undefined][index % 5],
            size: [1, 1.0, 2.5, null][index % 4],
            ok: [true, false, undefined][index % 3],
          },
        });
      const took = field("/took");
      const read = async (
        selection: Partial<EventExploreQuery>,
        canvasGroups: boolean,
      ) => {
        const { rows } = (
          await queryEventExploreFromD1(
            env,
            "site-a",
            query({
              eventTargets: ["timed"],
              measures: [{ id: "n", operation: "count", entity: "event" }],
              ...selection,
              canvasGroups,
            }),
          )
        ).value;
        return rows;
      };
      const percentile = (value: number) => ({
        id: "p" + value * 100,
        operation: "percentile" as const,
        field: took,
        percentile: value,
      });
      const edges = [-10, 0, 3, 10];
      const figures: EventExploreQuery["statistics"][] = [
        [percentile(0.95)],
        [
          { id: "median", operation: "median", field: took },
          percentile(0.9),
          percentile(0.01),
        ],
        [{ id: "bins", operation: "histogram", field: took, edges }],
        [{ id: "cdf", operation: "cdf", field: took, edges }],
      ];
      const property = (path: string, valueType: string) =>
        ({ id: "by", field: { kind: "property", path, valueType } }) as never;
      const groups: Partial<EventExploreQuery>[] = [
        {},
        { dimensions: [property("/plan", "string")] },
        { dimensions: [property("/size", "number")] },
        { dimensions: [property("/ok", "boolean")] },
        {
          perObject: {
            by: { kind: "visitor" },
            operation: "max",
            field: took,
          } as never,
        },
      ];
      for (const statistics of figures)
        for (const group of groups) {
          const rows = await read({ statistics, ...group }, true);
          expect(rows.length).toBeGreaterThan(0);
          expect(rows).toEqual(await read({ statistics, ...group }, false));
        }
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "text",
        eventNameId: 4,
        occurredAt: 110,
        properties: { took: "3" },
      });
      const errors = await Promise.all(
        [true, false].map((canvasGroups) =>
          read({ statistics: figures[0] }, canvasGroups).catch(
            (error) => error.domainError,
          ),
        ),
      );
      expect(errors[0]).toEqual(errors[1]);
      expect(errors[0]).toMatchObject({ kind: "invalid-input" });
    } finally {
      db.close();
    }
  });

  it("buckets actual Event X/Y pairs, preserves explicit null and missing, and excludes other sites", async () => {
    const { db, env } = fixture();
    try {
      db.exec(
        "INSERT INTO event_names(id,site_pk,name) VALUES (4,1,'paired'),(5,2,'paired')",
      );
      for (const [i, props] of [
        { x: -2, y: 9 },
        { x: 0, y: 2 },
        { x: 2, y: 7 },
        { x: 4, y: 9 },
        { x: 4, y: null },
        { y: 9 },
        { x: null, y: 3 },
        { x: 8, y: -1 },
        { x: 2 },
      ].entries())
        insertFixtureEvent(db, {
          sitePk: 1,
          eventId: "p" + i,
          eventNameId: 4,
          occurredAt: 200 + i,
          properties: props,
        });
      insertFixtureEvent(db, {
        sitePk: 2,
        eventId: "foreign-paired",
        eventNameId: 5,
        occurredAt: 210,
        properties: { x: 0, y: 2 },
      });
      const result = await queryEventExploreFromD1(
        env,
        "site-a",
        query({
          eventTargets: ["paired"],
          statistics: [
            {
              id: "joint",
              operation: "histogram_2d",
              field: field("/x"),
              y: field("/y"),
              edges: [-2, 2, 4],
              yEdges: [0, 5, 9],
            },
          ],
        }),
      );
      const stat = result.value.rows[0]?.statistics?.joint;
      expect(stat).toMatchObject({
        precision: "exact",
        densityPrecision: "histogram-derived",
        pairedValid: 5,
        inRange: 4,
        xOverflow: 1,
        yUnderflow: 1,
        sample: { total: 9, valid: 7, missing: 1, null: 1 },
        pairedSample: { total: 9, valid: 7, missing: 1, null: 1 },
        bins: [
          { count: 1, density: 1 / 5 / 4 / 5 },
          { count: 0, density: 0 },
          { count: 1, density: 1 / 5 / 4 / 4 },
          { count: 2, density: 2 / 5 / 2 / 4 },
        ],
      });
      expect(result.value.rows[0]?.measures.events).toBe(9);
      expect(result.value.columns).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("keeps Visit-only guards and handles grouped empty/constant samples and distribution coverage", async () => {
    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const { db, env } = fixture(trace);
    try {
      db.exec(
        "UPDATE visits SET duration_ms=100 WHERE visit_id='v1'; UPDATE visits SET duration_ms=NULL WHERE visit_id='v2'",
      );
      const base: VisitExploreQuery = {
        source: "visit",
        grain: "visit",
        measures: [],
        context: siteQueryContext("site-a", "private-dashboard"),
        time: createQueryTime(100, 300, "UTC", 400),
        dimensions: [
          { id: "path", field: { kind: "visit", field: "pathname" } },
        ],
      };
      const result = await queryVisitExploreFromD1(
        env,
        "site-a",
        {
          ...base,
          statistics: [
            {
              id: "c",
              operation: "cdf",
              field: duration,
              edges: [0, 100, 200],
            },
          ],
        },
        {},
      );
      expect(result.value.rows.map((r) => r.statistics?.c)).toMatchObject([
        {
          precision: "histogram-derived",
          sample: { valid: 1 },
          bins: [
            { count: 0, value: 0 },
            { count: 1, value: 1 },
          ],
        },
        {
          precision: "histogram-derived",
          sample: { valid: 0, null: 1 },
          bins: [
            { count: 0, value: null },
            { count: 0, value: null },
          ],
        },
      ]);
      expect(
        trace.preparedSql.some((sql) => /\bFROM events\b/i.test(sql)),
      ).toBe(false);
      const empty = await queryVisitExploreFromD1(
        env,
        "site-a",
        {
          ...base,
          dimensions: [],
          time: createQueryTime(2, 3, "UTC", 400),
          statistics: [
            { id: "box", operation: "box_summary", field: duration },
          ],
        },
        {},
      );
      expect(empty.value.rows[0]?.statistics?.box).toMatchObject({
        whiskers: "min_max",
        median: null,
        sample: { total: 0 },
      });
    } finally {
      db.close();
    }
  });

  it("uses exact minor-unit text for ordered statistics and fails closed on mixed currencies and oversized joint cells", async () => {
    const { db, env } = fixture();
    try {
      db.exec(`UPDATE events SET properties_json='{"amountMinor":9007199254740993,"currency":"CNY"}'
        WHERE event_id='trusted-cny'`);
      const money = field("/amountMinor");
      const moneyQuery = query({
        eventTargets: [{ system: true, name: "@purchase" }],
        measures: [],
        dimensions: [
          {
            id: "currency",
            field: { kind: "property", path: "/currency", valueType: "string" },
          },
        ],
        statistics: [{ id: "first", operation: "first", field: money }],
      });
      const exact = await queryEventExploreFromD1(env, "site-a", moneyQuery);
      expect(exact.value.rows[0]?.measures.first).toBe("9007199254740993");
      await expect(
        queryEventExploreFromD1(env, "site-a", {
          ...moneyQuery,
          dimensions: [],
        }),
      ).rejects.toMatchObject({ domainError: { kind: "invalid-input" } });
      const edges = Array.from({ length: 21 }, (_, i) => i);
      await expect(
        queryEventExploreFromD1(
          env,
          "site-a",
          query({
            dimensions: [
              {
                id: "category",
                field: {
                  kind: "property",
                  path: "/category",
                  valueType: "string",
                },
              },
            ],
            statistics: [
              {
                id: "cells",
                operation: "histogram_2d",
                field: field("/score"),
                y: field("/score"),
                edges,
                yEdges: edges,
              },
            ],
          }),
        ),
      ).rejects.toMatchObject({ domainError: { kind: "query-cost-exceeded" } });
    } finally {
      db.close();
    }
  });
});

describe("statistic projection integrity", () => {
  const statistics = [
    {
      id: "median",
      operation: "median",
      field: { kind: "property", path: "/x", valueType: "number" },
    },
  ] as never[];
  const planned = {
    ctes: "WITH facts AS (SELECT 1)",
    aggregateSql: "SELECT 1 AS n",
    aggregateColumns: ["n"],
    from: "facts",
    groupBy: [],
    dimensions: [],
    chronological: "1",
    values: [["x"]] as const,
    onGroup: () => "[]",
  };
  const read = (
    results: { kind: string; payload: string | null }[],
    overrides: Partial<typeof planned> = {},
  ) => {
    const statement = {
      bind: () => statement,
      all: async () => ({ success: true, results, meta: {} }),
    };
    return readExploreStatistics(
      { DB: { prepare: () => statement } } as never,
      { ...planned, ...overrides },
      [],
      statistics,
      () => {},
    );
  };
  const fact = (value: unknown) => ({
    kind: "fact",
    payload: JSON.stringify(value),
  });

  it("evaluates a well-formed projection, and an empty one", async () => {
    const result = await read([
      { kind: "aggregate", payload: "[2]" },
      fact([1, 2, null, [[["integer", "5"]]]]),
      fact([1, 1, [], [[["integer", "1"]]]]),
    ]);
    expect(result.aggregates).toEqual([{ n: 2 }]);
    expect(result.byKey.get("[]")?.median).toMatchObject({ value: "3" });
    const empty = await read([]);
    expect(empty.byKey.get("[]")?.median).toMatchObject({ value: null });
  });

  it.each([
    ["no payload", [{ kind: "fact", payload: null }]],
    ["a non-array payload", [fact({})]],
    ["a short fact", [fact([1, 1, []])]],
    ["an unknown row kind", [{ kind: "other", payload: "[1,1,[],[[]]]" }]],
    ["a non-array value", [fact([1, 1, [], [7]])]],
    ["a group without its first fact", [fact([1, 2, null, [[["missing"]]]])]],
    ["a container field", [fact([1, 1, [], [[["invalid"]]]])]],
  ])("refuses %s", async (_label, results) => {
    await expect(read(results)).rejects.toMatchObject({
      name: expect.stringContaining("Error"),
    });
  });

  it("refuses a projection over its budget", async () => {
    await expect(
      read([{ kind: "budget", payload: null }]),
    ).rejects.toMatchObject({
      domainError: { kind: "query-cost-exceeded" },
    });
  });

  it("passes on failures that are not about the input", async () => {
    await expect(
      read([fact([1, 1, [], [[["missing"]]]])], {
        onGroup: () => {
          throw new TypeError("boom");
        },
      }),
    ).rejects.toThrow("boom");
  });

  it("requires statistics for every returned row", () => {
    const row = { key: "a", measures: {} } as never;
    expect(attachExploreStatistics(row, undefined)).toBe(row);
    expect(() => attachExploreStatistics(row, new Map())).toThrow();
  });
});

describe("binned statistic projection", () => {
  it("resolves the edges of every group before counting", async () => {
    const results = [
      { kind: "fact", payload: '[1,1,[],[[["integer","0"]]]]' },
      { kind: "fact", payload: '[1,2,null,[[["integer","4"]]]]' },
    ];
    const statement = {
      bind: () => statement,
      all: async () => ({ success: true, results, meta: {} }),
    };
    const result = await readExploreStatistics(
      { DB: { prepare: () => statement } } as never,
      {
        ctes: "WITH facts AS (SELECT 1)",
        aggregateSql: "SELECT 1 AS n",
        aggregateColumns: ["n"],
        from: "facts",
        groupBy: [],
        dimensions: [],
        chronological: "1",
        values: [["x"]],
        onGroup: () => "[]",
      },
      [],
      [
        {
          id: "h",
          operation: "histogram",
          field: { kind: "property", path: "/x", valueType: "number" },
          bins: 2,
        },
      ] as never[],
      () => {},
    );
    expect(result.byKey.get("[]")?.h).toMatchObject({ inRange: 2 });
  });
});

describe("Event Explore wildcard property reads", () => {
  it("resolves /items/*/sku deterministically for populated arrays and missing for empty arrays", async () => {
    const { db, env } = fixture();
    try {
      db.exec("INSERT INTO event_names(id,site_pk,name) VALUES (10,1,'cart')");
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "cart-1",
        eventNameId: 10,
        occurredAt: 135,
        properties: {
          items: [{ sku: "SKU-A" }, { sku: "SKU-B" }],
          "*": "literal-star",
        },
      });
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "cart-2",
        eventNameId: 10,
        occurredAt: 145,
        properties: {
          items: [{ qty: 2 }, { sku: "SKU-C" }],
        },
      });
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "cart-3",
        eventNameId: 10,
        occurredAt: 155,
        properties: {
          items: [],
        },
      });
      const result = await queryEventExploreFromD1(
        env,
        "site-a",
        query({
          eventTargets: ["cart"],
          dimensions: [
            {
              id: "sku",
              field: {
                kind: "property",
                path: "/items/*/sku",
                valueType: "string",
              },
            },
          ],
          measures: [{ id: "events", operation: "count", entity: "event" }],
        }),
      );
      expect(result.source).toBe("raw");
      const byValue = new Map(
        result.value.rows.map((row) => [
          row.dimensions.sku?.kind === "value"
            ? String(row.dimensions.sku.value)
            : row.dimensions.sku?.kind,
          row.measures.events,
        ]),
      );
      expect(byValue.get("SKU-A")).toBe(1);
      expect(byValue.get("SKU-C")).toBe(1);
      expect(byValue.get("missing")).toBe(1);

      const starResult = await queryEventExploreFromD1(
        env,
        "site-a",
        query({
          eventTargets: ["cart"],
          dimensions: [
            {
              id: "star",
              field: {
                kind: "property",
                path: "/*",
                valueType: "string",
              },
            },
          ],
          measures: [{ id: "events", operation: "count", entity: "event" }],
        }),
      );
      const starByValue = new Map(
        starResult.value.rows.map((row) => [
          row.dimensions.star?.kind === "value"
            ? String(row.dimensions.star.value)
            : row.dimensions.star?.kind,
          row.measures.events,
        ]),
      );
      expect(starByValue.get("literal-star")).toBe(1);
      expect(starByValue.get("missing")).toBe(2);
    } finally {
      db.close();
    }
  });
});
