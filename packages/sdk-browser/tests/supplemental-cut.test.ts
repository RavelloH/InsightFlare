import { describe, it, expect } from "vitest";
import { assembleTracker, trackerModules } from "../src/assemble";
import { TRACKER_FRAGMENTS } from "../src/fragments.generated";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { BASE_CONFIG, defaultConfig } from "./harness";
const optional = ["anchorNavigation", "uiInteraction", "engagement"] as const;
const fixtures: Partial<RuntimeConfig> = {
  anchorNavigation: {
    markers: [{ key: "approved_anchor" }],
    allowApp: true,
    maxPerMinute: 4,
  },
  uiInteraction: {
    components: [
      {
        key: "approved_component",
        type: "accordion",
        actions: ["expand"],
        options: [],
        maxPerMinute: 8,
      },
    ],
  },
  engagement: {
    idleTimeoutMs: 30000,
    initialActivity: "require_activity",
    signals: ["keyboard"],
    maxSegmentsPerView: 4,
    minSegmentMs: 1000,
  },
};
describe("three supplemental static slices", () => {
  it("omits every optional fragment and config from representative all-off scripts", () => {
    const profiles: TrackerFeature[][] = [
      [],
      ["pageview", "visitor", "lifecycle", "spa", "outbound", "click", "queue"],
    ];
    for (const features of profiles) {
      const settings = defaultConfig(features);
      const a = assembleTracker(TRACKER_FRAGMENTS, features, settings);
      const b = assembleTracker(TRACKER_FRAGMENTS, features, {
        ...settings,
        ...fixtures,
      });
      expect(a).toBe(b);
      const mods = trackerModules(features);
      for (const plugin of optional) expect(mods).not.toContain(plugin);
      expect(a).not.toMatch(
        /approved_(anchor|component)|#anchor_navigation|#ui_interaction|#engagement|beginUiInteraction|reportAnchorNavigation/,
      );
    }
  });
  it("validates all eight optional combinations against independent exact omissions", () => {
    for (let mask = 0; mask < 8; mask++) {
      const enabled = optional.filter((_, i) => ((2 ** i) & mask) !== 0);
      const script = assembleTracker(TRACKER_FRAGMENTS, enabled, {
        ...BASE_CONFIG,
        ...fixtures,
      });
      const keys = [
        "approved_anchor",
        "approved_component",
        "#engagement",
      ] as const;
      optional.forEach((plugin, i) => {
        expect(script.includes(keys[i])).toBe(enabled.includes(plugin));
        expect(trackerModules(enabled).includes(plugin)).toBe(
          enabled.includes(plugin),
        );
      });
    }
  });
});
