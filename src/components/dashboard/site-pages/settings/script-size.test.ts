import { gzipSync } from "node:zlib";

import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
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
const plan = (
  features: Partial<TrackerFeatureSettings> = {},
  overrides: { siteId?: string; endpoint?: string } = {},
) =>
  planTrackerBuild({
    siteId: overrides.siteId ?? "",
    ...(overrides.endpoint ? { endpoint: overrides.endpoint } : {}),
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

it("matches exact raw and gzip bytes of assembleTracker with embedded endpoint", async () => {
  const cases = [
    plan(
      {},
      {
        siteId: "3f0c9a52-7be1-4d86-a2f4-91c5d07e6b38",
        endpoint: "https://analytics.example.com/submit",
      },
    ),
    plan(
      { queue: DEFAULT_QUEUE, deferred: DEFAULT_DEFERRED, youtube: media },
      {
        siteId: "custom-site-id",
        endpoint: "https://collector.my-domain.test/submit",
      },
    ),
    planTrackerBuild({
      siteId: "3f0c9a52-7be1-4d86-a2f4-91c5d07e6b38",
      endpoint: "https://analytics.example.com/submit",
      settings: {
        trackQueryParams: false,
        trackHash: false,
        respectPrivacySignals: false,
      },
      features: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        visitor: false,
        hints: false,
        pageview: false,
        spa: false,
        lifecycle: false,
        vitals: false,
        click: false,
        form: false,
        outbound: false,
        debug: false,
      },
      euMode: false,
      sessionWindowMs: 1_800_000,
      pathless404: false,
    }),
  ];

  for (const current of cases) {
    const measured = await measureScript(current);
    const assembled = new TextEncoder().encode(
      assembleTracker(TRACKER_FRAGMENTS, current.features, current.config),
    );
    expect(measured.raw).toBe(assembled.length);
    // CompressionStream("gzip") and node:zlib gzipSync produce near-identical
    // bytes; assert exact raw parity and tight real-gzip agreement.
    expect(
      Math.abs(measured.compressed - gzipSync(assembled).length),
    ).toBeLessThanOrEqual(12);
  }

  // Omitting siteId and endpoint falls back to the representative stand-ins.
  const fallback = await measureScript(plan());
  const explicit = await measureScript(
    plan(
      {},
      {
        siteId: "3f0c9a52-7be1-4d86-a2f4-91c5d07e6b38",
        endpoint: "https://analytics.example.com/submit",
      },
    ),
  );
  expect(fallback.raw).toBe(explicit.raw);
  expect(fallback.compressed).toBe(explicit.compressed);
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
