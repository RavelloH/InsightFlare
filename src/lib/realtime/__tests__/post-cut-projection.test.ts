import { describe, expect, it } from "vitest";

import {
  createGeoPostCutProjector,
  mergeGeoPostCutCountries,
  mergeGeoPostCutPoints,
} from "@/lib/realtime/geo-post-cut";
import {
  createPostCutProjection,
  hasPostCutCoverage,
} from "@/lib/realtime/post-cut-projection";
import type { RealtimeChannelState, RealtimeEvent } from "@/lib/realtime/types";

const fact = (
  id: string,
  at: number,
  extra: Partial<RealtimeEvent> = {},
): RealtimeEvent =>
  ({
    siteId: "site",
    eventKind: "pageview",
    visitId: id,
    eventAt: at,
    startedAt: at,
    country: "US",
    region: "California",
    regionCode: "CA",
    city: "San Francisco",
    latitude: 37.12349,
    longitude: -122.1235,
    ...extra,
  }) as RealtimeEvent;

describe("bounded disjoint report suffix", () => {
  it("requires retained complete coverage at the cut", () => {
    const state: RealtimeChannelState = {
      status: "connected",
      hasConnected: true,
      activeNow: 1,
      visitorsLast30m: 1,
      viewsLast30m: 1,
      snapshotActiveNow: 1,
      events: [],
      visits: [],
      points: [],
      snapshotCoverage: {
        fromMs: 100,
        toMs: 200,
        eventsComplete: true,
        visitsComplete: false,
      },
    };
    expect(hasPostCutCoverage(state, 100)).toBe(true);
    expect(hasPostCutCoverage(state, 99)).toBe(false);
    expect(hasPostCutCoverage({ ...state, status: "disconnected" }, 200)).toBe(
      false,
    );
    expect(
      hasPostCutCoverage(
        {
          ...state,
          snapshotCoverage: {
            ...state.snapshotCoverage!,
            eventsComplete: false,
            eventPrefixAfterMs: 150,
          },
        },
        150,
      ),
    ).toBe(false);
    expect(
      hasPostCutCoverage(
        {
          ...state,
          snapshotCoverage: {
            ...state.snapshotCoverage!,
            eventsComplete: false,
            eventPrefixAfterMs: 150,
          },
        },
        151,
      ),
    ).toBe(true);
    expect(
      hasPostCutCoverage(
        {
          ...state,
          retentionCoverage: {
            afterMs: 175,
            presenceWindowComplete: true,
            recentWindowComplete: false,
          },
        },
        175,
      ),
    ).toBe(false);
  });
  it("counts only unique accepted pageviews at or after the exclusive SQL end", () => {
    const p = createPostCutProjection("site", 100, createGeoPostCutProjector());
    p.observe(fact("historical", 99), 150);
    p.observe(fact("other", 110, { siteId: "other" }), 150);
    p.observe(
      fact("custom", 110, {
        eventKind: "custom_event",
      } as Partial<RealtimeEvent>),
      150,
    );
    p.observe(fact("a", 100), 150);
    p.observe(fact("a", 100), 150);
    p.observe(fact("b", 120), 150);
    p.observe(fact("future", 160), 150);
    expect(p.read()?.value.countryViews).toEqual([["US", 2]]);
    expect(p.read()?.value.points).toEqual([
      {
        country: "US",
        region: "California",
        regionCode: "CA",
        city: "San Francisco",
        latitude: 37.123,
        longitude: -122.124,
        timestampMs: 120,
        pointCount: 2,
      },
    ]);
    p.advance(159);
    expect(p.read()?.revision).toBe(2);
    p.advance(160);
    expect(p.read()?.revision).toBe(3);
    expect(p.read()?.value.countryViews).toEqual([["US", 3]]);
    p.observe(fact("a", 101), 160);
    expect(p.read()).toBeNull();
  });
  it("rejects excessive future timestamps and releases the projection on invalidation", () => {
    const p = createPostCutProjection("site", 100, createGeoPostCutProjector());
    p.observe(fact("a", 100), 150);
    p.observe(fact("invalid", 60151), 150);
    expect(p.isValid()).toBe(false);
    expect(p.read()).toBeNull();
  });
  it("merges coordinate groups and preserves historical distinct counts", () => {
    const p = createPostCutProjection("site", 100, createGeoPostCutProjector());
    p.observe(fact("a", 100), 150);
    p.observe(
      fact("b", 120, {
        country: "JP",
        latitude: undefined,
        longitude: undefined,
      }),
      150,
    );
    const delta = p.read()!.value;
    const point = { ...delta.points[0], timestampMs: 90, pointCount: 10 };
    expect(mergeGeoPostCutPoints([point], delta.points, 5000)).toEqual([
      { ...point, timestampMs: 100, pointCount: 11 },
    ]);
    expect(
      mergeGeoPostCutCountries(
        [{ country: "US", views: 10, visitors: 5, sessions: 6 }],
        delta.countryViews,
      ),
    ).toEqual([
      { country: "US", views: 11, visitors: 5, sessions: 6 },
      { country: "JP", views: 1, visitors: NaN, sessions: NaN },
    ]);
    const full = Array.from({ length: 300 }, (_, i) => ({
      country: "X" + i,
      views: 1,
      visitors: 1,
      sessions: 1,
    }));
    expect(mergeGeoPostCutCountries(full, delta.countryViews)).toEqual(full);
  });
  it("increments exact distinct counts only where historical membership is empty", () => {
    const history = [
      { country: "US", views: 100, visitors: 40, sessions: 50 },
      { country: "DE", views: 2, visitors: 0, sessions: 1 },
    ];
    const p = createPostCutProjection(
      "site",
      100,
      createGeoPostCutProjector(history),
    );
    p.observe(
      fact("a", 101, { country: "JP", visitorId: "v1", sessionId: "s1" }),
      150,
    );
    p.observe(
      fact("b", 102, { country: "JP", visitorId: "v1", sessionId: "s2" }),
      150,
    );
    p.observe(
      fact("c", 103, { country: "DE", visitorId: "v1", sessionId: "s1" }),
      150,
    );
    p.observe(
      fact("d", 104, { country: "US", visitorId: "v1", sessionId: "s1" }),
      150,
    );
    const delta = p.read()?.value;
    expect(delta?.countryDistinct).toEqual([
      ["JP", 1, 2],
      ["DE", 1, 0],
    ]);
    expect(
      mergeGeoPostCutCountries(
        history,
        delta?.countryViews ?? [],
        delta?.countryDistinct,
      ),
    ).toEqual([
      { country: "US", views: 101, visitors: 40, sessions: 50 },
      { country: "DE", views: 3, visitors: 1, sessions: 1 },
      { country: "JP", views: 2, visitors: 1, sessions: 2 },
    ]);
  });

  it("drops only distinct membership when identity storage exceeds its budget", () => {
    const projector = createGeoPostCutProjector();
    expect(
      projector.accept(fact("a", 101, { visitorId: "x".repeat(129) }), 101),
    ).toBe(true);
    expect(projector.read().countryDistinct).toBeUndefined();
    expect(projector.read().countryViews).toEqual([["US", 1]]);
    expect(projector.accept(fact("b", 102), 102)).toBe(true);
    expect(projector.read().countryViews).toEqual([["US", 2]]);
    const bounded = createGeoPostCutProjector();
    for (let i = 0; i < 5000; i++)
      bounded.accept(fact("v" + i, 102, { visitorId: "v" + i }), 102);
    expect(bounded.read().countryDistinct).toBeUndefined();
    expect(bounded.read().countryViews).toEqual([["US", 5000]]);
  });
  it("rejects oversized country and coordinate domains rather than publishing partial maps", () => {
    const p = createGeoPostCutProjector();
    expect(p.accept(fact("a", 101, { country: "x".repeat(17) }), 101)).toBe(
      false,
    );
    for (let i = 0; i < 300; i++)
      expect(p.accept(fact("v" + i, 101, { country: "X" + i }), 101)).toBe(
        true,
      );
    expect(p.accept(fact("b", 101, { country: "OTHER" }), 101)).toBe(false);
    const q = createGeoPostCutProjector();
    let accepted = 0;
    while (
      accepted < 1100 &&
      q.accept(fact("v" + accepted, 101, { latitude: accepted / 1000 }), 101)
    )
      accepted++;
    expect(accepted).toBeGreaterThan(0);
    expect(accepted).toBeLessThanOrEqual(1024);
    expect(mergeGeoPostCutCountries([], [["not-a-code", 1]])).toEqual([]);
  });
});
