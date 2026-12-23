import { describe, expect, it, vi } from "vitest";

import { validateTypedQueryFilters } from "@/lib/edge/analytics/application/query-validation";
import {
  AnalyticsProviderRegistry,
  createTypedQueryProviderRegistry,
  executeTypedApplicationOperation,
} from "@/lib/edge/analytics/application/typed-application";
import {
  analyticsFilterRegistry,
  buildCalendarBucketPlan,
  ComparisonDomainError,
  createQueryTime,
  createTimeRange,
  EMPTY_FILTER_DOCUMENT,
  exclusiveRangeToInclusive,
  executeOverview,
  executePages,
  executeReferrers,
  executeTrend,
  hasFilters,
  inclusiveRangeToExclusive,
  normalizeFilterDocument,
  normalizeReportingTimeZone,
  previousComparableRange,
  siteQueryContext,
} from "@/lib/edge/analytics/contract/index";
describe("query contract time helpers", () => {
  it("enforces half-open range boundaries", () => {
    const range = createTimeRange(100, 200);
    expect(range.startMs).toBe(100);
    expect(range.endExclusiveMs).toBe(200);
    expect(inclusiveRangeToExclusive(100, 199)).toEqual(range);
    expect(() => createTimeRange(100, 100)).toThrow();
    expect(() => createTimeRange(200, 100)).toThrow();
    expect(() => createTimeRange(100, 1.5)).toThrow(
      "Time range boundaries must be safe integer",
    );
  });

  it("builds a comparable range immediately before the current range", () => {
    expect(previousComparableRange(createTimeRange(1_000, 2_000))).toEqual({
      startMs: 0,
      endExclusiveMs: 1_000,
    });
  });

  it("creates query time only from valid captured instants", () => {
    expect(createQueryTime(100, 200, "UTC", 250)).toMatchObject({
      range: { startMs: 100, endExclusiveMs: 200 },
      reportingTimeZone: "UTC",
      capturedAtMs: 250,
    });
    expect(() => createQueryTime(100, 200, "UTC", 1.5)).toThrow(
      "Query capture time",
    );
    expect(exclusiveRangeToInclusive(createTimeRange(100, 200))).toEqual({
      startMs: 100,
      endMs: 199,
    });
    expect(() =>
      inclusiveRangeToExclusive(100, Number.MAX_SAFE_INTEGER),
    ).toThrow("Inclusive range end");
  });

  it("normalizes invalid timezones to UTC and preserves valid zones", () => {
    expect(normalizeReportingTimeZone("America/New_York")).toBe(
      "America/New_York",
    );
    expect(normalizeReportingTimeZone("not/a-zone")).toBe("UTC");
  });

  it("keeps DST calendar days half-open with a 23-hour day", () => {
    const zone = normalizeReportingTimeZone("America/New_York");
    const start = Date.UTC(2024, 2, 10, 5);
    const plan = buildCalendarBucketPlan({
      range: createTimeRange(start, Date.UTC(2024, 2, 12, 4)),
      granularity: "day",
      reportingTimeZone: zone,
    });
    expect(plan.buckets).toHaveLength(2);
    expect(plan.buckets[0].endExclusiveMs - plan.buckets[0].startMs).toBe(
      23 * 3_600_000,
    );
    expect(plan.buckets[0].endExclusiveMs).toBe(plan.buckets[1].startMs);
  });

  function boundaries(
    zone: string,
    granularity: "minute" | "hour" | "day" | "week" | "month",
    from: string,
    to: string,
  ) {
    const { buckets } = buildCalendarBucketPlan({
      range: createTimeRange(Date.parse(from), Date.parse(to)),
      reportingTimeZone: normalizeReportingTimeZone(zone),
      granularity,
    });
    return buckets.map(({ index, startMs, endExclusiveMs }) => [
      index,
      new Date(startMs).toISOString(),
      new Date(endExclusiveMs).toISOString(),
    ]);
  }

  it("keys both New York folds by their real UTC hour and starts a clipped query in the second fold", () => {
    const zone = "America/New_York";
    const end = "2026-11-01T07:00:00.000Z";
    const first = "2026-11-01T05:00:00.000Z";
    const second = "2026-11-01T06:00:00.000Z";
    expect(boundaries(zone, "hour", first, end)).toEqual([
      [0, first, second],
      [1, second, end],
    ]);
    expect(boundaries(zone, "hour", "2026-11-01T06:15:00Z", end)).toEqual([
      [0, second, end],
    ]);
    expect(
      boundaries(
        zone,
        "minute",
        "2026-11-01T05:59:30Z",
        "2026-11-01T06:01:00Z",
      ),
    ).toEqual([
      [0, "2026-11-01T05:59:00.000Z", second],
      [1, second, "2026-11-01T06:01:00.000Z"],
    ]);
  });

  it("skips the nonexistent New York spring hour without losing either real hour", () => {
    const zone = "America/New_York";
    const first = "2026-03-08T06:00:00.000Z";
    const second = "2026-03-08T07:00:00.000Z";
    const end = "2026-03-08T08:00:00.000Z";
    expect(boundaries(zone, "hour", first, end)).toEqual([
      [0, first, second], // local 01:00 UTC-05
      [1, second, end], // local 03:00 UTC-04, never a phantom 02:00
    ]);
  });

  it("splits Lord Howe's thirty-minute fold and gap at the real offset change", () => {
    const zone = "Australia/Lord_Howe";
    expect(
      boundaries(zone, "hour", "2026-04-04T14:00:00Z", "2026-04-04T16:00:00Z"),
    ).toEqual([
      [0, "2026-04-04T14:00:00.000Z", "2026-04-04T15:00:00.000Z"],
      [1, "2026-04-04T15:00:00.000Z", "2026-04-04T15:30:00.000Z"],
      [2, "2026-04-04T15:30:00.000Z", "2026-04-04T16:30:00.000Z"],
    ]);
    expect(
      boundaries(zone, "hour", "2026-04-04T15:15:00Z", "2026-04-04T15:30:00Z"),
    ).toEqual([[0, "2026-04-04T15:00:00.000Z", "2026-04-04T15:30:00.000Z"]]);
    expect(
      boundaries(zone, "hour", "2026-10-03T15:00:00Z", "2026-10-03T16:00:00Z"),
    ).toEqual([
      [0, "2026-10-03T14:30:00.000Z", "2026-10-03T15:30:00.000Z"],
      [1, "2026-10-03T15:30:00.000Z", "2026-10-03T16:00:00.000Z"],
    ]);
    expect(
      boundaries(zone, "hour", "2026-10-03T15:45:00Z", "2026-10-03T16:00:00Z"),
    ).toEqual([[0, "2026-10-03T15:30:00.000Z", "2026-10-03T16:00:00.000Z"]]);
  });

  it("keeps Nepal's quarter-hour offset and local day, week and month alignment", () => {
    expect(
      boundaries(
        "Asia/Kathmandu",
        "hour",
        "2026-11-01T00:00:00Z",
        "2026-11-01T01:00:00Z",
      ),
    ).toEqual([
      [0, "2026-10-31T23:15:00.000Z", "2026-11-01T00:15:00.000Z"],
      [1, "2026-11-01T00:15:00.000Z", "2026-11-01T01:15:00.000Z"],
    ]);
    for (const [interval, start, end] of [
      ["day", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"],
      ["week", "2026-10-26T04:00:00.000Z", "2026-11-02T05:00:00.000Z"],
      ["month", "2026-11-01T04:00:00.000Z", "2026-12-01T05:00:00.000Z"],
    ] as const) {
      expect(
        boundaries(
          "America/New_York",
          interval,
          "2026-11-01T06:00:00Z",
          "2026-11-01T07:00:00Z",
        ),
      ).toEqual([[0, start, end]]);
    }
  });

  it("reports bucket truncation and rejects invalid bucket limits", () => {
    const plan = buildCalendarBucketPlan({
      range: createTimeRange(0, 4 * 3_600_000),
      granularity: "hour",
      reportingTimeZone: normalizeReportingTimeZone("UTC"),
      maxBuckets: 2,
    });
    expect(plan).toMatchObject({
      truncated: true,
      hourAligned: true,
    });
    expect(plan.buckets).toHaveLength(2);
    expect(() =>
      buildCalendarBucketPlan({
        range: createTimeRange(0, 3_600_000),
        granularity: "hour",
        reportingTimeZone: normalizeReportingTimeZone("UTC"),
        maxBuckets: 0,
      }),
    ).toThrow("maxBuckets");
  });

  it("uses typed document filter presence", () => {
    expect(hasFilters(undefined)).toBe(false);
    expect(hasFilters(EMPTY_FILTER_DOCUMENT)).toBe(false);
    expect(
      hasFilters(
        normalizeFilterDocument(
          {
            version: 1,
            root: {
              kind: "condition",
              target: { kind: "field", field: "geo.country" },
              operator: "eq",
              value: "US",
            },
          },
          analyticsFilterRegistry,
        ),
      ),
    ).toBe(true);
  });

  it("normalizes typed documents and rejects invalid versions", () => {
    const normalized = normalizeFilterDocument(
      {
        version: 1,
        root: {
          kind: "and",
          children: [
            {
              kind: "condition",
              target: { kind: "field", field: "geo.country" },
              operator: "eq",
              value: "US",
            },
          ],
        },
      },
      analyticsFilterRegistry,
    );
    expect(normalized.root).toMatchObject({ kind: "condition", value: "us" });
    expect(() =>
      normalizeFilterDocument(
        { version: 0, root: null },
        analyticsFilterRegistry,
      ),
    ).toThrow("Expected filter document version 1");
  });

  it("denies public page and referrer detail before a reader is invoked", async () => {
    const reader = {
      readPages: async () => {
        throw new Error("reader must not be called");
      },
      readReferrers: async () => {
        throw new Error("reader must not be called");
      },
    };
    const time = {
      range: createTimeRange(100, 200),
      reportingTimeZone: normalizeReportingTimeZone("UTC"),
      capturedAtMs: 200 as never,
    };
    const context = siteQueryContext("site-1", "public-share");

    await expect(
      executePages(reader, {
        context,
        time,
        limit: 20,
        includeDetails: true,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "capability-denied", capability: "page.query" },
    });
    await expect(
      executeReferrers(reader, {
        context,
        time,
        limit: 20,
        includeFullUrl: true,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "capability-denied", capability: "referrer.url" },
    });
  });

  it("gates opaque query families before invoking their reader", async () => {
    const time = {
      range: createTimeRange(100, 200),
      reportingTimeZone: normalizeReportingTimeZone("UTC"),
      capturedAtMs: 200 as never,
    };
    const reader = vi.fn(async () => ({
      value: {
        items: [],
        pagination: { limit: 0, returned: 0, hasMore: false, nextCursor: null },
      },
    }));
    const result = await executeTypedApplicationOperation(
      "event-records",
      {
        context: siteQueryContext("site-1", "public-share"),
        time,
      },
      createTypedQueryProviderRegistry("event-records", reader),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "capability-denied", capability: "event-records" },
    });
    expect(reader).not.toHaveBeenCalled();
  });

  it("supports registered providers at the application boundary", async () => {
    const time = createQueryTime(100, 200, "UTC", 200);
    const context = siteQueryContext("site-1", "public-share");
    const input = { context, time };
    const direct = await executeTypedApplicationOperation(
      "event-types",
      input,
      createTypedQueryProviderRegistry("event-types", async () => ({
        value: {
          items: [],
          pagination: {
            limit: 0,
            returned: 0,
            hasMore: false,
            nextCursor: null,
          },
        },
        source: "rollup",
        approximateVisitors: true,
      })),
    );
    expect(direct).toMatchObject({
      ok: true,
      data: { items: [] },
      meta: { source: "rollup", approximateVisitors: true },
    });

    const registry = createTypedQueryProviderRegistry(
      "event-types",
      async () => ({
        value: {
          items: [],
          pagination: {
            limit: 0,
            returned: 0,
            hasMore: false,
            nextCursor: null,
          },
        },
      }),
    );
    await expect(
      executeTypedApplicationOperation("event-types", input, registry),
    ).resolves.toMatchObject({ ok: true, data: { items: [] } });
    await expect(
      executeTypedApplicationOperation(
        "event-types",
        input,
        new AnalyticsProviderRegistry(),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "internal", operation: "event-types" },
    });

    const composed = await executeTypedApplicationOperation(
      "overview",
      input,
      createTypedQueryProviderRegistry("overview", async () => ({
        value: {
          current: {
            views: 1,
            sessions: 0,
            visitors: 0,
            bounces: 0,
            totalDurationMs: 0,
            durationViews: 0,
          },
        },
        source: "mock" as const,
        approximateVisitors: false,
      })),
    );
    expect(composed).toMatchObject({
      ok: true,
      data: { current: { views: 1 } },
    });
    await expect(
      executeTypedApplicationOperation(
        "comparison",
        input as never,
        createTypedQueryProviderRegistry("comparison", async () => {
          throw new ComparisonDomainError({
            kind: "capability-denied",
            capability: "comparison",
          });
        }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "capability-denied", capability: "comparison" },
    });
    await expect(
      executeTypedApplicationOperation(
        "overview",
        {
          ...input,
          filters: {
            version: 1,
            root: {
              kind: "condition",
              target: { kind: "field", field: "forbidden.field" as never },
              operator: "eq",
              value: "x",
            },
          },
        },
        createTypedQueryProviderRegistry("overview", async () => ({
          value: {
            current: {
              views: 1,
              sessions: 0,
              visitors: 0,
              bounces: 0,
              totalDurationMs: 0,
              durationViews: 0,
            },
          },
        })),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "invalid-input" },
    });
    const privateContext = siteQueryContext("site-1", "private-dashboard");
    const oneClause = {
      version: 1 as const,
      root: {
        kind: "condition" as const,
        target: {
          kind: "field" as const,
          field: "page.path" as never,
        },
        operator: "eq" as const,
        value: "/",
      },
    };
    expect(
      validateTypedQueryFilters(
        {
          ...privateContext,
          policy: {
            ...privateContext.policy,
            limits: { maxFilterClauses: 0 },
          },
        },
        oneClause,
      ),
    ).toMatchObject({
      kind: "invalid-input",
      issues: [{ code: "too_many_filter_clauses" }],
    });
    await expect(
      executeTypedApplicationOperation(
        "overview",
        {
          context: {
            ...privateContext,
            policy: {
              ...privateContext.policy,
              limits: { maxFilterClauses: 0 },
            },
          },
          time,
          filters: oneClause,
        },
        createTypedQueryProviderRegistry("overview", async () => ({
          value: {
            current: {
              views: 1,
              sessions: 0,
              visitors: 0,
              bounces: 0,
              totalDurationMs: 0,
              durationViews: 0,
            },
          },
        })),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "invalid-input" },
    });
    await expect(
      executeTypedApplicationOperation(
        "overview",
        input,
        createTypedQueryProviderRegistry("overview", async () => {
          throw new Error("provider failure");
        }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "internal", operation: "overview" },
    });
  });

  it("validates typed filters and maps reader failures to domain errors", async () => {
    const time = createQueryTime(100, 200, "UTC", 200);
    const context = siteQueryContext("site-1", "private-dashboard");
    const tooMany = await executeTypedApplicationOperation(
      "event-records",
      {
        context: {
          ...context,
          policy: {
            ...context.policy,
            limits: { ...context.policy.limits, maxFilterClauses: 1 },
          },
        },
        time,
        filters: { version: 1, root: { kind: "invalid" } } as never,
      },
      createTypedQueryProviderRegistry(
        "event-records",
        vi.fn(async () => ({
          value: {
            items: [],
            pagination: {
              limit: 0,
              returned: 0,
              hasMore: false,
              nextCursor: null,
            },
          },
        })),
      ),
    );
    expect(tooMany).toMatchObject({
      ok: false,
      error: {
        kind: "invalid-input",
        issues: [{ code: "invalid_or_unauthorized_filter" }],
      },
    });

    const twoConditions = normalizeFilterDocument(
      {
        version: 1,
        root: {
          kind: "and",
          children: [
            {
              kind: "condition",
              target: { kind: "field", field: "geo.country" },
              operator: "eq",
              value: "US",
            },
            {
              kind: "condition",
              target: { kind: "field", field: "page.path" },
              operator: "eq",
              value: "/docs",
            },
          ],
        },
      },
      analyticsFilterRegistry,
    );
    const limited = await executeTypedApplicationOperation(
      "event-records",
      {
        context: {
          ...context,
          policy: {
            ...context.policy,
            limits: { ...context.policy.limits, maxFilterClauses: 1 },
          },
        },
        time,
        filters: twoConditions,
      },
      createTypedQueryProviderRegistry(
        "event-records",
        vi.fn(async () => ({
          value: {
            items: [],
            pagination: {
              limit: 0,
              returned: 0,
              hasMore: false,
              nextCursor: null,
            },
          },
        })),
      ),
    );
    expect(limited).toMatchObject({
      ok: false,
      error: {
        kind: "invalid-input",
        issues: [{ code: "too_many_filter_clauses" }],
      },
    });

    await expect(
      executeTypedApplicationOperation(
        "event-records",
        { context, time },
        createTypedQueryProviderRegistry("event-records", async () => {
          throw new Error("D1 unavailable");
        }),
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "internal", operation: "event-records" },
    });
  });

  it("combines overview sources and embeds typed trend detail", async () => {
    const time = createQueryTime(100, 200, "UTC", 200);
    const previousTime = createQueryTime(0, 100, "UTC", 200);
    const reader = {
      readOverview: vi
        .fn()
        .mockResolvedValueOnce({
          value: {
            views: 4,
            sessions: 3,
            visitors: 2,
            bounces: 1,
            totalDurationMs: 40,
            durationViews: 2,
          },
          source: "raw",
          approximateVisitors: false,
        })
        .mockResolvedValueOnce({
          value: {
            views: 2,
            sessions: 2,
            visitors: 1,
            bounces: 1,
            totalDurationMs: 10,
            durationViews: 1,
          },
          source: "rollup",
          approximateVisitors: true,
        }),
      readTrend: vi.fn().mockResolvedValue({
        value: [
          {
            bucket: 0,
            timestampMs: 100,
            views: 4,
            sessions: 3,
            visitors: 2,
            bounces: 1,
            totalDurationMs: 40,
            durationViews: 2,
          },
        ],
        source: "raw",
        approximateVisitors: false,
      }),
    };
    const result = await executeOverview(reader, {
      context: siteQueryContext("site-1", "private-dashboard"),
      time,
      previousTime,
      detailInterval: "hour",
    });
    expect(result).toMatchObject({
      ok: true,
      data: { previous: { views: 2 }, detail: { interval: "hour" } },
      meta: { source: "mixed", approximateVisitors: true },
    });
    expect(reader.readTrend).toHaveBeenCalledOnce();
  });

  it("returns successful typed trend, pages, and referrer results", async () => {
    const time = createQueryTime(100, 200, "UTC", 200);
    const context = siteQueryContext("site-1", "private-dashboard");
    const reader = {
      readOverview: vi.fn(),
      readTrend: vi.fn().mockResolvedValue({
        value: [],
        source: "rollup",
        approximateVisitors: true,
      }),
      readPages: vi.fn().mockResolvedValue({
        value: {
          items: [
            {
              pathname: "/docs",
              query: "",
              hash: "",
              views: 3,
              sessions: 2,
            },
          ],
          pagination: {
            limit: 20,
            returned: 1,
            hasMore: false,
            nextCursor: null,
          },
        },
        source: "raw",
      }),
      readReferrers: vi.fn().mockResolvedValue({
        value: {
          items: [
            { referrer: "example.com", views: 3, sessions: 2, visitors: 2 },
          ],
          pagination: {
            limit: 20,
            returned: 1,
            hasMore: false,
            nextCursor: null,
          },
        },
        source: "raw",
      }),
    };
    await expect(
      executeTrend(reader, { context, time, interval: "hour" }),
    ).resolves.toMatchObject({
      ok: true,
      data: { interval: "hour", points: [] },
      meta: { source: "rollup", approximateVisitors: true },
    });
    await expect(
      executePages(reader, {
        context,
        time,
        limit: 20,
        includeDetails: true,
      }),
    ).resolves.toMatchObject({
      ok: true,
      data: { items: [{ pathname: "/docs" }] },
    });
    await expect(
      executeReferrers(reader, {
        context,
        time,
        limit: 20,
        includeFullUrl: true,
      }),
    ).resolves.toMatchObject({
      ok: true,
      data: { items: [{ referrer: "example.com" }] },
    });
  });
});
