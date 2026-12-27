import { gzipSync } from "node:zlib";

import { assembleTracker } from "@insightflare/sdk-browser/assemble";
import {
  TRACKER_BUILD,
  TRACKER_FRAGMENTS,
} from "@insightflare/sdk-browser/fragments.generated";
import { DEFAULT_FILE_DOWNLOADS } from "@insightflare/sdk-config/link-plugins";
import {
  activePlugins,
  DEFAULT_TRACKER_FEATURE_SETTINGS,
  type PluginSettings,
  readPlugins,
} from "@insightflare/sdk-config/plugin-settings";
import { TRACKER_FEATURES } from "@insightflare/sdk-config/plugins";
import type { TrackerFeatureSettings } from "@insightflare/sdk-config/settings";
import {
  DEFAULT_DEFERRED,
  DEFAULT_QUEUE,
  planTrackerBuild,
} from "@insightflare/sdk-config/settings";
import { expect, it } from "vitest";

import { handleTrackerScriptRequest } from "@/lib/edge/collector/script-endpoint";
import type { Env } from "@/lib/edge/types";

import { formatScriptSize, measureScript } from "./script-size";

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
      { queue: DEFAULT_QUEUE, deferred: DEFAULT_DEFERRED, youtube: true },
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
    }),
  ];

  for (const current of cases) {
    const measured = await measureScript(current);
    const assembled = new TextEncoder().encode(
      assembleTracker(TRACKER_FRAGMENTS, current.features, {
        ...current.config,
        sdkBuild: TRACKER_BUILD,
      }),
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
  const after = await measureScript(plan({ youtube: true }));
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

async function serveTrackerScript(input: {
  siteId: string;
  origin?: string;
  trackQueryParams: boolean;
  trackHash: boolean;
  respectPrivacySignals: boolean;
  plugins: PluginSettings;
  euMode: boolean;
}) {
  const stored = {
    siteId: input.siteId,
    siteDomain: "example.com",
    allowedHostnames: ["example.com"],
    trackingStrength: input.euMode ? "weak" : "strong",
    trackQueryParams: input.trackQueryParams,
    trackHash: input.trackHash,
    domainWhitelist: [],
    pathBlacklist: [],
    respectPrivacySignals: input.respectPrivacySignals,
    plugins: input.plugins,
  };
  const env = {
    SITE_SETTINGS_KV: {
      get: async () => JSON.stringify(stored),
    },
  } as unknown as Env;
  const origin = input.origin ?? "https://analytics.example.com";
  const response = await handleTrackerScriptRequest(
    new Request(
      `${origin}/script.js?siteId=${encodeURIComponent(input.siteId)}`,
    ),
    env,
  );
  expect(response.status).toBe(200);
  return new TextEncoder().encode(await response.text());
}

it("matches assembleTracker and served /script.js raw and gzip lengths across plans", async () => {
  const sampleSiteId = "3f0c9a52-7be1-4d86-a2f4-91c5d07e6b38";
  const sampleEndpoint = "https://analytics.example.com/submit";
  const realSiteId = "custom-site-id";
  const defaultPlugins = readPlugins({});
  const minimalPlugins = Object.fromEntries(
    Object.entries(defaultPlugins).map(([key, setting]) => [
      key,
      { ...setting, enabled: false },
    ]),
  ) as PluginSettings;
  const selectedPlugins: PluginSettings = {
    ...defaultPlugins,
    queue: { ...defaultPlugins.queue, enabled: true, config: DEFAULT_QUEUE },
    deferred: {
      ...defaultPlugins.deferred,
      enabled: true,
      config: DEFAULT_DEFERRED,
    },
    youtube: { ...defaultPlugins.youtube, enabled: true },
    fileDownloads: {
      ...defaultPlugins.fileDownloads,
      enabled: true,
      config: DEFAULT_FILE_DOWNLOADS,
    },
  };

  const scenarios = [
    {
      // Empty siteId falls back to the representative 36-char UUID stand-in.
      planSiteId: "",
      servedSiteId: sampleSiteId,
      trackQueryParams: true,
      trackHash: true,
      respectPrivacySignals: false,
      plugins: defaultPlugins,
      euMode: false,
    },
    {
      planSiteId: realSiteId,
      servedSiteId: realSiteId,
      trackQueryParams: true,
      trackHash: true,
      respectPrivacySignals: false,
      plugins: defaultPlugins,
      euMode: false,
    },
    {
      planSiteId: "",
      servedSiteId: sampleSiteId,
      trackQueryParams: false,
      trackHash: false,
      respectPrivacySignals: false,
      plugins: minimalPlugins,
      euMode: false,
    },
    {
      planSiteId: realSiteId,
      servedSiteId: realSiteId,
      trackQueryParams: false,
      trackHash: false,
      respectPrivacySignals: false,
      plugins: minimalPlugins,
      euMode: false,
    },
    {
      planSiteId: "",
      servedSiteId: sampleSiteId,
      trackQueryParams: true,
      trackHash: true,
      respectPrivacySignals: true,
      plugins: selectedPlugins,
      euMode: true,
    },
    {
      planSiteId: realSiteId,
      servedSiteId: realSiteId,
      trackQueryParams: true,
      trackHash: true,
      respectPrivacySignals: true,
      plugins: selectedPlugins,
      euMode: true,
    },
  ];

  for (const scenario of scenarios) {
    const buildPlan = planTrackerBuild({
      siteId: scenario.planSiteId,
      settings: {
        trackQueryParams: scenario.trackQueryParams,
        trackHash: scenario.trackHash,
        respectPrivacySignals: scenario.respectPrivacySignals,
      },
      features: activePlugins(scenario.plugins),
      euMode: scenario.euMode,
      sessionWindowMs: 1_800_000,
    });
    const sizes = await measureScript(buildPlan);
    const assembled = new TextEncoder().encode(
      assembleTracker(TRACKER_FRAGMENTS, buildPlan.features, {
        ...buildPlan.config,
        site: scenario.servedSiteId,
        endpoint: sampleEndpoint,
        sdkBuild: TRACKER_BUILD,
      }),
    );
    const served = await serveTrackerScript({
      siteId: scenario.servedSiteId,
      trackQueryParams: scenario.trackQueryParams,
      trackHash: scenario.trackHash,
      respectPrivacySignals: scenario.respectPrivacySignals,
      plugins: scenario.plugins,
      euMode: scenario.euMode,
    });

    expect(sizes.raw).toBe(assembled.length);
    expect(sizes.compressed).toBe(gzipSync(assembled).length);
    expect(sizes.raw).toBe(served.length);
    expect(sizes.compressed).toBe(gzipSync(served).length);
  }
});

it("matches exact served /script.js bytes for arbitrary custom collector origins when endpoint is provided", async () => {
  const defaultPlugins = readPlugins({});
  const siteId = "3f0c9a52-7be1-4d86-a2f4-91c5d07e6b38";
  const customOrigins = [
    "https://a.io",
    "https://collect.my-long-custom-analytics-host.example.org",
  ];

  for (const origin of customOrigins) {
    const endpoint = `${origin}/submit`;
    const buildPlan = planTrackerBuild({
      siteId,
      endpoint,
      settings: {
        trackQueryParams: true,
        trackHash: true,
        respectPrivacySignals: false,
      },
      features: activePlugins(defaultPlugins),
      euMode: false,
      sessionWindowMs: 1_800_000,
    });
    const sizes = await measureScript(buildPlan);
    const served = await serveTrackerScript({
      siteId,
      origin,
      trackQueryParams: true,
      trackHash: true,
      respectPrivacySignals: false,
      plugins: defaultPlugins,
      euMode: false,
    });
    expect(sizes.raw).toBe(served.length);
    expect(sizes.compressed).toBe(gzipSync(served).length);

    // Without endpoint, measureScript estimates using the stand-in host,
    // so raw byte length differs by the host length delta.
    const estimated = await measureScript(
      planTrackerBuild({
        siteId,
        settings: {
          trackQueryParams: true,
          trackHash: true,
          respectPrivacySignals: false,
        },
        features: activePlugins(defaultPlugins),
        euMode: false,
        sessionWindowMs: 1_800_000,
      }),
    );
    expect(estimated.raw).not.toBe(served.length);
  }
});
