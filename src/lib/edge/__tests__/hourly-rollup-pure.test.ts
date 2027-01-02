import { describe, expect, it, vi } from "vitest";

import {
  analyticsFilterRegistry,
  EMPTY_FILTER_DOCUMENT,
  hasFilters,
  normalizeFilterDocument,
} from "@/lib/edge/analytics/contract";
import {
  hasFilterDocument,
  queryOverviewAndTrendForSitesFromHourlyRollupsPartial,
  queryOverviewForSitesFromHourlyRollups,
  queryOverviewForSitesFromHourlyRollupsPartial,
  queryTrendForSitesFromHourlyRollups,
  queryTrendForSitesFromHourlyRollupsPartial,
} from "@/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries";
import type { Env } from "@/lib/edge/types";
import {
  openPackedRealtimeDistinct,
  openRealtimeBloomDistinct,
} from "@/lib/realtime/types";
function makeDbMock(firstResult: unknown = null, allResults: unknown[] = []) {
  return {
    prepare: vi.fn().mockReturnThis(),
    bind: vi.fn().mockReturnThis(),
    first: vi.fn().mockResolvedValue(firstResult),
    all: vi.fn().mockResolvedValue({ results: allResults }),
    run: vi.fn(),
    batch: vi.fn(),
  };
}
function document(field: string, value: string) {
  return normalizeFilterDocument(
    {
      version: 1,
      root: {
        kind: "condition",
        target: { kind: "field", field },
        operator: "eq",
        value,
      },
    },
    analyticsFilterRegistry,
  );
}
describe("hasFilters", () => {
  it("returns false for empty filters", () => {
    expect(hasFilters(EMPTY_FILTER_DOCUMENT)).toBe(false);
  });

  it("returns true for effective typed filters", () => {
    expect(hasFilters(document("geo.country", "US"))).toBe(true);
    expect(hasFilters(document("page.path", "/home"))).toBe(true);
    expect(hasFilters(document("client.deviceType", "desktop"))).toBe(true);
  });
});
describe("hasFilterDocument", () => {
  it("does not treat the document version as an active filter", () => {
    expect(hasFilterDocument(EMPTY_FILTER_DOCUMENT)).toBe(false);
    expect(hasFilterDocument(document("geo.country", "US"))).toBe(true);
  });
});
describe("queryOverviewForSitesFromHourlyRollups", () => {
  it("returns empty Map for empty siteIds", async () => {
    const env = { DB: makeDbMock() } as unknown as Env;
    const result = await queryOverviewForSitesFromHourlyRollups(env, [], {
      startMs: 1000,
      endExclusiveMs: 2000,
      nowMs: 3000,
      timeZone: "UTC",
    });
    expect(result).toEqual(new Map());
  });

  it("returns null when aggregation states are incomplete", async () => {
    const db = makeDbMock();
    // First call: queryAggregationStates - returns empty (no state for site)
    db.all.mockResolvedValueOnce({ results: [] });
    const env = { DB: db } as unknown as Env;

    const result = await queryOverviewForSitesFromHourlyRollups(
      env,
      ["site-1"],
      { startMs: 1000, endExclusiveMs: 2000, nowMs: 3000, timeZone: "UTC" },
    );
    expect(result).toBeNull();
  });

  it("splits rollup reads before D1 reaches 100 bindings", async () => {
    const db = makeDbMock();
    const siteIds = Array.from({ length: 99 }, (_, index) => `site-${index}`);
    db.all
      .mockResolvedValueOnce({
        results: siteIds.map((siteId) => ({
          siteId,
          aggregatedUntilHour: 1,
        })),
      })
      .mockResolvedValueOnce({ results: [] })
      .mockResolvedValueOnce({ results: [] });
    const env = { DB: db } as unknown as Env;

    const result = await queryOverviewForSitesFromHourlyRollups(env, siteIds, {
      startMs: 60 * 60 * 1000,
      endExclusiveMs: 2 * 60 * 60 * 1000,
      nowMs: 3 * 60 * 60 * 1000,
      timeZone: "UTC",
    });

    expect(result).toHaveLength(99);
    expect(db.bind.mock.calls.map((call) => call.length)).toEqual([99, 100, 3]);
  });

  it("returns null when splitRollupWindow returns null (window before rollup range)", async () => {
    const db = makeDbMock();
    // Aggregation state: site aggregated until hour 10
    db.all.mockResolvedValueOnce({
      results: [{ siteId: "site-1", aggregatedUntilHour: 10 }],
    });
    const env = { DB: db } as unknown as Env;

    // Window [100, 200) is way before hour 10 (which is 10*3600000=36000000).
    const result = await queryOverviewForSitesFromHourlyRollups(
      env,
      ["site-1"],
      { startMs: 100, endExclusiveMs: 200, nowMs: 3000, timeZone: "UTC" },
    );
    expect(result).toBeNull();
  });
});
describe("queryTrendForSitesFromHourlyRollups", () => {
  it("returns empty array for empty siteIds", async () => {
    const env = { DB: makeDbMock() } as unknown as Env;
    const result = await queryTrendForSitesFromHourlyRollups(
      env,
      [],
      { startMs: 1000, endExclusiveMs: 2000, nowMs: 3000, timeZone: "UTC" },
      "day",
    );
    expect(result).toEqual([]);
  });

  it("returns null when aggregation states are incomplete", async () => {
    const db = makeDbMock();
    db.all.mockResolvedValueOnce({ results: [] });
    const env = { DB: db } as unknown as Env;

    const result = await queryTrendForSitesFromHourlyRollups(
      env,
      ["site-1"],
      { startMs: 1000, endExclusiveMs: 2000, nowMs: 3000, timeZone: "UTC" },
      "day",
    );
    expect(result).toBeNull();
  });

  it("returns null when splitRollupWindow returns null", async () => {
    const db = makeDbMock();
    db.all.mockResolvedValueOnce({
      results: [{ siteId: "site-1", aggregatedUntilHour: 10 }],
    });
    const env = { DB: db } as unknown as Env;

    const result = await queryTrendForSitesFromHourlyRollups(
      env,
      ["site-1"],
      { startMs: 100, endExclusiveMs: 200, nowMs: 3000, timeZone: "UTC" },
      "hour",
    );
    expect(result).toBeNull();
  });

  it("keeps wide-window rollup rows within their matching time bucket", async () => {
    const db = makeDbMock();
    db.all
      .mockResolvedValueOnce({
        results: [{ siteId: "site-1", aggregatedUntilHour: 2 }],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-1",
            hourBucket: -1,
            views: 99,
            durationMsSum: 0,
            durationMsCount: 0,
            visitors: 0,
            sessions: 0,
            bounces: 0,
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
          {
            siteId: "site-1",
            hourBucket: 1,
            views: 1,
            durationMsSum: 100,
            durationMsCount: 1,
            visitors: 1,
            sessions: 1,
            bounces: 1,
            visitorSetJson: '["visitor-1"]',
            sessionCountsJson: '[["session-1",1]]',
          },
          {
            siteId: "site-1",
            hourBucket: 3,
            views: 99,
            durationMsSum: 0,
            durationMsCount: 0,
            visitors: 0,
            sessions: 0,
            bounces: 0,
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
        ],
      });
    const env = { DB: db } as unknown as Env;

    await expect(
      queryTrendForSitesFromHourlyRollups(
        env,
        ["site-1"],
        {
          startMs: 0,
          endExclusiveMs: 3 * 60 * 60 * 1000,
          nowMs: 4 * 60 * 60 * 1000,
          timeZone: "UTC",
        },
        "hour",
      ),
    ).resolves.toEqual([
      {
        siteId: "site-1",
        bucket: 1,
        timestampMs: 60 * 60 * 1000,
        views: 1,
        visitors: 1,
        sessions: 1,
        bounces: 1,
        totalDuration: 100,
        durationViews: 1,
      },
    ]);
  });
});
describe("queryOverviewAndTrendForSitesFromHourlyRollupsPartial", () => {
  const baselineHour = 3_600_000;
  const baselineWindow = {
    startMs: baselineHour,
    endExclusiveMs: 3 * baselineHour,
    nowMs: 3 * baselineHour,
    timeZone: "UTC",
  };
  const baselineTail = baselineWindow.endExclusiveMs - 30 * 60_000;
  const baselineFixture = (tailRows: Record<string, unknown>[]) => {
    const db = makeDbMock();
    db.all
      .mockResolvedValueOnce({
        results: [{ siteId: "site-1", aggregatedUntilHour: 1 }],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-1",
            hourBucket: 1,
            views: 3,
            durationMsSum: 0,
            durationMsCount: 0,
            visitorSetJson: '["u"]',
            sessionCountsJson: '[["s",3]]',
          },
        ],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-1",
            startedAt: 2 * baselineHour,
            visitorId: "u",
            sessionId: "s",
            durationMs: null,
          },
          ...tailRows,
        ],
      });
    return db;
  };
  const tailRow = (visitId: string, startedAt: number) => ({
    siteId: "site-1",
    visitId,
    startedAt,
    visitorId: "u",
    sessionId: "s",
    durationMs: null,
  });

  it("captures full low-cardinality distributions only when all counted visits are in existing raw reads", async () => {
    const db = makeDbMock();
    db.all
      .mockResolvedValueOnce({
        results: [{ siteId: "site-1", aggregatedUntilHour: 1 }],
      })
      .mockResolvedValueOnce({ results: [] })
      .mockResolvedValueOnce({
        results: [
          {
            ...tailRow("older", 2 * baselineHour),
            country: " JP ",
            deviceType: "desktop",
          },
          {
            ...tailRow("a", baselineTail),
            country: "JP",
            deviceType: "mobile",
          },
          {
            ...tailRow("b", baselineTail + 1),
            country: "",
            deviceType: "mobile",
          },
        ],
      });
    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      { DB: db } as unknown as Env,
      ["site-1"],
      baselineWindow,
      "hour",
      undefined,
      { viewsBaselineTailFromMs: baselineTail, includeViewsTrend: true },
    );
    expect(result.overview.get("site-1")?.views).toBe(3);
    expect(result.viewsBaseline?.dimensions).toEqual({
      country: [
        ["JP", 2],
        ["", 1],
      ],
      deviceType: [
        ["desktop", 1],
        ["mobile", 2],
      ],
    });
    expect(db.all).toHaveBeenCalledTimes(3);
    const rolled = baselineFixture([
      { ...tailRow("a", baselineTail), country: "JP", deviceType: "mobile" },
    ]);
    const partial = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      { DB: rolled } as unknown as Env,
      ["site-1"],
      baselineWindow,
      "hour",
      undefined,
      { viewsBaselineTailFromMs: baselineTail, includeViewsTrend: true },
    );
    expect(partial.viewsBaseline).toBeDefined();
    expect(partial.viewsBaseline?.dimensions).toBeUndefined();
    expect(rolled.all).toHaveBeenCalledTimes(3);
  });
  it("captures calendar bucket views from the same overview and trend query only on opt-in", async () => {
    const rows = [
      tailRow("a", baselineTail),
      tailRow("b", baselineWindow.endExclusiveMs - 1),
    ];
    const standard = baselineFixture(rows),
      candidate = baselineFixture(rows);
    const args = [
      ["site-1"] as string[],
      baselineWindow,
      "hour",
      undefined,
    ] as const;
    const ordinary =
      await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
        { DB: standard } as unknown as Env,
        ...args,
        { viewsBaselineTailFromMs: baselineTail },
      );
    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      { DB: candidate } as unknown as Env,
      ...args,
      { viewsBaselineTailFromMs: baselineTail, includeViewsTrend: true },
    );
    expect(result.overview).toEqual(ordinary.overview);
    expect(result.trend).toEqual(ordinary.trend);
    expect(ordinary.viewsBaseline?.trend).toBeUndefined();
    expect(ordinary.viewsBaseline?.trendCalendar).toBeUndefined();
    expect(ordinary.viewsBaseline?.identityTrend).toBeUndefined();
    expect(result.viewsBaseline?.trendCalendar).toEqual({
      interval: "hour",
      timeZone: "UTC",
    });
    expect(result.viewsBaseline?.trend).toEqual([
      [baselineHour, 2 * baselineHour, 3],
      [2 * baselineHour, 3 * baselineHour, 3],
    ]);
    expect(result.viewsBaseline?.identityTrend).toEqual({
      visitorIndicesByBucket: [[0], [0]],
      firstBucketBySession: [0],
    });
    expect(candidate.all).toHaveBeenCalledTimes(3);
    expect(standard.all).toHaveBeenCalledTimes(3);
  });

  it("preserves exact UTF-8 byte limits and optional-field precedence at each baseline boundary", async () => {
    const cap = 512 * 1024;
    const bytes = (value: unknown) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength;
    const marker = '中文😀"\\\n\ud800';
    const run = async (visitId: string) => {
      const db = makeDbMock();
      db.all
        .mockResolvedValueOnce({
          results: [{ siteId: "site-1", aggregatedUntilHour: 1 }],
        })
        .mockResolvedValueOnce({ results: [] })
        .mockResolvedValueOnce({
          results: [
            {
              ...tailRow(visitId, baselineTail),
              visitorId: marker,
              sessionId: "session-" + marker,
              country: "日本",
              deviceType: "desktop",
            },
          ],
        });
      const result =
        await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
          { DB: db } as unknown as Env,
          ["site-1"],
          baselineWindow,
          "hour",
          undefined,
          { viewsBaselineTailFromMs: baselineTail, includeViewsTrend: true },
        );
      expect(db.all).toHaveBeenCalledTimes(3);
      expect(result.overview.get("site-1")?.views).toBe(1);
      return result.viewsBaseline;
    };
    const all = await run(marker);
    expect(all?.trend).toBeDefined();
    expect(all?.distinct?.singlePageSessionIndices).toEqual([0]);
    expect(all?.identityTrend).toBeDefined();
    expect(all?.bounceTrend).toEqual({ counts: [0, 1] });
    expect(all?.dimensions).toBeDefined();
    const {
      trend,
      trendCalendar,
      distinct,
      identityTrend,
      bounceTrend,
      dimensions,
      ...core
    } = all!;
    const { singlePageSessionIndices, ...membership } = distinct!;
    const fragments = [
      (value: typeof core) => ({ ...value, trend, trendCalendar }),
      (value: typeof core) => ({ ...value, distinct: membership }),
      (value: typeof core) => ({ ...value, distinct }),
      (value: typeof core) => ({ ...value, identityTrend }),
      (value: typeof core) => ({ ...value, bounceTrend }),
      (value: typeof core) => ({ ...value, dimensions }),
    ];
    let cumulative: typeof core = core;
    const boundaries = [bytes(core)];
    for (const append of fragments) {
      cumulative = append(cumulative);
      boundaries.push(bytes(cumulative));
    }
    for (const boundary of boundaries)
      for (const offset of [0, 1]) {
        const visitId = marker + "x".repeat(cap - boundary + offset);
        let expected: NonNullable<typeof all> = {
          ...core,
          persistedTail: [[visitId, baselineTail]],
        };
        const coreFits = bytes(expected) <= cap;
        if (coreFits) {
          for (let i = 0; i < fragments.length; i++) {
            if ((i === 2 || i === 3) && !expected.distinct) continue;
            if (i === 3 && !expected.trend) continue;
            if (
              i === 4 &&
              (!expected.identityTrend ||
                !expected.distinct?.singlePageSessionIndices)
            )
              continue;
            const candidate: NonNullable<typeof all> = fragments[i](expected);
            if (bytes(candidate) <= cap) expected = candidate;
          }
        }
        const actual = await run(visitId);
        expect(actual).toEqual(coreFits ? expected : undefined);
        if (actual) expect(bytes(actual)).toBeLessThanOrEqual(cap);
      }
  });
  it("omits identity trend when cross-bucket references exceed the budget despite a valid whole-window dictionary", async () => {
    const ids = Array.from({ length: 5001 }, (_, i) => "v" + i);
    const db = makeDbMock();
    db.all
      .mockResolvedValueOnce({
        results: [{ siteId: "site-1", aggregatedUntilHour: 1 }],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-1",
            hourBucket: 1,
            views: 5001,
            durationMsSum: 0,
            durationMsCount: 0,
            visitorSetJson: JSON.stringify(ids),
            sessionCountsJson: "[]",
          },
        ],
      })
      .mockResolvedValueOnce({
        results: ids.map((visitorId, i) => ({
          ...tailRow("v" + i, 2 * baselineHour + i),
          visitorId,
          sessionId: "",
        })),
      });
    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      { DB: db } as unknown as Env,
      ["site-1"],
      baselineWindow,
      "hour",
      undefined,
      { viewsBaselineTailFromMs: baselineTail, includeViewsTrend: true },
    );
    expect(result.viewsBaseline?.activeIdentityTrend?.counts).toEqual([
      [5001, 0],
      [5001, 0],
    ]);
    expect(result.viewsBaseline?.activeIdentityTrend?.active).toHaveLength(1);
    expect(result.viewsBaseline?.activeIdentityTrend?.active[0][0]).toBe(1);
    expect(
      result.viewsBaseline?.activeIdentityTrend?.active[0][1].visitors.count,
    ).toBe(5001);
    expect(result.viewsBaseline?.distinct?.visitorIds).toHaveLength(5001);
    expect(result.viewsBaseline?.trend).toBeDefined();
    expect(result.viewsBaseline?.identityTrend).toBeUndefined();
    expect(result.viewsBaseline?.bounceTrend).toEqual({
      counts: [0, 0],
      recentSingletons: [],
    });
    expect(db.all).toHaveBeenCalledTimes(3);
  });
  it("captures only recent singleton bucket attribution on the bounded trend fallback", async () => {
    const ids = Array.from({ length: 5001 }, (_, i) => "v" + i);
    const db = makeDbMock();
    db.all
      .mockResolvedValueOnce({
        results: [{ siteId: "site-1", aggregatedUntilHour: 1 }],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-1",
            hourBucket: 1,
            views: 5001,
            durationMsSum: 0,
            durationMsCount: 0,
            visitorSetJson: JSON.stringify(ids),
            sessionCountsJson: '[["historic",1]]',
          },
        ],
      })
      .mockResolvedValueOnce({
        results: ids.map((visitorId, i) => ({
          ...tailRow("raw" + i, 2 * baselineHour + i),
          visitorId,
          sessionId: i === 0 ? "recent" : "",
          lastActivityAt: 2 * baselineHour + i,
        })),
      });
    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      { DB: db } as unknown as Env,
      ["site-1"],
      baselineWindow,
      "hour",
      undefined,
      { viewsBaselineTailFromMs: baselineTail, includeViewsTrend: true },
    );
    expect(result.viewsBaseline?.activeIdentityTrend).toBeDefined();
    const bounce = result.viewsBaseline?.bounceTrend;
    expect(bounce?.counts).toEqual([1, 1]);
    expect(
      bounce?.recentSingletons?.some(
        ([i, m]) =>
          i === 1 && openRealtimeBloomDistinct(m, 5001)?.hasVisitor("recent"),
      ),
    ).toBe(true);
    expect(db.all).toHaveBeenCalledTimes(3);
  });
  it("packs more than 10000 exact historical identities using the same D1 reads and 512KiB envelope", async () => {
    const visitorIds = Array.from(
      { length: 7000 },
      (_, i) => "00000000-0000-4000-8000-" + i.toString(16).padStart(12, "0"),
    );
    const sessionIds = Array.from({ length: 7000 }, (_, i) =>
      i.toString(16).padStart(64, "0"),
    );
    const db = makeDbMock();
    db.all
      .mockResolvedValueOnce({
        results: [{ siteId: "site-1", aggregatedUntilHour: 1 }],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-1",
            hourBucket: 1,
            views: 7000,
            durationMsSum: 0,
            durationMsCount: 0,
            visitorSetJson: JSON.stringify(visitorIds),
            sessionCountsJson: JSON.stringify(sessionIds.map((id) => [id, 1])),
          },
        ],
      })
      .mockResolvedValueOnce({ results: [] });
    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      { DB: db } as unknown as Env,
      ["site-1"],
      baselineWindow,
      "hour",
      undefined,
      { viewsBaselineTailFromMs: baselineTail, includeViewsTrend: true },
    );
    const baseline = result.viewsBaseline!;
    expect(baseline.distinct).toBeUndefined();
    expect(baseline.packedDistinct).toBeDefined();
    expect(baseline.trend).toBeDefined();
    expect(
      new TextEncoder().encode(JSON.stringify(baseline)).byteLength,
    ).toBeLessThanOrEqual(512 * 1024);
    const cold = openPackedRealtimeDistinct(baseline.packedDistinct!, 7000)!;
    expect(cold).toMatchObject({
      visitorCount: 7000,
      sessionCount: 7000,
      bounces: 7000,
    });
    expect(cold.hasVisitor(visitorIds[6999])).toBe(true);
    expect(cold.observeSession(sessionIds[0])).toBe(true);
    expect(db.all).toHaveBeenCalledTimes(3);
  });
  it("omits oversized distinct membership independently of views and trend", async () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({
      ...tailRow("ignored-" + i, 2 * baselineHour + 1 + i),
      visitorId: "visitor-" + i,
      sessionId: "session-" + i,
    }));
    const db = baselineFixture(rows);
    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      { DB: db } as unknown as Env,
      ["site-1"],
      baselineWindow,
      "hour",
      undefined,
      { viewsBaselineTailFromMs: baselineTail, includeViewsTrend: true },
    );
    expect(result.viewsBaseline?.distinct).toBeUndefined();
    expect(result.viewsBaseline?.persistedTail).toEqual([]);
    expect(result.viewsBaseline?.trend).toBeDefined();
    expect(result.overview.get("site-1")?.visitors).toBe(5001);
    expect(db.all).toHaveBeenCalledTimes(3);
  });
  it("uses Bloom membership for larger exact historical counts without extra D1 reads", async () => {
    const n = 40000;
    const visitorIds = Array.from({ length: n }, (_, i) => "visitor-" + i);
    const sessions = Array.from({ length: n }, (_, i) => [
      "session-" + i,
      i % 2 ? 2 : 1,
    ]);
    const db = makeDbMock();
    db.all
      .mockResolvedValueOnce({
        results: [{ siteId: "site-1", aggregatedUntilHour: 1 }],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-1",
            hourBucket: 1,
            views: n * 1.5,
            durationMsSum: 0,
            durationMsCount: 0,
            visitorSetJson: JSON.stringify(visitorIds),
            sessionCountsJson: JSON.stringify(sessions),
          },
        ],
      })
      .mockResolvedValueOnce({ results: [] });
    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      { DB: db } as unknown as Env,
      ["site-1"],
      baselineWindow,
      "hour",
      undefined,
      { viewsBaselineTailFromMs: baselineTail, includeViewsTrend: true },
    );
    const baseline = result.viewsBaseline!;
    expect(baseline.distinct).toBeUndefined();
    expect(baseline.packedDistinct).toBeUndefined();
    const cold = openRealtimeBloomDistinct(baseline.bloomDistinct!, n * 1.5)!;
    expect(cold).toMatchObject({
      visitorCount: n,
      sessionCount: n,
      bounces: n / 2,
      approximate: true,
    });
    expect(cold.hasVisitor(visitorIds[39999])).toBe(true);
    expect(cold.classifySession("session-39999")).toBe("multi");
    expect(
      new TextEncoder().encode(JSON.stringify(baseline)).length,
    ).toBeLessThanOrEqual(512 * 1024);
    expect(db.all).toHaveBeenCalledTimes(3);
  });
  it("keeps whole-report counts but only recent visitor and active session identities", async () => {
    const h = baselineHour,
      n = 20000;
    const window = {
      startMs: h,
      endExclusiveMs: 721 * h,
      nowMs: 721 * h,
      timeZone: "UTC",
    };
    const oldV = Array.from({ length: n }, (_, i) => "old-v-" + i);
    const oldS = Array.from({ length: n }, (_, i) => ["old-s-" + i, 1]);
    const db = makeDbMock();
    db.all
      .mockResolvedValueOnce({
        results: [{ siteId: "site-1", aggregatedUntilHour: 708 }],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-1",
            hourBucket: 1,
            views: n,
            durationMsSum: 0,
            durationMsCount: 0,
            visitorSetJson: JSON.stringify(oldV),
            sessionCountsJson: JSON.stringify(oldS),
          },
          {
            siteId: "site-1",
            hourBucket: 700,
            views: 1,
            durationMsSum: 0,
            durationMsCount: 0,
            visitorSetJson: '["recent-v"]',
            sessionCountsJson: '[["expired-s",1]]',
          },
        ],
      })
      .mockResolvedValueOnce({
        results: [
          {
            ...tailRow("long-visit", 710 * h),
            visitorId: "old-v-0",
            sessionId: "old-s-0",
            lastActivityAt: 720.75 * h,
          },
          {
            ...tailRow("new-visit", 720.25 * h),
            visitorId: "new-v",
            sessionId: "new-s",
            lastActivityAt: 720.25 * h,
          },
        ],
      });
    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      { DB: db, SESSION_WINDOW_MINUTES: "30" } as unknown as Env,
      ["site-1"],
      window,
      null,
      undefined,
      { viewsBaselineTailFromMs: 720.5 * h },
    );
    const packed = result.viewsBaseline?.bloomDistinct;
    expect(packed).toBeDefined();
    if (!packed) throw new Error("Missing distinct baseline");
    expect(packed.totals).toEqual({
      visitors: n + 2,
      sessions: n + 2,
      bounces: n + 1,
      visitorFromMs: 553 * h,
      sessionFromMs: 719 * h,
    });
    expect(packed.visitors.count).toBe(3);
    expect(packed.singletonSessions.count).toBe(1);
    expect(packed.multiPageSessions.count).toBe(1);
    const cold = openRealtimeBloomDistinct(packed, n + 3)!;
    expect(cold).toMatchObject({
      visitorCount: n + 2,
      sessionCount: n + 2,
      bounces: n + 1,
      transitionLimit: 1,
      approximate: true,
    });
    expect(cold.hasVisitor("old-v-0")).toBe(true);
    expect(cold.classifySession("old-s-0")).toBe("multi");
    expect(cold.classifySession("new-s")).toBe("single");
    expect(db.all).toHaveBeenCalledTimes(3);
    expect(String(db.prepare.mock.calls[2][0])).toContain(
      "last_activity_at AS lastActivityAt",
    );
    expect(
      new TextEncoder().encode(JSON.stringify(packed)).byteLength,
    ).toBeLessThan(600);
  });
  it("captures bounded visit identities from the same suffix read, without another query", async () => {
    const rows = [
      tailRow("a", baselineTail),
      tailRow("b", baselineWindow.endExclusiveMs - 1),
    ];
    const regular = baselineFixture(rows),
      candidate = baselineFixture(rows);
    const ordinary =
      await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
        { DB: regular } as unknown as Env,
        ["site-1"],
        baselineWindow,
        "hour",
      );
    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      { DB: candidate } as unknown as Env,
      ["site-1"],
      baselineWindow,
      "hour",
      undefined,
      { viewsBaselineTailFromMs: baselineTail },
    );
    expect(result.overview).toEqual(ordinary.overview);
    expect(result.trend).toEqual(ordinary.trend);
    expect(ordinary).not.toHaveProperty("viewsBaseline");
    expect(result.viewsBaseline).toEqual({
      version: 1,
      siteId: "site-1",
      fromMs: baselineWindow.startMs,
      tailFromMs: baselineTail,
      endExclusiveMs: baselineWindow.endExclusiveMs,
      capturedAtMs: baselineWindow.nowMs,
      historicalViews: 4,
      distinct: {
        visitorIds: ["u"],
        sessionIds: ["s"],
        singlePageSessionIndices: [],
      },
      persistedTail: [
        ["a", baselineTail],
        ["b", baselineWindow.endExclusiveMs - 1],
      ],
    });
    expect(regular.all).toHaveBeenCalledTimes(3);
    expect(candidate.all).toHaveBeenCalledTimes(3);
    expect(String(regular.prepare.mock.calls[2][0])).not.toContain(
      "AS visitId",
    );
    expect(String(candidate.prepare.mock.calls[2][0])).toContain(
      "CASE WHEN started_at >= ? THEN visit_id ELSE NULL END AS visitId",
    );
    expect(candidate.bind.mock.calls[2]).toEqual([
      "site-1",
      2 * baselineHour,
      3 * baselineHour,
      baselineTail,
      Math.max(0, baselineTail - 30 * 60_000),
      baselineHour,
      baselineHour,
      baselineTail,
    ]);
  });

  it("captures duration preimages and scalar bucket sums using the same three D1 reads", async () => {
    const db = baselineFixture([
      {
        ...tailRow("a", baselineTail),
        durationVisitId: "a",
        durationStatus: "complete",
        durationMs: 400,
      },
      {
        ...tailRow("b", baselineTail + 1),
        durationVisitId: "b",
        durationStatus: "open",
        durationMs: null,
      },
    ]);
    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      { DB: db } as unknown as Env,
      ["site-1"],
      baselineWindow,
      "hour",
      undefined,
      { viewsBaselineTailFromMs: baselineTail, includeViewsTrend: true },
    );
    expect(result.viewsBaseline?.durationBaseline).toEqual({
      totalDurationMs: 400,
      mutable: [
        ["a", baselineTail, 1, 400],
        ["b", baselineTail + 1, 0, null],
      ],
      bucketDurations: [0, 400],
    });
    expect(result.overview.get("site-1")?.totalDuration).toBe(400);
    expect(db.all).toHaveBeenCalledTimes(3);
    expect(String(db.prepare.mock.calls[2][0])).toContain("AS durationVisitId");
  });

  it("returns bounded complete raw session edges without another query or historical path guesses", async () => {
    const db = baselineFixture([
      {
        ...tailRow("b", baselineTail + 10),
        sessionId: "recent",
        edgeVisitId: "b",
        edgePathname: "/last",
      },
      {
        ...tailRow("a", baselineTail),
        sessionId: "recent",
        edgeVisitId: "a",
        edgePathname: "/first",
      },
      {
        ...tailRow("c", baselineTail),
        sessionId: "s",
        edgeVisitId: "c",
        edgePathname: "/incomplete",
      },
    ]);
    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      { DB: db } as unknown as Env,
      ["site-1"],
      baselineWindow,
      "hour",
      undefined,
      { viewsBaselineTailFromMs: baselineTail },
    );
    expect(result.viewsBaseline?.sessionPathSeed).toEqual([
      [
        "recent",
        [baselineTail, "a", "/first"],
        [baselineTail + 10, "b", "/last"],
      ],
    ]);
    expect(String(db.prepare.mock.calls[2][0])).toContain("AS edgePathname");
    expect(db.all).toHaveBeenCalledTimes(3);
  });
  it("aggregates unsorted raw batches without sorting all visits or changing session attribution", async () => {
    const rows = [
      {
        ...tailRow("a", baselineTail),
        visitorId: "v1",
        sessionId: "s1",
        durationMs: 12,
      },
      {
        ...tailRow("b", baselineTail + 10),
        visitorId: "v1",
        sessionId: "s1",
        durationMs: 34,
      },
      {
        ...tailRow("c", baselineTail + 20),
        visitorId: "v2",
        sessionId: "s2",
        durationMs: 56,
      },
    ];
    const ordered = baselineFixture(rows),
      shuffled = baselineFixture([...rows].reverse());
    const query = (db: typeof ordered) =>
      queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
        { DB: db } as unknown as Env,
        ["site-1"],
        baselineWindow,
        "hour",
        undefined,
        { viewsBaselineTailFromMs: baselineTail, includeViewsTrend: true },
      );
    const a = await query(ordered),
      b = await query(shuffled);
    expect(b.overview).toEqual(a.overview);
    expect(b.trend).toEqual(a.trend);
    expect(b.viewsBaseline?.persistedTail).toEqual(
      a.viewsBaseline?.persistedTail,
    );
    expect(b.viewsBaseline?.trend).toEqual(a.viewsBaseline?.trend);
    expect(shuffled.all).toHaveBeenCalledTimes(3);
    expect(String(shuffled.prepare.mock.calls[2][0])).not.toContain(
      "ORDER BY started_at",
    );
  });
  it("declines unsupported tails without adding a read or changing ordinary aggregation", async () => {
    for (const tail of [
      baselineTail - 2 * 60_000 - 1,
      baselineWindow.startMs,
      baselineWindow.endExclusiveMs,
      NaN,
    ]) {
      const db = baselineFixture([]);
      const result =
        await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
          { DB: db } as unknown as Env,
          ["site-1"],
          baselineWindow,
          "hour",
          undefined,
          { viewsBaselineTailFromMs: tail },
        );
      expect(result.viewsBaseline).toBeUndefined();
      expect(result.overview.get("site-1")?.views).toBe(4);
      expect(db.all).toHaveBeenCalledTimes(3);
      expect(String(db.prepare.mock.calls[2][0])).not.toContain("AS visitId");
    }
  });

  it("rejects missing, duplicate, oversized and excessive tail identities without truncating the baseline", async () => {
    const cases = [
      [tailRow("", baselineTail)],
      [tailRow("dup", baselineTail), tailRow("dup", baselineTail + 1)],
      [tailRow("界".repeat(180000), baselineTail)],
      Array.from({ length: 5001 }, (_, i) =>
        tailRow("id" + i, baselineTail + i),
      ),
    ];
    for (const rows of cases) {
      const db = baselineFixture(rows);
      const result =
        await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
          { DB: db } as unknown as Env,
          ["site-1"],
          baselineWindow,
          "hour",
          undefined,
          { viewsBaselineTailFromMs: baselineTail },
        );
      expect(result.viewsBaseline).toBeUndefined();
      expect(result.overview.get("site-1")?.views).toBe(4 + rows.length);
      expect(db.all).toHaveBeenCalledTimes(3);
    }
  });

  it.each(["overview", "trend", "both"] as const)(
    "reads only the metrics used by %s, preserving hot/cold identity deduplication",
    async (mode) => {
      const hour = 60 * 60 * 1000;
      const window = {
        startMs: hour,
        endExclusiveMs: 3 * hour,
        nowMs: 4 * hour,
        timeZone: "UTC",
      };
      const db = makeDbMock();
      db.all
        .mockResolvedValueOnce({
          results: [{ siteId: "site-1", aggregatedUntilHour: 1 }],
        })
        .mockResolvedValueOnce({
          results: [
            {
              siteId: "site-1",
              hourBucket: 1,
              views: 2,
              durationMsSum: 100,
              durationMsCount: 2,
              visitorSetJson: '["u1"]',
              sessionCountsJson: '[["s1",2]]',
            },
          ],
        })
        .mockResolvedValueOnce({
          results: [
            {
              siteId: "site-1",
              startedAt: 2 * hour,
              visitorId: "u1",
              sessionId: "s1",
              durationMs: 50,
            },
            {
              siteId: "site-1",
              startedAt: 2 * hour + 100,
              visitorId: "u2",
              sessionId: "s2",
              durationMs: null,
            },
          ],
        });
      const env = { DB: db } as unknown as Env;
      const expectedOverview = {
        views: 4,
        sessions: 2,
        visitors: 2,
        bounces: 1,
        totalDuration: 150,
        durationViews: 3,
      };
      const expectedTrend = [
        {
          siteId: "site-1",
          bucket: 0,
          timestampMs: hour,
          views: 2,
          visitors: 1,
          sessions: 1,
          bounces: 0,
          totalDuration: 100,
          durationViews: 2,
        },
        {
          siteId: "site-1",
          bucket: 1,
          timestampMs: 2 * hour,
          views: 2,
          visitors: 2,
          sessions: 1,
          bounces: 1,
          totalDuration: 50,
          durationViews: 1,
        },
      ];
      if (mode === "overview") {
        expect(
          await queryOverviewForSitesFromHourlyRollups(env, ["site-1"], window),
        ).toEqual(new Map([["site-1", expectedOverview]]));
      } else if (mode === "trend") {
        expect(
          await queryTrendForSitesFromHourlyRollups(
            env,
            ["site-1"],
            window,
            "hour",
          ),
        ).toEqual(expectedTrend);
      } else {
        expect(
          await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
            env,
            ["site-1"],
            window,
            "hour",
          ),
        ).toEqual({
          overview: new Map([["site-1", expectedOverview]]),
          trend: new Map([["site-1", expectedTrend]]),
        });
      }
      const sql = db.prepare.mock.calls.map((call) => String(call[0]));
      expect(sql).toHaveLength(3);
      expect(sql[1]).toContain("visitor_set_json AS visitorSetJson");
      expect(sql[1]).toContain("session_counts_json AS sessionCountsJson");
      expect(sql[1]).not.toMatch(/\b(?:sessions|visitors|bounces)\s*,/);
      expect(sql[1]).not.toContain("perf_");
      expect(sql[2]).not.toContain("perf_");
      if (mode === "overview") {
        expect(sql[2]).not.toContain("started_at AS startedAt");
      } else {
        expect(sql[2]).toContain("started_at AS startedAt");
      }
    },
  );
  it("attributes repeated sessions to their earliest bucket without merging site identities", async () => {
    const hour = 60 * 60 * 1000;
    const db = makeDbMock();
    const rollup = (
      siteId: string,
      hourBucket: number,
      visitorSetJson: string,
      sessionCountsJson: string,
    ) => ({
      siteId,
      hourBucket,
      views: 1,
      durationMsSum: 10,
      durationMsCount: 1,
      visitorSetJson,
      sessionCountsJson,
    });
    db.all
      .mockResolvedValueOnce({
        results: [
          { siteId: "site-1", aggregatedUntilHour: 3 },
          { siteId: "site-2", aggregatedUntilHour: 3 },
        ],
      })
      .mockResolvedValueOnce({
        results: [
          rollup("site-1", 3, '[" u "]', '[[" s ",1],["",7]]'),
          rollup("site-2", 2, '["u"]', '[["s",1]]'),
          rollup("site-1", 1, '["u"]', '[["s",1],["solo",1]]'),
          rollup("site-1", 2, "invalid", "invalid"),
        ],
      });
    const env = { DB: db } as unknown as Env;
    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      env,
      ["site-1", "site-2"],
      {
        startMs: hour,
        endExclusiveMs: 4 * hour,
        nowMs: 5 * hour,
        timeZone: "UTC",
      },
      "hour",
    );
    expect(result.overview.get("site-1")).toEqual({
      views: 3,
      visitors: 1,
      sessions: 2,
      bounces: 1,
      totalDuration: 30,
      durationViews: 3,
    });
    expect(result.overview.get("site-2")).toMatchObject({
      views: 1,
      visitors: 1,
      sessions: 1,
      bounces: 1,
    });
    expect(
      result.trend
        ?.get("site-1")
        ?.map(({ bucket, sessions, bounces, visitors }) => ({
          bucket,
          sessions,
          bounces,
          visitors,
        })),
    ).toEqual([
      { bucket: 0, sessions: 2, bounces: 1, visitors: 1 },
      { bucket: 1, sessions: 0, bounces: 0, visitors: 0 },
      { bucket: 2, sessions: 0, bounces: 0, visitors: 1 },
    ]);
    expect(
      result.trend?.get("site-2")?.map(({ bucket, sessions, bounces }) => ({
        bucket,
        sessions,
        bounces,
      })),
    ).toEqual([{ bucket: 1, sessions: 1, bounces: 1 }]);
  });
  it("returns empty aggregates for an empty site list", async () => {
    const env = { DB: makeDbMock() } as unknown as Env;

    await expect(
      queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
        env,
        [],
        { startMs: 0, endExclusiveMs: 1, nowMs: 2, timeZone: "UTC" },
        "hour",
      ),
    ).resolves.toEqual({ overview: new Map(), trend: new Map() });
  });

  it("leaves trend unavailable for non-hour-aligned buckets", async () => {
    const db = makeDbMock();
    db.all
      .mockResolvedValueOnce({
        results: [{ siteId: "site-1", aggregatedUntilHour: 1 }],
      })
      .mockResolvedValueOnce({ results: [] })
      .mockResolvedValueOnce({ results: [] })
      .mockResolvedValueOnce({ results: [] });
    const env = { DB: db } as unknown as Env;

    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      env,
      ["site-1"],
      {
        startMs: 100,
        endExclusiveMs: 2 * 60 * 60 * 1000 + 100,
        nowMs: 3 * 60 * 60 * 1000,
        timeZone: "UTC",
      },
      "minute",
    );

    expect(result.overview.get("site-1")).toMatchObject({
      views: 0,
      sessions: 0,
      visitors: 0,
    });
    expect(result.trend).toBeNull();
    expect(db.all).toHaveBeenCalledTimes(4);
  });

  it("combines rollups with detail rows around the closed-hour boundary", async () => {
    const hour = 60 * 60 * 1000;
    const db = makeDbMock();
    db.all
      .mockResolvedValueOnce({
        results: [{ siteId: "site-1", aggregatedUntilHour: 1 }],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-1",
            hourBucket: -1,
            views: 0,
            durationMsSum: 0,
            durationMsCount: 0,
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
          {
            siteId: "site-1",
            hourBucket: 1,
            views: 1,
            durationMsSum: 10,
            durationMsCount: 1,
            visitorSetJson: '["rollup-visitor"]',
            sessionCountsJson: '[["rollup-session",1]]',
          },
        ],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-1",
            startedAt: 100,
            visitorId: "prefix-visitor",
            sessionId: "prefix-session",
            durationMs: 20,
            perfTtfbMs: null,
            perfFcpMs: null,
            perfLcpMs: null,
            perfCls: null,
            perfInpMs: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-1",
            startedAt: 2 * hour + 100,
            visitorId: "suffix-visitor",
            sessionId: "suffix-session",
            durationMs: 30,
            perfTtfbMs: null,
            perfFcpMs: null,
            perfLcpMs: null,
            perfCls: null,
            perfInpMs: null,
          },
        ],
      });
    const env = { DB: db } as unknown as Env;

    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      env,
      ["site-1"],
      {
        startMs: 100,
        endExclusiveMs: 2 * hour + 101,
        nowMs: 3 * hour,
        timeZone: "UTC",
      },
      "hour",
    );

    expect(db.all).toHaveBeenCalledTimes(4);
    expect(result.overview.get("site-1")).toMatchObject({
      views: 3,
      sessions: 3,
      visitors: 3,
      bounces: 3,
      totalDuration: 60,
      durationViews: 3,
    });
    expect(result.trend?.get("site-1")).toHaveLength(3);
  });

  it("shares one rollup read between overview and trend", async () => {
    const db = makeDbMock();
    db.all
      .mockResolvedValueOnce({
        results: [{ siteId: "site-1", aggregatedUntilHour: 2 }],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-1",
            hourBucket: 1,
            views: 2,
            durationMsSum: 100,
            durationMsCount: 1,
            visitors: 1,
            sessions: 1,
            bounces: 1,
            visitorSetJson: '["visitor-1"]',
            sessionCountsJson: '[["session-1",2]]',
          },
        ],
      });
    const env = { DB: db } as unknown as Env;

    const result = await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
      env,
      ["site-1"],
      {
        startMs: 0,
        endExclusiveMs: 3 * 60 * 60 * 1000,
        nowMs: 4 * 60 * 60 * 1000,
        timeZone: "UTC",
      },
      "hour",
    );

    expect(db.all).toHaveBeenCalledTimes(2);
    expect(result.overview.get("site-1")).toMatchObject({
      views: 2,
      sessions: 1,
      visitors: 1,
      bounces: 0,
      totalDuration: 100,
      durationViews: 1,
    });
    expect(result.trend?.get("site-1")).toEqual([
      {
        siteId: "site-1",
        bucket: 1,
        timestampMs: 60 * 60 * 1000,
        views: 2,
        visitors: 1,
        sessions: 1,
        bounces: 0,
        totalDuration: 100,
        durationViews: 1,
      },
    ]);
  });
});
describe("queryOverviewForSitesFromHourlyRollups edge cases", () => {
  it("returns null when not all sites have aggregation state", async () => {
    const db = makeDbMock();
    db.all.mockResolvedValueOnce({
      results: [{ siteId: "site-1", aggregatedUntilHour: 10 }],
    });
    const env = { DB: db } as unknown as Env;

    const result = await queryOverviewForSitesFromHourlyRollups(
      env,
      ["site-1", "site-2"],
      { startMs: 1000, endExclusiveMs: 2000, nowMs: 3000, timeZone: "UTC" },
    );
    expect(result).toBeNull();
  });

  it("handles clean single-hour v3 overflow and omits stale, multi-hour, event_hour_overflow, and detail-overflow sites in overview partial queries", async () => {
    const hourMs = 60 * 60 * 1000;
    const baseHour = 500_000;

    // 1) Clean single-hour v3 overflow serves scalars directly while event_hour_overflow & stale -3 & v3+event_hour are omitted
    const dbSingle = makeDbMock();
    dbSingle.all
      .mockResolvedValueOnce({
        results: [
          { siteId: "site-clean-v3", aggregatedUntilHour: baseHour },
          { siteId: "site-stale-v3", aggregatedUntilHour: baseHour },
          { siteId: "site-evt-overflow", aggregatedUntilHour: baseHour },
          { siteId: "site-v3-plus-evt", aggregatedUntilHour: baseHour },
        ],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-clean-v3",
            hourBucket: baseHour,
            views: 10,
            durationMsSum: 2500,
            durationMsCount: 5,
            overflowSessions: 12,
            overflowVisitors: 11,
            overflowBounces: 4,
            schemaVersion: 3,
            rowKind: "rollup",
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
          {
            siteId: "site-stale-v3",
            hourBucket: baseHour,
            views: 10,
            durationMsSum: 0,
            durationMsCount: 0,
            overflowSessions: 12,
            overflowVisitors: 11,
            overflowBounces: 4,
            schemaVersion: -3,
            rowKind: "rollup",
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
          {
            siteId: "site-evt-overflow",
            hourBucket: baseHour,
            views: 0,
            durationMsSum: 0,
            durationMsCount: 0,
            schemaVersion: 2,
            rowKind: "event_hour_overflow",
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
          {
            siteId: "site-v3-plus-evt",
            hourBucket: baseHour,
            views: 1,
            durationMsSum: 0,
            durationMsCount: 0,
            overflowSessions: 5,
            overflowVisitors: 5,
            overflowBounces: 1,
            schemaVersion: 3,
            rowKind: "rollup",
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
          {
            siteId: "site-v3-plus-evt",
            hourBucket: baseHour,
            views: 0,
            durationMsSum: 0,
            durationMsCount: 0,
            schemaVersion: 2,
            rowKind: "event_hour",
            visitorSetJson: '["v-extra"]',
            sessionCountsJson: '["s-extra"]',
          },
        ],
      });

    const singleResult = await queryOverviewForSitesFromHourlyRollupsPartial(
      { DB: dbSingle } as unknown as Env,
      [
        "site-clean-v3",
        "site-stale-v3",
        "site-evt-overflow",
        "site-v3-plus-evt",
      ],
      {
        startMs: baseHour * hourMs,
        endExclusiveMs: (baseHour + 1) * hourMs,
        nowMs: (baseHour + 2) * hourMs,
        timeZone: "UTC",
      },
    );
    expect(singleResult.get("site-clean-v3")).toEqual({
      views: 10,
      sessions: 12,
      visitors: 11,
      bounces: 4,
      totalDuration: 2500,
      durationViews: 5,
    });
    expect(singleResult.has("site-stale-v3")).toBe(false);
    expect(singleResult.has("site-evt-overflow")).toBe(false);
    expect(singleResult.has("site-v3-plus-evt")).toBe(false);

    // 2) Detail edge isVisit = 3 overflow marker omits overflowing site
    const dbEdge = makeDbMock();
    dbEdge.all
      .mockResolvedValueOnce({
        results: [
          { siteId: "site-edge-overflow", aggregatedUntilHour: baseHour },
        ],
      })
      .mockResolvedValueOnce({ results: [] })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-edge-overflow",
            visitorId: "[]",
            sessionId: "[]",
            durationMs: null,
            isVisit: 3,
          },
        ],
      });
    const edgeResult = await queryOverviewForSitesFromHourlyRollupsPartial(
      { DB: dbEdge } as unknown as Env,
      ["site-edge-overflow"],
      {
        startMs: baseHour * hourMs,
        endExclusiveMs: (baseHour + 1) * hourMs + 30_000,
        nowMs: (baseHour + 2) * hourMs,
        timeZone: "UTC",
      },
    );
    expect(edgeResult.has("site-edge-overflow")).toBe(false);
  });

  it("handles v3 overflow, stale -3, event_hour_overflow, and detail isVisit=3 in trend partial queries", async () => {
    const hourMs = 60 * 60 * 1000;
    const baseHour = 500_000;

    // 1) Clean hourly v3 overflow serves trend buckets; stale -3, event_hour_overflow, and v3+event_hour omit site
    const dbTrend = makeDbMock();
    dbTrend.all
      .mockResolvedValueOnce({
        results: [
          { siteId: "site-clean-v3", aggregatedUntilHour: baseHour + 1 },
          { siteId: "site-stale-v3", aggregatedUntilHour: baseHour + 1 },
          { siteId: "site-evt-overflow", aggregatedUntilHour: baseHour + 1 },
          { siteId: "site-v3-plus-evt", aggregatedUntilHour: baseHour + 1 },
        ],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-clean-v3",
            hourBucket: baseHour,
            views: 3,
            durationMsSum: 900,
            durationMsCount: 3,
            overflowSessions: 4,
            overflowVisitors: 4,
            overflowBounces: 1,
            schemaVersion: 3,
            rowKind: "rollup",
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
          {
            siteId: "site-clean-v3",
            hourBucket: baseHour + 1,
            views: 1,
            durationMsSum: 100,
            durationMsCount: 1,
            schemaVersion: 2,
            rowKind: "rollup",
            visitorSetJson: '["v-1"]',
            sessionCountsJson: '[["s-1",1]]',
          },
          {
            siteId: "site-stale-v3",
            hourBucket: baseHour,
            views: 3,
            durationMsSum: 0,
            durationMsCount: 0,
            overflowSessions: 4,
            overflowVisitors: 4,
            overflowBounces: 1,
            schemaVersion: -3,
            rowKind: "rollup",
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
          {
            siteId: "site-evt-overflow",
            hourBucket: baseHour,
            views: 0,
            durationMsSum: 0,
            durationMsCount: 0,
            schemaVersion: 2,
            rowKind: "event_hour_overflow",
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
          {
            siteId: "site-v3-plus-evt",
            hourBucket: baseHour,
            views: 2,
            durationMsSum: 0,
            durationMsCount: 0,
            overflowSessions: 2,
            overflowVisitors: 2,
            overflowBounces: 0,
            schemaVersion: 3,
            rowKind: "rollup",
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
          {
            siteId: "site-v3-plus-evt",
            hourBucket: baseHour,
            views: 0,
            durationMsSum: 0,
            durationMsCount: 0,
            schemaVersion: 2,
            rowKind: "event_hour",
            visitorSetJson: '["v-e"]',
            sessionCountsJson: '["s-e"]',
          },
        ],
      });

    const trendResult = await queryTrendForSitesFromHourlyRollupsPartial(
      { DB: dbTrend } as unknown as Env,
      [
        "site-clean-v3",
        "site-stale-v3",
        "site-evt-overflow",
        "site-v3-plus-evt",
      ],
      {
        startMs: baseHour * hourMs,
        endExclusiveMs: (baseHour + 2) * hourMs,
        nowMs: (baseHour + 3) * hourMs,
        timeZone: "UTC",
      },
      "hour",
    );
    expect(trendResult?.get("site-clean-v3")).toEqual([
      {
        siteId: "site-clean-v3",
        bucket: 0,
        timestampMs: baseHour * hourMs,
        views: 3,
        visitors: 4,
        sessions: 4,
        bounces: 1,
        totalDuration: 900,
        durationViews: 3,
      },
      {
        siteId: "site-clean-v3",
        bucket: 1,
        timestampMs: (baseHour + 1) * hourMs,
        views: 1,
        visitors: 1,
        sessions: 1,
        bounces: 1,
        totalDuration: 100,
        durationViews: 1,
      },
    ]);
    expect(trendResult?.has("site-stale-v3")).toBe(false);
    expect(trendResult?.has("site-evt-overflow")).toBe(false);
    expect(trendResult?.has("site-v3-plus-evt")).toBe(false);

    // 2) Detail edge isVisit = 3 in trend partial query omits overflowing site
    const dbEdgeTrend = makeDbMock();
    dbEdgeTrend.all
      .mockResolvedValueOnce({
        results: [
          { siteId: "site-edge-overflow", aggregatedUntilHour: baseHour },
        ],
      })
      .mockResolvedValueOnce({ results: [] })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-edge-overflow",
            visitorId: "[]",
            sessionId: "[]",
            durationMs: null,
            startedAt: (baseHour + 1) * hourMs + 10_000,
            isVisit: 3,
          },
        ],
      });
    const edgeTrend = await queryTrendForSitesFromHourlyRollupsPartial(
      { DB: dbEdgeTrend } as unknown as Env,
      ["site-edge-overflow"],
      {
        startMs: baseHour * hourMs,
        endExclusiveMs: (baseHour + 1) * hourMs + 30_000,
        nowMs: (baseHour + 2) * hourMs,
        timeZone: "UTC",
      },
      "hour",
    );
    expect(edgeTrend?.has("site-edge-overflow")).toBe(false);
  });

  it("handles multi-hour v3 overflow, non-hourly v3 overflow, detail isVisit=3, and recent-tracked event edges in combined overview+trend queries", async () => {
    const hourMs = 60 * 60 * 1000;
    const baseHour = 500_000;

    // 1) Multi-hour hourly v3 overflow: overview omitted, hourly trend served directly; v3+event_hour omitted from both
    const dbMulti = makeDbMock();
    dbMulti.all
      .mockResolvedValueOnce({
        results: [
          { siteId: "site-multi-v3", aggregatedUntilHour: baseHour + 1 },
          { siteId: "site-v3-plus-evt", aggregatedUntilHour: baseHour + 1 },
        ],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-multi-v3",
            hourBucket: baseHour,
            views: 4,
            durationMsSum: 400,
            durationMsCount: 2,
            overflowSessions: 5,
            overflowVisitors: 5,
            overflowBounces: 1,
            schemaVersion: 3,
            rowKind: "rollup",
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
          {
            siteId: "site-multi-v3",
            hourBucket: baseHour + 1,
            views: 2,
            durationMsSum: 200,
            durationMsCount: 1,
            schemaVersion: 2,
            rowKind: "rollup",
            visitorSetJson: '["v-1"]',
            sessionCountsJson: '[["s-1",2]]',
          },
          {
            siteId: "site-v3-plus-evt",
            hourBucket: baseHour,
            views: 1,
            durationMsSum: 0,
            durationMsCount: 0,
            overflowSessions: 2,
            overflowVisitors: 2,
            overflowBounces: 0,
            schemaVersion: 3,
            rowKind: "rollup",
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
          {
            siteId: "site-v3-plus-evt",
            hourBucket: baseHour,
            views: 0,
            durationMsSum: 0,
            durationMsCount: 0,
            schemaVersion: 2,
            rowKind: "event_hour",
            visitorSetJson: '["v-e"]',
            sessionCountsJson: '["s-e"]',
          },
        ],
      });

    const multiResult =
      await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
        { DB: dbMulti } as unknown as Env,
        ["site-multi-v3", "site-v3-plus-evt"],
        {
          startMs: baseHour * hourMs,
          endExclusiveMs: (baseHour + 2) * hourMs,
          nowMs: (baseHour + 3) * hourMs,
          timeZone: "UTC",
        },
        "hour",
      );
    expect(multiResult.overview.has("site-multi-v3")).toBe(false);
    expect(multiResult.trend?.get("site-multi-v3")).toEqual([
      {
        siteId: "site-multi-v3",
        bucket: 0,
        timestampMs: baseHour * hourMs,
        views: 4,
        visitors: 5,
        sessions: 5,
        bounces: 1,
        totalDuration: 400,
        durationViews: 2,
      },
      {
        siteId: "site-multi-v3",
        bucket: 1,
        timestampMs: (baseHour + 1) * hourMs,
        views: 2,
        visitors: 1,
        sessions: 1,
        bounces: 0,
        totalDuration: 200,
        durationViews: 1,
      },
    ]);
    expect(multiResult.overview.has("site-v3-plus-evt")).toBe(false);
    expect(multiResult.trend?.has("site-v3-plus-evt")).toBe(false);

    // 2) Non-hourly ("day") v3 overflow omits trend
    const dbDay = makeDbMock();
    dbDay.all
      .mockResolvedValueOnce({
        results: [{ siteId: "site-day-v3", aggregatedUntilHour: baseHour }],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-day-v3",
            hourBucket: baseHour,
            views: 3,
            durationMsSum: 0,
            durationMsCount: 0,
            overflowSessions: 4,
            overflowVisitors: 4,
            overflowBounces: 1,
            schemaVersion: 3,
            rowKind: "rollup",
            visitorSetJson: "[]",
            sessionCountsJson: "[]",
          },
        ],
      });
    const dayResult =
      await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
        { DB: dbDay } as unknown as Env,
        ["site-day-v3"],
        {
          startMs: baseHour * hourMs,
          endExclusiveMs: (baseHour + 1) * hourMs,
          nowMs: (baseHour + 2) * hourMs,
          timeZone: "UTC",
        },
        "day",
      );
    expect(dayResult.overview.get("site-day-v3")).toMatchObject({
      views: 3,
      sessions: 4,
      visitors: 4,
      bounces: 1,
    });
    expect(dayResult.trend?.has("site-day-v3")).toBe(false);

    // 3) Single-site mixed window with event_hour + detail isVisit=2 exercises realtimeBaseline recent tracking
    const dbRealtime = makeDbMock();
    dbRealtime.all
      .mockResolvedValueOnce({
        results: [{ siteId: "site-rt-events", aggregatedUntilHour: baseHour }],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-rt-events",
            hourBucket: baseHour,
            views: 0,
            durationMsSum: 0,
            durationMsCount: 0,
            schemaVersion: 2,
            rowKind: "event_hour",
            visitorSetJson: '["v-hist"]',
            sessionCountsJson: '["s-hist"]',
          },
        ],
      })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-rt-events",
            visitorId: '["v-edge"]',
            sessionId: '["s-edge"]',
            durationMs: null,
            startedAt: (baseHour + 1) * hourMs + 5_000,
            lastActivityAt: (baseHour + 1) * hourMs + 10_000,
            isVisit: 2,
          },
        ],
      });
    const rtResult =
      await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
        { DB: dbRealtime } as unknown as Env,
        ["site-rt-events"],
        {
          startMs: baseHour * hourMs,
          endExclusiveMs: (baseHour + 1) * hourMs + 30_000,
          nowMs: (baseHour + 1) * hourMs + 30_000,
          timeZone: "UTC",
        },
        "hour",
        undefined,
        {
          viewsBaselineTailFromMs: (baseHour + 1) * hourMs,
        },
      );
    expect(rtResult.overview.get("site-rt-events")).toMatchObject({
      views: 0,
      sessions: 2,
      visitors: 2,
      bounces: 0,
    });

    // 4) Detail isVisit = 3 overflow marker omits site from both overview and trend
    const dbRealtimeOverflow = makeDbMock();
    dbRealtimeOverflow.all
      .mockResolvedValueOnce({
        results: [
          { siteId: "site-rt-overflow", aggregatedUntilHour: baseHour },
        ],
      })
      .mockResolvedValueOnce({ results: [] })
      .mockResolvedValueOnce({
        results: [
          {
            siteId: "site-rt-overflow",
            visitorId: "[]",
            sessionId: "[]",
            durationMs: null,
            startedAt: (baseHour + 1) * hourMs + 5_000,
            isVisit: 3,
          },
        ],
      });
    const rtOverflowResult =
      await queryOverviewAndTrendForSitesFromHourlyRollupsPartial(
        { DB: dbRealtimeOverflow } as unknown as Env,
        ["site-rt-overflow"],
        {
          startMs: baseHour * hourMs,
          endExclusiveMs: (baseHour + 1) * hourMs + 30_000,
          nowMs: (baseHour + 1) * hourMs + 30_000,
          timeZone: "UTC",
        },
        "hour",
      );
    expect(rtOverflowResult.overview.has("site-rt-overflow")).toBe(false);
    expect(rtOverflowResult.trend?.has("site-rt-overflow")).toBe(false);
  });
});
