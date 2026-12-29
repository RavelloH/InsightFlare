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
import type { DemoVisitFact } from "@/lib/demo/realtime/types";
import {
  createQueryTime,
  EMPTY_FILTER_DOCUMENT,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import type {
  EventExploreQuery,
  EventExploreRow,
} from "@/lib/edge/analytics/contract/operations/events";
import { VISIT_SOURCE_COLUMNS } from "@/lib/edge/analytics/providers/d1/internal/core-sources";
import { queryEventExploreFromD1 } from "@/lib/edge/analytics/providers/d1/internal/events-explore";
import { compileJsonPointerValue } from "@/lib/edge/analytics/providers/d1/internal/filter-json-pointer-value";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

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

vi.mock("@/lib/demo/realtime/events-facts", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createDemoSiteEventFacts: () => [],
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

function createD1Fixture(trace?: SqliteD1Trace) {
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
  for (const event of SHARED_EVENTS) {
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
}) {
  const trace: SqliteD1Trace = { preparedSql: [], bindings: [] };
  const { db, env } = createD1Fixture(trace);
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
});
