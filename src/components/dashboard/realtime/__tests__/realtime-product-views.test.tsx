import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  formatRelativeTime,
  type RealtimeConnectionState,
  realtimeLogStreamContract,
  RealtimeLogStreamView,
  type RealtimeLogStreamViewProps,
  RealtimeStatusDot,
  realtimeStatusDotContract,
  realtimeStatusLabel,
  realtimeTrafficTrendContract,
} from "@insightflare/product-ui/realtime";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { classifyRealtimeLogEvent } from "@/components/dashboard/realtime/model";
import {
  buildRealtimeTrendData,
  readRealtimeOnlineTrend,
} from "@/components/dashboard/realtime/realtime-trend-data";
import {
  buildPanelMinuteViews,
  RealtimeActiveBadge,
  RealtimePanelTrend,
  resolveHeaderAnalysisMode,
  selectRealtimeHeaderState,
} from "@/components/dashboard/shell/dashboard-header-controls/realtime-badge";
import { getMessages } from "@/lib/i18n/messages";
import {
  createObservedOverviewViews,
  mergeObservedOverviewViews,
} from "@/lib/realtime/coverage";
import type {
  RealtimeEvent,
  RealtimeEventCollection,
  RealtimeViewsBaseline,
} from "@/lib/realtime/types";
import {
  buildRealtimeBloomDistinct,
  buildRealtimeRecentBloomDistinct,
  openPackedRealtimeDistinct,
  openRealtimeBloomDistinct,
  packRealtimeDistinct,
} from "@/lib/realtime/types";

// happy-dom cannot cancel native animations; motion falls back to JS animations without WAAPI.
vi.hoisted(() => {
  Reflect.deleteProperty(Element.prototype, "animate");
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

async function render(element: ReactElement) {
  await act(async () => {
    root.render(
      <LayerManagerProvider>
        <TooltipProvider>{element}</TooltipProvider>
      </LayerManagerProvider>,
    );
    await Promise.resolve();
  });
}

function fixtureProps(id: string): RealtimeLogStreamViewProps {
  const fixture = realtimeLogStreamContract.fixtures.find(
    (candidate) => candidate.id === id,
  );
  if (!fixture) throw new Error(`Missing fixture ${id}`);
  return fixture.props;
}

const ready = fixtureProps("realtime-log-stream.state.ready");
const loading = fixtureProps("realtime-log-stream.state.loading");
const empty = fixtureProps("realtime-log-stream.state.empty");

const zhLogStreamLabels = {
  title: "最近事件",
  loading: "加载中",
  empty: "暂无数据",
  direct: "直接访问",
};
const enStatusLabels = {
  connected: "Connected",
  connecting: "Connecting",
  reconnecting: "Reconnecting",
  failed: "Failed",
};

describe("observed overview views union", () => {
  const baseline: RealtimeViewsBaseline = {
    version: 1,
    siteId: "s",
    fromMs: 0,
    tailFromMs: 100,
    endExclusiveMs: 200,
    capturedAtMs: 200,
    historicalViews: 7,
    persistedTail: [
      ["a", 110],
      ["b", 150],
    ],
  };
  const scope = { siteId: "s", fromMs: 0, endExclusiveMs: 250 };
  const view = (visitId: string, startedAt: number) => ({
    siteId: "s",
    eventKind: "pageview" as const,
    eventType: "visit",
    visitId,
    startedAt,
    eventAt: startedAt,
  });
  it("reconciles duration finalizations before and after SQL capture without double counting", () => {
    const p = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
      observeDuration: true,
    });
    p.observeDuration(["a", 110, 30]);
    p.observeDuration(["old", 10, 50]);
    p.observeDuration(["future", 200, 40]);
    p.observeBatch([view("future", 200)]);
    expect(
      p.installBaseline({
        ...baseline,
        durationBaseline: {
          totalDurationMs: 330,
          mutable: [
            ["a", 110, 1, 30],
            ["b", 150, 0, null],
            ["old", 10, 0, null],
          ],
        },
      }),
    ).toBe(true);
    expect(p.read()).toMatchObject({ views: 9, totalDurationMs: 380 });
    p.observeDuration(["old", 10, 50]);
    p.observeDuration(["b", 150, 20]);
    p.observeDuration(["b", 150, 20]);
    expect(p.read()).toMatchObject({ views: 9, totalDurationMs: 400 });
    p.advanceEnd(201);
    expect(p.read()).toMatchObject({ views: 10, totalDurationMs: 440 });
    p.observeDuration(["unknown", 10, 100]);
    expect(p.read()).toMatchObject({ views: 10 });
    expect(p.read()).not.toHaveProperty("totalDurationMs");
  });
  it("attributes finalized duration to the visit start bucket and preserves the identity series", () => {
    const p = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
      observeDuration: true,
    });
    expect(
      p.installBaseline({
        ...baseline,
        trend: [
          [0, 100, 7],
          [100, 150, 1],
          [150, 300, 1],
        ],
        distinct: { visitorIds: ["v"], sessionIds: ["s"] },
        identityTrend: {
          visitorIndicesByBucket: [[0], [0], [0]],
          firstBucketBySession: [0],
        },
        durationBaseline: {
          totalDurationMs: 120,
          mutable: [
            ["a", 110, 0, null],
            ["b", 150, 1, 20],
            ["old", 10, 0, null],
          ],
          bucketDurations: [100, 0, 20],
        },
      }),
    ).toBe(true);
    p.observeDuration(["old", 10, 40]);
    p.observeDuration(["a", 110, 30]);
    expect(p.readIdentityTrend()?.map((row) => row[5])).toEqual([140, 30, 20]);
    expect(p.read()).toMatchObject({ totalDurationMs: 190 });
    p.observeDuration(["a", 110, 31]);
    expect(p.readIdentityTrend()?.map((row) => row[5])).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(p.read()).not.toHaveProperty("totalDurationMs");
  });

  it("keeps pageviews usable when optional duration baselines are malformed or incomplete", () => {
    const valid = {
      totalDurationMs: 30,
      mutable: [
        ["a", 110, 0, null],
        ["b", 150, 1, 30],
      ] as const,
    };
    const malformed = [
      undefined,
      {
        ...valid,
        mutable: [
          ["a", 110, 0, 5],
          ["b", 150, 1, 30],
        ],
      },
      {
        ...valid,
        mutable: [
          ["a", 110, 2, null],
          ["b", 150, 1, 30],
        ],
      },
      {
        ...valid,
        mutable: [
          ["a", 110, 0, null],
          ["b", 200, 1, 30],
        ],
      },
      { ...valid, mutable: [["a", 110, 0, null]] },
      { ...valid, totalDurationMs: 10 },
    ] as RealtimeViewsBaseline["durationBaseline"][];
    for (const durationBaseline of malformed) {
      const p = createObservedOverviewViews({
        ...scope,
        tailFromMs: 100,
        endExclusiveMs: 200,
        observeDuration: true,
      });
      expect(p.installBaseline({ ...baseline, durationBaseline })).toBe(true);
      p.observeBatch([view("new", 201)], 202);
      expect(p.read()).toMatchObject({ phase: "observed", views: 10 });
      expect(p.read()).not.toHaveProperty("totalDurationMs");
    }
  });
  it("rejects malformed, conflicting and uncovered duration facts independently of views", () => {
    const make = () =>
      createObservedOverviewViews({
        ...scope,
        tailFromMs: 100,
        endExclusiveMs: 200,
        observeDuration: true,
      });
    const source: RealtimeViewsBaseline = {
      ...baseline,
      durationBaseline: {
        totalDurationMs: 0,
        mutable: [
          ["a", 110, 0, null],
          ["b", 150, 0, null],
        ],
      },
    };
    for (const facts of [
      [["a", 110, -1]],
      [
        ["a", 110, 1],
        ["a", 110, 2],
      ],
      [["a", 111, 1]],
      [["uncovered", 10, 1]],
      Array.from({ length: 5001 }, (_, i) => ["pending-" + i, 151, 1]),
    ]) {
      const p = make();
      for (const fact of facts) p.observeDuration(fact);
      expect(p.installBaseline(source)).toBe(true);
      expect(p.read()).not.toHaveProperty("totalDurationMs");
      expect(p.read()).toMatchObject({ phase: "observed", views: 9 });
    }
    const p = make();
    p.observeDuration(["outside-report", -1, 0]);
    expect(p.installBaseline(source)).toBe(true);
    expect(p.read()).not.toHaveProperty("totalDurationMs");
  });
  it("deduplicates visitors per bucket and moves existing sessions to earlier observed buckets", () => {
    const reducer = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    const fact = (
      id: string,
      at: number,
      visitorId: string,
      sessionId: string,
    ) => ({ ...view(id, at), visitorId, sessionId });
    const late = fact("late", 140, "v2", "s2");
    reducer.observeBatch([
      fact("a", 110, "v1", "s1"),
      late,
      late,
      fact("future", 200, "v3", "s3"),
    ]);
    expect(
      reducer.installBaseline({
        ...baseline,
        trend: [
          [0, 100, 7],
          [100, 150, 1],
          [150, 300, 1],
        ],
        distinct: { visitorIds: ["v1", "v2"], sessionIds: ["s1", "s2"] },
        identityTrend: {
          visitorIndicesByBucket: [[0, 1], [0], [1]],
          firstBucketBySession: [0, 2],
        },
      }),
    ).toBe(true);
    expect(reducer.readIdentityTrend()).toEqual([
      [0, 100, 2, 1],
      [100, 150, 2, 1],
      [150, 300, 1, 0],
    ]);
    expect(reducer.read()).toMatchObject({
      views: 10,
      distinct: { visitors: 2, sessions: 2 },
    });
    const before = reducer.readIdentityTrend();
    reducer.observeBatch([late, fact("again", 141, "v2", "s2")]);
    expect(reducer.readIdentityTrend()).toBe(before);
    reducer.advanceEnd(201);
    expect(reducer.readIdentityTrend()).toEqual([
      [0, 100, 2, 1],
      [100, 150, 2, 1],
      [150, 300, 2, 1],
    ]);
    expect(reducer.readIdentityTrend()?.[0]).toBe(before?.[0]);
    expect(reducer.read()).toMatchObject({
      views: 12,
      distinct: { visitors: 3, sessions: 3 },
    });
    reducer.observeBatch([fact("again", 141, "wrong", "s2")]);
    expect(reducer.readIdentityTrend()).toBeNull();
    expect(reducer.readTrend()).not.toBeNull();
  });
  it("keeps scalar history and updates only active visitor buckets using shared session membership", () => {
    const reducer = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    const global = buildRealtimeBloomDistinct(
      new Set(["v1", "v2"]),
      new Map([
        ["s1", 7],
        ["s2", 2],
      ]),
      9,
      0,
    )!;
    const filter = (id: string) =>
      buildRealtimeBloomDistinct(new Set([id]), new Map(), 1, 0)!;
    const source: RealtimeViewsBaseline = {
      ...baseline,
      trend: [
        [0, 100, 7],
        [100, 150, 1],
        [150, 300, 1],
      ],
      bloomDistinct: global,
      activeIdentityTrend: {
        counts: [
          [2, 1],
          [1, 0],
          [1, 1],
        ],
        active: [
          [1, filter("v1")],
          [2, filter("v2")],
        ],
      },
    };
    expect(reducer.installBaseline(source)).toBe(true);
    const fact = (
      id: string,
      at: number,
      visitorId: string,
      sessionId: string,
    ) => ({ ...view(id, at), visitorId, sessionId });
    expect(reducer.readIdentityTrend()).toEqual([
      [0, 100, 2, 1],
      [100, 150, 1, 0],
      [150, 300, 1, 1],
    ]);
    const historical = reducer.readIdentityTrend()?.[0];
    const old = fact("c", 140, "v2", "s2");
    const fresh = fact("d", 180, "v3", "s3");
    reducer.observeBatch([old, old, fresh, fresh]);
    expect(reducer.readIdentityTrend()).toEqual([
      [0, 100, 2, 1],
      [100, 150, 2, 0],
      [150, 300, 2, 2],
    ]);
    reducer.observeBatch([fact("e", 145, "v3", "s3")]);
    expect(reducer.readIdentityTrend()).toEqual([
      [0, 100, 2, 1],
      [100, 150, 3, 1],
      [150, 300, 2, 1],
    ]);
    expect(reducer.readIdentityTrend()?.[0]).toBe(historical);
    expect(reducer.read()).toMatchObject({
      views: 12,
      distinct: { visitors: 3, sessions: 3 },
    });
    const invalid = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    expect(
      invalid.installBaseline({
        ...source,
        activeIdentityTrend: {
          ...source.activeIdentityTrend!,
          active: [[1, filter("v1")]],
        },
      }),
    ).toBe(true);
    expect(invalid.readIdentityTrend()).toBeNull();
    expect(invalid.read()).toMatchObject({
      views: 9,
      distinct: { visitors: 2, sessions: 2 },
    });
  });
  it("retracts bounces in their original session bucket, on exact and recent Bloom paths", () => {
    for (const approximate of [false, true]) {
      const p = createObservedOverviewViews({
        siteId: "s",
        fromMs: 0,
        tailFromMs: 100,
        endExclusiveMs: 200,
      });
      const members = new Set(["v1", "v2"]),
        sessions = new Map([
          ["s1", 1],
          ["s2", 8],
        ]);
      const filter = (id: string) =>
        buildRealtimeBloomDistinct(new Set([id]), new Map(), 1, 0)!;
      const exact = {
        distinct: {
          visitorIds: ["v1", "v2"],
          sessionIds: ["s1", "s2"],
          singlePageSessionIndices: [0],
        },
        identityTrend: {
          visitorIndicesByBucket: [[0, 1], [1], [1]],
          firstBucketBySession: [0, 0],
        },
        bounceTrend: { counts: [1, 0, 0] },
      };
      const large = {
        bloomDistinct: buildRealtimeBloomDistinct(members, sessions, 9, 1)!,
        activeIdentityTrend: {
          counts: [
            [2, 2],
            [1, 0],
            [1, 0],
          ] as const,
          active: [
            [1, filter("v2")],
            [2, filter("v2")],
          ] as const,
        },
        bounceTrend: {
          counts: [1, 0, 0],
          recentSingletons: [[0, filter("s1")]] as const,
        },
      };
      expect(
        p.installBaseline({
          ...baseline,
          trend: [
            [0, 100, 7],
            [100, 150, 1],
            [150, 300, 1],
          ],
          ...(approximate ? large : exact),
        }),
      ).toBe(true);
      const fact = (
        id: string,
        at: number,
        visitorId: string,
        sessionId: string,
      ) => ({ ...view(id, at), visitorId, sessionId });
      expect(p.readIdentityTrend()).toEqual([
        [0, 100, 2, 2, 1],
        [100, 150, 1, 0, 0],
        [150, 300, 1, 0, 0],
      ]);
      const old = fact("old-second", 180, "v1", "s1"),
        fresh = fact("fresh", 181, "v3", "s3");
      p.observeBatch([old, old, fresh, fresh]);
      expect(p.readIdentityTrend()?.map((row) => [row[3], row[4]])).toEqual([
        [2, 0],
        [0, 0],
        [1, 1],
      ]);
      expect(p.read()).toMatchObject({ distinct: { sessions: 3, bounces: 1 } });
      p.observeBatch([fact("fresh-earlier", 140, "v3", "s3")]);
      expect(p.readIdentityTrend()?.map((row) => [row[3], row[4]])).toEqual([
        [2, 0],
        [1, 0],
        [0, 0],
      ]);
      expect(p.read()).toMatchObject({ distinct: { sessions: 3, bounces: 0 } });
    }
  });
  it("drops only bounce trend if a cold singleton transition lacks its bucket", () => {
    const p = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    const f = buildRealtimeBloomDistinct(new Set(["v"]), new Map(), 1, 0)!;
    expect(
      p.installBaseline({
        ...baseline,
        trend: [
          [0, 100, 7],
          [100, 300, 2],
        ],
        bloomDistinct: buildRealtimeBloomDistinct(
          new Set(["v"]),
          new Map([["old", 1]]),
          9,
          1,
        )!,
        activeIdentityTrend: {
          counts: [
            [1, 1],
            [1, 0],
          ],
          active: [[1, f]],
        },
        bounceTrend: { counts: [1, 0], recentSingletons: [] },
      }),
    ).toBe(true);
    expect(p.readIdentityTrend()?.[0][4]).toBe(1);
    p.observeBatch([
      { ...view("next", 180), visitorId: "v", sessionId: "old" },
    ]);
    expect(p.readIdentityTrend()?.[0]).toEqual([0, 100, 1, 1]);
    expect(p.read()).toMatchObject({ distinct: { bounces: 0 } });
    expect(p.readTrend()).not.toBeNull();
  });
  it("rejects malformed bucket membership without losing valid views or totals", () => {
    const variants = [
      { visitorIndicesByBucket: [[0], [0], [1]], firstBucketBySession: [0, 3] },
      { visitorIndicesByBucket: [[0], [0], [0]], firstBucketBySession: [0, 2] },
      {
        visitorIndicesByBucket: [[0], [0, 0], [1]],
        firstBucketBySession: [0, 2],
      },
      {
        visitorIndicesByBucket: [[0, 1], [0], [1]],
        firstBucketBySession: [1, 1],
      },
    ];
    for (const identityTrend of variants) {
      const reducer = createObservedOverviewViews({
        siteId: "s",
        fromMs: 0,
        tailFromMs: 100,
        endExclusiveMs: 200,
      });
      expect(
        reducer.installBaseline({
          ...baseline,
          trend: [
            [0, 100, 7],
            [100, 150, 1],
            [150, 200, 1],
          ],
          distinct: { visitorIds: ["v1", "v2"], sessionIds: ["s1", "s2"] },
          identityTrend,
        }),
      ).toBe(true);
      expect(reducer.readIdentityTrend()).toBeNull();
      expect(reducer.readTrend()).not.toBeNull();
      expect(reducer.read()).toMatchObject({
        views: 9,
        distinct: { visitors: 2, sessions: 2 },
      });
    }
  });
  it("merges all low-cardinality historical candidates with only additional accepted visits", () => {
    const reducer = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
      observeDimensions: true,
    });
    const fact = (id: string, at: number, country: string) => ({
      ...view(id, at),
      pathname: "/x",
      referrerHost: "",
      country,
      deviceType: "desktop",
    });
    reducer.observeBatch([
      fact("a", 110, "JP"),
      fact("new", 170, "JP"),
      fact("new", 170, "JP"),
      fact("future", 200, "US"),
    ]);
    expect(
      reducer.installBaseline({
        ...baseline,
        dimensions: {
          country: [
            ["US", 5],
            ["JP", 4],
          ],
          deviceType: [
            ["desktop", 7],
            ["mobile", 2],
          ],
        },
      }),
    ).toBe(true);
    expect(reducer.readDimensions()?.totals).toEqual({
      country: [
        ["JP", 5],
        ["US", 5],
      ],
      deviceType: [
        ["desktop", 8],
        ["mobile", 2],
      ],
    });
    expect(reducer.readDimensions()?.country).toEqual([["JP", 1]]);
    reducer.advanceEnd(201);
    expect(reducer.readDimensions()?.totals).toEqual({
      country: [
        ["US", 6],
        ["JP", 5],
      ],
      deviceType: [
        ["desktop", 9],
        ["mobile", 2],
      ],
    });
    expect(reducer.read()).toMatchObject({
      phase: "observed",
      views: 11,
      additionalViews: 2,
    });
    reducer.dispose();
    expect(reducer.readDimensions()).toBeNull();
  });
  it("omits malformed historical dimensions but retains additional rankings", () => {
    for (const dimensions of [
      { country: [["JP", 8]], deviceType: [["desktop", 9]] },
      {
        country: [
          ["JP", 4],
          ["JP", 5],
        ],
        deviceType: [["desktop", 9]],
      },
      { country: [[" JP ", 9]], deviceType: [["desktop", 9]] },
      { country: [["JP", 9]], deviceType: [["desktop", 0]] },
    ]) {
      const reducer = createObservedOverviewViews({
        siteId: "s",
        fromMs: 0,
        tailFromMs: 100,
        endExclusiveMs: 200,
        observeDimensions: true,
      });
      expect(
        reducer.installBaseline({
          ...baseline,
          dimensions: dimensions as unknown as NonNullable<
            RealtimeViewsBaseline["dimensions"]
          >,
        }),
      ).toBe(true);
      reducer.observeBatch([
        {
          ...view("c", 160),
          pathname: "/x",
          referrerHost: "",
          country: "JP",
          deviceType: "desktop",
        },
      ]);
      expect(reducer.readDimensions()?.country).toEqual([["JP", 1]]);
      expect(reducer.readDimensions()?.totals).toBeUndefined();
      expect(reducer.read()).toMatchObject({ phase: "observed", views: 10 });
    }
  });
  it("projects only additional unique pageviews into bounded dimension rankings", () => {
    const reducer = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
      observeDimensions: true,
    });
    const fact = (id: string, at: number, path: string) => ({
      ...view(id, at),
      pathname: path,
      referrerHost: "",
      country: "JP",
      deviceType: "desktop",
    });
    reducer.observeBatch([
      fact("a", 110, "/persisted"),
      fact("c", 160, "/new"),
      fact("c", 160, "/new"),
      fact("d", 200, "/future"),
    ]);
    expect(reducer.readDimensions()).toBeNull();
    expect(reducer.installBaseline(baseline)).toBe(true);
    expect(reducer.readDimensions()).toEqual({
      pathname: [["/new", 1]],
      referrerHost: [["", 1]],
      country: [["JP", 1]],
      deviceType: [["desktop", 1]],
    });
    const before = reducer.readDimensions();
    reducer.observeBatch([
      fact("a", 110, "/changed-persisted"),
      fact("c", 160, "/new"),
      { ...fact("x", 170, "/custom"), eventKind: "custom_event" },
    ]);
    expect(reducer.readDimensions()).toBe(before);
    reducer.advanceEnd(201);
    expect(reducer.readDimensions()?.pathname).toEqual([
      ["/future", 1],
      ["/new", 1],
    ]);
    reducer.observeBatch([fact("e", 180, "/new")]);
    expect(reducer.readDimensions()?.pathname).toEqual([
      ["/new", 2],
      ["/future", 1],
    ]);
    expect(reducer.read()).toMatchObject({
      phase: "observed",
      additionalViews: 3,
    });
    reducer.observeBatch([fact("e", 180, "/conflict")]);
    expect(reducer.readDimensions()?.completeTotals).toBeUndefined();
    expect(reducer.readDimensions()?.pathname).toEqual([]);
    expect(reducer.readDimensions()?.afterCut?.rows.path).toEqual([
      ["/future", 1],
    ]);
    expect(reducer.read()).toMatchObject({
      phase: "observed",
      additionalViews: 3,
    });
  });
  it("captures post-cut dimensions once and independently from the historical tail", () => {
    const p = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
      observeDimensions: true,
    });
    const fact = (id: string, at: number) => ({
      ...view(id, at),
      pathname: "/docs",
      queryString: "?lang=ja",
      title: "Docs",
      hostname: "example.com",
      referrerHost: "google.com",
      referrerUrl: "https://google.com/",
      country: "JP",
      regionCode: "13",
      region: "Tokyo",
      city: "Tokyo",
      deviceType: "mobile",
      browser: "Safari",
      os: "iOS",
      osVersion: "27",
      language: "ja",
      screenWidth: 390,
      screenHeight: 844,
      continent: "AS",
      timezone: "Asia/Tokyo",
      organization: "ISP",
    });
    p.observeBatch([
      fact("a", 110),
      fact("prior", 199),
      fact("next", 200),
      fact("next", 200),
    ]);
    expect(p.installBaseline(baseline)).toBe(true);
    expect(p.readDimensions()?.afterCut).toBeUndefined();
    p.advanceEnd(201);
    const first = p.readDimensions()?.afterCut;
    expect(first?.fromMs).toBe(200);
    expect(first?.rows).toEqual({
      path: [["/docs", 1]],
      query: [["?lang=ja", 1]],
      title: [["Docs", 1]],
      hostname: [["example.com", 1]],
      domain: [["google.com", 1]],
      link: [["https://google.com/", 1]],
      channel: [["organic_search", 1]],
      country: [["JP", 1]],
      region: [["JP::13::Tokyo", 1]],
      city: [["JP::13::Tokyo::Tokyo", 1]],
      deviceType: [["mobile", 1]],
      browser: [["Safari", 1]],
      osVersion: [["iOS 27", 1]],
      language: [["ja", 1]],
      screenSize: [["390x844", 1]],
      continent: [["AS", 1]],
      timezone: [["Asia/Tokyo", 1]],
      organization: [["ISP", 1]],
    });
    p.observeBatch([fact("next", 200)]);
    expect(p.readDimensions()?.afterCut).toBe(first);
    p.invalidate("gap");
    expect(p.readDimensions()).toBeNull();
  });
  it("shares the report visitor membership across hot dimension rows, including buffered activations", () => {
    const p = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
      observeDimensions: true,
    });
    const fact = (
      id: string,
      at: number,
      visitorId: string,
      pathname: string,
    ) => ({
      ...view(id, at),
      visitorId,
      sessionId: "s-" + visitorId,
      pathname,
      referrerHost: "",
      country: "JP",
      deviceType: "mobile",
      latitude: 35.1,
      longitude: 139.1,
    });
    p.observeBatch([
      fact("x", 200, "new", "/a"),
      fact("x", 200, "new", "/a"),
      fact("y", 201, "old", "/a"),
    ]);
    p.advanceEnd(202);
    expect(
      p.installBaseline({
        ...baseline,
        distinct: { visitorIds: ["old"], sessionIds: ["s-old"] },
      }),
    ).toBe(true);
    expect(p.readDimensions()?.afterCut?.visitorRows?.path).toEqual([
      ["/a", 2, 1],
    ]);
    expect(p.readDimensions()?.afterCut?.points?.[0].pointCount).toBe(2);
    p.observeBatch([fact("z", 201, "new", "/b"), fact("w", 201, "new", "/a")]);
    expect(p.readDimensions()?.afterCut?.visitorRows?.path).toEqual([
      ["/a", 2, 1],
      ["/b", 1, 1],
    ]);
    expect(p.readDimensions()?.afterCut?.points?.[0].pointCount).toBe(4);
    expect(p.read()).toMatchObject({ views: 13, distinct: { visitors: 2 } });
  });
  it("revises session paths from the fixed cut while preserving additive page counts", () => {
    const p = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
      observeDimensions: true,
    });
    const fact = (
      id: string,
      at: number,
      sessionId: string,
      pathname: string,
    ) => ({
      ...view(id, at),
      sessionId,
      visitorId: "v-" + sessionId,
      pathname,
    });
    p.observeBatch([
      fact("x", 201, "old", "/new"),
      fact("x", 201, "old", "/new"),
      fact("y", 202, "fresh", "/first"),
    ]);
    p.advanceEnd(203);
    expect(
      p.installBaseline({
        ...baseline,
        distinct: {
          visitorIds: ["v-old", "v-missing"],
          sessionIds: ["old", "missing"],
        },
        sessionPathSeed: [["old", [10, "a", "/home"], [150, "b", "/last"]]],
      }),
    ).toBe(true);
    p.observeBatch(
      [fact("z", 204, "fresh", "/last"), fact("w", 205, "missing", "/unknown")],
      206,
    );
    expect(p.readDimensions()?.afterCut?.sessionPaths).toEqual({
      entry: [["/first", 1]],
      exit: [["/new", 1]],
    });
    expect(p.readDimensions()?.afterCut?.rows.path).toEqual([
      ["/new", 1],
      ["/first", 1],
      ["/last", 1],
      ["/unknown", 1],
    ]);
    p.invalidate("gap");
    expect(p.readDimensions()).toBeNull();
  });
  it("ranks all candidates before slicing and fails closed only for dimension overflow", () => {
    const reducer = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
      observeDimensions: true,
    });
    const fact = (id: string, path: string) => ({
      ...view(id, 160),
      pathname: path,
      referrerHost: "",
      country: "JP",
      deviceType: "desktop",
    });
    reducer.installBaseline(baseline);
    reducer.observeBatch(
      Array.from({ length: 10 }, (_, i) => fact("id" + i, "/path" + i)),
    );
    reducer.observeBatch([fact("winner", "/path9"), fact("winner2", "/path9")]);
    expect(reducer.readDimensions()?.pathname).toHaveLength(8);
    expect(reducer.readDimensions()?.pathname[0]).toEqual(["/path9", 3]);
    reducer.observeBatch(
      Array.from({ length: 1024 }, (_, i) => fact("extra" + i, "/extra" + i)),
    );
    expect(reducer.readDimensions()).toBeNull();
    expect(reducer.read()).toMatchObject({
      phase: "observed",
      additionalViews: 1036,
    });
    reducer.dispose();
    expect(reducer.readDimensions()).toBeNull();
  });
  it("unions distinct historical and observed identities without counting persisted visits or future events twice", () => {
    const session = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    const fact = (
      id: string,
      at: number,
      visitorId: string,
      sessionId: string,
    ) => ({ ...view(id, at), visitorId, sessionId });
    const overlap = fact("a", 110, "old", "old-session");
    const repeat = fact("c", 151, " old ", "old-session");
    const next = fact("d", 152, "new", "new-session");
    const future = fact("e", 200, "future", "new-session");
    session.observeBatch([overlap, repeat, next, next, future]);
    expect(
      session.installBaseline({
        ...baseline,
        distinct: {
          visitorIds: ["old", "historical"],
          sessionIds: ["old-session", "historical-session"],
        },
      }),
    ).toBe(true);
    expect(session.read()).toMatchObject({
      views: 11,
      additionalViews: 2,
      distinct: { visitors: 3, sessions: 3 },
    });
    session.advanceEnd(201);
    expect(session.read()).toMatchObject({
      views: 12,
      additionalViews: 3,
      distinct: { visitors: 4, sessions: 3 },
    });
    session.observeBatch([future, fact("f", 199, "old", "other-session")]);
    expect(session.read()).toMatchObject({
      views: 13,
      distinct: { visitors: 4, sessions: 4 },
    });
    session.observeBatch([fact("d", 152, "conflict", "new-session")]);
    expect(session.read()).toMatchObject({ views: 13, phase: "observed" });
    expect(session.read()).not.toHaveProperty("distinct");
  });
  it("updates bounces only for new unique visits and singleton-to-multiple transitions", () => {
    const session = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    const fact = (id: string, at: number, sessionId: string) => ({
      ...view(id, at),
      visitorId: "old",
      sessionId,
    });
    session.observeBatch([
      fact("a", 110, "single"),
      fact("c", 151, "single"),
      fact("c", 151, "single"),
      fact("future", 200, "new"),
    ]);
    expect(
      session.installBaseline({
        ...baseline,
        distinct: {
          visitorIds: ["old"],
          sessionIds: ["single", "multiple"],
          singlePageSessionIndices: [0],
        },
      }),
    ).toBe(true);
    expect(session.read()).toMatchObject({
      views: 10,
      distinct: { sessions: 2, bounces: 0, bounceRate: 0, viewsPerSession: 5 },
    });
    session.advanceEnd(201);
    expect(session.read()).toMatchObject({
      views: 11,
      distinct: {
        sessions: 3,
        bounces: 1,
        bounceRate: 1 / 3,
        viewsPerSession: 11 / 3,
      },
    });
    session.observeBatch([
      fact("future", 200, "new"),
      fact("d", 199, "new"),
      fact("e", 199, "multiple"),
      fact("f", 199, "another"),
    ]);
    expect(session.read()).toMatchObject({
      views: 14,
      distinct: {
        sessions: 4,
        bounces: 1,
        bounceRate: 1 / 4,
        viewsPerSession: 3.5,
      },
    });
    session.observeBatch([fact("f", 199, "conflict")]);
    expect(session.read()).not.toHaveProperty("distinct");
  });
  it("omits only bounces when singleton indices are malformed or absent and handles an empty baseline", () => {
    for (const indices of [
      undefined,
      [-1],
      [1],
      [0, 0],
      [0.5],
      ["0"],
      [],
      null,
    ]) {
      const session = createObservedOverviewViews({
        siteId: "s",
        fromMs: 0,
        tailFromMs: 100,
        endExclusiveMs: 200,
      });
      expect(
        session.installBaseline({
          ...baseline,
          historicalViews: 0,
          persistedTail: [["a", 110]],
          distinct: {
            visitorIds: ["v"],
            sessionIds: ["s"],
            singlePageSessionIndices: indices as number[] | undefined,
          },
        }),
      ).toBe(true);
      expect(session.read()).toMatchObject({
        views: 1,
        distinct: { sessions: 1, visitors: 1, viewsPerSession: 1 },
      });
      expect(session.read()).not.toHaveProperty("distinct.bounces");
    }
    const empty = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    expect(
      empty.installBaseline({
        ...baseline,
        historicalViews: 0,
        persistedTail: [],
        distinct: {
          visitorIds: [],
          sessionIds: [],
          singlePageSessionIndices: [],
        },
      }),
    ).toBe(true);
    expect(empty.read()).toMatchObject({
      views: 0,
      distinct: {
        sessions: 0,
        bounces: 0,
        bounceRate: null,
        viewsPerSession: null,
      },
    });
  });
  it("retains repeated identities across 30,000 visits with exact conflict detection", () => {
    const reducer = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    const visitorId = "v".repeat(34),
      sessionId = "s".repeat(34);
    const fact = (i: number) => ({
      ...view("p" + i, 199),
      visitorId,
      sessionId,
    });
    const candidate = {
      ...baseline,
      historicalViews: 1,
      persistedTail: [],
      trend: [[0, 300, 1]] as const,
      distinct: {
        visitorIds: [visitorId],
        sessionIds: [sessionId],
        singlePageSessionIndices: [0],
      },
      identityTrend: {
        visitorIndicesByBucket: [[0]],
        firstBucketBySession: [0],
      },
    };
    reducer.observeBatch(Array.from({ length: 1000 }, (_, i) => fact(i)));
    expect(reducer.installBaseline(candidate)).toBe(true);
    for (let i = 1000; i < 30000; i += 1000)
      reducer.observeBatch(Array.from({ length: 1000 }, (_, j) => fact(i + j)));
    expect(reducer.read()).toMatchObject({
      views: 30001,
      additionalViews: 30000,
      distinct: { visitors: 1, sessions: 1, bounces: 0 },
    });
    expect(reducer.readIdentityTrend()).toEqual([[0, 300, 1, 1]]);
    reducer.observeBatch([fact(0), fact(29999)]);
    expect(reducer.read()).toMatchObject({
      views: 30001,
      distinct: { visitors: 1, sessions: 1 },
    });
    reducer.observeBatch([{ ...fact(0), visitorId: "conflict" }]);
    expect(reducer.read()).not.toHaveProperty("distinct");
    expect(reducer.readIdentityTrend()).toBeNull();
    expect(reducer.readTrend()).toEqual([[0, 300, 30001]]);
    reducer.observeBatch([fact(30000)]);
    expect(reducer.read()).toMatchObject({
      phase: "invalid",
      reason: "budget",
    });
  });
  it("keeps visitor and session dictionaries separate, including zero-valued empty pairs and future facts", () => {
    const reducer = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    const fact = (
      id: string,
      at: number,
      visitorId: string,
      sessionId: string,
    ) => ({ ...view(id, at), visitorId, sessionId });
    const empty = fact("empty", 170, "", ""),
      same = fact("same", 180, "same", "same"),
      future = fact("future", 200, "other", "same");
    reducer.observeBatch([empty, empty, same, future]);
    expect(
      reducer.installBaseline({
        ...baseline,
        historicalViews: 0,
        persistedTail: [],
        distinct: {
          visitorIds: [],
          sessionIds: [],
          singlePageSessionIndices: [],
        },
      }),
    ).toBe(true);
    expect(reducer.read()).toMatchObject({
      views: 2,
      distinct: { visitors: 1, sessions: 1, bounces: 1 },
    });
    reducer.advanceEnd(201);
    expect(reducer.read()).toMatchObject({
      views: 3,
      distinct: { visitors: 2, sessions: 1, bounces: 0 },
    });
    reducer.observeBatch([empty, same, future]);
    expect(reducer.read()).toMatchObject({
      views: 3,
      distinct: { visitors: 2, sessions: 1 },
    });
    reducer.observeBatch([{ ...empty, sessionId: "different" }]);
    expect(reducer.read()).not.toHaveProperty("distinct");
  });
  it("merges a packed cold history beyond the old dictionary limit without double-counting or losing bounce transitions", () => {
    const uuid = (i: number) =>
      "00000000-0000-4000-8000-" + i.toString(16).padStart(12, "0");
    const sha = (i: number) => i.toString(16).padStart(64, "0");
    const visitors = new Set(Array.from({ length: 7000 }, (_, i) => uuid(i)));
    const sessions = new Map(
      Array.from({ length: 7000 }, (_, i) => [sha(i), i % 2 ? 2 : 1]),
    );
    const packed = packRealtimeDistinct(visitors, sessions, 10500, 3500)!;
    expect(packed).not.toBeNull();
    const reducer = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    const fact = (
      id: string,
      at: number,
      visitorId: string,
      sessionId: string,
    ) => ({ ...view(id, at), visitorId, sessionId });
    const repeated = fact("existing", 150, uuid(42), sha(42));
    const persisted = fact("persisted", 120, uuid(44), sha(44));
    reducer.observeBatch([
      persisted,
      repeated,
      repeated,
      fact("future", 200, uuid(7000), sha(7000)),
    ]);
    expect(
      reducer.installBaseline({
        ...baseline,
        historicalViews: 10499,
        persistedTail: [["persisted", 120]],
        packedDistinct: packed,
      }),
    ).toBe(true);
    expect(reducer.read()).toMatchObject({
      views: 10501,
      distinct: { visitors: 7000, sessions: 7000, bounces: 3499 },
    });
    reducer.advanceEnd(201);
    expect(reducer.read()).toMatchObject({
      views: 10502,
      distinct: { visitors: 7001, sessions: 7001, bounces: 3500 },
    });
    reducer.observeBatch([
      fact("second", 200, uuid(7000), sha(7000)),
      fact("third", 200, uuid(42), sha(42)),
    ]);
    expect(reducer.read()).toMatchObject({
      views: 10504,
      distinct: {
        visitors: 7001,
        sessions: 7001,
        bounces: 3499,
        viewsPerSession: 10504 / 7001,
        bounceRate: 3499 / 7001,
      },
    });
    reducer.observeBatch([fact("second", 200, "conflict", sha(7000))]);
    expect(reducer.read()).not.toHaveProperty("distinct");
  });

  it("validates packed canonical bytes, ordering, singleton bits and exact identity equality", () => {
    const uuid = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const sha = "a".repeat(64);
    const packed = packRealtimeDistinct(
      new Set([uuid, sha]),
      new Map([[sha, 1]]),
      2,
      1,
    )!;
    const cold = openPackedRealtimeDistinct(packed, 2)!;
    expect(cold.hasVisitor(uuid)).toBe(true);
    expect(cold.hasVisitor(uuid.toUpperCase())).toBe(false);
    expect(cold.hasVisitor(sha)).toBe(true);
    expect(cold.hasVisitor("b".repeat(64))).toBe(false);
    expect(cold.observeSession(sha)).toBe(true);
    expect(cold.observeSession(sha)).toBe(false);
    expect(cold.observeSession("b".repeat(64))).toBeNull();
    expect(
      packRealtimeDistinct(new Set(["custom-id"]), new Map(), 1, 0),
    ).toBeNull();
    expect(
      packRealtimeDistinct(new Set(), new Map([[sha, -1]]), 1, 0),
    ).toBeNull();
    expect(
      packRealtimeDistinct(new Set(), new Map([[sha, 1]]), 1, 0),
    ).toBeNull();
    for (const bad of [
      { ...packed, encoding: "other" },
      { ...packed, visitorUuids: "not base64" },
      { ...packed, visitorUuids: packed.visitorUuids + "\n" },
      { ...packed, visitorHashes: btoa(atob(packed.visitorHashes).repeat(2)) },
      { ...packed, singletonBits: btoa(String.fromCharCode(129)) },
      { ...packed, singletonBits: "" },
      { ...packed, sessionHashes: btoa("a") },
    ]) {
      const reducer = createObservedOverviewViews({
        siteId: "s",
        fromMs: 0,
        tailFromMs: 100,
        endExclusiveMs: 200,
      });
      expect(
        reducer.installBaseline({
          ...baseline,
          historicalViews: 2,
          persistedTail: [],
          packedDistinct: bad as typeof packed,
        }),
      ).toBe(true);
      expect(reducer.read()).toMatchObject({ views: 2, phase: "observed" });
      expect(reducer.read()).not.toHaveProperty("distinct");
    }
  });
  it("preserves event-only zero-visit identities and handles 0->1->2 realtime session transitions for distinct and packedDistinct", () => {
    const visitVisitor = "11111111-1111-4111-8111-111111111111";
    const eventVisitor = "22222222-2222-4222-8222-222222222222";
    const visitSession = "1".repeat(64);
    const eventSession = "2".repeat(64);
    const newVisitor = "33333333-3333-4333-8333-333333333333";
    const newSession = "3".repeat(64);
    const packed = packRealtimeDistinct(
      new Set([visitVisitor, eventVisitor]),
      new Map([
        [visitSession, 1],
        [eventSession, 0],
      ]),
      1,
      1,
    );
    expect(packed).not.toBeNull();
    expect(packed?.zeroVisitBits).toBeTruthy();

    for (const mode of ["distinct", "packed"] as const) {
      const reducer = createObservedOverviewViews({
        siteId: "s",
        fromMs: 0,
        tailFromMs: 100,
        endExclusiveMs: 200,
      });
      const installed = reducer.installBaseline({
        ...baseline,
        historicalViews: 1,
        persistedTail: [],
        ...(mode === "distinct"
          ? {
              distinct: {
                visitorIds: [visitVisitor, eventVisitor],
                sessionIds: [visitSession, eventSession],
                singlePageSessionIndices: [0],
                zeroVisitSessionIndices: [1],
              },
            }
          : {
              packedDistinct: packed!,
            }),
      });
      expect(installed).toBe(true);
      expect(reducer.read()).toMatchObject({
        views: 1,
        phase: "observed",
        distinct: {
          visitors: 2,
          sessions: 2,
          bounces: 1,
        },
      });

      // 1st realtime pageview for the zero-visit session: 0 -> 1 (bounce +1, no new visitor/session)
      reducer.observeBatch([
        {
          ...view("live-1", 110),
          visitorId: eventVisitor,
          sessionId: eventSession,
        },
      ]);
      expect(reducer.read()).toMatchObject({
        views: 2,
        distinct: {
          visitors: 2,
          sessions: 2,
          bounces: 2,
        },
      });

      // 2nd realtime pageview for that session: 1 -> 2 (bounce -1)
      reducer.observeBatch([
        {
          ...view("live-2", 120),
          visitorId: eventVisitor,
          sessionId: eventSession,
        },
      ]);
      expect(reducer.read()).toMatchObject({
        views: 3,
        distinct: {
          visitors: 2,
          sessions: 2,
          bounces: 1,
        },
      });

      // Brand-new visitor + session still increments visitors, sessions, bounces
      reducer.observeBatch([
        {
          ...view("live-3", 130),
          visitorId: newVisitor,
          sessionId: newSession,
        },
      ]);
      expect(reducer.read()).toMatchObject({
        views: 4,
        distinct: {
          visitors: 3,
          sessions: 3,
          bounces: 2,
        },
      });
    }

    // Bloom distinct path also preserves zero-visit sessions across 0 -> 1 -> 2 transitions.
    const bloom = buildRealtimeBloomDistinct(
      new Set([visitVisitor, eventVisitor]),
      new Map([
        [visitSession, 1],
        [eventSession, 0],
      ]),
      1,
      1,
    );
    expect(bloom).not.toBeNull();
    const bloomReducer = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    expect(
      bloomReducer.installBaseline({
        ...baseline,
        historicalViews: 1,
        persistedTail: [],
        bloomDistinct: bloom!,
      }),
    ).toBe(true);
    expect(bloomReducer.read()).toMatchObject({
      views: 1,
      distinct: { visitors: 2, sessions: 2, bounces: 1 },
    });
    bloomReducer.observeBatch([
      {
        ...view("bloom-live-1", 110),
        visitorId: eventVisitor,
        sessionId: eventSession,
      },
    ]);
    expect(bloomReducer.read()).toMatchObject({
      views: 2,
      distinct: { visitors: 2, sessions: 2, bounces: 2 },
    });
    bloomReducer.observeBatch([
      {
        ...view("bloom-live-2", 120),
        visitorId: eventVisitor,
        sessionId: eventSession,
      },
    ]);
    expect(bloomReducer.read()).toMatchObject({
      views: 3,
      distinct: { visitors: 2, sessions: 2, bounces: 1 },
    });

    // Invalid zeroVisitSessionIndices (out-of-bounds or overlapping singlePageSessionIndices) drop bounce tracking.
    for (const badZeroIndices of [[99], [0]] as const) {
      const invalidReducer = createObservedOverviewViews({
        siteId: "s",
        fromMs: 0,
        tailFromMs: 100,
        endExclusiveMs: 200,
      });
      invalidReducer.installBaseline({
        ...baseline,
        historicalViews: 1,
        persistedTail: [],
        distinct: {
          visitorIds: [visitVisitor, eventVisitor],
          sessionIds: [visitSession, eventSession],
          singlePageSessionIndices: [0],
          zeroVisitSessionIndices: [...badZeroIndices],
        },
      });
      const snapshot = invalidReducer.read();
      expect(snapshot.phase).toBe("observed");
      if (snapshot.phase === "observed") {
        expect(snapshot.distinct).toMatchObject({
          visitors: 2,
          sessions: 2,
        });
        expect(snapshot.distinct?.bounces).toBeUndefined();
      }
    }
  });
  it("retains exact SQL starting counts and applies bounded probabilistic session transitions only once", () => {
    const visitors = new Set(Array.from({ length: 5000 }, (_, i) => "v-" + i));
    const sessions = new Map(
      Array.from({ length: 5000 }, (_, i) => ["s-" + i, i % 2 ? 2 : 1]),
    );
    const bloom = buildRealtimeBloomDistinct(visitors, sessions, 7500, 2500)!;
    const cold = openRealtimeBloomDistinct(bloom, 7500)!;
    expect(cold).toMatchObject({
      visitorCount: 5000,
      sessionCount: 5000,
      bounces: 2500,
      approximate: true,
    });
    const oldSingle = [...sessions].find(
      ([id, n]) => n === 1 && cold.classifySession(id) === "single",
    )![0];
    const oldMulti = "s-1";
    let index = 5000;
    while (
      cold.hasVisitor("v-" + index) ||
      cold.classifySession("s-" + index) !== null
    )
      index++;
    const newV = "v-" + index,
      newS = "s-" + index;
    const reducer = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    expect(
      reducer.installBaseline({
        ...baseline,
        historicalViews: 7500,
        persistedTail: [],
        bloomDistinct: bloom,
      }),
    ).toBe(true);
    expect(reducer.read()).toMatchObject({
      views: 7500,
      distinct: {
        visitors: 5000,
        sessions: 5000,
        bounces: 2500,
        approximate: true,
      },
    });
    const fact = (id: string, visitorId: string, sessionId: string) => ({
      ...view(id, 150),
      visitorId,
      sessionId,
    });
    const a = fact("a", "v-0", oldSingle);
    reducer.observeBatch([
      a,
      a,
      fact("b", "v-0", oldSingle),
      fact("c", "v-1", oldMulti),
    ]);
    expect(reducer.read()).toMatchObject({
      views: 7503,
      distinct: { visitors: 5000, sessions: 5000, bounces: 2499 },
    });
    reducer.observeBatch([fact("d", newV, newS)]);
    expect(reducer.read()).toMatchObject({
      views: 7504,
      distinct: { visitors: 5001, sessions: 5001, bounces: 2500 },
    });
    reducer.observeBatch([fact("e", newV, newS)]);
    expect(reducer.read()).toMatchObject({
      views: 7505,
      distinct: { visitors: 5001, sessions: 5001, bounces: 2499 },
    });
  });
  it("validates Bloom capacity, has no false negatives and measures bounded false positives", () => {
    const n = 40000;
    const ids = new Set(
      Array.from({ length: n }, (_, i) => "historical-visitor-" + i),
    );
    const sessions = new Map(
      Array.from({ length: n }, (_, i) => [
        "historical-session-" + i,
        i % 2 ? 2 : 1,
      ]),
    );
    const bloom = buildRealtimeBloomDistinct(ids, sessions, n * 1.5, n / 2)!;
    expect(bloom).not.toBeNull();
    expect(
      buildRealtimeBloomDistinct(ids, sessions, n * 1.5, n / 2, 100),
    ).toBeNull();
    expect(
      buildRealtimeBloomDistinct(ids, sessions, n * 1.5, n / 2 - 1),
    ).toBeNull();
    const index = openRealtimeBloomDistinct(bloom, n * 1.5)!;
    expect(index).not.toBeNull();
    for (const id of ids)
      if (!index.hasVisitor(id)) throw Error("visitor false negative");
    for (const id of sessions.keys())
      if (index.classifySession(id) === null)
        throw Error("session false negative");
    let fpVisitor = 0,
      fpSession = 0,
      maskedSingleton = 0;
    for (let i = 0; i < n; i++) {
      if (index.hasVisitor("future-visitor-" + i)) fpVisitor++;
      if (index.classifySession("future-session-" + i) !== null) fpSession++;
      if (
        i % 2 === 0 &&
        index.classifySession("historical-session-" + i) !== "single"
      )
        maskedSingleton++;
    }
    expect(fpVisitor / n).toBeLessThan(0.01);
    expect(fpSession / n).toBeLessThan(0.02);
    expect(maskedSingleton / (n / 2)).toBeLessThan(0.01);
    expect(
      openRealtimeBloomDistinct(
        { ...bloom, visitors: { ...bloom.visitors, bits: "bad" } },
        n * 1.5,
      ),
    ).toBeNull();
    expect(
      openRealtimeBloomDistinct(
        {
          ...bloom,
          singletonSessions: { ...bloom.singletonSessions, count: n * 2 },
        },
        n * 1.5,
      ),
    ).toBeNull();
    expect(
      openRealtimeBloomDistinct(
        {
          ...bloom,
          visitors: {
            ...bloom.visitors,
            bits: btoa(String.fromCharCode(255).repeat(n * 1.5)),
          },
        },
        n * 1.5,
      ),
    ).toBeNull();
  });
  it("uses exact report totals with a smaller recent membership baseline", () => {
    const bloom = buildRealtimeRecentBloomDistinct(
      new Set(["recent"]),
      new Map([["single", 1]]),
      12000,
      {
        visitors: 9000,
        sessions: 10000,
        bounces: 8000,
        visitorFromMs: 10,
        sessionFromMs: 80,
      },
      1024,
    )!;
    const cold = openRealtimeBloomDistinct(bloom, 12000)!;
    expect(cold).toMatchObject({
      visitorCount: 9000,
      sessionCount: 10000,
      bounces: 8000,
      transitionLimit: 1,
    });
    const reducer = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    expect(
      reducer.installBaseline({
        ...baseline,
        historicalViews: 12000,
        persistedTail: [],
        bloomDistinct: bloom,
      }),
    ).toBe(true);
    const event = {
      ...view("new", 150),
      visitorId: "recent",
      sessionId: "single",
    };
    reducer.observeBatch([event, event, { ...event, visitId: "newer" }]);
    expect(reducer.read()).toMatchObject({
      views: 12002,
      distinct: {
        visitors: 9000,
        sessions: 10000,
        bounces: 7999,
        approximate: true,
      },
    });
    expect(
      openRealtimeBloomDistinct(
        { ...bloom, totals: { ...bloom.totals!, bounces: 0 } },
        12000,
      ),
    ).toBeNull();
  });
  it("counts future and historical dictionary entries toward the same hard unique and byte budgets", () => {
    const make = () =>
      createObservedOverviewViews({
        siteId: "s",
        fromMs: 0,
        tailFromMs: 100,
        endExclusiveMs: 200,
      });
    const reducer = make();
    const ids = Array.from({ length: 5000 }, (_, i) => "id-" + i);
    expect(
      reducer.installBaseline({
        ...baseline,
        historicalViews: 5000,
        persistedTail: [],
        distinct: { visitorIds: ids, sessionIds: ids },
      }),
    ).toBe(true);
    reducer.observeBatch([
      { ...view("future", 200), visitorId: "new", sessionId: ids[0] },
    ]);
    expect(reducer.read()).toMatchObject({ views: 5000, phase: "observed" });
    expect(reducer.read()).not.toHaveProperty("distinct");
    reducer.advanceEnd(201);
    expect(reducer.read()).toMatchObject({ views: 5001, phase: "observed" });
    const bytes = make();
    // Exactly 1 MiB including a 16-byte dictionary charge and 16-byte pair charge.
    const large = "v".repeat((1024 * 1024 - 32) / 2);
    expect(
      bytes.installBaseline({
        ...baseline,
        historicalViews: 1,
        persistedTail: [],
        distinct: { visitorIds: [large], sessionIds: [] },
      }),
    ).toBe(true);
    bytes.observeBatch([
      { ...view("first", 199), visitorId: large, sessionId: "" },
    ]);
    expect(bytes.read()).toMatchObject({
      views: 2,
      distinct: { visitors: 1, sessions: 0 },
    });
    bytes.observeBatch([
      { ...view("second", 199), visitorId: large, sessionId: "" },
    ]);
    expect(bytes.read()).toMatchObject({ views: 3, phase: "observed" });
    expect(bytes.read()).not.toHaveProperty("distinct");
  });
  it("fails closed for malformed or over-budget optional identity membership while retaining views", () => {
    for (const distinct of [
      { visitorIds: ["duplicate", "duplicate"], sessionIds: [] },
      { visitorIds: ["x".repeat(600000)], sessionIds: [] },
      { visitorIds: [" unnormalized "], sessionIds: [] },
    ]) {
      const session = createObservedOverviewViews({
        siteId: "s",
        fromMs: 0,
        tailFromMs: 100,
        endExclusiveMs: 200,
      });
      expect(session.installBaseline({ ...baseline, distinct })).toBe(true);
      expect(session.read()).toMatchObject({ phase: "observed", views: 9 });
      expect(session.read()).not.toHaveProperty("distinct");
    }
    const session = createObservedOverviewViews({
      siteId: "s",
      fromMs: 0,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    expect(
      session.installBaseline({
        ...baseline,
        distinct: { visitorIds: [], sessionIds: [] },
      }),
    ).toBe(true);
    session.observeBatch(
      Array.from({ length: 6000 }, (_, i) => ({
        ...view("new-" + i, 199),
        visitorId: "v-" + i,
        sessionId: "s-" + i,
      })),
    );
    expect(session.read()).toMatchObject({ phase: "observed", views: 6009 });
    expect(session.read()).not.toHaveProperty("distinct");
  });
  it("extends the observed trend across real DST day boundaries without requesting a new baseline", () => {
    // New York: spring-forward day has 23 hours; the following day has 24.
    const fromMs = Date.UTC(2026, 2, 7, 5);
    const march8 = Date.UTC(2026, 2, 8, 5);
    const march9 = Date.UTC(2026, 2, 9, 4);
    const march10 = Date.UTC(2026, 2, 10, 4);
    const endExclusiveMs = march8 - 60_000;
    const tailFromMs = endExclusiveMs - 60_000;
    const session = createObservedOverviewViews({
      siteId: "s",
      fromMs,
      tailFromMs,
      endExclusiveMs,
    });
    const initial: RealtimeViewsBaseline = {
      version: 1,
      siteId: "s",
      fromMs,
      tailFromMs,
      endExclusiveMs,
      capturedAtMs: endExclusiveMs,
      historicalViews: 4,
      persistedTail: [["persisted", tailFromMs]],
      trend: [[fromMs, march8, 5]],
      trendCalendar: { interval: "day", timeZone: "America/New_York" },
    };
    session.observeBatch([view("future", march8), view("future", march8)]);
    expect(session.installBaseline(initial)).toBe(true);
    const first = session.readTrend()!;
    session.advanceEnd(march8);
    expect(session.readTrend()).toBe(first);
    session.advanceEnd(march8 + 1);
    const second = session.readTrend()!;
    expect(second).toEqual([
      [fromMs, march8, 5],
      [march8, march9, 1],
    ]);
    expect(second[0]).toBe(first[0]);
    expect(march9 - march8).toBe(23 * 3_600_000);
    session.observeBatch(
      [view("next", march9), view("late", march8 - 1)],
      march9 + 1,
    );
    expect(session.readTrend()).toEqual([
      [fromMs, march8, 6],
      [march8, march9, 1],
      [march9, march10, 1],
    ]);
    expect(session.read()).toMatchObject({ phase: "observed", views: 8 });
    expect(first[0][2]).toBe(5);
  });

  it("extends a delayed baseline across the autumn DST boundary before publishing buffered facts", () => {
    const fromMs = Date.UTC(2026, 9, 31, 4),
      nov1 = Date.UTC(2026, 10, 1, 4),
      nov2 = Date.UTC(2026, 10, 2, 5);
    const endExclusiveMs = nov1 - 60_000,
      tailFromMs = endExclusiveMs - 60_000;
    const session = createObservedOverviewViews({
      siteId: "s",
      fromMs,
      tailFromMs,
      endExclusiveMs,
    });
    session.observeBatch(
      [view("first", nov1), view("second", nov1 + 24 * 3_600_000)],
      nov2,
    );
    expect(session.read()).toEqual({ phase: "collecting" });
    expect(
      session.installBaseline({
        version: 1,
        siteId: "s",
        fromMs,
        tailFromMs,
        endExclusiveMs,
        capturedAtMs: endExclusiveMs,
        historicalViews: 3,
        persistedTail: [],
        trend: [[fromMs, nov1, 3]],
        trendCalendar: { interval: "day", timeZone: "America/New_York" },
      }),
    ).toBe(true);
    expect(nov2 - nov1).toBe(25 * 3_600_000);
    expect(session.readTrend()).toEqual([
      [fromMs, nov1, 3],
      [nov1, nov2, 2],
    ]);
    expect(session.read()).toMatchObject({
      phase: "observed",
      views: 5,
      additionalViews: 2,
      endExclusiveMs: nov2,
    });
  });

  it("handles month boundaries and inserts empty observed buckets after a bounded jump", () => {
    const fromMs = Date.UTC(2026, 0, 1),
      feb = Date.UTC(2026, 1, 1),
      mar = Date.UTC(2026, 2, 1),
      apr = Date.UTC(2026, 3, 1);
    const endExclusiveMs = feb - 1000,
      tailFromMs = endExclusiveMs - 1000;
    const session = createObservedOverviewViews({
      siteId: "s",
      fromMs,
      tailFromMs,
      endExclusiveMs,
    });
    expect(
      session.installBaseline({
        version: 1,
        siteId: "s",
        fromMs,
        tailFromMs,
        endExclusiveMs,
        capturedAtMs: endExclusiveMs,
        historicalViews: 0,
        persistedTail: [],
        trend: [[fromMs, feb, 0]],
        trendCalendar: { interval: "month", timeZone: "UTC" },
      }),
    ).toBe(true);
    session.observeBatch([view("march", mar)], mar + 1);
    expect(session.readTrend()).toEqual([
      [fromMs, feb, 0],
      [feb, mar, 0],
      [mar, apr, 1],
    ]);
  });

  it("fails closed for mismatched calendars and bounded extension overflow while preserving observed totals", () => {
    const minute = 60000,
      fromMs = 0,
      endExclusiveMs = minute,
      tailFromMs = 0;
    const initial: RealtimeViewsBaseline = {
      version: 1,
      siteId: "s",
      fromMs,
      tailFromMs,
      endExclusiveMs,
      capturedAtMs: endExclusiveMs,
      historicalViews: 0,
      persistedTail: [],
      trend: [[0, minute, 0]],
      trendCalendar: { interval: "minute", timeZone: "UTC" },
    };
    for (const trendCalendar of [
      { interval: "hour", timeZone: "UTC" },
      { interval: "minute", timeZone: "Invalid/Zone" },
    ] as const) {
      const session = createObservedOverviewViews({
        siteId: "s",
        fromMs,
        tailFromMs,
        endExclusiveMs,
      });
      expect(session.installBaseline({ ...initial, trendCalendar })).toBe(true);
      expect(session.readTrend()).toBeNull();
      expect(session.read()).toMatchObject({ phase: "observed", views: 0 });
    }
    const session = createObservedOverviewViews({
      siteId: "s",
      fromMs,
      tailFromMs,
      endExclusiveMs,
    });
    expect(session.installBaseline(initial)).toBe(true);
    session.advanceEnd(65 * minute);
    expect(session.readTrend()?.length).toBe(65);
    session.observeBatch([view("far", 130 * minute)], 130 * minute + 1);
    expect(session.readTrend()).toBeNull();
    expect(session.read()).toMatchObject({ phase: "observed", views: 1 });
    // Total budget also applies when the baseline already contains 2000 buckets.
    const fullEnd = 2000 * minute;
    const full = createObservedOverviewViews({
      siteId: "s",
      fromMs,
      tailFromMs: fullEnd - minute,
      endExclusiveMs: fullEnd,
    });
    expect(
      full.installBaseline({
        ...initial,
        tailFromMs: fullEnd - minute,
        endExclusiveMs: fullEnd,
        trend: Array.from(
          { length: 2000 },
          (_, i) => [i * minute, (i + 1) * minute, 0] as const,
        ),
      }),
    ).toBe(true);
    full.advanceEnd(fullEnd + 1);
    expect(full.readTrend()).toBeNull();
    expect(full.read()).toMatchObject({ phase: "observed", views: 0 });
  });

  it("projects observed view buckets from the same identity union and shares unchanged buckets", () => {
    const initial = {
      ...baseline,
      trend: [
        [0, 100, 7],
        [100, 150, 1],
        [150, 300, 1],
      ] as const,
    };
    const session = createObservedOverviewViews({
      ...scope,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    session.observeBatch([
      view("a", 110),
      view("c", 130),
      view("future", 250),
      view("future", 250),
    ]);
    expect(session.readTrend()).toBeNull();
    expect(session.installBaseline(initial)).toBe(true);
    const first = session.readTrend()!;
    expect(first).toEqual([
      [0, 100, 7],
      [100, 150, 2],
      [150, 300, 1],
    ]);
    expect(first.reduce((n, row) => n + row[2], 0)).toBe(10);
    session.observeBatch([view("a", 110), view("b", 150), view("c", 130)]);
    expect(session.readTrend()).toBe(first);
    session.observeBatch([view("d", 150), view("d", 150)]);
    const second = session.readTrend()!;
    expect(second).toEqual([
      [0, 100, 7],
      [100, 150, 2],
      [150, 300, 2],
    ]);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(first[2][2]).toBe(1);
    session.advanceEnd(250);
    expect(session.readTrend()).toBe(second);
    session.advanceEnd(251);
    expect(session.readTrend()).toEqual([
      [0, 100, 7],
      [100, 150, 2],
      [150, 300, 3],
    ]);
    session.advanceEnd(300);
    expect(session.readTrend()).not.toBeNull();
    session.advanceEnd(301);
    expect(session.readTrend()).toBeNull();
    expect(session.read()).toMatchObject({ phase: "observed", views: 12 });
    session.dispose();
    expect(session.readTrend()).toBeNull();
  });

  it("keeps total views available but refuses malformed or incompatible trend projections", () => {
    const variants = [
      [
        [0, 100, 7],
        [101, 300, 2],
      ],
      [
        [0, 100, 9],
        [100, 300, 0],
      ],
      [
        [0, 100, 7],
        [100, 199, 2],
      ],
      [
        [1, 100, 7],
        [100, 300, 2],
      ],
      [
        [0, 100, 7],
        [100, 300, 3],
      ],
      [
        [0, 100, 7],
        [100, 300, 2],
        [300, 400, 0],
      ],
      [
        [0, 100, 7],
        [100, 300, 2.5],
      ],
    ] as const;
    for (const trend of variants) {
      const session = createObservedOverviewViews({
        ...scope,
        tailFromMs: 100,
        endExclusiveMs: 200,
      });
      expect(session.installBaseline({ ...baseline, trend })).toBe(true);
      expect(session.readTrend()).toBeNull();
      expect(session.read()).toMatchObject({ phase: "observed", views: 9 });
    }
  });

  it("matches a full per-bucket identity oracle across irregular calendar boundaries", () => {
    const fromMs = 100,
      tailFromMs = 300,
      endExclusiveMs = 500;
    const buckets = [
      [0, 123, 2],
      [123, 300, 5],
      [300, 413, 2],
      [413, 700, 1],
    ] as const;
    const persisted = [
      ["a", 301],
      ["b", 412],
      ["c", 413],
    ] as const;
    const initial = {
      ...baseline,
      fromMs,
      tailFromMs,
      endExclusiveMs,
      historicalViews: 7,
      persistedTail: persisted,
      trend: buckets,
    };
    const session = createObservedOverviewViews({
      siteId: "s",
      fromMs,
      tailFromMs,
      endExclusiveMs,
    });
    const seen = new Map<string, number>(persisted);
    expect(session.installBaseline(initial)).toBe(true);
    for (let step = 0; step < 100; step++) {
      const batch = Array.from({ length: 12 }, (_, i) => {
        const id = (step * 17 + i * 13) % 333;
        return view("v" + id, 300 + id);
      });
      for (const fact of batch) seen.set(fact.visitId, fact.startedAt);
      const end = endExclusiveMs + step * 2;
      session.observeBatch(batch, end);
      const counts = buckets.map(([start, stop, base]) => [start, stop, base]);
      for (const [id, at] of seen) {
        if (persisted.some(([key]) => key === id) || at >= end) continue;
        counts.find((row) => row[0] <= at && at < row[1])![2]++;
      }
      expect(session.readTrend()).toEqual(counts);
      expect(session.read()).toMatchObject({
        views: counts.reduce((n, row) => n + row[2], 0),
      });
    }
  });

  it("merges only distinct actual pageview identities inside the growing window", () => {
    const facts = [
      view("a", 110),
      view("c", 130),
      view("c", 130),
      view("d", 200),
      view("future", 250),
      { ...view("custom", 180), eventKind: "custom_event" as const },
    ];
    expect(mergeObservedOverviewViews(baseline, scope, facts)).toEqual({
      views: 11,
      additionalViews: 2,
    });
    expect(mergeObservedOverviewViews(baseline, scope, [])).toEqual({
      views: 9,
      additionalViews: 0,
    });
    expect(baseline.persistedTail).toEqual([
      ["a", 110],
      ["b", 150],
    ]);
  });
  it("rejects out-of-tail late facts, incompatible scope and immutable ID conflicts", () => {
    for (const facts of [
      [view("late", 99)],
      [view("a", 111)],
      [view("c", 130), view("c", 131)],
      [{ ...view("foreign", 120), siteId: "x" }],
      [{ ...view("bad", 120), startedAt: null }],
      [{ ...view("bad", 120), eventAt: 121 }],
      [view("", 120)],
    ]) {
      expect(mergeObservedOverviewViews(baseline, scope, facts)).toBeNull();
    }
    expect(
      mergeObservedOverviewViews(baseline, { ...scope, fromMs: 1 }, []),
    ).toBeNull();
    expect(
      mergeObservedOverviewViews(
        baseline,
        { ...scope, endExclusiveMs: 199 },
        [],
      ),
    ).toBeNull();
    expect(
      mergeObservedOverviewViews(
        {
          ...baseline,
          persistedTail: [
            ["a", 110],
            ["a", 110],
          ],
        },
        scope,
        [],
      ),
    ).toBeNull();
    expect(
      mergeObservedOverviewViews(
        { ...baseline, persistedTail: [["a", 99]] },
        scope,
        [],
      ),
    ).toBeNull();
    expect(
      mergeObservedOverviewViews(
        baseline,
        scope,
        Array.from({ length: 30001 }, () => view("a", 110)),
      ),
    ).toBeNull();
  });
  it("buffers before baseline, deduplicates later batches and advances only deferred future facts", () => {
    const session = createObservedOverviewViews({
      ...scope,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    session.observeBatch([view("a", 110), view("c", 130), view("future", 250)]);
    expect(session.read()).toEqual({ phase: "collecting" });
    expect(session.installBaseline(baseline)).toBe(true);
    expect(session.read()).toEqual({
      phase: "observed",
      views: 10,
      additionalViews: 1,
      endExclusiveMs: 200,
    });
    const previous = session.read();
    session.observeBatch([
      view("a", 110),
      view("c", 130),
      { ...view("custom", 150), eventKind: "custom_event" },
    ]);
    expect(session.read()).toBe(previous);
    session.observeBatch([view("d", 210)], 230);
    expect(session.read()).toEqual({
      phase: "observed",
      views: 11,
      additionalViews: 2,
      endExclusiveMs: 230,
    });
    session.advanceEnd(250);
    expect(session.read()).toMatchObject({ views: 11 });
    session.advanceEnd(251);
    expect(session.read()).toEqual({
      phase: "observed",
      views: 12,
      additionalViews: 3,
      endExclusiveMs: 251,
    });
    expect(previous).toEqual({
      phase: "observed",
      views: 10,
      additionalViews: 1,
      endExclusiveMs: 200,
    });
    expect(session.installBaseline(baseline)).toBe(false);
  });

  it("never revives invalid or disposed generations and rejects conflicting or excessive facts", () => {
    const make = () =>
      createObservedOverviewViews({
        ...scope,
        tailFromMs: 100,
        endExclusiveMs: 200,
      });
    for (const reason of ["gap", "disposed"] as const) {
      const session = make();
      session.observeBatch([view("a", 110)]);
      if (reason === "gap") session.invalidate(reason);
      else session.dispose();
      expect(session.installBaseline(baseline)).toBe(false);
      session.observeBatch([view("new", 120)]);
      expect(session.read()).toEqual({ phase: "invalid", reason });
    }
    const bad = make();
    bad.observeBatch([view("a", 111)]);
    expect(bad.installBaseline(baseline)).toBe(false);
    expect(bad.read()).toMatchObject({ phase: "invalid", reason: "fact" });
    const wrong = make();
    expect(wrong.installBaseline({ ...baseline, tailFromMs: 101 })).toBe(false);
    expect(wrong.read()).toMatchObject({
      phase: "invalid",
      reason: "baseline",
    });
    const budget = make();
    budget.observeBatch([view("x".repeat(1048577), 150)]);
    expect(budget.read()).toMatchObject({ phase: "invalid", reason: "budget" });
    const count = make();
    count.observeBatch(
      Array.from({ length: 30000 }, (_, i) => view("id" + i, 150)),
    );
    count.observeBatch([view("extra", 150)]);
    expect(count.read()).toMatchObject({ phase: "invalid", reason: "budget" });
    const shrink = make();
    expect(shrink.installBaseline(baseline)).toBe(true);
    shrink.advanceEnd(199);
    expect(shrink.read()).toMatchObject({ phase: "invalid", reason: "scope" });
  });

  it("releases out-of-order pending facts exactly once across growing boundaries", () => {
    const session = createObservedOverviewViews({
      ...scope,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    const facts = Array.from({ length: 1600 }, (_, i) =>
      view("queued-" + i, 200 + ((i * 173) % 401)),
    );
    const duplicate = facts.filter((_, i) => i % 3 === 0);
    const tied = [view("tie-a", 400), view("tie-b", 400), view("tie-c", 400)];
    const all = [...facts, ...duplicate, ...tied];
    session.observeBatch(all.slice(0, 800));
    expect(session.installBaseline(baseline)).toBe(true);
    session.observeBatch(all.slice(800));
    expect(session.read()).toMatchObject({ views: 9 });
    for (let end = 200; end <= 650; end += 5) {
      session.advanceEnd(end);
      const expected = mergeObservedOverviewViews(
        baseline,
        { ...scope, endExclusiveMs: end },
        all,
      );
      expect(session.read()).toEqual({
        phase: "observed",
        ...expected,
        endExclusiveMs: end,
      });
    }
    expect(session.read()).toMatchObject({
      views: 1612,
      additionalViews: 1603,
    });
    const previous = session.read();
    session.observeBatch(all);
    expect(session.read()).toBe(previous);
    session.dispose();
    expect(session.read()).toEqual({ phase: "invalid", reason: "disposed" });
  });

  it("drains an entire pending queue after a large jump and then accepts new future visits", () => {
    const session = createObservedOverviewViews({
      ...scope,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    expect(session.installBaseline(baseline)).toBe(true);
    const pending = Array.from({ length: 29000 }, (_, i) =>
      view("pending-" + i, 400 + ((i * 179) % 1000)),
    );
    session.observeBatch(pending);
    session.advanceEnd(2000);
    expect(session.read()).toMatchObject({
      views: 29009,
      additionalViews: 29000,
    });
    session.observeBatch([view("new-future", 2000), view("new-future", 2000)]);
    expect(session.read()).toMatchObject({ views: 29009 });
    session.advanceEnd(2001);
    expect(session.read()).toMatchObject({
      views: 29010,
      additionalViews: 29001,
    });
  });

  it("matches the full-union oracle on every growing-window batch", () => {
    const session = createObservedOverviewViews({
      ...scope,
      tailFromMs: 100,
      endExclusiveMs: 200,
    });
    const all = [view("first", 140)];
    session.observeBatch(all);
    expect(session.installBaseline(baseline)).toBe(true);
    for (let step = 0; step < 100; step++) {
      const batch = Array.from({ length: 20 }, (_, i) => {
        const id = (step * 17 + i * 13) % 257;
        return view("v" + id, 100 + id);
      });
      all.push(...batch);
      const endExclusiveMs = 200 + step * 2;
      session.observeBatch(batch, endExclusiveMs);
      const expected = mergeObservedOverviewViews(
        baseline,
        { ...scope, endExclusiveMs },
        all,
      );
      expect(session.read()).toEqual({
        phase: "observed",
        ...expected,
        endExclusiveMs,
      });
    }
  });

  it("matches a deterministic full identity oracle across mixed duplicates and overlap", () => {
    for (let round = 0; round < 40; round++) {
      const persisted = Array.from(
        { length: 20 },
        (_, i) => ["id" + i, 100 + i] as const,
      );
      const facts = Array.from({ length: 100 }, (_, i) => {
        const id = (i * 17 + round * 13) % 63;
        return view("id" + id, 100 + id);
      });
      const oracle = new Set([
        ...persisted.map((r) => r[0]),
        ...facts.map((f) => f.visitId),
      ]);
      expect(
        mergeObservedOverviewViews(
          { ...baseline, persistedTail: persisted },
          scope,
          facts,
        ),
      ).toEqual({
        views: baseline.historicalViews + oracle.size,
        additionalViews: oracle.size - persisted.length,
      });
    }
  });
});

describe("realtime product views", () => {
  it("uses explicit event kinds across native charts and log rows, retaining legacy name fallback", () => {
    const now = 60 * 60000 + 500;
    const event = (eventType: string, eventKind?: RealtimeEvent["eventKind"]) =>
      ({
        eventType,
        eventKind,
        eventAt: now - 1,
        visitorId: eventType,
      }) as RealtimeEvent;
    const legacy = event("visit"),
      real = event("pageview", "pageview");
    const collisions = [
      "visit",
      "pageview",
      "__presence_leave",
      "visibility",
      "identify",
    ].map((name) => event(name, "custom_event"));
    const all = [
      legacy,
      real,
      ...collisions,
      event("visibility", "visibility"),
      event("__presence_leave", "leave"),
    ];
    expect(buildPanelMinuteViews(all, now)[29]).toBe(2);
    expect(buildRealtimeTrendData(all, now)).toHaveLength(25);
    expect(buildRealtimeTrendData(all, now).at(-1)).toMatchObject({ views: 2 });
    expect(collisions.map(classifyRealtimeLogEvent)).toEqual(
      Array(5).fill("custom"),
    );
    expect(
      [
        legacy,
        real,
        event("__presence_leave", "leave"),
        event("visibility", "visibility"),
        event("pageview"),
      ].map(classifyRealtimeLogEvent),
    ).toEqual(["enter", "view", "exit", "visibility", "view"]);
  });
  it("shares the presence trend without changing historical buckets and rolls over at the minute boundary", () => {
    const minute = 60_000;
    const base = 60 * minute;
    const events = [
      { eventType: "visit", eventAt: base + 500, visitorId: "b", visitId: "b" },
      {
        eventType: "visit",
        eventAt: base - 4 * minute,
        visitorId: "a",
        visitId: "a",
      },
    ] as RealtimeEvent[];
    const initial = readRealtimeOnlineTrend(events, base + 1000, 2);
    expect(initial).toEqual(
      buildRealtimeTrendData(events, base + 1000).map((point) => ({
        timestampMs: point.timestampMs,
        value: point.visitors,
      })),
    );
    expect(readRealtimeOnlineTrend(events, base + 2000, 2)).toBe(initial);
    const expired = readRealtimeOnlineTrend(events, base + 3000, 1);
    expect(expired.slice(0, -1)).toEqual(initial.slice(0, -1));
    expect(expired.at(-1)?.value).toBe(1);
    expect(initial.at(-1)?.value).toBe(2);
    const next = readRealtimeOnlineTrend(events, base + minute, 2);
    expect(next).not.toBe(expired);
    expect(next).toEqual(
      buildRealtimeTrendData(events, base + minute).map((point) => ({
        timestampMs: point.timestampMs,
        value: point.visitors,
      })),
    );
    expect(next[0]?.timestampMs).toBe(initial[0]!.timestampMs + minute);
    expect(readRealtimeOnlineTrend([...events], base + minute, 2)).not.toBe(
      next,
    );
  });

  it("projects 30 calendar-minute view buckets with identical array and cached-block results", () => {
    const now = 60 * 60000 + 500,
      first = 31 * 60000;
    const event = (id: string, eventAt: number, eventType = "visit") =>
      ({ id, eventAt, eventType }) as RealtimeEvent;
    const old = [
      event("old", first - 1),
      event("start", first),
      event("custom", first + 1, "custom"),
    ];
    const recent = [
      event("last", 60 * 60000),
      event("last2", 60 * 60000 + 300, "pageview"),
      event("next", 61 * 60000),
    ];
    const all = [...recent, ...old];
    const forEach = vi.fn((callback: (event: RealtimeEvent) => void) =>
      all.forEach(callback),
    );
    const collection: RealtimeEventCollection = {
      length: all.length,
      slice: (start, end) => all.slice(start, end),
      find: (predicate) => all.find(predicate),
      forEach,
      forEachBlock: (callback) => {
        callback(recent);
        callback(old);
      },
    };
    const firstRead = buildPanelMinuteViews(collection, now);
    expect(firstRead).toEqual(buildPanelMinuteViews(all, now));
    expect(firstRead).toHaveLength(30);
    expect(firstRead[0]).toBe(1);
    expect(firstRead[29]).toBe(2);
    expect(firstRead.reduce((a, b) => a + b, 0)).toBe(3);
    expect(forEach).not.toHaveBeenCalled();
    expect(buildPanelMinuteViews(collection, now + 60000)).toEqual(
      buildPanelMinuteViews(all, now + 60000),
    );
    const newRecent = [...recent, event("new", 60 * 60000 + 400)];
    const updated = {
      ...collection,
      forEachBlock: (callback: (block: readonly RealtimeEvent[]) => void) => {
        callback(newRecent);
        callback(old);
      },
    };
    expect(buildPanelMinuteViews(updated, now)[29]).toBe(3);
    expect(buildPanelMinuteViews(collection, now)[29]).toBe(2);
  });

  it("matches full-array scans in buildRealtimeTrendData across block updates, rollovers, late edits, future timestamps, and single-pass fallback", () => {
    const minute = 60_000;
    const base = 100 * minute;
    const ev = (
      id: string,
      eventAt: number,
      visitorId: string,
      extra: Partial<RealtimeEvent> = {},
    ) =>
      ({
        id,
        eventAt,
        eventType: "pageview",
        eventKind: "pageview",
        visitorId,
        visitId: `${visitorId}-visit`,
        ...extra,
      }) as RealtimeEvent;

    const makeBlocksCollection = (
      blocks: readonly (readonly RealtimeEvent[])[],
    ): RealtimeEventCollection => {
      const flat = blocks.flat();
      return {
        length: flat.length,
        slice: (start, end) => flat.slice(start, end),
        find: (predicate) => flat.find(predicate),
        forEach() {
          throw new Error("should use forEachBlock when present");
        },
        forEachBlock(callback) {
          for (const block of blocks) callback(block);
        },
      };
    };

    const oldBlock = [
      ev("v1", base - 10 * minute + 5_000, "a"),
      ev("v2", base - 10 * minute + 1_000, "b"),
    ];
    const midBlock = [
      ev("v3", base - 3 * minute + 4_000, "a", {
        eventType: "__presence_leave",
        eventKind: "leave",
      }),
      ev("v4", base - 3 * minute + 2_000, "c"),
    ];
    const newestBlock = [
      ev("future", base + 5_000, "future-visitor"),
      ev("now1", base + 400, "d"),
    ];

    const now1 = base + 1_000;
    const blocks1 = [newestBlock, midBlock, oldBlock];
    expect(buildRealtimeTrendData(makeBlocksCollection(blocks1), now1)).toEqual(
      buildRealtimeTrendData(blocks1.flat(), now1),
    );

    // Next 500ms tick within same minute with updated newest block
    const newestBlock2 = [ev("now2", base + 1_200, "e"), ...newestBlock];
    const blocks2 = [newestBlock2, midBlock, oldBlock];
    const now2 = base + 1_500;
    expect(buildRealtimeTrendData(makeBlocksCollection(blocks2), now2)).toEqual(
      buildRealtimeTrendData(blocks2.flat(), now2),
    );

    // Minute rollover (future event is now <= now3)
    const now3 = base + minute + 500;
    expect(buildRealtimeTrendData(makeBlocksCollection(blocks2), now3)).toEqual(
      buildRealtimeTrendData(blocks2.flat(), now3),
    );

    // Late out-of-order edit to historical midBlock
    const midBlockEdited = [
      ev("late-pv", base - 3 * minute + 8_000, "late"),
      ...midBlock,
    ];
    const blocks3 = [newestBlock2, midBlockEdited, oldBlock];
    expect(buildRealtimeTrendData(makeBlocksCollection(blocks3), now3)).toEqual(
      buildRealtimeTrendData(blocks3.flat(), now3),
    );

    // Single-pass fallback when forEachBlock is absent
    const flat3 = blocks3.flat();
    let traversals = 0;
    const noBlockCollection: RealtimeEventCollection = {
      length: flat3.length,
      slice: (start, end) => flat3.slice(start, end),
      find: (predicate) => flat3.find(predicate),
      forEach(callback) {
        traversals++;
        for (const record of flat3) callback(record);
      },
    };
    const fallbackResult = buildRealtimeTrendData(noBlockCollection, now3);
    expect(traversals).toBe(1);
    expect(fallbackResult).toEqual(buildRealtimeTrendData(flat3, now3));
  });

  it("preserves buildRealtimeTrendData parity across a 45-minute sliding window and snapshot refreshes", () => {
    const minute = 60_000;
    const blockMs = 10_000;
    const retentionMs = 30 * minute;
    const base = 1_800_000_000_000 - (1_800_000_000_000 % minute);
    const makeBlocksCollection = (
      blocks: readonly (readonly RealtimeEvent[])[],
    ): RealtimeEventCollection => {
      const flat = blocks.flat();
      return {
        length: flat.length,
        slice: (start, end) => flat.slice(start, end),
        find: (predicate) => flat.find(predicate),
        forEach() {
          throw new Error("block-backed trend should not call forEach");
        },
        forEachBlock(callback) {
          for (const block of blocks) callback(block);
        },
      };
    };

    const blocksByKey = new Map<number, RealtimeEvent[]>();
    for (let m = 0; m < 45; m++) {
      const now = base + m * minute + 20_000;
      const key = Math.floor((now - 2_000) / blockMs);
      const prev = blocksByKey.get(key) ?? [];
      const nextEv = {
        id: `trend-${m}`,
        eventAt: now - 2_000,
        eventType: m % 5 === 0 ? "__presence_leave" : "pageview",
        eventKind: m % 5 === 0 ? "leave" : "pageview",
        visitorId: `v-${m % 8}`,
        visitId: `visit-${m % 8}`,
      } as RealtimeEvent;
      blocksByKey.set(key, [nextEv, ...prev]);

      // Simulate snapshot refresh at minute 32 by replacing all block arrays
      if (m === 32) {
        for (const [k, blk] of blocksByKey) {
          blocksByKey.set(k, [...blk]);
        }
      }

      const cutoffKey = Math.floor((now - retentionMs) / blockMs);
      for (const k of Array.from(blocksByKey.keys())) {
        if (k < cutoffKey) blocksByKey.delete(k);
      }

      const ordered = Array.from(blocksByKey.keys())
        .sort((a, b) => b - a)
        .map((k) => blocksByKey.get(k)!);
      expect(
        buildRealtimeTrendData(makeBlocksCollection(ordered), now),
      ).toEqual(buildRealtimeTrendData(ordered.flat(), now));
    }
  });

  it("suppresses header readiness when the initial snapshot is incomplete", () => {
    const state = {
      status: "connected" as const,
      hasConnected: true,
      activeNow: 3,
      visitorsLast30m: 3,
      viewsLast30m: 4,
      snapshotActiveNow: 3,
      events: [],
      points: [],
      visits: [],
    };
    expect(selectRealtimeHeaderState(state).snapshotReady).toBe(true);
    expect(
      selectRealtimeHeaderState({
        ...state,
        snapshotCoverage: {
          fromMs: 1,
          toMs: 2,
          eventsComplete: false,
          visitsComplete: true,
        },
      }),
    ).toMatchObject({
      snapshotReady: false,
      presenceReady: false,
      coverageLimited: true,
    });
    expect(
      selectRealtimeHeaderState({
        ...state,
        snapshotCoverage: {
          fromMs: 1,
          toMs: 2,
          eventsComplete: true,
          visitsComplete: false,
        },
      }),
    ).toMatchObject({
      snapshotReady: true,
      presenceReady: true,
      coverageLimited: false,
    });
  });
  it("requires both server and local coverage before publishing complete live statistics", () => {
    const state = {
      status: "connected" as const,
      hasConnected: true,
      activeNow: 3,
      visitorsLast30m: 3,
      viewsLast30m: 4,
      snapshotActiveNow: 3,
      events: [],
      points: [],
      visits: [],
      snapshotCoverage: {
        fromMs: 1,
        toMs: 2,
        eventsComplete: false,
        visitsComplete: true,
        presenceWindowComplete: true,
        recentWindowComplete: false,
      },
      retentionCoverage: {
        afterMs: 2,
        presenceWindowComplete: true,
        recentWindowComplete: false,
      },
    };
    expect(selectRealtimeHeaderState(state)).toMatchObject({
      presenceReady: true,
      snapshotReady: false,
      retentionLimited: true,
    });
    expect(
      selectRealtimeHeaderState({
        ...state,
        retentionCoverage: {
          ...state.retentionCoverage,
          recentWindowComplete: true,
        },
      }),
    ).toMatchObject({
      presenceReady: true,
      snapshotReady: false,
      retentionLimited: false,
    });
    expect(
      selectRealtimeHeaderState({
        ...state,
        snapshotCoverage: {
          ...state.snapshotCoverage,
          recentWindowComplete: true,
        },
      }),
    ).toMatchObject({
      presenceReady: true,
      snapshotReady: false,
      retentionLimited: true,
    });
    expect(
      selectRealtimeHeaderState({
        ...state,
        snapshotCoverage: {
          ...state.snapshotCoverage,
          recentWindowComplete: true,
        },
        retentionCoverage: {
          ...state.retentionCoverage,
          recentWindowComplete: true,
        },
      }),
    ).toMatchObject({
      presenceReady: true,
      snapshotReady: true,
      retentionLimited: false,
    });
  });

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  it("renders an accessible compact trend with 30 bars", async () => {
    const events = [
      { eventType: "visit", eventAt: Date.now() } as RealtimeEvent,
    ];
    await render(
      <RealtimePanelTrend events={events} label="Recent views" locale="en" />,
    );
    const chart = container.querySelector("[data-realtime-panel-trend]");
    expect(chart?.getAttribute("role")).toBe("img");
    expect(chart?.getAttribute("aria-label")).toContain("Recent views");
    expect(chart?.children).toHaveLength(30);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  describe("RealtimeLogStreamView", () => {
    it("renders the title and every item", async () => {
      await render(<RealtimeLogStreamView {...ready} />);
      const text = container.textContent ?? "";
      expect(text).toContain(ready.labels.title);
      for (const item of ready.items) {
        expect(text).toContain(item.title);
        expect(text).toContain(item.eventDateTime);
      }
      expect(container.querySelectorAll("li")).toHaveLength(ready.items.length);
    });

    it("reports the selected item id", async () => {
      const onSelect = vi.fn();
      await render(<RealtimeLogStreamView {...ready} onSelect={onSelect} />);
      const target = ready.items[1]!;
      const button = container.querySelector<HTMLElement>(
        `[aria-label="${target.title}"]`,
      );
      expect(button).not.toBeNull();
      await act(async () => {
        button?.click();
      });
      expect(onSelect).toHaveBeenCalledWith(target.id);
    });

    it("shows the loading label without items", async () => {
      await render(<RealtimeLogStreamView {...loading} />);
      expect(container.textContent).toContain(loading.labels.loading);
      expect(container.querySelectorAll("li")).toHaveLength(0);
    });

    it("shows the empty label without items", async () => {
      await render(<RealtimeLogStreamView {...empty} />);
      expect(container.textContent).toContain(empty.labels.empty);
      expect(container.querySelectorAll("li")).toHaveLength(0);
    });

    it("falls back to a globe icon without a country flag", async () => {
      const item = ready.items[0]!;
      await render(
        <RealtimeLogStreamView
          {...ready}
          items={[{ ...item, countryFlagCode: null }]}
        />,
      );
      expect(container.textContent).toContain(item.countryLabel);
    });

    it("uses the direct label as the unknown source", async () => {
      const item = ready.items[0]!;
      await render(
        <RealtimeLogStreamView
          {...ready}
          items={[{ ...item, sourceLabel: ready.labels.direct }]}
        />,
      );
      expect(container.textContent).toContain(ready.labels.direct);
    });

    it("renders localized labels supplied by the host", async () => {
      await render(
        <RealtimeLogStreamView {...ready} labels={zhLogStreamLabels} />,
      );
      expect(container.textContent).toContain(zhLogStreamLabels.title);
    });

    describe("density and avatar options", () => {
      const avatarSelector = 'svg[viewBox="0 0 90 90"]';

      it("keeps the dashboard look by default", async () => {
        await render(<RealtimeLogStreamView {...ready} />);
        expect(container.querySelectorAll(avatarSelector)).toHaveLength(
          ready.items.length,
        );
        expect(container.textContent).toContain(ready.items[0]!.eventDateTime);
      });

      it("omits the avatar ring when showAvatar is false", async () => {
        await render(<RealtimeLogStreamView {...ready} showAvatar={false} />);
        expect(container.querySelectorAll(avatarSelector)).toHaveLength(0);
        expect(container.querySelectorAll("li")).toHaveLength(
          ready.items.length,
        );
      });

      it("renders slim rows in compact density", async () => {
        await render(<RealtimeLogStreamView {...ready} density="compact" />);
        const text = container.textContent ?? "";
        for (const item of ready.items) expect(text).toContain(item.title);
        expect(text).not.toContain(ready.items[0]!.eventDateTime);
        expect(container.querySelectorAll(avatarSelector)).toHaveLength(
          ready.items.length,
        );
      });

      it("supports compact rows without avatars", async () => {
        const compact = fixtureProps("realtime-log-stream.compact");
        await render(<RealtimeLogStreamView {...compact} />);
        expect(container.querySelectorAll(avatarSelector)).toHaveLength(0);
        expect(container.textContent).toContain(compact.items[0]!.title);
      });
    });
  });

  describe("RealtimeActiveBadge", () => {
    it("opens the status panel through an accessible button and does not pulse for ordinary queries", async () => {
      const messages = getMessages("en");
      const onClick = vi.fn();
      await render(
        <RealtimeActiveBadge
          activeNow={0}
          status="connected"
          showValue
          label={messages.realtime.activeNow}
          messages={messages}
          open={false}
          onClick={onClick}
        />,
      );
      const button = container.querySelector<HTMLElement>('[role="button"]');
      expect(button?.getAttribute("aria-expanded")).toBe("false");
      expect(button?.getAttribute("aria-label")).toContain("Active now: 0");
      expect(container.innerHTML).not.toContain("animate-ping");
      await act(async () => button?.click());
      expect(onClick).toHaveBeenCalledTimes(1);
    });

    it("distinguishes native realtime, filtered and ordinary modes", () => {
      expect(resolveHeaderAnalysisMode(true, false)).toBe("native");
      expect(resolveHeaderAnalysisMode(true, true)).toBe("native");
      expect(resolveHeaderAnalysisMode(false, true)).toBe("filtered");
      expect(resolveHeaderAnalysisMode(false, false)).toBe("snapshot");
    });
  });

  describe("RealtimeStatusDot", () => {
    const expectations: ReadonlyArray<[RealtimeConnectionState, string]> = [
      ["connected", "bg-success-indicator"],
      ["connecting", "bg-neutral-indicator"],
      ["disconnected", "bg-warning-indicator"],
      ["failed", "bg-danger-indicator"],
    ];

    for (const [status, colorClass] of expectations) {
      it(`renders the ${status} state`, async () => {
        await render(<RealtimeStatusDot status={status} />);
        expect(container.innerHTML).toContain(colorClass);
      });
    }

    it("can suppress the connection ripple without changing its color", async () => {
      await render(<RealtimeStatusDot status="connected" pulse={false} />);
      expect(container.innerHTML).toContain("bg-success-indicator");
      expect(container.innerHTML).not.toContain("animate-ping");
    });

    it("preserves the default ripple for existing consumers", async () => {
      await render(<RealtimeStatusDot status="connected" />);
      expect(container.innerHTML).toContain("animate-ping");
    });

    it("can suppress reconnect and failure ripples", async () => {
      for (const status of ["disconnected", "failed"] as const) {
        await render(<RealtimeStatusDot status={status} pulse={false} />);
        expect(container.innerHTML).not.toContain("animate-ping");
      }
    });

    it("maps statuses to localized labels", () => {
      expect(realtimeStatusLabel(enStatusLabels, "connected")).toBe(
        "Connected",
      );
      expect(realtimeStatusLabel(enStatusLabels, "connecting")).toBe(
        "Connecting",
      );
      expect(realtimeStatusLabel(enStatusLabels, "disconnected")).toBe(
        "Reconnecting",
      );
      expect(realtimeStatusLabel(enStatusLabels, "failed")).toBe("Failed");
    });
  });

  describe("formatRelativeTime", () => {
    const now = 1_700_000_000_000;

    it("uses the largest fitting unit", () => {
      expect(formatRelativeTime("en-US", now - 30_000, now)).toBe(
        "30 seconds ago",
      );
      expect(formatRelativeTime("en-US", now - 5 * 60_000, now)).toBe(
        "5 minutes ago",
      );
      expect(formatRelativeTime("en-US", now - 3 * 3_600_000, now)).toBe(
        "3 hours ago",
      );
      expect(formatRelativeTime("en-US", now - 2 * 86_400_000, now)).toBe(
        "2 days ago",
      );
    });

    it("localizes through the supplied Intl locale", () => {
      const zh = formatRelativeTime("zh-CN", now - 5 * 60_000, now);
      expect(zh).toContain("5");
      expect(zh).not.toBe(formatRelativeTime("en-US", now - 5 * 60_000, now));
    });
  });

  describe("contracts", () => {
    it("renders every realtime contract fixture", () => {
      for (const contract of [
        realtimeLogStreamContract,
        realtimeStatusDotContract,
        realtimeTrafficTrendContract,
      ]) {
        for (const fixture of contract.fixtures) {
          expect(contract.renderFixture(fixture.id)).not.toBeNull();
        }
      }
    });

    it("includes a showcase fixture for the live views", () => {
      for (const contract of [
        realtimeLogStreamContract,
        realtimeTrafficTrendContract,
      ]) {
        expect(
          contract.fixtures.some((fixture) => fixture.id.endsWith(".showcase")),
        ).toBe(true);
      }
    });
  });
});
