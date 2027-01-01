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
  buildFunnelMembershipSqlPlan,
  buildFunnelSqlPlan,
} from "@/lib/edge/analytics/providers/d1/internal/funnel-planner";
import {
  buildFunnelTrailMembership,
  buildFunnelTrailPlan,
} from "@/lib/edge/analytics/providers/d1/internal/funnel-trails";
import {
  scopedDatasetFor,
  type ScopedDatasetSql,
} from "@/lib/edge/analytics/providers/d1/internal/scoped-dataset";
import { parseFilterDsl } from "@/lib/filter-contract";

type Value = string | number | null;
/** site, session, visitor, time, id, path */
type Visit = readonly [number, Value, Value, number, string, string];
/** The same, then sequence and name. */
type Event = readonly [...Visit, number | null, string];

const literal = (value: Value) =>
  typeof value === "string" ? `'${value}'` : String(value);
const values = (rows: readonly (readonly Value[])[]) =>
  rows.map((row) => `(${row.map(literal).join(", ")})`).join(", ");

function dataset(
  visits: readonly Visit[],
  events: readonly Event[],
): ScopedDatasetSql {
  return {
    ctes: `
scope_final_visits(site_pk, session_id, visitor_id, started_at, visit_id, pathname) AS (VALUES ${values(visits)}),
named_events(site_pk, session_id, visitor_id, occurred_at, event_id, pathname, sequence, event_name) AS (VALUES ${values(events)}),
scope_final_events AS (SELECT *, 0 AS event_system FROM named_events)`,
    bindings: [],
    visitRelation: "scope_final_visits",
    eventRelation: "scope_final_events",
    sessionRelation: "scope_final_sessions",
    visitorRelation: "scope_final_visitors",
    scope: "event",
  };
}

function funnel(
  filters: readonly string[],
  conversionWindowMs: number | null = null,
): FunnelConfigV2 {
  return {
    filterDslVersion: 1,
    progressionScope: conversionWindowMs === null ? "session" : "visitor",
    conversionWindowMs,
    steps: filters.map((filterDsl, index) => ({ id: `s${index}`, filterDsl })),
  };
}

function withDatabase<T>(read: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(":memory:");
  try {
    return read(database);
  } finally {
    database.close();
  }
}

function trailCounts(
  configs: readonly FunnelConfigV2[],
  source: ScopedDatasetSql,
) {
  const plan = buildFunnelTrailPlan(configs, source)!;
  return withDatabase((database) =>
    plan.counts(
      database.prepare(plan.sql).get(...plan.bindings.map((b) => b.value)),
    ),
  );
}

/** The plan that reads the rows again for every step. */
function stepCounts(config: FunnelConfigV2, source: ScopedDatasetSql) {
  const plan = buildFunnelSqlPlan(config, source);
  return withDatabase((database) =>
    database.prepare(plan.sql).all(...plan.bindings.map((b) => b.value)),
  );
}

/** Who reached a step or left before it, by the plan that `build` makes. */
function members(
  build: typeof buildFunnelTrailMembership,
  source: ScopedDatasetSql,
  ...[config, step, outcome]: [
    FunnelConfigV2,
    number,
    ("converted" | "dropoff")?,
  ]
) {
  const plan = build(config, source, step, outcome)!;
  return withDatabase((database) =>
    database
      .prepare(
        `WITH ${source.ctes}, ${plan.ctes}
SELECT site_pk, ${plan.identity} AS id FROM ${plan.relation} ORDER BY 1, 2`,
      )
      .all(...plan.bindings.map((b) => b.value)),
  );
}
const stepMembers: typeof buildFunnelTrailMembership = (
  config,
  source,
  step,
  outcome,
) => buildFunnelMembershipSqlPlan(config, source, step, { outcome });

const PAGE_A = 'page.path eq "/a"';
const PAGE_AB = 'page.path startsWith "/a" OR page.path startsWith "/b"';
const GO = 'event.name eq "go"';
const PAID = 'event.name eq "paid"';

describe("funnel trails", () => {
  it("counts like the plan that reads the rows again for every step", () => {
    let seed = 20;
    const random = (limit: number) => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return Math.floor((seed / 4294967296) * limit);
    };
    const pick = <T>(items: readonly T[]) => items[random(items.length)]!;
    const filters = [
      PAGE_A,
      PAGE_AB,
      GO,
      PAID,
      'page.path eq "/a" AND event.name eq "go"',
      'NOT (page.path eq "/a")',
      'page.path eq "/b" OR event.name eq "paid"',
      'page.path contains "/"',
    ];
    let converted = 0;
    let shared = 0;
    let left = 0;
    for (let round = 0; round < 60; round += 1) {
      // Few times, sessions and visitors, so that many rows tie, sessions have
      // several visitors, and some rows lack an identity.
      const entity = () =>
        [
          1 + random(2),
          pick(["s1", "s2", "s3", "s4", "", " ", null]),
          pick(["v1", "v2", "v3", "", null]),
          100 + random(12),
        ] as const;
      const paths = ["/a", "/b", " /a ", "/c"];
      const visits = Array.from({ length: 1 + random(25) }, (_, index) => {
        const id = index === 0 ? " " : `visit-${random(1000)}-${index}`;
        return [...entity(), id, pick(paths)] as const;
      });
      const events = Array.from({ length: 1 + random(25) }, (_, index) => {
        const id = `event-${random(1000)}-${index}`;
        const sequence = pick([null, 0, 1, 2, -1]);
        const name = pick(["go", "paid", "other"]);
        return [...entity(), id, pick(paths), sequence, name] as const;
      });
      const source = dataset(visits, events);
      const configs = Array.from({ length: 1 + random(4) }, () =>
        funnel(
          Array.from({ length: 1 + random(5) }, () => pick(filters)),
          random(2) ? 1 + random(12) : null,
        ),
      );
      const expected = configs.map((config) => stepCounts(config, source));
      expect(trailCounts(configs, source)).toEqual(expected);
      const config = pick(configs);
      const step = random(config.steps.length);
      for (const outcome of ["converted", "dropoff"] as const) {
        const listed = [source, config, step, outcome] as const;
        const rows = members(stepMembers, ...listed);
        expect(members(buildFunnelTrailMembership, ...listed)).toEqual(rows);
        if (outcome === "dropoff") left += rows.length;
      }
      converted += expected.filter(
        (rows) => rows.length > 1 && Number(rows.at(-1)!.visitors) > 0,
      ).length;
      const visitors = new Map<string, Set<Value>>();
      for (const [site, session, visitor] of [...visits, ...events]) {
        const key = `${site}:${session}`;
        visitors.set(key, (visitors.get(key) ?? new Set()).add(visitor));
      }
      shared += [...visitors.values()].filter((set) => set.size > 1).length;
    }
    expect(converted).toBeGreaterThan(20);
    expect(shared).toBeGreaterThan(20);
    expect(left).toBeGreaterThan(20);
  });

  it("lists who reached a step without reading for the steps after it", () => {
    const source = dataset(
      [
        [1, "one", "v1", 100, "visit-1", "/a"],
        [1, "two", "v2", 100, "visit-2", "/a"],
      ],
      [[1, "one", "v1", 200, "event-1", "/b", 1, "go"]],
    );
    const config = funnel([PAGE_A, GO, 'event.name eq "never"']);
    const listed = (step: number, outcome?: "converted" | "dropoff") =>
      members(buildFunnelTrailMembership, source, config, step, outcome).map(
        (row) => row.id,
      );
    expect(listed(0)).toEqual(["one", "two"]);
    expect(listed(0, "dropoff")).toEqual([]);
    expect(listed(1)).toEqual(["one"]);
    expect(listed(1, "dropoff")).toEqual(["two"]);
    expect(listed(2, "dropoff")).toEqual(["one"]);
    const plan = buildFunnelTrailMembership(config, source, 1)!;
    expect(plan.bindings.map((b) => b.value)).not.toContain("never");
    expect(() => buildFunnelTrailMembership(config, source, 3)).toThrow(
      "funnel_step_not_found",
    );
  });

  it("needs a later row for each step, also when one row matches several", () => {
    const source = dataset(
      [[1, "s", "v", 100, "visit-1", "/a"]],
      [[1, "s", "v", 100, "event-1", "/a", null, "go"]],
    );
    const sessions = (filters: string[]) =>
      trailCounts([funnel(filters)], source)[0]!.map((step) => step.sessions);
    expect(sessions([PAGE_A, PAGE_AB])).toEqual([1, 1]);
    expect(sessions([PAGE_A, PAGE_AB, PAGE_A])).toEqual([1, 1, 0]);
    expect(sessions([GO, PAGE_A])).toEqual([1, 0]);
  });

  it("credits the visitor who took the first step of a shared session", () => {
    const source = dataset(
      [
        [1, "s", "late", 200, "visit-2", "/a"],
        [1, "s", "early", 100, "visit-1", "/a"],
        [1, "other", "late", 100, "visit-3", "/a"],
      ],
      [[1, "s", "third", 300, "event-1", "/b", 1, "go"]],
    );
    expect(trailCounts([funnel([PAGE_A, GO])], source)[0]).toMatchObject([
      { sessions: 2, visitors: 2 },
      { sessions: 1, visitors: 1 },
    ]);
    // "late" converts in no session of its own.
    expect(
      trailCounts([funnel([PAGE_A, GO]), funnel([PAGE_A, GO], 50)], source)[1],
    ).toMatchObject([
      { sessions: 2, visitors: 2 },
      { sessions: 0, visitors: 0 },
    ]);
  });

  it("keeps the first steps of funnels with many filters apart", () => {
    // SQLite reads "a" and "A", the first and the 27th letter, as one name.
    const source = dataset(
      [
        [1, "s", "early", 100, "visit-1", "/early"],
        [1, "s", "late", 200, "visit-2", "/late"],
        [1, "s2", "early", 100, "visit-3", "/early"],
        [1, "s2", "other", 200, "visit-4", "/late"],
      ],
      [
        [1, "s", "late", 300, "event-1", "/b", 1, "go"],
        [1, "s2", "late", 300, "event-2", "/b", 1, "go"],
      ],
    );
    const filler = (from: number, count: number) =>
      Array.from(
        { length: count },
        (_, index) => `page.path eq "/none${from + index}"`,
      );
    const configs = [
      funnel(['page.path eq "/early"', GO, ...filler(0, 7)]),
      funnel(filler(10, 9)),
      funnel(filler(20, 8)),
      funnel(['page.path eq "/late"', GO]),
    ];
    const plan = buildFunnelTrailPlan(configs, source)!;
    expect(plan.sql).toContain("GLOB '*A*|*b*'");
    expect(trailCounts(configs, source)).toEqual(
      configs.map((config) => stepCounts(config, source)),
    );
  });

  it("returns zeros without any row", () => {
    const source = dataset(
      [[1, "s", "v", 100, "visit-1", "/c"]],
      [[1, "s", "v", 100, "event-1", "/c", null, "other"]],
    );
    const [counts] = trailCounts([funnel([PAGE_A, GO])], source);
    expect(counts).toEqual([
      { stepId: "s0", stepIndex: 0, sessions: 0, visitors: 0 },
      { stepId: "s1", stepIndex: 1, sessions: 0, visitors: 0 },
    ]);
  });

  it("trims a compared column once per row, however many steps read it", () => {
    const plan = buildFunnelTrailPlan(
      [funnel([PAGE_A, PAGE_AB, 'page.path contains "x"', GO, PAID])],
      dataset(
        [[1, "s", "v", 100, "visit-1", "/a"]],
        [[1, "s", "v", 100, "event-1", "/a", null, "go"]],
      ),
    )!;
    expect(plan.sql.match(/TRIM\(goal_visit_filter\.pathname/g)).toHaveLength(
      1,
    );
    expect(plan.sql.match(/TRIM\(goal_event_filter\.pathname/g)).toHaveLength(
      1,
    );
    expect(plan.sql.match(/goal_event_filter\.event_name END/g)).toHaveLength(
      1,
    );
  });

  it("leaves what D1 would refuse to another plan", () => {
    const source = dataset(
      [[1, "s", "v", 100, "visit-1", "/a"]],
      [[1, "s", "v", 100, "event-1", "/a", null, "go"]],
    );
    const steps = (count: number, prefix = "p") =>
      Array.from(
        { length: count },
        (_, index) => `page.path eq "/${prefix}${index}"`,
      );
    // D1 reads patterns of up to 50 characters, which is twelve steps.
    expect(buildFunnelTrailPlan([funnel(steps(12))], source)).not.toBeNull();
    expect(buildFunnelTrailPlan([funnel(steps(13))], source)).toBeNull();
    const long = funnel(steps(13));
    expect(buildFunnelTrailMembership(long, source, 11)).not.toBeNull();
    expect(buildFunnelTrailMembership(long, source, 12)).toBeNull();
    const tens = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        funnel(steps(10, String.fromCharCode(97 + index))),
      );
    expect(buildFunnelTrailPlan(tens(5), source)).not.toBeNull();
    expect(buildFunnelTrailPlan(tens(6), source)).toBeNull();
    expect(buildFunnelTrailPlan(tens(7), source)).toBeNull();
  });

  it.each([
    ["page.path global filter", 'page.path eq "/pricing"'],
    ["unlinked server-event global filter", 'event.name eq "signup"'],
  ] as const)(
    "evaluates funnel trail session boundaries against scope_raw_visits under %s",
    (_label, globalDsl) => {
      withDatabase((database) => {
        database.exec(readFileSync("docs/schema.sql", "utf8"));
        database.exec(`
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

        const configs = [
          funnel(['session.entryPath eq "/landing"']),
          funnel(['session.exitPath eq "/thank-you"']),
          funnel(['session.entryPath eq "/pricing"']),
        ];
        const trailPlan = buildFunnelTrailPlan(configs, scoped)!;
        const counts = trailPlan.counts(
          database
            .prepare(trailPlan.sql)
            .get(...trailPlan.bindings.map((binding) => binding.value)),
        );
        expect(counts).toEqual([
          [{ stepId: "s0", stepIndex: 0, sessions: 1, visitors: 1 }],
          [{ stepId: "s0", stepIndex: 0, sessions: 1, visitors: 1 }],
          [{ stepId: "s0", stepIndex: 0, sessions: 0, visitors: 0 }],
        ]);

        const trailMemberIds = (stepDsl: string) => {
          const membership = buildFunnelTrailMembership(
            funnel([stepDsl]),
            scoped,
            0,
          )!;
          return database
            .prepare(
              `WITH ${scoped.ctes}, ${membership.ctes}
               SELECT ${membership.identity} AS id FROM ${membership.relation} ORDER BY 1`,
            )
            .all(
              ...[...scoped.bindings, ...membership.bindings].map(
                (binding) => binding.value,
              ),
            )
            .map((row) => row.id);
        };
        expect(trailMemberIds('session.entryPath eq "/landing"')).toEqual([
          "s1",
        ]);
        expect(trailMemberIds('session.exitPath eq "/thank-you"')).toEqual([
          "s1",
        ]);
        expect(trailMemberIds('session.entryPath eq "/pricing"')).toEqual([]);
      });
    },
  );

  it("falls back to visitRelation for synthetic datasets without sessionVisitRelation", () => {
    const source = dataset(
      [
        [1, "s1", "v1", 100, "visit-1", "/a"],
        [1, "s1", "v1", 200, "visit-2", "/b"],
      ],
      [[1, "s1", "v1", 150, "event-1", "/a", null, "other"]],
    );
    expect(source.sessionVisitRelation).toBeUndefined();
    const plan = buildFunnelTrailPlan(
      [funnel(['session.entryPath eq "/a"'])],
      source,
    )!;
    expect(plan.sql).toContain("FROM scope_final_visits edge");
    expect(plan.sql).not.toContain("scope_raw_visits");
    expect(
      trailCounts([funnel(['session.entryPath eq "/a"'])], source),
    ).toEqual([[{ stepId: "s0", stepIndex: 0, sessions: 1, visitors: 1 }]]);
  });
});
