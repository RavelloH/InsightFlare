import { describe, expect, it } from "vitest";

import type { SiteSettingsConfig } from "@/lib/site-settings";
import { pluginSettings } from "@/test/plugins";

import {
  blockingErrors,
  collectionChange,
  type ConfigDraft,
  type ConfigState,
  discardSection,
  mergeConfigState,
  pluginsChange,
  readConfigState,
  reportsChange,
  rulesChange,
  siteInfo,
  siteInfoPatch,
} from "./settings-draft";
import { readSettingsSection } from "./settings-sections";

const config = (value: Record<string, unknown> = {}) =>
  readConfigState(value as unknown as SiteSettingsConfig);
const edit = (state: ConfigState, patch: Partial<ConfigDraft>) => ({
  ...state,
  draft: { ...state.draft, ...patch },
});
const vitals = (sampleRate: number) =>
  pluginSettings({ vitals: { sampleRate } });
const rules = (state: ConfigState) =>
  rulesChange(state, blockingErrors(state.draft.blocking));
const blocking = (state: ConfigState, field: string, value: string) =>
  edit(state, { blocking: { ...state.draft.blocking, [field]: value } });

describe("site settings drafts", () => {
  it("opens the general section unless another one is named", () => {
    expect(readSettingsSection("rules")).toBe("rules");
    expect(readSettingsSection("unknown")).toBe("basic");
    expect(readSettingsSection(null)).toBe("basic");
  });

  it("starts without changes in any section", () => {
    const state = config({ trackQueryParams: true });
    expect(collectionChange(state, false).dirty).toBe(false);
    expect(pluginsChange(state).dirty).toBe(false);
    expect(rules(state).dirty).toBe(false);
  });

  it("sends only the changed settings of a section", () => {
    const state = edit(config({ trackHash: true }), {
      trackHash: false,
      botProtectionEnabled: false,
      pageUrlHookEnabled: true,
      plugins: vitals(25),
    });
    expect(collectionChange(state, false).config).toEqual({
      trackHash: false,
      botProtectionEnabled: false,
      pageUrlHookEnabled: true,
    });
    // Without a domain there is no page whose URL code could rewrite.
    expect(collectionChange(state, true).config).toEqual({
      trackHash: false,
      botProtectionEnabled: false,
    });
    expect(pluginsChange(state).config).toEqual({
      plugins: {
        vitals: { version: 1, enabled: true, config: { sampleRate: 25 } },
      },
    });
  });

  it("shows beforeSend as on until a site turned it off", () => {
    expect(config().saved.beforeSendEnabled).toBe(true);
    expect(config({ beforeSendEnabled: false }).saved.beforeSendEnabled).toBe(
      false,
    );
    expect(
      collectionChange(edit(config(), { beforeSendEnabled: false }), false)
        .config,
    ).toEqual({ beforeSendEnabled: false });
  });

  it("sets and clears the report currency", () => {
    const none = config();
    expect(reportsChange(none).dirty).toBe(false);
    expect(
      reportsChange(edit(none, { revenueReportCurrency: "EUR" })).config,
    ).toEqual({ revenueReportCurrency: "EUR" });
    const saved = config({ revenueReportCurrency: "EUR" });
    expect(
      reportsChange(edit(saved, { revenueReportCurrency: "" })).config,
    ).toEqual({ revenueReportCurrency: null });
  });

  it("keeps edits in other sections when one section is saved", () => {
    const state = blocking(
      edit(config({ trackHash: true }), {
        trackHash: false,
        botProtectionEnabled: false,
        plugins: vitals(25),
      }),
      "countries",
      "US",
    );
    const saved = mergeConfigState(
      state,
      // The server may answer with something other than what was sent.
      {
        trackHash: false,
        botProtectionEnabled: true,
        plugins: vitals(100),
      } as SiteSettingsConfig,
      "collection",
    );
    expect(collectionChange(saved, false).dirty).toBe(false);
    expect(saved.draft.botProtectionEnabled).toBe(true);
    expect(saved.draft.plugins.vitals.config.sampleRate).toBe(25);
    expect(saved.draft.blocking.countries).toBe("US");

    const discarded = discardSection(saved, "rules");
    expect(rules(discarded).dirty).toBe(false);
    expect(discarded.draft.plugins.vitals.config.sampleRate).toBe(25);
  });

  it("keeps what someone else saved for other plugins and rules", () => {
    const start = config({ plugins: pluginSettings() });
    const state = blocking(
      edit(start, { plugins: pluginSettings({ click: false }) }),
      "countries",
      "US",
    );
    const merged = mergeConfigState(
      state,
      {
        plugins: pluginSettings({ visitor: false }),
        blockingRules: [{ version: 2, data: { regions: ["US::CA"] } }],
      } as unknown as SiteSettingsConfig,
      "collection",
    );
    expect(pluginsChange(merged).config).toEqual({
      plugins: { click: { enabled: false } },
    });
    expect(merged.saved.blocking.regions).not.toBe("");
    expect(rules(merged).blockingPatch).toEqual({ countries: ["US"] });
  });

  it("saves every changed rule together and refuses invalid ones", () => {
    const state = blocking(
      edit(config(), {
        pathAliases: "/docs/old | /docs",
        ordinaryEvents: "signup_click | signup",
      }),
      "countries",
      "US",
    );
    expect(rules(state)).toEqual({
      dirty: true,
      valid: true,
      config: {
        ingestPathRules: { pathAliases: [{ from: "/docs/old", to: "/docs" }] },
        ingestEventRules: {
          rules: [{ from: "signup_click", to: "signup", fields: [] }],
        },
      },
      blockingPatch: { countries: ["US"] },
    });
    for (const invalid of [
      edit(state, { pathAliases: "/docs/old" }),
      edit(state, { ordinaryEvents: "signup_click" }),
      blocking(state, "ips", "not an address"),
    ])
      expect(rules(invalid)).toMatchObject({ dirty: true, valid: false });
  });

  it("refuses a new conflict between query rules and unrecorded queries", () => {
    const withRules = {
      blockingRules: [{ version: 2, data: { queryParameters: ["token"] } }],
    };
    const recorded = config({ ...withRules, trackQueryParams: true });
    expect(
      collectionChange(edit(recorded, { trackQueryParams: false }), false)
        .valid,
    ).toBe(false);
    const unrecorded = config({ trackQueryParams: false });
    expect(rules(blocking(unrecorded, "queryParameters", "token")).valid).toBe(
      false,
    );
    // A site that already has the conflict can still change other settings.
    const existing = config({ ...withRules, trackQueryParams: false });
    expect(
      collectionChange(edit(existing, { trackHash: false }), false),
    ).toMatchObject({ dirty: true, valid: true });
    expect(rules(blocking(existing, "queryParameters", "code")).valid).toBe(
      true,
    );
  });

  it("sends site details that changed and ignores an unused public link", () => {
    const saved = siteInfo({
      id: "site",
      name: "Docs",
      domain: "docs.example",
      projectSlug: "docs",
      projectType: "web",
      publicEnabled: false,
      publicSlug: "",
    } as Parameters<typeof siteInfo>[0]);
    expect(siteInfoPatch({ ...saved, name: "Docs " }, saved)).toEqual({});
    expect(siteInfoPatch({ ...saved, publicSlug: "typed" }, saved)).toEqual({});
    expect(
      siteInfoPatch({ ...saved, name: "Guides", domain: "" }, saved),
    ).toEqual({ name: "Guides", domain: "" });
    const shared = { ...saved, publicEnabled: true, publicSlug: "docs" };
    expect(siteInfoPatch(shared, saved)).toEqual({
      publicEnabled: true,
      publicSlug: "docs",
    });
    expect(
      siteInfoPatch({ ...shared, publicSlug: "" }, shared).publicSlug,
    ).toMatch(/^[a-z0-9]{8}$/);
    expect(siteInfoPatch(saved, shared)).toEqual({ publicEnabled: false });
  });
});
