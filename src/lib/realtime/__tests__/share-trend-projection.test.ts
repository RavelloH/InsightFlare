import { describe, expect, it } from "vitest";

import type { BrowserTrendSeries } from "@/lib/dashboard-api/contract/types/technology";
import { createPostCutProjection } from "@/lib/realtime/post-cut-projection";
import {
  createShareTrendPostCutProjector,
  type ShareBucketSeed,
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
