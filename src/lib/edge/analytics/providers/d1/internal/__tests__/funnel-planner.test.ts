import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  analyticsFilterRegistry,
  attachScopedFilterMetadata,
  createQueryTime,
  createScopedFilterPlan,
  type FunnelConfigV2,
} from "@/lib/edge/analytics/contract";
import {
  assertFunnelSqlShapeWithinBudget,
  assertFunnelStructuralBudget,
  buildFunnelMembershipSqlPlan,
  buildFunnelSqlPlan,
  FUNNEL_SQL_CTES_PER_STEP,
  FUNNEL_SQL_STRUCTURAL_BUDGET,
} from "@/lib/edge/analytics/providers/d1/internal/funnel-planner";
import { buildFunnelTrailPlan } from "@/lib/edge/analytics/providers/d1/internal/funnel-trails";
import {
  applyObservationFilterToScopedDataset,
  assertSafeScopedObservationCtePrefix,
  scopedDatasetFor,
  type ScopedDatasetSql,
} from "@/lib/edge/analytics/providers/d1/internal/scoped-dataset";
import { parseFilterDsl } from "@/lib/filter-contract";

const dataset: ScopedDatasetSql = {
  ctes: `
scope_final_visits(site_pk, session_id, visitor_id, started_at, visit_id, pathname) AS (
  VALUES
    (1, 'session-1', 'visitor-1', 100, 'visit-1', '/landing'),
    (1, 'session-1', 'visitor-1', 200, 'visit-2', '/landing'),
    (2, 'session-1', 'visitor-2', 100, 'visit-3', '/landing')
),
scope_final_events_values(event_pk, event_id, site_pk, session_id, visitor_id, occurred_at, sequence, event_name, pathname) AS (
  VALUES
    (1, 'event-1', 1, 'session-1', 'visitor-1', 160, 0, 'signup', '/landing'),
    (2, 'event-2', 2, 'session-1', 'visitor-2', 160, 0, 'signup', '/landing')
),
  scope_final_events AS (SELECT *, 0 AS event_system FROM scope_final_events_values)`,
  bindings: [],
  visitRelation: "scope_final_visits",
  eventRelation: "scope_final_events",
  sessionRelation: "scope_final_sessions",
  visitorRelation: "scope_final_visitors",
  scope: "event",
};

function step(id: string, filterDsl: string) {
  return { id, filterDsl } as const;
}

function config(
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

function runPlan(plan: ReturnType<typeof buildFunnelSqlPlan>) {
  const database = new DatabaseSync(":memory:");
  try {
    return database
      .prepare(plan.sql)
      .all(...plan.bindings.map((binding) => binding.value)) as Array<{
      stepId: string;
      stepIndex: number;
      sessions: number;
      visitors: number;
    }>;
  } finally {
    database.close();
  }
}

describe("scoped observation filter primitive", () => {
  it("projects a step filter onto final dataset relations only", () => {
    const filter = parseFilterDsl(
      'page.path eq "/landing"',
      analyticsFilterRegistry,
    );
    const bundle = applyObservationFilterToScopedDataset(
      dataset,
      filter,
      "step_0",
    );

    expect(bundle.matchedVisitRelation).toBe("step_0_matched_visits");
    expect(bundle.matchedEventRelation).toBe("step_0_matched_events");
    expect(bundle.sessionRelation).toBe("step_0_sessions");
    expect(bundle.visitorRelation).toBe("step_0_visitors");
    expect(bundle.ctes).toContain(
      "FROM scope_final_visits step_0_visit_filter",
    );
    expect(bundle.ctes).toContain("FROM scope_final_events");
    expect(bundle.ctes).not.toContain("scope_raw_visits");
    expect(bundle.ctes).not.toContain("scope_raw_events");
    expect(bundle.bindings.map((binding) => binding.value)).toEqual([
      "/landing",
      "/landing",
    ]);

    const unfiltered = applyObservationFilterToScopedDataset(
      dataset,
      { version: 1, root: null },
      "step_all",
    );
    expect(unfiltered.ctes).toContain(
      "step_all_matched_visits AS (SELECT * FROM scope_final_visits)",
    );
  });

  it("rejects CTE-prefix interpolation that is not an identifier", () => {
    expect(() =>
      assertSafeScopedObservationCtePrefix("step_0; DROP TABLE visits"),
    ).toThrow(/internal SQL identifier/iu);
  });
});

describe("FunnelSqlPlan", () => {
  it("builds a reusable membership relation for any funnel step", () => {
    const membership = buildFunnelMembershipSqlPlan(
      config([
        step("landing", 'page.path eq "/landing"'),
        step("signup", 'event.name eq "signup"'),
      ]),
      dataset,
      1,
    );
    const database = new DatabaseSync(":memory:");
    try {
      const rows = database
        .prepare(
          `WITH ${dataset.ctes},${membership.ctes}
           SELECT site_pk, session_id FROM ${membership.relation}
           ORDER BY site_pk, session_id`,
        )
        .all(...membership.bindings.map((binding) => binding.value));
      expect(rows).toEqual([
        { site_pk: 1, session_id: "session-1" },
        { site_pk: 2, session_id: "session-1" },
      ]);
    } finally {
      database.close();
    }
    expect(membership.identity).toBe("session_id");
    expect(membership.relation).toBe("reached_1");
  });

  it("builds a drop-off relation from the previous reached step", () => {
    const dropoffDataset: ScopedDatasetSql = {
      ...dataset,
      ctes: `
scope_final_visits(site_pk, session_id, visitor_id, started_at, visit_id, pathname) AS (
  VALUES
    (1, 'session-1', 'visitor-1', 100, 'visit-1', '/landing'),
    (2, 'session-2', 'visitor-2', 100, 'visit-2', '/landing')
),
scope_final_events_values(event_pk, event_id, site_pk, session_id, visitor_id, occurred_at, sequence, event_name, pathname) AS (
  VALUES
    (1, 'event-1', 1, 'session-1', 'visitor-1', 160, 0, 'signup', '/landing')
),
  scope_final_events AS (SELECT *, 0 AS event_system FROM scope_final_events_values)`,
    };
    const membership = buildFunnelMembershipSqlPlan(
      config([
        step("landing", 'page.path eq "/landing"'),
        step("signup", 'event.name eq "signup"'),
      ]),
      dropoffDataset,
      1,
      { outcome: "dropoff" },
    );
    const database = new DatabaseSync(":memory:");
    try {
      const rows = database
        .prepare(
          `WITH ${dropoffDataset.ctes},${membership.ctes}
           SELECT site_pk, session_id FROM ${membership.relation}
           ORDER BY site_pk, session_id`,
        )
        .all(...membership.bindings.map((binding) => binding.value));
      expect(rows).toEqual([{ site_pk: 2, session_id: "session-2" }]);
    } finally {
      database.close();
    }

    const firstStepDropoff = buildFunnelMembershipSqlPlan(
      config([
        step("landing", 'page.path eq "/landing"'),
        step("signup", 'event.name eq "signup"'),
      ]),
      dropoffDataset,
      0,
      { outcome: "dropoff" },
    );
    expect(firstStepDropoff.relation).toContain("WHERE 1 = 0");
  });

  it("runs session progression in one non-recursive query", () => {
    const plan = buildFunnelSqlPlan(
      config([
        step("landing", 'page.path eq "/landing"'),
        step("signup", 'event.name eq "signup"'),
      ]),
      dataset,
    );
    const rows = runPlan(plan);

    expect(rows).toEqual([
      { stepIndex: 0, stepId: "landing", sessions: 2, visitors: 2 },
      { stepIndex: 1, stepId: "signup", sessions: 2, visitors: 2 },
    ]);
    expect(plan.sql).not.toMatch(/WITH\s+RECURSIVE/iu);
    expect(plan.sql).toMatch(/reached_0\s+AS/iu);
    expect(plan.sql).toMatch(/reached_1\s+AS/iu);
    expect(plan.sql).toMatch(
      /ORDER BY candidate\.observed_at ASC,\s+candidate\.observation_rank ASC,\s+candidate\.sequence ASC,\s+candidate\.source_id ASC/iu,
    );
    expect(plan.sql).toContain("candidate.session_id = previous.session_id");
    expect(plan.sql).toContain("candidate.source_id > previous.last_source_id");
    expect(plan.sql).toContain("FROM funnel_step_0_matched_visits");
    expect(plan.sql).toContain("FROM funnel_step_0_matched_events");
    expect(plan.sql).not.toContain("FROM funnel_step_0_sessions");
    expect(plan.sql).not.toContain("FROM funnel_step_0_visitors");
    expect(plan.sql).toContain("COALESCE(SUM(sessions), 0) AS sessions");
    expect(plan.sql).toContain("COALESCE(SUM(visitors), 0) AS visitors");
    expect(plan.bindings.map((binding) => binding.value).slice(-2)).toEqual([
      "landing",
      "signup",
    ]);
  });

  it("counts step-zero identities independently and keeps sites distinct", () => {
    const mixedDataset: ScopedDatasetSql = {
      ...dataset,
      ctes: `
scope_final_visits(site_pk, session_id, visitor_id, started_at, visit_id, pathname) AS (
  VALUES
    (1, 'shared', 'shared', 100, 'v1', '/landing'),
    (1, 'shared', 'shared', 110, 'v2', '/landing'),
    (2, 'shared', 'shared', 100, 'v3', '/landing'),
    (1, 'session-only', ' ', 120, 'v4', '/landing'),
    (1, NULL, 'visitor-only', 130, 'v5', '/landing'),
    (1, 'no-witness', 'no-witness', NULL, '', '/landing'),
    (NULL, 'excluded', 'excluded', 100, 'v6', '/landing')
),
scope_final_events_values(event_pk, event_id, site_pk, session_id, visitor_id, occurred_at, sequence, event_name, pathname) AS (
  VALUES
    (1, 'e1', 1, 'shared', 'shared', 150, 0, 'signup', '/landing'),
    (2, 'e2', 2, 'shared', 'shared', 150, 0, 'signup', '/landing'),
    (3, 'e3', 1, 'event-only', '', 140, 0, 'other', '/landing')
),
  scope_final_events AS (SELECT *, 0 AS event_system FROM scope_final_events_values)`,
    };
    for (const scope of ["session", "visitor"] as const) {
      const rows = runPlan(
        buildFunnelSqlPlan(
          config(
            [
              step("landing", 'page.path eq "/landing"'),
              step("signup", 'event.name eq "signup"'),
              step("missing", 'event.name eq "absent"'),
            ],
            scope,
            scope === "visitor" ? 1000 : null,
          ),
          mixedDataset,
        ),
      );
      expect(rows).toEqual([
        { stepIndex: 0, stepId: "landing", sessions: 5, visitors: 4 },
        { stepIndex: 1, stepId: "signup", sessions: 2, visitors: 2 },
        { stepIndex: 2, stepId: "missing", sessions: 0, visitors: 0 },
      ]);
    }
  });

  it("does not let one observation complete two steps", () => {
    const oneObservationDataset: ScopedDatasetSql = {
      ...dataset,
      ctes: `
scope_final_visits(site_pk, session_id, visitor_id, started_at, visit_id, pathname) AS (
  VALUES (1, 'session-1', 'visitor-1', 100, 'visit-1', '/landing')
),
scope_final_events_values(event_pk, event_id, site_pk, session_id, visitor_id, occurred_at, sequence, event_name, pathname) AS (
  VALUES (1, 'event-1', 1, 'session-1', 'visitor-1', 100, 0, 'other', '/other')
),
  scope_final_events AS (SELECT *, 0 AS event_system FROM scope_final_events_values)`,
    };
    const rows = runPlan(
      buildFunnelSqlPlan(
        config([
          step("first", 'page.path eq "/landing"'),
          step("second", 'page.path eq "/landing"'),
        ]),
        oneObservationDataset,
      ),
    );

    expect(rows[0]).toMatchObject({ sessions: 1, visitors: 1 });
    expect(rows[1]).toMatchObject({ sessions: 0, visitors: 0 });
  });

  it("excludes blank identities and keeps progression keys site-scoped", () => {
    const scopedIdentityDataset: ScopedDatasetSql = {
      ...dataset,
      ctes: `
scope_final_visits(site_pk, session_id, visitor_id, started_at, visit_id, pathname) AS (
  VALUES
    (1, 'shared', 'shared-visitor', 100, 'site-1-visit', '/landing'),
    (1, NULL, 'blank-session', 110, 'blank-session-visit', '/landing'),
    (1, 'blank-visitor', NULL, 120, 'blank-visitor-visit', '/landing'),
    (1, NULL, NULL, 130, 'blank-both-visit', '/landing')
),
scope_final_events_values(event_pk, event_id, site_pk, session_id, visitor_id, occurred_at, sequence, event_name, pathname) AS (
  VALUES
    (1, 'site-2-event', 2, 'shared', 'shared-visitor', 160, 0, 'signup', ''),
    (2, 'blank-both-event', 1, NULL, NULL, 170, 0, 'signup', '')
),
  scope_final_events AS (SELECT *, 0 AS event_system FROM scope_final_events_values)`,
    };

    const sessionRows = runPlan(
      buildFunnelSqlPlan(
        config([
          step("landing", 'page.path eq "/landing"'),
          step("signup", 'event.name eq "signup"'),
        ]),
        scopedIdentityDataset,
      ),
    );
    expect(sessionRows).toEqual([
      { stepIndex: 0, stepId: "landing", sessions: 2, visitors: 2 },
      { stepIndex: 1, stepId: "signup", sessions: 0, visitors: 0 },
    ]);

    const visitorRows = runPlan(
      buildFunnelSqlPlan(
        config(
          [
            step("landing", 'page.path eq "/landing"'),
            step("signup", 'event.name eq "signup"'),
          ],
          "visitor",
          1_000,
        ),
        scopedIdentityDataset,
      ),
    );
    expect(visitorRows).toEqual([
      { stepIndex: 0, stepId: "landing", sessions: 2, visitors: 2 },
      { stepIndex: 1, stepId: "signup", sessions: 0, visitors: 0 },
    ]);
  });

  it("skips only redundant source deduplication on proven unique observations", () => {
    const unique = { ...dataset, uniqueObservationIds: true };
    for (const scope of ["session", "visitor"] as const) {
      for (const steps of [
        [
          step("landing", 'page.path eq "/landing"'),
          step("signup", 'event.name eq "signup"'),
        ],
        Array.from({ length: 4 }, (_, i) =>
          step("step-" + i, 'page.path eq "/landing"'),
        ),
        Array.from({ length: 6 }, (_, i) =>
          step("step-" + i, 'page.path eq "/landing"'),
        ),
      ]) {
        const definition = config(
          steps,
          scope,
          scope === "visitor" ? 1000 : null,
        );
        const original = buildFunnelSqlPlan(definition, dataset);
        const optimized = buildFunnelSqlPlan(definition, unique);
        expect(optimized.sql).not.toContain("source_rank");
        expect(optimized.sql).toContain("reached_rank");
        expect(original.sql).toContain("source_rank");
        expect(runPlan(optimized)).toEqual(runPlan(original));
        for (const outcome of ["converted", "dropoff"] as const) {
          for (let index = 0; index < steps.length; index++) {
            const read = (source: ScopedDatasetSql) => {
              const db = new DatabaseSync(":memory:");
              try {
                const plan = buildFunnelMembershipSqlPlan(
                  definition,
                  source,
                  index,
                  { outcome },
                );
                return db
                  .prepare(
                    `WITH ${source.ctes},${plan.ctes}
                  SELECT * FROM ${plan.relation} ORDER BY site_pk, session_id, visitor_id`,
                  )
                  .all(...plan.bindings.map((b) => b.value));
              } finally {
                db.close();
              }
            };
            expect(read(unique)).toEqual(read(dataset));
          }
        }
      }
    }
  });
  it("ranks identical analysis stages once without changing first-witness identities or time windows", () => {
    const source: ScopedDatasetSql = {
      ...dataset,
      ctes: `
scope_final_visits(site_pk, session_id, visitor_id, started_at, visit_id, pathname) AS (
  VALUES
    (1, 's-first', 'visitor-a', 100, 'visit-a', '/landing'),
    (1, 's-later', 'visitor-a', 130, 'visit-b', '/landing'),
    (1, 's-first', 'visitor-other', 140, 'visit-c', '/landing'),
    (1, '', 'visitor-b', 100, 'visit-d', '/landing'),
    (2, 's-first', 'visitor-a', 100, 'visit-a', '/landing'),
    (1, 's-null-visitor', NULL, 120, 'visit-e', '/landing')
),
scope_final_events_values(event_pk,event_id,site_pk,session_id,visitor_id,occurred_at,sequence,event_name,pathname) AS (
  VALUES
    (1,'event-a',1,'s-first','visitor-a',100,0,'signup','/landing'),
    (2,'event-b',1,'s-first','visitor-a',100,1,'signup','/landing'),
    (3,'event-c',1,'s-later','visitor-a',130,0,'signup','/landing'),
    (4,'event-d',1,'s-first','visitor-other',140,0,'signup','/landing'),
    (5,'event-e',1,'','visitor-b',105,0,'signup','/landing'),
    (6,'event-f',2,'s-first','visitor-a',110,0,'signup','/landing'),
    (7,'event-g',1,'s-null-visitor',NULL,120,1,'signup','/landing'),
    (8,'event-h',1,'s-null-visitor',NULL,125,2,'signup','/landing'),
    (9,'event-i',1,'s-later','visitor-a',131,0,'signup','/landing')
),
  scope_final_events AS (SELECT *, 0 AS event_system FROM scope_final_events_values)`,
    };
    const unique = { ...source, uniqueObservationIds: true };
    for (const scope of ["session", "visitor"] as const) {
      for (const n of [3, 4, 6, 10, 12]) {
        for (const expr of [
          'page.path eq "/landing"',
          'event.name eq "signup"',
        ]) {
          for (const conversionWindow of scope === "visitor"
            ? [1, 30, 31, 1000]
            : [null]) {
            const definition = config(
              Array.from({ length: n }, (_, i) => step("repeat-" + i, expr)),
              scope,
              conversionWindow,
            );
            const options = { allowHistoricalOverLimit: n > 10 };
            const original = buildFunnelSqlPlan(definition, source, options);
            const optimized = buildFunnelSqlPlan(definition, unique, options);
            expect(optimized.sql).toContain("repeat_reached AS MATERIALIZED");
            expect(optimized.sql).not.toContain("funnel_step_1_witnesses");
            expect(runPlan(optimized)).toEqual(runPlan(original));
          }
        }
      }
    }
    const page = 'page.path eq "/landing"';
    const event = 'event.name eq "signup"';
    const missing = 'event.name eq "missing"';
    for (const scope of ["session", "visitor"] as const) {
      for (const prefixLength of [3, 4, 5, 9, 11]) {
        for (const [prefix, tail] of [
          [page, event],
          [event, page],
          [event, missing],
        ] as const) {
          for (const window of scope === "visitor"
            ? [1, 30, 31, 1000]
            : [null]) {
            const definition = config(
              [
                ...Array.from({ length: prefixLength }, (_, i) =>
                  step("prefix-" + i, prefix),
                ),
                step("tail", tail),
              ],
              scope,
              window,
            );
            const options = { allowHistoricalOverLimit: prefixLength >= 10 };
            const optimized = buildFunnelSqlPlan(definition, unique, options);
            const original = buildFunnelSqlPlan(definition, source, options);
            expect(
              optimized.sql.includes("repeat_reached AS MATERIALIZED"),
            ).toBe(scope === "visitor" && prefixLength >= 4);
            expect(runPlan(optimized)).toEqual(runPlan(original));
          }
        }
      }
    }
    const longMixed = config(
      [
        step("a", page),
        step("b", page),
        step("c", page),
        step("d", page),
        step("e", event),
        step("f", page),
      ],
      "visitor",
      1000,
    );
    expect(buildFunnelSqlPlan(longMixed, unique).sql).not.toContain(
      "repeat_reached",
    );
    const prefixThenTail = config(
      [
        step("a", event),
        step("b", event),
        step("c", event),
        step("d", event),
        step("e", page),
      ],
      "visitor",
      31,
    );
    const membership = buildFunnelMembershipSqlPlan(prefixThenTail, unique, 4);
    expect(membership.ctes).not.toContain("repeat_reached");
    // The fourth event is at 131, after the first at 100. There is no
    // subsequent Page for visitor-a, even though another visitor shares
    // the first session. Neither may complete the funnel.
    expect(runPlan(buildFunnelSqlPlan(prefixThenTail, unique)).at(-1)).toEqual({
      stepIndex: 4,
      stepId: "e",
      sessions: 0,
      visitors: 0,
    });

    const withConversion = {
      ...unique,
      ctes: unique.ctes.replace(
        "(1, 's-null-visitor', NULL, 120, 'visit-e', '/landing')",
        "(1, 's-null-visitor', NULL, 120, 'visit-e', '/landing'), (1, 's-conversion', 'visitor-a', 132, 'visit-final', '/landing')",
      ),
    };
    const conversion = config(prefixThenTail.steps, "visitor", 32);
    expect(
      runPlan(buildFunnelSqlPlan(conversion, withConversion)).at(-1),
    ).toEqual({ stepIndex: 4, stepId: "e", sessions: 1, visitors: 1 });
    expect(
      runPlan(buildFunnelSqlPlan(prefixThenTail, withConversion)).at(-1),
    ).toEqual({ stepIndex: 4, stepId: "e", sessions: 0, visitors: 0 });

    const mixed = config([
      step("a", 'page.path eq "/landing"'),
      step("b", 'event.name eq "signup"'),
      step("c", 'page.path eq "/landing"'),
    ]);
    expect(buildFunnelSqlPlan(mixed, unique).sql).not.toContain(
      "repeat_reached",
    );
    const repeated = config(
      Array.from({ length: 3 }, (_, i) =>
        step("s" + i, 'page.path eq "/landing"'),
      ),
    );
    expect(
      buildFunnelMembershipSqlPlan(repeated, unique, 2).ctes,
    ).not.toContain("repeat_reached");
  });

  it("deduplicates amplified witnesses by source id in SQL", () => {
    const duplicateSourceDataset: ScopedDatasetSql = {
      ...dataset,
      ctes: `
scope_final_visits(site_pk, session_id, visitor_id, started_at, visit_id, pathname) AS (
  VALUES (1, 'session-1', 'visitor-1', 100, 'visit-1', '/landing')
),
scope_final_events_values(event_pk, event_id, site_pk, session_id, visitor_id, occurred_at, sequence, event_name, pathname) AS (
  VALUES
    (1, 'same-event', 1, 'session-1', 'visitor-1', 90, 0, 'signup', ''),
    (2, 'same-event', 1, 'session-1', 'visitor-1', 120, 0, 'signup', '')
),
  scope_final_events AS (SELECT *, 0 AS event_system FROM scope_final_events_values)`,
    };
    const rows = runPlan(
      buildFunnelSqlPlan(
        config([
          step("landing", 'page.path eq "/landing"'),
          step("signup", 'event.name eq "signup"'),
        ]),
        duplicateSourceDataset,
      ),
    );
    expect(rows[1]).toMatchObject({ sessions: 0, visitors: 0 });
  });

  it("carries visitor first observation through the total conversion window", () => {
    const plan = buildFunnelSqlPlan(
      config(
        [
          step("landing", 'page.path eq "/landing"'),
          step("signup", 'event.name eq "signup"'),
        ],
        "visitor",
        60,
      ),
      dataset,
    );
    const rows = runPlan(plan);

    expect(rows).toEqual([
      { stepIndex: 0, stepId: "landing", sessions: 2, visitors: 2 },
      { stepIndex: 1, stepId: "signup", sessions: 2, visitors: 2 },
    ]);
    expect(plan.sql).toContain("previous.first_observed_at");
    expect(plan.sql).toContain("conversion_window_ms");
    expect(plan.sql).toContain(
      "PARTITION BY previous.site_pk, previous.visitor_id",
    );
  });

  it("enforces every reachable structural budget and config guard", () => {
    expect(() => assertFunnelStructuralBudget(0)).toThrow(
      "funnel_steps_required",
    );
    expect(() => assertFunnelStructuralBudget(11)).toThrow(
      "funnel_sql_step_limit_exceeded",
    );

    const shape = {
      stepCount: 1,
      stagedCteCount: 1,
      funnelCteCount: 1,
      sqlLength: 1,
      bindingCount: 1,
    };
    expect(() =>
      assertFunnelSqlShapeWithinBudget(shape, { maxStagedCtes: 0 }),
    ).toThrow("funnel_sql_staged_cte_limit_exceeded");
    expect(() =>
      assertFunnelSqlShapeWithinBudget(shape, { maxFunnelCtes: 0 }),
    ).toThrow("funnel_sql_cte_limit_exceeded");
    expect(() =>
      assertFunnelSqlShapeWithinBudget(shape, { maxBindings: 0 }),
    ).toThrow("funnel_sql_binding_limit_exceeded");

    expect(() =>
      buildFunnelSqlPlan(
        config(
          [
            step("first", 'page.path eq "/first"'),
            step("second", 'page.path eq "/second"'),
          ],
          "visitor",
          null,
        ),
        dataset,
      ),
    ).toThrow("visitor_funnel_conversion_window_must_be_positive");
    expect(() =>
      buildFunnelSqlPlan(
        config(
          [
            step("first", 'page.path eq "/first"'),
            step("second", 'page.path eq "/second"'),
          ],
          "session",
          1,
        ),
        dataset,
      ),
    ).toThrow("session_funnel_conversion_window_must_be_null");
    expect(() =>
      buildFunnelSqlPlan(
        config(
          [
            step("first", 'page.path eq "/first"'),
            step("second", 'page.path eq "/second"'),
          ],
          "visitor",
          null,
        ),
        dataset,
        { allowHistoricalOverLimit: true },
      ),
    ).toThrow("visitor_funnel_conversion_window_must_be_positive");
    expect(() =>
      buildFunnelSqlPlan(
        config(
          [
            step("first", 'page.path eq "/first"'),
            step("second", 'page.path eq "/second"'),
          ],
          "session",
          1,
        ),
        dataset,
        { allowHistoricalOverLimit: true },
      ),
    ).toThrow("session_funnel_conversion_window_must_be_null");
  });

  it("materializes reused analysis intermediates but not final stages", () => {
    for (const n of [3, 4, 10]) {
      const plan = buildFunnelSqlPlan(
        config(
          Array.from({ length: n }, (_, i) =>
            step("step-" + i, 'page.path eq "/landing"'),
          ),
        ),
        dataset,
      );
      expect(plan.sql).toContain("reached_1 AS MATERIALIZED");
      expect(plan.sql).not.toContain("reached_" + (n - 1) + " AS MATERIALIZED");
      expect(plan.sql.includes("CROSS JOIN counted_0")).toBe(n >= 6);
      const rows = runPlan(plan);
      expect(rows.map((row) => row.sessions)).toEqual([
        2,
        2,
        1,
        ...Array(n - 3).fill(0),
      ]);
      expect(rows.map((row) => row.visitors)).toEqual([
        2,
        2,
        1,
        ...Array(n - 3).fill(0),
      ]);
      expect(rows.map((row) => row.stepId)).toEqual(
        Array.from({ length: n }, (_, i) => "step-" + i),
      );
    }
  });

  it("shares the middle stage of a three-step analysis without changing witnesses or membership", () => {
    for (const scope of ["session", "visitor"] as const) {
      const steps = [
        step("landing", 'page.path eq "/landing"'),
        step("signup", 'event.name eq "signup"'),
        step("return", 'page.path eq "/landing"'),
      ];
      const conversionWindow = scope === "visitor" ? 60 : null;
      const source = { ...dataset, uniqueObservationIds: true };
      const funnel = config(steps, scope, conversionWindow);
      const plan = buildFunnelSqlPlan(funnel, source);
      expect(plan.sql).toContain("reached_1 AS MATERIALIZED");
      expect(plan.sql).not.toContain("reached_0 AS MATERIALIZED");
      expect(plan.sql).not.toContain("reached_2 AS MATERIALIZED");
      const old = {
        ...plan,
        sql: plan.sql.replace("reached_1 AS MATERIALIZED", "reached_1 AS"),
      };
      const rows = runPlan(plan);
      expect(rows).toEqual(runPlan(old));
      expect(rows.map((row) => row.sessions)).toEqual(
        scope === "visitor" ? [2, 2, 0] : [2, 2, 1],
      );
      expect(
        buildFunnelMembershipSqlPlan(funnel, source, 2).ctes,
      ).not.toContain("reached_1 AS MATERIALIZED");
      const two = buildFunnelSqlPlan(
        config(steps.slice(0, 2), scope, conversionWindow),
        source,
      );
      expect(two.sql).not.toContain("reached_1 AS MATERIALIZED");
    }
  });
  it("shares repeated predicates while keeping intermediate ordering and terminal counts", () => {
    const source = {
      ...dataset,
      eventRelation: "extended_events",
      ctes: `${dataset.ctes},
extended_events AS (
  SELECT * FROM scope_final_events
  UNION ALL SELECT 3, 'event-3', 1, 'session-1', 'visitor-1', 220, 0, 'signup', '/landing', 0
  UNION ALL SELECT 4, 'event-4', 1, 'session-1', 'visitor-1', 230, 0, 'signup', '/landing', 0
)`,
    };
    for (const scope of ["session", "visitor"] as const) {
      const definition = config(
        [
          step("landing", 'page.path eq "/landing"'),
          step("signup", 'event.name eq "signup"'),
          step("return", 'page.path eq "/landing"'),
          step("again", 'event.name eq "signup"'),
        ],
        scope,
        scope === "visitor" ? 130 : null,
      );
      const plan = buildFunnelSqlPlan(definition, {
        ...source,
        uniqueObservationIds: true,
      });
      expect(plan.sql).not.toContain("funnel_step_3_witnesses");
      expect(plan.sql.match(/PARTITION BY previous.site_pk/g)).toHaveLength(2);
      expect(plan.bindings.map((b) => b.value).slice(-4)).toEqual([
        "landing",
        "signup",
        "return",
        "again",
      ]);
      const rows = runPlan(plan);
      expect(rows).toEqual(runPlan(buildFunnelSqlPlan(definition, source)));
      expect(rows.map((row) => [row.sessions, row.visitors])).toEqual([
        [2, 2],
        [2, 2],
        [1, 1],
        [1, 1],
      ]);
    }
  });

  it("reuses nonconsecutive equal witnesses without reusing reached rows or changing bindings", () => {
    for (const scope of ["session", "visitor"] as const) {
      const funnel = config(
        [
          step("landing", 'page.path eq "/landing"'),
          step("signup", 'event.name eq "signup"'),
          step("return", 'page.path eq "/landing"'),
        ],
        scope,
        scope === "visitor" ? 100 : null,
      );
      const unique = { ...dataset, uniqueObservationIds: true };
      const plan = buildFunnelSqlPlan(funnel, unique);
      const reference = buildFunnelSqlPlan(funnel, dataset);
      expect(plan.sql).not.toContain("funnel_step_2_witnesses");
      expect(plan.sql).toContain("FROM reached_1 previous");
      expect(plan.sql).toContain(
        "INNER JOIN funnel_step_0_witnesses candidate",
      );
      expect(plan.bindings.map((b) => b.value)).toEqual([
        ...(scope === "visitor" ? [100] : []),
        "/landing",
        "/landing",
        "signup",
        "landing",
        "signup",
        "return",
      ]);
      expect(runPlan(plan)).toEqual(runPlan(reference));
      expect(runPlan(plan).map((row) => row.sessions)).toEqual([2, 2, 1]);
      expect(buildFunnelMembershipSqlPlan(funnel, unique, 2).ctes).toContain(
        "funnel_step_2_witnesses",
      );
    }
  });
  it("keeps long visitor windows and historical funnel stages exact", () => {
    for (const n of [10, 12]) {
      const plan = buildFunnelSqlPlan(
        config(
          Array.from({ length: n }, (_, index) =>
            step("step-" + index, 'page.path eq "/landing"'),
          ),
          "visitor",
          60,
        ),
        dataset,
        { allowHistoricalOverLimit: n > 10 },
      );
      const rows = runPlan(plan);
      expect(rows.map((row) => row.sessions)).toEqual([
        2,
        2,
        ...Array(n - 2).fill(0),
      ]);
      expect(rows.map((row) => row.visitors)).toEqual([
        2,
        2,
        ...Array(n - 2).fill(0),
      ]);
      expect(plan.shape.bindingCount).toBe(3 * n + 1);
    }
  });

  it("keeps converted and drop-off membership exact for long funnels", () => {
    const funnel = config(
      Array.from({ length: 10 }, (_, index) =>
        step("step-" + index, 'page.path eq "/landing"'),
      ),
    );
    const database = new DatabaseSync(":memory:");
    try {
      for (const [outcome, site] of [
        ["converted", 1],
        ["dropoff", 2],
      ] as const) {
        const plan = buildFunnelMembershipSqlPlan(funnel, dataset, 2, {
          outcome,
        });
        const sql =
          "WITH " +
          dataset.ctes +
          "," +
          plan.ctes +
          " SELECT site_pk, session_id FROM " +
          plan.relation +
          " ORDER BY site_pk, session_id";
        const rows = database
          .prepare(sql)
          .all(...plan.bindings.map((binding) => binding.value));
        expect(rows).toEqual([{ site_pk: site, session_id: "session-1" }]);
      }
    } finally {
      database.close();
    }
  });

  it("reports the ten-step structural shape and catches explicit overages", () => {
    const tenStepPlan = buildFunnelSqlPlan(
      config(
        Array.from({ length: 10 }, (_, index) =>
          step(`step-${index}`, `page.path eq "/step-${index}"`),
        ),
      ),
      dataset,
    );

    expect(tenStepPlan.shape.stagedCteCount).toBe(10);
    expect(tenStepPlan.shape.funnelCteCount).toBe(
      10 * FUNNEL_SQL_CTES_PER_STEP + 11,
    );
    expect(tenStepPlan.sql.match(/\breached_\d+\s+AS/giu)).toHaveLength(10);
    expect(tenStepPlan.shape.sqlLength).toBe(tenStepPlan.sql.length);
    expect(tenStepPlan.shape.bindingCount).toBe(30);
    expect(FUNNEL_SQL_STRUCTURAL_BUDGET.maxSteps).toBe(10);

    expect(() =>
      assertFunnelSqlShapeWithinBudget(tenStepPlan.shape, {
        maxSqlLength: tenStepPlan.shape.sqlLength - 1,
      }),
    ).toThrow("funnel_sql_length_exceeded");
    expect(() =>
      buildFunnelSqlPlan(
        config(
          Array.from({ length: 11 }, (_, index) =>
            step(`step-${index}`, `page.path eq "/step-${index}"`),
          ),
        ),
        dataset,
      ),
    ).toThrow("funnel_sql_step_limit_exceeded");

    const historicalPlan = buildFunnelSqlPlan(
      config(
        Array.from({ length: 11 }, (_, index) =>
          step(`historical-${index}`, `page.path eq "/step-${index}"`),
        ),
      ),
      dataset,
      { allowHistoricalOverLimit: true },
    );
    expect(historicalPlan.shape.stepCount).toBe(11);
  });

  it("coalesces null event sequences to 0 across all funnel SQL paths for same-millisecond events", () => {
    const nullSequenceDataset: ScopedDatasetSql = {
      ...dataset,
      ctes: `
scope_final_visits(site_pk, session_id, visitor_id, started_at, visit_id, pathname) AS (
  VALUES
    (1, 'session-conv', 'visitor-conv', 100, 'visit-1', '/landing'),
    (1, 'session-drop', 'visitor-drop', 100, 'visit-2', '/landing')
),
scope_final_events_values(event_pk, event_id, site_pk, session_id, visitor_id, occurred_at, sequence, event_name, pathname) AS (
  VALUES
    (1, 'e-01', 1, 'session-conv', 'visitor-conv', 200, NULL, 'step_a', '/landing'),
    (2, 'e-02', 1, 'session-conv', 'visitor-conv', 200, NULL, 'step_b', '/landing'),
    (3, 'e-03', 1, 'session-conv', 'visitor-conv', 200, NULL, 'step_c', '/landing'),
    (4, 'e-04', 1, 'session-conv', 'visitor-conv', 200, NULL, 'step_d', '/landing'),
    (5, 'e-05', 1, 'session-conv', 'visitor-conv', 200, NULL, 'step_e', '/landing'),
    (6, 'e-06', 1, 'session-conv', 'visitor-conv', 200, NULL, 'step_f', '/landing'),
    (7, 'e-10', 1, 'session-conv', 'visitor-conv', 300, NULL, 'click', '/landing'),
    (8, 'e-11', 1, 'session-conv', 'visitor-conv', 300, NULL, 'click', '/landing'),
    (9, 'e-12', 1, 'session-conv', 'visitor-conv', 300, NULL, 'click', '/landing'),
    (10, 'e-20', 1, 'session-drop', 'visitor-drop', 200, NULL, 'step_a', '/landing'),
    (11, 'e-21', 1, 'session-drop', 'visitor-drop', 300, NULL, 'click', '/landing'),
    (12, 'e-22', 1, 'session-drop', 'visitor-drop', 300, NULL, 'click', '/landing')
),
  scope_final_events AS (SELECT *, 0 AS event_system FROM scope_final_events_values)`,
    };
    const uniqueNullDataset: ScopedDatasetSql = {
      ...nullSequenceDataset,
      uniqueObservationIds: true,
    };

    const twoStepDistinct = config([
      step("a", 'event.name eq "step_a"'),
      step("b", 'event.name eq "step_b"'),
    ]);
    const twoStepRepeated = config([
      step("c1", 'event.name eq "click"'),
      step("c2", 'event.name eq "click"'),
    ]);
    const threeStepRepeated = config([
      step("r1", 'event.name eq "click"'),
      step("r2", 'event.name eq "click"'),
      step("r3", 'event.name eq "click"'),
    ]);
    const sixStepCompact = config([
      step("s0", 'event.name eq "step_a"'),
      step("s1", 'event.name eq "step_b"'),
      step("s2", 'event.name eq "step_c"'),
      step("s3", 'event.name eq "step_d"'),
      step("s4", 'event.name eq "step_e"'),
      step("s5", 'event.name eq "step_f"'),
    ]);

    for (const source of [nullSequenceDataset, uniqueNullDataset]) {
      expect(runPlan(buildFunnelSqlPlan(twoStepDistinct, source))).toEqual([
        { stepIndex: 0, stepId: "a", sessions: 2, visitors: 2 },
        { stepIndex: 1, stepId: "b", sessions: 1, visitors: 1 },
      ]);

      expect(runPlan(buildFunnelSqlPlan(twoStepRepeated, source))).toEqual([
        { stepIndex: 0, stepId: "c1", sessions: 2, visitors: 2 },
        { stepIndex: 1, stepId: "c2", sessions: 2, visitors: 2 },
      ]);

      const threeStepPlan = buildFunnelSqlPlan(threeStepRepeated, source);
      if (source.uniqueObservationIds) {
        expect(threeStepPlan.sql).toContain("repeat_ranked AS");
      }
      expect(runPlan(threeStepPlan)).toEqual([
        { stepIndex: 0, stepId: "r1", sessions: 2, visitors: 2 },
        { stepIndex: 1, stepId: "r2", sessions: 2, visitors: 2 },
        { stepIndex: 2, stepId: "r3", sessions: 1, visitors: 1 },
      ]);

      const sixStepPlan = buildFunnelSqlPlan(sixStepCompact, source);
      expect(sixStepPlan.sql).toContain("CROSS JOIN counted_0");
      expect(runPlan(sixStepPlan)).toEqual([
        { stepIndex: 0, stepId: "s0", sessions: 2, visitors: 2 },
        { stepIndex: 1, stepId: "s1", sessions: 1, visitors: 1 },
        { stepIndex: 2, stepId: "s2", sessions: 1, visitors: 1 },
        { stepIndex: 3, stepId: "s3", sessions: 1, visitors: 1 },
        { stepIndex: 4, stepId: "s4", sessions: 1, visitors: 1 },
        { stepIndex: 5, stepId: "s5", sessions: 1, visitors: 1 },
      ]);
    }

    // Membership queries (converted and dropoff) must match analysis counts
    // for 2-step distinct, 3-step repeated, and 6-step compact plans.
    const readMembership = (
      funnelConfig: FunnelConfigV2,
      source: ScopedDatasetSql,
      stepIndex: number,
      outcome: "converted" | "dropoff",
    ) => {
      const plan = buildFunnelMembershipSqlPlan(
        funnelConfig,
        source,
        stepIndex,
        { outcome },
      );
      const db = new DatabaseSync(":memory:");
      try {
        return db
          .prepare(
            `WITH ${source.ctes},${plan.ctes}
             SELECT session_id FROM ${plan.relation}
             ORDER BY session_id`,
          )
          .all(...plan.bindings.map((binding) => binding.value));
      } finally {
        db.close();
      }
    };

    for (const source of [nullSequenceDataset, uniqueNullDataset]) {
      expect(readMembership(twoStepDistinct, source, 1, "converted")).toEqual([
        { session_id: "session-conv" },
      ]);
      expect(readMembership(twoStepDistinct, source, 1, "dropoff")).toEqual([
        { session_id: "session-drop" },
      ]);
      expect(readMembership(threeStepRepeated, source, 2, "converted")).toEqual(
        [{ session_id: "session-conv" }],
      );
      expect(readMembership(threeStepRepeated, source, 2, "dropoff")).toEqual([
        { session_id: "session-drop" },
      ]);
      expect(readMembership(sixStepCompact, source, 5, "converted")).toEqual([
        { session_id: "session-conv" },
      ]);
      expect(readMembership(sixStepCompact, source, 1, "dropoff")).toEqual([
        { session_id: "session-drop" },
      ]);
    }

    // One statement for all of them must count the same.
    const together = buildFunnelTrailPlan(
      [twoStepDistinct, twoStepRepeated, threeStepRepeated, sixStepCompact],
      uniqueNullDataset,
    )!;
    const db = new DatabaseSync(":memory:");
    try {
      const row = db
        .prepare(together.sql)
        .get(...together.bindings.map((binding) => binding.value));
      expect(together.counts(row)).toEqual(
        [
          twoStepDistinct,
          twoStepRepeated,
          threeStepRepeated,
          sixStepCompact,
        ].map((funnelConfig) =>
          runPlan(buildFunnelSqlPlan(funnelConfig, uniqueNullDataset)),
        ),
      );
    } finally {
      db.close();
    }
  });

  it("orders mixed null, zero, and positive sequences deterministically at the same millisecond", () => {
    const mixedSequenceDataset: ScopedDatasetSql = {
      ...dataset,
      ctes: `
scope_final_visits(site_pk, session_id, visitor_id, started_at, visit_id, pathname) AS (
  VALUES
    (1, 'null-to-pos', 'v1', 100, 'visit-1', '/landing'),
    (1, 'pos-to-null', 'v2', 100, 'visit-2', '/landing'),
    (1, 'null-to-zero', 'v3', 100, 'visit-3', '/landing'),
    (1, 'zero-to-null', 'v4', 100, 'visit-4', '/landing'),
    (1, 'null-tie-rev', 'v5', 100, 'visit-5', '/landing')
),
scope_final_events_values(event_pk, event_id, site_pk, session_id, visitor_id, occurred_at, sequence, event_name, pathname) AS (
  VALUES
    -- NULL (0) sorts before positive sequence 1 even when source_id is lexicographically larger
    (1, 'n2p-z', 1, 'null-to-pos', 'v1', 200, NULL, 'first', '/landing'),
    (2, 'n2p-a', 1, 'null-to-pos', 'v1', 200, 1, 'second', '/landing'),
    (3, 'n2p-b', 1, 'null-to-pos', 'v1', 200, 2, 'third', '/landing'),
    -- Positive sequence 1 sorts after NULL (0), so pos -> null does not advance
    (4, 'p2n-1', 1, 'pos-to-null', 'v2', 200, 1, 'first', '/landing'),
    (5, 'p2n-2', 1, 'pos-to-null', 'v2', 200, NULL, 'second', '/landing'),
    -- NULL and 0 are equivalent and break ties by source_id
    (6, 'n2z-1', 1, 'null-to-zero', 'v3', 200, NULL, 'first', '/landing'),
    (7, 'n2z-2', 1, 'null-to-zero', 'v3', 200, 0, 'second', '/landing'),
    (8, 'n2z-3', 1, 'null-to-zero', 'v3', 200, 1, 'third', '/landing'),
    (9, 'z2n-1', 1, 'zero-to-null', 'v4', 200, 0, 'first', '/landing'),
    (10, 'z2n-2', 1, 'zero-to-null', 'v4', 200, NULL, 'second', '/landing'),
    (11, 'z2n-3', 1, 'zero-to-null', 'v4', 200, 1, 'third', '/landing'),
    -- Same millisecond + both NULL with reversed source_id does not advance
    (12, 'rev-9', 1, 'null-tie-rev', 'v5', 200, NULL, 'first', '/landing'),
    (13, 'rev-1', 1, 'null-tie-rev', 'v5', 200, NULL, 'second', '/landing')
),
  scope_final_events AS (SELECT *, 0 AS event_system FROM scope_final_events_values)`,
    };

    const threeStep = config([
      step("first", 'event.name eq "first"'),
      step("second", 'event.name eq "second"'),
      step("third", 'event.name eq "third"'),
    ]);

    for (const uniqueObservationIds of [false, true]) {
      const source = { ...mixedSequenceDataset, uniqueObservationIds };
      expect(runPlan(buildFunnelSqlPlan(threeStep, source))).toEqual([
        { stepIndex: 0, stepId: "first", sessions: 5, visitors: 5 },
        { stepIndex: 1, stepId: "second", sessions: 3, visitors: 3 },
        { stepIndex: 2, stepId: "third", sessions: 3, visitors: 3 },
      ]);

      const membership = buildFunnelMembershipSqlPlan(threeStep, source, 1, {
        outcome: "converted",
      });
      const db = new DatabaseSync(":memory:");
      try {
        const rows = db
          .prepare(
            `WITH ${source.ctes},${membership.ctes}
             SELECT session_id FROM ${membership.relation}
             ORDER BY session_id`,
          )
          .all(...membership.bindings.map((binding) => binding.value));
        expect(rows).toEqual([
          { session_id: "null-to-pos" },
          { session_id: "null-to-zero" },
          { session_id: "zero-to-null" },
        ]);
      } finally {
        db.close();
      }
    }
  });

  it.each([
    ["page.path global filter", 'page.path eq "/pricing"'],
    ["unlinked server-event global filter", 'event.name eq "signup"'],
  ] as const)(
    "evaluates funnel step session boundaries against scope_raw_visits under %s",
    (_label, globalDsl) => {
      const db = new DatabaseSync(":memory:");
      try {
        db.exec(readFileSync("docs/schema.sql", "utf8"));
        db.exec(`
          INSERT INTO site_identities(site_pk, site_id) VALUES (1, 'site-1');
          INSERT INTO event_names(id, site_pk, name) VALUES (1, 1, 'signup');
          INSERT INTO visits(
            visit_id, site_id, site_pk, visitor_id, session_id, status,
            started_at, last_activity_at, pathname, hostname
          ) VALUES
            ('v1', 'site-1', 1, 'u1', 's1', 'finalized', 10000, 10000, '/landing', 'example.com'),
            ('v2', 'site-1', 1, 'u1', 's1', 'finalized', 20000, 20000, '/pricing', 'example.com'),
            ('v3', 'site-1', 1, 'u1', 's1', 'finalized', 30000, 30000, '/thank-you', 'example.com');
          INSERT INTO events(
            site_pk, event_id, event_name_id, occurred_at, received_at, sequence,
            source, visit_id, session_id, visitor_id, properties_json, node_count, payload_bytes
          ) VALUES
            (1, 'e1', 1, 25000, 25000, 0, 'server', NULL, 's1', 'u1', '{}', 1, 2);
        `);

        const parsed = parseFilterDsl(globalDsl, analyticsFilterRegistry);
        const plan = createScopedFilterPlan(
          "funnel-analysis",
          parsed,
          "event",
        )!;
        const scoped = scopedDatasetFor(
          "site-1",
          {
            startMs: 0,
            endExclusiveMs: 60_000,
            nowMs: 60_000,
            timeZone: "UTC",
          },
          attachScopedFilterMetadata(parsed, {
            requestedScope: "event",
            resolvedScope: "event",
            plan,
            time: createQueryTime(0, 60_000, "UTC", 60_000),
            siteIds: ["site-1"],
          }),
        )!;
        expect(scoped.sessionVisitRelation).toBe("scope_raw_visits");

        const runSingleStep = (stepDsl: string) => {
          const sqlPlan = buildFunnelSqlPlan(
            config([step("target", stepDsl)]),
            scoped,
          );
          return db
            .prepare(sqlPlan.sql)
            .all(...sqlPlan.bindings.map((binding) => binding.value));
        };

        expect(runSingleStep('session.entryPath eq "/landing"')).toEqual([
          { stepIndex: 0, stepId: "target", sessions: 1, visitors: 1 },
        ]);
        expect(runSingleStep('session.exitPath eq "/thank-you"')).toEqual([
          { stepIndex: 0, stepId: "target", sessions: 1, visitors: 1 },
        ]);
        expect(runSingleStep('session.entryPath eq "/pricing"')).toEqual([
          { stepIndex: 0, stepId: "target", sessions: 0, visitors: 0 },
        ]);
      } finally {
        db.close();
      }
    },
  );

  it("falls back to visitRelation for synthetic datasets without sessionVisitRelation", () => {
    expect(dataset.sessionVisitRelation).toBeUndefined();
    const bundle = applyObservationFilterToScopedDataset(
      dataset,
      parseFilterDsl(
        'session.entryPath eq "/landing"',
        analyticsFilterRegistry,
      ),
      "step_boundary",
    );
    expect(bundle.ctes).toContain("FROM scope_final_visits edge");
    expect(bundle.ctes).not.toContain("scope_raw_visits");
    expect(
      runPlan(
        buildFunnelSqlPlan(
          config([step("entry", 'session.entryPath eq "/landing"')]),
          dataset,
        ),
      ),
    ).toEqual([{ stepIndex: 0, stepId: "entry", sessions: 2, visitors: 2 }]);
  });
});
