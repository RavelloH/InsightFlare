// What a site stores for each plugin: a version, a switch and a configuration.
//
// The switch never touches the configuration, so turning a plugin off keeps
// its settings. Stored values are brought up to date when they are read and
// written back in full with the next save. None of this reaches the browser:
// it only ever receives the outcome of activePlugins().
import type { LinkPlugin } from "@insightflare/sdk-core/link-observations";

import { validAnchor, validUi } from "./anchor-ui";
import { validCommerce } from "./commerce-bridge";
import { validCustomDom } from "./custom-dom";
import { validDataLayer } from "./data-layer";
import {
  isElementClickConfig,
  isElementImpressionConfig,
} from "./element-observations";
import { DEFAULT_ENGAGEMENT, validEngagementConfig } from "./engagement";
import { DEFAULT_FILE_DOWNLOADS, isFileDownloadConfig } from "./file-download";
import { isFileSelectionSetting } from "./file-selection";
import type { FormCopyFeature } from "./form-copy-settings";
import { validFormCopyConfig } from "./form-copy-settings";
import { defaultLinkSettings, validLinkSettings } from "./link-observations";
import type { HtmlMediaConfig } from "./media";
import { isHtmlMediaConfig, isRemoteMediaConfig } from "./media";
import { validOutboundUrlTargets } from "./outbound-url-hook";
import type { TrackerFeature } from "./plugins";
import { TRACKER_FEATURES } from "./plugins";
import {
  DEFAULT_NETWORK,
  DEFAULT_PRINT,
  validNetworkConfig,
  validPrintConfig,
} from "./print-network";
import type { TrackerFeatureSettings } from "./settings";
import {
  DEFAULT_CMP,
  DEFAULT_DEFERRED,
  DEFAULT_QUEUE,
  TRACKER_404_WITHHELD_PATH,
} from "./settings";
import { DEFAULT_SITE_SEARCH, isSiteSearchConfig } from "./site-search";
import { isWebMcpConfig } from "./webmcp";

type RecordValue = Record<string, unknown>;

/** The configuration of one plugin. Plugins that are only a switch have none. */
export type PluginConfig<K extends TrackerFeature> = [
  Extract<TrackerFeatureSettings[K], object>,
] extends [never]
  ? Record<string, never>
  : Extract<TrackerFeatureSettings[K], object>;

export interface PluginSetting<Config = unknown> {
  version: number;
  enabled: boolean;
  config: Config;
}

/** A newer version, or a damaged value, is kept as it was found: check
 * pluginIssue() before relying on the type of a configuration. */
export type PluginSettings = {
  [K in TrackerFeature]: PluginSetting<PluginConfig<K>>;
};

export interface PluginDefinition<Config = unknown> {
  version: number;
  /** Selected for new sites. */
  selected?: true;
  /** A plugin without `config` is only a switch. */
  config?: Config;
  valid?: (value: unknown) => boolean;
  /** migrations[n] turns a version n + 1 configuration into version n + 2. */
  migrations?: readonly ((config: RecordValue) => RecordValue)[];
}

/** For plugins that no longer need anything registered first: their earlier
 * settings do not say what the current ones should be. */
const startOver = (): RecordValue => ({});

const isRecord = (value: unknown): value is RecordValue =>
  !!value && typeof value === "object" && !Array.isArray(value);

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

const hasOnly = (value: unknown, keys: readonly string[]) =>
  isRecord(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const integer = (value: unknown, min: number, max: number) =>
  Number.isInteger(value) &&
  (value as number) >= min &&
  (value as number) <= max;

function validCmp(value: unknown) {
  const cmp = value as RecordValue;
  return (
    hasOnly(value, ["provider", "category", "timeoutMs"]) &&
    cmp.provider === "explicit" &&
    typeof cmp.category === "string" &&
    /^[a-z][a-z0-9_-]{0,39}$/.test(cmp.category) &&
    integer(cmp.timeoutMs, 0, 300_000)
  );
}

function validNotFound(value: unknown) {
  if (!hasOnly(value, ["configuredPaths"])) return false;
  const paths = (value as RecordValue).configuredPaths;
  return (
    Array.isArray(paths) &&
    paths.length <= 32 &&
    new Set(paths).size === paths.length &&
    paths.every(
      (path) =>
        typeof path === "string" &&
        path.length <= 512 &&
        /^\/(?:[A-Za-z0-9._~:-]+\/)*[A-Za-z0-9._~:-]*$/u.test(path) &&
        path === path.trim() &&
        !path.split("/").some((part) => part === "." || part === "..") &&
        path !== TRACKER_404_WITHHELD_PATH,
    )
  );
}

function validDeferred(value: unknown) {
  const deferred = value as RecordValue;
  return (
    hasOnly(value, ["max", "ttlSeconds"]) &&
    integer(deferred.max, 1, 500) &&
    integer(deferred.ttlSeconds, 1, 23 * 3600)
  );
}

function validQueue(value: unknown) {
  const queue = value as RecordValue;
  return (
    hasOnly(value, ["batch", "waitMs", "retries", "max"]) &&
    integer(queue.batch, 1, 20) &&
    integer(queue.waitMs, 0, 30_000) &&
    integer(queue.retries, 0, 5) &&
    integer(queue.max, queue.batch as number, 1000)
  );
}

const links = <K extends LinkPlugin>(feature: K) => ({
  version: 1,
  config: defaultLinkSettings(feature) as PluginConfig<K>,
  valid: (value: unknown) => validLinkSettings(feature, value),
});

const forms = (feature: FormCopyFeature) => ({
  version: 1,
  config: { rules: [] },
  valid: (value: unknown) => validFormCopyConfig(value, feature),
});

const media = (
  mediaTypes: HtmlMediaConfig["mediaTypes"],
  valid: (value: unknown) => boolean,
) => ({
  version: 1,
  config: {
    mediaKeys: [],
    mediaTypes,
    milestones: [25, 50, 75, 100] as HtmlMediaConfig["milestones"],
    reportPause: true,
  },
  valid,
});

/** The only place a plugin's version, defaults and checks are defined. A
 * default is where editing starts; some need more before they can be enabled. */
const DEFINITIONS: {
  [K in TrackerFeature]: PluginDefinition<PluginConfig<K>>;
} = {
  visitor: { version: 1, selected: true },
  hints: { version: 1, selected: true },
  pageview: { version: 1, selected: true },
  spa: { version: 1, selected: true },
  lifecycle: { version: 1, selected: true },
  vitals: {
    version: 1,
    selected: true,
    config: { sampleRate: 100 },
    valid: (value) =>
      hasOnly(value, ["sampleRate"]) &&
      typeof (value as RecordValue).sampleRate === "number" &&
      ((value as RecordValue).sampleRate as number) > 0 &&
      ((value as RecordValue).sampleRate as number) <= 100,
  },
  click: { version: 1, selected: true },
  form: { version: 1, selected: true },
  outbound: {
    version: 1,
    config: { urlHookTargets: [] },
    valid: (value) =>
      hasOnly(value, ["urlHookTargets"]) &&
      validOutboundUrlTargets((value as RecordValue).urlHookTargets),
  },
  debug: { version: 1 },
  deferred: { version: 1, config: DEFAULT_DEFERRED, valid: validDeferred },
  queue: { version: 1, config: DEFAULT_QUEUE, valid: validQueue },
  notFound: {
    version: 1,
    config: { configuredPaths: [] },
    valid: validNotFound,
  },
  internalLinks: links("internalLinks"),
  contactLinks: links("contactLinks"),
  shareTracking: links("shareTracking"),
  fileDownloads: {
    version: 1,
    config: DEFAULT_FILE_DOWNLOADS,
    valid: isFileDownloadConfig,
  },
  commerce: {
    version: 1,
    config: {
      maxPerMinute: 20,
      quoteCurrency: false,
      itemKeys: [],
      categories: [],
      targets: {
        begin_checkout: "begin_checkout",
        purchase_intent: "purchase_intent",
      },
    },
    valid: validCommerce,
  },
  customDom: {
    version: 1,
    config: {
      maxPerMinute: 20,
      rules: [
        {
          source: "if:analytics:article_bookmark",
          target: "article_bookmark",
          fields: [
            {
              from: "state",
              to: "state",
              type: "enum",
              values: ["added", "removed"],
            },
          ],
        },
      ],
    },
    valid: validCustomDom,
  },
  dataLayer: {
    version: 1,
    config: {
      maxPerMinute: 20,
      rules: [
        {
          source: "sign_up",
          target: "signup_intent",
          fields: [
            {
              from: "method",
              to: "method",
              type: "enum",
              values: ["email", "social"],
            },
          ],
        },
      ],
    },
    valid: (value) => validDataLayer(value),
  },
  fileSelection: {
    version: 1,
    config: { rules: [] },
    valid: isFileSelectionSetting,
  },
  webMcp: {
    version: 1,
    config: {
      toolKeys: [],
      recordErrors: false,
      maxConcurrent: 4,
      maxPerMinute: 20,
    },
    valid: isWebMcpConfig,
  },
  pwa: { version: 1 },
  printTracking: {
    version: 1,
    config: DEFAULT_PRINT,
    valid: validPrintConfig,
  },
  networkConnectivity: {
    version: 1,
    config: DEFAULT_NETWORK,
    valid: validNetworkConfig,
  },
  anchorNavigation: {
    version: 1,
    config: {
      markers: [{ key: "configuration" }],
      allowApp: false,
      maxPerMinute: 20,
    },
    valid: validAnchor,
  },
  uiInteraction: {
    version: 1,
    config: {
      components: [
        {
          key: "faq",
          type: "accordion",
          actions: ["expand", "collapse"],
          options: [],
          maxPerMinute: 20,
        },
      ],
    },
    valid: validUi,
  },
  engagement: {
    version: 1,
    config: DEFAULT_ENGAGEMENT,
    valid: validEngagementConfig,
  },
  elementClick: {
    version: 1,
    config: { markers: [] },
    valid: isElementClickConfig,
  },
  elementImpression: {
    version: 1,
    config: {
      markers: [],
      threshold: 50,
      minVisibleMs: 1000,
      maxObserved: 100,
    },
    valid: isElementImpressionConfig,
  },
  formInteraction: forms("formInteraction"),
  clipboard: forms("clipboard"),
  formField: forms("formField"),
  htmlMedia: media(["audio", "video"], isHtmlMediaConfig),
  siteSearch: {
    version: 2,
    config: DEFAULT_SITE_SEARCH,
    valid: isSiteSearchConfig,
    migrations: [startOver],
  },
  cmp: { version: 1, config: DEFAULT_CMP, valid: validCmp },
  youtube: media(["video"], isRemoteMediaConfig),
  vimeo: media(["video"], isRemoteMediaConfig),
};

const validConfig = (definition: PluginDefinition, config: unknown) =>
  isRecord(config) &&
  (definition.valid
    ? definition.valid(config)
    : Object.keys(config).length === 0);

// Plain data only: structuredClone is not available on every platform.
const defaultConfig = (definition: PluginDefinition): RecordValue =>
  JSON.parse(JSON.stringify(definition.config ?? {}));

/** Bring one stored value up to the current version, without judging it. */
export function readPlugin(
  definition: PluginDefinition,
  stored: unknown,
): PluginSetting {
  const { version } = definition;
  if (stored === undefined)
    return {
      version,
      enabled: definition.selected === true,
      config: defaultConfig(definition),
    };
  if (
    !isRecord(stored) ||
    !Number.isInteger(stored.version) ||
    (stored.version as number) < 1 ||
    typeof stored.enabled !== "boolean"
  )
    return { version, enabled: false, config: defaultConfig(definition) };
  const setting = stored as unknown as PluginSetting;
  const { enabled } = setting;
  if (setting.version > version) return { ...setting };
  if (setting.config === undefined)
    return { version, enabled, config: defaultConfig(definition) };
  if (!isRecord(setting.config)) return { ...setting };
  let config = setting.config;
  try {
    for (const migrate of (definition.migrations ?? []).slice(
      setting.version - 1,
    ))
      config = migrate(config);
  } catch {
    return { ...setting };
  }
  return {
    version,
    enabled,
    config: { ...defaultConfig(definition), ...config },
  };
}

/** Every plugin, up to date. One without a stored value gets the defaults of a
 * new site. Plugins this version does not know are kept for one that does. */
export function readPlugins(stored: unknown): PluginSettings {
  const source = isRecord(stored) ? stored : {};
  return {
    ...source,
    ...Object.fromEntries(
      TRACKER_FEATURES.map((feature) => [
        feature,
        readPlugin(
          DEFINITIONS[feature],
          Object.hasOwn(source, feature) ? source[feature] : undefined,
        ),
      ]),
    ),
  } as PluginSettings;
}

export type PluginIssue = "unsupported" | "invalid";

/** Why a plugin is not running although its value was kept. */
export function pluginIssue(
  feature: TrackerFeature,
  setting: PluginSetting,
): PluginIssue | undefined {
  const definition = DEFINITIONS[feature];
  if (setting.version > definition.version) return "unsupported";
  if (
    setting.version === definition.version &&
    (validConfig(definition, setting.config) ||
      // Off, and never filled in.
      (!setting.enabled && same(setting.config, definition.config ?? {})))
  )
    return undefined;
  return "invalid";
}

/** What actually runs: a plugin that is off, damaged or too new is false. */
export function activePlugins(plugins: PluginSettings): TrackerFeatureSettings {
  return Object.fromEntries(
    TRACKER_FEATURES.map((feature) => {
      const setting = plugins[feature];
      const on = setting.enabled && !pluginIssue(feature, setting);
      return [feature, on && DEFINITIONS[feature].config ? setting.config : on];
    }),
  ) as unknown as TrackerFeatureSettings;
}

/** Outbound URLs the collector may accept, also while the plugin is off. Null
 * when the stored list cannot be read, so nothing is accepted by mistake. */
export function outboundUrlTargets(plugins: PluginSettings): string[] | null {
  return pluginIssue("outbound", plugins.outbound)
    ? null
    : plugins.outbound.config.urlHookTargets;
}

/** The selection of a new site. */
export const DEFAULT_TRACKER_FEATURE_SETTINGS: TrackerFeatureSettings =
  activePlugins(readPlugins({}));

export class PluginSettingsError extends Error {
  constructor(
    readonly plugin: string,
    reason: string,
  ) {
    super(`Plugin ${plugin.slice(0, 40)}: ${reason}`);
  }
}

/** Change the plugins named in `patch` and leave all others alone. A value may
 * carry only a switch; a configuration must state the version it is for. */
export function updatePlugins(
  current: PluginSettings,
  patch: unknown,
): PluginSettings {
  if (!isRecord(patch))
    throw new PluginSettingsError("settings", "expected an object");
  const next: RecordValue = { ...current };
  for (const [name, value] of Object.entries(patch)) {
    const fail = (reason: string) => new PluginSettingsError(name, reason);
    if (!(TRACKER_FEATURES as readonly string[]).includes(name))
      throw fail("unknown plugin");
    const feature = name as TrackerFeature;
    const { version } = DEFINITIONS[feature];
    const previous: PluginSetting = current[feature];
    if (
      !isRecord(value) ||
      Object.keys(value).some(
        (key) => !["version", "enabled", "config"].includes(key),
      ) ||
      (value.enabled !== undefined && typeof value.enabled !== "boolean")
    )
      throw fail("invalid settings");
    if (previous.version > version)
      throw fail("saved by a newer InsightFlare version");
    const configured = value.config !== undefined;
    if (
      (configured || value.version !== undefined) &&
      value.version !== version
    )
      throw fail(`expected version ${version}`);
    const setting: PluginSetting = {
      version: configured ? version : previous.version,
      enabled: (value.enabled as boolean | undefined) ?? previous.enabled,
      config: configured ? value.config : previous.config,
    };
    // A damaged configuration may be switched off, but not saved or enabled.
    if ((configured || setting.enabled) && pluginIssue(feature, setting))
      throw fail("invalid settings");
    next[feature] = setting;
  }
  return next as PluginSettings;
}

function clamp(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.round(value)))
    : fallback;
}

/** Read settings saved before plugins had versions: v0.8 kept two of them next
 * to the site settings, v0.9 previews added `trackerFeatures`. Sites keep what
 * they collected, including the diagnostics that new sites start without. */
export function readUnversionedPlugins(stored: {
  trackerFeatures?: unknown;
  outbound: boolean;
  sampleRate: number;
}): PluginSettings {
  const source = isRecord(stored.trackerFeatures) ? stored.trackerFeatures : {};
  const plugins: Record<string, Partial<PluginSetting>> = {
    debug: { enabled: true },
    outbound: {
      enabled: stored.outbound,
      ...(Object.hasOwn(source, "outboundUrlHookTargets")
        ? { config: { urlHookTargets: source.outboundUrlHookTargets } }
        : {}),
    },
    vitals:
      stored.sampleRate > 0
        ? { enabled: true, config: { sampleRate: stored.sampleRate } }
        : { enabled: false },
  };
  for (const feature of TRACKER_FEATURES) {
    if (feature === "outbound" || feature === "vitals") continue;
    if (!Object.hasOwn(source, feature)) continue;
    const value = source[feature];
    if (!DEFINITIONS[feature].config) {
      if (typeof value === "boolean") plugins[feature] = { enabled: value };
    } else if (feature === "deferred" || feature === "queue") {
      // These two were always corrected instead of refused.
      if (!isRecord(value) || value.enabled === false)
        plugins[feature] = { enabled: value === true };
      else if (feature === "deferred")
        plugins[feature] = {
          enabled: true,
          config: {
            max: clamp(value.max, DEFAULT_DEFERRED.max, 1, 500),
            ttlSeconds: clamp(
              value.ttlSeconds,
              DEFAULT_DEFERRED.ttlSeconds,
              1,
              23 * 3600,
            ),
          },
        };
      else {
        const batch = clamp(value.batch, DEFAULT_QUEUE.batch, 1, 20);
        plugins[feature] = {
          enabled: true,
          config: {
            batch,
            waitMs: clamp(value.waitMs, DEFAULT_QUEUE.waitMs, 0, 30_000),
            retries: clamp(value.retries, DEFAULT_QUEUE.retries, 0, 5),
            max: clamp(value.max, DEFAULT_QUEUE.max, batch, 1000),
          },
        };
      }
    } else if (isRecord(value))
      // An incomplete one never ran, so filling it in must not start it.
      plugins[feature] = {
        enabled: validConfig(DEFINITIONS[feature], value),
        config: value,
      };
    else
      plugins[feature] = {
        enabled:
          value === true &&
          (feature === "notFound" || feature === "fileDownloads"),
      };
  }
  return readPlugins(
    Object.fromEntries(
      Object.entries(plugins).map(([feature, setting]) => [
        feature,
        { version: 1, ...setting },
      ]),
    ),
  );
}
