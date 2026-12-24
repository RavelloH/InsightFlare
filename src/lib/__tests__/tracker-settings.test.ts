import {
  activePlugins,
  DEFAULT_TRACKER_FEATURE_SETTINGS,
} from "@insightflare/sdk-config/plugin-settings";
import { TRACKER_FEATURES } from "@insightflare/sdk-config/plugins";
import {
  hasConflictingBridgeMappings,
  pausedByBlockingRules,
  planTrackerBuild,
} from "@insightflare/sdk-config/settings";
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
  it("leaves component interactions off unless allowed by site projection rules", () => {
    const defaults = DEFAULT_TRACKER_FEATURE_SETTINGS;
    const uiInteraction = {
      components: [
        {
          key: "faq",
          type: "accordion" as const,
          actions: ["collapse" as const],
          maxPerMinute: 3,
          options: [],
        },
      ],
    };
    const saved = { ...defaults, uiInteraction };
    expect(acceptsPlugins({ uiInteraction })).toBe(true);
    expect(acceptsPlugins({ uiInteraction: { components: [] } })).toBe(false);
    const plan = (features: typeof defaults, allowWithheldUrl: boolean) =>
      planTrackerBuild({
        siteId: "one",
        settings,
        features,
        euMode: false,
        sessionWindowMs: 1000,
        allowWithheldUrl,
      });
    const plugin = "uiInteraction";
    expect(plan(defaults, true).features).not.toContain(plugin);
    expect(plan(saved, false).features).not.toContain(plugin);
    expect(plan(saved, false).config).not.toHaveProperty(plugin);
    expect(plan(saved, true).features).toContain(plugin);
  });

  it("keeps all seven Stage 3 selections site-owned and prunes them under a private path policy", () => {
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    const combo = {
      pwa: true,
      printTracking: { contentKeys: ["invoice"], recordClose: true },
      networkConnectivity: { coarseHints: false, debounceMs: 1000 },
      fileSelection: { rules: [{ key: "attachment" }] },
      youtube: {
        mediaKeys: ["video_intro"],
        mediaTypes: ["video" as const],
        milestones: [25 as const],
        reportPause: false,
      },
      vimeo: {
        mediaKeys: ["other_intro"],
        mediaTypes: ["video" as const],
        milestones: [75 as const],
        reportPause: true,
      },
      customDom: {
        rules: [
          { source: "if:analytics:opened", target: "menu_intent", fields: [] },
        ],
        maxPerMinute: 5,
      },
    };
    const features = { ...base, ...combo };
    expect(acceptsPlugins(combo)).toBe(true);
    expect(
      acceptsPlugins({
        youtube: { ...combo.youtube, mediaTypes: ["audio"] },
      }),
    ).toBe(false);
    const common = {
      settings,
      siteId: "s",
      sessionWindowMs: 1000,
      euMode: false,
    };
    const enabled = planTrackerBuild({
      ...common,
      features,
      allowWithheldUrl: true,
    });
    const blocked = planTrackerBuild({
      ...common,
      features,
      allowWithheldUrl: false,
    });
    const neutral = planTrackerBuild({
      ...common,
      features: base,
      allowWithheldUrl: true,
    });
    for (const f of Object.keys(combo)) {
      expect(enabled.features.filter((k) => k === f)).toHaveLength(1);
      expect(blocked.features).not.toContain(f);
      expect(neutral.features).not.toContain(f);
      expect(blocked.config).not.toHaveProperty(f);
      expect(neutral.config).not.toHaveProperty(f);
    }
  });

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
  it("rejects conflicts with a preserved Custom DOM or Data Layer target in a partial update", () => {
    const dataLayer = {
      maxPerMinute: 5,
      rules: [{ source: "sign_up", target: "same_intent", fields: [] }],
    };
    const customDom = {
      maxPerMinute: 5,
      rules: [
        { source: "if:analytics:menu", target: "same_intent", fields: [] },
      ],
    };
    const switched = (value: boolean) => (selection: object) =>
      Object.fromEntries(Object.keys(selection).map((name) => [name, value]));
    const switchOn = switched(true);
    const switchOff = switched(false);
    for (const [existing, next] of [
      [{ dataLayer }, { customDom }],
      [{ customDom }, { dataLayer }],
    ]) {
      const save = (patch: object) =>
        previewSiteTrackingConfig("x", site, {
          settings: { plugins: patch },
        });
      const site = previewSiteTrackingConfig("x", null, {
        siteDomain: "x.example",
        settings: { plugins: pluginPatch(existing!) },
      });
      expect(() => save(pluginPatch(next!))).toThrow(/distinct sources/);
      // A plugin that is off claims nothing, and is checked when switched on.
      const off = pluginPatch({ ...next, ...switchOff(existing!) });
      const swapped = save(off);
      expect(() =>
        previewSiteTrackingConfig("x", swapped, {
          settings: { plugins: pluginPatch(switchOn(existing!)) },
        }),
      ).toThrow(/distinct sources/);
    }
  });
  it("keeps ordinary bridges independent and rejects overlapping sources or targets", () => {
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    const commerce = {
      maxPerMinute: 10,
      quoteCurrency: false as const,
      itemKeys: ["docs"],
      categories: [],
      targets: { view_item: "public_item_view" },
    };
    const layer = {
      maxPerMinute: 10,
      rules: [{ source: "sign_up", target: "signup_intent", fields: [] }],
    };
    const conflicts = (features: object) =>
      hasConflictingBridgeMappings(activePlugins(pluginSettings(features)));
    expect(conflicts({ dataLayer: layer, commerce })).toBe(false);
    for (const changed of [
      { source: "view_item", target: "other" },
      { source: "other", target: "public_item_view" },
    ])
      expect(
        conflicts({
          dataLayer: { ...layer, rules: [{ ...changed, fields: [] }] },
          commerce,
        }),
      ).toBe(true);
    const build = (allowWithheldUrl: boolean) =>
      planTrackerBuild({
        siteId: "one",
        euMode: false,
        sessionWindowMs: 1000,
        settings,
        features: { ...base, commerce, dataLayer: layer },
        allowWithheldUrl,
      });
    for (const name of ["commerce", "dataLayer"]) {
      expect(build(false).features).not.toContain(name);
      expect(build(false).config).not.toHaveProperty(name);
      expect(build(true).features).toContain(name);
    }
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

  it("strictly validates WebMCP opt-in and omits it for incompatible path rules", () => {
    const cfg = {
      toolKeys: ["search_docs"],
      maxConcurrent: 4,
      maxPerMinute: 20,
      recordErrors: false,
    };
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    for (const invalid of [
      true,
      { ...cfg, toolKeys: [] },
      { ...cfg, toolKeys: ["email@host.tld"] },
      { ...cfg, toolKeys: ["a", "a"] },
      { ...cfg, maxConcurrent: 64 },
      { ...cfg, maxPerMinute: 121 },
      { ...cfg, recordErrors: "yes" },
      { ...cfg, unexpected: "secret" },
    ]) {
      expect(acceptsPlugins({ webMcp: invalid })).toBe(false);
    }
    expect(acceptsPlugins({ webMcp: cfg })).toBe(true);
    const input = {
      siteId: "one",
      settings,
      features: { ...base, webMcp: cfg },
      euMode: false,
      sessionWindowMs: 100,
    };
    expect(planTrackerBuild(input).config).not.toHaveProperty("webMcp");
    expect(
      planTrackerBuild({ ...input, allowWithheldUrl: true }).config.webMcp,
    ).toEqual(cfg);
  });
  it("requires explicit HTML media keys, closed settings and compatible site policy", () => {
    const htmlMedia = {
      mediaKeys: ["intro_video"],
      mediaTypes: ["video" as const],
      milestones: [25 as const],
      reportPause: true,
    };
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    expect(acceptsPlugins({ htmlMedia })).toBe(true);
    for (const invalid of [
      true,
      { ...htmlMedia, mediaKeys: [] },
      { ...htmlMedia, mediaKeys: ["https://private/path"] },
      { ...htmlMedia, mediaTypes: ["pdf"] },
      { ...htmlMedia, milestones: [25, 25] },
      { ...htmlMedia, milestones: [10] },
    ]) {
      expect(acceptsPlugins({ htmlMedia: invalid })).toBe(false);
    }
    const input = {
      siteId: "one",
      settings,
      features: { ...base, htmlMedia },
      euMode: false,
      sessionWindowMs: 100,
    };
    expect(planTrackerBuild(input).config).not.toHaveProperty("htmlMedia");
    expect(
      planTrackerBuild({ ...input, allowWithheldUrl: true }).config.htmlMedia,
    ).toEqual(htmlMedia);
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

  it("names exactly the plugins that blocking rules keep out of the script", () => {
    const rules = [{ key: "signup" }];
    const media = {
      mediaKeys: ["intro"],
      mediaTypes: ["video"],
      milestones: [],
      reportPause: true,
    };
    // Planning only looks at whether each plugin is configured.
    const features = {
      ...Object.fromEntries(TRACKER_FEATURES.map((name) => [name, {}])),
      vitals: { sampleRate: 100 },
      formInteraction: { rules },
      formField: { rules },
      clipboard: { rules },
      fileSelection: { rules },
      htmlMedia: media,
      youtube: media,
      vimeo: media,
    } as unknown as typeof DEFAULT_TRACKER_FEATURE_SETTINGS;
    const plan = (allowWithheldUrl: boolean) =>
      planTrackerBuild({
        siteId: "one",
        settings: DEFAULT_SITE_SCRIPT_SETTINGS,
        euMode: false,
        sessionWindowMs: 1_000,
        features,
        allowWithheldUrl,
      }).features;
    const shipped = plan(false);
    const paused = plan(true).filter((name) => !shipped.includes(name));
    expect(paused).toHaveLength(15);
    expect(
      TRACKER_FEATURES.filter((name) => pausedByBlockingRules(name)),
    ).toEqual(TRACKER_FEATURES.filter((name) => paused.includes(name)));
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
