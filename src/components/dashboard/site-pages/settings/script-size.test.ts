import { gzipSync } from "node:zlib";

import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
import { DEFAULT_FILE_DOWNLOADS } from "@insightflare/sdk-config/file-download";
import { DEFAULT_TRACKER_FEATURE_SETTINGS } from "@insightflare/sdk-config/plugin-settings";
import { TRACKER_FEATURES } from "@insightflare/sdk-config/plugins";
import type { TrackerFeatureSettings } from "@insightflare/sdk-config/settings";
import {
  DEFAULT_DEFERRED,
  DEFAULT_QUEUE,
  planTrackerBuild,
} from "@insightflare/sdk-config/settings";
import { expect, it } from "vitest";

import { formatScriptSize, measureScript } from "./script-size";

const media = {
  mediaKeys: ["intro_video"],
  mediaTypes: ["video" as const],
  milestones: [25, 50, 75, 100] as Array<25 | 50 | 75 | 100>,
  reportPause: false,
};
const plan = (features: Partial<TrackerFeatureSettings> = {}) =>
  planTrackerBuild({
    siteId: "",
    settings: {
      trackQueryParams: true,
      trackHash: true,
      respectPrivacySignals: false,
    },
    features: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, ...features },
    euMode: false,
    sessionWindowMs: 1_800_000,
    pathless404: true,
  });

it("measures the whole script and every plugin", async () => {
  const sizes = await measureScript(plan());
  expect(sizes.compressed).toBeLessThan(sizes.raw);
  expect(sizes.compressed).toBeGreaterThan(gzipSync("").length);
  expect(Object.keys(sizes.plugins).sort()).toEqual(
    [...TRACKER_FEATURES].sort(),
  );
  for (const size of Object.values(sizes.plugins))
    expect(size).toBeGreaterThan(0);
});

it("counts shared code once and matches the change in the total", async () => {
  const before = await measureScript(plan());
  const after = await measureScript(plan({ youtube: media }));
  // The player code is already there, so Vimeo needs far less.
  expect(after.plugins.vimeo).toBeLessThan(before.plugins.vimeo / 2);
  expect(after.plugins.youtube).toBe(after.compressed - before.compressed);
});

it("measures plugins whose settings must match the selection", async () => {
  const sizes = await measureScript(
    plan({ queue: DEFAULT_QUEUE, deferred: DEFAULT_DEFERRED }),
  );
  expect(sizes.plugins.queue).toBeGreaterThan(0);
  expect(sizes.plugins.deferred).toBeGreaterThan(0);
});

it("formats sizes", () => {
  expect([undefined, 75, 3859].map(formatScriptSize)).toEqual([
    "—",
    "75 B",
    "3.9 KB",
  ]);
});

it("matches assembleTracker raw UTF-8 byte length across plans", async () => {
  const sampleSiteId = "3f0c9a52-7be1-4d86-a2f4-91c5d07e6b38";
  const allOff = Object.fromEntries(
    Object.keys(DEFAULT_TRACKER_FEATURE_SETTINGS).map((key) => [key, false]),
  ) as unknown as TrackerFeatureSettings;

  // Empty siteId falls back to the representative 36-char UUID stand-in.
  const emptySitePlan = plan();
  const emptySiteSizes = await measureScript(emptySitePlan);
  const expectedEmptySite = new TextEncoder().encode(
    assembleTracker(TRACKER_FRAGMENTS, emptySitePlan.features, {
      ...emptySitePlan.config,
      site: sampleSiteId,
    }),
  );
  expect(emptySiteSizes.raw).toBe(expectedEmptySite.length);

  const cases = [
    planTrackerBuild({
      siteId: sampleSiteId,
      settings: {
        trackQueryParams: true,
        trackHash: true,
        respectPrivacySignals: false,
      },
      features: DEFAULT_TRACKER_FEATURE_SETTINGS,
      euMode: false,
      sessionWindowMs: 1_800_000,
      pathless404: true,
    }),
    planTrackerBuild({
      siteId: "custom-site-id",
      settings: {
        trackQueryParams: true,
        trackHash: true,
        respectPrivacySignals: false,
      },
      features: DEFAULT_TRACKER_FEATURE_SETTINGS,
      euMode: false,
      sessionWindowMs: 1_800_000,
      pathless404: true,
    }),
    planTrackerBuild({
      siteId: sampleSiteId,
      settings: {
        trackQueryParams: false,
        trackHash: false,
        respectPrivacySignals: false,
      },
      features: allOff,
      euMode: false,
      sessionWindowMs: 1_800_000,
      pathless404: false,
    }),
    planTrackerBuild({
      siteId: sampleSiteId,
      settings: {
        trackQueryParams: true,
        trackHash: true,
        respectPrivacySignals: true,
      },
      features: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        queue: DEFAULT_QUEUE,
        deferred: DEFAULT_DEFERRED,
        youtube: media,
        fileDownloads: DEFAULT_FILE_DOWNLOADS,
      },
      euMode: true,
      sessionWindowMs: 1_800_000,
      pathless404: true,
    }),
  ];

  for (const buildPlan of cases) {
    const sizes = await measureScript(buildPlan);
    const assembled = new TextEncoder().encode(
      assembleTracker(TRACKER_FRAGMENTS, buildPlan.features, buildPlan.config),
    );
    expect(sizes.raw).toBe(assembled.length);
  }
});
