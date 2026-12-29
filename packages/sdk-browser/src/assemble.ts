// The Worker concatenates trusted, pre-minified fragments. Configuration
// is embedded as escaped JSON; no code is compiled at request time.
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import {
  TRACKER_DEPENDENCIES,
  TRACKER_FEATURES,
  TRACKER_MODULES,
} from "@insightflare/sdk-config/plugins";
import type {
  TrackerFeature,
  TrackerModule,
} from "@insightflare/sdk-config/plugins";

export type TrackerAssemblyError =
  "unknown_feature" | "missing_fragment" | "missing_config" | "invalid_config";

export class TrackerAssemblyFailure extends Error {
  constructor(readonly code: TrackerAssemblyError) {
    super(`tracker assembly failed: ${code}`);
  }
}

export const dependenciesOf = (name: TrackerModule) =>
  (
    TRACKER_DEPENDENCIES as Partial<
      Record<TrackerModule, readonly TrackerModule[]>
    >
  )[name] ?? [];

/** Plugins whose settings only the Worker needs, or that have none. */
const WITHOUT_CONFIG: ReadonlySet<TrackerFeature> = new Set([
  "visitor",
  "hints",
  "pageview",
  "spa",
  "lifecycle",
  "click",
  "form",
  "debug",
  "pwa",
  "printTracking",
  "formInteraction",
  "youtube",
  "vimeo",
]);

/** Include each selected feature and its earlier dependencies only once. */
export function trackerModules(
  features: readonly string[],
  respectSignals = false,
  urlParameters = false,
  beforeSend = false,
): TrackerModule[] {
  const selected = new Set<TrackerModule>(["kernel", "boot"]);
  if (urlParameters) selected.add("urlParameters");
  if (respectSignals) selected.add("privacySignals");
  if (beforeSend) selected.add("beforeSend");
  for (const feature of features) {
    if (!(TRACKER_FEATURES as readonly string[]).includes(feature))
      throw new TrackerAssemblyFailure("unknown_feature");
    selected.add(feature as TrackerFeature);
  }
  // Dependencies point strictly backwards (asserted at build time).
  for (const name of [...TRACKER_MODULES].reverse())
    if (selected.has(name))
      for (const dependency of dependenciesOf(name)) selected.add(dependency);
  return TRACKER_MODULES.filter((name) => selected.has(name));
}

/** JSON safe even in an inline classic script. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function assembleTracker(
  fragments: Readonly<Record<string, string>>,
  features: readonly TrackerFeature[],
  config: RuntimeConfig,
): string {
  if (
    typeof config.site !== "string" ||
    !Number.isFinite(config.window) ||
    config.window <= 0
  ) {
    throw new TrackerAssemblyFailure("invalid_config");
  }
  const { urlParameterPolicy: configuredPolicy } = config;
  const query = config.query ? configuredPolicy?.query : undefined;
  const hash = config.hash ? configuredPolicy?.hash : undefined;
  const urlParameterPolicy = query || hash ? { query, hash } : undefined;
  const modules = trackerModules(
    features,
    config.respectPrivacySignals !== false,
    !!urlParameterPolicy,
    config.beforeSend !== false,
  );
  for (const feature of features)
    if (
      !WITHOUT_CONFIG.has(feature) &&
      config[feature as keyof RuntimeConfig] === undefined
    )
      throw new TrackerAssemblyFailure("missing_config");
  const kernel =
    config.allowPageUrlHook !== true
      ? "kernel"
      : modules.includes("linkTarget")
        ? "kernelUrlTargets"
        : "kernelUrlHook";
  const body = modules.map((name) => {
    const key =
      name === "kernel"
        ? kernel + (urlParameterPolicy ? "Parameters" : "")
        : name === "vitals"
          ? name +
            (features.includes("cmp") ? "Cmp" : "") +
            (features.includes("debug") ? "Debug" : "")
          : name;
    const fragment = fragments[key];
    if (!fragment) throw new TrackerAssemblyFailure("missing_fragment");
    return fragment;
  });
  // The browser only gets what the shipped fragments use. Absent and false mean
  // the same to it, and JSON.stringify leaves out undefined.
  const payload = {
    site: config.site,
    endpoint: config.endpoint || undefined,
    query: config.query || undefined,
    hash: config.hash || undefined,
    urlParameterPolicy,
    window: features.includes("lifecycle") ? config.window : undefined,
    sdkBuild:
      features.includes("vitals") && features.includes("debug")
        ? config.sdkBuild
        : undefined,
    ...Object.fromEntries(
      features.map((feature) => [
        feature,
        config[feature as keyof RuntimeConfig],
      ]),
    ),
  };
  return `(cfg=>{${body.join("")}})(${scriptJson(payload)});\n`;
}
