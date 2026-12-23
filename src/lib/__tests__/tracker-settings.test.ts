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
  it("validates exact outbound pairs without another plugin switch", () => {
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    const approved = [
      "https://docs.example/guide",
      "https://other.example/landing",
    ];
    const outbound = (...urlHookTargets: string[]) => ({
      outbound: { urlHookTargets },
    });
    expect(acceptsPlugins(outbound(...approved))).toBe(true);
    const enabled = { ...base, ...outbound(...approved) };
    const common = {
      siteId: "s",
      collectToken: "fixture",
      sessionWindowMs: 1000,
      euMode: false,
      settings,
      features: enabled,
    };
    expect(planTrackerBuild(common).features).not.toContain("outbound");
    expect(
      planTrackerBuild({ ...common, allowPageUrlHook: true }).features,
    ).toContain("outbound");
    expect(
      planTrackerBuild({ ...common, allowPageUrlHook: true }).config
        .outboundUrlHookTargets,
    ).toEqual(approved);
    expect(
      planTrackerBuild(common).config.outboundUrlHookTargets,
    ).toBeUndefined();
    expect(
      planTrackerBuild({ ...common, features: { ...base, ...outbound() } })
        .features,
    ).toContain("outbound");
    for (const target of [
      "https://docs.example",
      "https://docs.example/guide?x=1",
      "https://docs.example/guide#",
      "https://user:private@docs.example/guide",
      "https://docs.example/hidden/../guide",
      "https://docs.example/%2Fhidden",
      "https://docs.example//guide",
      "https://DOCS.example/guide",
    ]) {
      expect(acceptsPlugins(outbound(target))).toBe(false);
    }
    expect(acceptsPlugins(outbound(approved[0]!, approved[0]!))).toBe(false);
  });

  it("leaves supplemental navigation and UI plugins off unless allowed by site projection rules", () => {
    const defaults = DEFAULT_TRACKER_FEATURE_SETTINGS;
    const anchorNavigation = {
      markers: [{ key: "public" }],
      allowApp: true,
      maxPerMinute: 10,
    };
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
    const saved = { ...defaults, anchorNavigation, uiInteraction };
    expect(acceptsPlugins({ anchorNavigation, uiInteraction })).toBe(true);
    expect(acceptsPlugins({ uiInteraction: { components: [] } })).toBe(false);
    const plan = (features: typeof defaults, pathless404: boolean) =>
      planTrackerBuild({
        siteId: "one",
        collectToken: "synthetic",
        settings,
        features,
        euMode: false,
        sessionWindowMs: 1000,
        pathless404,
      });
    for (const plugin of ["anchorNavigation", "uiInteraction"]) {
      expect(plan(defaults, true).features).not.toContain(plugin);
      expect(plan(saved, false).features).not.toContain(plugin);
      expect(plan(saved, false).config).not.toHaveProperty(plugin);
      expect(plan(saved, true).features).toContain(plugin);
    }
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
      collectToken: "fixture",
      sessionWindowMs: 1000,
      euMode: false,
    };
    const enabled = planTrackerBuild({
      ...common,
      features,
      pathless404: true,
    });
    const blocked = planTrackerBuild({
      ...common,
      features,
      pathless404: false,
    });
    const neutral = planTrackerBuild({
      ...common,
      features: base,
      pathless404: true,
    });
    for (const f of Object.keys(combo)) {
      expect(enabled.features.filter((k) => k === f)).toHaveLength(1);
      expect(blocked.features).not.toContain(f);
      expect(neutral.features).not.toContain(f);
      expect(blocked.config).not.toHaveProperty(f);
      expect(neutral.config).not.toHaveProperty(f);
    }
  });

  it("bounds Site Search rules and omits the plugin when original policy context is needed", () => {
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    const siteSearch = {
      searchKeys: ["docs"],
      routes: [
        {
          path: "/search",
          mode: "url" as const,
          queryKeys: ["q"],
          searchKey: "docs",
        },
      ],
      terms: [{ term: "pricing guide", alias: "pricing_help" }],
    };
    expect(acceptsPlugins({ siteSearch })).toBe(true);
    for (const invalid of [
      { ...siteSearch, termCollection: "full" },
      {
        ...siteSearch,
        terms: [{ term: "alice@example.test", alias: "email" }],
      },
      {
        ...siteSearch,
        terms: [{ term: "digits 12345678901", alias: "phone" }],
      },
      {
        ...siteSearch,
        routes: [{ ...siteSearch.routes[0], path: "/search?q=secret" }],
      },
      {
        ...siteSearch,
        routes: [{ ...siteSearch.routes[0], queryKeys: ["q", "q"] }],
      },
      {
        ...siteSearch,
        routes: [{ ...siteSearch.routes[0], searchKey: "other" }],
      },
    ])
      expect(acceptsPlugins({ siteSearch: invalid })).toBe(false);
    const input = {
      settings,
      features: { ...base, siteSearch },
      siteId: "x",
      collectToken: "fixture",
      sessionWindowMs: 1000,
      euMode: false,
    };
    expect(planTrackerBuild(input).features).not.toContain("siteSearch");
    expect(
      planTrackerBuild({ ...input, pathless404: true }).config.siteSearch,
    ).toEqual(siteSearch);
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
    const build = (pathless404: boolean) =>
      planTrackerBuild({
        siteId: "one",
        collectToken: "safe",
        euMode: false,
        sessionWindowMs: 1000,
        settings,
        features: { ...base, commerce, dataLayer: layer },
        pathless404,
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
      collectToken: "t",
      settings,
      features: { ...base, webMcp: cfg },
      euMode: false,
      sessionWindowMs: 100,
    };
    expect(planTrackerBuild(input).config).not.toHaveProperty("webMcp");
    expect(
      planTrackerBuild({ ...input, pathless404: true }).config.webMcp,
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
      collectToken: "t",
      settings,
      features: { ...base, htmlMedia },
      euMode: false,
      sessionWindowMs: 100,
    };
    expect(planTrackerBuild(input).config).not.toHaveProperty("htmlMedia");
    expect(
      planTrackerBuild({ ...input, pathless404: true }).config.htmlMedia,
    ).toEqual(htmlMedia);
  });

  it("accepts only bounded reviewed download selectors", () => {
    const features = DEFAULT_TRACKER_FEATURE_SETTINGS;
    const fileDownloads = {
      extensions: ["pdf"],
      allowedPaths: ["/docs/guide.pdf"],
      excludedPaths: ["/private/"],
      fileKeys: ["guide"],
    };
    expect(acceptsPlugins({ fileDownloads })).toBe(true);
    for (const bad of [
      { ...fileDownloads, fileKeys: ["private@example.test"] },
      { ...fileDownloads, allowedPaths: ["//elsewhere"] },
      { ...fileDownloads, allowedPaths: ["/private?x"] },
      { ...fileDownloads, extensions: ["pdf", "pdf"] },
      {
        ...fileDownloads,
        fileKeys: Array.from({ length: 33 }, (_, i) => "key" + i),
      },
      { ...fileDownloads, extra: true },
    ])
      expect(acceptsPlugins({ fileDownloads: bad })).toBe(false);
    const input = {
      siteId: "test",
      collectToken: "t",
      settings,
      features: { ...features, fileDownloads },
      euMode: false,
      sessionWindowMs: 1000,
    };
    expect(planTrackerBuild(input).features).not.toContain("fileDownloads");
    expect(
      planTrackerBuild({ ...input, allowPathlessDownloads: true }),
    ).toMatchObject({ config: { fileDownloads } });
  });

  it("validates only bounded exact local error routes", () => {
    expect(
      acceptsPlugins({
        notFound: { configuredPaths: ["/404", "/docs/not-found"] },
      }),
    ).toBe(true);
    for (const notFound of [
      { configuredPaths: ["//elsewhere.test/404"] },
      { configuredPaths: ["/404?person=name"] },
      { configuredPaths: ["/404#private"] },
      { configuredPaths: ["/docs/../404"] },
      { configuredPaths: ["/%2Fprivate"] },
      { configuredPaths: ["/404", "/404"] },
      { configuredPaths: Array.from({ length: 33 }, (_, i) => "/route-" + i) },
      { configuredPaths: ["/" + "a".repeat(512)] },
      { configuredPaths: [], script: "not-allowed" },
      { configuredPaths: "not-an-array" },
    ]) {
      expect(acceptsPlugins({ notFound })).toBe(false);
    }
  });

  it("only ships safe 404 paths and keeps plugins that were not sent", () => {
    const save = (site: SiteTrackingConfig | null, selection: object) =>
      previewSiteTrackingConfig("one", site, {
        siteDomain: "one.example",
        settings: { plugins: pluginPatch(selection) },
      });
    const existing = save(null, { notFound: { configuredPaths: ["/404"] } });
    const edited = save(existing, { click: false });
    expect(activePlugins(edited.plugins)).toMatchObject({
      notFound: { configuredPaths: ["/404"] },
      click: false,
      form: true,
    });
    expect(save(existing, { notFound: false }).plugins.notFound).toEqual({
      ...existing.plugins.notFound,
      enabled: false,
    });
    const planInput = {
      siteId: "one",
      collectToken: "t",
      settings,
      euMode: false,
      sessionWindowMs: 1_000,
    };
    expect(
      planTrackerBuild({
        ...planInput,
        features: activePlugins(existing.plugins),
      }),
    ).toEqual(
      planTrackerBuild({
        ...planInput,
        features: DEFAULT_TRACKER_FEATURE_SETTINGS,
      }),
    );
  });

  it("names exactly the plugins that blocking rules keep out of the script", () => {
    const markers = [{ key: "cta" }];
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
      outbound: { urlHookTargets: [] },
      vitals: { sampleRate: 100 },
      fileDownloads: {},
      notFound: { configuredPaths: [] },
      elementClick: { markers },
      elementImpression: { markers },
      formInteraction: { rules },
      formField: { rules },
      clipboard: { rules },
      fileSelection: { rules },
      htmlMedia: media,
      youtube: media,
      vimeo: media,
    } as unknown as typeof DEFAULT_TRACKER_FEATURE_SETTINGS;
    const plan = (pathless404: boolean) =>
      planTrackerBuild({
        siteId: "one",
        collectToken: "t",
        settings: DEFAULT_SITE_SCRIPT_SETTINGS,
        euMode: false,
        sessionWindowMs: 1_000,
        features,
        pathless404,
        allowPathlessDownloads: pathless404,
      }).features;
    const shipped = plan(false);
    const paused = plan(true).filter((name) => !shipped.includes(name));
    expect(paused).toHaveLength(25);
    expect(
      TRACKER_FEATURES.filter((name) => pausedByBlockingRules(name, features)),
    ).toEqual(TRACKER_FEATURES.filter((name) => paused.includes(name)));
    expect(
      pausedByBlockingRules("notFound", {
        ...features,
        notFound: { configuredPaths: ["/404"] },
      }),
    ).toBe(false);
  });

  it("plans the delivered feature list and runtime config", () => {
    const plan = planTrackerBuild({
      siteId: "s",
      collectToken: "t",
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
      token: "t",
      query: true,
      hash: false,
      window: 1000,
      respectPrivacySignals: true,
      vitals: 100,
    });
    const eu = planTrackerBuild({
      siteId: "s",
      collectToken: "t",
      settings,
      features: {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        vitals: false,
        outbound: { urlHookTargets: [] },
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
