import { describe, expect, it, vi } from "vitest";

import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { BrowserTrendSeries } from "@/lib/dashboard-api/contract/types/technology";
import { createPostCutProjection } from "@/lib/realtime/post-cut-projection";
import {
  buildDemoShareTrendSeed,
  createShareTrendPostCutProjector,
  mergeShareTrendProjection,
  prepareShareTrendCapture,
  type ShareBucketSeed,
  type ShareTrendCapture,
} from "@/lib/realtime/share-trend-projection";
import type { RealtimeEvent } from "@/lib/realtime/types";

const buckets = [
  { index: 0, startMs: 100, endExclusiveMs: 200 },
  { index: 1, startMs: 200, endExclusiveMs: 300 },
  { index: 2, startMs: 300, endExclusiveMs: 400 },
];
const series: BrowserTrendSeries[] = [
  { key: "chrome", label: "Chrome", views: 50, visitors: 20, sessions: 30 },
  { key: "firefox", label: "Firefox", views: 10, visitors: 5, sessions: 5 },
];
const event = (id: string, visitorId: string, at: number, browser: string) =>
  ({
    siteId: "site",
    eventKind: "pageview",
    visitId: id,
    visitorId,
    eventAt: at,
    startedAt: at,
    browser,
  }) as RealtimeEvent;
const create = (partialSeed?: ShareBucketSeed, maxBytes?: number) =>
  createPostCutProjection(
    "site",
    150,
    createShareTrendPostCutProjector({
      cut: 150,
      buckets,
      series,
      partialSeed,
      maxBytes,
      resolveLabel: (event) => event.browser ?? "",
    }),
  );
const seed: ShareBucketSeed = {
  point: {
    bucket: 0,
    timestampMs: 100,
    totalVisitors: 2,
    visitorsBySeries: { chrome: 1, firefox: 1 },
  },
  identities: [
    ["old", 110, "old-a", "Chrome"],
    ["another", 115, "old-b", "Firefox"],
  ],
};

describe("bounded latest-visitor share trend projection", () => {
  it("replaces the latest visitor attribution without double counting in the same seeded bucket", () => {
    const p = create(seed);
    p.observe(event("new", "old", 160, "Firefox"), 190);
    p.observe(event("previous", "old", 155, "Chrome"), 190);
    p.observe(event("new", "old", 160, "Firefox"), 190);
    p.observe(event("z", "old", 160, "Edge"), 190);
    p.observe(event("a", "old", 160, "Chrome"), 190);
    expect(p.read()?.value).toEqual({
      points: [
        {
          bucket: 0,
          timestampMs: 100,
          totalVisitors: 2,
          visitorsBySeries: { chrome: 0, firefox: 1, other: 1 },
        },
      ],
      needsOther: true,
    });
    p.observe(event("extra", "fresh", 170, "Chrome"), 190);
    expect(p.read()?.value.points[0]).toEqual({
      bucket: 0,
      timestampMs: 100,
      totalVisitors: 3,
      visitorsBySeries: { chrome: 1, firefox: 1, other: 1 },
    });
    expect(seed.point.visitorsBySeries).toEqual({ chrome: 1, firefox: 1 });
  });
  it("leaves incomplete historical buckets unchanged and computes whole later buckets", () => {
    const p = create();
    p.observe(event("a", "v", 180, "Firefox"), 260);
    expect(p.read()?.value).toEqual({
      points: [],
      unavailableBucket: 0,
      needsOther: false,
    });
    p.observe(event("b", "v", 200, "Chrome"), 260);
    p.observe(event("c", "v", 210, "Firefox"), 260);
    p.observe(event("d", "w", 220, "Edge"), 260);
    p.observe(event("e", "v", 300, "Chrome"), 320);
    expect(p.read()?.value).toEqual({
      points: [
        {
          bucket: 1,
          timestampMs: 200,
          totalVisitors: 2,
          visitorsBySeries: { chrome: 0, firefox: 1, other: 1 },
        },
        {
          bucket: 2,
          timestampMs: 300,
          totalVisitors: 1,
          visitorsBySeries: { chrome: 1, firefox: 0, other: 0 },
        },
      ],
      unavailableBucket: 0,
      needsOther: true,
    });
  });
  it("rejects partial historical seed counts that disagree with exact membership", () => {
    const p = create({
      ...seed,
      point: { ...seed.point, visitorsBySeries: { chrome: 2, firefox: 0 } },
    });
    p.observe(event("a", "old", 160, "Firefox"), 180);
    expect(p.read()?.value).toEqual({
      points: [],
      unavailableBucket: 0,
      needsOther: false,
    });
  });
  it("accepts explicitly empty historical buckets and ignores empty visitor IDs", () => {
    const p = create({
      point: {
        bucket: 0,
        timestampMs: 100,
        totalVisitors: 0,
        visitorsBySeries: { chrome: 0, firefox: 0 },
      },
      identities: [],
    });
    p.observe(event("a", "", 170, "Chrome"), 180);
    p.observe(event("b", "fresh", 175, "Chrome"), 180);
    expect(p.read()?.value).toEqual({
      points: [
        {
          bucket: 0,
          timestampMs: 100,
          totalVisitors: 1,
          visitorsBySeries: { chrome: 1, firefox: 0, other: 0 },
        },
      ],
      needsOther: false,
    });
  });
  it("bounds state and invalidates facts beyond the authoritative calendar plan", () => {
    const p = create(undefined, 128);
    p.observe(event("a", "v", 210, "Chrome"), 280);
    expect(p.isValid()).toBe(true);
    p.observe(event("b", "w", 220, "Firefox"), 280);
    expect(p.read()).toBeNull();
    const outside = create();
    outside.observe(event("outside", "v", 400, "Chrome"), 410);
    expect(outside.read()).toBeNull();
  });
  it("rejects inconsistent calendars and duplicate series rather than silently allocating visitors", () => {
    for (const input of [
      { buckets: [buckets[0], { ...buckets[1], startMs: 201 }], series },
      { buckets, series: [...series, { ...series[0], key: "duplicate" }] },
      {
        buckets,
        series: [
          ...series,
          { ...series[0], key: "wrong-other", isOther: true },
        ],
      },
    ]) {
      const p = createShareTrendPostCutProjector({
        cut: 150,
        ...input,
        resolveLabel: (e) => e.browser ?? "",
      });
      expect(p.accept(event("a", "v", 210, "Chrome"), 210)).toBe(false);
    }
  });
  it("validates historical membership identities and actual byte cost", () => {
    for (const partialSeed of [
      { ...seed, identities: [seed.identities[0], seed.identities[0]] },
      {
        ...seed,
        identities: [["", 110, "old-a", "Chrome"] as const, seed.identities[1]],
      },
      { ...seed, point: { ...seed.point, visitorsBySeries: { chrome: 1 } } },
    ]) {
      expect(create(partialSeed).read()?.value.unavailableBucket).toBe(0);
    }
    expect(create(seed, 200).read()?.value.unavailableBucket).toBe(0);
  });
  it("ignores pre-cut events, rejects oversized identities and preserves an unchanged attribution", () => {
    const p = createShareTrendPostCutProjector({
      cut: 150,
      buckets,
      series,
      partialSeed: seed,
      resolveLabel: (e) => e.browser ?? "",
    });
    expect(p.accept(event("before", "v", 140, "Chrome"), 140)).toBe(true);
    expect(p.read().points).toEqual([]);
    expect(p.accept(event("a", "old", 160, "Chrome"), 160)).toBe(true);
    expect(p.read().points).toEqual([]);
    expect(p.accept(event("b", "x".repeat(129), 210, "Chrome"), 210)).toBe(
      false,
    );
    p.dispose();
    expect(p.accept(event("c", "v", 210, "Chrome"), 210)).toBe(false);
  });
});

describe("share trend capture and chart data", () => {
  const start = Date.UTC(2026, 10, 30, 12);
  const cut = start + 30_000;
  const win = {
    preset: "today",
    from: start,
    to: cut + 1000,
    interval: "hour",
    timeZone: "UTC",
  } satisfies TimeWindow;
  const point = {
    bucket: 0,
    timestampMs: start,
    totalVisitors: 2,
    visitorsBySeries: { chrome: 1, firefox: 1 },
  };
  const capture: ShareTrendCapture = {
    ok: true,
    interval: "hour",
    liveCutMs: cut,
    series,
    data: [point],
    partialSeed: {
      point,
      identities: [
        ["a", start + 1, "old-a", "Chrome"],
        ["b", start + 2, "old-b", "Firefox"],
      ],
    },
  };
  it("validates and consumes an exact seed, retaining historical series totals and adding Other", () => {
    const prepared = prepareShareTrendCapture(capture, win);
    expect(prepared?.cut).toBe(cut);
    expect(prepared?.buckets).toHaveLength(3);
    expect(prepared?.trend).not.toHaveProperty("partialSeed");
    expect(prepared?.trend).not.toHaveProperty("liveCutMs");
    if (!prepared) throw new Error("missing baseline");
    const p = createShareTrendPostCutProjector({
      ...prepared,
      series: prepared.trend.series,
      resolveLabel: (e) => e.browser ?? "",
    });
    expect(p.accept(event("new-a", "a", cut + 1, "Edge"), cut + 1)).toBe(true);
    expect(p.accept(event("new-c", "c", cut + 2, "Chrome"), cut + 2)).toBe(
      true,
    );
    const merged = mergeShareTrendProjection(prepared.trend, p.read());
    expect(merged.series.slice(0, 2)).toEqual(series);
    expect(merged.series[2]).toMatchObject({
      key: "other",
      visitors: 0,
      isOther: true,
    });
    expect(merged.data).toEqual([
      {
        ...point,
        totalVisitors: 3,
        visitorsBySeries: { chrome: 1, firefox: 1, other: 1 },
      },
    ]);
    expect(capture.data).toEqual([point]);
    expect(
      p.accept(event("later", "a", start + 3600000, "Chrome"), start + 3600000),
    ).toBe(true);
    expect(
      mergeShareTrendProjection(prepared.trend, p.read()).data.map(
        (x) => x.totalVisitors,
      ),
    ).toEqual([3, 1]);
  });
  it("rejects stale, malformed and incoherent snapshots", () => {
    for (const response of [
      { ...capture, ok: false },
      { ...capture, liveCutMs: undefined },
      { ...capture, liveCutMs: win.to + 1 },
      { ...capture, liveCutMs: win.from },
      { ...capture, interval: "day" as const },
      { ...capture, series: [...series, series[0]] },
      { ...capture, data: [] },
      { ...capture, data: [{ ...point, timestampMs: start + 1 }] },
      { ...capture, data: [{ ...point, totalVisitors: 3 }] },
      {
        ...capture,
        data: [{ ...point, visitorsBySeries: { chrome: 1, unknown: 1 } }],
      },
      {
        ...capture,
        data: [{ ...point, visitorsBySeries: { chrome: -1, firefox: 3 } }],
      },
    ])
      expect(prepareShareTrendCapture(response, win)).toBeNull();
    expect(
      prepareShareTrendCapture(capture, { ...win, to: cut + 61000 }),
    ).toBeNull();
    expect(
      prepareShareTrendCapture(capture, {
        ...win,
        from: start - 513 * 3600000,
      }),
    ).toBeNull();
  });
  it("keeps an incomplete partial bucket static, then accepts a complete later bucket", () => {
    const prepared = prepareShareTrendCapture(
      {
        ...capture,
        partialSeed: { point: { ...point, totalVisitors: 0 }, identities: [] },
      },
      win,
    );
    expect(prepared?.partialSeed).toBeUndefined();
    if (!prepared) throw new Error("missing baseline");
    const p = createShareTrendPostCutProjector({
      ...prepared,
      series: prepared.trend.series,
      resolveLabel: (e) => e.browser ?? "",
    });
    expect(p.read().unavailableBucket).toBe(0);
    expect(p.accept(event("next", "a", cut, "Chrome"), cut)).toBe(true);
    expect(mergeShareTrendProjection(prepared.trend, p.read())).toBe(
      prepared.trend,
    );
    expect(
      p.accept(event("new", "a", start + 3600000, "Chrome"), start + 3600000),
    ).toBe(true);
    expect(mergeShareTrendProjection(prepared.trend, p.read()).data[0]).toBe(
      point,
    );
  });
  it("handles an empty seed and an aligned cut without inventing historical data", () => {
    const emptyPoint = { ...point, totalVisitors: 0, visitorsBySeries: {} };
    const empty = prepareShareTrendCapture(
      {
        ...capture,
        data: [],
        series: [],
        partialSeed: { point: emptyPoint, identities: [] },
      },
      win,
    );
    expect(empty?.partialSeed?.identities).toEqual([]);
    const aligned = prepareShareTrendCapture(
      { ...capture, liveCutMs: start + 3600000 },
      { ...win, to: start + 3600000 },
    );
    expect(aligned?.partialSeed).toBeUndefined();
    expect(aligned?.buckets[1].startMs).toBe(start + 3600000);
  });
});

describe("local demo weighted share trend seed", () => {
  const start = Date.UTC(2026, 10, 30, 12);
  const cut = start + 30_000;
  const point = {
    bucket: 0,
    timestampMs: start,
    totalVisitors: 101,
    visitorsBySeries: { chrome: 100, firefox: 1 },
  };
  const baseline = prepareShareTrendCapture(
    {
      ok: true,
      interval: "hour",
      liveCutMs: cut,
      series,
      data: [point],
    },
    {
      preset: "today",
      from: start,
      to: cut,
      interval: "hour",
      timeZone: "UTC",
    },
  )!;
  const label = (e: RealtimeEvent) => e.browser ?? "";
  it("preserves weighted counts, deduplicates observed members and never invents identities", () => {
    vi.stubEnv("DEV", true);
    vi.stubEnv("VITE_DEMO_MODE", "1");
    try {
      const demoSeed = buildDemoShareTrendSeed(
        baseline,
        [
          event("a", "known", start + 1, "Firefox"),
          event("z", "known", start + 2, "Chrome"),
          event("b", "limited", start + 3, "Firefox"),
          event("c", "latest", start + 4, "Firefox"),
          event("d", "unknown-label", start + 5, "Edge"),
          event("e", "future", cut, "Chrome"),
        ],
        label,
      );
      expect(demoSeed?.point).toBe(point);
      expect(demoSeed?.identities).toEqual([
        ["latest", start + 4, "c", "Firefox"],
        ["known", start + 2, "z", "Chrome"],
      ]);
      const projector = createShareTrendPostCutProjector({
        ...baseline,
        series,
        demoPartialSeed: demoSeed,
        resolveLabel: label,
      });
      expect(projector.read().unavailableBucket).toBeUndefined();
      expect(
        projector.accept(event("next", "known", cut, "Firefox"), cut),
      ).toBe(true);
      expect(projector.read().points[0]).toEqual({
        ...point,
        visitorsBySeries: { chrome: 99, firefox: 2, other: 0 },
      });
      expect(
        projector.accept(event("fresh", "new", cut + 1, "Edge"), cut + 1),
      ).toBe(true);
      expect(projector.read().points[0]).toEqual({
        ...point,
        totalVisitors: 102,
        visitorsBySeries: { chrome: 99, firefox: 2, other: 1 },
      });
      expect(point.visitorsBySeries).toEqual({ chrome: 100, firefox: 1 });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each([
    { DEV: false, VITE_DEMO_MODE: "1" },
    { DEV: true, VITE_DEMO_MODE: "0" },
  ])("does not permit weighted seeds outside local Demo %j", (flags) => {
    vi.stubEnv("DEV", flags.DEV);
    vi.stubEnv("VITE_DEMO_MODE", flags.VITE_DEMO_MODE);
    try {
      expect(buildDemoShareTrendSeed(baseline, [], label)).toBeUndefined();
      const seed = { point, identities: [] };
      expect(
        createShareTrendPostCutProjector({
          ...baseline,
          series,
          demoPartialSeed: seed,
          resolveLabel: label,
        }).read().unavailableBucket,
      ).toBe(0);
      expect(
        createShareTrendPostCutProjector({
          ...baseline,
          series,
          partialSeed: seed,
          resolveLabel: label,
        }).read().unavailableBucket,
      ).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("rejects inconsistent counts even in local Demo", () => {
    vi.stubEnv("DEV", true);
    vi.stubEnv("VITE_DEMO_MODE", "1");
    try {
      const demoPartialSeed = {
        point: { ...point, totalVisitors: 1 },
        identities: [],
      };
      expect(
        createShareTrendPostCutProjector({
          ...baseline,
          series,
          demoPartialSeed,
          resolveLabel: label,
        }).read().unavailableBucket,
      ).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
