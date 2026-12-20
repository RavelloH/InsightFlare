import { describe, expect, it } from "vitest";

import { previewSiteTrackingConfig } from "@/lib/edge/sites/settings-store";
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
  it("strictly validates WebMCP opt-in, preserves old-editor writes and omits it for incompatible path rules", () => {
    const cfg = {
      toolKeys: ["search_docs"],
      maxConcurrent: 4,
      maxPerMinute: 20,
      recordErrors: false,
    };
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    for (const invalid of [
      true,
      { ...cfg, toolKeys: [] },
      { ...cfg, toolKeys: ["email@host.tld"] },
      { ...cfg, toolKeys: ["a", "a"] },
      { ...cfg, maxConcurrent: 64 },
      { ...cfg, maxPerMinute: 121 },
      { ...cfg, recordErrors: "yes" },
      { ...cfg, unexpected: "secret" },
    ]) {
      expect(isTrackerFeatureSettings({ ...base, webMcp: invalid })).toBe(
        false,
      );
      expect(
        normalizeTrackerFeatureSettings({ ...base, webMcp: invalid }),
      ).not.toHaveProperty("webMcp");
    }
    expect(isTrackerFeatureSettings({ ...base, webMcp: cfg })).toBe(true);
    const existing = normalizeSiteTrackingConfig({
      siteId: "one",
      siteDomain: "one.example",
      trackerFeatures: { ...base, webMcp: cfg },
    });
    expect(
      previewSiteTrackingConfig("one", existing, {
        settings: { trackerFeatures: base },
      }).trackerFeatures?.webMcp,
    ).toEqual(cfg);
    expect(
      previewSiteTrackingConfig("one", existing, {
        settings: { trackerFeatures: { ...base, webMcp: false } },
      }).trackerFeatures?.webMcp,
    ).toBe(false);
    const input = {
      siteId: "one",
      collectToken: "t",
      settings,
      features: { ...base, webMcp: cfg },
      euMode: false,
      sessionWindowMs: 100,
    };
    expect(planTrackerBuild(input).config).not.toHaveProperty("webMcp");
    expect(
      planTrackerBuild({ ...input, pathless404: true }).config.webMcp,
    ).toEqual(cfg);
  });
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

  it("accepts only bounded reviewed download selectors and preserves opt-in across legacy editors", () => {
    const features = DEFAULT_TRACKER_FEATURE_SETTINGS;
    const fileDownloads = {
      extensions: ["pdf"],
      allowedPaths: ["/docs/guide.pdf"],
      excludedPaths: ["/private/"],
      fileKeys: ["guide"],
    };
    expect(isTrackerFeatureSettings({ ...features, fileDownloads })).toBe(true);
    for (const bad of [
      { ...fileDownloads, fileKeys: ["private@example.test"] },
      { ...fileDownloads, allowedPaths: ["//elsewhere"] },
      { ...fileDownloads, allowedPaths: ["/private?x"] },
      { ...fileDownloads, extensions: ["pdf", "pdf"] },
      {
        ...fileDownloads,
        fileKeys: Array.from({ length: 33 }, (_, i) => "key" + i),
      },
      { ...fileDownloads, extra: true },
    ])
      expect(
        isTrackerFeatureSettings({ ...features, fileDownloads: bad }),
      ).toBe(false);
    const existing = normalizeSiteTrackingConfig({
      siteId: "test",
      siteDomain: "example.com",
      trackerFeatures: { ...features, fileDownloads },
    });
    expect(
      previewSiteTrackingConfig("test", existing, {
        settings: { trackerFeatures: features },
      }).trackerFeatures?.fileDownloads,
    ).toEqual(fileDownloads);
    expect(
      previewSiteTrackingConfig("test", existing, {
        settings: { trackerFeatures: { ...features, fileDownloads: false } },
      }).trackerFeatures?.fileDownloads,
    ).toBe(false);
    const input = {
      siteId: "test",
      collectToken: "t",
      settings,
      features: { ...features, fileDownloads },
      euMode: false,
      sessionWindowMs: 1000,
    };
    expect(planTrackerBuild(input).features).not.toContain("fileDownloads");
    expect(
      planTrackerBuild({ ...input, allowPathlessDownloads: true }),
    ).toMatchObject({ config: { fileDownloads } });
  });

  it("validates only bounded exact local error routes without enabling 404 on old sites", () => {
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    for (const notFound of [
      false,
      true,
      { configuredPaths: ["/404", "/docs/not-found"] },
    ]) {
      const submitted = { ...base, notFound };
      expect(isTrackerFeatureSettings(submitted)).toBe(true);
      expect(normalizeTrackerFeatureSettings(submitted).notFound).toEqual(
        notFound,
      );
    }
    expect(normalizeTrackerFeatureSettings(base)).not.toHaveProperty(
      "notFound",
    );
    for (const notFound of [
      { configuredPaths: ["//elsewhere.test/404"] },
      { configuredPaths: ["/404?person=name"] },
      { configuredPaths: ["/404#private"] },
      { configuredPaths: ["/docs/../404"] },
      { configuredPaths: ["/%2Fprivate"] },
      { configuredPaths: ["/404", "/404"] },
      { configuredPaths: Array.from({ length: 33 }, (_, i) => "/route-" + i) },
      { configuredPaths: ["/" + "a".repeat(512)] },
      { configuredPaths: [], script: "not-allowed" },
      { configuredPaths: "not-an-array" },
    ]) {
      const submitted = { ...base, notFound };
      expect(isTrackerFeatureSettings(submitted)).toBe(false);
      expect(normalizeTrackerFeatureSettings(submitted)).not.toHaveProperty(
        "notFound",
      );
    }
  });

  it("preserves site plugin settings for old editors and only ships safe 404 paths", () => {
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    const existing = normalizeSiteTrackingConfig({
      siteId: "one",
      siteDomain: "one.example",
      trackerFeatures: { ...base, notFound: { configuredPaths: ["/404"] } },
    });
    const edited = previewSiteTrackingConfig("one", existing, {
      settings: { trackerFeatures: { ...base, click: false } },
    });
    expect(edited.trackerFeatures?.notFound).toEqual({
      configuredPaths: ["/404"],
    });
    expect(edited.trackerFeatures?.click).toBe(false);
    expect(
      previewSiteTrackingConfig("one", existing, {
        settings: { trackerFeatures: { ...base, notFound: false } },
      }).trackerFeatures?.notFound,
    ).toBe(false);
    expect(
      previewSiteTrackingConfig("two", null, {
        settings: { trackerFeatures: base },
      }).trackerFeatures,
    ).not.toHaveProperty("notFound");
    const planInput = {
      siteId: "one",
      collectToken: "t",
      settings,
      euMode: false,
      sessionWindowMs: 1_000,
    };
    expect(
      planTrackerBuild({ ...planInput, features: existing.trackerFeatures! }),
    ).toEqual(planTrackerBuild({ ...planInput, features: base }));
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
