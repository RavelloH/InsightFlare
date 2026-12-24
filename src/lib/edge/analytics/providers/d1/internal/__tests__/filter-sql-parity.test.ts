// @vitest-environment node
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { compileFilterDocument } from "@/lib/edge/analytics/providers/d1/internal/filter-compiler";
import { composeBoundCtes } from "@/lib/edge/analytics/providers/d1/internal/filter-qualification";
import { compileCollectionSqlQualification } from "@/lib/edge/analytics/providers/d1/internal/filter-sql-collections";
import {
  analyticsFilterRegistry,
  evaluateFilterDocument,
  type FilterEvaluationDataset,
  type FilterEvaluationEntity,
  parseFilterDsl,
} from "@/lib/filter-contract";

interface VisitFixture {
  readonly visit_id: string;
  readonly session_id: string;
  readonly visitor_id: string;
  readonly pathname: string;
  readonly country: string | null;
  readonly city: string | null;
  readonly referrer_host: string | null;
  readonly user_id: string | null;
  readonly user_name: string | null;
  readonly perf_lcp_ms: number | null;
  readonly started_at: number;
  readonly duration_ms: number | null;
}

interface EventFixture {
  readonly event_pk: number;
  readonly event_id: string;
  readonly visit_id: string;
  readonly session_id: string;
  readonly visitor_id: string;
  readonly pathname: string;
  readonly country: string | null;
  readonly city: string | null;
  readonly referrer_host: string | null;
  readonly user_id: string | null;
  readonly user_name: string | null;
  readonly perf_lcp_ms: number | null;
  readonly event_name: string;
  readonly event_system: 0 | 1;
  readonly event_source: string;
  readonly occurred_at: number;
}

const VISITS: readonly VisitFixture[] = [
  // s1: mixed-case US / San Francisco, direct referrer (""), anonymous (NULL user_id), NULL lcpMs
  {
    visit_id: "v1",
    session_id: "s1",
    visitor_id: "u1",
    pathname: "/landing",
    country: "US",
    city: "San Francisco",
    referrer_host: "",
    user_id: null,
    user_name: null,
    perf_lcp_ms: null,
    started_at: 10,
    duration_ms: 100,
  },
  {
    visit_id: "v2",
    session_id: "s1",
    visitor_id: "u1",
    pathname: "/pricing",
    country: "  ca ",
    city: "Toronto",
    referrer_host: "Docs.Example.COM",
    user_id: "alice",
    user_name: "Alice Smith",
    perf_lcp_ms: 1800,
    started_at: 20,
    duration_ms: 200,
  },
  // s2: GB / London, mixed-case Example.COM, identified user "alice", high lcpMs
  {
    visit_id: "v3",
    session_id: "s2",
    visitor_id: "u2",
    pathname: "/home",
    country: "GB",
    city: "London",
    referrer_host: "Example.COM",
    user_id: "alice",
    user_name: "Alice Smith",
    perf_lcp_ms: 3200,
    started_at: 30,
    duration_ms: 300,
  },
  {
    visit_id: "v4",
    session_id: "s2",
    visitor_id: "u2",
    pathname: "/checkout",
    country: "DE",
    city: "Berlin",
    referrer_host: "",
    user_id: "bob",
    user_name: "Bob Jones",
    perf_lcp_ms: 900,
    started_at: 40,
    duration_ms: null,
  },
  // s3: lowercase us / san francisco, google.com, empty string user_id (""), low lcpMs
  {
    visit_id: "v5",
    session_id: "s3",
    visitor_id: "u3",
    pathname: "/blog",
    country: "us",
    city: "san francisco",
    referrer_host: "google.com",
    user_id: "",
    user_name: "",
    perf_lcp_ms: 1200,
    started_at: 50,
    duration_ms: 150,
  },
  // s4: NULL geo/referrer/user_id (simulates missing/unpopulated visit fields)
  {
    visit_id: "v6",
    session_id: "s4",
    visitor_id: "u4",
    pathname: "/empty",
    country: null,
    city: null,
    referrer_host: null,
    user_id: null,
    user_name: null,
    perf_lcp_ms: null,
    started_at: 60,
    duration_ms: null,
  },
  // s5: whitespace-only user_id vs empty string
  {
    visit_id: "v7",
    session_id: "s5",
    visitor_id: "u5",
    pathname: "/space",
    country: "  US  ",
    city: "  SAN FRANCISCO ",
    referrer_host: "  ",
    user_id: "   ",
    user_name: "   ",
    perf_lcp_ms: 2500,
    started_at: 70,
    duration_ms: 50,
  },
];

const EVENTS: readonly EventFixture[] = [
  // Custom event on s1
  {
    event_pk: 1,
    event_id: "e1",
    visit_id: "v1",
    session_id: "s1",
    visitor_id: "u1",
    pathname: "/landing",
    country: "US",
    city: "San Francisco",
    referrer_host: "",
    user_id: null,
    user_name: null,
    perf_lcp_ms: null,
    event_name: "purchase",
    event_system: 0,
    event_source: "browser",
    occurred_at: 15,
  },
  // System event on s2 (event.name must behave as NULL)
  {
    event_pk: 2,
    event_id: "e2",
    visit_id: "v3",
    session_id: "s2",
    visitor_id: "u2",
    pathname: "/home",
    country: "GB",
    city: "London",
    referrer_host: "Example.COM",
    user_id: "alice",
    user_name: "Alice Smith",
    perf_lcp_ms: 3200,
    event_name: "page_leave",
    event_system: 1,
    event_source: "browser",
    occurred_at: 35,
  },
  // Custom event on s3
  {
    event_pk: 3,
    event_id: "e3",
    visit_id: "v5",
    session_id: "s3",
    visitor_id: "u3",
    pathname: "/blog",
    country: "us",
    city: "san francisco",
    referrer_host: "google.com",
    user_id: "",
    user_name: "",
    perf_lcp_ms: 1200,
    event_name: "signup",
    event_system: 0,
    event_source: "server",
    occurred_at: 55,
  },
];

function createSqliteDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE visits (
      site_pk INTEGER NOT NULL,
      site_id TEXT NOT NULL,
      visit_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      visitor_id TEXT NOT NULL,
      pathname TEXT NOT NULL,
      country TEXT,
      city TEXT,
      referrer_host TEXT,
      user_id TEXT,
      user_name TEXT,
      perf_lcp_ms REAL,
      started_at INTEGER NOT NULL,
      duration_ms INTEGER
    );
    CREATE TABLE events (
      site_pk INTEGER NOT NULL,
      site_id TEXT NOT NULL,
      event_pk INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL,
      visit_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      visitor_id TEXT NOT NULL,
      pathname TEXT NOT NULL,
      country TEXT,
      city TEXT,
      referrer_host TEXT,
      user_id TEXT,
      user_name TEXT,
      perf_lcp_ms REAL,
      event_name TEXT NOT NULL,
      event_system INTEGER NOT NULL,
      event_source TEXT NOT NULL,
      properties_json TEXT NOT NULL,
      occurred_at INTEGER NOT NULL
    );
  `);
  const insertVisit = db.prepare(`
    INSERT INTO visits VALUES (1, 'site-a', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const v of VISITS) {
    insertVisit.run(
      v.visit_id,
      v.session_id,
      v.visitor_id,
      v.pathname,
      v.country,
      v.city,
      v.referrer_host,
      v.user_id,
      v.user_name,
      v.perf_lcp_ms,
      v.started_at,
      v.duration_ms,
    );
  }
  const insertEvent = db.prepare(`
    INSERT INTO events VALUES (1, 'site-a', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)
  `);
  for (const e of EVENTS) {
    insertEvent.run(
      e.event_pk,
      e.event_id,
      e.visit_id,
      e.session_id,
      e.visitor_id,
      e.pathname,
      e.country,
      e.city,
      e.referrer_host,
      e.user_id,
      e.user_name,
      e.perf_lcp_ms,
      e.event_name,
      e.event_system,
      e.event_source,
      e.occurred_at,
    );
  }
  return db;
}

function createReferenceDataset(): FilterEvaluationDataset {
  const sessionEntryReferrer = new Map<string, string | null>();
  for (const v of VISITS) {
    if (!sessionEntryReferrer.has(v.session_id)) {
      sessionEntryReferrer.set(v.session_id, v.referrer_host);
    }
  }
  const pages: FilterEvaluationEntity[] = VISITS.map((v) => ({
    kind: "page",
    id: v.visit_id,
    visitId: v.visit_id,
    sessionId: v.session_id,
    visitorId: v.visitor_id,
    time: v.started_at,
    fields: {
      "page.path": v.pathname,
      "geo.country": v.country,
      "geo.city": v.city,
      "referrer.domain":
        sessionEntryReferrer.get(v.session_id) ?? v.referrer_host,
      "user.id": v.user_id,
      "user.name": v.user_name,
      "performance.lcpMs": v.perf_lcp_ms,
      "page.durationMs": v.duration_ms,
    },
  }));
  const events: FilterEvaluationEntity[] = EVENTS.map((e) => ({
    kind: "event",
    id: e.event_id,
    visitId: e.visit_id,
    sessionId: e.session_id,
    visitorId: e.visitor_id,
    time: e.occurred_at,
    fields: {
      "page.path": e.pathname,
      "geo.country": e.country,
      "geo.city": e.city,
      "referrer.domain":
        sessionEntryReferrer.get(e.session_id) ?? e.referrer_host,
      "user.id": e.user_id,
      "user.name": e.user_name,
      "performance.lcpMs": e.perf_lcp_ms,
      "event.name": e.event_system === 0 ? e.event_name : null,
      "event.key": `${e.event_system === 1 ? "system" : "custom"}:${e.event_name}`,
      "event.source": e.event_source,
    },
    payload: {},
  }));
  return {
    pages,
    events,
    coverageRange: { startMs: 0, endExclusiveMs: 100 },
  };
}

const EVAL_BASE_OPTIONS = {
  candidateRange: { startMs: 0, endExclusiveMs: 100 },
  reportingTimeZone: "UTC",
  capturedAtMs: 90,
} as const;

function runEntityDifferential(
  db: DatabaseSync,
  dataset: FilterEvaluationDataset,
  scope: "session" | "visitor",
  dsl: string,
) {
  const doc = parseFilterDsl(dsl, analyticsFilterRegistry);
  const ts = evaluateFilterDocument(doc, dataset, {
    ...EVAL_BASE_OPTIONS,
    scope,
  });
  const qualification = compileCollectionSqlQualification(doc, scope, {
    candidateVisits: "visits",
    candidateEvents: "events",
    universeVisits: "visits",
    universeEvents: "events",
    filterVisits: "visits",
    filterEvents: "events",
  });
  expect(qualification.kind).toBe("entity");
  if (qualification.kind !== "entity") return;
  const { ctes, bindings } = composeBoundCtes(qualification.ctes);
  const sqlIds = db
    .prepare(
      `WITH ${ctes} SELECT entity_id AS id FROM ${qualification.qualifiedEntityRelation} ORDER BY id`,
    )
    .all(...bindings.map((b) => b.value))
    .map((row) => String((row as { id: string }).id));
  const tsIds = [...ts.matchingScopeEntityIds].sort();
  expect(sqlIds, `${scope} parity for: ${dsl}`).toEqual(tsIds);
  return sqlIds;
}

function runSessionDifferential(
  db: DatabaseSync,
  dataset: FilterEvaluationDataset,
  dsl: string,
) {
  return runEntityDifferential(db, dataset, "session", dsl);
}

function runVisitorDifferential(
  db: DatabaseSync,
  dataset: FilterEvaluationDataset,
  dsl: string,
) {
  return runEntityDifferential(db, dataset, "visitor", dsl);
}

function runDirectVisitDifferential(
  db: DatabaseSync,
  dataset: FilterEvaluationDataset,
  dsl: string,
) {
  const doc = parseFilterDsl(dsl, analyticsFilterRegistry);
  const ts = evaluateFilterDocument(
    doc,
    {
      ...dataset,
      pages: VISITS.map((v) => ({
        kind: "page" as const,
        id: v.visit_id,
        visitId: v.visit_id,
        sessionId: v.session_id,
        visitorId: v.visitor_id,
        time: v.started_at,
        fields: {
          "page.path": v.pathname,
          "geo.country": v.country,
          "geo.city": v.city,
          "referrer.domain": v.referrer_host,
          "user.id": v.user_id,
          "user.name": v.user_name,
          "performance.lcpMs": v.perf_lcp_ms,
          "page.durationMs": v.duration_ms,
        },
      })),
      events: [],
    },
    { ...EVAL_BASE_OPTIONS, scope: "event" },
  );
  const compiled = compileFilterDocument(doc, { alias: "v", eventAlias: "v" });
  const sqlIds = db
    .prepare(
      `SELECT visit_id AS id FROM visits v ${compiled.clause} ORDER BY id`,
    )
    .all(...compiled.bindings)
    .map((row) => String((row as { id: string }).id));
  const tsIds = [...ts.matchingVisitIds].sort();
  expect(sqlIds, `direct-visit parity for: ${dsl}`).toEqual(tsIds);
  return sqlIds;
}

function runDirectEventDifferential(
  db: DatabaseSync,
  dataset: FilterEvaluationDataset,
  dsl: string,
) {
  const doc = parseFilterDsl(dsl, analyticsFilterRegistry);
  const ts = evaluateFilterDocument(
    doc,
    { ...dataset, pages: [] },
    { ...EVAL_BASE_OPTIONS, scope: "event" },
  );
  const compiled = compileFilterDocument(doc, { alias: "e", eventAlias: "e" });
  const sqlIds = db
    .prepare(
      `SELECT event_id AS id FROM events e ${compiled.clause} ORDER BY id`,
    )
    .all(...compiled.bindings)
    .map((row) => String((row as { id: string }).id));
  const tsIds = [...ts.matchingEventIds].sort();
  expect(sqlIds, `direct-event parity for: ${dsl}`).toEqual(tsIds);
  return sqlIds;
}

function runEventScopeCollectionDifferential(
  db: DatabaseSync,
  dataset: FilterEvaluationDataset,
  dsl: string,
  options: { readonly eventOnly?: boolean } = {},
) {
  const doc = parseFilterDsl(dsl, analyticsFilterRegistry);
  const ts = evaluateFilterDocument(doc, dataset, {
    ...EVAL_BASE_OPTIONS,
    scope: "event",
  });
  const qualification = compileCollectionSqlQualification(doc, "event", {
    candidateVisits: "visits",
    candidateEvents: "events",
    universeVisits: "visits",
    universeEvents: "events",
    filterVisits: "visits",
    filterEvents: "events",
  });
  expect(qualification.kind).toBe("observation");
  if (qualification.kind !== "observation") return;
  const { ctes, bindings } = composeBoundCtes(qualification.ctes);
  const sqlVisits = db
    .prepare(
      `WITH ${ctes} SELECT visit_id AS id FROM ${qualification.matchedVisitRelation} ORDER BY id`,
    )
    .all(...bindings.map((b) => b.value))
    .map((row) => String((row as { id: string }).id));
  const sqlEvents = db
    .prepare(
      `WITH ${ctes} SELECT event_id AS id FROM ${qualification.matchedEventRelation} ORDER BY id`,
    )
    .all(...bindings.map((b) => b.value))
    .map((row) => String((row as { id: string }).id));
  expect(sqlVisits, `event-scope visit parity for: ${dsl}`).toEqual(
    options.eventOnly ? [] : [...ts.matchingVisitIds].sort(),
  );
  expect(sqlEvents, `event-scope event parity for: ${dsl}`).toEqual(
    [...ts.matchingEventIds].sort(),
  );
}

describe("D1 SQL vs TypeScript reference evaluator differential parity", () => {
  it("matches case-insensitive, trimmed, and direct-referrer semantics in first/last/nth reducers", () => {
    const db = createSqliteDb();
    const dataset = createReferenceDataset();
    try {
      const expressions = [
        // Primary repro cases
        'first(PAGE).geo.country eq "us"',
        'first(PAGE).geo.city eq "san francisco"',
        'first(PAGE).referrer.domain eq "__direct__"',
        'first(PAGE).referrer.domain eq "example.com"',
        // Mixed-case / whitespace bound values and neq / in / notIn
        'first(PAGE).geo.country eq "US"',
        'first(PAGE).geo.country neq "us"',
        'first(PAGE).geo.country in ["us", "GB"]',
        'first(PAGE).geo.country notIn ["us", "gb"]',
        'first(PAGE).referrer.domain neq "__direct__"',
        'first(PAGE).referrer.domain in ["__direct__", "Example.COM"]',
        'first(PAGE).referrer.domain notIn ["__direct__", "google.com"]',
        // String match operators on case-insensitive & direct-referrer fields
        'first(PAGE).geo.city contains "FRAN"',
        'first(PAGE).geo.city startsWith "SAN"',
        'first(PAGE).geo.city endsWith "CISCO"',
        'first(PAGE).referrer.domain contains "EXAMPLE"',
        'first(PAGE).referrer.domain startsWith "EXAMPLE"',
        'first(PAGE).referrer.domain endsWith ".COM"',
        // last() and nth() reducers
        'last(PAGE).geo.country eq "ca"',
        'last(PAGE).geo.country eq "de"',
        'last(PAGE).referrer.domain eq "__direct__"',
        'last(PAGE).referrer.domain eq "docs.example.com"',
        'nth(PAGE, 2).geo.country eq "ca"',
        'nth(PAGE, 2).geo.city eq "berlin"',
        'nth(PAGE, 2).referrer.domain eq "__direct__"',
        'nth(PAGE, 2).referrer.domain contains "example"',
        // Projected scalar reducers (first/last/min/max over field projections)
        'first(PAGE -> geo.country) eq "us"',
        'last(PAGE -> referrer.domain) eq "__direct__"',
        "min(PAGE -> performance.lcpMs) gt 1000",
        "max(PAGE -> performance.lcpMs) gte 2500",
      ];
      for (const dsl of expressions) {
        runSessionDifferential(db, dataset, dsl);
        runVisitorDifferential(db, dataset, dsl);
      }
    } finally {
      db.close();
    }
  });

  it("excludes NULL rows on empty endsWith/startsWith/contains and keeps isNull distinct from isEmpty", () => {
    const db = createSqliteDb();
    const dataset = createReferenceDataset();
    try {
      // Direct visits
      expect(
        runDirectVisitDifferential(db, dataset, 'user.id endsWith ""'),
      ).toEqual(["v2", "v3", "v4", "v5", "v7"]);
      expect(
        runDirectVisitDifferential(db, dataset, 'user.id startsWith ""'),
      ).toEqual(["v2", "v3", "v4", "v5", "v7"]);
      expect(
        runDirectVisitDifferential(db, dataset, 'user.id contains ""'),
      ).toEqual(["v2", "v3", "v4", "v5", "v7"]);
      expect(runDirectVisitDifferential(db, dataset, "user.id isNull")).toEqual(
        ["v1", "v6"],
      );
      expect(
        runDirectVisitDifferential(db, dataset, "user.id isEmpty"),
      ).toEqual(["v5"]);
      expect(
        runDirectVisitDifferential(db, dataset, "user.id notEmpty"),
      ).toEqual(["v2", "v3", "v4", "v7"]);

      // Collection reducers
      expect(
        runSessionDifferential(db, dataset, 'first(PAGE).user.id endsWith ""'),
      ).toEqual(["s2", "s3", "s5"]);
      expect(
        runSessionDifferential(
          db,
          dataset,
          'first(PAGE).user.id startsWith ""',
        ),
      ).toEqual(["s2", "s3", "s5"]);
      expect(
        runSessionDifferential(db, dataset, 'first(PAGE).user.id contains ""'),
      ).toEqual(["s2", "s3", "s5"]);
      expect(
        runSessionDifferential(db, dataset, "first(PAGE).user.id isNull"),
      ).toEqual(["s1", "s4"]);
      expect(
        runSessionDifferential(db, dataset, "first(PAGE).user.id isEmpty"),
      ).toEqual(["s3"]);
      expect(
        runSessionDifferential(db, dataset, "first(PAGE).user.id notEmpty"),
      ).toEqual(["s2", "s5"]);
      expect(
        runSessionDifferential(db, dataset, "first(PAGE).user.id exists"),
      ).toEqual(["s2", "s3", "s5"]);
      expect(
        runSessionDifferential(db, dataset, "first(PAGE).user.id notExists"),
      ).toEqual(["s1", "s4"]);
    } finally {
      db.close();
    }
  });

  it("preserves SQL NULL for anonymous user identities and system event names", () => {
    const db = createSqliteDb();
    const dataset = createReferenceDataset();
    try {
      const visitExpressions = [
        'user.id eq "alice"',
        'user.id neq "alice"',
        'user.id eq ""',
        'user.id neq ""',
        'user.id in ["alice", "bob"]',
        'user.id notIn ["alice"]',
        'user.name eq "Alice Smith"',
        'user.name neq "Alice Smith"',
        'user.name eq ""',
        'user.name neq ""',
        'user.name notIn ["Alice Smith"]',
        'user.name endsWith ""',
        "user.name isNull",
        "user.name isEmpty",
        'referrer.domain eq "__direct__"',
        'referrer.domain neq "__direct__"',
        'referrer.domain in ["__direct__", "google.com"]',
        'referrer.domain notIn ["__direct__"]',
      ];
      for (const dsl of visitExpressions) {
        runDirectVisitDifferential(db, dataset, dsl);
      }

      const eventExpressions = [
        'event.name eq "purchase"',
        'event.name neq "purchase"',
        'event.name eq ""',
        'event.name neq ""',
        'event.name in ["purchase", "page_leave"]',
        'event.name notIn ["purchase"]',
        'event.name endsWith ""',
        "event.name isNull",
        "event.name notNull",
      ];
      for (const dsl of eventExpressions) {
        runDirectEventDifferential(db, dataset, dsl);
      }
    } finally {
      db.close();
    }
  });

  it("coalesces SQL unknown to false at NOT boundaries across nested AND/OR/NOT and scopes", () => {
    const db = createSqliteDb();
    const dataset = createReferenceDataset();
    try {
      const directVisitNegations = [
        "NOT (performance.lcpMs gt 2000)",
        "NOT (performance.lcpMs gte 2000)",
        "NOT (performance.lcpMs lt 2000)",
        "NOT (performance.lcpMs lte 2000)",
        "NOT (performance.lcpMs eq 1200)",
        "NOT (performance.lcpMs neq 1200)",
        "NOT (performance.lcpMs between [1000, 2000])",
        "NOT (performance.lcpMs in [1200, 1800])",
        "NOT (performance.lcpMs notIn [1200, 1800])",
        "NOT (NOT (performance.lcpMs gt 2000))",
        'NOT (user.id eq "alice")',
        'NOT (user.id neq "alice")',
        'NOT (user.id notIn ["alice"])',
        'NOT (user.id endsWith "")',
        'NOT (user.name eq "Alice Smith")',
        'NOT (user.name neq "Alice Smith")',
        'NOT (performance.lcpMs gt 2000 AND user.id eq "alice")',
        'NOT (performance.lcpMs gt 2000 OR user.id eq "alice")',
        'NOT (performance.lcpMs gt 2000) AND NOT (user.id eq "alice")',
        'NOT (geo.country eq "us" OR performance.lcpMs lt 1500)',
      ];
      for (const dsl of directVisitNegations) {
        runDirectVisitDifferential(db, dataset, dsl);
      }

      const directEventNegations = [
        'NOT (event.name eq "purchase")',
        'NOT (event.name neq "purchase")',
        'NOT (event.name in ["purchase"])',
        'NOT (event.name notIn ["purchase"])',
        'NOT (NOT (event.name eq "purchase"))',
      ];
      for (const dsl of directEventNegations) {
        runDirectEventDifferential(db, dataset, dsl);
      }

      const sessionNegations = [
        "NOT (first(PAGE).performance.lcpMs gt 2000)",
        "NOT (first(PAGE).performance.lcpMs lt 2000)",
        "NOT (first(PAGE).performance.lcpMs between [1000, 2000])",
        "NOT (first(PAGE).performance.lcpMs in [1200, 3200])",
        "NOT (NOT (first(PAGE).performance.lcpMs gt 2000))",
        'NOT (first(PAGE).user.id eq "alice")',
        'NOT (first(PAGE).user.id neq "alice")',
        'NOT (first(PAGE).user.id endsWith "")',
        'NOT (first(PAGE).geo.country eq "us")',
        'NOT (first(PAGE).referrer.domain eq "__direct__")',
        'NOT (first(PAGE).performance.lcpMs gt 2000 AND first(PAGE).geo.country eq "gb")',
        'NOT (first(PAGE).performance.lcpMs gt 2000 OR first(PAGE).user.id eq "alice")',
        'NOT (nth(PAGE, 2).geo.country eq "ca")',
      ];
      for (const dsl of sessionNegations) {
        runSessionDifferential(db, dataset, dsl);
        runVisitorDifferential(db, dataset, dsl);
      }

      const eventScopeExpressions = [
        "NOT (performance.lcpMs gt 2000)",
        'NOT (user.id eq "alice")',
        'NOT (performance.lcpMs gt 2000 AND user.id eq "alice")',
      ];
      for (const dsl of eventScopeExpressions) {
        runEventScopeCollectionDifferential(db, dataset, dsl);
      }
      // Event-only conditions stay inapplicable to visits even under NOT,
      // while matching both non-matching custom events and system events (NULL name).
      runEventScopeCollectionDifferential(
        db,
        dataset,
        'NOT (event.name eq "purchase")',
        { eventOnly: true },
      );
    } finally {
      db.close();
    }
  });

  it("keeps positive predicates unwrapped for index use and only coalesces at NOT boundaries", () => {
    const positive = compileFilterDocument(
      parseFilterDsl("performance.lcpMs gt 2000", analyticsFilterRegistry),
      { alias: "vs" },
    );
    expect(positive.clause).toBe("WHERE vs.perf_lcp_ms > ?");
    expect(positive.clause).not.toContain("COALESCE");

    const negated = compileFilterDocument(
      parseFilterDsl(
        "NOT (performance.lcpMs gt 2000)",
        analyticsFilterRegistry,
      ),
      { alias: "vs" },
    );
    expect(negated.clause).toBe(
      "WHERE (NOT (COALESCE((vs.perf_lcp_ms > ?), 0)))",
    );
  });
});
