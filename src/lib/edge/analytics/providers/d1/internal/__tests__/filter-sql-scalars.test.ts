// @vitest-environment node
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { arithmeticFixtures } from "@/lib/analytics/__tests__/arithmetic-fixtures";
import { composeBoundCtes } from "@/lib/edge/analytics/providers/d1/internal/filter-qualification";
import { compileCollectionSqlQualification } from "@/lib/edge/analytics/providers/d1/internal/filter-sql-collections";
import { expandCustomEventData } from "@/lib/edge/ingest/custom-event-json";
import { evaluateFilterDocument } from "@/lib/filter-contract";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";

function fixture(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE events(event_pk INTEGER PRIMARY KEY, site_pk INTEGER, properties_json TEXT NOT NULL)",
  );
  const addEvent = db.prepare("INSERT INTO events VALUES(?,1,?)");
  for (const [eventPk, data] of [
    [101, { amount: 5, sku: "pro", flag: true, hetero: 1 }],
    [102, { amount: "5", sku: "pro", flag: "true", hetero: "1" }],
    [103, { amount: null, sku: "free", flag: false, hetero: true }],
    [104, { sku: "free", hetero: false }],
  ] as const) {
    if (!expandCustomEventData(data).ok) throw new Error("invalid payload");
    addEvent.run(eventPk, JSON.stringify(data));
  }
  return db;
}

const source = `
  scope_raw_visits(site_pk, site_id, visit_id, session_id, visitor_id, pathname, duration_ms, started_at) AS (
    VALUES (1,'a','v1','s1','u1','/home',10,1)
  ),
  scope_raw_events_values(site_pk, site_id, event_pk, event_id, visit_id, session_id, visitor_id, pathname, event_name, occurred_at) AS (
    VALUES (1,'a',101,'e1','v1','s1','u1','/home','purchase',2),
           (1,'a',102,'e2','v1','s1','u1','/home','purchase',3),
           (1,'a',103,'e3','v1','s1','u1','/home','view',4),
           (1,'a',104,'e4','v1','s1','u1','/home','view',5)
  ),
  scope_raw_events_tagged AS (
    SELECT *, CASE WHEN event_id='e2' THEN 1 ELSE 0 END AS event_system,
      CASE WHEN event_id='e2' THEN 'server' WHEN event_id='e4' THEN 'unknown' ELSE 'browser' END AS event_source
    FROM scope_raw_events_values
  ),
  scope_raw_events AS (SELECT source.*, 0 AS event_system, tagged.event_source
    FROM scope_raw_events_values source JOIN scope_raw_events_tagged tagged USING(event_id))`;

function qualifies(
  db: DatabaseSync,
  expression: string,
  tagged = false,
): boolean {
  const result = compileCollectionSqlQualification(
    parseFilterDsl(expression, analyticsFilterRegistry),
    "session",
  );
  expect(result.kind).toBe("entity");
  if (result.kind !== "entity") return false;
  const composed = composeBoundCtes(result.ctes);
  const rows = db
    .prepare(
      `WITH ${tagged ? source.replace("0 AS event_system, tagged", "tagged.event_system, tagged") : source}, ${composed.ctes}
    SELECT entity_id FROM ${result.qualifiedEntityRelation}`,
    )
    .all(...composed.bindings.map((item) => item.value));
  return rows.length === 1;
}

describe("P3 typed SQL scalar aggregation", () => {
  it("supports actual stored key/source members, nested selectors, and real division", () => {
    const db = fixture();
    try {
      expect(qualifies(db, 'first(EVENT).key eq "custom:purchase"', true)).toBe(
        true,
      );
      expect(
        qualifies(
          db,
          'count(EVENT { $.key eq "system:purchase" AND $.source eq "server" }) eq 1',
          true,
        ),
      ).toBe(true);
      expect(qualifies(db, "countDistinct(EVENT -> source) eq 3", true)).toBe(
        true,
      );
      expect(
        qualifies(db, 'count(EVENT { $.source eq "unknown" }) eq 1', true),
      ).toBe(true);
      expect(
        qualifies(
          db,
          'div(count(PAGE), count(EVENT { $.source eq "browser" })) eq 0.5',
          true,
        ),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("differentially evaluates the shared numeric oracle through real SQLite and Filter JS", () => {
    const db = fixture();
    try {
      for (const { operator, left, right, expected } of arithmeticFixtures) {
        const payload = { oracleLeft: left, oracleRight: right };
        db.prepare(
          "UPDATE events SET properties_json=? WHERE event_pk=101",
        ).run(JSON.stringify(payload));
        const condition =
          operator +
          '(sum(EVENT -> payload("/oracleLeft")), sum(EVENT -> payload("/oracleRight"))) ' +
          (expected === null ? "isNull" : "eq " + expected);
        expect(qualifies(db, condition), condition).toBe(true);
        const matches = evaluateFilterDocument(
          parseFilterDsl(condition, analyticsFilterRegistry),
          {
            pages: [
              {
                kind: "page",
                id: "v1",
                visitId: "v1",
                sessionId: "s1",
                visitorId: "u1",
                time: 1,
                fields: {},
              },
            ],
            events: [
              {
                kind: "event",
                id: "e1",
                visitId: "v1",
                sessionId: "s1",
                visitorId: "u1",
                time: 2,
                fields: {},
                payload,
              },
            ],
            coverageRange: { startMs: 0, endExclusiveMs: 10 },
          },
          {
            scope: "session",
            candidateRange: { startMs: 0, endExclusiveMs: 10 },
            reportingTimeZone: "UTC",
            capturedAtMs: 9,
          },
        );
        expect(matches.matchingScopeEntityIds.has("s1"), condition).toBe(true);
      }
    } finally {
      db.close();
    }
  });

  it("distinguishes JSON numbers, strings, null and Missing for countDistinct", () => {
    const db = fixture();
    try {
      expect(
        qualifies(db, 'countDistinct(EVENT -> payload("/amount")) eq 3'),
      ).toBe(true);
      expect(
        qualifies(db, 'countDistinct(EVENT -> payload("/amount")) eq 2'),
      ).toBe(false);
      expect(
        qualifies(db, 'countDistinct(EVENT -> payload("/missing")) eq 0'),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("aggregates only numeric JSON projection values", () => {
    const db = fixture();
    try {
      expect(qualifies(db, 'sum(EVENT -> payload("/amount")) eq 5')).toBe(true);
      expect(qualifies(db, 'avg(EVENT -> payload("/amount")) eq 5')).toBe(true);
      expect(qualifies(db, 'sum(EVENT -> payload("/missing")) eq 0')).toBe(
        true,
      );
      expect(qualifies(db, 'avg(EVENT -> payload("/missing")) isNull')).toBe(
        true,
      );
    } finally {
      db.close();
    }
  });

  it("supports first/last/nth of registered Event members and projected JSON scalars", () => {
    const db = fixture();
    try {
      expect(qualifies(db, 'first(EVENT).name eq "purchase"')).toBe(true);
      expect(qualifies(db, 'last(EVENT).name eq "view"')).toBe(true);
      expect(qualifies(db, 'nth(EVENT,2).name eq "purchase"')).toBe(true);
      expect(qualifies(db, 'first(EVENT -> payload("/amount")) eq 5')).toBe(
        true,
      );
      expect(qualifies(db, 'last(EVENT -> payload("/sku")) eq "free"')).toBe(
        true,
      );
      expect(qualifies(db, 'nth(EVENT -> payload("/sku"),2) eq "pro"')).toBe(
        true,
      );
      expect(qualifies(db, 'count(EVENT -> payload("/amount")) eq 3')).toBe(
        true,
      );
      expect(qualifies(db, 'count(EVENT -> payload("/missing")) eq 0')).toBe(
        true,
      );
      expect(qualifies(db, 'first(EVENT -> name) eq "purchase"')).toBe(true);
    } finally {
      db.close();
    }
  });

  it("preserves JSON type tags for ordered Payload Projection equality and membership", () => {
    const db = fixture();
    try {
      expect(qualifies(db, 'first(EVENT -> payload("/flag")) eq true')).toBe(
        true,
      );
      expect(qualifies(db, 'first(EVENT -> payload("/flag")) eq 1')).toBe(
        false,
      );
      expect(qualifies(db, 'first(EVENT -> payload("/flag")) neq 1')).toBe(
        true,
      );
      expect(qualifies(db, 'first(EVENT -> payload("/flag")) neq false')).toBe(
        true,
      );
      expect(qualifies(db, 'first(EVENT -> payload("/flag")) in [1]')).toBe(
        false,
      );
      expect(qualifies(db, 'first(EVENT -> payload("/flag")) notIn [1]')).toBe(
        true,
      );
      expect(qualifies(db, 'first(EVENT -> payload("/amount")) neq "5"')).toBe(
        true,
      );
      expect(qualifies(db, 'first(EVENT -> payload("/amount")) in ["5"]')).toBe(
        false,
      );
      expect(qualifies(db, 'max(EVENT -> payload("/flag")) eq true')).toBe(
        true,
      );
      expect(qualifies(db, 'max(EVENT -> payload("/flag")) eq 1')).toBe(false);
      expect(qualifies(db, 'max(EVENT -> payload("/flag")) neq 1')).toBe(true);
      expect(qualifies(db, 'min(EVENT -> payload("/flag")) eq "true"')).toBe(
        true,
      );
      expect(qualifies(db, 'min(EVENT -> payload("/flag")) neq true')).toBe(
        true,
      );
    } finally {
      db.close();
    }
  });

  it("P3-02 keeps heterogeneous distinct/number-only aggregates and division-by-zero SQL Null", () => {
    const db = fixture();
    try {
      expect(
        qualifies(db, 'countDistinct(EVENT -> payload("/hetero")) eq 4'),
      ).toBe(true);
      expect(
        qualifies(db, 'countDistinct(EVENT -> payload("/hetero")) eq 2'),
      ).toBe(false);
      expect(qualifies(db, 'sum(EVENT -> payload("/hetero")) eq 1')).toBe(true);
      expect(qualifies(db, 'avg(EVENT -> payload("/hetero")) eq 1')).toBe(true);
      expect(qualifies(db, 'min(EVENT -> payload("/hetero")) eq "1"')).toBe(
        true,
      );
      expect(qualifies(db, 'max(EVENT -> payload("/hetero")) eq true')).toBe(
        true,
      );
      expect(qualifies(db, 'count(EVENT -> payload("/missing")) eq 0')).toBe(
        true,
      );
      expect(
        qualifies(
          db,
          'div(count(EVENT), count(EVENT { $.name eq "unseen" })) isNull',
        ),
      ).toBe(true);
      expect(
        qualifies(
          db,
          'div(count(EVENT), count(EVENT { $.name eq "unseen" })) notNull',
        ),
      ).toBe(false);
      expect(qualifies(db, "div(count(EVENT), count(EVENT)) eq 1")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("handles zero divisors and mixed JSON values without coercing Booleans", () => {
    const db = fixture();
    try {
      expect(
        qualifies(
          db,
          'div(count(PAGE), count(EVENT { $.name eq "never" })) isNull',
        ),
      ).toBe(true);
      expect(
        qualifies(
          db,
          'div(count(PAGE), count(EVENT { $.name eq "never" })) notNull',
        ),
      ).toBe(false);
      expect(
        qualifies(
          db,
          'div(count(PAGE), count(EVENT { $.name eq "never" })) eq 0',
        ),
      ).toBe(false);
      expect(
        qualifies(db, 'countDistinct(EVENT -> payload("/flag")) eq 3'),
      ).toBe(true);
      expect(qualifies(db, 'sum(EVENT -> payload("/flag")) eq 0')).toBe(true);
      expect(qualifies(db, 'avg(EVENT -> payload("/flag")) isNull')).toBe(true);
      expect(qualifies(db, 'first(EVENT -> payload("/missing")) isNull')).toBe(
        true,
      );
    } finally {
      db.close();
    }
  });

  it("keeps the SELECT-projection JSON bind before filtered FROM binds", () => {
    const db = fixture();
    try {
      expect(
        qualifies(
          db,
          'sum(EVENT { $.name eq "purchase" } -> payload("/amount")) eq 5',
        ),
      ).toBe(true);
      expect(
        qualifies(
          db,
          'countDistinct(EVENT { $.name eq "purchase" } -> payload("/sku")) eq 1',
        ),
      ).toBe(true);
    } finally {
      db.close();
    }
  });
});
