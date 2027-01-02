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

  it("maintains SQLite/TS parity for non-ASCII cities, projected reducers, string min/max ordering, NULL, NOT, and case-sensitive fields", () => {
    interface ExtendedVisitFixture {
      readonly visit_id: string;
      readonly session_id: string;
      readonly visitor_id: string;
      readonly pathname: string;
      readonly country: string | null;
      readonly region: string | null;
      readonly city: string | null;
      readonly referrer_host: string | null;
      readonly user_id: string | null;
      readonly user_name: string | null;
      readonly perf_lcp_ms: number | null;
      readonly started_at: number;
      readonly duration_ms: number | null;
    }

    const visits: readonly ExtendedVisitFixture[] = [
      // s_evry: 'Évry' + 'London' (BINARY: 'London' < 'Évry'; localeCompare would invert)
      {
        visit_id: "ve1",
        session_id: "s_evry",
        visitor_id: "u_evry",
        pathname: "/Landing",
        country: "FR",
        region: "Île-de-France",
        city: "Évry",
        referrer_host: "",
        user_id: "usr-Élodie",
        user_name: "Élodie",
        perf_lcp_ms: 1500,
        started_at: 10,
        duration_ms: 100,
      },
      {
        visit_id: "ve2",
        session_id: "s_evry",
        visitor_id: "u_evry",
        pathname: "/Pricing",
        country: "GB",
        region: "England",
        city: "London",
        referrer_host: "Example.COM",
        user_id: "usr-alice",
        user_name: "alice",
        perf_lcp_ms: null,
        started_at: 20,
        duration_ms: 200,
      },
      // s_evry_upper: padded/ASCII-upper '  ÉVRY  ' vs case-sensitive '/landing' & 'ÉLODIE'
      {
        visit_id: "ve3",
        session_id: "s_evry_upper",
        visitor_id: "u_evry_upper",
        pathname: "/landing",
        country: "fr",
        region: "  ÎLE-DE-FRANCE  ",
        city: "  ÉVRY  ",
        referrer_host: "",
        user_id: "USR-ÉLODIE",
        user_name: "ÉLODIE",
        perf_lcp_ms: null,
        started_at: 30,
        duration_ms: 120,
      },
      // s_munchen: mixed-case ASCII + non-ASCII ('Berlin' < 'München' < 'amsterdam' in BINARY)
      {
        visit_id: "ve4",
        session_id: "s_munchen",
        visitor_id: "u_munchen",
        pathname: "/Checkout",
        country: "DE",
        region: "Baden-Württemberg",
        city: "Berlin",
        referrer_host: "google.com",
        user_id: "bob",
        user_name: "bob",
        perf_lcp_ms: 900,
        started_at: 40,
        duration_ms: 150,
      },
      {
        visit_id: "ve5",
        session_id: "s_munchen",
        visitor_id: "u_munchen",
        pathname: "/alpha",
        country: "NL",
        region: "Noord-Holland",
        city: "amsterdam",
        referrer_host: "google.com",
        user_id: "Bob",
        user_name: "Bob",
        perf_lcp_ms: 2200,
        started_at: 50,
        duration_ms: 180,
      },
      {
        visit_id: "ve6",
        session_id: "s_munchen",
        visitor_id: "u_munchen",
        pathname: "/Zebra",
        country: "DE",
        region: "Bayern",
        city: "München",
        referrer_host: "",
        user_id: "änne",
        user_name: "Änne",
        perf_lcp_ms: 3100,
        started_at: 60,
        duration_ms: 210,
      },
      // s_null_then_evry: first page NULL, second page 'Évry'
      {
        visit_id: "ve7",
        session_id: "s_null_then_evry",
        visitor_id: "u_null_then_evry",
        pathname: "/step1",
        country: null,
        region: null,
        city: null,
        referrer_host: null,
        user_id: null,
        user_name: null,
        perf_lcp_ms: null,
        started_at: 70,
        duration_ms: null,
      },
      {
        visit_id: "ve8",
        session_id: "s_null_then_evry",
        visitor_id: "u_null_then_evry",
        pathname: "/step2",
        country: "FR",
        region: "Île-de-France",
        city: "Évry",
        referrer_host: "",
        user_id: "usr-Élodie",
        user_name: "Élodie",
        perf_lcp_ms: 1400,
        started_at: 80,
        duration_ms: 90,
      },
      // s_all_null: all nullable fields NULL
      {
        visit_id: "ve9",
        session_id: "s_all_null",
        visitor_id: "u_all_null",
        pathname: "/anon",
        country: null,
        region: null,
        city: null,
        referrer_host: null,
        user_id: null,
        user_name: null,
        perf_lcp_ms: null,
        started_at: 85,
        duration_ms: null,
      },
    ];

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
        region TEXT,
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
        region TEXT,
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
      INSERT INTO visits VALUES (1, 'site-a', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const v of visits) {
      insertVisit.run(
        v.visit_id,
        v.session_id,
        v.visitor_id,
        v.pathname,
        v.country,
        v.region,
        v.city,
        v.referrer_host,
        v.user_id,
        v.user_name,
        v.perf_lcp_ms,
        v.started_at,
        v.duration_ms,
      );
    }

    const dataset: FilterEvaluationDataset = {
      pages: visits.map((v) => ({
        kind: "page" as const,
        id: v.visit_id,
        visitId: v.visit_id,
        sessionId: v.session_id,
        visitorId: v.visitor_id,
        time: v.started_at,
        fields: {
          "page.path": v.pathname,
          "geo.country": v.country,
          "geo.region": v.region,
          "geo.city": v.city,
          "referrer.domain": v.referrer_host,
          "user.id": v.user_id,
          "user.name": v.user_name,
          "performance.lcpMs": v.perf_lcp_ms,
          "page.durationMs": v.duration_ms,
        },
      })),
      events: [],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };

    try {
      // Direct visit differential checks for non-ASCII city/region, OR vectorization, NOT, and case-sensitive fields
      const directExpressions = [
        'geo.city eq "Évry"',
        'geo.city eq "ÉVRY"',
        'geo.city eq "évry"',
        'geo.city neq "Évry"',
        'geo.city in ["Évry", "münchen"]',
        'geo.city notIn ["Évry"]',
        'geo.city contains "Év"',
        'geo.city startsWith "ÉV"',
        'geo.city endsWith "VRY"',
        'geo.city eq "Évry" OR geo.city eq "München"',
        'geo.region eq "Île-de-France"',
        'geo.region eq "ÎLE-DE-FRANCE"',
        'geo.region eq "île-de-france"',
        'geo.region eq "Baden-Württemberg"',
        'NOT (geo.city eq "Évry")',
        'NOT (geo.city eq "évry")',
        'page.path eq "/Landing"',
        'page.path eq "/landing"',
        'NOT (page.path eq "/Landing")',
        'user.name eq "Élodie"',
        'user.name eq "ÉLODIE"',
        'user.name eq "élodie"',
        'NOT (user.name eq "Élodie")',
      ];
      for (const dsl of directExpressions) {
        const doc = parseFilterDsl(dsl, analyticsFilterRegistry);
        const ts = evaluateFilterDocument(doc, dataset, {
          ...EVAL_BASE_OPTIONS,
          scope: "event",
        });
        const compiled = compileFilterDocument(doc, {
          alias: "v",
          eventAlias: "v",
        });
        const sqlIds = db
          .prepare(
            `SELECT visit_id AS id FROM visits v ${compiled.clause} ORDER BY id`,
          )
          .all(...compiled.bindings)
          .map((row) => String((row as { id: string }).id));
        expect(sqlIds, `direct-visit non-ASCII parity for: ${dsl}`).toEqual(
          [...ts.matchingVisitIds].sort(),
        );
      }

      // Exact regression check: 'Évry' must match both 'Évry' and '  ÉVRY  '
      expect(
        runSessionDifferential(
          db,
          dataset,
          'first(PAGE -> geo.city) eq "Évry"',
        ),
      ).toEqual(["s_evry", "s_evry_upper", "s_null_then_evry"]);
      expect(
        runSessionDifferential(db, dataset, 'first(PAGE).geo.city eq "Évry"'),
      ).toEqual(["s_evry", "s_evry_upper"]);
      expect(
        runSessionDifferential(
          db,
          dataset,
          'first(PAGE -> geo.city) eq "évry"',
        ),
      ).toEqual([]);

      // String min/max ordering parity (SQLite BINARY order vs TS)
      expect(
        runSessionDifferential(
          db,
          dataset,
          'min(PAGE -> geo.city) eq "London"',
        ),
      ).toEqual(["s_evry"]);
      expect(
        runSessionDifferential(db, dataset, 'max(PAGE -> geo.city) eq "Évry"'),
      ).toEqual(["s_evry", "s_evry_upper", "s_null_then_evry"]);
      expect(
        runSessionDifferential(
          db,
          dataset,
          'min(PAGE -> geo.city) eq "Berlin"',
        ),
      ).toEqual(["s_munchen"]);
      expect(
        runSessionDifferential(
          db,
          dataset,
          'max(PAGE -> geo.city) eq "amsterdam"',
        ),
      ).toEqual(["s_munchen"]);
      expect(
        runSessionDifferential(db, dataset, 'min(PAGE -> path) eq "/Checkout"'),
      ).toEqual(["s_munchen"]);
      expect(
        runSessionDifferential(db, dataset, 'max(PAGE -> path) eq "/alpha"'),
      ).toEqual(["s_munchen"]);

      // Comprehensive session & visitor differential checks
      const entityExpressions = [
        // Non-ASCII projected and member reducers
        'first(PAGE -> geo.city) eq "ÉVRY"',
        'first(PAGE -> geo.city) neq "Évry"',
        'first(PAGE -> geo.city) in ["Évry", "berlin"]',
        'first(PAGE -> geo.city) notIn ["Évry"]',
        'first(PAGE -> geo.city) contains "Év"',
        'first(PAGE -> geo.city) startsWith "ÉV"',
        'first(PAGE -> geo.city) endsWith "VRY"',
        'last(PAGE -> geo.city) eq "münchen"',
        'last(PAGE -> geo.city) eq "Évry"',
        'nth(PAGE -> geo.city, 2) eq "amsterdam"',
        'first(PAGE -> geo.region) eq "ÎLE-DE-FRANCE"',
        'first(PAGE -> geo.region) eq "île-de-france"',
        // Projected NULL handling
        "first(PAGE -> geo.city) isNull",
        "first(PAGE -> geo.city) notNull",
        "first(PAGE -> geo.city) exists",
        "first(PAGE -> geo.city) notExists",
        "first(PAGE).geo.city isNull",
        "count(PAGE -> geo.city) eq 1",
        "count(PAGE -> geo.city) eq 0",
        "min(PAGE -> geo.city) isNull",
        "max(PAGE -> geo.city) isNull",
        // String min/max ordering & comparisons
        'min(PAGE -> geo.city) eq "berlin"',
        'max(PAGE -> geo.city) eq "ÉVRY"',
        'min(PAGE -> geo.region) eq "Baden-Württemberg"',
        'max(PAGE -> geo.region) eq "Île-de-France"',
        // Case-sensitive fields in projected & member reducers
        'first(PAGE -> path) eq "/Landing"',
        'first(PAGE -> path) eq "/landing"',
        'first(PAGE).path eq "/Landing"',
        'first(PAGE -> user.name) eq "Élodie"',
        'first(PAGE -> user.name) eq "ÉLODIE"',
        'first(PAGE -> user.name) eq "élodie"',
        'min(PAGE -> user.name) eq "Bob"',
        'max(PAGE -> user.name) eq "Élodie"',
        // NOT with non-ASCII, projected reducers, NULL, and case-sensitive fields
        'NOT (first(PAGE -> geo.city) eq "Évry")',
        'NOT (first(PAGE -> geo.city) eq "évry")',
        'NOT (first(PAGE).geo.city eq "Évry")',
        'NOT (max(PAGE -> geo.city) eq "Évry")',
        'NOT (min(PAGE -> geo.city) eq "Berlin")',
        'NOT (first(PAGE -> path) eq "/Landing")',
        'NOT (first(PAGE -> user.name) eq "Élodie")',
        'NOT (first(PAGE -> geo.city) eq "Évry" AND first(PAGE -> path) eq "/Landing")',
      ];
      for (const dsl of entityExpressions) {
        runSessionDifferential(db, dataset, dsl);
        runVisitorDifferential(db, dataset, dsl);
      }
    } finally {
      db.close();
    }
  });

  it("matches SQLite and TS whitespace trimming for NBSP, tabs, ordinary spaces, projected fields, and NULL/NOT", () => {
    interface WhitespaceVisit {
      readonly visit_id: string;
      readonly session_id: string;
      readonly visitor_id: string;
      readonly pathname: string;
      readonly title: string | null;
      readonly city: string | null;
      readonly started_at: number;
    }

    const visits: readonly WhitespaceVisit[] = [
      // s_nbsp: raw NBSP-padded title (matches exact regression case) and NBSP-padded non-ASCII city
      {
        visit_id: "vw1",
        session_id: "s_nbsp",
        visitor_id: "u_nbsp",
        pathname: "/nbsp",
        title: "\u00a0Hello\u00a0",
        city: "\u00a0ÉVRY\u00a0",
        started_at: 10,
      },
      // s_tab: tab-padded title and tab-padded city
      {
        visit_id: "vw2",
        session_id: "s_tab",
        visitor_id: "u_tab",
        pathname: "/tab",
        title: "\tHello\t",
        city: "\tParis\t",
        started_at: 20,
      },
      // s_space: ordinary U+0020 space-padded title and city
      {
        visit_id: "vw3",
        session_id: "s_space",
        visitor_id: "u_space",
        pathname: "/space",
        title: "  Hello  ",
        city: "  Lyon  ",
        started_at: 30,
      },
      // s_mixed_ws: multi-visit with mixed whitespace on first visit and tab/NBSP on second
      {
        visit_id: "vw4",
        session_id: "s_mixed_ws",
        visitor_id: "u_mixed_ws",
        pathname: "/mixed-1",
        title: " \t\u00a0Alpha\u00a0\t ",
        city: "\t\u00a0Berlin ",
        started_at: 40,
      },
      {
        visit_id: "vw5",
        session_id: "s_mixed_ws",
        visitor_id: "u_mixed_ws",
        pathname: "/mixed-2",
        title: "\u00a0Beta\u00a0",
        city: "  amsterdam\t",
        started_at: 50,
      },
      // s_ws_only: whitespace-only (NBSP + space + tab) non-empty title
      {
        visit_id: "vw6",
        session_id: "s_ws_only",
        visitor_id: "u_ws_only",
        pathname: "/ws-only",
        title: "\u00a0 \t",
        city: "\u00a0\t",
        started_at: 60,
      },
      // s_empty: raw empty string title
      {
        visit_id: "vw7",
        session_id: "s_empty",
        visitor_id: "u_empty",
        pathname: "/empty",
        title: "",
        city: "",
        started_at: 70,
      },
      // s_null_then_nbsp: first visit has NULL title/city, second has NBSP-padded title
      {
        visit_id: "vw8",
        session_id: "s_null_then_nbsp",
        visitor_id: "u_null_then_nbsp",
        pathname: "/step-1",
        title: null,
        city: null,
        started_at: 80,
      },
      {
        visit_id: "vw9",
        session_id: "s_null_then_nbsp",
        visitor_id: "u_null_then_nbsp",
        pathname: "/step-2",
        title: "\u00a0Hello\u00a0",
        city: "\tÉvry\u00a0",
        started_at: 90,
      },
      // s_null: NULL title and city
      {
        visit_id: "vw10",
        session_id: "s_null",
        visitor_id: "u_null",
        pathname: "/null",
        title: null,
        city: null,
        started_at: 95,
      },
    ];

    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE visits (
        site_pk INTEGER NOT NULL,
        site_id TEXT NOT NULL,
        visit_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        visitor_id TEXT NOT NULL,
        pathname TEXT NOT NULL,
        title TEXT,
        city TEXT,
        started_at INTEGER NOT NULL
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
        title TEXT,
        city TEXT,
        event_name TEXT NOT NULL,
        event_system INTEGER NOT NULL,
        event_source TEXT NOT NULL,
        properties_json TEXT NOT NULL,
        occurred_at INTEGER NOT NULL
      );
    `);
    const insertVisit = db.prepare(`
      INSERT INTO visits VALUES (1, 'site-a', ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const v of visits) {
      insertVisit.run(
        v.visit_id,
        v.session_id,
        v.visitor_id,
        v.pathname,
        v.title,
        v.city,
        v.started_at,
      );
    }

    const dataset: FilterEvaluationDataset = {
      pages: visits.map((v) => ({
        kind: "page" as const,
        id: v.visit_id,
        visitId: v.visit_id,
        sessionId: v.session_id,
        visitorId: v.visitor_id,
        time: v.started_at,
        fields: {
          "page.path": v.pathname,
          "page.title": v.title,
          "geo.city": v.city,
        },
      })),
      events: [],
      coverageRange: { startMs: 0, endExclusiveMs: 100 },
    };

    try {
      // Direct visit differential checks covering NBSP, tabs, ordinary spaces, OR-vectorization, NULL, and NOT
      const directExpressions = [
        'page.title eq "\u00a0Hello\u00a0"',
        'page.title eq "\\tHello\\t"',
        'page.title eq "  Hello  "',
        'page.title eq "Hello"',
        'page.title neq "Hello"',
        'page.title in ["\u00a0Hello\u00a0", "\\tAlpha\\t"]',
        'page.title notIn ["Hello"]',
        'page.title contains "Hell"',
        'page.title startsWith "\u00a0Hel"',
        'page.title endsWith "llo\\t"',
        'page.title startsWith "\u00a0Hel" OR page.title startsWith "\\tAlp"',
        'page.title contains "\u00a0Hello\u00a0" OR page.title contains "\\tBeta\\t"',
        'page.title eq ""',
        "page.title isEmpty",
        "page.title notEmpty",
        "page.title isNull",
        "page.title notNull",
        'NOT (page.title eq "\u00a0Hello\u00a0")',
        'NOT (page.title eq "Hello")',
        'NOT (page.title eq "")',
        'geo.city eq "\u00a0Évry\u00a0"',
        'geo.city eq "\\tPARIS\\t"',
        'geo.city eq "  lyon  "',
        'NOT (geo.city eq "\u00a0Évry\u00a0")',
      ];
      for (const dsl of directExpressions) {
        const doc = parseFilterDsl(dsl, analyticsFilterRegistry);
        const ts = evaluateFilterDocument(doc, dataset, {
          ...EVAL_BASE_OPTIONS,
          scope: "event",
        });
        const compiled = compileFilterDocument(doc, {
          alias: "v",
          eventAlias: "v",
        });
        const sqlIds = db
          .prepare(
            `SELECT visit_id AS id FROM visits v ${compiled.clause} ORDER BY id`,
          )
          .all(...compiled.bindings)
          .map((row) => String((row as { id: string }).id));
        expect(sqlIds, `direct-visit whitespace parity for: ${dsl}`).toEqual(
          [...ts.matchingVisitIds].sort(),
        );
      }

      // Exact regression assertions: raw NBSP/tab/space titles match both padded and unpadded literals
      const expectedHelloSessions = [
        "s_nbsp",
        "s_null_then_nbsp",
        "s_space",
        "s_tab",
      ];
      expect(
        runSessionDifferential(
          db,
          dataset,
          'first(PAGE -> title) eq "\u00a0Hello\u00a0"',
        ),
      ).toEqual(expectedHelloSessions);
      expect(
        runSessionDifferential(db, dataset, 'first(PAGE -> title) eq "Hello"'),
      ).toEqual(expectedHelloSessions);
      expect(
        runSessionDifferential(
          db,
          dataset,
          'first(PAGE -> title) eq "\\tHello\\t"',
        ),
      ).toEqual(expectedHelloSessions);
      expect(
        runSessionDifferential(
          db,
          dataset,
          'first(PAGE -> title) eq "  Hello  "',
        ),
      ).toEqual(expectedHelloSessions);
      expect(
        runSessionDifferential(
          db,
          dataset,
          'first(PAGE).title eq "\u00a0Hello\u00a0"',
        ),
      ).toEqual(["s_nbsp", "s_space", "s_tab"]);

      // Whitespace-only vs empty vs NULL under projected reducers
      expect(
        runSessionDifferential(db, dataset, 'first(PAGE -> title) eq ""'),
      ).toEqual(["s_empty", "s_ws_only"]);
      expect(
        runSessionDifferential(db, dataset, "first(PAGE -> title) isEmpty"),
      ).toEqual(["s_empty"]);
      expect(
        runSessionDifferential(db, dataset, "first(PAGE -> title) isNull"),
      ).toEqual(["s_null"]);
      expect(
        runSessionDifferential(
          db,
          dataset,
          'NOT (first(PAGE -> title) eq "\u00a0Hello\u00a0")',
        ),
      ).toEqual(["s_empty", "s_mixed_ws", "s_null", "s_ws_only"]);

      // Comprehensive session & visitor differential checks for projected fields, reducers, and NULL/NOT
      const entityExpressions = [
        'first(PAGE -> title) eq "\u00a0Hello\u00a0"',
        'first(PAGE -> title) eq "\\tAlpha\\t"',
        'first(PAGE -> title) neq "Hello"',
        'first(PAGE -> title) in ["\u00a0Hello\u00a0", "  Alpha  "]',
        'first(PAGE -> title) notIn ["\\tHello\\t"]',
        'first(PAGE -> title) contains "Hell"',
        'first(PAGE -> title) startsWith "\u00a0Alp"',
        'first(PAGE -> title) endsWith "llo\\t"',
        'last(PAGE -> title) eq "\u00a0Beta\u00a0"',
        'last(PAGE -> title) eq "Beta"',
        'nth(PAGE -> title, 2) eq "\u00a0Beta\u00a0"',
        'min(PAGE -> title) eq "Alpha"',
        'max(PAGE -> title) eq "Beta"',
        'first(PAGE).title eq "\\tHello\\t"',
        'last(PAGE).title eq "\u00a0Hello\u00a0"',
        "first(PAGE -> title) isNull",
        "first(PAGE -> title) notNull",
        "first(PAGE -> title) exists",
        "first(PAGE -> title) notExists",
        "first(PAGE -> title) isEmpty",
        "first(PAGE -> title) notEmpty",
        "first(PAGE).title isNull",
        'first(PAGE -> geo.city) eq "\u00a0Évry\u00a0"',
        'first(PAGE -> geo.city) eq "\\tparis\\t"',
        'first(PAGE -> geo.city) eq "  LYON  "',
        'last(PAGE -> geo.city) eq "\u00a0AMSTERDAM\\t"',
        'min(PAGE -> geo.city) eq "berlin"',
        'max(PAGE -> geo.city) eq "amsterdam"',
        'NOT (first(PAGE -> title) eq "\u00a0Hello\u00a0")',
        'NOT (first(PAGE -> title) eq "Hello")',
        'NOT (first(PAGE).title eq "\u00a0Hello\u00a0")',
        'NOT (last(PAGE -> title) eq "\u00a0Beta\u00a0")',
        'NOT (first(PAGE -> title) eq "")',
        "NOT (first(PAGE -> title) isEmpty)",
        'NOT (first(PAGE -> geo.city) eq "\u00a0Évry\u00a0")',
        'NOT (first(PAGE -> title) eq "\u00a0Hello\u00a0" AND first(PAGE -> geo.city) eq "\u00a0Évry\u00a0")',
      ];
      for (const dsl of entityExpressions) {
        runSessionDifferential(db, dataset, dsl);
        runVisitorDifferential(db, dataset, dsl);
      }
    } finally {
      db.close();
    }
  });

  it("matches SQLite and TS for multi-hour periods across DST transitions, shifted window starts, and non-hour offsets", () => {
    interface TimeVisit {
      readonly visit_id: string;
      readonly session_id: string;
      readonly visitor_id: string;
      readonly pathname: string;
      readonly started_at: number;
    }

    function runTimedPeriodParity(params: {
      readonly visits: readonly TimeVisit[];
      readonly timeZone: string;
      readonly rangeStartMs: number;
      readonly rangeEndExclusiveMs: number;
      readonly dsl: string;
      readonly expectedSessions: readonly string[];
    }): void {
      const db = new DatabaseSync(":memory:");
      try {
        db.exec(`
          CREATE TABLE visits (
            site_pk INTEGER NOT NULL,
            site_id TEXT NOT NULL,
            visit_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            visitor_id TEXT NOT NULL,
            pathname TEXT NOT NULL,
            started_at INTEGER NOT NULL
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
            event_name TEXT NOT NULL,
            event_system INTEGER NOT NULL,
            event_source TEXT NOT NULL,
            properties_json TEXT NOT NULL,
            occurred_at INTEGER NOT NULL
          );
        `);
        const insertVisit = db.prepare(
          "INSERT INTO visits VALUES (1, 'site-a', ?, ?, ?, ?, ?)",
        );
        for (const v of params.visits) {
          insertVisit.run(
            v.visit_id,
            v.session_id,
            v.visitor_id,
            v.pathname,
            v.started_at,
          );
        }

        const dataset: FilterEvaluationDataset = {
          pages: params.visits.map((v) => ({
            kind: "page" as const,
            id: v.visit_id,
            visitId: v.visit_id,
            sessionId: v.session_id,
            visitorId: v.visitor_id,
            time: v.started_at,
            fields: { "page.path": v.pathname },
          })),
          events: [],
          coverageRange: {
            startMs: params.rangeStartMs,
            endExclusiveMs: params.rangeEndExclusiveMs,
          },
        };

        const doc = parseFilterDsl(params.dsl, analyticsFilterRegistry);
        const tsResult = evaluateFilterDocument(doc, dataset, {
          scope: "session",
          candidateRange: {
            startMs: params.rangeStartMs,
            endExclusiveMs: params.rangeEndExclusiveMs,
          },
          reportingTimeZone: params.timeZone,
          capturedAtMs: params.rangeEndExclusiveMs,
        });
        const tsIds = [...tsResult.matchingScopeEntityIds].sort();

        const qualification = compileCollectionSqlQualification(
          doc,
          "session",
          {
            candidateVisits: "visits",
            candidateEvents: "events",
            universeVisits: "visits",
            universeEvents: "events",
            filterVisits: "visits",
            filterEvents: "events",
          },
          {
            nowMs: params.rangeEndExclusiveMs,
            rangeStartMs: params.rangeStartMs,
            rangeEndExclusiveMs: params.rangeEndExclusiveMs,
            timeZone: params.timeZone,
          },
        );
        expect(qualification.kind).toBe("entity");
        if (qualification.kind !== "entity") return;
        const { ctes, bindings } = composeBoundCtes(qualification.ctes);
        const sqlIds = db
          .prepare(
            `WITH ${ctes} SELECT entity_id AS id FROM ${qualification.qualifiedEntityRelation} ORDER BY id`,
          )
          .all(...bindings.map((b) => b.value))
          .map((row) => String((row as { id: string }).id));

        const label = `${params.timeZone} [${new Date(params.rangeStartMs).toISOString()}, ${new Date(params.rangeEndExclusiveMs).toISOString()}) :: ${params.dsl}`;
        expect(tsIds, `JS ${label}`).toEqual(params.expectedSessions);
        expect(sqlIds, `SQL ${label}`).toEqual(params.expectedSessions);
        expect(sqlIds, `SQL/JS parity ${label}`).toEqual(tsIds);
      } finally {
        db.close();
      }
    }

    // 1. America/New_York fall-back (2026-11-01): 06:30Z (01:30 EST) and 07:30Z (02:30 EST)
    //    must land in [06:00Z, 07:00Z) and [07:00Z, 09:00Z) regardless of shifted window start.
    const fallBackVisits: readonly TimeVisit[] = [
      {
        visit_id: "fb-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-11-01T06:30:00.000Z"),
      },
      {
        visit_id: "fb-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-11-01T07:30:00.000Z"),
      },
    ];
    for (const startIso of [
      "2026-11-01T04:00:00.000Z",
      "2026-11-01T05:00:00.000Z",
      "2026-11-01T06:00:00.000Z",
      "2026-11-01T06:15:00.000Z",
    ]) {
      const rangeStartMs = Date.parse(startIso);
      const rangeEndExclusiveMs = Date.parse("2026-11-01T10:00:00.000Z");
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 2h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 2h)) eq 1", []],
        ["count(periods(PAGE, 1h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 1h)) eq 1", []],
        ["countDistinct(bucket(PAGE, 2h)) eq 2", ["s1"]],
        ["countDistinct(bucket(PAGE, 2h)) eq 1", []],
      ] as const) {
        runTimedPeriodParity({
          visits: fallBackVisits,
          timeZone: "America/New_York",
          rangeStartMs,
          rangeEndExclusiveMs,
          dsl,
          expectedSessions,
        });
      }
    }

    // 2. America/New_York spring-forward (2026-03-08): 07:30Z (03:30 EDT) is in [07:00Z, 08:00Z)
    //    and 08:30Z (04:30 EDT) is in [08:00Z, 10:00Z), invariant to window start.
    const springVisits: readonly TimeVisit[] = [
      {
        visit_id: "sf-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-03-08T07:30:00.000Z"),
      },
      {
        visit_id: "sf-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-03-08T08:30:00.000Z"),
      },
    ];
    for (const startIso of [
      "2026-03-08T05:00:00.000Z",
      "2026-03-08T06:00:00.000Z",
      "2026-03-08T07:00:00.000Z",
    ]) {
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 2h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 2h)) eq 1", []],
        ["count(periods(PAGE, 1h)) eq 2", ["s1"]],
      ] as const) {
        runTimedPeriodParity({
          visits: springVisits,
          timeZone: "America/New_York",
          rangeStartMs: Date.parse(startIso),
          rangeEndExclusiveMs: Date.parse("2026-03-08T11:00:00.000Z"),
          dsl,
          expectedSessions,
        });
      }
    }

    // 3. Australia/Lord_Howe 30-minute DST transitions (fall-back & spring-forward)
    const lordHoweFallBack: readonly TimeVisit[] = [
      {
        visit_id: "lh-fb-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-04-04T15:15:00.000Z"), // 01:45 +10:30 -> [15:00Z, 15:30Z)
      },
      {
        visit_id: "lh-fb-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-04-04T16:15:00.000Z"), // 02:45 +10:30 -> [15:30Z, 17:30Z)
      },
    ];
    for (const startIso of [
      "2026-04-04T13:00:00.000Z",
      "2026-04-04T14:30:00.000Z",
      "2026-04-04T15:00:00.000Z",
    ]) {
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 2h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 2h)) eq 1", []],
      ] as const) {
        runTimedPeriodParity({
          visits: lordHoweFallBack,
          timeZone: "Australia/Lord_Howe",
          rangeStartMs: Date.parse(startIso),
          rangeEndExclusiveMs: Date.parse("2026-04-04T19:00:00.000Z"),
          dsl,
          expectedSessions,
        });
      }
    }

    const lordHoweSpring: readonly TimeVisit[] = [
      {
        visit_id: "lh-sf-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-10-03T16:15:00.000Z"), // 03:15 +11:00 -> [15:30Z, 17:00Z)
      },
      {
        visit_id: "lh-sf-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-10-03T17:15:00.000Z"), // 04:15 +11:00 -> [17:00Z, 19:00Z)
      },
    ];
    for (const startIso of [
      "2026-10-03T13:30:00.000Z",
      "2026-10-03T15:30:00.000Z",
    ]) {
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 2h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 2h)) eq 1", []],
      ] as const) {
        runTimedPeriodParity({
          visits: lordHoweSpring,
          timeZone: "Australia/Lord_Howe",
          rangeStartMs: Date.parse(startIso),
          rangeEndExclusiveMs: Date.parse("2026-10-03T19:00:00.000Z"),
          dsl,
          expectedSessions,
        });
      }
    }

    // 4. Non-hour UTC offset zones: Asia/Kolkata (+05:30) and Asia/Kathmandu (+05:45)
    //    Local 2h boundary in Asia/Kolkata is at :30Z (e.g. 16:30Z = 22:00 IST).
    const kolkataVisits: readonly TimeVisit[] = [
      {
        visit_id: "ist-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-05-26T16:15:00.000Z"), // 21:45 IST -> [14:30Z, 16:30Z)
      },
      {
        visit_id: "ist-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-05-26T16:45:00.000Z"), // 22:15 IST -> [16:30Z, 18:30Z)
      },
    ];
    for (const startIso of [
      "2026-05-26T12:30:00.000Z",
      "2026-05-26T15:00:00.000Z",
    ]) {
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 2h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 2h)) eq 1", []],
        ["count(periods(PAGE, 1h)) eq 2", ["s1"]],
      ] as const) {
        runTimedPeriodParity({
          visits: kolkataVisits,
          timeZone: "Asia/Kolkata",
          rangeStartMs: Date.parse(startIso),
          rangeEndExclusiveMs: Date.parse("2026-05-26T20:30:00.000Z"),
          dsl,
          expectedSessions,
        });
      }
    }

    //    Local 2h boundary in Asia/Kathmandu (+05:45) is at :15Z (e.g. 16:15Z = 22:00 +05:45).
    const kathmanduVisits: readonly TimeVisit[] = [
      {
        visit_id: "ktm-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-05-26T16:00:00.000Z"), // 21:45 +05:45 -> [14:15Z, 16:15Z)
      },
      {
        visit_id: "ktm-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-05-26T16:30:00.000Z"), // 22:15 +05:45 -> [16:15Z, 18:15Z)
      },
    ];
    for (const startIso of [
      "2026-05-26T12:15:00.000Z",
      "2026-05-26T15:00:00.000Z",
    ]) {
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 2h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 2h)) eq 1", []],
      ] as const) {
        runTimedPeriodParity({
          visits: kathmanduVisits,
          timeZone: "Asia/Kathmandu",
          rangeStartMs: Date.parse(startIso),
          rangeEndExclusiveMs: Date.parse("2026-05-26T20:15:00.000Z"),
          dsl,
          expectedSessions,
        });
      }
    }

    // 5. Local-day alignment & short day-tail semantics for widths not dividing 24 (5h, 7h):
    //    UTC 2026-05-26, PV at 04:30 and 05:30, window starting 00:00 or 02:25.
    const utc5hSplitVisits: readonly TimeVisit[] = [
      {
        visit_id: "utc5-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-05-26T04:30:00.000Z"), // [00:00Z, 05:00Z)
      },
      {
        visit_id: "utc5-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-05-26T05:30:00.000Z"), // [05:00Z, 10:00Z)
      },
    ];
    for (const startIso of [
      "2026-05-26T00:00:00.000Z",
      "2026-05-26T02:25:00.000Z",
    ]) {
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 5h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 5h)) eq 1", []],
        ["countDistinct(bucket(PAGE, 5h)) eq 2", ["s1"]],
        ["countDistinct(bucket(PAGE, 5h)) eq 1", []],
      ] as const) {
        runTimedPeriodParity({
          visits: utc5hSplitVisits,
          timeZone: "UTC",
          rangeStartMs: Date.parse(startIso),
          rangeEndExclusiveMs: Date.parse("2026-05-26T12:00:00.000Z"),
          dsl,
          expectedSessions,
        });
      }
    }

    //    Same-block control for 5h in UTC (03:30Z & 04:30Z both in [00:00Z, 05:00Z))
    const utc5hSameBlockVisits: readonly TimeVisit[] = [
      {
        visit_id: "utc5-same-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-05-26T03:30:00.000Z"),
      },
      {
        visit_id: "utc5-same-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-05-26T04:30:00.000Z"),
      },
    ];
    for (const startIso of [
      "2026-05-26T00:00:00.000Z",
      "2026-05-26T02:25:00.000Z",
    ]) {
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 5h)) eq 1", ["s1"]],
        ["count(periods(PAGE, 5h)) eq 2", []],
      ] as const) {
        runTimedPeriodParity({
          visits: utc5hSameBlockVisits,
          timeZone: "UTC",
          rangeStartMs: Date.parse(startIso),
          rangeEndExclusiveMs: Date.parse("2026-05-26T12:00:00.000Z"),
          dsl,
          expectedSessions,
        });
      }
    }

    //    Same local-time 5h case in Asia/Kolkata (+05:30): 04:30 IST & 05:30 IST on 2026-05-26,
    //    window starting 00:00 IST (2026-05-25T18:30Z) or 02:25 IST (2026-05-25T20:55Z).
    const kolkata5hVisits: readonly TimeVisit[] = [
      {
        visit_id: "ist5-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-05-25T23:00:00.000Z"), // 04:30 IST -> [00:00, 05:00) IST
      },
      {
        visit_id: "ist5-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-05-26T00:00:00.000Z"), // 05:30 IST -> [05:00, 10:00) IST
      },
    ];
    for (const startIso of [
      "2026-05-25T18:30:00.000Z", // 00:00 IST
      "2026-05-25T20:55:00.000Z", // 02:25 IST
    ]) {
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 5h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 5h)) eq 1", []],
        ["countDistinct(bucket(PAGE, 5h)) eq 2", ["s1"]],
        ["countDistinct(bucket(PAGE, 5h)) eq 1", []],
      ] as const) {
        runTimedPeriodParity({
          visits: kolkata5hVisits,
          timeZone: "Asia/Kolkata",
          rangeStartMs: Date.parse(startIso),
          rangeEndExclusiveMs: Date.parse("2026-05-26T06:30:00.000Z"),
          dsl,
          expectedSessions,
        });
      }
    }

    //    7h local-day alignment in UTC (06:30Z vs 07:30Z -> [00:00Z, 07:00Z) vs [07:00Z, 14:00Z))
    //    and same-block control (04:30Z & 06:30Z -> both in [00:00Z, 07:00Z))
    const utc7hSplitVisits: readonly TimeVisit[] = [
      {
        visit_id: "utc7-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-05-26T06:30:00.000Z"),
      },
      {
        visit_id: "utc7-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-05-26T07:30:00.000Z"),
      },
    ];
    for (const startIso of [
      "2026-05-26T00:00:00.000Z",
      "2026-05-26T02:25:00.000Z",
    ]) {
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 7h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 7h)) eq 1", []],
      ] as const) {
        runTimedPeriodParity({
          visits: utc7hSplitVisits,
          timeZone: "UTC",
          rangeStartMs: Date.parse(startIso),
          rangeEndExclusiveMs: Date.parse("2026-05-26T16:00:00.000Z"),
          dsl,
          expectedSessions,
        });
      }
    }

    //    Cross-day short day-tail semantics for 5h ([20:00, 24:00) -> [00:00, 05:00))
    //    and 7h ([21:00, 24:00) -> [00:00, 07:00)) in UTC and Asia/Kolkata:
    //    two PVs only 2 hours apart across local midnight must land in 2 distinct periods.
    const utcCrossDayVisits: readonly TimeVisit[] = [
      {
        visit_id: "utc-cd-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-05-26T22:30:00.000Z"), // in short day-tail
      },
      {
        visit_id: "utc-cd-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-05-27T00:30:00.000Z"), // next day block 0
      },
    ];
    for (const startIso of [
      "2026-05-26T00:00:00.000Z",
      "2026-05-26T21:15:00.000Z",
    ]) {
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 5h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 5h)) eq 1", []],
        ["count(periods(PAGE, 7h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 7h)) eq 1", []],
      ] as const) {
        runTimedPeriodParity({
          visits: utcCrossDayVisits,
          timeZone: "UTC",
          rangeStartMs: Date.parse(startIso),
          rangeEndExclusiveMs: Date.parse("2026-05-27T08:00:00.000Z"),
          dsl,
          expectedSessions,
        });
      }
    }

    const kolkataCrossDayVisits: readonly TimeVisit[] = [
      {
        visit_id: "ist-cd-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-05-26T17:00:00.000Z"), // 22:30 IST (short day-tail)
      },
      {
        visit_id: "ist-cd-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-05-26T19:00:00.000Z"), // 00:30 IST next day
      },
    ];
    for (const startIso of [
      "2026-05-25T18:30:00.000Z", // 00:00 IST
      "2026-05-26T15:45:00.000Z", // 21:15 IST
    ]) {
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 5h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 5h)) eq 1", []],
        ["count(periods(PAGE, 7h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 7h)) eq 1", []],
      ] as const) {
        runTimedPeriodParity({
          visits: kolkataCrossDayVisits,
          timeZone: "Asia/Kolkata",
          rangeStartMs: Date.parse(startIso),
          rangeEndExclusiveMs: Date.parse("2026-05-27T02:30:00.000Z"),
          dsl,
          expectedSessions,
        });
      }
    }

    //    Cross-day + DST fall-back in America/New_York (2026-10-31 -> 2026-11-01):
    //    5h & 7h preserve short day-tail reset at 2026-11-01T04:00Z (00:00 EDT)
    //    and split cleanly at the 06:00Z fall-back transition.
    const nycCrossDayFallBackVisits: readonly TimeVisit[] = [
      {
        visit_id: "nyc-cd-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-11-01T02:30:00.000Z"), // 22:30 EDT Oct 31 (short tail)
      },
      {
        visit_id: "nyc-cd-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-11-01T04:30:00.000Z"), // 00:30 EDT Nov 1
      },
    ];
    for (const startIso of [
      "2026-10-31T04:00:00.000Z",
      "2026-11-01T01:15:00.000Z",
    ]) {
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 5h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 5h)) eq 1", []],
        ["count(periods(PAGE, 7h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 7h)) eq 1", []],
      ] as const) {
        runTimedPeriodParity({
          visits: nycCrossDayFallBackVisits,
          timeZone: "America/New_York",
          rangeStartMs: Date.parse(startIso),
          rangeEndExclusiveMs: Date.parse("2026-11-01T14:00:00.000Z"),
          dsl,
          expectedSessions,
        });
      }
    }

    //    Across the 06:00Z fall-back transition itself in America/New_York (5h & 7h):
    //    04:30Z (00:30 EDT -> [04:00Z, 06:00Z)) vs 06:30Z (01:30 EST -> [06:00Z, 10:00Z) / [06:00Z, 12:00Z))
    const nycFallBackNonDivisorVisits: readonly TimeVisit[] = [
      {
        visit_id: "nyc-fb-nd-1",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/a",
        started_at: Date.parse("2026-11-01T04:30:00.000Z"),
      },
      {
        visit_id: "nyc-fb-nd-2",
        session_id: "s1",
        visitor_id: "u1",
        pathname: "/b",
        started_at: Date.parse("2026-11-01T06:30:00.000Z"),
      },
    ];
    for (const startIso of [
      "2026-11-01T04:00:00.000Z",
      "2026-11-01T04:25:00.000Z",
    ]) {
      for (const [dsl, expectedSessions] of [
        ["count(periods(PAGE, 5h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 5h)) eq 1", []],
        ["count(periods(PAGE, 7h)) eq 2", ["s1"]],
        ["count(periods(PAGE, 7h)) eq 1", []],
      ] as const) {
        runTimedPeriodParity({
          visits: nycFallBackNonDivisorVisits,
          timeZone: "America/New_York",
          rangeStartMs: Date.parse(startIso),
          rangeEndExclusiveMs: Date.parse("2026-11-01T14:00:00.000Z"),
          dsl,
          expectedSessions,
        });
      }
    }
  });
});
