import { describe, expect, it } from "vitest";

import {
  attachFilterScopePreference,
  attachScopedFilterMetadata,
  createScopedFilterPlan,
  type FilterDocument,
  prepareScopedQuery,
  type QueryInput,
  type QueryTime,
  siteQueryContext,
  teamQueryContext,
} from "@/lib/edge/analytics/contract";
import {
  queryOverviewAggregate,
  queryTrendAggregate,
} from "@/lib/edge/analytics/providers/d1/internal/overview";
import { canUseHourlyRollupsForFilter } from "@/lib/edge/analytics/providers/d1/internal/rollup-eligibility";
import type { Env } from "@/lib/edge/types";

const HOUR = 3_600_000;
const window = {
  startMs: 12 * HOUR,
  endExclusiveMs: 14 * HOUR,
  nowMs: 14 * HOUR,
  timeZone: "UTC",
};
const empty: FilterDocument = { version: 1, root: null };
const time = {
  range: { startMs: window.startMs, endExclusiveMs: window.endExclusiveMs },
  reportingTimeZone: "UTC",
  capturedAtMs: window.nowMs,
} as QueryTime;

function filters(scope: "event" | "session" | "visitor") {
  const plan = createScopedFilterPlan("overview", empty, scope)!;
  return attachScopedFilterMetadata(empty, {
    requestedScope: scope,
    resolvedScope: plan.scope,
    plan,
    time,
    siteIds: ["site-safe"],
  });
}
function fixture(aggregatedUntilHour = 13) {
  const calls: string[] = [];
  const db = {
    prepare(sql: string) {
      calls.push(sql);
      return {
        bind() {
          return this;
        },
        async all() {
          if (sql.includes("visit_hourly_aggregation_state"))
            return {
              results: [{ siteId: "site-safe", aggregatedUntilHour }],
              meta: { rows_read: 1 },
            };
          if (sql.includes("visit_hourly_rollups"))
            return { results: [], meta: { rows_read: 0 } };
          if (
            sql.includes(
              "CASE WHEN started_at >= ? THEN visit_id ELSE NULL END AS visitId",
            )
          )
            return {
              results: [
                {
                  siteId: "site-safe",
                  visitId: "visit-1",
                  startedAt: 13 * HOUR + 30 * 60_000 + 1000,
                  visitorId: "visitor-1",
                  sessionId: "session-1",
                  durationMs: 30,
                },
              ],
              meta: { rows_read: 1 },
            };
          if (
            sql.includes("FROM visits") &&
            sql.includes("COALESCE(visitor_id")
          )
            return {
              results: [
                {
                  siteId: "site-safe",
                  startedAt: 13 * HOUR + 30 * 60_000 + 1000,
                  visitorId: "visitor-1",
                  sessionId: "session-1",
                  durationMs: 30,
                },
              ],
              meta: { rows_read: 1 },
            };
          return {
            results: [
              {
                views: 4,
                sessions: 2,
                visitors: 2,
                bounces: 1,
                totalDuration: 30,
                durationViews: 4,
              },
            ],
            meta: { rows_read: 2 },
          };
        },
      };
    },
  };
  return { env: { DB: db } as unknown as Env, calls };
}

describe("Rollup eligibility after Filter-SQL scope preparation", () => {
  it("allows empty auto/Event filter documents even after a typed plan was attached", () => {
    expect(canUseHourlyRollupsForFilter(empty)).toBe(true);
    expect(canUseHourlyRollupsForFilter(filters("event"))).toBe(true);
  });
  it("honors the real Query Application preparation for both single-site and team-site operations", () => {
    const cases = [
      ["overview", siteQueryContext("site-safe", "private-dashboard")],
      ["team-sites", teamQueryContext("team-1", "api-v1", ["site-safe"])],
    ] as const;
    for (const [operation, context] of cases) {
      const prepared = prepareScopedQuery(operation, {
        context,
        time,
        filters: empty,
        scopePreference: "auto",
      } as QueryInput);
      expect(prepared.scopePlan?.mode).toBe("observation");
      expect(canUseHourlyRollupsForFilter(prepared.filters)).toBe(true);
      const entity = prepareScopedQuery(operation, {
        context,
        time,
        filters: empty,
        scopePreference: "session",
      } as QueryInput);
      expect(entity.scopePlan?.mode).toBe("entity");
      expect(canUseHourlyRollupsForFilter(entity.filters)).toBe(false);
    }
  });
  it("preserves explicit session/visitor scope even with an empty AST", () => {
    expect(canUseHourlyRollupsForFilter(filters("session"))).toBe(false);
    expect(canUseHourlyRollupsForFilter(filters("visitor"))).toBe(false);
    expect(
      canUseHourlyRollupsForFilter(
        attachFilterScopePreference(empty, "session"),
      ),
    ).toBe(false);
  });
  it("does not roll up an actual filtered predicate", () => {
    const predicate: FilterDocument = {
      version: 1,
      root: {
        kind: "condition",
        target: { kind: "field", field: "page.path" as never },
        operator: "eq",
        value: "/docs",
      },
    };
    expect(canUseHourlyRollupsForFilter(predicate)).toBe(false);
  });
  it("routes planned empty Event overview to an actual hourly rollup query instead of raw", async () => {
    const f = fixture();
    const result = await queryOverviewAggregate(
      f.env,
      "site-safe",
      window,
      filters("event"),
    );
    expect(result.diagnosticSource).toBe("rollup");
    expect(
      f.calls.some((sql) => sql.includes("visit_hourly_aggregation_state")),
    ).toBe(true);
    expect(f.calls.some((sql) => sql.includes("visit_hourly_rollups"))).toBe(
      true,
    );
    expect(f.calls.some((sql) => sql.includes("session_rollup AS"))).toBe(
      false,
    );
  });
  it("captures an eligible recent tail in the same D1 reads as the normal overview", async () => {
    const f = fixture(12);
    const result = await queryOverviewAggregate(
      f.env,
      "site-safe",
      window,
      filters("event"),
      undefined,
      { viewsBaselineTailFromMs: 13 * HOUR + 30 * 60_000 },
    );
    const standard = fixture(12);
    const standardResult = await queryOverviewAggregate(
      standard.env,
      "site-safe",
      window,
      filters("event"),
    );
    expect(result.value).toEqual(standardResult.value);
    expect(f.calls).toHaveLength(standard.calls.length);
    expect(result.value.views).toBe(1);
    expect(result.viewsBaseline).toEqual({
      version: 1,
      siteId: "site-safe",
      fromMs: window.startMs,
      tailFromMs: 13 * HOUR + 30 * 60_000,
      endExclusiveMs: window.endExclusiveMs,
      capturedAtMs: window.nowMs,
      historicalViews: 0,
      distinct: {
        visitorIds: ["visitor-1"],
        sessionIds: ["session-1"],
        singlePageSessionIndices: [0],
      },
      persistedTail: [["visit-1", 13 * HOUR + 30 * 60_000 + 1000]],
    });
    expect(f.calls).toHaveLength(3);
    expect(
      f.calls.some((sql) =>
        sql.includes(
          "CASE WHEN started_at >= ? THEN visit_id ELSE NULL END AS visitId",
        ),
      ),
    ).toBe(true);
  });
  it("returns overview, trend and baseline from the same current-window reads", async () => {
    const joint = fixture(12),
      ordinary = fixture(12);
    const tail = 13 * HOUR + 30 * 60_000;
    const result = await queryOverviewAggregate(
      joint.env,
      "site-safe",
      window,
      filters("event"),
      undefined,
      { viewsBaselineTailFromMs: tail, detailInterval: "hour" },
    );
    const expected = await queryOverviewAggregate(
      ordinary.env,
      "site-safe",
      window,
      filters("event"),
    );
    const trend = await queryTrendAggregate(
      ordinary.env,
      "site-safe",
      window,
      "hour",
      filters("event"),
    );
    expect(result.value).toEqual(expected.value);
    expect(result.detailRows).toEqual(trend.value);
    expect(result.viewsBaseline?.trend).toEqual([
      [12 * HOUR, 13 * HOUR, 0],
      [13 * HOUR, 14 * HOUR, 1],
    ]);
    expect(joint.calls).toHaveLength(3);
    expect(ordinary.calls).toHaveLength(6);
  });
  it("does not claim joint trend support for a subhour interval", async () => {
    const f = fixture(12);
    const result = await queryOverviewAggregate(
      f.env,
      "site-safe",
      window,
      filters("event"),
      undefined,
      {
        viewsBaselineTailFromMs: 13 * HOUR + 30 * 60_000,
        detailInterval: "minute",
      },
    );
    expect(result.detailRows).toBeUndefined();
    expect(result.viewsBaseline?.trend).toBeUndefined();
    expect(result.viewsBaseline?.persistedTail).toHaveLength(1);
  });
  it("does not request identity projection for filtered/entity scopes", async () => {
    const f = fixture(12);
    const result = await queryOverviewAggregate(
      f.env,
      "site-safe",
      window,
      filters("session"),
      undefined,
      { viewsBaselineTailFromMs: 13 * HOUR + 30 * 60_000 },
    );
    expect(result.viewsBaseline).toBeUndefined();
    expect(
      f.calls.some((sql) =>
        sql.includes(
          "CASE WHEN started_at >= ? THEN visit_id ELSE NULL END AS visitId",
        ),
      ),
    ).toBe(false);
  });
  it("routes planned empty Event trend to hourly rollups, not Raw CTE", async () => {
    const f = fixture();
    const result = await queryTrendAggregate(
      f.env,
      "site-safe",
      window,
      "hour",
      filters("event"),
    );
    expect(result.diagnosticSource).toBe("rollup");
    expect(
      f.calls.some((sql) => sql.includes("visit_hourly_aggregation_state")),
    ).toBe(true);
    expect(f.calls.some((sql) => sql.includes("visit_hourly_rollups"))).toBe(
      true,
    );
  });
});
