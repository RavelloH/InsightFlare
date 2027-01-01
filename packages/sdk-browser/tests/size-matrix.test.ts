import { gzipSync } from "node:zlib";

import { expect, it } from "vitest";

import { assembleTracker } from "../src/assemble";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { TRACKER_FEATURES } from "@insightflare/sdk-config/plugins";
import {
  activePlugins,
  readPlugins,
} from "@insightflare/sdk-config/plugin-settings";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import type { TrackerFeatureSettings } from "@insightflare/sdk-config/settings";
import { planTrackerBuild } from "@insightflare/sdk-config/settings";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";

/** What a new site starts with. */
const DEFAULT = [
  "visitor",
  "hints",
  "pageview",
  "spa",
  "lifecycle",
  "vitals",
  "click",
  "form",
] as const satisfies readonly TrackerFeature[];
const WITHOUT_VITALS = DEFAULT.filter((name) => name !== "vitals");
const URL_PARAMETERS: RuntimeConfig["urlParameterPolicy"] = {
  query: { mode: "allow", keep: ["page"], redact: [] },
};

const plugins = readPlugins({});
/** As the Worker plans it, with every plugin at its default settings. */
const planned = (features: readonly TrackerFeature[]) =>
  planTrackerBuild({
    siteId: "3f0c9a52-7be1-4d86-a2f4-91c5d07e6b38",
    endpoint: "https://analytics.example.com/submit",
    settings: {
      trackQueryParams: true,
      trackHash: true,
      respectPrivacySignals: true,
    },
    features: Object.fromEntries(
      features.map((name) => {
        const { config } = plugins[name];
        return [name, Object.keys(config).length > 0 ? config : true];
      }),
    ) as unknown as TrackerFeatureSettings,
    euMode: false,
    sessionWindowMs: 30 * 60 * 1000,
    beforeSend: false,
  }).config;

it("measures what a new site starts with", () => {
  const active = activePlugins(plugins);
  expect(TRACKER_FEATURES.filter((name) => active[name])).toEqual(DEFAULT);
});

/**
 * The whole script of fixed setups, in bytes. The limits leave about 1% of room.
 * Raise one only for something visitors should download.
 */
it.each<
  [
    name: string,
    features: readonly TrackerFeature[],
    config: Partial<RuntimeConfig>,
    raw: number,
    gzip: number,
  ]
>([
  ["no plugins", [], {}, 4_050, 2_110],
  ["new site", DEFAULT, {}, 10_000, 4_800],
  ["new site without vitals", WITHOUT_VITALS, {}, 7_250, 3_550],
  ["new site and consent", [...DEFAULT, "cmp"], {}, 10_600, 5_050],
  ["new site and queue", [...DEFAULT, "deferred", "queue"], {}, 11_650, 5_560],
  ["new site and beforeSend", DEFAULT, { beforeSend: true }, 10_550, 5_020],
  [
    "new site and transformUrl",
    DEFAULT,
    { allowPageUrlHook: true },
    10_950,
    5_220,
  ],
  [
    "new site and URL parameters",
    DEFAULT,
    { urlParameterPolicy: URL_PARAMETERS },
    11_300,
    5_360,
  ],
  [
    "older site with outbound links and debug",
    [...DEFAULT, "outbound", "debug"],
    { beforeSend: true },
    13_300,
    6_260,
  ],
  ["everything", TRACKER_FEATURES, { beforeSend: true }, 49_500, 20_950],
])("%s stays small", (_name, features, config, raw, gzip) => {
  const code = assembleTracker(TRACKER_FRAGMENTS, features, {
    ...planned(features),
    sdkBuild: "0123456789abcdef",
    ...config,
  });
  expect(Buffer.byteLength(code)).toBeLessThanOrEqual(raw);
  expect(gzipSync(code).length).toBeLessThanOrEqual(gzip);
});
