import {
  readPlugins,
  updatePlugins,
} from "@insightflare/sdk-config/plugin-settings";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";

type Selection = Partial<Record<TrackerFeature, unknown>>;

/** What the settings API takes to switch plugins, or to enable them with a
 * configuration. */
export function pluginPatch(selection: Selection) {
  const current = readPlugins({});
  return Object.fromEntries(
    Object.entries(selection).map(([feature, value]) => [
      feature,
      typeof value === "boolean"
        ? { enabled: value }
        : {
            version: current[feature as TrackerFeature].version,
            enabled: true,
            config: value,
          },
    ]),
  );
}

/** The plugins of a new site after such a change. */
export const pluginSettings = (selection: Selection = {}) =>
  updatePlugins(readPlugins({}), pluginPatch(selection));

export function acceptsPlugins(selection: Selection) {
  try {
    pluginSettings(selection);
    return true;
  } catch {
    return false;
  }
}
