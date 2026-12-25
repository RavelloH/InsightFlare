/** Sites that visitors install like an app. */
import { matches, oneOf } from "./event-fields";
import type { SystemEventDefinition } from "./registry";

export const PWA_INSTALL_PROMPT = "#pwa_install_prompt";
export const PWA_INSTALL = "#pwa_install";
export const PWA_LAUNCH = "#pwa_launch";

const pwa = {
  kind: "observation",
  allowedSources: ["browser"],
  browserProducers: ["pwa"],
  schemaVersion: 1,
  automatic: true,
} as const;

export const pwaDefinitions = [
  {
    ...pwa,
    name: PWA_INSTALL_PROMPT,
    id: -116,
    fields: { outcome: "fact", source: "fact" },
    validate: (p: Record<string, unknown>) =>
      matches(p, {
        outcome: oneOf(["shown", "accepted", "dismissed"]),
        source: oneOf(["app", "supported_browser"]),
      }),
  },
  {
    ...pwa,
    name: PWA_INSTALL,
    id: -117,
    fields: { source: "fact" },
    validate: (p: Record<string, unknown>) =>
      matches(p, { source: oneOf(["browser_event", "app_confirmed"]) }),
  },
  {
    ...pwa,
    name: PWA_LAUNCH,
    id: -118,
    fields: { displayMode: "fact", detection: "fact" },
    validate: (p: Record<string, unknown>) =>
      matches(p, {
        displayMode: oneOf(["standalone", "fullscreen", "minimal_ui"]),
        detection: oneOf(["media_query", "platform"]),
      }),
  },
] as const satisfies readonly SystemEventDefinition[];
