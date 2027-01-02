// @vitest-environment node
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertD1StatementBudget,
  countExpandedD1Selects,
  D1_MAX_EXPANDED_SELECTS,
} from "@/lib/db";
import {
  createSqliteD1Database,
  type SqliteD1Trace,
} from "@/lib/db/__tests__/sqlite-d1";
import type { DemoCanvasEvent } from "@/lib/demo/realtime/canvas-events";
import { resolveDemoComparison } from "@/lib/demo/realtime/comparison";
import {
  createDemoCustomEventFacts,
  type DemoCustomEventFact,
} from "@/lib/demo/realtime/events-facts";
import { filterDemoCustomEventsByPayload } from "@/lib/demo/realtime/events-payload-filter";
import { parseDemoFilters } from "@/lib/demo/realtime/filters";
import type { DemoVisitFact } from "@/lib/demo/realtime/types";
import {
  createQueryTime,
  createScopedFilterPlan,
  EMPTY_FILTER_DOCUMENT,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import type {
  EventExploreQuery,
  EventExploreRow,
} from "@/lib/edge/analytics/contract/operations/events";
import { prepareScopedQuery } from "@/lib/edge/analytics/contract/scoped-filter";
import { VISIT_SOURCE_COLUMNS } from "@/lib/edge/analytics/providers/d1/internal/core-sources";
import { queryEventExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-explore";
import { compileExactJsonPointerPredicate } from "@/lib/edge/analytics/providers/d1/internal/filter-json-pointer";
import { compileJsonPointerValue } from "@/lib/edge/analytics/providers/d1/internal/filter-json-pointer-value";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";
import { evaluateFilterDocument } from "@/lib/filter-contract/filter-evaluator";

import { insertFixtureEvent, M3_EVENT_FIXTURE_DDL } from "./m3-event-fixture";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const FROM = NOW - 3_600_000;
const SITE_ID = "site-parity";

interface ParityEventFixture {
  readonly eventId: string;
  readonly occurredAt: number;
  readonly properties: Record<string, unknown>;
}

const SHARED_EVENTS: readonly ParityEventFixture[] = [
  {
    eventId: "e-basic",
    occurredAt: FROM + 10_000,
    properties: {
      items: [
        { sku: "A", price: 10 },
        { sku: "B", price: 20 },
      ],
      orders: [
        {
          items: [
            { sku: "O1-A", price: 5 },
            { sku: "O1-B", price: 15 },
          ],
        },
      ],
      "*": "literal-star",
      obj: { "*": { sku: "OBJ-STAR", price: 42 } },
    },
  },
  {
    eventId: "e-skip-first",
    occurredAt: FROM + 20_000,
    properties: {
      items: [{ other: 1 }, { sku: "B", price: 25 }, { sku: "C", price: 30 }],
      orders: [
        { items: [] },
        { items: [{ other: 1 }, { sku: "O2-B", price: 7 }] },
      ],
    },
  },
  {
    eventId: "e-null-first",
    occurredAt: FROM + 30_000,
    properties: {
      items: [
        { sku: null, price: null },
        { sku: "AFTER-NULL", price: 99 },
      ],
      orders: [
        {
          items: [
            { sku: null, price: null },
            { sku: "NESTED-AFTER-NULL", price: 88 },
          ],
        },
      ],
    },
  },
  {
    eventId: "e-empty-arrays",
    occurredAt: FROM + 40_000,
    properties: {
      items: [],
      orders: [],
    },
  },
  {
    eventId: "e-missing",
    occurredAt: FROM + 50_000,
    properties: {
      other: "no-items",
    },
  },
  {
    eventId: "e-multi-digit-index",
    occurredAt: FROM + 60_000,
    properties: {
      items: Array.from({ length: 12 }, (_, idx) =>
        idx === 2
          ? { sku: "IDX-2", price: 2 }
          : idx === 10
            ? { sku: "IDX-10", price: 10 }
            : { other: idx },
      ),
    },
  },
];

const SHARED_VISIT: DemoVisitFact = {
  visitId: "v1",
  sessionId: "s1",
  visitorId: "u1",
  startedAt: FROM + 1_000,
  durationMs: 60_000,
  pathname: "/shop",
  title: "Shop",
  hostname: "example.com",
  referrerHost: "",
  referrerUrl: "",
  browser: "Chrome",
  browserVersion: "120.0",
  osVersion: "macOS",
  deviceType: "desktop",
  language: "en-US",
  screenSize: "1440x900",
  country: "US",
  regionCode: "CA",
  regionName: "California",
  region: "CA",
  cityName: "San Francisco",
  city: "SF",
  continent: "NA",
  timezone: "America/Los_Angeles",
  organization: "Example",
  latitude: 37.7749,
  longitude: -122.4194,
  eventType: "pageview",
};

const mockDemoState = {
  visits: [SHARED_VISIT],
  events: SHARED_EVENTS.map((event): DemoCanvasEvent => ({
    eventId: event.eventId,
    eventName: "cart",
    occurredAt: event.occurredAt,
    source: "browser",
    properties: event.properties as DemoCanvasEvent["properties"],
    visit: SHARED_VISIT,
  })),
};

vi.mock("@/lib/demo/realtime/fact-builder", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    buildDemoFactDataset: () => ({
      visits: mockDemoState.visits,
      allVisits: mockDemoState.visits,
      sessions: new Map(),
      visitors: new Map(),
    }),
  };
});

vi.mock("@/lib/demo/realtime/canvas-events", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    buildDemoCanvasEvents: () => mockDemoState.events,
  };
});

import { executeDemoEventExplore } from "@/lib/demo/runtime/event-explore";

function createD1Fixture(
  trace?: SqliteD1Trace,
  events: readonly ParityEventFixture[] = SHARED_EVENTS,
) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE sites(id TEXT PRIMARY KEY, created_at INTEGER);
    INSERT INTO sites VALUES ('${SITE_ID}', 0);
    CREATE TABLE site_identities(site_pk INTEGER PRIMARY KEY, site_id TEXT UNIQUE);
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
    INSERT INTO site_identities VALUES (1, '${SITE_ID}');
    INSERT INTO visits(site_pk, site_id, visit_id, session_id, visitor_id, pathname, started_at)
      VALUES (1, '${SITE_ID}', 'v1', 's1', 'u1', '/shop', ${FROM + 1_000});
    INSERT INTO event_names(id, site_pk, name) VALUES (1, 1, 'cart');
  `);
  for (const event of events) {
    insertFixtureEvent(db, {
      sitePk: 1,
      eventId: event.eventId,
      eventNameId: 1,
      occurredAt: event.occurredAt,
      visitId: "v1",
      properties: event.properties,
    });
  }
  return {
    db,
    env: {
      DB: createSqliteD1Database(db, trace),
      MAIN_SECRET: "local-test-secret",
    } as never,
  };
}

function normalizeRows(rows: readonly EventExploreRow[]) {
  return rows.map((row) => ({
    dimensions: row.dimensions,
    measures: Object.fromEntries(
      Object.entries(row.measures).map(([k, v]) => [
        k,
        typeof v === "string" && /^-?\d+(?:\.\d+)?$/.test(v) ? Number(v) : v,
      ]),
    ),
  }));
}

async function runParityCase(spec: {
  readonly dimensions?: EventExploreQuery["dimensions"];
  readonly measures: EventExploreQuery["measures"];
  readonly filterDsl?: string;
  readonly events?: readonly ParityEventFixture[];
}) {
  const activeEvents = spec.events ?? SHARED_EVENTS;
  const previousEvents = mockDemoState.events;
  if (spec.events) {
    mockDemoState.events = activeEvents.map((event): DemoCanvasEvent => ({
      eventId: event.eventId,
      eventName: "cart",
      occurredAt: event.occurredAt,
      source: "browser",
      properties: event.properties as DemoCanvasEvent["properties"],
      visit: SHARED_VISIT,
    }));
  }
  const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
  const { db, env } = createD1Fixture(trace, activeEvents);
  try {
    const filters = spec.filterDsl
      ? parseFilterDsl(spec.filterDsl, analyticsFilterRegistry)
      : EMPTY_FILTER_DOCUMENT;
    const d1Query: EventExploreQuery = {
      context: siteQueryContext(SITE_ID, "private-dashboard"),
      authorizationFingerprint: "fixture-authorized-principal",
      time: createQueryTime(FROM, NOW, "UTC", NOW),
      filters,
      grain: "event",
      eventTargets: ["cart"],
      ...(spec.dimensions ? { dimensions: [...spec.dimensions] } : {}),
      measures: [...spec.measures],
    };
    const d1Result = await queryEventExploreFromD1(env, SITE_ID, d1Query);
    expect(d1Result.source).toBe("raw");

    // Verify every prepared statement stays within #425 D1 statement budgets.
    expect(trace.preparedSql.length).toBeGreaterThan(0);
    for (let i = 0; i < trace.preparedSql.length; i += 1) {
      const sql = trace.preparedSql[i]!;
      const bindings = trace.bindings[i] ?? [];
      expect(() => assertD1StatementBudget({ sql, bindings })).not.toThrow();
      expect(countExpandedD1Selects(sql)).toBeLessThanOrEqual(
        D1_MAX_EXPANDED_SELECTS,
      );
    }

    const demoResponse = executeDemoEventExplore(
      SITE_ID,
      {
        source: "event",
        timeRange: {
          kind: "absolute",
          from: new Date(FROM).toISOString(),
          to: new Date(NOW).toISOString(),
          timeZone: "UTC",
        },
        eventTargets: ["cart"],
        ...(spec.dimensions ? { dimensions: [...spec.dimensions] } : {}),
        measures: [...spec.measures],
        ...(spec.filterDsl
          ? { filter: { type: "dsl", expression: spec.filterDsl } }
          : {}),
      },
      NOW,
    );
    expect(demoResponse.status).toBe(200);
    expect(demoResponse.payload.ok).toBe(true);
    if (
      !demoResponse.payload.ok ||
      demoResponse.payload.data.source !== "event"
    ) {
      throw new Error("Expected Demo Event Explore result.");
    }

    const d1Rows = normalizeRows(d1Result.value.rows);
    const demoRows = normalizeRows(demoResponse.payload.data.rows);
    expect(demoRows).toEqual(d1Rows);
    return { rows: d1Rows, trace };
  } finally {
    mockDemoState.events = previousEvents;
    db.close();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Demo vs D1 Event Explore wildcard projection parity and SQL budgets", () => {
  it("explicitly orders wildcard projections by array index path and omits ORDER BY for exact paths", () => {
    const singleWildcard = compileJsonPointerValue("fe", "/items/*/sku");
    expect(singleWildcard.sql).toContain("ORDER BY resolved.ord ASC LIMIT 1");
    expect(singleWildcard.sql).toContain(
      "printf('%010d', CAST(child.key AS INTEGER))",
    );

    const nestedWildcard = compileJsonPointerValue(
      "fe",
      "/orders/*/items/*/sku",
    );
    expect(nestedWildcard.sql).toContain("ORDER BY resolved.ord ASC LIMIT 1");

    const exactPath = compileJsonPointerValue("fe", "/items/1/sku");
    expect(exactPath.sql).not.toContain("ORDER BY");
  });

  it("matches Demo and D1 Explore dimensions for single, nested, exact, literal '*', null, empty, missing, and >10 array index", async () => {
    const single = await runParityCase({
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
    });
    const singleMap = new Map(
      single.rows.map((r) => [
        r.dimensions.sku?.kind === "value"
          ? String(r.dimensions.sku.value)
          : r.dimensions.sku?.kind,
        r.measures.events,
      ]),
    );
    expect(singleMap).toEqual(
      new Map([
        ["A", 1],
        ["B", 1],
        ["IDX-2", 1],
        ["null", 1],
        ["missing", 2],
      ]),
    );

    const nested = await runParityCase({
      dimensions: [
        {
          id: "nestedSku",
          field: {
            kind: "property",
            path: "/orders/*/items/*/sku",
            valueType: "string",
          },
        },
      ],
      measures: [{ id: "events", operation: "count", entity: "event" }],
    });
    const nestedMap = new Map(
      nested.rows.map((r) => [
        r.dimensions.nestedSku?.kind === "value"
          ? String(r.dimensions.nestedSku.value)
          : r.dimensions.nestedSku?.kind,
        r.measures.events,
      ]),
    );
    expect(nestedMap).toEqual(
      new Map([
        ["O1-A", 1],
        ["O2-B", 1],
        ["null", 1],
        ["missing", 3],
      ]),
    );

    const exact = await runParityCase({
      dimensions: [
        {
          id: "secondSku",
          field: {
            kind: "property",
            path: "/items/1/sku",
            valueType: "string",
          },
        },
      ],
      measures: [{ id: "events", operation: "count", entity: "event" }],
    });
    const exactMap = new Map(
      exact.rows.map((r) => [
        r.dimensions.secondSku?.kind === "value"
          ? String(r.dimensions.secondSku.value)
          : r.dimensions.secondSku?.kind,
        r.measures.events,
      ]),
    );
    expect(exactMap).toEqual(
      new Map([
        ["B", 2],
        ["AFTER-NULL", 1],
        ["missing", 3],
      ]),
    );

    const rootStar = await runParityCase({
      dimensions: [
        {
          id: "star",
          field: { kind: "property", path: "/*", valueType: "string" },
        },
      ],
      measures: [{ id: "events", operation: "count", entity: "event" }],
    });
    const rootStarMap = new Map(
      rootStar.rows.map((r) => [
        r.dimensions.star?.kind === "value"
          ? String(r.dimensions.star.value)
          : r.dimensions.star?.kind,
        r.measures.events,
      ]),
    );
    expect(rootStarMap).toEqual(
      new Map([
        ["literal-star", 1],
        ["missing", 5],
      ]),
    );

    const objectStar = await runParityCase({
      dimensions: [
        {
          id: "objStar",
          field: { kind: "property", path: "/obj/*/sku", valueType: "string" },
        },
      ],
      measures: [{ id: "events", operation: "count", entity: "event" }],
    });
    const objectStarMap = new Map(
      objectStar.rows.map((r) => [
        r.dimensions.objStar?.kind === "value"
          ? String(r.dimensions.objStar.value)
          : r.dimensions.objStar?.kind,
        r.measures.events,
      ]),
    );
    expect(objectStarMap).toEqual(
      new Map([
        ["OBJ-STAR", 1],
        ["missing", 5],
      ]),
    );
  });

  it("matches Demo and D1 Explore measures on wildcard, nested wildcard, exact, and literal '*' paths", async () => {
    // First-matching prices for /items/*/price: 10 (e-basic), 25 (e-skip-first), null (e-null-first), missing (e-empty-arrays, e-missing), 2 (e-multi-digit-index)
    // Present numeric values: [10, 25, 2] -> count_present=3, count_distinct=3, sum=37, min=2, max=25
    const wildcardMeasures = await runParityCase({
      measures: [
        { id: "events", operation: "count", entity: "event" },
        {
          id: "present",
          operation: "count_present",
          field: {
            kind: "property",
            path: "/items/*/price",
            valueType: "number",
          },
        },
        {
          id: "distinctSku",
          operation: "count_distinct",
          field: {
            kind: "property",
            path: "/items/*/sku",
            valueType: "string",
          },
        },
        {
          id: "sumPrice",
          operation: "sum",
          field: {
            kind: "property",
            path: "/items/*/price",
            valueType: "number",
          },
        },
      ],
    });
    expect(wildcardMeasures.rows).toEqual([
      {
        dimensions: {},
        measures: {
          events: 6,
          present: 3,
          distinctSku: 3,
          sumPrice: 37,
        },
      },
    ]);

    const wildcardExtrema = await runParityCase({
      measures: [
        {
          id: "minPrice",
          operation: "min",
          field: {
            kind: "property",
            path: "/items/*/price",
            valueType: "number",
          },
        },
        {
          id: "maxPrice",
          operation: "max",
          field: {
            kind: "property",
            path: "/items/*/price",
            valueType: "number",
          },
        },
        {
          id: "exactSecondSum",
          operation: "sum",
          field: {
            kind: "property",
            path: "/items/1/price",
            valueType: "number",
          },
        },
      ],
    });
    expect(wildcardExtrema.rows).toEqual([
      {
        dimensions: {},
        measures: {
          minPrice: 2,
          maxPrice: 25,
          exactSecondSum: 144,
        },
      },
    ]);

    // Nested /orders/*/items/*/price: 5 (e-basic), 7 (e-skip-first), null (e-null-first), missing (others)
    // Present numeric values: [5, 7] -> sum=12, avg=6, min=5, max=7, present=2
    const nestedMeasures = await runParityCase({
      measures: [
        {
          id: "nestedPresent",
          operation: "count_present",
          field: {
            kind: "property",
            path: "/orders/*/items/*/price",
            valueType: "number",
          },
        },
        {
          id: "nestedSum",
          operation: "sum",
          field: {
            kind: "property",
            path: "/orders/*/items/*/price",
            valueType: "number",
          },
        },
        {
          id: "nestedAvg",
          operation: "avg",
          field: {
            kind: "property",
            path: "/orders/*/items/*/price",
            valueType: "number",
          },
        },
        {
          id: "objStarSum",
          operation: "sum",
          field: {
            kind: "property",
            path: "/obj/*/price",
            valueType: "number",
          },
        },
      ],
    });
    expect(nestedMeasures.rows).toEqual([
      {
        dimensions: {},
        measures: {
          nestedPresent: 2,
          nestedSum: 12,
          nestedAvg: 6,
          objStarSum: 42,
        },
      },
    ]);
  });

  it("preserves wildcard filter parity alongside wildcard dimensions and measures within #425 SQL budgets", async () => {
    // e-basic has items[0]={sku:'A',price:10}, items[1]={sku:'B',price:20} -> matches eq "B", projects sku='A', price=10
    // e-skip-first has items[1]={sku:'B',price:25} -> matches eq "B", projects sku='B', price=25
    const filtered = await runParityCase({
      dimensions: [
        {
          id: "sku",
          field: {
            kind: "property",
            path: "/items/*/sku",
            valueType: "string",
          },
        },
        {
          id: "nestedSku",
          field: {
            kind: "property",
            path: "/orders/*/items/*/sku",
            valueType: "string",
          },
        },
      ],
      measures: [
        { id: "events", operation: "count", entity: "event" },
        {
          id: "sumPrice",
          operation: "sum",
          field: {
            kind: "property",
            path: "/items/*/price",
            valueType: "number",
          },
        },
        {
          id: "nestedSum",
          operation: "sum",
          field: {
            kind: "property",
            path: "/orders/*/items/*/price",
            valueType: "number",
          },
        },
      ],
      filterDsl:
        'event.payload("/items/*/sku") eq "B" AND event.payload("/orders/*/items/*/sku") exists',
    });
    expect(filtered.rows).toEqual([
      {
        dimensions: {
          sku: { kind: "value", value: "A" },
          nestedSku: { kind: "value", value: "O1-A" },
        },
        measures: { events: 1, sumPrice: 10, nestedSum: 5 },
      },
      {
        dimensions: {
          sku: { kind: "value", value: "B" },
          nestedSku: { kind: "value", value: "O2-B" },
        },
        measures: { events: 1, sumPrice: 25, nestedSum: 7 },
      },
    ]);

    const notExistsFiltered = await runParityCase({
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
      filterDsl: 'event.payload("/items/*/sku") notExists',
    });
    expect(notExistsFiltered.rows).toEqual([
      {
        dimensions: { sku: { kind: "missing" } },
        measures: { events: 2 },
      },
    ]);
  });

  it("matches Demo Explore and D1 SQLite for terminal [], {}, null, and scalar leaves across exists/notExists/isEmpty/notEmpty/neq/in/notIn", async () => {
    const containerEvents: readonly ParityEventFixture[] = [
      {
        eventId: "c-arr-empty",
        occurredAt: FROM + 10_000,
        properties: { caseId: "arr-empty", items: [{ sku: [] }] },
      },
      {
        eventId: "c-arr-nonempty",
        occurredAt: FROM + 15_000,
        properties: { caseId: "arr-nonempty", items: [{ sku: [1] }] },
      },
      {
        eventId: "c-obj-empty",
        occurredAt: FROM + 20_000,
        properties: { caseId: "obj-empty", items: [{ sku: {} }] },
      },
      {
        eventId: "c-obj-nonempty",
        occurredAt: FROM + 25_000,
        properties: { caseId: "obj-nonempty", items: [{ sku: { q: 1 } }] },
      },
      {
        eventId: "c-null",
        occurredAt: FROM + 30_000,
        properties: { caseId: "null", items: [{ sku: null }] },
      },
      {
        eventId: "c-empty-str",
        occurredAt: FROM + 35_000,
        properties: { caseId: "empty-str", items: [{ sku: "" }] },
      },
      {
        eventId: "c-str-a",
        occurredAt: FROM + 40_000,
        properties: { caseId: "str-a", items: [{ sku: "A" }] },
      },
      {
        eventId: "c-str-b",
        occurredAt: FROM + 45_000,
        properties: { caseId: "str-b", items: [{ sku: "B" }] },
      },
      {
        eventId: "c-num",
        occurredAt: FROM + 50_000,
        properties: { caseId: "num", items: [{ sku: 1 }] },
      },
      {
        eventId: "c-bool",
        occurredAt: FROM + 55_000,
        properties: { caseId: "bool", items: [{ sku: false }] },
      },
      {
        eventId: "c-mixed-container-null",
        occurredAt: FROM + 60_000,
        properties: {
          caseId: "mixed-container-null",
          items: [{ sku: { q: 1 } }, { sku: null }],
        },
      },
      {
        eventId: "c-mixed-empty-str-a",
        occurredAt: FROM + 65_000,
        properties: {
          caseId: "mixed-empty-str-a",
          items: [{ sku: [] }, { sku: "A" }],
        },
      },
      {
        eventId: "c-missing-leaf",
        occurredAt: FROM + 70_000,
        properties: { caseId: "missing-leaf", items: [{ other: 1 }] },
      },
      {
        eventId: "c-empty-items",
        occurredAt: FROM + 75_000,
        properties: { caseId: "empty-items", items: [] },
      },
    ];

    const expressions = [
      'event.payload("/items/*/sku") exists',
      'event.payload("/items/*/sku") notExists',
      'event.payload("/items/*/sku") isNull',
      'event.payload("/items/*/sku") notNull',
      'event.payload("/items/*/sku") isEmpty',
      'event.payload("/items/*/sku") notEmpty',
      'event.payload("/items/*/sku") eq "A"',
      'event.payload("/items/*/sku") neq "A"',
      'event.payload("/items/*/sku") neq 1',
      'event.payload("/items/*/sku") in ["A"]',
      'event.payload("/items/*/sku") in [null]',
      'event.payload("/items/*/sku") in [null, "A"]',
      'event.payload("/items/*/sku") in [false, "A", 1]',
      'event.payload("/items/*/sku") notIn ["A"]',
      'event.payload("/items/*/sku") notIn [null]',
      'event.payload("/items/*/sku") notIn [null, "A"]',
      'event.payload("/items/*/sku") notIn ["A", 1, false]',
      'event.payload("/items/*/sku") gt 0',
      'event.payload("/items/*/sku") between [0, 2]',
      'event.payload("/items/*/sku") contains "A"',
    ] as const;

    // 1. Direct evaluateFilterDocument vs compileExactJsonPointerPredicate on real Node SQLite.
    const { db } = createD1Fixture(undefined, containerEvents);
    try {
      const dataset = {
        pages: [
          {
            kind: "page" as const,
            id: SHARED_VISIT.visitId,
            time: SHARED_VISIT.startedAt,
            visitId: SHARED_VISIT.visitId,
            sessionId: SHARED_VISIT.sessionId,
            visitorId: SHARED_VISIT.visitorId,
            fields: { "page.path": SHARED_VISIT.pathname },
          },
        ],
        events: containerEvents.map((e) => ({
          kind: "event" as const,
          id: e.eventId,
          time: e.occurredAt,
          visitId: SHARED_VISIT.visitId,
          sessionId: SHARED_VISIT.sessionId,
          visitorId: SHARED_VISIT.visitorId,
          fields: { "event.name": "cart", "event.key": "cart" },
          payload: e.properties,
        })),
        coverageRange: { startMs: FROM, endExclusiveMs: NOW },
      };

      for (const expression of expressions) {
        const doc = parseFilterDsl(expression, analyticsFilterRegistry);
        if (!doc.root || doc.root.kind !== "condition") {
          throw new TypeError("Expected filter condition.");
        }
        const compiled = compileExactJsonPointerPredicate(doc.root, "e");
        const sql = `SELECT e.event_id FROM events e WHERE ${compiled.sql} ORDER BY e.event_id`;
        expect(() =>
          assertD1StatementBudget({ sql, bindings: [...compiled.bindings] }),
        ).not.toThrow();
        expect(countExpandedD1Selects(sql)).toBeLessThanOrEqual(
          D1_MAX_EXPANDED_SELECTS,
        );
        const sqliteIds = (
          db.prepare(sql).all(...compiled.bindings) as { event_id: string }[]
        ).map((row) => row.event_id);

        const demoIds = [
          ...evaluateFilterDocument(doc, dataset, {
            scope: "event",
            candidateRange: { startMs: FROM, endExclusiveMs: NOW },
            reportingTimeZone: "UTC",
            capturedAtMs: NOW,
          }).matchingEventIds,
        ].sort();

        expect(demoIds, expression).toEqual(sqliteIds);
      }
    } finally {
      db.close();
    }

    // 2. Full end-to-end Demo Event Explore vs D1 Event Explore across key container/null operators.
    for (const filterDsl of [
      'event.payload("/items/*/sku") exists',
      'event.payload("/items/*/sku") notExists',
      'event.payload("/items/*/sku") isEmpty',
      'event.payload("/items/*/sku") notEmpty',
      'event.payload("/items/*/sku") neq "A"',
      'event.payload("/items/*/sku") in [null, "A"]',
      'event.payload("/items/*/sku") notIn ["A"]',
      'event.payload("/items/*/sku") notIn [null, "A"]',
    ]) {
      const result = await runParityCase({
        events: containerEvents,
        dimensions: [
          {
            id: "caseId",
            field: { kind: "property", path: "/caseId", valueType: "string" },
          },
        ],
        measures: [{ id: "events", operation: "count", entity: "event" }],
        filterDsl,
      });
      const matchedCases = result.rows
        .map((row) =>
          row.dimensions.caseId?.kind === "value"
            ? String(row.dimensions.caseId.value)
            : "",
        )
        .sort();
      if (filterDsl === 'event.payload("/items/*/sku") exists') {
        expect(matchedCases).toContain("arr-empty");
        expect(matchedCases).toContain("obj-empty");
        expect(matchedCases).toContain("obj-nonempty");
        expect(matchedCases).toContain("null");
        expect(matchedCases).not.toContain("missing-leaf");
        expect(matchedCases).not.toContain("empty-items");
      } else if (filterDsl === 'event.payload("/items/*/sku") notExists') {
        expect(matchedCases).toEqual(["empty-items", "missing-leaf"]);
      } else if (filterDsl === 'event.payload("/items/*/sku") isEmpty') {
        expect(matchedCases).toEqual([
          "arr-empty",
          "empty-str",
          "mixed-empty-str-a",
          "obj-empty",
        ]);
      } else if (filterDsl === 'event.payload("/items/*/sku") neq "A"') {
        expect(matchedCases).toEqual(["bool", "empty-str", "num", "str-b"]);
      } else if (filterDsl === 'event.payload("/items/*/sku") notIn ["A"]') {
        expect(matchedCases).toEqual([
          "bool",
          "empty-str",
          "mixed-container-null",
          "null",
          "num",
          "str-b",
        ]);
      }
    }
  });

  it("matches Demo Explore and D1 SQLite on real ordinary custom events (containers, nulls, missing, multiple leaves, exact numeric indexes, literal '*', and event/session/visitor scoping)", async () => {
    const ordinaryFixtures: readonly {
      readonly visitId: string;
      readonly sessionId: string;
      readonly visitorId: string;
      readonly eventName: string;
      readonly startedAt: number;
      readonly properties: Record<string, unknown>;
    }[] = [
      {
        visitId: "ov-arr-empty",
        sessionId: "s-shared",
        visitorId: "u-shared",
        eventName: "cart",
        startedAt: FROM + 10_000,
        properties: { caseId: "arr-empty", items: [{ sku: [] }] },
      },
      {
        visitId: "ov-arr-nonempty",
        sessionId: "s-arr-nonempty",
        visitorId: "u-arr-nonempty",
        eventName: "cart",
        startedAt: FROM + 15_000,
        properties: { caseId: "arr-nonempty", items: [{ sku: [1] }] },
      },
      {
        visitId: "ov-obj-empty",
        sessionId: "s-obj-empty",
        visitorId: "u-obj-empty",
        eventName: "cart",
        startedAt: FROM + 20_000,
        properties: { caseId: "obj-empty", items: [{ sku: {} }] },
      },
      {
        visitId: "ov-obj-nonempty",
        sessionId: "s-obj-nonempty",
        visitorId: "u-obj-nonempty",
        eventName: "cart",
        startedAt: FROM + 25_000,
        properties: { caseId: "obj-nonempty", items: [{ sku: { q: 1 } }] },
      },
      {
        visitId: "ov-null",
        sessionId: "s-null",
        visitorId: "u-null",
        eventName: "cart",
        startedAt: FROM + 30_000,
        properties: { caseId: "null-only", items: [{ sku: null }] },
      },
      {
        visitId: "ov-missing-leaf",
        sessionId: "s-missing-leaf",
        visitorId: "u-missing-leaf",
        eventName: "cart",
        startedAt: FROM + 35_000,
        properties: { caseId: "missing-leaf", items: [{ other: 1 }] },
      },
      {
        visitId: "ov-empty-items",
        sessionId: "s-empty-items",
        visitorId: "u-empty-items",
        eventName: "cart",
        startedAt: FROM + 40_000,
        properties: { caseId: "empty-items", items: [] },
      },
      {
        visitId: "ov-mixed-null-b",
        sessionId: "s-shared",
        visitorId: "u-shared",
        eventName: "cart",
        startedAt: FROM + 45_000,
        properties: {
          caseId: "mixed-null-b",
          items: [{ sku: null }, { sku: "B" }],
        },
      },
      {
        visitId: "ov-multi-leaves",
        sessionId: "s-other-same-visitor",
        visitorId: "u-shared",
        eventName: "cart",
        startedAt: FROM + 50_000,
        properties: {
          caseId: "multi-leaves",
          items: [{ sku: "A" }, { sku: "B" }, { sku: "C" }],
        },
      },
      {
        visitId: "ov-literal-star",
        sessionId: "s-literal-star",
        visitorId: "u-literal-star",
        eventName: "cart",
        startedAt: FROM + 55_000,
        properties: {
          caseId: "literal-star",
          "*": "root-star",
          items: [{ "*": "item-star", sku: "STAR-SKU" }],
        },
      },
    ];

    const previousVisits = mockDemoState.visits;
    const previousEvents = mockDemoState.events;
    mockDemoState.visits = ordinaryFixtures.map((fixture) => ({
      ...SHARED_VISIT,
      visitId: fixture.visitId,
      sessionId: fixture.sessionId,
      visitorId: fixture.visitorId,
      startedAt: fixture.startedAt,
      eventType: fixture.eventName,
      customEventPayload: fixture.properties,
    }));
    // Empty canvas events so executeDemoEventExplore exercises the real
    // createDemoSiteEventFacts -> createDemoCustomEventFacts ordinary custom-event source.
    mockDemoState.events = [];

    const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE sites(id TEXT PRIMARY KEY, created_at INTEGER);
      INSERT INTO sites VALUES ('${SITE_ID}', 0);
      CREATE TABLE site_identities(site_pk INTEGER PRIMARY KEY, site_id TEXT UNIQUE);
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
      INSERT INTO site_identities VALUES (1, '${SITE_ID}');
      INSERT INTO event_names(id, site_pk, name) VALUES (1, 1, 'cart');
    `);
    const insertVisit = db.prepare(
      `INSERT INTO visits(site_pk, site_id, visit_id, session_id, visitor_id, pathname, started_at)
       VALUES (1, ?, ?, ?, ?, '/shop', ?)`,
    );
    for (const fixture of ordinaryFixtures) {
      insertVisit.run(
        SITE_ID,
        fixture.visitId,
        fixture.sessionId,
        fixture.visitorId,
        fixture.startedAt,
      );
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: `${fixture.visitId}:${fixture.eventName}`,
        eventNameId: 1,
        occurredAt: fixture.startedAt + 1_000,
        visitId: fixture.visitId,
        properties: fixture.properties,
      });
    }
    const env = {
      DB: createSqliteD1Database(db, trace),
      MAIN_SECRET: "local-test-secret",
    } as never;

    try {
      const runOrdinaryCase = async (
        filterDsl: string,
        scope: "event" | "session" | "visitor" = "event",
      ) => {
        const beforeSql = trace.preparedSql.length;
        const filters = parseFilterDsl(filterDsl, analyticsFilterRegistry);
        const scopePlan = createScopedFilterPlan("explore", filters, scope);
        const d1Result = await queryEventExploreFromD1(env, SITE_ID, {
          context: siteQueryContext(SITE_ID, "private-dashboard"),
          authorizationFingerprint: "fixture-authorized-principal",
          time: createQueryTime(FROM, NOW, "UTC", NOW),
          filters,
          scopePreference: scope,
          ...(scopePlan ? { scopePlan } : {}),
          grain: "event",
          eventTargets: ["cart"],
          dimensions: [
            {
              id: "caseId",
              field: { kind: "property", path: "/caseId", valueType: "string" },
            },
          ],
          measures: [{ id: "events", operation: "count", entity: "event" }],
        });
        expect(d1Result.source).toBe("raw");
        for (let i = beforeSql; i < trace.preparedSql.length; i += 1) {
          const sql = trace.preparedSql[i]!;
          const bindings = trace.bindings[i] ?? [];
          expect(() =>
            assertD1StatementBudget({ sql, bindings }),
          ).not.toThrow();
          expect(countExpandedD1Selects(sql)).toBeLessThanOrEqual(
            D1_MAX_EXPANDED_SELECTS,
          );
        }

        const demoResponse = executeDemoEventExplore(
          SITE_ID,
          {
            source: "event",
            timeRange: {
              kind: "absolute",
              from: new Date(FROM).toISOString(),
              to: new Date(NOW).toISOString(),
              timeZone: "UTC",
            },
            scope,
            eventTargets: ["cart"],
            dimensions: [
              {
                id: "caseId",
                field: {
                  kind: "property",
                  path: "/caseId",
                  valueType: "string",
                },
              },
            ],
            measures: [{ id: "events", operation: "count", entity: "event" }],
            filter: { type: "dsl", expression: filterDsl },
          },
          NOW,
        );
        expect(demoResponse.status).toBe(200);
        expect(demoResponse.payload.ok).toBe(true);
        if (
          !demoResponse.payload.ok ||
          demoResponse.payload.data.source !== "event"
        ) {
          throw new Error("Expected Demo Event Explore result.");
        }

        const d1Rows = normalizeRows(d1Result.value.rows);
        const demoRows = normalizeRows(demoResponse.payload.data.rows);
        expect(demoRows, `${scope}: ${filterDsl}`).toEqual(d1Rows);
        return d1Rows
          .map((row) =>
            row.dimensions.caseId?.kind === "value"
              ? String(row.dimensions.caseId.value)
              : "",
          )
          .sort();
      };

      // Wildcard container, null, missing, multiple leaves, and equality/negation checks
      const existsCases = await runOrdinaryCase(
        'event.payload("/items/*/sku") exists',
      );
      expect(existsCases).toEqual([
        "arr-empty",
        "arr-nonempty",
        "literal-star",
        "mixed-null-b",
        "multi-leaves",
        "null-only",
        "obj-empty",
        "obj-nonempty",
      ]);
      expect(
        await runOrdinaryCase('event.payload("/items/*/sku") notExists'),
      ).toEqual(["empty-items", "missing-leaf"]);
      expect(
        await runOrdinaryCase('event.payload("/items/*/sku") isEmpty'),
      ).toEqual(["arr-empty", "obj-empty"]);
      expect(
        await runOrdinaryCase('event.payload("/items/*/sku") eq "B"'),
      ).toEqual(["mixed-null-b", "multi-leaves"]);
      expect(
        await runOrdinaryCase('event.payload("/items/*/sku") neq "A"'),
      ).toEqual(["literal-star", "mixed-null-b", "multi-leaves"]);
      expect(
        await runOrdinaryCase('event.payload("/items/*/sku") in [null, "B"]'),
      ).toEqual(["mixed-null-b", "multi-leaves", "null-only"]);

      // Exact numeric index parity (including container at /items/0/sku)
      expect(
        await runOrdinaryCase('event.payload("/items/0/sku") exists'),
      ).toEqual([
        "arr-empty",
        "arr-nonempty",
        "literal-star",
        "mixed-null-b",
        "multi-leaves",
        "null-only",
        "obj-empty",
        "obj-nonempty",
      ]);
      expect(
        await runOrdinaryCase('event.payload("/items/0/sku") notExists'),
      ).toEqual(["empty-items", "missing-leaf"]);
      expect(
        await runOrdinaryCase('event.payload("/items/1/sku") eq "B"'),
      ).toEqual(["mixed-null-b", "multi-leaves"]);

      // Literal "*" object key controls
      expect(
        await runOrdinaryCase('event.payload("/*") eq "root-star"'),
      ).toEqual(["literal-star"]);
      expect(
        await runOrdinaryCase('event.payload("/items/0/*") eq "item-star"'),
      ).toEqual(["literal-star"]);

      // Event, session, and visitor scoping on Demo Explore for real ordinary custom events:
      // arr-empty is in (s-shared, u-shared), mixed-null-b is in (s-shared, u-shared),
      // multi-leaves is in (s-other-same-visitor, u-shared).
      const runDemoScopeCase = (scope: "event" | "session" | "visitor") => {
        const res = executeDemoEventExplore(
          SITE_ID,
          {
            source: "event",
            timeRange: {
              kind: "absolute",
              from: new Date(FROM).toISOString(),
              to: new Date(NOW).toISOString(),
              timeZone: "UTC",
            },
            scope,
            eventTargets: ["cart"],
            dimensions: [
              {
                id: "caseId",
                field: {
                  kind: "property",
                  path: "/caseId",
                  valueType: "string",
                },
              },
            ],
            measures: [{ id: "events", operation: "count", entity: "event" }],
            filter: {
              type: "dsl",
              expression: 'event.payload("/items/0/sku") isEmpty',
            },
          },
          NOW,
        );
        expect(res.status).toBe(200);
        if (!res.payload.ok || res.payload.data.source !== "event") {
          throw new Error("Expected Demo Event Explore result.");
        }
        return res.payload.data.rows
          .map((row) =>
            row.dimensions.caseId?.kind === "value"
              ? String(row.dimensions.caseId.value)
              : "",
          )
          .sort();
      };
      expect(runDemoScopeCase("event")).toEqual(["arr-empty", "obj-empty"]);
      expect(runDemoScopeCase("session")).toEqual([
        "arr-empty",
        "mixed-null-b",
        "obj-empty",
      ]);
      expect(runDemoScopeCase("visitor")).toEqual([
        "arr-empty",
        "mixed-null-b",
        "multi-leaves",
        "obj-empty",
      ]);
    } finally {
      mockDemoState.visits = previousVisits;
      mockDemoState.events = previousEvents;
      db.close();
    }
  });

  it("matches SQLite D1 on system @purchase event.name isolation and previous-period comparison windows", async () => {
    const db = new DatabaseSync(":memory:");
    const previousVisits = mockDemoState.visits;
    const previousEvents = mockDemoState.events;
    try {
      db.exec(`
        CREATE TABLE sites(id TEXT PRIMARY KEY, created_at INTEGER);
        INSERT INTO sites VALUES ('${SITE_ID}', 0);
        CREATE TABLE site_identities(site_pk INTEGER PRIMARY KEY, site_id TEXT UNIQUE);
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
        INSERT INTO site_identities VALUES (1, '${SITE_ID}');
        INSERT INTO event_names(id, site_pk, name) VALUES (1, 1, 'purchase');
      `);

      const currentStartedAt = FROM + 10_000;
      const currentOccurredAt = FROM + 11_000;
      const prevFrom = FROM - 3_600_000 - 1;
      const prevTo = FROM - 1;
      const prevStartedAt = prevFrom + 10_000;
      const prevOccurredAt = prevFrom + 11_000;

      db.prepare(
        `INSERT INTO visits(site_pk, site_id, visit_id, session_id, visitor_id, pathname, started_at)
         VALUES (1, '${SITE_ID}', ?, ?, ?, '/checkout', ?)`,
      ).run("v-curr-purchase", "s-curr", "u-curr", currentStartedAt);
      db.prepare(
        `INSERT INTO visits(site_pk, site_id, visit_id, session_id, visitor_id, pathname, started_at)
         VALUES (1, '${SITE_ID}', ?, ?, ?, '/checkout', ?)`,
      ).run("v-prev-purchase", "s-prev", "u-prev", prevStartedAt);

      // System @purchase (-1) associated with a purchase visit in the current window
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "e-sys-purchase",
        eventNameId: -1,
        occurredAt: currentOccurredAt,
        source: "server",
        visitId: "v-curr-purchase",
        properties: { amountMinor: 4900, sku: "SYS-1" },
      });
      // Qualifying ordinary purchase event in the previous period
      insertFixtureEvent(db, {
        sitePk: 1,
        eventId: "e-prev-purchase",
        eventNameId: 1,
        occurredAt: prevOccurredAt,
        source: "browser",
        visitId: "v-prev-purchase",
        properties: { amountMinor: 1900, sku: "PREV-1" },
      });

      const currentVisit: DemoVisitFact = {
        ...SHARED_VISIT,
        visitId: "v-curr-purchase",
        sessionId: "s-curr",
        visitorId: "u-curr",
        startedAt: currentStartedAt,
        pathname: "/checkout",
        eventType: "purchase",
      };
      const prevVisit: DemoVisitFact = {
        ...SHARED_VISIT,
        visitId: "v-prev-purchase",
        sessionId: "s-prev",
        visitorId: "u-prev",
        startedAt: prevStartedAt,
        pathname: "/checkout",
        eventType: "purchase",
        customEventPayload: { amountMinor: 1900, sku: "PREV-1" },
      };
      const sysPurchaseFact: DemoCustomEventFact = {
        eventId: "e-sys-purchase",
        eventName: "@purchase",
        system: true,
        source: "server",
        properties: { amountMinor: 4900, sku: "SYS-1" },
        occurredAt: currentOccurredAt,
        receivedAt: currentOccurredAt + 120,
        sequence: 1,
        visit: currentVisit,
      };
      const prevPurchaseFact: DemoCustomEventFact = {
        ...createDemoCustomEventFacts([prevVisit])[0]!,
        eventId: "e-prev-purchase",
        occurredAt: prevOccurredAt,
      };

      const env = {
        DB: createSqliteD1Database(db),
        MAIN_SECRET: "local-test-secret",
      } as never;

      const queryD1Count = async (
        dsl: string,
        startMs: number,
        endExclusiveMs: number,
        scopePreference: "event" | "session" | "visitor" = "event",
      ) => {
        const filters = parseFilterDsl(dsl, analyticsFilterRegistry);
        const query: EventExploreQuery = {
          context: siteQueryContext(SITE_ID, "private-dashboard"),
          authorizationFingerprint: "fixture-authorized-principal",
          time: createQueryTime(startMs, endExclusiveMs, "UTC", NOW),
          filters,
          scopePreference,
          grain: "event",
          dimensions: [],
          measures: [{ id: "events", operation: "count", entity: "event" }],
        };
        const prepared = prepareScopedQuery("explore", query);
        const res = await queryEventExploreFromD1(env, SITE_ID, prepared);
        return Number(res.value.rows[0]?.measures.events ?? 0);
      };

      // 1. System @purchase must NOT match ordinary event.name="purchase" in either SQLite or Demo
      const nameOnlyFilter = 'event.name eq "purchase"';
      const nameFilter =
        'event.name eq "purchase" AND event.payload("/amountMinor") gt 0';
      const keyFilter =
        'event.key eq "system:@purchase" AND event.payload("/amountMinor") gt 0';
      const notExistsFilter =
        'event.name notExists AND event.payload("/amountMinor") gt 0';

      // Pure event.name eq "purchase" without payload predicate must also exclude system @purchase
      expect(await queryD1Count(nameOnlyFilter, FROM, NOW)).toBe(0);
      expect(
        filterDemoCustomEventsByPayload(
          [sysPurchaseFact],
          parseDemoFilters({
            from: FROM,
            to: NOW,
            __filterDsl: nameOnlyFilter,
          }),
        ),
      ).toHaveLength(0);

      expect(await queryD1Count(nameFilter, FROM, NOW)).toBe(0);
      expect(
        filterDemoCustomEventsByPayload(
          [sysPurchaseFact],
          parseDemoFilters({ from: FROM, to: NOW, __filterDsl: nameFilter }),
        ),
      ).toHaveLength(0);

      expect(await queryD1Count(keyFilter, FROM, NOW)).toBe(1);
      expect(
        filterDemoCustomEventsByPayload(
          [sysPurchaseFact],
          parseDemoFilters({ from: FROM, to: NOW, __filterDsl: keyFilter }),
        ),
      ).toHaveLength(1);

      expect(await queryD1Count(notExistsFilter, FROM, NOW)).toBe(1);
      expect(
        filterDemoCustomEventsByPayload(
          [sysPurchaseFact],
          parseDemoFilters({
            from: FROM,
            to: NOW,
            __filterDsl: notExistsFilter,
          }),
        ),
      ).toHaveLength(1);

      // 2. Previous-period comparison window parity (Demo resolveDemoComparison vs SQLite D1 window)
      // Include runtime-supplied current readRange/filterRange bounds and relative @range time filter at session scope.
      const relativeCompareParams = {
        compare: "previous",
        from: FROM,
        to: NOW,
        readFromMs: FROM,
        readToMs: NOW,
        __filterRangeExplicit: "true",
        filterFromMs: FROM,
        filterToMs: NOW,
        scope: "session",
        __filterDsl:
          'time gte @range.start AND time lt @range.end AND EVENT { $.name eq "purchase" AND $.payload("/sku") eq "PREV-1" } exists',
      };
      const currentFilters = parseDemoFilters(relativeCompareParams);
      const comparison = resolveDemoComparison(
        relativeCompareParams,
        currentFilters,
      );
      expect(comparison).not.toBeNull();
      expect(comparison!.from).toBe(prevFrom);
      expect(comparison!.to).toBe(prevTo);
      expect(comparison!.filters.readRange).toBeUndefined();
      expect(comparison!.filters.filterRange).toBeUndefined();

      const d1PrevCount = await queryD1Count(
        relativeCompareParams.__filterDsl,
        comparison!.from,
        comparison!.to,
        "session",
      );
      const demoPrevMatches = filterDemoCustomEventsByPayload(
        [prevPurchaseFact],
        comparison!.filters,
      );
      expect(d1PrevCount).toBe(1);
      expect(demoPrevMatches).toHaveLength(d1PrevCount);
    } finally {
      mockDemoState.visits = previousVisits;
      mockDemoState.events = previousEvents;
      db.close();
    }
  });
});
