import {
  activePlugins,
  DEFAULT_TRACKER_FEATURE_SETTINGS,
} from "@insightflare/sdk-config/plugin-settings";
import { TRACKER_FEATURES } from "@insightflare/sdk-config/plugins";
import { planTrackerBuild } from "@insightflare/sdk-config/settings";
import { DEFAULT_SITE_SEARCH } from "@insightflare/sdk-config/site-search";
import { describe, expect, it } from "vitest";

import { previewSiteTrackingConfig } from "@/lib/edge/sites/settings-store";
import {
  DEFAULT_SITE_SCRIPT_SETTINGS,
  normalizeSiteTrackingConfig,
  type SiteTrackingConfig,
} from "@/lib/site-settings";
import { acceptsPlugins, pluginPatch, pluginSettings } from "@/test/plugins";

const settings = {
  trackQueryParams: true,
  trackHash: false,
  respectPrivacySignals: true,
};

describe("tracker feature settings", () => {
  it("bounds site search settings and ships the plugin with any blocking rules", () => {
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    const siteSearch = { ...DEFAULT_SITE_SEARCH, excludePaths: ["/admin/"] };
    expect(acceptsPlugins({ siteSearch })).toBe(true);
    for (const invalid of [
      { ...siteSearch, termCollection: "full" },
      { ...siteSearch, params: ["q", "q"] },
      { ...siteSearch, params: ["q=1"] },
      { ...siteSearch, params: Array.from({ length: 33 }, (_, i) => `p${i}`) },
      { ...siteSearch, recordQuery: "yes" },
      { ...siteSearch, excludePaths: ["admin"] },
      { ...siteSearch, excludePaths: ["/search?q=secret"] },
    ])
      expect(acceptsPlugins({ siteSearch: invalid })).toBe(false);
    const input = {
      settings,
      features: { ...base, siteSearch },
      siteId: "x",
      sessionWindowMs: 1000,
      euMode: false,
    };
    const plan = planTrackerBuild(input);
    expect(plan.features).toContain("siteSearch");
    expect(plan.config.siteSearch).toEqual({ ...siteSearch, storage: true });
    // Nothing is stored where the visitor must not have an ID either.
    expect(
      planTrackerBuild({ ...input, euMode: true }).config.siteSearch,
    ).toEqual({ ...siteSearch, storage: false });
  });
  it("keeps the optional URL hook site-owned and explicit, preserving omissions but never coercing raw settings", () => {
    const base = { siteId: "one", siteDomain: "one.example" };
    expect(normalizeSiteTrackingConfig(base)).not.toHaveProperty(
      "pageUrlHookEnabled",
    );
    for (const value of ["true", 1, { enabled: true }, null, []])
      expect(
        normalizeSiteTrackingConfig({ ...base, pageUrlHookEnabled: value }),
      ).not.toHaveProperty("pageUrlHookEnabled");
    const active = normalizeSiteTrackingConfig({
      ...base,
      pageUrlHookEnabled: true,
    });
    expect(
      previewSiteTrackingConfig("one", active, {
        settings: { trackHash: false },
      }).pageUrlHookEnabled,
    ).toBe(true);
    expect(
      previewSiteTrackingConfig("one", active, {
        settings: { pageUrlHookEnabled: false },
      }).pageUrlHookEnabled,
    ).toBe(false);
    expect(
      previewSiteTrackingConfig("two", null, {
        siteDomain: "two.example",
        settings: { trackHash: true },
      }),
    ).not.toHaveProperty("pageUrlHookEnabled");
  });

  it("keeps beforeSend on for sites that never chose", () => {
    const base = { siteId: "one", siteDomain: "one.example" };
    for (const value of [undefined, "false", 0, null])
      expect(
        normalizeSiteTrackingConfig({ ...base, beforeSendEnabled: value }),
      ).not.toHaveProperty("beforeSendEnabled");
    const off = normalizeSiteTrackingConfig({
      ...base,
      beforeSendEnabled: false,
    });
    expect(
      previewSiteTrackingConfig("one", off, { settings: { trackHash: false } })
        .beforeSendEnabled,
    ).toBe(false);
    expect(
      previewSiteTrackingConfig("one", off, {
        settings: { beforeSendEnabled: true },
      }).beforeSendEnabled,
    ).toBe(true);
  });

  it("keeps plugins that were not sent", () => {
    const save = (site: SiteTrackingConfig | null, selection: object) =>
      previewSiteTrackingConfig("one", site, {
        siteDomain: "one.example",
        settings: { plugins: pluginPatch(selection) },
      });
    const existing = save(null, { notFound: { paths: ["/404"] } });
    const edited = save(existing, { click: false });
    expect(activePlugins(edited.plugins)).toMatchObject({
      notFound: { paths: ["/404"] },
      click: false,
      form: true,
    });
    expect(save(existing, { notFound: false }).plugins.notFound).toEqual({
      ...existing.plugins.notFound,
      enabled: false,
    });
  });

  it.each([
    ["outbound", { recordText: true }, [{ recordText: 1 }, {}]],
    [
      "internalLinks",
      {
        hosts: ["shop.example.com", "localhost"],
        excludePaths: ["/admin/", "/a"],
        recordText: false,
      },
      [
        { hosts: ["https://a.example"] },
        { hosts: ["a.example", "a.example"] },
        { excludePaths: ["admin"] },
        { excludePaths: ["//elsewhere"] },
        { excludePaths: ["/a?x=1"] },
        { excludePaths: Array.from({ length: 33 }, (_, i) => "/" + i) },
      ],
    ],
    [
      "fileDownloads",
      { extensions: ["pdf", "7z"], excludePaths: [] },
      [{ extensions: [".pdf"] }, { extensions: ["PDF"] }, { extra: true }],
    ],
    ["contactLinks", { channels: [] }, [{ channels: ["fax"] }]],
    ["shareTracking", { channels: ["x"] }, [{ channels: ["x", "x"] }]],
    ["anchorNavigation", { recordText: false }, [{ markers: [] }]],
    [
      "elementClick",
      { selectors: [".card", "#a", "[data-plan]", "main"], recordText: true },
      [
        { selectors: ["a b"] },
        { selectors: [":has(input)"] },
        { selectors: ["*"] },
      ],
    ],
    [
      "elementImpression",
      { selectors: [], threshold: 1, minVisibleMs: 100 },
      [{ threshold: 0 }, { threshold: 50.5 }, { minVisibleMs: 99 }],
    ],
    [
      "engagement",
      { idleTimeoutMs: 5000, minSegmentMs: 100 },
      [{ idleTimeoutMs: 4999 }, { minSegmentMs: 30001 }],
    ],
    [
      "notFound",
      { paths: ["/404", "/en/404/"] },
      [
        { paths: ["/404#a"] },
        { paths: "/404" },
        { paths: ["/" + "a".repeat(500)] },
      ],
    ],
    ["uiInteraction", { recordText: false }, [{ components: [] }]],
    ["clipboard", { recordText: true }, [{ recordText: "yes" }]],
    [
      "formField",
      { excludeFields: ["topic", "items[]", "备注"] },
      [
        { excludeFields: ["a b"] },
        { excludeFields: ["a", "a"] },
        { excludeFields: [""] },
      ],
    ],
    ["fileSelection", { recordSize: true }, [{ rules: [] }]],
    [
      "networkConnectivity",
      { minOfflineMs: 0 },
      [{ minOfflineMs: -1 }, { minOfflineMs: 600001 }],
    ],
    [
      "htmlMedia",
      { types: ["video"] },
      [{ types: ["pdf"] }, { types: ["video", "video"] }, { mediaKeys: [] }],
    ],
    [
      "webMcp",
      {
        toolKeys: ["search_docs"],
        maxConcurrent: 4,
        maxPerMinute: 20,
        recordErrors: false,
      },
      [
        { toolKeys: [] },
        { toolKeys: ["email@host.tld"] },
        { toolKeys: ["a", "a"] },
        { maxConcurrent: 64 },
        { maxPerMinute: 121 },
        { recordErrors: "yes" },
        { unexpected: "secret" },
      ],
    ],
    [
      "commerce",
      { layerName: "shopLayer", recordValue: false },
      [{ layerName: "a.b" }, { layerName: "" }, { recordValue: 1 }],
    ],
    [
      "dataLayer",
      {
        layerName: "dataLayer",
        mode: "auto",
        excludeEvents: ["heartbeat"],
        rules: [],
      },
      [
        { layerName: "window.dataLayer" },
        { mode: "all" },
        // Nothing would be recorded.
        { mode: "mapped" },
        { excludeEvents: ["#click"] },
        { excludeEvents: ["a", "a"] },
        { maxPerMinute: 5 },
      ],
    ],
    [
      "customDom",
      { rules: [{ source: "if:analytics:a", target: "a", fields: [] }] },
      [
        { rules: [] },
        { rules: [{ source: "click", target: "a", fields: [] }] },
        { maxPerMinute: 5 },
      ],
    ],
  ])("checks the settings of %s", (plugin, config, invalid) => {
    expect(acceptsPlugins({ [plugin]: config })).toBe(true);
    for (const part of invalid)
      expect(
        acceptsPlugins({ [plugin]: { ...config, ...part } }),
        JSON.stringify(part),
      ).toBe(Object.keys(part).length === 0);
    const plan = planTrackerBuild({
      siteId: "one",
      settings,
      features: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, [plugin]: config },
      euMode: false,
      sessionWindowMs: 1000,
    });
    // No blocking rule keeps it out of the script.
    expect(plan.features).toContain(plugin);
    expect(plan.config).toMatchObject({ [plugin]: config });
  });

  it("tells internal links what a download is while that plugin is off", () => {
    const plan = (features: object) =>
      planTrackerBuild({
        siteId: "one",
        settings,
        features: activePlugins(pluginSettings(features)),
        euMode: false,
        sessionWindowMs: 1000,
      }).config.internalLinks?.files;
    const internalLinks = { hosts: [], excludePaths: [], recordText: true };
    expect(plan({ internalLinks })).toContain("pdf");
    expect(
      plan({
        internalLinks,
        fileDownloads: { extensions: ["pdf"], excludePaths: [] },
      }),
    ).toBeUndefined();
  });

  it("lets element clicks know that forms are counted elsewhere", () => {
    const plan = (features: object) =>
      planTrackerBuild({
        siteId: "one",
        settings,
        features: activePlugins(pluginSettings(features)),
        euMode: false,
        sessionWindowMs: 1000,
      }).config;
    const elementClick = { selectors: [], recordText: true };
    expect(plan({ elementClick }).elementClick).toEqual(elementClick);
    const both = plan({ elementClick, formInteraction: true });
    expect(both.elementClick).toEqual({ ...elementClick, forms: true });
    // A plugin without settings needs nothing in the script.
    expect(both).not.toHaveProperty("formInteraction");
  });

  it("ships every plugin that is on", () => {
    // Planning only looks at whether each plugin is configured.
    const features = {
      ...Object.fromEntries(TRACKER_FEATURES.map((name) => [name, {}])),
      vitals: { sampleRate: 100 },
    } as unknown as typeof DEFAULT_TRACKER_FEATURE_SETTINGS;
    const plan = planTrackerBuild({
      siteId: "one",
      settings: DEFAULT_SITE_SCRIPT_SETTINGS,
      euMode: false,
      sessionWindowMs: 1_000,
      features,
    });
    expect([...plan.features].sort()).toEqual([...TRACKER_FEATURES].sort());
  });

  it("plans the delivered feature list and runtime config", () => {
    const plan = planTrackerBuild({
      siteId: "s",
      settings,
      features: { ...DEFAULT_TRACKER_FEATURE_SETTINGS, debug: true },
      euMode: false,
      sessionWindowMs: 1000,
    });
    expect(plan.features).toEqual([
      "visitor",
      "hints",
      "pageview",
      "spa",
      "lifecycle",
      "vitals",
      "click",
      "form",
      "debug",
    ]);
    expect(plan.config).toEqual({
      site: "s",
      query: true,
      hash: false,
      window: 1000,
      respectPrivacySignals: true,
      vitals: 100,
    });
    const eu = planTrackerBuild({
      siteId: "s",
      settings,
      features: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        vitals: false,
        outbound: { recordText: true },
      },
      euMode: true,
      sessionWindowMs: 1000,
    });
    expect(eu.features).toEqual([
      "hints",
      "pageview",
      "spa",
      "lifecycle",
      "click",
      "form",
      "outbound",
    ]);
    expect(eu.config).not.toHaveProperty("vitals");
  });
});
