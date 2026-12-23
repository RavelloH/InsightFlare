import { TRACKER_FEATURES } from "@insightflare/sdk-config/plugins";
import {
  DEFAULT_TRACKER_FEATURE_SETTINGS,
  isTrackerFeatureSettings,
  normalizeTrackerFeatureSettings,
  pausedByBlockingRules,
  planTrackerBuild,
} from "@insightflare/sdk-config/settings";
import { describe, expect, it } from "vitest";

import { previewSiteTrackingConfig } from "@/lib/edge/sites/settings-store";
import {
  DEFAULT_SITE_SCRIPT_SETTINGS,
  normalizeSiteTrackingConfig,
} from "@/lib/site-settings";

const settings = {
  trackQueryParams: true,
  trackHash: false,
  respectPrivacySignals: true,
  autoTrackOutboundLinks: false,
  performanceSampleRate: 100,
};

describe("tracker feature settings", () => {
  it("validates exact outbound pairs without another plugin switch", () => {
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    const approved = [
      "https://docs.example/guide",
      "https://other.example/landing",
    ];
    const enabled = { ...base, outboundUrlHookTargets: approved };
    expect(isTrackerFeatureSettings(enabled)).toBe(true);
    const common = {
      siteId: "s",
      collectToken: "fixture",
      sessionWindowMs: 1000,
      euMode: false,
      settings: { ...settings, autoTrackOutboundLinks: true },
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
      planTrackerBuild({ ...common, settings }).config.outboundUrlHookTargets,
    ).toBeUndefined();
    expect(planTrackerBuild({ ...common, features: base }).features).toContain(
      "outbound",
    );
    const site = normalizeSiteTrackingConfig({
      siteId: "s",
      siteDomain: "s.example",
      trackerFeatures: enabled,
    });
    expect(
      previewSiteTrackingConfig("s", site, {
        settings: { trackerFeatures: base },
      }).trackerFeatures,
    ).toEqual(enabled);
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
      const invalid = { ...base, outboundUrlHookTargets: [target] };
      expect(isTrackerFeatureSettings(invalid)).toBe(false);
      const normalized = normalizeTrackerFeatureSettings(invalid);
      expect(normalized.outboundUrlHookTargets).toBeNull();
      expect(
        planTrackerBuild({
          ...common,
          allowPageUrlHook: true,
          features: normalized,
        }).features,
      ).not.toContain("outbound");
    }
    expect(
      isTrackerFeatureSettings({
        ...base,
        outboundUrlHookTargets: [approved[0], approved[0]],
      }),
    ).toBe(false);
    expect(
      planTrackerBuild({
        ...common,
        features: { ...base, outboundUrlHookTargets: [] },
      }).features,
    ).toContain("outbound");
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
    expect(isTrackerFeatureSettings(saved)).toBe(true);
    expect(isTrackerFeatureSettings({ ...saved, anchorNavigation: true })).toBe(
      false,
    );
    expect(
      isTrackerFeatureSettings({ ...saved, uiInteraction: { components: [] } }),
    ).toBe(false);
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
    expect(isTrackerFeatureSettings(features)).toBe(true);
    expect(
      isTrackerFeatureSettings({
        ...features,
        youtube: { ...combo.youtube, mediaTypes: ["audio"] },
      }),
    ).toBe(false);
    const site = normalizeSiteTrackingConfig({
      siteId: "s",
      siteDomain: "s.example",
      trackerFeatures: features,
    });
    expect(
      previewSiteTrackingConfig("s", site, {
        settings: { trackerFeatures: base },
      }).trackerFeatures,
    ).toMatchObject(combo);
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

  it("bounds Site Search rules, preserves old-editor settings, and omits the plugin when original policy context is needed", () => {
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
    expect(isTrackerFeatureSettings({ ...base, siteSearch })).toBe(true);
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
      expect(isTrackerFeatureSettings({ ...base, siteSearch: invalid })).toBe(
        false,
      );
    const persisted = normalizeSiteTrackingConfig({
      siteId: "x",
      siteDomain: "x.example",
      trackerFeatures: { ...base, siteSearch },
    });
    expect(
      previewSiteTrackingConfig("x", persisted, {
        settings: { trackerFeatures: base },
      }).trackerFeatures?.siteSearch,
    ).toEqual(siteSearch);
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
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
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
    for (const [existing, next] of [
      [{ dataLayer }, { customDom }],
      [{ customDom }, { dataLayer }],
    ]) {
      const site = normalizeSiteTrackingConfig({
        siteId: "x",
        siteDomain: "x.example",
        trackerFeatures: { ...base, ...existing },
      });
      expect(isTrackerFeatureSettings({ ...base, ...next })).toBe(true);
      expect(isTrackerFeatureSettings({ ...base, ...existing, ...next })).toBe(
        false,
      );
      expect(() =>
        previewSiteTrackingConfig("x", site, {
          settings: { trackerFeatures: { ...base, ...next } },
        }),
      ).toThrow();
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
    expect(
      isTrackerFeatureSettings({ ...base, dataLayer: layer, commerce }),
    ).toBe(true);
    for (const changed of [
      { source: "view_item", target: "other" },
      { source: "other", target: "public_item_view" },
    ])
      expect(
        isTrackerFeatureSettings({
          ...base,
          dataLayer: { ...layer, rules: [{ ...changed, fields: [] }] },
          commerce,
        }),
      ).toBe(false);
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

  it("strictly validates WebMCP opt-in, preserves old-editor writes and omits it for incompatible path rules", () => {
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
      expect(isTrackerFeatureSettings({ ...base, webMcp: invalid })).toBe(
        false,
      );
      expect(
        normalizeTrackerFeatureSettings({ ...base, webMcp: invalid }),
      ).not.toHaveProperty("webMcp");
    }
    expect(isTrackerFeatureSettings({ ...base, webMcp: cfg })).toBe(true);
    const existing = normalizeSiteTrackingConfig({
      siteId: "one",
      siteDomain: "one.example",
      trackerFeatures: { ...base, webMcp: cfg },
    });
    expect(
      previewSiteTrackingConfig("one", existing, {
        settings: { trackerFeatures: base },
      }).trackerFeatures?.webMcp,
    ).toEqual(cfg);
    expect(
      previewSiteTrackingConfig("one", existing, {
        settings: { trackerFeatures: { ...base, webMcp: false } },
      }).trackerFeatures?.webMcp,
    ).toBe(false);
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
    expect(normalizeTrackerFeatureSettings(base)).not.toHaveProperty(
      "htmlMedia",
    );
    expect(isTrackerFeatureSettings({ ...base, htmlMedia })).toBe(true);
    for (const invalid of [
      true,
      { ...htmlMedia, mediaKeys: [] },
      { ...htmlMedia, mediaKeys: ["https://private/path"] },
      { ...htmlMedia, mediaTypes: ["pdf"] },
      { ...htmlMedia, milestones: [25, 25] },
      { ...htmlMedia, milestones: [10] },
    ]) {
      expect(isTrackerFeatureSettings({ ...base, htmlMedia: invalid })).toBe(
        false,
      );
      expect(
        normalizeTrackerFeatureSettings({ ...base, htmlMedia: invalid }),
      ).not.toHaveProperty("htmlMedia");
    }
    const existing = normalizeSiteTrackingConfig({
      siteId: "one",
      siteDomain: "one.example",
      trackerFeatures: { ...base, htmlMedia },
    });
    expect(
      previewSiteTrackingConfig("one", existing, {
        settings: { trackerFeatures: base },
      }).trackerFeatures?.htmlMedia,
    ).toEqual(htmlMedia);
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

  it("defaults to the v6 collection set", () => {
    expect(normalizeTrackerFeatureSettings(undefined)).toEqual(
      DEFAULT_TRACKER_FEATURE_SETTINGS,
    );
  });

  it("rejects invalid writes while preserving independent delivery choices", () => {
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    expect(isTrackerFeatureSettings(base)).toBe(true);
    const deferred = { max: 1, ttlSeconds: 3 };
    const queue = { batch: 2, waitMs: 0, retries: 0, max: 3 };
    for (const allowDeferred of [false, deferred]) {
      for (const allowQueue of [false, queue]) {
        expect(
          isTrackerFeatureSettings({
            ...base,
            deferred: allowDeferred,
            queue: allowQueue,
          }),
        ).toBe(true);
      }
    }
    expect(
      isTrackerFeatureSettings({ ...base, queue: { ...queue, max: 1 } }),
    ).toBe(false);
    expect(isTrackerFeatureSettings({ ...base, queue: true })).toBe(false);
    expect(
      isTrackerFeatureSettings({ ...base, queue: { ...queue, waitMs: NaN } }),
    ).toBe(false);
    expect(isTrackerFeatureSettings({ ...base, spa: "false" })).toBe(false);
    expect(isTrackerFeatureSettings({ ...base, flag: true })).toBe(false);
    expect(isTrackerFeatureSettings({ ...base, click: undefined })).toBe(false);
  });

  it("accepts only bounded reviewed download selectors and preserves opt-in across legacy editors", () => {
    const features = DEFAULT_TRACKER_FEATURE_SETTINGS;
    const fileDownloads = {
      extensions: ["pdf"],
      allowedPaths: ["/docs/guide.pdf"],
      excludedPaths: ["/private/"],
      fileKeys: ["guide"],
    };
    expect(isTrackerFeatureSettings({ ...features, fileDownloads })).toBe(true);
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
      expect(
        isTrackerFeatureSettings({ ...features, fileDownloads: bad }),
      ).toBe(false);
    const existing = normalizeSiteTrackingConfig({
      siteId: "test",
      siteDomain: "example.com",
      trackerFeatures: { ...features, fileDownloads },
    });
    expect(
      previewSiteTrackingConfig("test", existing, {
        settings: { trackerFeatures: features },
      }).trackerFeatures?.fileDownloads,
    ).toEqual(fileDownloads);
    expect(
      previewSiteTrackingConfig("test", existing, {
        settings: { trackerFeatures: { ...features, fileDownloads: false } },
      }).trackerFeatures?.fileDownloads,
    ).toBe(false);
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

  it("validates only bounded exact local error routes without enabling 404 on old sites", () => {
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    for (const notFound of [
      false,
      true,
      { configuredPaths: ["/404", "/docs/not-found"] },
    ]) {
      const submitted = { ...base, notFound };
      expect(isTrackerFeatureSettings(submitted)).toBe(true);
      expect(normalizeTrackerFeatureSettings(submitted).notFound).toEqual(
        notFound,
      );
    }
    expect(normalizeTrackerFeatureSettings(base)).not.toHaveProperty(
      "notFound",
    );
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
      const submitted = { ...base, notFound };
      expect(isTrackerFeatureSettings(submitted)).toBe(false);
      expect(normalizeTrackerFeatureSettings(submitted)).not.toHaveProperty(
        "notFound",
      );
    }
  });

  it("preserves site plugin settings for old editors and only ships safe 404 paths", () => {
    const base = DEFAULT_TRACKER_FEATURE_SETTINGS;
    const existing = normalizeSiteTrackingConfig({
      siteId: "one",
      siteDomain: "one.example",
      trackerFeatures: { ...base, notFound: { configuredPaths: ["/404"] } },
    });
    const edited = previewSiteTrackingConfig("one", existing, {
      settings: { trackerFeatures: { ...base, click: false } },
    });
    expect(edited.trackerFeatures?.notFound).toEqual({
      configuredPaths: ["/404"],
    });
    expect(edited.trackerFeatures?.click).toBe(false);
    expect(
      previewSiteTrackingConfig("one", existing, {
        settings: { trackerFeatures: { ...base, notFound: false } },
      }).trackerFeatures?.notFound,
    ).toBe(false);
    expect(
      previewSiteTrackingConfig("two", null, {
        settings: { trackerFeatures: base },
      }).trackerFeatures,
    ).not.toHaveProperty("notFound");
    const planInput = {
      siteId: "one",
      collectToken: "t",
      settings,
      euMode: false,
      sessionWindowMs: 1_000,
    };
    expect(
      planTrackerBuild({ ...planInput, features: existing.trackerFeatures! }),
    ).toEqual(planTrackerBuild({ ...planInput, features: base }));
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
      ...DEFAULT_TRACKER_FEATURE_SETTINGS,
      fileDownloads: true,
      notFound: true,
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
        settings: {
          ...DEFAULT_SITE_SCRIPT_SETTINGS,
          autoTrackOutboundLinks: true,
        },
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

  it("keeps explicit false and clamps delivery options", () => {
    const normalized = normalizeTrackerFeatureSettings({
      pageview: false,
      visitor: "no",
      deferred: true,
      queue: { batch: 99, waitMs: -5, retries: 50, max: 1 },
    });
    expect(normalized.pageview).toBe(false);
    expect(normalized.visitor).toBe(true);
    expect(normalized.deferred).toEqual({ max: 100, ttlSeconds: 1800 });
    expect(normalized.queue).toEqual({
      batch: 20,
      waitMs: 0,
      retries: 5,
      max: 20,
    });
    expect(
      normalizeTrackerFeatureSettings({ queue: { enabled: false } }).queue,
    ).toBe(false);
    expect(normalizeTrackerFeatureSettings({ deferred: [1] }).deferred).toBe(
      false,
    );
  });

  it("is only persisted when a site stored it", () => {
    expect(
      normalizeSiteTrackingConfig({ siteDomain: "a.com" }),
    ).not.toHaveProperty("trackerFeatures");
    expect(
      normalizeSiteTrackingConfig({
        siteDomain: "a.com",
        trackerFeatures: { spa: false },
      }).trackerFeatures?.spa,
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
      settings: {
        ...settings,
        performanceSampleRate: 0,
        autoTrackOutboundLinks: true,
      },
      features: DEFAULT_TRACKER_FEATURE_SETTINGS,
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
      "debug",
    ]);
    expect(eu.config).not.toHaveProperty("vitals");
  });
});
