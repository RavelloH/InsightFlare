import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  analyticsFilterRegistry,
  EMPTY_FILTER_DOCUMENT,
  type FilterDocument,
  type FunnelConfigV2,
  normalizeFilterDocument,
  prepareScopedQuery,
  type QueryAudience,
  type QueryInput,
  type QueryTime,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import { handleEventTypeDetailContract } from "@/lib/edge/analytics/interfaces/dashboard/protocol/events";
import { M3_EVENT_FIXTURE_DDL } from "@/lib/edge/analytics/providers/d1/internal/__tests__/m3-event-fixture";
import {
  browserMajorVersionExpr,
  buildTimeBuckets,
  type QueryWindow,
  timeBucketCase,
} from "@/lib/edge/analytics/providers/d1/internal/core";
import { queryEventAnalyticsContextCardsFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-context";
import { queryEventFieldsFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-fields";
import { queryEventTypeOverviewFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-overview";
import {
  type EventRecordCursor,
  queryEventRecordPageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-records";
import { queryEventSummaryMetricsFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-summary";
import {
  queryEventsTrendFromD1,
  queryEventTotalsTrendFromD1,
  queryEventTypeTrendFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-trend";
import { readFileDownloadReport } from "@/lib/edge/analytics/providers/d1/internal/file-download-report";
import { queryFunnelAnalysis } from "@/lib/edge/analytics/providers/d1/internal/funnels";
import {
  buildSessionAggregationSql,
  buildVisitorAggregationSql,
} from "@/lib/edge/analytics/providers/d1/internal/journey-aggregation-sql";
import {
  mapSessionRow,
  mapVisitorRow,
  sessionListOrderBy,
  visitorListOrderBy,
} from "@/lib/edge/analytics/providers/d1/internal/journey-helpers";
import {
  querySessionListPageFromD1,
  querySessionsFromD1,
  queryVisitorListPageFromD1,
  queryVisitorsFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/journey-list-queries";
import { readNotFoundReport } from "@/lib/edge/analytics/providers/d1/internal/not-found-report";
import { compileScopedDatasetSql } from "@/lib/edge/analytics/providers/d1/internal/scoped-dataset";
import type { Env } from "@/lib/edge/types";
import type { FilterExpression } from "@/lib/filter-contract/filters";

import { filterFixture } from "./filter-fixtures";

type Binding = string | number | null;
type D1Row = Record<string, unknown>;

class SqliteStatement {
  constructor(
    private readonly database: DatabaseSync,
    private readonly sql: string,
    private readonly bindings: Binding[],
  ) {}

  async all<T extends D1Row>(): Promise<{ results: T[] }> {
    return {
      results: this.database
        .prepare(this.sql)
        .all(...this.bindings)
        .map((row) => ({ ...row }) as T),
    };
  }
}

class SqliteD1Database {
  readonly database = new DatabaseSync(":memory:");
  readonly calls: Array<{ sql: string; bindings: Binding[] }> = [];

  prepare(sql: string) {
    return {
      bind: (...bindings: Binding[]) => {
        this.calls.push({ sql, bindings });
        return new SqliteStatement(this.database, sql, bindings);
      },
    };
  }

  close(): void {
    this.database.close();
  }
}

const siteId = "site-event-detail";
const eventName = "outbound_click";
const eventTime = Date.UTC(2026, 7, 14, 10);
const window: QueryWindow = {
  startMs: eventTime - 60 * 60 * 1000,
  endExclusiveMs: eventTime + 60 * 60 * 1000,
  nowMs: eventTime + 60 * 60 * 1000,
  timeZone: "UTC",
};

function funnelConfig(
  steps: FunnelConfigV2["steps"],
  progressionScope: FunnelConfigV2["progressionScope"] = "session",
  conversionWindowMs: number | null = null,
): FunnelConfigV2 {
  return {
    filterDslVersion: 1,
    progressionScope,
    conversionWindowMs,
    steps,
  };
}

function createSqliteEventEnv(): { env: Env; d1: SqliteD1Database } {
  const d1 = new SqliteD1Database();
  d1.database.exec(`
    CREATE TABLE site_identities (
      site_pk INTEGER PRIMARY KEY,
      site_id TEXT NOT NULL UNIQUE
    );
    INSERT INTO site_identities (site_pk, site_id)
      VALUES (1, '${siteId}');

    CREATE TABLE visits (
      visit_id TEXT PRIMARY KEY, site_id TEXT NOT NULL,
      site_pk INTEGER GENERATED ALWAYS AS (1) STORED,
      visitor_id TEXT NOT NULL DEFAULT '', session_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'closed', started_at INTEGER NOT NULL,
      last_activity_at INTEGER NOT NULL DEFAULT 0, ended_at INTEGER, finalized_at INTEGER,
      duration_ms INTEGER, duration_source TEXT, exit_reason TEXT,
      pathname TEXT NOT NULL DEFAULT '', query_string TEXT NOT NULL DEFAULT '',
      hash_fragment TEXT NOT NULL DEFAULT '', hostname TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '', referrer_url TEXT NOT NULL DEFAULT '',
      referrer_host TEXT NOT NULL DEFAULT '', utm_source TEXT NOT NULL DEFAULT '',
      utm_medium TEXT NOT NULL DEFAULT '', utm_campaign TEXT NOT NULL DEFAULT '',
      utm_term TEXT NOT NULL DEFAULT '', utm_content TEXT NOT NULL DEFAULT '',
      is_eu INTEGER NOT NULL DEFAULT 0, country TEXT NOT NULL DEFAULT '',
      region TEXT NOT NULL DEFAULT '', region_code TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT '', continent TEXT NOT NULL DEFAULT '', latitude REAL,
      longitude REAL, postal_code TEXT NOT NULL DEFAULT '', metro_code TEXT NOT NULL DEFAULT '',
      timezone TEXT NOT NULL DEFAULT '', as_organization TEXT NOT NULL DEFAULT '',
      ua_raw TEXT NOT NULL DEFAULT '', browser TEXT NOT NULL DEFAULT '',
      browser_version TEXT NOT NULL DEFAULT '', os TEXT NOT NULL DEFAULT '',
      os_version TEXT NOT NULL DEFAULT '', device_type TEXT NOT NULL DEFAULT '',
      screen_width INTEGER, screen_height INTEGER, language TEXT NOT NULL DEFAULT '',
      user_id TEXT, user_name TEXT,
      perf_ttfb_ms REAL, perf_fcp_ms REAL, perf_lcp_ms REAL, perf_cls REAL,
      perf_inp_ms REAL, ae_synced_at INTEGER
    );
    ${M3_EVENT_FIXTURE_DDL}
    -- Terse positional staging rows written through to the M3 tables. Each
    -- legacy-style value row sets one flat top-level member of properties_json.
    CREATE TABLE fixture_event_names (id INTEGER, site_id TEXT, name TEXT);
    CREATE TRIGGER fixture_event_names_insert AFTER INSERT ON fixture_event_names
    BEGIN INSERT INTO event_names(id, site_pk, name) VALUES (NEW.id, 1, NEW.name); END;
    CREATE TABLE fixture_events (
      event_pk INTEGER, event_id TEXT, site_id TEXT, visit_id TEXT,
      event_name_id INTEGER, occurred_at INTEGER, received_at INTEGER,
      sequence INTEGER, node_count INTEGER, value_count INTEGER, ae_synced_at INTEGER
    );
    CREATE TRIGGER fixture_events_insert AFTER INSERT ON fixture_events
    BEGIN
      INSERT INTO events(event_pk, site_pk, event_id, event_name_id, occurred_at,
        received_at, sequence, visit_id, node_count)
      VALUES (NEW.event_pk, 1, NEW.event_id, NEW.event_name_id, NEW.occurred_at,
        NEW.received_at, NEW.sequence, NEW.visit_id, NEW.node_count);
    END;
    CREATE TABLE fixture_event_paths (id INTEGER PRIMARY KEY, path TEXT NOT NULL);
    CREATE TABLE fixture_event_values (
      event_pk INTEGER, path_id INTEGER, value_type INTEGER, occurred_at INTEGER,
      string_value TEXT, number_value REAL, boolean_value INTEGER
    );
    CREATE TRIGGER fixture_event_values_insert AFTER INSERT ON fixture_event_values
    BEGIN
      UPDATE events SET
        properties_json = json_set(properties_json,
          '$."' || (SELECT substr(path, 2) FROM fixture_event_paths WHERE id = NEW.path_id) || '"',
          CASE NEW.value_type
            WHEN 1 THEN NEW.string_value
            WHEN 2 THEN NEW.number_value
            WHEN 3 THEN json(CASE NEW.boolean_value WHEN 1 THEN 'true' ELSE 'false' END)
            ELSE json('null') END),
        node_count = node_count + 1
      WHERE event_pk = NEW.event_pk;
    END;
    CREATE INDEX idx_visits_site_pk_session_started_at
      ON visits(site_pk, session_id, started_at, visit_id);
    CREATE INDEX idx_visits_site_pk_started_at
      ON visits(site_pk, started_at);
  `);
  d1.database
    .prepare(
      `INSERT INTO visits (
      visit_id, site_id, visitor_id, session_id, started_at, pathname, hostname,
      title, referrer_url, referrer_host, country, region, city, continent, timezone,
      as_organization, browser, browser_version, os, os_version, device_type,
      screen_width, screen_height, language
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "visit-1",
      siteId,
      "visitor-1",
      "session-1",
      eventTime - 1,
      "/posts/minecraft-meteor-guide",
      "example.com",
      "Meteor guide",
      "https://www.google.com/",
      "www.google.com",
      "CN",
      "Zhejiang",
      "Hangzhou",
      "Asia",
      "Asia/Shanghai",
      "Example Networks",
      "Edge",
      "140",
      "Windows",
      "11",
      "desktop",
      1920,
      1080,
      "zh-CN",
    );
  d1.database
    .prepare(
      "INSERT INTO fixture_event_names (id, site_id, name) VALUES (?, ?, ?)",
    )
    .run(1, siteId, eventName);
  d1.database
    .prepare(
      `INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, started_at, pathname
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "visit-entry",
      siteId,
      "visitor-1",
      "session-1",
      eventTime - 2,
      "/entry",
    );
  d1.database
    .prepare(
      `INSERT INTO visits (
        visit_id, site_id, visitor_id, session_id, started_at, pathname
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "visit-exit",
      siteId,
      "visitor-1",
      "session-1",
      eventTime + 1,
      "/exit",
    );
  d1.database
    .prepare(
      "INSERT INTO fixture_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      1,
      "event-1",
      siteId,
      "visit-1",
      1,
      eventTime,
      eventTime,
      1,
      1,
      1,
      null,
    );
  d1.database
    .prepare(
      "INSERT INTO fixture_event_names (id, site_id, name) VALUES (?, ?, ?)",
    )
    .run(99, siteId, "purchase");
  d1.database
    .prepare(
      "INSERT INTO fixture_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      99,
      "event-other-name",
      siteId,
      "visit-1",
      99,
      eventTime,
      eventTime,
      2,
      1,
      1,
      null,
    );
  d1.database
    .prepare("INSERT INTO fixture_event_paths VALUES (?, ?)")
    .run(1, "/href");
  d1.database
    .prepare("INSERT INTO fixture_event_values VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(1, 1, 1, eventTime, "https://example.test/next", null, null);
  return {
    env: {
      DB: d1 as unknown as D1Database,
      DAILY_SALT_SECRET: "test-secret",
      INGEST_DO: {} as DurableObjectNamespace,
    },
    d1,
  } as { env: Env; d1: SqliteD1Database };
}

type TruthScope = "event" | "session" | "visitor";
type TruthRelationIds = {
  visits: string[];
  events: string[];
  sessions: string[];
  visitors: string[];
};

function truthCondition(field: string, value: string): FilterExpression {
  return {
    kind: "condition",
    target: { kind: "field", field: field as never },
    operator: "eq",
    value,
  };
}

function truthPayload(value: string): FilterExpression {
  return {
    kind: "condition",
    target: { kind: "event-payload", path: "/plan" as never },
    operator: "eq",
    value,
  };
}

function truthFilters(root: FilterExpression | null) {
  return normalizeFilterDocument({ version: 1, root }, analyticsFilterRegistry);
}

function seedFilterSemanticsTruthFixture(d1: SqliteD1Database): void {
  // Remove the event-detail seed so every expected relation ID belongs to
  // this fixture and the four final relations can be asserted directly.
  d1.database.exec(`
    DELETE FROM fixture_event_values;
    DELETE FROM events;
    DELETE FROM fixture_event_paths;
    DELETE FROM event_names WHERE id > 0;
    DELETE FROM visits;
  `);

  const visits = [
    [
      "truth-pricing",
      "truth-visitor-a",
      "truth-session-pricing",
      "/pricing",
      eventTime - 30,
    ],
    [
      "truth-home",
      "truth-visitor-b",
      "truth-session-home",
      "/home",
      eventTime - 29,
    ],
    [
      "truth-checkout",
      "truth-visitor-c",
      "truth-session-checkout",
      "/checkout",
      eventTime - 28,
    ],
    [
      "truth-outside",
      "truth-visitor-d",
      "truth-session-outside",
      "/pricing",
      window.startMs - 1,
    ],
    [
      "truth-cross-pricing",
      "truth-visitor-e",
      "truth-session-cross",
      "/pricing",
      eventTime - 27,
    ],
    [
      "truth-cross-event",
      "truth-visitor-e",
      "truth-session-cross",
      "/other",
      eventTime - 26,
    ],
    [
      "truth-visitor-pricing",
      "truth-visitor-f",
      "truth-session-visitor-a",
      "/pricing",
      eventTime - 25,
    ],
    [
      "truth-visitor-event",
      "truth-visitor-f",
      "truth-session-visitor-b",
      "/other",
      eventTime - 24,
    ],
    [
      "truth-multi-home",
      "truth-visitor-g",
      "truth-session-multi",
      "/home",
      eventTime - 23,
    ],
    [
      "truth-multi-pricing",
      "truth-visitor-g",
      "truth-session-multi",
      "/pricing",
      eventTime - 22,
    ],
  ] as const;
  const visitStatement = d1.database.prepare(
    `INSERT INTO visits (
      visit_id, site_id, visitor_id, session_id, started_at, pathname
    ) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const [visitId, visitorId, sessionId, pathname, startedAt] of visits) {
    visitStatement.run(
      visitId,
      siteId,
      visitorId,
      sessionId,
      startedAt,
      pathname,
    );
  }

  d1.database
    .prepare(
      "INSERT INTO fixture_event_names (id, site_id, name) VALUES (?, ?, ?)",
    )
    .run(110, siteId, "truth_purchase");
  d1.database
    .prepare(
      "INSERT INTO fixture_event_names (id, site_id, name) VALUES (?, ?, ?)",
    )
    .run(111, siteId, "truth_other");

  const events = [
    [110, "truth-purchase-home", "truth-home", 110, 1],
    [111, "truth-purchase-free", "truth-checkout", 110, 2],
    [112, "truth-other-pro", "truth-checkout", 111, 3],
    [113, "truth-purchase-outside", "truth-outside", 110, 4],
    [114, "truth-purchase-cross", "truth-cross-event", 110, 5],
    [115, "truth-purchase-visitor", "truth-visitor-event", 110, 6],
  ] as const;
  const eventStatement = d1.database.prepare(
    "INSERT INTO fixture_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const [eventPk, eventId, visitId, eventNameId, sequence] of events) {
    eventStatement.run(
      eventPk,
      eventId,
      siteId,
      visitId,
      eventNameId,
      eventTime,
      eventTime,
      sequence,
      1,
      1,
      null,
    );
  }
  d1.database
    .prepare("INSERT INTO fixture_event_paths VALUES (?, ?)")
    .run(1, "/plan");
  d1.database
    .prepare("INSERT INTO fixture_event_values VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(111, 1, 1, eventTime, "free", null, null);
  d1.database
    .prepare("INSERT INTO fixture_event_values VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(112, 1, 1, eventTime, "pro", null, null);
}

function readTruthRelationIds(
  d1: SqliteD1Database,
  root: FilterExpression | null,
  scopePreference: TruthScope,
  audience: QueryAudience = "private-dashboard",
): TruthRelationIds {
  const filters = truthFilters(root);
  const prepared = prepareScopedQuery("overview", {
    context: siteQueryContext(siteId, audience),
    time: {
      range: {
        startMs: window.startMs,
        endExclusiveMs: window.endExclusiveMs,
      },
      reportingTimeZone: "UTC",
      capturedAtMs: window.nowMs,
    },
    filters,
    scopePreference,
  } as QueryInput & { time: QueryTime });
  const dataset = compileScopedDatasetSql({
    filters: prepared.filters!,
    plan: prepared.scopePlan!,
    siteIds: [siteId],
    window,
  });
  const bindings = dataset.bindings.map(({ value }) => value);
  const read = (relation: string, column: string): string[] =>
    (
      d1.database
        .prepare(
          `WITH ${dataset.ctes} SELECT ${column} AS id FROM ${relation} ORDER BY id`,
        )
        .all(...bindings) as Array<{ id: string }>
    ).map(({ id }) => id);

  return {
    visits: read(dataset.visitRelation, "visit_id"),
    events: read(dataset.eventRelation, "event_id"),
    sessions: read(dataset.sessionRelation, "session_id"),
    visitors: read(dataset.visitorRelation, "visitor_id"),
  };
}

function preparedJourneyFilters(
  operation: "sessions" | "visitors",
  filters: FilterDocument,
): FilterDocument {
  const prepared = prepareScopedQuery(operation, {
    context: siteQueryContext(siteId, "private-dashboard"),
    time: {
      range: {
        startMs: window.startMs,
        endExclusiveMs: window.endExclusiveMs,
      },
      reportingTimeZone: "UTC",
      capturedAtMs: window.nowMs,
    },
    filters,
    scopePreference: "auto",
  } as QueryInput & { time: QueryTime });
  return prepared.filters!;
}

describe("event detail D1 SQL", () => {
  it("reports only system site-search counts, explicit known results and safe aliases", async () => {
    const { env, d1 } = createSqliteEventEnv();
    try {
      const db = d1.database;
      db.exec(
        "INSERT INTO site_identities VALUES(2,'other'); INSERT OR IGNORE INTO event_names(id,site_pk,name) VALUES(-115,NULL,'#site_search'); INSERT INTO event_names(id,site_pk,name) VALUES(803,1,'#site_search')",
      );
      expect(
        db
          .prepare("SELECT id,name,site_pk FROM event_names WHERE id=-115")
          .get(),
      ).toEqual({ id: -115, name: "#site_search", site_pk: null });
      const add = db.prepare(
        "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,visit_id,properties_json) VALUES(?,?,?,?,NULL,?)",
      );
      async function request(eventKey: string, audience: QueryAudience) {
        const u = new URL("https://fixture.test/api/private/event-type-detail");
        u.search = new URLSearchParams({
          eventKey,
          from: String(window.startMs),
          to: String(window.endExclusiveMs),
          interval: "hour",
          timeZone: "UTC",
        }).toString();
        const r = await handleEventTypeDetailContract(
          env,
          siteId,
          u,
          undefined,
          siteQueryContext(siteId, audience),
          { includeContext: false, includeBreakdowns: false },
        );
        const body = (await r.json()) as Record<string, unknown>;
        expect(r.status, JSON.stringify(body)).toBe(
          audience === "public-share" ? 400 : 200,
        );
        return { status: r.status, body };
      }
      const key = "system:#site_search";
      expect(
        (await request(key, "private-dashboard")).body.siteSearchReport,
      ).toEqual({
        searches: 0,
        results: 0,
        noResults: 0,
        unknown: 0,
        noResultRate: null,
        aliases: [],
      });
      add.run(
        1,
        "url",
        -115,
        eventTime,
        JSON.stringify({ method: "url", state: "unknown" }),
      );
      expect(
        (await request(key, "private-dashboard")).body.siteSearchReport,
      ).toMatchObject({
        searches: 1,
        unknown: 1,
        noResultRate: null,
      });
      const rows = [
        [
          "zero",
          { method: "app", state: "no_results", resultCount: 0, query: "docs" },
        ],
        [
          "yes",
          { method: "form", state: "results", resultCount: 6, query: "docs" },
        ],
        [
          "unexpected",
          { method: "app", state: "no_results", query: "user@example.test" },
        ],
        [
          "forged-url",
          {
            method: "url",
            state: "no_results",
            resultCount: 0,
            query: "url_alias",
          },
        ],
      ] as const;
      for (const [id, props] of rows)
        add.run(1, id, -115, eventTime, JSON.stringify(props));
      for (const [site, id, name, ts] of [
        [1, "legacy", 803, eventTime],
        [2, "other-site", -115, eventTime],
        [1, "future", -115, window.endExclusiveMs],
      ] as const)
        add.run(
          site,
          id,
          name,
          ts,
          JSON.stringify({
            method: "app",
            state: "no_results",
            resultCount: 0,
            query: "excluded",
          }),
        );
      const result = await request(key, "private-dashboard");
      expect(result.status).toBe(200);
      expect(result.body.siteSearchReport).toEqual({
        searches: 5,
        results: 1,
        noResults: 1,
        unknown: 3,
        noResultRate: 0.5,
        aliases: [{ key: "docs", searches: 2 }],
      });
      expect(
        (await request("custom:#site_search", "private-dashboard")).body,
      ).not.toHaveProperty("siteSearchReport");
      expect((await request(key, "public-share")).status).toBe(400);
    } finally {
      d1.close();
    }
  });
  it("isolates handler calls and computes nearest rank latency and known-outcome failure rate", async () => {
    const { env, d1 } = createSqliteEventEnv();
    try {
      const db = d1.database;
      db.exec(
        "INSERT INTO site_identities VALUES(2,'second'); INSERT INTO event_names(id,site_pk,name) VALUES(-109,NULL,'#webmcp_call'),(802,1,'#webmcp_call')",
      );
      const add = db.prepare(
        "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,visit_id,properties_json) VALUES(?,?,?,?,NULL,?)",
      );
      const request = async (key: string, audience: QueryAudience) => {
        const u = new URL("https://fixture.test/api/private/event-type-detail");
        u.search = new URLSearchParams({
          eventKey: key,
          from: String(window.startMs),
          to: String(window.endExclusiveMs),
          timeZone: "UTC",
          interval: "hour",
        }).toString();
        const r = await handleEventTypeDetailContract(
          env,
          siteId,
          u,
          undefined,
          siteQueryContext(siteId, audience),
          { includeContext: false, includeBreakdowns: false },
        );
        return {
          status: r.status,
          body: (await r.json()) as Record<string, unknown>,
        };
      };
      const system = "system:#webmcp_call";
      expect(
        (await request(system, "private-dashboard")).body.webMcpReport,
      ).toMatchObject({
        calls: 0,
        failureRate: null,
        p50Ms: null,
        p95Ms: null,
      });
      for (const [i, outcome] of [
        "success",
        "failure",
        "unknown",
        "cancelled",
        "success",
      ].entries()) {
        add.run(
          1,
          "m" + i,
          -109,
          eventTime,
          JSON.stringify({
            toolKey: i === 0 ? "b" : "a",
            outcome,
            durationMs: [0, 30, undefined, 10, 50][i],
            invocation: "app_adapter",
          }),
        );
      }
      for (const [site, id, name, time] of [
        [1, "legacy", 802, eventTime],
        [2, "other", -109, eventTime],
        [1, "future", -109, window.endExclusiveMs],
      ] as const) {
        add.run(
          site,
          id,
          name,
          time,
          JSON.stringify({
            toolKey: "exclude",
            outcome: "failure",
            durationMs: 100000,
          }),
        );
      }
      const result = await request(system, "private-dashboard");
      expect(result.status).toBe(200);
      expect(result.body.webMcpReport).toEqual({
        calls: 5,
        outcomes: { success: 2, failure: 1, unknown: 1, cancelled: 1 },
        failureRate: 1 / 3,
        durationSamples: 4,
        p50Ms: 10,
        p95Ms: 50,
        tools: [
          { key: "a", calls: 4 },
          { key: "b", calls: 1 },
        ],
      });
      expect(
        (await request("custom:#webmcp_call", "private-dashboard")).body,
      ).not.toHaveProperty("webMcpReport");
      expect((await request(system, "public-share")).status).toBe(400);
    } finally {
      d1.close();
    }
  });
  it("ranks download intents by approved dimensions and exposes only real linked referring domains", async () => {
    const { env, d1 } = createSqliteEventEnv();
    try {
      const db = d1.database;
      db.exec(
        "INSERT INTO site_identities VALUES(2,'second'); INSERT INTO event_names(id,site_pk,name) VALUES(-103,NULL,'#file_download'),(802,1,'#file_download')",
      );
      expect(
        await readFileDownloadReport(
          env,
          siteId,
          window,
          EMPTY_FILTER_DOCUMENT,
        ),
      ).toEqual({
        fileKeys: [],
        extensions: [],
        localPaths: [],
        externalHosts: [],
        referrers: [],
        withoutReferrer: 0,
      });
      const add = db.prepare(
        "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,visit_id,properties_json) VALUES(?,?,?,?,?,?)",
      );
      const visit = db.prepare(
        "INSERT INTO visits(visit_id,site_id,started_at,pathname,hostname,referrer_host,referrer_url,session_id,visitor_id) VALUES(?,?,?,?,?,?,?,?,?)",
      );
      visit.run(
        "private-visit",
        siteId,
        eventTime,
        "/__insightflare_path_withheld__",
        "example.test",
        "hidden-referrer.test",
        "https://hidden-referrer.test/secret",
        "cohort",
        "visitor",
      );
      const local = {
        method: "link",
        external: false,
        extension: "pdf",
        path: "/public/manual.pdf",
        host: "example.test",
      };
      const remote = {
        method: "link",
        external: true,
        extension: "zip",
        host: "cdn.test",
      };
      const keyed = {
        method: "app",
        external: false,
        fileKey: "public-release",
      };
      add.run(1, "local", -103, eventTime, "visit-1", JSON.stringify(local));
      add.run(1, "external", -103, eventTime, null, JSON.stringify(remote));
      add.run(1, "keyed", -103, eventTime, null, JSON.stringify(keyed));
      add.run(
        1,
        "withheld",
        -103,
        eventTime,
        "private-visit",
        JSON.stringify(keyed),
      );
      add.run(
        1,
        "custom",
        802,
        eventTime,
        "visit-1",
        JSON.stringify({ ...local, path: "/omit-custom.pdf" }),
      );
      add.run(
        1,
        "outside",
        -103,
        window.endExclusiveMs,
        "visit-1",
        JSON.stringify({ ...local, path: "/omit-old.pdf" }),
      );
      add.run(
        2,
        "other-site",
        -103,
        eventTime,
        null,
        JSON.stringify({ ...remote, host: "other-site.test" }),
      );
      const expected = {
        fileKeys: [{ value: "public-release", intents: 2 }],
        extensions: [
          { value: "pdf", intents: 1 },
          { value: "zip", intents: 1 },
        ],
        localPaths: [{ value: "/public/manual.pdf", intents: 1 }],
        externalHosts: [{ value: "cdn.test", intents: 1 }],
        referrers: [{ value: "www.google.com", intents: 1 }],
        withoutReferrer: 3,
      };
      expect(
        await readFileDownloadReport(
          env,
          siteId,
          window,
          EMPTY_FILTER_DOCUMENT,
        ),
      ).toEqual(expected);
      const filters = truthFilters(
        truthCondition("page.path", "/posts/minecraft-meteor-guide"),
      );
      const input = prepareScopedQuery("event-type-detail", {
        context: siteQueryContext(siteId, "private-dashboard"),
        filters,
        scopePreference: "event",
        time: {
          range: {
            startMs: window.startMs,
            endExclusiveMs: window.endExclusiveMs,
          },
          reportingTimeZone: "UTC",
          capturedAtMs: window.nowMs,
        },
      } as QueryInput & { time: QueryTime });
      expect(
        await readFileDownloadReport(env, siteId, window, input.filters!),
      ).toEqual({
        ...expected,
        fileKeys: [],
        extensions: [expected.extensions[0]],
        externalHosts: [],
        withoutReferrer: 0,
      });
      const request = async (
        key: string,
        audience: QueryAudience,
        expectedStatus = 200,
      ) => {
        const u = new URL("https://fixture.test/api/private/event-type-detail");
        u.search = new URLSearchParams({
          eventKey: key,
          from: String(window.startMs),
          to: String(window.endExclusiveMs),
          timeZone: "UTC",
          interval: "hour",
        }).toString();
        const result = await handleEventTypeDetailContract(
          env,
          siteId,
          u,
          undefined,
          siteQueryContext(siteId, audience),
          { includeContext: false, includeBreakdowns: false },
        );
        const payload = await result.json();
        expect(result.status, JSON.stringify(payload)).toBe(expectedStatus);
        return payload;
      };
      const body = await request("system:#file_download", "private-dashboard");
      expect(body).toMatchObject({
        ok: true,
        summary: { events: 4 },
        fileDownloadReport: expected,
      });
      expect(JSON.stringify(body)).not.toMatch(
        /secret|hidden-referrer|omit-custom|omit-old|other-site|minecraft-meteor-guide|__insightflare_path_withheld__/,
      );
      const ordinary = await request(
        "custom:#file_download",
        "private-dashboard",
      );
      expect(ordinary).toMatchObject({ ok: true, summary: { events: 1 } });
      expect(ordinary).not.toHaveProperty("fileDownloadReport");
      expect(
        await request("system:#file_download", "public-share", 400),
      ).not.toHaveProperty("fileDownloadReport");
    } finally {
      d1.close();
    }
  });

  it("reports 404 incidence from real same-site same-period visits, not raw error counts", async () => {
    const { env, d1 } = createSqliteEventEnv();
    try {
      const db = d1.database;
      db.exec(
        "INSERT INTO site_identities VALUES(2,'second'); INSERT INTO event_names(id,site_pk,name) VALUES(-102,NULL,'#404'),(801,1,'#404')",
      );
      const visit = db.prepare(
        "INSERT INTO visits(visit_id,site_id,started_at,pathname,hostname,referrer_host,session_id,visitor_id) VALUES(?,?,?,?,?,?,?,?)",
      );
      for (const [id, path, host, offset] of [
        ["a", "/missing", "local", 0],
        ["b", "/missing", "local", 0],
        ["c", "/missing", "local", 0],
        ["d", "/missing", "local", 0],
        ["other-host", "/missing", "other", 0],
        ["old", "/missing", "local", -7200000],
        ["private", "/__insightflare_path_withheld__", "local", 0],
        ["entry", "/landing", "local", -20],
      ] as const)
        visit.run(
          id,
          siteId,
          eventTime + offset,
          path,
          host,
          "source.test",
          "cohort",
          "visitor",
        );
      const event = db.prepare(
        "INSERT INTO events(site_pk,event_id,event_name_id,occurred_at,visit_id) VALUES(?,?,?,?,?)",
      );
      for (const [idx, id] of ["a", "a", "b", "old", "private", null].entries())
        event.run(1, "report" + idx, -102, eventTime, id);
      event.run(1, "ordinary", 801, eventTime, "c");
      event.run(1, "old-event", -102, eventTime - 7200000, "c");
      event.run(2, "other-site", -102, eventTime, "c");
      const expected = {
        pages: [
          {
            hostname: "local",
            pathname: "/missing",
            events: 3,
            affectedVisits: 2,
            visits: 4,
          },
        ],
        entries: [{ hostname: "local", pathname: "/landing", events: 3 }],
        referrers: [{ domain: "source.test", events: 3 }],
        unattributedEvents: 3,
      };
      expect(
        await readNotFoundReport(env, siteId, window, EMPTY_FILTER_DOCUMENT),
      ).toEqual(expected);
      expect(
        await readNotFoundReport(env, "second", window, EMPTY_FILTER_DOCUMENT),
      ).toEqual({
        pages: [],
        entries: [],
        referrers: [],
        unattributedEvents: 1,
      });
      const filters = truthFilters(truthCondition("page.path", "/missing"));
      const prepare = (scopePreference: "event" | "session" | "visitor") =>
        prepareScopedQuery("event-type-detail", {
          context: siteQueryContext(siteId, "private-dashboard"),
          filters,
          scopePreference,
          time: {
            range: {
              startMs: window.startMs,
              endExclusiveMs: window.endExclusiveMs,
            },
            reportingTimeZone: "UTC",
            capturedAtMs: window.nowMs,
          },
        } as QueryInput & { time: QueryTime }).filters!;
      expect(
        await readNotFoundReport(env, siteId, window, prepare("event")),
      ).toBeNull();
      for (const scope of ["session", "visitor"] as const) {
        const report = await readNotFoundReport(
          env,
          siteId,
          window,
          prepare(scope),
        );
        expect(report?.pages).toEqual(expected.pages);
        expect(report?.entries).toEqual(expected.entries);
      }
    } finally {
      d1.close();
    }
  });

  it("runs event-record pages through the canonical scoped dataset", async () => {
    const { env, d1 } = createSqliteEventEnv();
    const prepared = prepareScopedQuery("event-records", {
      context: siteQueryContext(siteId, "private-dashboard"),
      time: {
        range: {
          startMs: window.startMs,
          endExclusiveMs: window.endExclusiveMs,
        },
        reportingTimeZone: "UTC",
        capturedAtMs: window.nowMs,
      },
      filters: EMPTY_FILTER_DOCUMENT,
      scopePreference: "auto",
    } as QueryInput & { time: QueryTime });

    try {
      const page = await queryEventRecordPageFromD1(
        env,
        siteId,
        window,
        prepared.filters!,
        {
          limit: 50,
          sort: { key: "occurredAt", direction: "desc" },
        },
      );

      expect(page.rows.map((row) => row.eventId)).toEqual([
        "event-other-name",
        "event-1",
      ]);
      expect(d1.calls.at(-1)?.sql).toContain("FROM scope_final_events es");
    } finally {
      d1.close();
    }
  });

  it("preserves long compact event buckets across named, shared and totals readers", async () => {
    const { env, d1 } = createSqliteEventEnv();
    const buckets = buildTimeBuckets(window, "minute");
    const compact = timeBucketCase(buckets, "occurred_at", {
      compactUniform: true,
    }).sql;
    const original = timeBucketCase(buckets, "occurred_at").sql;
    const baseline = {
      ...env,
      DB: {
        prepare(sql: string) {
          return d1.prepare(sql.replaceAll(compact, original));
        },
      } as unknown as D1Database,
    };
    const prepared = prepareScopedQuery("event-trend", {
      context: siteQueryContext(siteId, "private-dashboard"),
      time: {
        range: {
          startMs: window.startMs,
          endExclusiveMs: window.endExclusiveMs,
        },
        reportingTimeZone: "UTC",
        capturedAtMs: window.nowMs,
      },
      filters: filterFixture({ country: "US" }),
      scopePreference: "visitor",
    } as QueryInput & { time: QueryTime }).filters!;
    try {
      for (const filters of [EMPTY_FILTER_DOCUMENT, prepared]) {
        for (const name of [undefined, eventName]) {
          const before = d1.calls.length;
          const actual = await queryEventsTrendFromD1(
            env,
            siteId,
            window,
            "minute",
            filters,
            1,
            name,
          );
          expect(
            d1.calls.slice(before).some((call) => call.sql.includes(compact)),
          ).toBe(true);
          expect(actual).toEqual(
            await queryEventsTrendFromD1(
              baseline,
              siteId,
              window,
              "minute",
              filters,
              1,
              name,
            ),
          );
        }
        expect(
          await queryEventTotalsTrendFromD1(
            env,
            siteId,
            window,
            "minute",
            filters,
          ),
        ).toEqual(
          await queryEventTotalsTrendFromD1(
            baseline,
            siteId,
            window,
            "minute",
            filters,
          ),
        );
        expect(
          await queryEventTypeTrendFromD1(
            env,
            siteId,
            window,
            "minute",
            filters,
            eventName,
          ),
        ).toEqual(
          await queryEventTypeTrendFromD1(
            baseline,
            siteId,
            window,
            "minute",
            filters,
            eventName,
          ),
        );
      }
    } finally {
      d1.close();
    }
  });

  it("uses the event-name index for the all-events trend source", async () => {
    const { env, d1 } = createSqliteEventEnv();

    try {
      await queryEventsTrendFromD1(
        env,
        siteId,
        window,
        "hour",
        EMPTY_FILTER_DOCUMENT,
        5,
        eventName,
      );
      const query = d1.calls[0];
      const plan = d1.database
        .prepare(`EXPLAIN QUERY PLAN ${query?.sql ?? "SELECT 1"}`)
        .all(...(query?.bindings ?? [])) as Array<{ detail: string }>;
      expect(query?.sql).toContain("target_event_name AS");
      expect(query?.sql).not.toContain("TRIM(COALESCE(es.event_name");
      expect(plan.map((row) => row.detail).join("\n")).toContain(
        "idx_events_site_name_time",
      );
    } finally {
      d1.close();
    }
  });

  it("adds a scoped visit source for session-boundary event filters", async () => {
    const { env, d1 } = createSqliteEventEnv();

    try {
      const summary = await queryEventSummaryMetricsFromD1(
        env,
        siteId,
        window,
        filterFixture({ entry: "/entry" }),
      );
      expect(summary.events).toBe(2);
      const query = d1.calls.at(-1);
      expect(query?.sql).toContain("visit_source AS");
      expect(query?.sql).toContain("ROW_NUMBER() OVER");
      expect(query?.bindings.slice(0, 6)).toEqual([
        siteId,
        window.startMs,
        window.endExclusiveMs,
        siteId,
        window.startMs,
        window.endExclusiveMs,
      ]);
    } finally {
      d1.close();
    }
  });

  it("preserves raw event records while attributing source cards to the session entry", async () => {
    const { env, d1 } = createSqliteEventEnv();

    try {
      const [records, overview, trend, fields, cards] = await Promise.all([
        queryEventRecordPageFromD1(env, siteId, window, EMPTY_FILTER_DOCUMENT, {
          limit: 25,
          sort: { key: "occurredAt", direction: "desc" },
          eventName,
        }),
        queryEventTypeOverviewFromD1(
          env,
          siteId,
          window,
          EMPTY_FILTER_DOCUMENT,
          eventName,
          { forceRaw: true },
        ),
        queryEventTypeTrendFromD1(
          env,
          siteId,
          window,
          "hour",
          EMPTY_FILTER_DOCUMENT,
          eventName,
        ),
        queryEventFieldsFromD1(
          env,
          siteId,
          window,
          EMPTY_FILTER_DOCUMENT,
          eventName,
          100,
          { forceRaw: true },
        ),
        queryEventAnalyticsContextCardsFromD1(
          env,
          siteId,
          window,
          EMPTY_FILTER_DOCUMENT,
          100,
          eventName,
        ),
      ]);

      expect(records.rows).toHaveLength(1);
      expect(overview.summary.events).toBe(1);
      expect(overview.summary.shareOfAllEvents).toBe(0.5);
      expect(trend.data.some((point) => point.events === 1)).toBe(true);
      expect(fields).toMatchObject([{ path: "/href", events: 1 }]);
      expect(cards.page.path).toMatchObject([
        { value: "/posts/minecraft-meteor-guide", views: 1 },
      ]);
      expect(records.rows[0]?.referrerHost).toBe("www.google.com");
      expect(cards.source.domain).toMatchObject([{ value: "", views: 1 }]);
      expect(cards.source.link).toMatchObject([{ value: "", views: 1 }]);
      expect(cards.client.browser).toMatchObject([{ value: "Edge", views: 1 }]);
      expect(cards.geo.country).toMatchObject([{ value: "CN", views: 1 }]);
      expect(cards.page.entry).toMatchObject([{ value: "/entry", views: 1 }]);
      expect(cards.page.exit).toMatchObject([{ value: "/exit", views: 1 }]);
      const cardQueries = d1.calls.filter(({ sql }) =>
        sql.includes("\ncard_rows AS"),
      );
      expect(cardQueries).toHaveLength(1);
      const cardQuery = cardQueries[0];
      expect((cardQuery.sql.match(/card_group_\d+ AS \(/g) ?? []).length).toBe(
        4,
      );
      expect(
        (cardQuery.sql.match(/SELECT \* FROM card_group_\d+/g) ?? []).length,
      ).toBe(4);
      const cardPlan = d1.database
        .prepare(`EXPLAIN QUERY PLAN ${cardQuery.sql}`)
        .all(...cardQuery.bindings) as Array<{ detail: string }>;
      const cardPlanDetails = cardPlan.map((row) => row.detail).join("\n");
      expect(cardPlanDetails).toContain("MATERIALIZE filtered_events");
      expect(
        (cardPlanDetails.match(/MATERIALIZE filtered_events/g) ?? []).length,
      ).toBe(1);
      const overviewQuery = d1.calls.find(({ sql }) =>
        sql.includes("overview_card_rows AS"),
      );
      expect(overviewQuery).toBeDefined();
      expect(
        d1.calls.filter(({ sql }) => sql.includes("scoped_summary AS")),
      ).toHaveLength(1);
      expect((overviewQuery?.sql.match(/UNION ALL/g) ?? []).length).toBe(4);
      const plan = d1.database
        .prepare(`EXPLAIN QUERY PLAN ${overviewQuery?.sql ?? "SELECT 1"}`)
        .all(...(overviewQuery?.bindings ?? [])) as Array<{ detail: string }>;
      const planDetails = plan.map((row) => row.detail).join("\n");
      expect(planDetails).toContain("MATERIALIZE filtered_events");
      expect(planDetails).toContain("idx_events_site_name_time");
      expect(planDetails).toContain("idx_events_site_time");
      expect(planDetails.match(/SEARCH v /g) ?? []).toHaveLength(1);
      expect(overviewQuery?.sql).not.toContain("scoped_event_source AS");

      const entryExitPlan = d1.database
        .prepare(`EXPLAIN QUERY PLAN ${cardQuery.sql}`)
        .all(...cardQuery.bindings) as Array<{ detail: string }>;
      expect(entryExitPlan.map((row) => row.detail).join("\n")).toContain(
        "idx_visits_site_pk_session_started_at",
      );
    } finally {
      d1.close();
    }
  });

  it("matches offset ordering with keyset pages for every event-record sort", async () => {
    const { env, d1 } = createSqliteEventEnv();

    try {
      d1.database
        .prepare(
          `INSERT INTO visits (
            visit_id, site_id, visitor_id, session_id, started_at, pathname
          ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "visit-2",
          siteId,
          "visitor-2",
          "session-2",
          eventTime,
          "/pricing",
        );
      d1.database
        .prepare(
          "INSERT INTO fixture_event_names (id, site_id, name) VALUES (?, ?, ?)",
        )
        .run(2, siteId, "Purchase");
      for (const [eventPk, eventId, visitId, eventNameId, occurredAt] of [
        [2, "event-2", "visit-1", 1, eventTime + 1],
        [3, "event-3", "visit-2", 2, eventTime + 1],
        [4, "event-4", "visit-2", 2, eventTime],
      ]) {
        d1.database
          .prepare(
            "INSERT INTO fixture_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            eventPk,
            eventId,
            siteId,
            visitId,
            eventNameId,
            occurredAt,
            occurredAt,
            eventPk,
            1,
            1,
            null,
          );
      }

      for (const sort of [
        { key: "occurredAt", direction: "asc" },
        { key: "occurredAt", direction: "desc" },
        { key: "eventName", direction: "asc" },
        { key: "eventName", direction: "desc" },
        { key: "pathname", direction: "asc" },
        { key: "pathname", direction: "desc" },
      ] as const) {
        const expected = await queryEventRecordPageFromD1(
          env,
          siteId,
          window,
          EMPTY_FILTER_DOCUMENT,
          {
            limit: 20,
            sort,
          },
        );
        const received = [];
        let cursor = null;
        do {
          const page = await queryEventRecordPageFromD1(
            env,
            siteId,
            window,
            EMPTY_FILTER_DOCUMENT,
            {
              limit: 2,
              sort,
              cursor,
            },
          );
          received.push(...page.rows);
          cursor = page.nextCursor;
        } while (cursor);

        expect(received.map((row) => row.eventId)).toEqual(
          expected.rows.map((row) => row.eventId),
        );
      }

      const cursorQuery = d1.calls.at(-1);
      expect(cursorQuery?.sql).not.toContain("OFFSET");
      expect(cursorQuery?.sql).not.toContain("SELECT *");
      expect(cursorQuery?.sql).not.toContain("filtered_events AS");
      expect(cursorQuery?.sql).toContain("FROM event_source es");
      const plan = d1.database
        .prepare(`EXPLAIN QUERY PLAN ${cursorQuery?.sql ?? "SELECT 1"}`)
        .all(...(cursorQuery?.bindings ?? []));
      expect(plan.length).toBeGreaterThan(0);
    } finally {
      d1.close();
    }
  });

  it("uses the event-name index for filtered event records", async () => {
    const { env, d1 } = createSqliteEventEnv();

    try {
      d1.database
        .prepare(
          "UPDATE visits SET user_id = ? WHERE visit_id IN (SELECT visit_id FROM events WHERE event_id = ?)",
        )
        .run("account-42", "event-1");
      const records = await queryEventRecordPageFromD1(
        env,
        siteId,
        window,
        filterFixture({
          query: "",
          sourceLink: "__direct__",
          clientLanguage: "zh-CN",
          clientScreenSize: "1920x1080",
          geoContinent: "Asia",
          geoTimezone: "Asia/Shanghai",
          geoOrganization: "Example Networks",
        }),
        {
          limit: 25,
          sort: { key: "occurredAt", direction: "desc" },
          eventName: ` ${eventName} `,
        },
      );

      expect(records.rows.map((record) => record.eventId)).toEqual(["event-1"]);
      expect(records.rows[0]?.userId).toBe("account-42");
      const query = d1.calls.at(-1);
      const plan = d1.database
        .prepare(`EXPLAIN QUERY PLAN ${query?.sql ?? "SELECT 1"}`)
        .all(...(query?.bindings ?? [])) as Array<{ detail: string }>;
      const planDetails = plan.map((row) => row.detail).join("\n");
      expect(query?.sql).toContain("target_event_name AS");
      expect(query?.sql).not.toContain("TRIM(COALESCE(es.event_name");
      expect(planDetails).toContain("idx_events_site_name_time");
      expect(query?.sql).toContain("v.query_string");
      expect(query?.sql).toContain("v.referrer_url");
      expect(query?.sql).toContain("v.screen_width");
      expect(query?.sql).toContain("v.as_organization");
    } finally {
      d1.close();
    }
  });

  it("executes the funnel plan as one staged SQLite statement", async () => {
    const { env, d1 } = createSqliteEventEnv();

    try {
      const analysis = await queryFunnelAnalysis(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        funnelConfig([
          {
            id: "entry",
            filterDsl: 'page.path eq "/posts/minecraft-meteor-guide"',
          },
          { id: "click", filterDsl: `event.name eq "${eventName}"` },
        ]),
      );

      expect(analysis.progressionScope).toBe("session");
      expect(analysis.summary.totalProgressions).toBe(1);
      expect(analysis.summary.convertedProgressions).toBe(1);
      expect(d1.calls).toHaveLength(1);
      expect(d1.calls[0]?.sql).toContain("reached_0 AS");
      expect(d1.calls[0]?.sql).toContain("reached_1 AS");
    } finally {
      d1.close();
    }
  });

  it("applies page filters to the session scope without removing funnel steps", async () => {
    const { env, d1 } = createSqliteEventEnv();

    try {
      const analysis = await queryFunnelAnalysis(
        env,
        siteId,
        window,
        filterFixture({ path: "/posts/minecraft-meteor-guide" }),
        funnelConfig([
          { id: "entry", filterDsl: 'page.path eq "/entry"' },
          {
            id: "guide",
            filterDsl: 'page.path eq "/posts/minecraft-meteor-guide"',
          },
          { id: "click", filterDsl: `event.name eq "${eventName}"` },
        ]),
      );

      expect(analysis.steps.map((step) => step.sessions)).toEqual([1, 1, 1]);
      expect(analysis.summary).toMatchObject({
        totalProgressions: 1,
        convertedProgressions: 1,
      });
      expect(d1.calls).toHaveLength(1);
    } finally {
      d1.close();
    }
  });

  it("feeds funnel progression from the final scoped relations", async () => {
    const { env, d1 } = createSqliteEventEnv();
    const prepared = prepareScopedQuery("funnel-analysis", {
      context: siteQueryContext(siteId, "private-dashboard"),
      time: {
        range: {
          startMs: window.startMs,
          endExclusiveMs: window.endExclusiveMs,
        },
        reportingTimeZone: "UTC",
        capturedAtMs: window.nowMs,
      },
      filters: filterFixture({ path: "/posts/minecraft-meteor-guide" }),
      scopePreference: "event",
    } as QueryInput & { time: QueryTime });

    try {
      const analysis = await queryFunnelAnalysis(
        env,
        siteId,
        window,
        prepared.filters!,
        funnelConfig([
          {
            id: "guide",
            filterDsl: 'page.path eq "/posts/minecraft-meteor-guide"',
          },
          { id: "click", filterDsl: `event.name eq "${eventName}"` },
        ]),
      );

      expect(analysis.steps.map((step) => step.sessions)).toEqual([1, 1]);
      expect(analysis.summary).toMatchObject({
        totalProgressions: 1,
        convertedProgressions: 1,
      });
      expect(
        d1.calls.some((call) => call.sql.includes("FROM scope_final_visits")),
      ).toBe(true);
      expect(
        d1.calls.some((call) => call.sql.includes("FROM scope_final_events")),
      ).toBe(true);
      expect(d1.calls).toHaveLength(1);
    } finally {
      d1.close();
    }
  });

  it("uses event filters to select funnel sessions before loading page steps", async () => {
    const { env, d1 } = createSqliteEventEnv();
    const filters = normalizeFilterDocument(
      {
        version: 1,
        root: {
          kind: "condition",
          target: { kind: "field", field: "event.name" },
          operator: "eq",
          value: eventName,
        },
      },
      analyticsFilterRegistry,
    );

    try {
      const analysis = await queryFunnelAnalysis(
        env,
        siteId,
        window,
        filters,
        funnelConfig([
          { id: "entry", filterDsl: 'page.path eq "/entry"' },
          { id: "click", filterDsl: `event.name eq "${eventName}"` },
        ]),
      );

      expect(analysis.steps.map((step) => step.sessions)).toEqual([1, 1]);
      expect(d1.calls).toHaveLength(1);
    } finally {
      d1.close();
    }
  });

  it("queries only requested context cards without building session edges", async () => {
    const { env, d1 } = createSqliteEventEnv();

    try {
      const cards = await queryEventAnalyticsContextCardsFromD1(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        100,
        eventName,
        ["path"],
      );

      expect(cards.page.path).toMatchObject([
        { value: "/posts/minecraft-meteor-guide", views: 1 },
      ]);
      expect(cards.page.entry).toEqual([]);
      expect(cards.source.domain).toEqual([]);
      const query = d1.calls.at(-1);
      expect(query?.sql).not.toContain("session_visit_edges");
      expect(query?.sql).toContain("'path' AS cardType");
      expect(query?.sql).not.toContain("'browser' AS cardType");
    } finally {
      d1.close();
    }
  });

  it("derives scoped event entry and exit from the final visit relation", async () => {
    const { env, d1 } = createSqliteEventEnv();
    const prepared = prepareScopedQuery("event-context", {
      context: siteQueryContext(siteId, "private-dashboard"),
      time: {
        range: {
          startMs: window.startMs,
          endExclusiveMs: window.endExclusiveMs,
        },
        reportingTimeZone: "UTC",
        capturedAtMs: window.nowMs,
      },
      filters: filterFixture({ path: "/posts/minecraft-meteor-guide" }),
      scopePreference: "event",
    } as QueryInput & { time: QueryTime });

    try {
      const cards = await queryEventAnalyticsContextCardsFromD1(
        env,
        siteId,
        window,
        prepared.filters!,
        100,
        eventName,
        ["entry", "exit"],
      );

      expect(cards.page.entry).toMatchObject([
        { value: "/posts/minecraft-meteor-guide" },
      ]);
      expect(cards.page.exit).toMatchObject([
        { value: "/posts/minecraft-meteor-guide" },
      ]);
      expect(d1.calls.at(-1)?.sql).toContain("INNER JOIN scope_final_visits v");
    } finally {
      d1.close();
    }
  });

  it("keeps all four final relations aligned for Event and Visitor scopes", () => {
    const { env, d1 } = createSqliteEventEnv();
    const visitorPrepared = prepareScopedQuery("overview", {
      context: siteQueryContext(siteId, "private-dashboard"),
      time: {
        range: {
          startMs: window.startMs,
          endExclusiveMs: window.endExclusiveMs,
        },
        reportingTimeZone: "UTC",
        capturedAtMs: window.nowMs,
      },
      filters: filterFixture({ path: "/posts/minecraft-meteor-guide" }),
      scopePreference: "visitor",
    } as QueryInput & { time: QueryTime });

    try {
      const visitorDataset = compileScopedDatasetSql({
        filters: visitorPrepared.filters!,
        plan: visitorPrepared.scopePlan!,
        siteIds: [siteId],
        window,
      });
      const visitorCounts = d1.database
        .prepare(
          `
          WITH ${visitorDataset.ctes}
          SELECT
            (SELECT count(*) FROM ${visitorDataset.visitRelation}) AS visits,
            (SELECT count(*) FROM ${visitorDataset.eventRelation}) AS events,
            (SELECT count(*) FROM ${visitorDataset.sessionRelation}) AS sessions,
            (SELECT count(*) FROM ${visitorDataset.visitorRelation}) AS visitors
        `,
        )
        .get(...visitorDataset.bindings.map(({ value }) => value)) as Record<
        string,
        number
      >;

      expect(visitorCounts).toEqual({
        visits: 3,
        events: 2,
        sessions: 1,
        visitors: 1,
      });

      const eventPrepared = prepareScopedQuery("overview", {
        context: siteQueryContext(siteId, "private-dashboard"),
        time: {
          range: {
            startMs: window.startMs,
            endExclusiveMs: window.endExclusiveMs,
          },
          reportingTimeZone: "UTC",
          capturedAtMs: window.nowMs,
        },
        filters: filterFixture({ path: "/posts/minecraft-meteor-guide" }),
        scopePreference: "event",
      } as QueryInput & { time: QueryTime });
      const eventDataset = compileScopedDatasetSql({
        filters: eventPrepared.filters!,
        plan: eventPrepared.scopePlan!,
        siteIds: [siteId],
        window,
      });
      const eventCounts = d1.database
        .prepare(
          `
          WITH ${eventDataset.ctes}
          SELECT
            (SELECT count(*) FROM ${eventDataset.visitRelation}) AS visits,
            (SELECT count(*) FROM ${eventDataset.eventRelation}) AS events,
            (SELECT count(*) FROM ${eventDataset.sessionRelation}) AS sessions,
            (SELECT count(*) FROM ${eventDataset.visitorRelation}) AS visitors
        `,
        )
        .get(...eventDataset.bindings.map(({ value }) => value)) as Record<
        string,
        number
      >;

      expect(eventCounts).toEqual({
        visits: 1,
        events: 2,
        sessions: 1,
        visitors: 1,
      });
    } finally {
      d1.close();
    }
  });

  it("includes an entity represented only by an in-window custom event", async () => {
    const { env, d1 } = createSqliteEventEnv();
    const eventOnlyVisitStart = window.startMs - 2 * 60 * 60 * 1000;
    d1.database
      .prepare(
        `INSERT INTO visits (
          visit_id, site_id, visitor_id, session_id, started_at, pathname
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "visit-event-only",
        siteId,
        "visitor-event-only",
        "session-event-only",
        eventOnlyVisitStart,
        "/outside-window",
      );
    d1.database
      .prepare(
        "INSERT INTO fixture_event_names (id, site_id, name) VALUES (?, ?, ?)",
      )
      .run(100, siteId, "event_only_type");
    d1.database
      .prepare(
        "INSERT INTO fixture_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        2,
        "event-only",
        siteId,
        "visit-event-only",
        100,
        eventTime,
        eventTime,
        1,
        1,
        1,
        null,
      );

    try {
      const prepared = prepareScopedQuery("overview", {
        context: siteQueryContext(siteId, "private-dashboard"),
        time: {
          range: {
            startMs: window.startMs,
            endExclusiveMs: window.endExclusiveMs,
          },
          reportingTimeZone: "UTC",
          capturedAtMs: window.nowMs,
        },
        filters: normalizeFilterDocument(
          {
            version: 1,
            root: {
              kind: "condition",
              target: { kind: "field", field: "event.name" },
              operator: "eq",
              value: "event_only_type",
            },
          },
          analyticsFilterRegistry,
        ),
        scopePreference: "visitor",
      } as QueryInput & { time: QueryTime });
      const dataset = compileScopedDatasetSql({
        filters: prepared.filters!,
        plan: prepared.scopePlan!,
        siteIds: [siteId],
        window,
      });
      const counts = d1.database
        .prepare(
          `
          WITH ${dataset.ctes}
          SELECT
            (SELECT count(*) FROM ${dataset.visitRelation}) AS visits,
            (SELECT count(*) FROM ${dataset.eventRelation}) AS events,
            (SELECT count(*) FROM ${dataset.sessionRelation}) AS sessions,
            (SELECT count(*) FROM ${dataset.visitorRelation}) AS visitors
        `,
        )
        .get(...dataset.bindings.map(({ value }) => value)) as Record<
        string,
        number
      >;

      expect(counts).toEqual({
        visits: 0,
        events: 1,
        sessions: 1,
        visitors: 1,
      });

      const sessionFilters = preparedJourneyFilters(
        "sessions",
        prepared.filters!,
      );
      const visitorFilters = preparedJourneyFilters(
        "visitors",
        prepared.filters!,
      );
      const sessions = await querySessionListPageFromD1(
        env,
        siteId,
        window,
        sessionFilters,
        {
          limit: 1,
          sort: { key: "startedAt", direction: "desc" },
        },
      );
      expect(sessions.rows).toMatchObject([
        { sessionId: "session-event-only", views: 0, events: 1 },
      ]);
      const sessionQuery = d1.calls.at(-1)!;
      const sessionBaseline =
        sessionQuery.sql.slice(
          0,
          sessionQuery.sql.indexOf("page_metrics AS NOT MATERIALIZED ("),
        ) +
        buildSessionAggregationSql({
          browserVersionExpression: browserMajorVersionExpr(),
          orderBy: "startedAt DESC, sessionId ASC",
          limitOffset: "LIMIT ?",
        });
      expect(sessions.rows).toEqual(
        d1.database
          .prepare(sessionBaseline)
          .all(...sessionQuery.bindings)
          .map(mapSessionRow),
      );
      const visitors = await queryVisitorListPageFromD1(
        env,
        siteId,
        window,
        visitorFilters,
        {
          limit: 1,
          sort: { key: "lastSeenAt", direction: "desc" },
        },
      );
      expect(visitors.rows).toMatchObject([
        { visitorId: "visitor-event-only", views: 0, events: 1 },
      ]);
      const visitorQuery = d1.calls.at(-1)!;
      const visitorBaseline =
        visitorQuery.sql.slice(
          0,
          visitorQuery.sql.indexOf("page_metrics AS NOT MATERIALIZED ("),
        ) +
        buildVisitorAggregationSql({
          browserVersionExpression: browserMajorVersionExpr(),
          orderBy: "lastSeenAt DESC, visitorId ASC",
          limitOffset: "LIMIT ?",
        });
      expect(visitors.rows).toEqual(
        d1.database
          .prepare(visitorBaseline)
          .all(...visitorQuery.bindings)
          .map(mapVisitorRow),
      );
    } finally {
      d1.close();
    }
  });

  it("skips unused event overview breakdowns without changing summary metrics", async () => {
    const { env, d1 } = createSqliteEventEnv();

    try {
      const overview = await queryEventTypeOverviewFromD1(
        env,
        siteId,
        window,
        EMPTY_FILTER_DOCUMENT,
        eventName,
        { includeBreakdowns: false, forceRaw: true },
      );

      expect(overview.summary).toMatchObject({
        events: 1,
        eventTypes: 1,
        shareOfAllEvents: 0.5,
      });
      expect(overview.breakdowns).toEqual({
        pages: [],
        countries: [],
        devices: [],
        browsers: [],
      });
      const query = d1.calls.at(-1);
      expect(query?.sql).not.toContain("'page' AS cardType");
      expect(query?.sql).not.toContain("'country' AS cardType");
    } finally {
      d1.close();
    }
  });

  it("keeps the scoped event source when overview filters affect share metrics", async () => {
    const { env, d1 } = createSqliteEventEnv();

    try {
      await queryEventTypeOverviewFromD1(
        env,
        siteId,
        window,
        filterFixture({ path: "/posts/minecraft-meteor-guide" }),
        eventName,
        { includeBreakdowns: false, forceRaw: true },
      );

      const query = d1.calls.at(-1);
      expect(query?.sql).toContain("scoped_event_source AS");
      expect(query?.sql).toContain("TRIM(COALESCE(es.pathname, '')) = ?");
    } finally {
      d1.close();
    }
  });

  it("keeps complete journey aggregates after a visit filter matches", async () => {
    const { env, d1 } = createSqliteEventEnv();

    try {
      d1.database
        .prepare(
          `INSERT INTO visits (
            visit_id, site_id, visitor_id, session_id, started_at, pathname
          ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "visit-other-session",
          siteId,
          "visitor-1",
          "session-2",
          eventTime + 2,
          "/other",
        );

      const filter = filterFixture({ path: "/posts/minecraft-meteor-guide" });
      const sessionFilters = preparedJourneyFilters("sessions", filter);
      const visitorFilters = preparedJourneyFilters("visitors", filter);
      const sessions = await querySessionsFromD1(
        env,
        siteId,
        window,
        sessionFilters,
        10,
      );
      const visitors = await queryVisitorsFromD1(
        env,
        siteId,
        window,
        visitorFilters,
        10,
      );
      const sessionPage = await querySessionListPageFromD1(
        env,
        siteId,
        window,
        sessionFilters,
        {
          limit: 10,
          sort: { key: "startedAt", direction: "asc" },
        },
      );
      const visitorPage = await queryVisitorListPageFromD1(
        env,
        siteId,
        window,
        visitorFilters,
        {
          limit: 10,
          sort: { key: "firstSeenAt", direction: "asc" },
        },
      );

      expect(sessions).toMatchObject([
        {
          sessionId: "session-1",
          views: 3,
          entryPath: "/entry",
          exitPath: "/exit",
        },
      ]);
      expect(visitors).toMatchObject([
        {
          visitorId: "visitor-1",
          views: 4,
          sessions: 2,
          firstSeenAt: eventTime - 2,
          lastSeenAt: eventTime + 2,
        },
      ]);
      expect(sessionPage.rows).toEqual(sessions);
      expect(visitorPage.rows).toEqual(visitors);
    } finally {
      d1.close();
    }
  });

  it("applies generic event filters to journey entities", async () => {
    const { env, d1 } = createSqliteEventEnv();
    const filters = normalizeFilterDocument(
      {
        version: 1,
        root: {
          kind: "and",
          children: [
            {
              kind: "condition",
              target: { kind: "field", field: "event.name" },
              operator: "eq",
              value: eventName,
            },
            {
              kind: "condition",
              target: { kind: "event-payload", path: "/href" },
              operator: "contains",
              value: "example.test",
            },
          ],
        },
      },
      analyticsFilterRegistry,
    );

    try {
      const sessionFilters = preparedJourneyFilters("sessions", filters);
      const visitorFilters = preparedJourneyFilters("visitors", filters);
      const [sessions, visitors] = await Promise.all([
        querySessionsFromD1(env, siteId, window, sessionFilters, 10),
        queryVisitorsFromD1(env, siteId, window, visitorFilters, 10),
      ]);

      expect(sessions).toMatchObject([{ sessionId: "session-1", views: 3 }]);
      expect(visitors).toMatchObject([
        { visitorId: "visitor-1", views: 3, sessions: 1 },
      ]);
      expect(d1.calls.every(({ sql }) => sql.includes("EXISTS ("))).toBe(true);
      expect(
        d1.calls.every(
          ({ sql }) =>
            sql.includes("scope_raw_events") && sql.includes("e.event_name"),
        ),
      ).toBe(true);
      expect(
        d1.calls.every(
          ({ sql }) =>
            sql.includes("scope_raw_events") && sql.includes("e.event_pk"),
        ),
      ).toBe(true);
      expect(
        d1.calls.every(
          ({ sql }) =>
            !sql.includes("event_filter_source") &&
            !sql.includes("visit_source.event_name"),
        ),
      ).toBe(true);
    } finally {
      d1.close();
    }
  });

  it("preserves search membership and full entity attributes against the legacy aggregation", async () => {
    const { env, d1 } = createSqliteEventEnv();
    try {
      const filter = filterFixture({ path: "/posts/minecraft-meteor-guide" });
      const sessionFilters = preparedJourneyFilters("sessions", filter);
      const visitorFilters = preparedJourneyFilters("visitors", filter);
      const sessions = await querySessionListPageFromD1(
        env,
        siteId,
        window,
        sessionFilters,
        {
          limit: 1,
          sort: { key: "views", direction: "desc" },
          search: "entry",
        },
      );
      expect(sessions.rows).toHaveLength(1);
      const s = d1.calls.at(-1)!;
      const oldSessions =
        s.sql.slice(0, s.sql.indexOf("page_metrics AS NOT MATERIALIZED (")) +
        buildSessionAggregationSql({
          searchWhere:
            "AND fv.session_id IN (SELECT session_id FROM session_search_entities)",
          browserVersionExpression: browserMajorVersionExpr(),
          orderBy: sessionListOrderBy({ key: "views", direction: "desc" }),
          limitOffset: "LIMIT ?",
        });
      expect(sessions.rows).toEqual(
        d1.database
          .prepare(oldSessions)
          .all(...s.bindings)
          .map(mapSessionRow),
      );
      expect(sessions.rows[0]?.views).toBe(3);
      const visitors = await queryVisitorListPageFromD1(
        env,
        siteId,
        window,
        visitorFilters,
        {
          limit: 1,
          sort: { key: "views", direction: "desc" },
          search: "entry",
        },
      );
      expect(visitors.rows).toHaveLength(1);
      const v = d1.calls.at(-1)!;
      const oldVisitors =
        v.sql.slice(0, v.sql.indexOf("page_metrics AS NOT MATERIALIZED (")) +
        buildVisitorAggregationSql({
          searchWhere:
            "AND fv.visitor_id IN (SELECT visitor_id FROM visitor_search_entities)",
          browserVersionExpression: browserMajorVersionExpr(),
          orderBy: visitorListOrderBy({ key: "views", direction: "desc" }),
          limitOffset: "LIMIT ?",
        });
      expect(visitors.rows).toEqual(
        d1.database
          .prepare(oldVisitors)
          .all(...v.bindings)
          .map(mapVisitorRow),
      );
      expect(visitors.rows[0]?.views).toBe(3);
    } finally {
      d1.close();
    }
  });
  it("keeps the original journey aggregation path without filters", async () => {
    const { env, d1 } = createSqliteEventEnv();

    try {
      await querySessionsFromD1(env, siteId, window, EMPTY_FILTER_DOCUMENT, 10);
      expect(d1.calls.at(-1)?.sql).not.toContain("matched_sessions AS");

      await queryVisitorsFromD1(env, siteId, window, EMPTY_FILTER_DOCUMENT, 10);
      expect(d1.calls.at(-1)?.sql).not.toContain("matched_visitors AS");
    } finally {
      d1.close();
    }
  });

  it("matches Journey offset ordering with keyset pages for every list sort", async () => {
    const { env, d1 } = createSqliteEventEnv();

    try {
      for (const [visitId, visitorId, sessionId, startedAt] of [
        ["visit-2", "visitor-2", "session-2", eventTime],
        ["visit-3", "visitor-2", "session-2", eventTime + 2],
        ["visit-4", "visitor-3", "session-3", eventTime + 2],
      ] as const) {
        d1.database
          .prepare(
            `INSERT INTO visits (
              visit_id, site_id, visitor_id, session_id, started_at, pathname
            ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(visitId, siteId, visitorId, sessionId, startedAt, "/pricing");
      }

      // The first valid coordinate pair must be taken from one witness,
      // not from independent min/max values. Include ties, invalid and
      // partially missing pairs, and a session with no valid pair.
      d1.database.exec(`
        UPDATE visits SET latitude=91, longitude=10 WHERE visit_id='visit-2';
        UPDATE visits SET latitude=0, longitude=180 WHERE visit_id='visit-3';
        UPDATE visits SET latitude=10, longitude=NULL WHERE visit_id='visit-4';
      `);
      d1.database
        .prepare(
          "INSERT INTO visits(visit_id,site_id,visitor_id,session_id,started_at,pathname,latitude,longitude,user_id,user_name) VALUES(?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          "visit-3-tie",
          siteId,
          "visitor-2",
          "session-2",
          eventTime + 2,
          "/tie",
          45,
          -90,
          "known",
          "Named user",
        );

      for (const sort of [
        { key: "firstSeenAt", direction: "asc" },
        { key: "firstSeenAt", direction: "desc" },
        { key: "lastSeenAt", direction: "asc" },
        { key: "lastSeenAt", direction: "desc" },
        { key: "sessions", direction: "asc" },
        { key: "sessions", direction: "desc" },
        { key: "views", direction: "asc" },
        { key: "views", direction: "desc" },
      ] as const) {
        await queryVisitorsFromD1(
          env,
          siteId,
          window,
          EMPTY_FILTER_DOCUMENT,
          20,
          undefined,
          sort,
        );
        const captured = d1.calls.at(-1)!;
        const boundary = captured.sql.indexOf(
          "page_metrics AS NOT MATERIALIZED (",
        );
        expect(boundary).toBeGreaterThan(0);
        const pageProjection = captured.sql.slice(
          boundary,
          captured.sql.indexOf("page_entities AS MATERIALIZED (", boundary),
        );
        expect(pageProjection).toContain("MAX(started_at) AS lastSeenAt");
        expect(pageProjection.includes("MIN(started_at) AS firstSeenAt")).toBe(
          sort.key === "firstSeenAt",
        );
        expect(pageProjection.includes("AS views")).toBe(sort.key === "views");
        expect(pageProjection.includes("COUNT(DISTINCT")).toBe(
          sort.key === "sessions",
        );
        const baseline =
          captured.sql.slice(0, boundary) +
          buildVisitorAggregationSql({
            browserVersionExpression: browserMajorVersionExpr(),
            orderBy: visitorListOrderBy(sort),
            limitOffset: "LIMIT ?",
          });
        const expected = d1.database
          .prepare(baseline)
          .all(...captured.bindings)
          .map(mapVisitorRow);
        const received = [];
        let cursor = null;
        do {
          const page = await queryVisitorListPageFromD1(
            env,
            siteId,
            window,
            EMPTY_FILTER_DOCUMENT,
            { limit: 2, sort, cursor },
          );
          received.push(...page.rows);
          cursor = page.nextCursor;
        } while (cursor);
        expect(received).toEqual(expected);
      }

      for (const sort of [
        { key: "startedAt", direction: "asc" },
        { key: "startedAt", direction: "desc" },
        { key: "durationMs", direction: "asc" },
        { key: "durationMs", direction: "desc" },
        { key: "views", direction: "asc" },
        { key: "views", direction: "desc" },
      ] as const) {
        await querySessionsFromD1(
          env,
          siteId,
          window,
          EMPTY_FILTER_DOCUMENT,
          20,
          undefined,
          sort,
        );
        const captured = d1.calls.at(-1)!;
        const boundary = captured.sql.indexOf(
          "page_metrics AS NOT MATERIALIZED (",
        );
        expect(boundary).toBeGreaterThan(0);
        const pageProjection = captured.sql.slice(
          boundary,
          captured.sql.indexOf("page_entities AS MATERIALIZED (", boundary),
        );
        expect(pageProjection).toContain("MIN(started_at) AS startedAt");
        expect(pageProjection.includes("AS totalDurationMs")).toBe(
          sort.key === "durationMs",
        );
        expect(pageProjection.includes("AS views")).toBe(sort.key === "views");
        const baseline =
          captured.sql.slice(0, boundary) +
          buildSessionAggregationSql({
            browserVersionExpression: browserMajorVersionExpr(),
            orderBy: sessionListOrderBy(sort),
            limitOffset: "LIMIT ?",
          });
        const expected = d1.database
          .prepare(baseline)
          .all(...captured.bindings)
          .map(mapSessionRow);
        const received = [];
        let cursor = null;
        do {
          const page = await querySessionListPageFromD1(
            env,
            siteId,
            window,
            EMPTY_FILTER_DOCUMENT,
            { limit: 2, sort, cursor },
          );
          received.push(...page.rows);
          cursor = page.nextCursor;
        } while (cursor);
        expect(received).toEqual(expected);
        expect(captured.sql).toContain("AS last_rank");
        expect(captured.sql).not.toContain("geo_ranked AS");
        expect(captured.sql).not.toContain("geo_first AS");
        expect(
          received.find((row) => row.sessionId === "session-2"),
        ).toMatchObject({
          latitude: 0,
          longitude: 180,
          exitPath: "/tie",
          userId: "known",
          userName: "Named user",
        });
        expect(
          received.find((row) => row.sessionId === "session-3"),
        ).toMatchObject({
          latitude: null,
          longitude: null,
        });
      }

      const cursorQuery = d1.calls.at(-1);
      expect(cursorQuery?.sql).not.toContain("OFFSET");
      const plan = d1.database
        .prepare(`EXPLAIN QUERY PLAN ${cursorQuery?.sql ?? "SELECT 1"}`)
        .all(...(cursorQuery?.bindings ?? []));
      expect(plan.length).toBeGreaterThan(0);
    } finally {
      d1.close();
    }
  });

  it("freezes the four final relations for cross-observation filter semantics", () => {
    const { d1 } = createSqliteEventEnv();
    seedFilterSemanticsTruthFixture(d1);

    const page = truthCondition("page.path", "/pricing");
    const purchase = truthCondition("event.name", "truth_purchase");
    const pageAndPurchase: FilterExpression = {
      kind: "and",
      children: [page, purchase],
    };
    const pageOrPurchase: FilterExpression = {
      kind: "or",
      children: [page, purchase],
    };
    const notPurchase: FilterExpression = {
      kind: "not",
      child: purchase,
    };
    const eventAndPro: FilterExpression = {
      kind: "and",
      children: [
        truthCondition("event.name", "truth_other"),
        truthPayload("pro"),
      ],
    };

    try {
      expect(readTruthRelationIds(d1, page, "event")).toEqual({
        visits: [
          "truth-cross-pricing",
          "truth-multi-pricing",
          "truth-pricing",
          "truth-visitor-pricing",
        ],
        events: ["truth-purchase-outside"],
        sessions: [
          "truth-session-cross",
          "truth-session-multi",
          "truth-session-outside",
          "truth-session-pricing",
          "truth-session-visitor-a",
        ],
        visitors: [
          "truth-visitor-a",
          "truth-visitor-d",
          "truth-visitor-e",
          "truth-visitor-f",
          "truth-visitor-g",
        ],
      });
      expect(readTruthRelationIds(d1, purchase, "event")).toEqual({
        visits: [
          "truth-checkout",
          "truth-cross-event",
          "truth-home",
          "truth-visitor-event",
        ],
        events: [
          "truth-purchase-cross",
          "truth-purchase-free",
          "truth-purchase-home",
          "truth-purchase-outside",
          "truth-purchase-visitor",
        ],
        sessions: [
          "truth-session-checkout",
          "truth-session-cross",
          "truth-session-home",
          "truth-session-outside",
          "truth-session-visitor-b",
        ],
        visitors: [
          "truth-visitor-b",
          "truth-visitor-c",
          "truth-visitor-d",
          "truth-visitor-e",
          "truth-visitor-f",
        ],
      });
      expect(readTruthRelationIds(d1, pageAndPurchase, "event")).toEqual({
        visits: [],
        events: ["truth-purchase-outside"],
        sessions: ["truth-session-outside"],
        visitors: ["truth-visitor-d"],
      });
      expect(readTruthRelationIds(d1, pageOrPurchase, "event")).toEqual({
        visits: [
          "truth-checkout",
          "truth-cross-event",
          "truth-cross-pricing",
          "truth-home",
          "truth-multi-pricing",
          "truth-pricing",
          "truth-visitor-event",
          "truth-visitor-pricing",
        ],
        events: [
          "truth-purchase-cross",
          "truth-purchase-free",
          "truth-purchase-home",
          "truth-purchase-outside",
          "truth-purchase-visitor",
        ],
        sessions: [
          "truth-session-checkout",
          "truth-session-cross",
          "truth-session-home",
          "truth-session-multi",
          "truth-session-outside",
          "truth-session-pricing",
          "truth-session-visitor-a",
          "truth-session-visitor-b",
        ],
        visitors: [
          "truth-visitor-a",
          "truth-visitor-b",
          "truth-visitor-c",
          "truth-visitor-d",
          "truth-visitor-e",
          "truth-visitor-f",
          "truth-visitor-g",
        ],
      });
      expect(readTruthRelationIds(d1, notPurchase, "event")).toEqual({
        visits: ["truth-checkout"],
        events: ["truth-other-pro"],
        sessions: ["truth-session-checkout"],
        visitors: ["truth-visitor-c"],
      });
      expect(readTruthRelationIds(d1, eventAndPro, "event")).toEqual({
        visits: ["truth-checkout"],
        events: ["truth-other-pro"],
        sessions: ["truth-session-checkout"],
        visitors: ["truth-visitor-c"],
      });

      expect(readTruthRelationIds(d1, pageAndPurchase, "session")).toEqual({
        visits: ["truth-cross-event", "truth-cross-pricing"],
        events: ["truth-purchase-cross", "truth-purchase-outside"],
        sessions: ["truth-session-cross", "truth-session-outside"],
        visitors: ["truth-visitor-d", "truth-visitor-e"],
      });
      expect(readTruthRelationIds(d1, page, "session")).toEqual({
        visits: [
          "truth-cross-event",
          "truth-cross-pricing",
          "truth-multi-home",
          "truth-multi-pricing",
          "truth-pricing",
          "truth-visitor-pricing",
        ],
        events: ["truth-purchase-cross", "truth-purchase-outside"],
        sessions: [
          "truth-session-cross",
          "truth-session-multi",
          "truth-session-outside",
          "truth-session-pricing",
          "truth-session-visitor-a",
        ],
        visitors: [
          "truth-visitor-a",
          "truth-visitor-d",
          "truth-visitor-e",
          "truth-visitor-f",
          "truth-visitor-g",
        ],
      });
      expect(readTruthRelationIds(d1, notPurchase, "session")).toEqual({
        visits: [
          "truth-multi-home",
          "truth-multi-pricing",
          "truth-pricing",
          "truth-visitor-pricing",
        ],
        events: [],
        sessions: [
          "truth-session-multi",
          "truth-session-pricing",
          "truth-session-visitor-a",
        ],
        visitors: ["truth-visitor-a", "truth-visitor-f", "truth-visitor-g"],
      });

      const neq = readTruthRelationIds(
        d1,
        {
          kind: "condition",
          target: { kind: "field", field: "page.path" as never },
          operator: "neq",
          value: "/home",
        },
        "session",
      );
      const notEq = readTruthRelationIds(
        d1,
        {
          kind: "not",
          child: truthCondition("page.path", "/home"),
        },
        "session",
      );
      expect(neq.visits).toContain("truth-multi-pricing");
      expect(neq.sessions).toContain("truth-session-multi");
      expect(notEq.visits).not.toContain("truth-multi-pricing");
      expect(notEq.sessions).not.toContain("truth-session-multi");

      expect(readTruthRelationIds(d1, pageAndPurchase, "visitor")).toEqual({
        visits: [
          "truth-cross-event",
          "truth-cross-pricing",
          "truth-visitor-event",
          "truth-visitor-pricing",
        ],
        events: [
          "truth-purchase-cross",
          "truth-purchase-outside",
          "truth-purchase-visitor",
        ],
        sessions: [
          "truth-session-cross",
          "truth-session-outside",
          "truth-session-visitor-a",
          "truth-session-visitor-b",
        ],
        visitors: ["truth-visitor-d", "truth-visitor-e", "truth-visitor-f"],
      });
      expect(readTruthRelationIds(d1, notPurchase, "visitor")).toEqual({
        visits: ["truth-multi-home", "truth-multi-pricing", "truth-pricing"],
        events: [],
        sessions: ["truth-session-multi", "truth-session-pricing"],
        visitors: ["truth-visitor-a", "truth-visitor-g"],
      });
    } finally {
      d1.close();
    }
  });

  it("keeps audience adapters in filter-result parity", () => {
    const { d1 } = createSqliteEventEnv();
    seedFilterSemanticsTruthFixture(d1);

    try {
      const pageResults = (
        ["private-dashboard", "api-v1", "public-share"] as const
      ).map((audience) =>
        readTruthRelationIds(
          d1,
          truthCondition("page.path", "/pricing"),
          "event",
          audience,
        ),
      );
      expect(pageResults[1]).toEqual(pageResults[0]);
      expect(pageResults[2]).toEqual(pageResults[0]);
      expect(
        pageResults.map(({ visits, events, sessions, visitors }) => ({
          visits: visits.length,
          events: events.length,
          sessions: sessions.length,
          visitors: visitors.length,
        })),
      ).toEqual([
        { visits: 4, events: 1, sessions: 5, visitors: 5 },
        { visits: 4, events: 1, sessions: 5, visitors: 5 },
        { visits: 4, events: 1, sessions: 5, visitors: 5 },
      ]);

      const privateEvent = readTruthRelationIds(
        d1,
        truthCondition("event.name", "truth_purchase"),
        "event",
        "private-dashboard",
      );
      expect(
        readTruthRelationIds(
          d1,
          truthCondition("event.name", "truth_purchase"),
          "event",
          "api-v1",
        ),
      ).toEqual(privateEvent);
    } finally {
      d1.close();
    }
  });
});
