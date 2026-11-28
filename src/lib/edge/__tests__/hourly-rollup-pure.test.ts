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
  queryTrendForSitesFromHourlyRollups,
} from "@/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries";
import type { Env } from "@/lib/edge/types";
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
    expect(all?.dimensions).toBeDefined();
    const {
      trend,
      trendCalendar,
      distinct,
      identityTrend,
      dimensions,
      ...core
    } = all!;
    const { singlePageSessionIndices, ...membership } = distinct!;
    const fragments = [
      (value: typeof core) => ({ ...value, trend, trendCalendar }),
      (value: typeof core) => ({ ...value, distinct: membership }),
      (value: typeof core) => ({ ...value, distinct }),
      (value: typeof core) => ({ ...value, identityTrend }),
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
    expect(result.viewsBaseline?.distinct?.visitorIds).toHaveLength(5001);
    expect(result.viewsBaseline?.trend).toBeDefined();
    expect(result.viewsBaseline?.identityTrend).toBeUndefined();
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
      baselineTail,
      "site-1",
      2 * baselineHour,
      3 * baselineHour,
    ]);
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
});
