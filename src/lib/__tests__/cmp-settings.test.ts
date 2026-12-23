import { DEFAULT_TRACKER_FEATURE_SETTINGS as base } from "@insightflare/sdk-config/plugin-settings";
import {
  DEFAULT_CMP,
  planTrackerBuild,
} from "@insightflare/sdk-config/settings";
import { expect, it } from "vitest";

import { acceptsPlugins } from "@/test/plugins";

const config = { cmp: DEFAULT_CMP };
it("validates only an explicit provider", () => {
  for (const v of [
    { ...DEFAULT_CMP, timeoutMs: -1 },
    { ...DEFAULT_CMP, category: "x/y" },
    { ...DEFAULT_CMP, provider: "tcf" },
    { ...DEFAULT_CMP, waitForConsent: false },
  ])
    expect(acceptsPlugins({ cmp: v })).toBe(false);
  expect(acceptsPlugins(config)).toBe(true);
  const input = {
    siteId: "x",
    collectToken: "t",
    sessionWindowMs: 42,
    euMode: false,
    settings: {
      trackQueryParams: false,
      trackHash: false,
      respectPrivacySignals: true,
    },
  };
  expect(
    planTrackerBuild({ ...input, features: { ...base, ...config } }).features,
  ).toContain("cmp");
  expect(
    planTrackerBuild({ ...input, features: base }).config,
  ).not.toHaveProperty("cmp");
});
