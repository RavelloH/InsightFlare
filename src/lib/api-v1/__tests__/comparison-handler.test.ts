import { beforeEach, describe, expect, it, vi } from "vitest";

import { AnalyticsProviderRegistry } from "@/lib/edge/analytics/application/provider-registry";
import { registerComparisonQueryProviders } from "@/lib/edge/analytics/composition/comparison-query-providers";
import { createComparisonRuntime } from "@/lib/edge/analytics/composition/comparison-runtime";
import { createAnalyticsQueryRuntime } from "@/lib/edge/analytics/composition/query-runtime";
import {
  type AnalyticsDomainError,
  ComparisonDomainError,
} from "@/lib/edge/analytics/contract";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import type { Env } from "@/lib/edge/types";
const mocks = vi.hoisted(() => ({
  createComparisonProviders: vi.fn(),
  listTeamSites: vi.fn(),
}));
const providerCalls = { overview: 0, trend: 0, breakdown: 0 };
vi.mock("@/lib/edge/analytics/providers/d1/comparison", () => ({
  createComparisonProviders: mocks.createComparisonProviders,
}));
vi.mock("@/lib/edge/analytics/providers/d1/internal/team", () => ({
  listTeamSites: mocks.listTeamSites,
}));
import {
  handleSiteComparison as handleSiteComparisonWithRuntime,
  handleSiteComparisonBreakdown as handleSiteComparisonBreakdownWithRuntime,
  handleTeamComparison as handleTeamComparisonWithRuntime,
  handleTeamComparisonBreakdown as handleTeamComparisonBreakdownWithRuntime,
} from "@/lib/api-v1/analytics/comparison";
const env = { MAIN_SECRET: "comparison-page-test-secret" } as Env;
const principal: ApiKeyPrincipal = {
  keyId: "key-1",
  teamId: "team-1",
  prefix: "prefix",
  scopes: ["analytics:read"],
  siteIds: ["site-1"],
  status: "active",
};
const baseBody = {
  version: 2,
  timeZone: "UTC",
  current: {
    timeRange: {
      kind: "absolute",
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-08-03T00:00:00.000Z",
    },
    filter: null,
  },
  reference: { timeRange: { kind: "previous_period" }, filter: null },
  select: {
    metrics: ["views", "sessions", "events"],
    trend: { interval: "day", metrics: ["views"] },
  },
};
function comparisonQueryRuntime(options: {
  readonly siteId?: string;
  readonly teamId?: string;
  readonly allowedSiteIds?: readonly string[];
}) {
  const comparisonRuntime = createComparisonRuntime({ env, ...options });
  const providerRegistry = new AnalyticsProviderRegistry();
  registerComparisonQueryProviders(providerRegistry, comparisonRuntime, env);
  return {
    ...createAnalyticsQueryRuntime(providerRegistry),
    readSiteCount: comparisonRuntime.readSiteCount,
  };
}
function rawMetrics(seed: number) {
  return {
    views: seed,
    sessions: seed / 2,
    visitors: seed / 3,
    bounces: seed / 10,
    totalDurationMs: seed * 100,
    durationViews: seed / 2,
    events: seed * 2,
  };
}
function request(body: unknown, init: RequestInit = {}) {
  const { headers: initHeaders, ...rest } = init;
  return new Request("https://example.test/api/v1/comparison", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...(initHeaders ?? {}),
    },
    body: JSON.stringify(body),
    ...rest,
  });
}
function handleSiteComparison(
  request: Request,
  principal: ApiKeyPrincipal,
  _env: Env,
  siteId: string,
  definitions?: Parameters<typeof handleSiteComparisonWithRuntime>[4],
) {
  return handleSiteComparisonWithRuntime(
    request,
    principal,
    comparisonQueryRuntime({ siteId }),
    siteId,
    definitions,
  );
}
function handleSiteComparisonBreakdown(
  request: Request,
  principal: ApiKeyPrincipal,
  _env: Env,
  siteId: string,
  dimension: string,
  definitions?: Parameters<typeof handleSiteComparisonBreakdownWithRuntime>[5],
) {
  return handleSiteComparisonBreakdownWithRuntime(
    request,
    principal,
    comparisonQueryRuntime({ siteId }),
    siteId,
    dimension,
    definitions,
  );
}
function teamComparisonRuntime(principal: ApiKeyPrincipal) {
  return comparisonQueryRuntime({
    teamId: principal.teamId,
    allowedSiteIds: [...principal.siteIds].sort(),
  });
}
function handleTeamComparison(
  request: Request,
  principal: ApiKeyPrincipal,
  _env: Env,
) {
  return handleTeamComparisonWithRuntime(
    request,
    principal,
    teamComparisonRuntime(principal),
  );
}
function handleTeamComparisonBreakdown(
  request: Request,
  principal: ApiKeyPrincipal,
  _env: Env,
  dimension: string,
) {
  return handleTeamComparisonBreakdownWithRuntime(
    request,
    principal,
    teamComparisonRuntime(principal),
    dimension,
  );
}
function configureProviders() {
  mocks.createComparisonProviders.mockImplementation(() => ({
    overview: vi.fn(async ({ side }) => {
      providerCalls.overview += 1;
      return {
        value: rawMetrics(side === "current" ? 120 : 100),
        source: "raw" as const,
        approximateVisitors: false,
      };
    }),
    trend: vi.fn(async ({ side, query, comparison }) => {
      providerCalls.trend += 1;
      return {
        value: {
          interval: comparison.interval,
          points: [
            {
              bucket: 0,
              timestampMs: query.time.range.startMs,
              fromMs: query.time.range.startMs,
              toMs: query.time.range.endExclusiveMs,
              ...rawMetrics(side === "current" ? 60 : 50),
            },
          ],
        },
        source: "raw" as const,
        approximateVisitors: false,
      };
    }),
    breakdown: vi.fn(async ({ side }) => {
      providerCalls.breakdown += 1;
      return {
        value: {
          complete: true,
          items: [
            {
              key: "/pricing",
              label: "/pricing",
              ...rawMetrics(side === "current" ? 60 : 40),
            },
            ...(side === "current"
              ? [{ key: "/new", label: "/new", ...rawMetrics(20) }]
              : []),
          ],
        },
        source: "raw" as const,
        approximateVisitors: false,
      };
    }),
  }));
}
function configureRangeSensitiveProviders() {
  mocks.createComparisonProviders.mockImplementation(() => ({
    overview: vi.fn(async ({ query }) => {
      providerCalls.overview += 1;
      const hours = Math.round(
        (query.time.range.endExclusiveMs - query.time.range.startMs) /
          3_600_000,
      );
      const startSeed = Math.floor(query.time.range.startMs / 3_600_000) % 97;
      return {
        value: rawMetrics(hours * 10 + startSeed),
        source: "raw" as const,
        approximateVisitors: false,
      };
    }),
    trend: vi.fn(async ({ query, comparison }) => {
      providerCalls.trend += 1;
      const hours = Math.round(
        (query.time.range.endExclusiveMs - query.time.range.startMs) /
          3_600_000,
      );
      return {
        value: {
          interval: comparison.interval,
          points: [
            {
              bucket: 0,
              timestampMs: query.time.range.startMs,
              fromMs: query.time.range.startMs,
              toMs: query.time.range.endExclusiveMs,
              ...rawMetrics(hours * 10),
            },
          ],
        },
        source: "raw" as const,
        approximateVisitors: false,
      };
    }),
    breakdown: vi.fn(async ({ query }) => {
      providerCalls.breakdown += 1;
      const hours = Math.round(
        (query.time.range.endExclusiveMs - query.time.range.startMs) /
          3_600_000,
      );
      return {
        value: {
          complete: true,
          items: [
            {
              key: "/pricing",
              label: "/pricing",
              ...rawMetrics(hours * 10),
            },
          ],
        },
        source: "raw" as const,
        approximateVisitors: false,
      };
    }),
  }));
}
async function json(response: Response) {
  return (await response.json()) as {
    readonly data?: Record<string, unknown>;
    readonly error?: { readonly code: string };
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  providerCalls.overview = 0;
  providerCalls.trend = 0;
  providerCalls.breakdown = 0;
  configureProviders();
  mocks.listTeamSites.mockResolvedValue([{ id: "site-1" }, { id: "site-2" }]);
});
describe("API v1 comparison v2 handler", () => {
  it("enforces the JSON POST protocol and strict request schema", async () => {
    const getResponse = await handleSiteComparison(
      new Request("https://example.test", { method: "GET" }),
      principal,
      env,
      "site-1",
    );
    expect(getResponse.status).toBe(405);

    const mediaResponse = await handleSiteComparison(
      request(baseBody, { headers: { "content-type": "text/plain" } }),
      principal,
      env,
      "site-1",
    );
    expect(mediaResponse.status).toBe(415);

    const encodedResponse = await handleSiteComparison(
      request(baseBody, { headers: { "content-encoding": "gzip" } }),
      principal,
      env,
      "site-1",
    );
    expect(encodedResponse.status).toBe(415);

    const acceptResponse = await handleSiteComparison(
      request(baseBody, { headers: { accept: "text/html" } }),
      principal,
      env,
      "site-1",
    );
    expect(acceptResponse.status).toBe(406);

    const invalidResponse = await handleSiteComparison(
      request({ ...baseBody, legacy: true }),
      principal,
      env,
      "site-1",
    );
    expect(invalidResponse.status).toBe(400);
    expect((await json(invalidResponse)).error?.code).toBe("validation_failed");
  });

  it("rejects an evaluationRange outside the DSL filter", async () => {
    const response = await handleSiteComparison(
      request({
        ...baseBody,
        current: {
          ...baseBody.current,
          evaluationRange: {
            from: "2026-08-04T00:00:00.000Z",
            to: "2026-08-03T00:00:00.000Z",
          },
        },
      }),
      principal,
      env,
      "site-1",
    );

    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({
      error: {
        code: "validation_failed",
        issues: [
          {
            path: "/current",
            code: "unrecognized_keys",
          },
        ],
      },
    });
    expect(providerCalls.overview).toBe(0);
  });

  it("derives independent historical ranges from each comparison-side DSL", async () => {
    const observed: Array<{
      side: string;
      filterRange?: {
        readonly startMs?: number;
        readonly endExclusiveMs?: number;
      };
      readRange?: {
        readonly startMs: number;
        readonly endExclusiveMs: number;
      };
    }> = [];
    mocks.createComparisonProviders.mockImplementationOnce(() => ({
      overview: vi.fn(async ({ side, query }) => {
        observed.push({
          side,
          filterRange: query.time.filterRange,
          readRange: query.time.readRange,
        });
        return {
          value: rawMetrics(side === "current" ? 120 : 100),
          source: "raw" as const,
          approximateVisitors: false,
        };
      }),
      trend: vi.fn(),
      breakdown: vi.fn(),
    }));
    const response = await handleSiteComparison(
      request({
        ...baseBody,
        scope: "visitor",
        select: { metrics: ["views"] },
        current: {
          ...baseBody.current,
          filter: {
            type: "dsl",
            expression:
              "time gte @range.start-1d AND time lt @range.start AND count(EVENT) gte 1",
          },
        },
        reference: {
          ...baseBody.reference,
          filter: {
            type: "dsl",
            expression:
              "time gte @range.start-2d AND time lt @range.start AND count(PAGE) gte 1",
          },
        },
      }),
      principal,
      env,
      "site-1",
    );

    expect(response.status, JSON.stringify(await json(response))).toBe(200);
    expect(observed).toEqual([
      {
        side: "current",
        filterRange: {
          startMs: Date.parse("2026-07-31T00:00:00.000Z"),
          endExclusiveMs: Date.parse("2026-08-01T00:00:00.000Z"),
        },
        readRange: {
          startMs: Date.parse("2026-07-31T00:00:00.000Z"),
          endExclusiveMs: Date.parse("2026-08-01T00:00:00.000Z"),
        },
      },
      {
        side: "reference",
        filterRange: {
          startMs: Date.parse("2026-07-28T00:00:00.000Z"),
          endExclusiveMs: Date.parse("2026-07-30T00:00:00.000Z"),
        },
        readRange: {
          startMs: Date.parse("2026-07-28T00:00:00.000Z"),
          endExclusiveMs: Date.parse("2026-07-30T00:00:00.000Z"),
        },
      },
    ]);
  });

  it("executes a site report, returns trend boundaries, and reuses the cache", async () => {
    const first = await handleSiteComparison(
      request(baseBody),
      principal,
      env,
      "site-1",
    );
    expect(first.status).toBe(200);
    const firstBody = await json(first);
    expect(firstBody.data?.current).toMatchObject({ metrics: { views: 120 } });
    expect(firstBody.data?.trend).toBeDefined();

    const second = await handleSiteComparison(
      request(baseBody),
      principal,
      env,
      "site-1",
    );
    expect(second.status).toBe(200);
    expect(providerCalls.overview).toBe(2);
    expect(providerCalls.trend).toBe(2);

    mocks.createComparisonProviders.mockImplementationOnce(() => ({
      overview: vi.fn(async () => ({
        value: rawMetrics(100),
        source: "raw" as const,
        approximateVisitors: false,
      })),
      trend: vi.fn(async () => {
        throw new ComparisonDomainError({
          kind: "comparison-alignment-mismatch",
        });
      }),
      breakdown: vi.fn(),
    }));
    const trendError = await handleSiteComparison(
      request({
        ...baseBody,
        select: {
          ...baseBody.select,
          trend: { interval: "day", metrics: ["sessions"] },
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect((await json(trendError)).error?.code).toBe(
      "comparison_alignment_mismatch",
    );
  });

  it("freezes both comparison datasets, separates cache pages and binds the API actor", async () => {
    const runtime = comparisonQueryRuntime({ siteId: "site-1" });
    const body = {
      version: 2,
      timeZone: "UTC",
      current: { timeRange: { kind: "preset", preset: "today" }, filter: null },
      reference: { timeRange: { kind: "previous_period" }, filter: null },
      sort: { by: "change.views.relative", direction: "desc" },
      page: { limit: 1 },
    };
    const firstClock = Date.parse("2026-12-14T23:59:59Z");
    const secondClock = Date.parse("2026-12-15T00:00:01Z");
    const call = (
      payload: unknown,
      clock: number,
      actor = principal,
      dimension = "page.path",
    ) =>
      handleSiteComparisonBreakdownWithRuntime(
        request(payload),
        actor,
        runtime,
        "site-1",
        dimension,
        undefined,
        clock,
        env,
      );
    const first = await call(body, firstClock);
    expect(first.status).toBe(200);
    const a = (await first.json()) as {
      data: { items: { key: string }[]; pagination: { nextCursor: string } };
      meta: { current: unknown; reference: unknown };
    };
    expect(a.data.items.map((x) => x.key)).toEqual(["/pricing"]);
    expect(a.data.pagination.nextCursor).toBeTruthy();
    const next = {
      ...body,
      page: { limit: 2, cursor: a.data.pagination.nextCursor },
    };
    const second = await call(next, secondClock);
    expect(second.status).toBe(200);
    const b = (await second.json()) as typeof a;
    expect(b.data.items.map((x) => x.key)).toEqual(["/new"]);
    expect(b.data.pagination).toMatchObject({
      hasMore: false,
      nextCursor: null,
    });
    expect(b.meta.current).toEqual(a.meta.current);
    expect(b.meta.reference).toEqual(a.meta.reference);
    const replay = await call(next, secondClock);
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as typeof a).data).toEqual(b.data);
    for (const response of [
      await call(next, secondClock, { ...principal, keyId: "another-key" }),
      await call(next, secondClock, principal, "geo.country"),
      await call(
        {
          ...next,
          reference: {
            timeRange: { kind: "preset", preset: "last_7_days" },
            filter: null,
          },
        },
        secondClock,
      ),
      await call(
        { ...next, sort: { by: "key", direction: "asc" } },
        secondClock,
      ),
    ]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: "invalid_cursor" },
      });
    }
    expect(providerCalls.breakdown).toBe(4);
  });

  it("executes team reports with the authorized site count and exact breakdowns", async () => {
    const teamResponse = await handleTeamComparison(
      request(baseBody),
      principal,
      env,
    );
    expect(teamResponse.status).toBe(200);
    expect(mocks.listTeamSites).toHaveBeenCalledWith(env, "team-1");

    const breakdownResponse = await handleSiteComparisonBreakdown(
      request({
        ...baseBody,
        select: undefined,
        limit: 20,
        sort: { by: "change.views.absolute", direction: "desc" },
      }),
      principal,
      env,
      "site-1",
      "page.path",
    );
    expect(breakdownResponse.status).toBe(200);
    const breakdown = await json(breakdownResponse);
    expect(breakdown.data?.coverage).toMatchObject({
      complete: true,
      strategy: "full_comparison_aggregate",
    });

    const teamBreakdownResponse = await handleTeamComparisonBreakdown(
      request({
        ...baseBody,
        select: undefined,
        limit: 20,
        sort: { by: "key", direction: "asc" },
      }),
      principal,
      env,
      "page.path",
    );
    expect(teamBreakdownResponse.status).toBe(200);

    mocks.createComparisonProviders.mockImplementationOnce(() => ({
      overview: vi.fn(),
      trend: vi.fn(),
      breakdown: vi.fn(async () => {
        throw new ComparisonDomainError({
          kind: "query-cost-exceeded",
          cost: 10_000,
        });
      }),
    }));
    const breakdownError = await handleSiteComparisonBreakdown(
      request({
        ...baseBody,
        select: undefined,
        limit: 20,
        sort: { by: "key", direction: "asc" },
      }),
      principal,
      env,
      "site-1",
      "page.title",
    );
    expect((await json(breakdownError)).error?.code).toBe(
      "query_too_expensive",
    );

    const unsupported = await handleSiteComparisonBreakdown(
      request({
        ...baseBody,
        select: undefined,
        limit: 20,
        sort: { by: "key", direction: "asc" },
      }),
      principal,
      env,
      "site-1",
      "not-a-dimension",
    );
    expect(unsupported.status).toBe(422);
    expect((await json(unsupported)).error?.code).toBe(
      "dimension_not_supported",
    );
  });

  it("rejects oversized and misaligned comparisons before querying", async () => {
    const invalidRange = await handleSiteComparison(
      request({
        ...baseBody,
        current: {
          ...baseBody.current,
          timeRange: {
            kind: "absolute",
            from: "2026-08-01T00:00:00.000Z",
            to: "2026-08-01T00:00:00.000Z",
          },
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect(invalidRange.status).toBe(400);
    expect((await json(invalidRange)).error?.code).toBe("validation_failed");

    const oversized = await handleSiteComparison(
      request({
        ...baseBody,
        current: {
          ...baseBody.current,
          timeRange: {
            kind: "absolute",
            from: "2020-01-01T00:00:00.000Z",
            to: "2022-01-01T00:00:00.000Z",
          },
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect(oversized.status).toBe(422);
    expect((await json(oversized)).error?.code).toBe("range_too_wide");

    const mismatched = await handleSiteComparison(
      request({
        ...baseBody,
        reference: {
          timeRange: {
            kind: "absolute",
            from: "2026-07-31T00:00:00.000Z",
            to: "2026-08-01T00:00:00.000Z",
          },
          filter: null,
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect(mismatched.status).toBe(422);
    expect((await json(mismatched)).error?.code).toBe(
      "comparison_alignment_mismatch",
    );
  });

  it("maps authorization, timezone, and provider domain errors", async () => {
    const inactive = await handleSiteComparison(
      request(baseBody),
      { ...principal, status: "revoked" },
      env,
      "site-1",
    );
    expect(inactive.status).toBe(403);

    const inaccessible = await handleSiteComparison(
      request(baseBody),
      { ...principal, siteIds: ["site-2"] },
      env,
      "site-1",
    );
    expect(inaccessible.status).toBe(404);

    const invalidTimezone = await handleSiteComparison(
      request({ ...baseBody, timeZone: "Not/AZone" }),
      principal,
      env,
      "site-1",
    );
    expect(invalidTimezone.status).toBe(400);

    mocks.createComparisonProviders.mockImplementationOnce(() => ({
      overview: vi.fn(async () => {
        throw new ComparisonDomainError({
          kind: "comparison-alignment-mismatch",
        });
      }),
      trend: vi.fn(),
      breakdown: vi.fn(),
    }));
    const domainError = await handleSiteComparison(
      request({ ...baseBody, select: { metrics: ["views"] } }),
      principal,
      env,
      "site-1",
    );
    expect(domainError.status).toBe(422);
    expect((await json(domainError)).error?.code).toBe(
      "comparison_alignment_mismatch",
    );

    const domainCases: readonly [
      AnalyticsDomainError | "unexpected",
      string,
    ][] = [
      [{ kind: "range-not-supported", reason: "too-wide" }, "range_too_wide"],
      [
        { kind: "dimension-not-supported", dimension: "page.path" },
        "dimension_not_supported",
      ],
      [
        { kind: "capability-denied", capability: "comparison" },
        "dimension_not_supported",
      ],
      [{ kind: "invalid-input", issues: [] }, "validation_failed"],
      [{ kind: "data-unavailable", retryable: true }, "data_unavailable"],
      [{ kind: "query-cost-exceeded", cost: 10_000 }, "query_too_expensive"],
      [{ kind: "request-cancelled" }, "request_cancelled"],
      [{ kind: "deadline-exceeded" }, "deadline_exceeded"],
      ["unexpected", "internal_error"],
    ];
    for (const [error, expected] of domainCases) {
      mocks.createComparisonProviders.mockImplementationOnce(() => ({
        overview: vi.fn(async () => {
          if (error === "unexpected") throw new Error("provider failed");
          throw new ComparisonDomainError(error);
        }),
        trend: vi.fn(),
        breakdown: vi.fn(),
      }));
      const response = await handleSiteComparison(
        request({
          ...baseBody,
          select: { metrics: ["views", "sessions"] },
        }),
        principal,
        env,
        "site-1",
      );
      expect((await json(response)).error?.code).toBe(expected);
    }

    const conflictDefinitions = {
      resolveTeamVisibleSavedFilter: vi.fn().mockResolvedValue({
        document: { version: 1, root: null },
        fingerprint: "saved-filter-v1:scope-conflict",
        scopePreference: "session",
      }),
    };
    const scopeConflict = await handleSiteComparison(
      request({
        ...baseBody,
        scope: "visitor",
        current: {
          ...baseBody.current,
          filter: { type: "saved", id: "scope-conflict" },
        },
        select: { metrics: ["views", "sessions"] },
      }),
      { ...principal, scopes: ["analytics:read", "analysis:read"] },
      env,
      "site-1",
      conflictDefinitions,
    );
    expect((await json(scopeConflict)).error?.code).toBe("conflict");

    const breakdownScopeConflict = await handleSiteComparisonBreakdown(
      request({
        ...baseBody,
        select: undefined,
        scope: "visitor",
        current: {
          ...baseBody.current,
          filter: { type: "saved", id: "scope-conflict" },
        },
        limit: 20,
      }),
      { ...principal, scopes: ["analytics:read", "analysis:read"] },
      env,
      "site-1",
      "page.path",
      conflictDefinitions,
    );
    expect((await json(breakdownScopeConflict)).error?.code).toBe("conflict");
  });

  it("rejects unavailable saved filters and invalid team inputs", async () => {
    const savedBody = {
      ...baseBody,
      current: {
        ...baseBody.current,
        filter: { type: "saved", id: "saved-1" },
      },
    };
    const missingAnalysisScope = await handleSiteComparison(
      request(savedBody),
      principal,
      env,
      "site-1",
    );
    expect(missingAnalysisScope.status).toBe(403);

    const unavailableSavedFilter = await handleSiteComparison(
      request(savedBody),
      { ...principal, scopes: ["analytics:read", "analysis:read"] },
      env,
      "site-1",
    );
    expect(unavailableSavedFilter.status).toBe(404);

    const invalidFilter = await handleSiteComparison(
      request({
        ...baseBody,
        current: {
          ...baseBody.current,
          filter: {
            type: "inline",
            expression: {
              kind: "condition",
              target: { kind: "field", field: "page.path" },
              operator: "not-a-real-operator",
              value: "value",
            },
          },
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect(invalidFilter.status).toBe(400);

    const invalidTeam = await handleTeamComparison(
      request({ ...baseBody, timeZone: "Not/AZone" }),
      principal,
      env,
    );
    expect(invalidTeam.status).toBe(400);

    const invalidTeamFilter = await handleTeamComparison(
      request({
        ...baseBody,
        current: {
          ...baseBody.current,
          filter: {
            type: "inline",
            expression: {
              kind: "condition",
              target: { kind: "field", field: "page.path" },
              operator: "not-a-real-operator",
              value: "value",
            },
          },
        },
      }),
      principal,
      env,
    );
    expect(invalidTeamFilter.status).toBe(400);

    const filteredTeam = await handleTeamComparison(
      request({
        ...baseBody,
        current: {
          ...baseBody.current,
          filter: {
            type: "inline",
            expression: {
              kind: "condition",
              target: { kind: "field", field: "page.path" },
              operator: "eq",
              value: "/",
            },
          },
        },
      }),
      principal,
      env,
    );
    expect(filteredTeam.status).toBe(200);

    const dslTeam = await handleTeamComparison(
      request({
        ...baseBody,
        current: {
          ...baseBody.current,
          filter: { type: "dsl", expression: 'geo.country eq "US"' },
        },
      }),
      principal,
      env,
    );
    expect(dslTeam.status).toBe(200);

    const tooManyBuckets = await handleSiteComparison(
      request({
        ...baseBody,
        select: {
          metrics: ["views"],
          trend: { interval: "minute", metrics: ["views"] },
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect((await json(tooManyBuckets)).error?.code).toBe("too_many_buckets");

    const malformed = await handleSiteComparison(
      new Request("https://example.test/api/v1/comparison", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
      principal,
      env,
      "site-1",
    );
    expect((await json(malformed)).error?.code).toBe("validation_failed");

    const invalidSiteBreakdown = await handleSiteComparisonBreakdown(
      request({}),
      principal,
      env,
      "site-1",
      "page.path",
    );
    expect((await json(invalidSiteBreakdown)).error?.code).toBe(
      "validation_failed",
    );

    const invalidTeamBreakdown = await handleTeamComparisonBreakdown(
      request({}),
      principal,
      env,
      "page.path",
    );
    expect((await json(invalidTeamBreakdown)).error?.code).toBe(
      "validation_failed",
    );
  });

  it("keeps identical current/reference ranges and headline totals with and without month/day/hour trends on UTC unequal months", async () => {
    configureRangeSensitiveProviders();
    const readReport = async (response: Response) =>
      (await response.json()) as {
        data: {
          current: { metrics: Record<string, number> };
          reference: { metrics: Record<string, number> };
        };
        meta: {
          current: { range: { from: string; to: string } };
          reference: { range: { from: string; to: string } };
        };
      };

    const febUtc = {
      kind: "absolute" as const,
      from: "2026-02-01T00:00:00.000Z",
      to: "2026-03-01T00:00:00.000Z",
    };
    const expectedFebReference = {
      from: "2026-01-04T00:00:00.000Z",
      to: "2026-02-01T00:00:00.000Z",
    };

    const febSummaryRes = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "UTC",
        current: { timeRange: febUtc, filter: null },
        reference: { timeRange: { kind: "previous_period" }, filter: null },
        select: { metrics: ["views", "sessions", "events"] },
      }),
      principal,
      env,
      "site-1",
    );
    expect(febSummaryRes.status).toBe(200);
    const febSummary = await readReport(febSummaryRes);
    expect(febSummary.meta.current.range).toMatchObject({
      from: febUtc.from,
      to: febUtc.to,
    });
    expect(febSummary.meta.reference.range).toMatchObject(expectedFebReference);

    for (const interval of ["month", "day"] as const) {
      const trendRes = await handleSiteComparison(
        request({
          ...baseBody,
          timeZone: "UTC",
          current: { timeRange: febUtc, filter: null },
          reference: { timeRange: { kind: "previous_period" }, filter: null },
          select: {
            metrics: ["views", "sessions", "events"],
            trend: { interval, metrics: ["views"] },
          },
        }),
        principal,
        env,
        "site-1",
      );
      expect(trendRes.status).toBe(200);
      const trendReport = await readReport(trendRes);
      expect(trendReport.meta.current.range).toEqual(
        febSummary.meta.current.range,
      );
      expect(trendReport.meta.reference.range).toEqual(
        febSummary.meta.reference.range,
      );
      expect(trendReport.data.current.metrics).toEqual(
        febSummary.data.current.metrics,
      );
      expect(trendReport.data.reference.metrics).toEqual(
        febSummary.data.reference.metrics,
      );
    }

    // 7-day UTC window crossing the unequal Feb/Mar month boundary: summary, month, day, and hour all stay invariant
    const crossMonthWeek = {
      kind: "absolute" as const,
      from: "2026-03-01T00:00:00.000Z",
      to: "2026-03-08T00:00:00.000Z",
    };
    const expectedCrossMonthWeekRef = {
      from: "2026-02-22T00:00:00.000Z",
      to: "2026-03-01T00:00:00.000Z",
    };
    const weekSummaryRes = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "UTC",
        current: { timeRange: crossMonthWeek, filter: null },
        reference: { timeRange: { kind: "previous_period" }, filter: null },
        select: { metrics: ["views", "sessions", "events"] },
      }),
      principal,
      env,
      "site-1",
    );
    expect(weekSummaryRes.status).toBe(200);
    const weekSummary = await readReport(weekSummaryRes);
    expect(weekSummary.meta.reference.range).toMatchObject(
      expectedCrossMonthWeekRef,
    );

    for (const interval of ["month", "day", "hour"] as const) {
      const trendRes = await handleSiteComparison(
        request({
          ...baseBody,
          timeZone: "UTC",
          current: { timeRange: crossMonthWeek, filter: null },
          reference: { timeRange: { kind: "previous_period" }, filter: null },
          select: {
            metrics: ["views", "sessions", "events"],
            trend: { interval, metrics: ["views"] },
          },
        }),
        principal,
        env,
        "site-1",
      );
      expect(trendRes.status).toBe(200);
      const trendReport = await readReport(trendRes);
      expect(trendReport.meta.current.range).toEqual(
        weekSummary.meta.current.range,
      );
      expect(trendReport.meta.reference.range).toEqual(
        weekSummary.meta.reference.range,
      );
      expect(trendReport.data.current.metrics).toEqual(
        weekSummary.data.current.metrics,
      );
      expect(trendReport.data.reference.metrics).toEqual(
        weekSummary.data.reference.metrics,
      );
    }

    // Team comparison keeps the same equal-length reference & totals with and without monthly trend
    const teamSummaryRes = await handleTeamComparison(
      request({
        ...baseBody,
        timeZone: "UTC",
        current: { timeRange: febUtc, filter: null },
        reference: { timeRange: { kind: "previous_period" }, filter: null },
        select: { metrics: ["views", "sessions", "events"] },
      }),
      principal,
      env,
    );
    expect(teamSummaryRes.status).toBe(200);
    const teamSummary = await readReport(teamSummaryRes);

    const teamMonthlyRes = await handleTeamComparison(
      request({
        ...baseBody,
        timeZone: "UTC",
        current: { timeRange: febUtc, filter: null },
        reference: { timeRange: { kind: "previous_period" }, filter: null },
        select: {
          metrics: ["views", "sessions", "events"],
          trend: { interval: "month", metrics: ["views"] },
        },
      }),
      principal,
      env,
    );
    expect(teamMonthlyRes.status).toBe(200);
    const teamMonthly = await readReport(teamMonthlyRes);
    expect(teamMonthly.meta.reference.range).toMatchObject(
      expectedFebReference,
    );
    expect(teamMonthly.meta.reference.range).toEqual(
      teamSummary.meta.reference.range,
    );
    expect(teamMonthly.data.current.metrics).toEqual(
      teamSummary.data.current.metrics,
    );
    expect(teamMonthly.data.reference.metrics).toEqual(
      teamSummary.data.reference.metrics,
    );

    // Breakdown resolves the exact same equal-length reference range across the Feb/Mar boundary
    const crossMonthTwoDays = {
      kind: "absolute" as const,
      from: "2026-03-01T00:00:00.000Z",
      to: "2026-03-03T00:00:00.000Z",
    };
    const crossMonthBreakdownRes = await handleSiteComparisonBreakdown(
      request({
        version: 2,
        timeZone: "UTC",
        current: { timeRange: crossMonthTwoDays, filter: null },
        reference: { timeRange: { kind: "previous_period" }, filter: null },
        limit: 10,
        sort: { by: "change.views.absolute", direction: "desc" },
      }),
      principal,
      env,
      "site-1",
      "page.path",
    );
    expect(crossMonthBreakdownRes.status).toBe(200);
    expect(
      (
        (await crossMonthBreakdownRes.json()) as {
          meta: { reference: { range: { from: string; to: string } } };
        }
      ).meta.reference.range,
    ).toMatchObject({
      from: "2026-02-27T00:00:00.000Z",
      to: "2026-03-01T00:00:00.000Z",
    });

    // March 2026 UTC (31 days): equal-length reference is [2026-01-29, 2026-03-01)
    const marchUtc = {
      kind: "absolute" as const,
      from: "2026-03-01T00:00:00.000Z",
      to: "2026-04-01T00:00:00.000Z",
    };
    const expectedMarchReference = {
      from: "2026-01-29T00:00:00.000Z",
      to: "2026-03-01T00:00:00.000Z",
    };

    const marchSummaryRes = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "UTC",
        current: { timeRange: marchUtc, filter: null },
        reference: { timeRange: { kind: "previous_period" }, filter: null },
        select: { metrics: ["views"] },
      }),
      principal,
      env,
      "site-1",
    );
    expect(marchSummaryRes.status).toBe(200);
    const marchSummary = await readReport(marchSummaryRes);
    expect(marchSummary.meta.reference.range).toMatchObject(
      expectedMarchReference,
    );

    const marchDailyRes = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "UTC",
        current: { timeRange: marchUtc, filter: null },
        reference: { timeRange: { kind: "previous_period" }, filter: null },
        select: {
          metrics: ["views"],
          trend: { interval: "day", metrics: ["views"] },
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect(marchDailyRes.status).toBe(200);
    const marchDaily = await readReport(marchDailyRes);
    expect(marchDaily.meta.reference.range).toEqual(
      marchSummary.meta.reference.range,
    );
    expect(marchDaily.data.current.metrics).toEqual(
      marchSummary.data.current.metrics,
    );
    expect(marchDaily.data.reference.metrics).toEqual(
      marchSummary.data.reference.metrics,
    );

    // Monthly trend on equal-length March spans Jan 29..Feb 28 (2 buckets vs 1) -> 422
    const marchMonthlyRes = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "UTC",
        current: { timeRange: marchUtc, filter: null },
        reference: { timeRange: { kind: "previous_period" }, filter: null },
        select: {
          metrics: ["views"],
          trend: { interval: "month", metrics: ["views"] },
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect(marchMonthlyRes.status).toBe(422);
    expect((await json(marchMonthlyRes)).error?.code).toBe(
      "comparison_alignment_mismatch",
    );
  });

  it("keeps identical current/reference ranges and headline totals with and without trends across DST windows", async () => {
    configureRangeSensitiveProviders();
    const readReport = async (response: Response) =>
      (await response.json()) as {
        data: {
          current: { metrics: Record<string, number> };
          reference: { metrics: Record<string, number> };
        };
        meta: {
          current: { range: { from: string; to: string } };
          reference: { range: { from: string; to: string } };
        };
      };

    // 23-hour spring-forward day (America/New_York) and midnight spring-forward day (America/Havana)
    for (const timeZone of ["America/New_York", "America/Havana"] as const) {
      const springDay = {
        kind: "absolute" as const,
        from: "2026-03-08T05:00:00.000Z",
        to: "2026-03-09T04:00:00.000Z",
      };
      const expectedRef = {
        from: "2026-03-07T06:00:00.000Z",
        to: "2026-03-08T05:00:00.000Z",
      };

      const summaryRes = await handleSiteComparison(
        request({
          ...baseBody,
          timeZone,
          current: { timeRange: springDay, filter: null },
          reference: { timeRange: { kind: "previous_period" }, filter: null },
          select: { metrics: ["views", "sessions", "events"] },
        }),
        principal,
        env,
        "site-1",
      );
      expect(summaryRes.status).toBe(200);
      const summary = await readReport(summaryRes);
      expect(summary.meta.reference.range).toMatchObject(expectedRef);

      for (const interval of ["hour", "day", "month"] as const) {
        const trendRes = await handleSiteComparison(
          request({
            ...baseBody,
            timeZone,
            current: { timeRange: springDay, filter: null },
            reference: { timeRange: { kind: "previous_period" }, filter: null },
            select: {
              metrics: ["views", "sessions", "events"],
              trend: { interval, metrics: ["views"] },
            },
          }),
          principal,
          env,
          "site-1",
        );
        expect(trendRes.status).toBe(200);
        const trendReport = await readReport(trendRes);
        expect(trendReport.meta.current.range).toEqual(
          summary.meta.current.range,
        );
        expect(trendReport.meta.reference.range).toEqual(
          summary.meta.reference.range,
        );
        expect(trendReport.data.current.metrics).toEqual(
          summary.data.current.metrics,
        );
        expect(trendReport.data.reference.metrics).toEqual(
          summary.data.reference.metrics,
        );
      }
    }

    // 25-hour fall-back day (America/New_York): equal-length 25h reference is invariant
    const nyFallDay = {
      kind: "absolute" as const,
      from: "2026-11-01T04:00:00.000Z",
      to: "2026-11-02T05:00:00.000Z",
    };
    const expectedFallRef = {
      from: "2026-10-31T03:00:00.000Z",
      to: "2026-11-01T04:00:00.000Z",
    };

    const fallSummaryRes = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "America/New_York",
        current: { timeRange: nyFallDay, filter: null },
        reference: { timeRange: { kind: "previous_period" }, filter: null },
        select: { metrics: ["views", "sessions", "events"] },
      }),
      principal,
      env,
      "site-1",
    );
    expect(fallSummaryRes.status).toBe(200);
    const fallSummary = await readReport(fallSummaryRes);
    expect(fallSummary.meta.reference.range).toMatchObject(expectedFallRef);

    const fallHourlyRes = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "America/New_York",
        current: { timeRange: nyFallDay, filter: null },
        reference: { timeRange: { kind: "previous_period" }, filter: null },
        select: {
          metrics: ["views", "sessions", "events"],
          trend: { interval: "hour", metrics: ["views"] },
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect(fallHourlyRes.status).toBe(200);
    const fallHourly = await readReport(fallHourlyRes);
    expect(fallHourly.meta.reference.range).toEqual(
      fallSummary.meta.reference.range,
    );
    expect(fallHourly.data.current.metrics).toEqual(
      fallSummary.data.current.metrics,
    );
    expect(fallHourly.data.reference.metrics).toEqual(
      fallSummary.data.reference.metrics,
    );

    // Daily trend on equal-length 25h fall-back spans 2 local days (Oct 30 23:00..Nov 1 00:00) vs 1 -> 422
    const fallDailyRes = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "America/New_York",
        current: { timeRange: nyFallDay, filter: null },
        reference: { timeRange: { kind: "previous_period" }, filter: null },
        select: {
          metrics: ["views"],
          trend: { interval: "day", metrics: ["views"] },
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect(fallDailyRes.status).toBe(422);
    expect((await json(fallDailyRes)).error?.code).toBe(
      "comparison_alignment_mismatch",
    );
  });

  it("preserves explicit reference ranges, totals, and bucket alignment for UTC unequal months and DST 23h vs 24h days", async () => {
    configureRangeSensitiveProviders();
    const readReport = async (response: Response) =>
      (await response.json()) as {
        data: {
          current: { metrics: Record<string, number> };
          reference: { metrics: Record<string, number> };
        };
        meta: {
          current: { range: { from: string; to: string } };
          reference: { range: { from: string; to: string } };
        };
      };

    const marchUtc = {
      kind: "absolute" as const,
      from: "2026-03-01T00:00:00.000Z",
      to: "2026-04-01T00:00:00.000Z",
    };
    const febUtc = {
      kind: "absolute" as const,
      from: "2026-02-01T00:00:00.000Z",
      to: "2026-03-01T00:00:00.000Z",
    };

    // Explicit March vs February: daily trend rejected with 422 (31 vs 28 buckets)
    const explicitUnequalDaily = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "UTC",
        current: { timeRange: marchUtc, filter: null },
        reference: { timeRange: febUtc, filter: null },
        select: {
          metrics: ["views"],
          trend: { interval: "day", metrics: ["views"] },
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect(explicitUnequalDaily.status).toBe(422);
    expect((await json(explicitUnequalDaily)).error?.code).toBe(
      "comparison_alignment_mismatch",
    );

    // Explicit March vs February: summary-only and monthly trend succeed with identical ranges and totals
    const explicitUnequalSummaryRes = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "UTC",
        current: { timeRange: marchUtc, filter: null },
        reference: { timeRange: febUtc, filter: null },
        select: { metrics: ["views", "sessions", "events"] },
      }),
      principal,
      env,
      "site-1",
    );
    expect(explicitUnequalSummaryRes.status).toBe(200);
    const explicitUnequalSummary = await readReport(explicitUnequalSummaryRes);
    expect(explicitUnequalSummary.meta.reference.range).toMatchObject({
      from: febUtc.from,
      to: febUtc.to,
    });

    const explicitUnequalMonthlyRes = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "UTC",
        current: { timeRange: marchUtc, filter: null },
        reference: { timeRange: febUtc, filter: null },
        select: {
          metrics: ["views", "sessions", "events"],
          trend: { interval: "month", metrics: ["views"] },
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect(explicitUnequalMonthlyRes.status).toBe(200);
    const explicitUnequalMonthly = await readReport(explicitUnequalMonthlyRes);
    expect(explicitUnequalMonthly.meta.reference.range).toEqual(
      explicitUnequalSummary.meta.reference.range,
    );
    expect(explicitUnequalMonthly.data.current.metrics).toEqual(
      explicitUnequalSummary.data.current.metrics,
    );
    expect(explicitUnequalMonthly.data.reference.metrics).toEqual(
      explicitUnequalSummary.data.reference.metrics,
    );

    // Explicit 23-hour spring-forward day vs 24-hour preceding day
    const nySpringDay = {
      kind: "absolute" as const,
      from: "2026-03-08T05:00:00.000Z",
      to: "2026-03-09T04:00:00.000Z",
    };
    const nyPriorDay = {
      kind: "absolute" as const,
      from: "2026-03-07T05:00:00.000Z",
      to: "2026-03-08T05:00:00.000Z",
    };

    // Hourly trend rejected with 422 (23 vs 24 hourly buckets)
    const explicitDstHourly = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "America/New_York",
        current: { timeRange: nySpringDay, filter: null },
        reference: { timeRange: nyPriorDay, filter: null },
        select: {
          metrics: ["views"],
          trend: { interval: "hour", metrics: ["views"] },
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect(explicitDstHourly.status).toBe(422);
    expect((await json(explicitDstHourly)).error?.code).toBe(
      "comparison_alignment_mismatch",
    );

    // Summary-only and daily trend succeed with identical ranges and totals
    const explicitDstSummaryRes = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "America/New_York",
        current: { timeRange: nySpringDay, filter: null },
        reference: { timeRange: nyPriorDay, filter: null },
        select: { metrics: ["views", "sessions", "events"] },
      }),
      principal,
      env,
      "site-1",
    );
    expect(explicitDstSummaryRes.status).toBe(200);
    const explicitDstSummary = await readReport(explicitDstSummaryRes);
    expect(explicitDstSummary.meta.reference.range).toMatchObject({
      from: nyPriorDay.from,
      to: nyPriorDay.to,
    });

    const explicitDstDailyRes = await handleSiteComparison(
      request({
        ...baseBody,
        timeZone: "America/New_York",
        current: { timeRange: nySpringDay, filter: null },
        reference: { timeRange: nyPriorDay, filter: null },
        select: {
          metrics: ["views", "sessions", "events"],
          trend: { interval: "day", metrics: ["views"] },
        },
      }),
      principal,
      env,
      "site-1",
    );
    expect(explicitDstDailyRes.status).toBe(200);
    const explicitDstDaily = await readReport(explicitDstDailyRes);
    expect(explicitDstDaily.meta.reference.range).toEqual(
      explicitDstSummary.meta.reference.range,
    );
    expect(explicitDstDaily.data.current.metrics).toEqual(
      explicitDstSummary.data.current.metrics,
    );
    expect(explicitDstDaily.data.reference.metrics).toEqual(
      explicitDstSummary.data.reference.metrics,
    );
  });
});
