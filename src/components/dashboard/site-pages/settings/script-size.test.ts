import { gzipSync } from "node:zlib";

import { TRACKER_FEATURES } from "@insightflare/sdk-config/plugins";
import type { TrackerFeatureSettings } from "@insightflare/sdk-config/settings";
import {
  DEFAULT_DEFERRED,
  DEFAULT_QUEUE,
  DEFAULT_TRACKER_FEATURE_SETTINGS,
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
    collectToken: "",
    settings: {
      trackQueryParams: true,
      trackHash: true,
      respectPrivacySignals: false,
      autoTrackOutboundLinks: false,
      performanceSampleRate: 0,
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
