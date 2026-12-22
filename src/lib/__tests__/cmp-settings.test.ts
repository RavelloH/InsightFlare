import {
  DEFAULT_CMP,
  DEFAULT_TRACKER_FEATURE_SETTINGS as base,
  isTrackerFeatureSettings,
  planTrackerBuild,
} from "@insightflare/sdk-config/settings";
import { expect, it } from "vitest";

import { previewSiteTrackingConfig } from "@/lib/edge/sites/settings-store";
import { normalizeSiteTrackingConfig } from "@/lib/site-settings";
const config = { cmp: DEFAULT_CMP };
it("validates only an explicit provider; old editor cannot silently remove the policy", () => {
  for (const v of [
    true,
    { ...DEFAULT_CMP, timeoutMs: -1 },
    { ...DEFAULT_CMP, category: "x/y" },
    { ...DEFAULT_CMP, provider: "tcf" },
    { ...DEFAULT_CMP, waitForConsent: false },
  ])
    expect(isTrackerFeatureSettings({ ...base, cmp: v })).toBe(false);
  expect(isTrackerFeatureSettings({ ...base, ...config })).toBe(true);
  const existing = normalizeSiteTrackingConfig({
    siteDomain: "x.test",
    siteId: "x",
    trackerFeatures: { ...base, ...config },
  });
  expect(
    previewSiteTrackingConfig("x", existing, {
      settings: { trackerFeatures: base },
    }).trackerFeatures?.cmp,
  ).toEqual(DEFAULT_CMP);
  const input = {
    siteId: "x",
    collectToken: "t",
    sessionWindowMs: 42,
    euMode: false,
    settings: {
      trackQueryParams: false,
      trackHash: false,
      respectPrivacySignals: true,
      autoTrackOutboundLinks: false,
      performanceSampleRate: 0,
    },
  };
  expect(
    planTrackerBuild({ ...input, features: { ...base, ...config } }).features,
  ).toContain("cmp");
  expect(
    planTrackerBuild({ ...input, features: base }).config,
  ).not.toHaveProperty("cmp");
});
