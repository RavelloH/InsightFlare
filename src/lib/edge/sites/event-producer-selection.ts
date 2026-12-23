import { DEFAULT_TRACKER_FEATURE_SETTINGS } from "@insightflare/sdk-config/settings";
import { systemEventRegistry } from "@insightflare/sdk-core/registry";

import type { Env } from "@/lib/edge/types";

import { readSiteTrackingConfig } from "./settings-store";

export type BrowserProducerState = "on" | "off" | "unknown" | "not_applicable";

/** One authorized settings read. Return only plugin selection, never raw site settings. */
export async function readEventProducerSelection(
  env: Env,
  siteId: string,
): Promise<ReadonlyMap<string, BrowserProducerState>> {
  const config = await readSiteTrackingConfig(env, siteId).catch(() => null);
  // Missing/malformed/unavailable config cannot establish that any producer is off.
  const features = config?.trackerFeatures ?? DEFAULT_TRACKER_FEATURE_SETTINGS;
  const states = new Map<string, BrowserProducerState>();
  for (const {
    name,
    allowedSources,
    browserProducers,
  } of systemEventRegistry.definitions) {
    if (!allowedSources.includes("browser")) states.set(name, "not_applicable");
    else if (!config?.siteDomain || !browserProducers?.length)
      states.set(name, "unknown");
    else {
      const selected = browserProducers.some((key) =>
        key === "outbound"
          ? config.autoTrackOutboundLinks
          : Object.hasOwn(features, key) &&
            Boolean(features[key as keyof typeof features]),
      );
      states.set(name, selected ? "on" : "off");
    }
  }
  return states;
}
