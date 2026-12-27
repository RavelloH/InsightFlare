import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  attachScopedFilterMetadata,
  createQueryTime,
  createScopedFilterPlan,
} from "@/lib/edge/analytics/contract";
import {
  buildSessionFactsSql,
  buildVisitorFactsSql,
} from "@/lib/edge/analytics/providers/d1/internal/journey-aggregation-sql";
import {
  executeObservationFilterOnScopedDataset,
  scopedDatasetFor,
} from "@/lib/edge/analytics/providers/d1/internal/scoped-dataset";
import { parseFilterDsl } from "@/lib/filter-contract";
import { analyticsFilterRegistry } from "@/lib/filter-contract/filter-registry";

const dataset = {
  ctes: "scope_raw_visits AS (...), scope_raw_events AS (...)",
  bindings: [{ value: "base" }],
  visitRelation: "scope_final_visits",
  eventRelation: "scope_final_events",
  sessionRelation: "scope_final_sessions",
  visitorRelation: "scope_final_visitors",
  scope: "event" as const,
};

describe("scoped dataset Observation Filter primitive", () => {
  it("projects a step onto the existing final relations and derives identities", () => {
    const result = executeObservationFilterOnScopedDataset(
      dataset,
      parseFilterDsl('page.path eq "/pricing"', analyticsFilterRegistry),
      "funnel_step_0",
    );

    expect(result.matchedVisitRelation).toBe("funnel_step_0_matched_visits");
    expect(result.matchedEventRelation).toBe("funnel_step_0_matched_events");
    expect(result.ctes).toContain(
      "FROM scope_final_visits funnel_step_0_visit_filter",
    );
    expect(result.ctes).toContain(
      "FROM scope_final_events funnel_step_0_event_filter",
    );
    expect(result.ctes).toContain("SELECT DISTINCT site_pk, session_id");
    expect(result.ctes).toContain("TRIM(COALESCE(session_id, '')) != ''");
    expect(result.ctes).toContain("SELECT DISTINCT site_pk, visitor_id");
    expect(result.bindings).toEqual([
      { value: "/pricing" },
      { value: "/pricing" },
    ]);
  });

  it("keeps per-step CTE namespaces isolated and rejects unsafe names", () => {
    const filter = parseFilterDsl(
      'event.name eq "signup"',
      analyticsFilterRegistry,
    );
    const first = executeObservationFilterOnScopedDataset(
      dataset,
      filter,
      "step_a",
    );
    const second = executeObservationFilterOnScopedDataset(
      dataset,
      filter,
      "step_b",
    );

    expect(first.ctes).not.toContain("step_b_");
    expect(second.ctes).not.toContain("step_a_");
    expect(() =>
      executeObservationFilterOnScopedDataset(dataset, filter, "step;drop"),
    ).toThrow("internal SQL identifier");
  });
});

describe("scoped dataset entity filters", () => {
  const window = {
    startMs: 1_000,
    endExclusiveMs: 2_000,
    nowMs: 2_000,
    timeZone: "UTC",
  };
  const read = (scope: "session" | "visitor", filterDsl: string) => {
    const filters = parseFilterDsl(filterDsl, analyticsFilterRegistry);
    const plan = createScopedFilterPlan("sessions", filters, scope)!;
    const scoped = scopedDatasetFor(
      "site-1",
      window,
      attachScopedFilterMetadata(filters, {
        requestedScope: scope,
        resolvedScope: scope,
        plan,
        time: createQueryTime(1_000, 2_000, "UTC", 2_000),
        siteIds: ["site-1"],
      }),
    )!;
    const sql = `WITH ${scoped.ctes}
SELECT 'visit' AS kind, visit_id AS id FROM ${scoped.visitRelation}
UNION ALL SELECT 'event', event_id FROM ${scoped.eventRelation} ORDER BY 1, 2`;
    const bindings = scoped.bindings.map(({ value }) => value);
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readFileSync("docs/schema.sql", "utf8"));
      database.exec(`
INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'site-1');
INSERT INTO event_names(id, site_pk, name) VALUES (1, 1, 'signup'), (2, 1, 'other');
INSERT INTO visits(visit_id, site_id, site_pk, visitor_id, session_id, status, started_at, last_activity_at, pathname, hostname) VALUES
  ('v1', 'site-1', 1, 'a', 's1', 'finalized', 1100, 1100, '/', 'h'),
  ('v2', 'site-1', 1, 'a', 's2', 'finalized', 1200, 1200, '/', 'h'),
  ('v3', 'site-1', 1, 'b', 's3', 'finalized', 1300, 1300, '/', 'h');
INSERT INTO events(site_pk, event_id, event_name_id, occurred_at, received_at, sequence, source, visit_id, session_id, visitor_id, properties_json, node_count, payload_bytes) VALUES
  (1, 'e1', 1, 1110, 1110, 0, 'browser', 'v1', NULL, NULL, '{}', 1, 2),
  (1, 'e2', 2, 1120, 1120, 1, 'browser', 'v1', NULL, NULL, '{}', 1, 2),
  (1, 'e3', 1, 1400, 1400, 0, 'server', NULL, '4', '4', '{}', 1, 2),
  (1, 'e4', 2, 1310, 1310, 0, 'browser', 'v3', NULL, NULL, '{}', 1, 2);`);
      return {
        ids: database
          .prepare(sql)
          .all(...bindings)
          .map((row) => row.id),
        // Only a text column equals a number with the same digits.
        typed: database
          .prepare(
            `WITH ${scoped.ctes}
SELECT event_id FROM ${scoped.eventRelation} WHERE session_id = 4 AND visitor_id = 4`,
          )
          .all(...bindings)
          .map((row) => row.event_id),
      };
    } finally {
      database.close();
    }
  };

  it.each([
    ["session", 'event.name eq "signup"', ["e1", "e2", "e3", "v1"]],
    ["visitor", 'event.name eq "signup"', ["e1", "e2", "e3", "v1", "v2"]],
    ["session", "session.events gte 1", ["e1", "e2", "e3", "e4", "v1", "v3"]],
  ] as const)(
    "keeps the %s of an event as text: %s",
    (scope, filterDsl, ids) => {
      const result = read(scope, filterDsl);
      expect(result.ids).toEqual(ids);
      // Untyped, no index would match them to the text columns of visits.
      expect(result.typed).toEqual(["e3"]);
    },
  );
});

describe("scoped dataset facts", () => {
  it("keeps fact counts isolated by site and uses the raw observation window", () => {
    const database = new DatabaseSync(":memory:");
    try {
      const sql = `
WITH raw_visits(site_pk, site_id, session_id, visitor_id, duration_ms) AS (
  VALUES
    (1, 'site-1', 's1', 'v1', 100),
    (1, 'site-1', 's1', 'v1', 250),
    (1, 'site-1', 's2', 'v1', 50),
    (2, 'site-2', 's1', 'v1', 99)
), raw_events(site_pk, site_id, session_id, visitor_id) AS (
  VALUES
    (1, 'site-1', 's1', 'v1'),
    (1, 'site-1', 's1', 'v1'),
    (1, 'site-1', 's2', 'v1'),
    (2, 'site-2', 's1', 'v1')
),
${buildSessionFactsSql({ visitsRelation: "raw_visits", eventsRelation: "raw_events" })},
${buildVisitorFactsSql({ visitsRelation: "raw_visits", eventsRelation: "raw_events" })}
SELECT
  sf.site_pk,
  sf.site_id AS session_site_id,
  sf.session_id,
  sf.session_duration_ms,
  sf.session_views,
  sf.session_events,
  sf.session_bounce,
  vf.site_id AS visitor_site_id,
  vf.visitor_id,
  vf.visitor_sessions,
  vf.visitor_views,
  vf.visitor_events
FROM scope_session_facts sf
INNER JOIN scope_visitor_facts vf
  ON vf.site_pk = sf.site_pk
 AND vf.visitor_id = CASE sf.site_pk WHEN 1 THEN 'v1' ELSE 'v1' END
ORDER BY sf.site_pk, sf.session_id`;
      const rows = database.prepare(sql).all() as Array<
        Record<string, number | string>
      >;

      expect(rows).toEqual([
        {
          site_pk: 1,
          session_site_id: "site-1",
          session_id: "s1",
          session_duration_ms: 350,
          session_views: 2,
          session_events: 2,
          session_bounce: 0,
          visitor_site_id: "site-1",
          visitor_id: "v1",
          visitor_sessions: 2,
          visitor_views: 3,
          visitor_events: 3,
        },
        {
          site_pk: 1,
          session_site_id: "site-1",
          session_id: "s2",
          session_duration_ms: 50,
          session_views: 1,
          session_events: 1,
          session_bounce: 1,
          visitor_site_id: "site-1",
          visitor_id: "v1",
          visitor_sessions: 2,
          visitor_views: 3,
          visitor_events: 3,
        },
        {
          site_pk: 2,
          session_site_id: "site-2",
          session_id: "s1",
          session_duration_ms: 99,
          session_views: 1,
          session_events: 1,
          session_bounce: 1,
          visitor_site_id: "site-2",
          visitor_id: "v1",
          visitor_sessions: 1,
          visitor_views: 1,
          visitor_events: 1,
        },
      ]);
    } finally {
      database.close();
    }
  });

  it("shared fact aggregation preserves all metrics including event-only and invalid identities", () => {
    const database = new DatabaseSync(":memory:");
    const options = {
      visitsRelation: "raw_visits",
      eventsRelation: "raw_events",
    };
    const source = `WITH raw_visits(site_pk, site_id, session_id, visitor_id, duration_ms) AS (
      VALUES (1,'a','s','v',100), (1,'a','s','v',NULL),
        (1,'a','s2','v',30), (2,'b','s','v',9),
        (1,'a',' ','blank-session',2), (1,'a','s3',' ',3),
        (NULL,'a','s','v',42), (3,NULL,'s','v',44)
    ), raw_events(site_pk,site_id,session_id,visitor_id) AS (
      VALUES (1,'a','s','v'), (1,'a','s','v'),
        (1,'a','only-event','v'), (1,'a','only-event','v'),
        (1,'a','other','event-only'), (2,'b','s','v'),
        (1,'a',NULL,'v'), (1,'a','s3',NULL),
        (NULL,'a','s','v'), (3,NULL,'s','v')
    )`;
    try {
      for (const [builder, kind] of [
        [buildSessionFactsSql, "session"],
        [buildVisitorFactsSql, "visitor"],
      ] as const) {
        const read = (shared: boolean) =>
          database
            .prepare(
              source +
                "," +
                builder(options, shared) +
                " SELECT * FROM scope_" +
                kind +
                "_facts ORDER BY site_pk,site_id," +
                kind +
                "_id",
            )
            .all();
        expect(read(true)).toEqual(read(false));
      }
    } finally {
      database.close();
    }
  });

  it("returns no fact entities for an empty scoped dataset", () => {
    const database = new DatabaseSync(":memory:");
    try {
      const sql = `
WITH raw_visits(site_pk, site_id, session_id, visitor_id, duration_ms) AS (
  SELECT 1, 'site-1', 'unused', 'unused', 0 WHERE 0
), raw_events(site_pk, site_id, session_id, visitor_id) AS (
  SELECT 1, 'site-1', 'unused', 'unused' WHERE 0
),
${buildSessionFactsSql({ visitsRelation: "raw_visits", eventsRelation: "raw_events" })},
${buildVisitorFactsSql({ visitsRelation: "raw_visits", eventsRelation: "raw_events" })}
SELECT
  (SELECT COUNT(*) FROM scope_session_facts) AS sessions,
  (SELECT COUNT(*) FROM scope_visitor_facts) AS visitors`;
      expect(database.prepare(sql).get()).toEqual({ sessions: 0, visitors: 0 });
    } finally {
      database.close();
    }
  });
});
