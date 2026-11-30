import { describe, expect, it } from "vitest";

import type { OverviewData } from "@/lib/dashboard-api/contract/types/overview";
import { buildDemoOverviewProjections } from "@/lib/demo/realtime/overview-baseline";
import { createObservedOverviewViews } from "@/lib/realtime/coverage";
import type {
  RealtimeEvent,
  RealtimeViewsBaseline,
} from "@/lib/realtime/types";

describe("weighted demo overview projection", () => {
  const siteId = "demo",
    fromMs = 0,
    tailFromMs = 100,
    endExclusiveMs = 200;
  const scope = {
    siteId,
    fromMs,
    tailFromMs,
    endExclusiveMs,
    observeDuration: true,
    observeDimensions: true,
  };
  const fact = (
    id: string,
    at: number,
    visitorId: string,
    sessionId: string,
    durationMs: number,
  ) =>
    ({
      id,
      visitId: id,
      siteId,
      eventType: "pageview",
      eventKind: "pageview",
      eventAt: at,
      startedAt: at,
      visitorId,
      sessionId,
      durationMs,
      pathname: "/docs",
      country: "JP",
      deviceType: "mobile",
    }) as RealtimeEvent;
  const base: RealtimeViewsBaseline = {
    version: 1,
    siteId,
    fromMs,
    tailFromMs,
    endExclusiveMs,
    capturedAtMs: 200,
    historicalViews: 98,
    persistedTail: [
      ["a", 110],
      ["b", 120],
    ],
    trend: [
      [0, 100, 80],
      [100, 300, 20],
    ],
  };
  const summary: Pick<OverviewData, "data" | "detail"> = {
    data: {
      views: 100,
      visitors: 50,
      sessions: 60,
      bounces: 40,
      totalDurationMs: 10000,
      avgDurationMs: 167,
      bounceRate: 2 / 3,
    },
    detail: {
      interval: "hour",
      data: [
        {
          bucket: 0,
          timestampMs: 0,
          views: 80,
          visitors: 40,
          sessions: 49,
          bounces: 30,
          totalDurationMs: 7999,
          avgDurationMs: 163,
          source: "detail",
        },
        {
          bucket: 1,
          timestampMs: 100,
          views: 20,
          visitors: 10,
          sessions: 10,
          bounces: 9,
          totalDurationMs: 2000,
          avgDurationMs: 200,
          source: "detail",
        },
      ],
    },
  };
  const facts = new Map([
    ["a", fact("a", 110, "old", "old-s", 10)],
    ["b", fact("b", 120, "second", "second-s", 20)],
  ]);
  it("preserves weighted historical totals and reconciles rounding without synthetic identities", () => {
    const projections = buildDemoOverviewProjections(base, summary, facts);
    expect(projections.bloomDistinct?.visitors.count).toBe(2);
    expect(projections.bloomDistinct?.totals).toMatchObject({
      visitors: 50,
      sessions: 60,
      bounces: 40,
    });
    expect(projections.activeIdentityTrend?.counts).toEqual([
      [40, 49],
      [10, 11],
    ]);
    expect(projections.activeIdentityTrend?.active[0][1].visitors.count).toBe(
      2,
    );
    expect(projections.activeIdentityTrend?.active[0][1].totals?.visitors).toBe(
      10,
    );
    expect(projections.bounceTrend?.counts).toEqual([30, 10]);
    expect(projections.durationBaseline).toEqual({
      totalDurationMs: 10000,
      mutable: [
        ["a", 110, 1, 10],
        ["b", 120, 1, 20],
      ],
      bucketDurations: [7999, 2001],
    });
    const p = createObservedOverviewViews(scope);
    p.observeBatch([...facts.values()]);
    expect(p.installBaseline({ ...base, ...projections })).toBe(true);
    expect(p.read()).toMatchObject({
      views: 100,
      totalDurationMs: 10000,
      distinct: { visitors: 50, sessions: 60, bounces: 40, approximate: true },
    });
    expect(p.readIdentityTrend()).toEqual([
      [0, 100, 40, 49, 30, 7999],
      [100, 300, 10, 11, 10, 2001],
    ]);
    p.observeDuration(["a", 110, 10]);
    expect(p.read()).toMatchObject({ totalDurationMs: 10000 });
    p.advanceEnd(203);
    p.observeBatch([
      fact("fresh", 200, "new", "new-s", 100),
      fact("repeat", 201, "old", "old-s", 50),
    ]);
    p.observeDuration(["fresh", 200, 100]);
    p.observeDuration(["repeat", 201, 50]);
    expect(p.read()).toMatchObject({
      views: 102,
      totalDurationMs: 10150,
      distinct: { visitors: 51, sessions: 61, bounces: 40 },
    });
    expect(p.readIdentityTrend()?.[1]).toEqual([100, 300, 11, 12, 10, 2151]);
  });
  it("does not invent a historical identity population if the snapshot is missing", () => {
    expect(buildDemoOverviewProjections(base, summary, new Map())).toEqual({});
  });
  it("does not use an inconsistent historical total or impossible bucket counts", () => {
    expect(
      buildDemoOverviewProjections(
        base,
        { ...summary, data: { ...summary.data, views: 99 } },
        facts,
      ),
    ).toEqual({});
    const detail = {
      ...summary.detail!,
      data: summary.detail!.data.map((row) => ({ ...row, sessions: -1 })),
    };
    const result = buildDemoOverviewProjections(
      base,
      { ...summary, detail },
      facts,
    );
    expect(result.bloomDistinct).toBeDefined();
    expect(result.activeIdentityTrend).toBeUndefined();
    expect(result.durationBaseline?.totalDurationMs).toBe(10000);
  });
  it("keeps identity counts when a duration is missing or a visit has no visitor", () => {
    const incomplete = new Map(facts);
    incomplete.set("a", {
      ...facts.get("a")!,
      durationMs: null,
      visitorId: "",
    });
    const result = buildDemoOverviewProjections(base, summary, incomplete);
    expect(result.bloomDistinct?.visitors.count).toBe(1);
    expect(result.durationBaseline).toBeUndefined();
    expect(result.activeIdentityTrend).toBeDefined();
  });
  it("does not represent a multi-page session as a singleton", () => {
    const repeated = new Map(facts);
    repeated.set("b", { ...facts.get("b")!, sessionId: "old-s" });
    const result = buildDemoOverviewProjections(base, summary, repeated);
    expect(result.bounceTrend?.recentSingletons).toEqual([]);
    expect(result.activeIdentityTrend).toBeDefined();
  });
  it("drops only the bounce trend if a bucket cannot contain the known singleton sessions", () => {
    const detail = {
      ...summary.detail!,
      data: summary.detail!.data.map((row, i) => ({
        ...row,
        bounces: i === 0 ? 40 : 0,
      })),
    };
    const result = buildDemoOverviewProjections(
      base,
      { ...summary, detail },
      facts,
    );
    expect(result.activeIdentityTrend).toBeDefined();
    expect(result.bounceTrend).toBeUndefined();
    expect(result.durationBaseline).toBeDefined();
  });
});
