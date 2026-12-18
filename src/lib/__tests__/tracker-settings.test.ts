import { describe, expect, it } from "vitest";

import { normalizeSiteTrackingConfig } from "@/lib/site-settings";
import {
  DEFAULT_TRACKER_FEATURE_SETTINGS,
  isTrackerFeatureSettings,
  normalizeTrackerFeatureSettings,
  planTrackerBuild,
} from "@/lib/tracker-settings";

const settings = {
  trackQueryParams: true,
  trackHash: false,
  ignoreDoNotTrack: false,
  autoTrackOutboundLinks: false,
  performanceSampleRate: 100,
};

describe("tracker feature settings", () => {
  it("defaults to the v6 collection set", () => {
    expect(normalizeTrackerFeatureSettings(undefined)).toEqual(
      DEFAULT_TRACKER_FEATURE_SETTINGS,
    );
  });

  it("rejects invalid writes while preserving independent delivery choices", () => {
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    expect(isTrackerFeatureSettings(base)).toBe(true);
    const deferred = { max: 1, ttlSeconds: 3 };
    const queue = { batch: 2, waitMs: 0, retries: 0, max: 3 };
    for (const allowDeferred of [false, deferred]) {
      for (const allowQueue of [false, queue]) {
        expect(
          isTrackerFeatureSettings({
            ...base,
            deferred: allowDeferred,
            queue: allowQueue,
          }),
        ).toBe(true);
      }
    }
    expect(
      isTrackerFeatureSettings({ ...base, queue: { ...queue, max: 1 } }),
    ).toBe(false);
    expect(isTrackerFeatureSettings({ ...base, queue: true })).toBe(false);
    expect(
      isTrackerFeatureSettings({ ...base, queue: { ...queue, waitMs: NaN } }),
    ).toBe(false);
    expect(isTrackerFeatureSettings({ ...base, spa: "false" })).toBe(false);
    expect(isTrackerFeatureSettings({ ...base, flag: true })).toBe(false);
    expect(isTrackerFeatureSettings({ ...base, click: undefined })).toBe(false);
  });

  it("keeps explicit false and clamps delivery options", () => {
    const normalized = normalizeTrackerFeatureSettings({
      pageview: false,
      visitor: "no",
      deferred: true,
      queue: { batch: 99, waitMs: -5, retries: 50, max: 1 },
    });
    expect(normalized.pageview).toBe(false);
    expect(normalized.visitor).toBe(true);
    expect(normalized.deferred).toEqual({ max: 100, ttlSeconds: 1800 });
    expect(normalized.queue).toEqual({
      batch: 20,
      waitMs: 0,
      retries: 5,
      max: 20,
    });
    expect(
      normalizeTrackerFeatureSettings({ queue: { enabled: false } }).queue,
    ).toBe(false);
    expect(normalizeTrackerFeatureSettings({ deferred: [1] }).deferred).toBe(
      false,
    );
  });

  it("is only persisted when a site stored it", () => {
    expect(
      normalizeSiteTrackingConfig({ siteDomain: "a.com" }),
    ).not.toHaveProperty("trackerFeatures");
    expect(
      normalizeSiteTrackingConfig({
        siteDomain: "a.com",
        trackerFeatures: { spa: false },
      }).trackerFeatures?.spa,
    ).toBe(false);
  });

  it("plans the delivered feature list and runtime config", () => {
    const plan = planTrackerBuild({
      siteId: "s",
      collectToken: "t",
      settings,
      features: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, debug: true },
      euMode: false,
      sessionWindowMs: 1000,
    });
    expect(plan.features).toEqual([
      "visitor",
      "hints",
      "pageview",
      "spa",
      "lifecycle",
      "vitals",
      "click",
      "form",
      "debug",
    ]);
    expect(plan.config).toEqual({
      site: "s",
      token: "t",
      query: true,
      hash: false,
      window: 1000,
      ignoreDnt: false,
      vitals: 100,
    });
    const eu = planTrackerBuild({
      siteId: "s",
      collectToken: "t",
      settings: {
        ...settings,
        performanceSampleRate: 0,
        autoTrackOutboundLinks: true,
      },
      features: DEFAULT_TRACKER_FEATURE_SETTINGS,
      euMode: true,
      sessionWindowMs: 1000,
    });
    expect(eu.features).toEqual([
      "hints",
      "pageview",
      "spa",
      "lifecycle",
      "click",
      "form",
      "outbound",
      "debug",
    ]);
    expect(eu.config).not.toHaveProperty("vitals");
  });
});
