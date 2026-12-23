import type {
  PluginIssue,
  PluginSetting,
  PluginSettings,
} from "@insightflare/sdk-config/plugin-settings";
import {
  activePlugins,
  pluginIssue,
} from "@insightflare/sdk-config/plugin-settings";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { TRACKER_FEATURES } from "@insightflare/sdk-config/plugins";
import { hasConflictingBridgeMappings } from "@insightflare/sdk-config/settings";

import {
  BLOCKING_FIELD_IDS,
  type BlockingFieldId,
  type BlockingRuleSyntaxError,
  validateBlockingRules,
} from "@/lib/blocking";
import {
  DEFAULT_SITE_SETTINGS,
  normalizeSiteScriptSettings,
  type SiteSettingsConfig,
  type TrackingStrength,
} from "@/lib/site-settings";

import {
  formatOrdinaryEventRules,
  readOrdinaryEventDraft,
} from "./ordinary-event-projection-settings";
import {
  pageUrlHookPatch,
  readPageUrlHookSettings,
} from "./page-url-hook-option";
import { formatPathAliases, readPathAliasDraft } from "./path-alias-settings";
import {
  blockingEditorLines,
  type BlockingEditorValues,
  blockingEditorValues,
  randomPublicSlug,
  resolveSiteSlug,
  type SiteSettingsClientPageProps,
} from "./settings-model";

export type ConfigSectionId = "collection" | "plugins" | "rules" | "reports";

export interface SiteInfo {
  name: string;
  domain: string;
  projectSlug: string;
  publicEnabled: boolean;
  publicSlug: string;
}

export function siteInfo(site: SiteSettingsClientPageProps["site"]): SiteInfo {
  return {
    name: site.name,
    domain: site.domain,
    projectSlug: resolveSiteSlug(site),
    publicEnabled: Boolean(site.publicEnabled),
    publicSlug: site.publicSlug || "",
  };
}

/** Only what changed. A public link has no effect while sharing is off. */
export function siteInfoPatch(info: SiteInfo, saved: SiteInfo) {
  const patch: Partial<SiteInfo> = {};
  for (const key of ["name", "domain", "projectSlug"] as const)
    if (info[key].trim() !== saved[key].trim()) patch[key] = info[key].trim();
  const publicSlug = info.publicSlug.trim();
  if (
    info.publicEnabled !== saved.publicEnabled ||
    (info.publicEnabled && publicSlug !== saved.publicSlug.trim())
  ) {
    patch.publicEnabled = info.publicEnabled;
    if (info.publicEnabled) patch.publicSlug = publicSlug || randomPublicSlug();
  }
  return patch;
}

export interface ConfigDraft {
  trackingStrength: TrackingStrength;
  respectPrivacySignals: boolean;
  trackQueryParams: boolean;
  trackHash: boolean;
  pageUrlHookEnabled: boolean;
  botProtectionEnabled: boolean;
  hostingProxyBlockingEnabled: boolean;
  plugins: PluginSettings;
  pathAliases: string;
  ordinaryEvents: string;
  blocking: BlockingEditorValues;
  /** Empty if reports are not converted. */
  revenueReportCurrency: string;
}

const SECTION_KEYS = {
  collection: [
    "trackingStrength",
    "respectPrivacySignals",
    "trackQueryParams",
    "trackHash",
    "pageUrlHookEnabled",
    "botProtectionEnabled",
    "hostingProxyBlockingEnabled",
  ],
  plugins: ["plugins"],
  rules: ["pathAliases", "ordinaryEvents", "blocking"],
  reports: ["revenueReportCurrency"],
} as const satisfies Record<ConfigSectionId, readonly (keyof ConfigDraft)[]>;

export type PluginIssues = Partial<Record<TrackerFeature, PluginIssue>>;

function readPluginDraft(stored = DEFAULT_SITE_SETTINGS.plugins) {
  const issues: PluginIssues = {};
  const entries = TRACKER_FEATURES.map((feature) => {
    issues[feature] = pluginIssue(feature, stored[feature]);
    return [
      feature,
      issues[feature]
        ? { ...DEFAULT_SITE_SETTINGS.plugins[feature], enabled: false }
        : stored[feature],
    ];
  });
  return { plugins: Object.fromEntries(entries) as PluginSettings, issues };
}

export interface ConfigState {
  draft: ConfigDraft;
  saved: ConfigDraft;
  /** What the saved rules mean for other settings. */
  hasQueryRules: boolean;
  pageUrlHookAllowed: boolean;
  /** Plugins whose stored value cannot be used. They are shown as off. */
  pluginIssues: PluginIssues;
  raw: SiteSettingsConfig | null;
}

function same(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function pick(source: ConfigDraft, section: ConfigSectionId) {
  return Object.fromEntries(
    SECTION_KEYS[section].map((key) => [key, source[key]]),
  ) as Partial<ConfigDraft>;
}

export function readConfigState(
  raw: SiteSettingsConfig | null | undefined,
): ConfigState {
  const settings = normalizeSiteScriptSettings(raw);
  const { pageUrlHookEnabled, ...flags } = readPageUrlHookSettings(raw);
  const { plugins, issues } = readPluginDraft(raw?.plugins);
  const saved: ConfigDraft = {
    trackingStrength: settings.trackingStrength,
    respectPrivacySignals: settings.respectPrivacySignals,
    trackQueryParams: settings.trackQueryParams,
    trackHash: settings.trackHash,
    pageUrlHookEnabled,
    botProtectionEnabled: settings.botProtectionEnabled,
    hostingProxyBlockingEnabled: settings.hostingProxyBlockingEnabled,
    plugins,
    pathAliases: formatPathAliases(raw?.ingestPathRules),
    ordinaryEvents: formatOrdinaryEventRules(raw?.ingestEventRules),
    blocking: blockingEditorValues(raw),
    revenueReportCurrency: raw?.revenueReportCurrency ?? "",
  };
  return {
    draft: saved,
    saved,
    ...flags,
    pluginIssues: issues,
    raw: raw ?? null,
  };
}

/** Take in a server response without losing edits made in other sections. */
export function mergeConfigState(
  current: ConfigState,
  raw: SiteSettingsConfig,
  written?: ConfigSectionId,
): ConfigState {
  const next = readConfigState(raw);
  const edits = <T extends object>(draft: T, saved: T) =>
    Object.fromEntries(
      Object.entries(draft).filter(
        ([key, value]) => !same(value, saved[key as keyof T]),
      ),
    ) as Partial<T>;
  const { draft, saved } = current;
  return {
    ...next,
    draft: {
      ...next.saved,
      ...edits(draft, saved),
      // One edited entry must not bring back old values of the others.
      plugins: {
        ...next.saved.plugins,
        ...edits(draft.plugins, saved.plugins),
      },
      blocking: {
        ...next.saved.blocking,
        ...edits(draft.blocking, saved.blocking),
      },
      ...(written ? pick(next.saved, written) : {}),
    },
  };
}

export function discardSection(
  state: ConfigState,
  section: ConfigSectionId,
): ConfigState {
  return { ...state, draft: { ...state.draft, ...pick(state.saved, section) } };
}

export interface SectionChange {
  dirty: boolean;
  valid: boolean;
  config: Record<string, unknown>;
  blockingPatch?: Partial<Record<BlockingFieldId, string[]>>;
}

/** Query rules need recorded parameters. Only a new conflict is refused. */
export function queryRuleConflict({
  saved,
  draft,
  hasQueryRules,
}: ConfigState) {
  return {
    existing: !saved.trackQueryParams && hasQueryRules,
    /** Recording is switched off while query rules are saved. */
    collection: !draft.trackQueryParams && hasQueryRules,
    /** Query rules are entered while recording is off. */
    rules:
      !saved.trackQueryParams && draft.blocking.queryParameters.trim() !== "",
  };
}

export function collectionChange(
  state: ConfigState,
  serverOnly: boolean,
): SectionChange {
  const { draft, saved } = state;
  const config: Record<string, unknown> = {};
  for (const key of SECTION_KEYS.collection)
    if (key !== "pageUrlHookEnabled" && draft[key] !== saved[key])
      config[key] = draft[key];
  if (!serverOnly)
    Object.assign(
      config,
      pageUrlHookPatch(draft.pageUrlHookEnabled, {
        hasQueryRules: state.hasQueryRules,
        pageUrlHookAllowed: state.pageUrlHookAllowed,
        pageUrlHookEnabled: saved.pageUrlHookEnabled,
      }),
    );
  const conflict = queryRuleConflict(state);
  return {
    dirty: Object.keys(config).length > 0,
    valid: !conflict.collection || conflict.existing,
    config,
  };
}

export function reportsChange({ draft, saved }: ConfigState): SectionChange {
  const currency = draft.revenueReportCurrency;
  const dirty = currency !== saved.revenueReportCurrency;
  return {
    dirty,
    valid: true,
    config: dirty ? { revenueReportCurrency: currency || null } : {},
  };
}

/** What saving would store. Off and unfinished falls back to what was saved. */
export function pluginToSave(
  feature: TrackerFeature,
  draft: PluginSettings,
  saved: PluginSettings,
): PluginSetting {
  const setting: PluginSetting = draft[feature];
  return !setting.enabled && pluginIssue(feature, setting)
    ? { ...saved[feature], enabled: false }
    : setting;
}

export function pluginChanged(
  feature: TrackerFeature,
  draft: PluginSettings,
  saved: PluginSettings,
) {
  return !same(pluginToSave(feature, draft, saved), saved[feature]);
}

export function pluginsChange({
  draft,
  saved,
  pluginIssues,
}: ConfigState): SectionChange {
  const changed = TRACKER_FEATURES.filter((feature) =>
    pluginChanged(feature, draft.plugins, saved.plugins),
  );
  const plugins = Object.fromEntries(
    changed.map((feature) => {
      const setting = pluginToSave(feature, draft.plugins, saved.plugins);
      const { version, enabled, config } = setting;
      return [
        feature,
        // Leave a configuration nobody touched alone, unless it is damaged.
        !pluginIssues[feature] && same(config, saved.plugins[feature].config)
          ? { enabled }
          : { version, enabled, config },
      ];
    }),
  );
  return {
    dirty: changed.length > 0,
    valid:
      changed.every(
        (feature) =>
          !draft.plugins[feature].enabled ||
          !pluginIssue(feature, draft.plugins[feature]),
      ) && !hasConflictingBridgeMappings(activePlugins(draft.plugins)),
    config: changed.length ? { plugins } : {},
  };
}

export type BlockingErrors = Record<
  BlockingFieldId,
  readonly BlockingRuleSyntaxError[]
>;

export function blockingErrors(values: BlockingEditorValues): BlockingErrors {
  return Object.fromEntries(
    BLOCKING_FIELD_IDS.map((field) => [
      field,
      validateBlockingRules({
        blockingRules: [
          { version: 2, data: { [field]: blockingEditorLines(values[field]) } },
        ],
      }).filter((error) => error.field === field),
    ]),
  ) as unknown as BlockingErrors;
}

export function rulesChange(
  state: ConfigState,
  errors: BlockingErrors,
): SectionChange {
  const { draft, saved } = state;
  const paths = readPathAliasDraft(draft.pathAliases, saved.pathAliases);
  const events = readOrdinaryEventDraft(
    draft.ordinaryEvents,
    saved.ordinaryEvents,
    activePlugins(saved.plugins),
  );
  const fields = BLOCKING_FIELD_IDS.filter(
    (field) => draft.blocking[field] !== saved.blocking[field],
  );
  const conflict = queryRuleConflict(state);
  return {
    dirty: paths.changed || events.changed || fields.length > 0,
    valid:
      (!paths.changed || !!paths.draft) &&
      (!events.changed || !!events.draft) &&
      fields.every((field) => errors[field].length === 0) &&
      !(
        fields.includes("queryParameters") &&
        conflict.rules &&
        !conflict.existing
      ),
    config: {
      ...(paths.changed && paths.draft
        ? { ingestPathRules: paths.draft.config }
        : {}),
      ...(events.changed && events.draft
        ? { ingestEventRules: events.draft.config }
        : {}),
    },
    ...(fields.length
      ? {
          blockingPatch: Object.fromEntries(
            fields.map((field) => [
              field,
              blockingEditorLines(draft.blocking[field]),
            ]),
          ),
        }
      : {}),
  };
}
