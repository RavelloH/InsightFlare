import { DEFAULT_SITE_SEARCH } from "@insightflare/sdk-config/site-search";
import { describe, expect, it } from "vitest";

import type { PluginDefinition } from "../src/plugin-settings";
import {
  activePlugins,
  outboundUrlTargets,
  pluginIssue,
  PluginSettingsError,
  readPlugin,
  readPlugins,
  readUnversionedPlugins,
  updatePlugins,
} from "../src/plugin-settings";
import type { TrackerFeature } from "../src/plugins";
import { TRACKER_FEATURES } from "../src/plugins";

const unversioned = (
  trackerFeatures?: unknown,
  outbound = false,
  sampleRate = 100,
) => readUnversionedPlugins({ trackerFeatures, outbound, sampleRate });
const enabled = (plugins: ReturnType<typeof readPlugins>) =>
  TRACKER_FEATURES.filter((feature) => plugins[feature].enabled);
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("defaults", () => {
  it("selects the plugins of a new site, all of them runnable", () => {
    const plugins = readPlugins({});
    expect(enabled(plugins)).toEqual([
      "visitor",
      "hints",
      "pageview",
      "spa",
      "lifecycle",
      "vitals",
      "click",
      "form",
    ]);
    expect(plugins.vitals.config).toEqual({ sampleRate: 100 });
    for (const feature of TRACKER_FEATURES) {
      expect(plugins[feature].version, feature).toBe(
        feature === "siteSearch" ? 2 : 1,
      );
      expect(pluginIssue(feature, plugins[feature]), feature).toBeUndefined();
    }
  });

  it("does not share default values between sites", () => {
    readPlugins({}).fileDownloads.config.extensions.push("exe");
    expect(readPlugins({}).fileDownloads.config.extensions).not.toContain(
      "exe",
    );
  });

  it("can enable every plugin once the required names are filled in", () => {
    const needsInput: TrackerFeature[] = [];
    for (const feature of TRACKER_FEATURES)
      try {
        updatePlugins(readPlugins({}), { [feature]: { enabled: true } });
      } catch {
        needsInput.push(feature);
      }
    expect(needsInput).toEqual(["webMcp", "htmlMedia", "youtube", "vimeo"]);
  });
});

describe("settings from before plugins had versions", () => {
  it("keeps what a v0.8 site collected, including diagnostics", () => {
    const plugins = unversioned(undefined, true, 12.5);
    expect(enabled(plugins)).toEqual([
      "visitor",
      "hints",
      "pageview",
      "spa",
      "lifecycle",
      "vitals",
      "click",
      "form",
      "outbound",
      "debug",
    ]);
    expect(plugins.vitals.config).toEqual({ sampleRate: 12.5 });
    // Zero was an explicit choice, not a missing value.
    expect(unversioned(undefined, false, 0).vitals).toEqual({
      version: 1,
      enabled: false,
      config: { sampleRate: 100 },
    });
  });

  it("keeps the choices made in a v0.9 preview", () => {
    const cmp = { provider: "explicit", category: "stats", timeoutMs: 0 };
    const plugins = unversioned(
      {
        spa: false,
        debug: false,
        pwa: true,
        cmp,
        notFound: true,
        fileDownloads: true,
        siteSearch: false,
        outboundUrlHookTargets: ["https://docs.example/guide"],
        queue: { batch: 99, waitMs: -5, retries: 50, max: 1 },
        deferred: true,
      },
      false,
    );
    const active = activePlugins(plugins);
    expect(active).toMatchObject({
      visitor: true,
      spa: false,
      debug: false,
      pwa: true,
      cmp,
      notFound: { configuredPaths: [] },
      siteSearch: false,
      queue: { batch: 20, waitMs: 0, retries: 5, max: 20 },
      deferred: { max: 100, ttlSeconds: 1800 },
    });
    expect(active.fileDownloads).toBeTruthy();
    // The list stays although the plugin is off.
    expect(plugins.outbound).toEqual({
      version: 1,
      enabled: false,
      config: { urlHookTargets: ["https://docs.example/guide"] },
    });
  });

  it("does not turn plugins on because of a value it cannot use", () => {
    const plugins = unversioned({
      commerce: true,
      youtube: true,
      queue: { enabled: false },
      deferred: [1],
      cmp: { provider: "tcf" },
      dataLayer: {},
      customDom: {},
      engagement: {},
      htmlMedia: { mediaKeys: ["intro"] },
      visitor: "no",
    });
    const active = activePlugins(plugins);
    for (const feature of [
      "commerce",
      "youtube",
      "queue",
      "deferred",
      "cmp",
      "dataLayer",
      "customDom",
      "engagement",
      "htmlMedia",
    ] as const)
      expect(active[feature], feature).toBe(false);
    expect(active.visitor).toBe(true);
    // Nothing is thrown away, so the choice can still be repaired.
    expect(plugins.cmp).toMatchObject({
      enabled: false,
      config: { provider: "tcf" },
    });
    expect(pluginIssue("cmp", plugins.cmp)).toBe("invalid");
  });

  it("gives the same result however often it is read", () => {
    for (const plugins of [
      unversioned(),
      unversioned({ cmp: { provider: "tcf" }, queue: true }, true, 5),
      readPlugins({}),
    ]) {
      const again = readPlugins(copy(plugins));
      expect(again).toEqual(plugins);
      expect(JSON.stringify(again)).toBe(JSON.stringify(plugins));
    }
  });
});

describe("versions", () => {
  const definition: PluginDefinition = {
    version: 3,
    config: { paths: [], limit: 10 },
    migrations: [
      (config) => ({ ...config, limit: (config.limit as number) * 2 }),
      ({ list, ...rest }) => ({ ...rest, paths: list }),
    ],
  };

  it("runs only the missing steps, and only once", () => {
    const stored = {
      version: 1,
      enabled: false,
      config: { list: [], limit: 0 },
    };
    const before = copy(stored);
    const current = {
      version: 3,
      enabled: false,
      config: { paths: [], limit: 0 },
    };
    expect(readPlugin(definition, stored)).toEqual(current);
    expect(stored).toEqual(before);
    expect(readPlugin(definition, readPlugin(definition, stored))).toEqual(
      current,
    );
    expect(
      readPlugin(definition, {
        version: 2,
        enabled: true,
        config: { list: ["/a"], limit: 7 },
      }),
    ).toEqual({
      version: 3,
      enabled: true,
      config: { paths: ["/a"], limit: 7 },
    });
  });

  it("fills in missing fields but never an explicit empty value", () => {
    const read = (config: unknown) =>
      readPlugin(definition, { version: 3, enabled: true, config }).config;
    expect(read({ limit: 0 })).toEqual({ paths: [], limit: 0 });
    expect(read({})).toEqual({ paths: [], limit: 10 });
    expect(read(undefined)).toEqual({ paths: [], limit: 10 });
  });

  it("keeps the stored value when a step fails", () => {
    const stored = { version: 1, enabled: true, config: {} };
    expect(
      readPlugin(
        {
          ...definition,
          migrations: [
            () => {
              throw new Error("unexpected");
            },
          ],
        },
        stored,
      ),
    ).toEqual(stored);
  });

  it("starts over where the earlier settings no longer apply", () => {
    for (const enabled of [true, false]) {
      const plugins = readPlugins({
        siteSearch: {
          version: 1,
          enabled,
          config: { searchKeys: ["docs"], routes: [], terms: [] },
        },
      });
      expect(plugins.siteSearch).toEqual({
        version: 2,
        enabled,
        config: DEFAULT_SITE_SEARCH,
      });
      expect(pluginIssue("siteSearch", plugins.siteSearch)).toBeUndefined();
    }
  });

  it("keeps values and plugins from a newer version, without running them", () => {
    const future = { version: 9, enabled: true, config: { mode: "new" } };
    const plugins = readPlugins({ click: future, heatmap: future });
    expect(plugins.click).toEqual(future);
    expect(plugins).toHaveProperty("heatmap", future);
    expect(pluginIssue("click", plugins.click)).toBe("unsupported");
    const active = activePlugins(plugins);
    expect(active.click).toBe(false);
    expect(active.pageview).toBe(true);
    expect(active).not.toHaveProperty("heatmap");
    // Other plugins can still change, this one cannot be overwritten.
    const next = updatePlugins(plugins, { spa: { enabled: false } });
    expect(next.click).toEqual(future);
    expect(next).toHaveProperty("heatmap", future);
    for (const change of [
      { enabled: false },
      { version: 1, enabled: true, config: {} },
    ])
      expect(() => updatePlugins(plugins, { click: change })).toThrow(
        PluginSettingsError,
      );
  });

  it("switches off a plugin whose stored value is damaged", () => {
    for (const damaged of [null, "on", [], { enabled: true }, { version: 0 }]) {
      const active = activePlugins(readPlugins({ visitor: damaged }));
      expect(active.visitor).toBe(false);
      expect(active.pageview).toBe(true);
    }
  });
});

describe("changes", () => {
  const siteSearch = {
    params: ["wd"],
    recordQuery: false,
    instant: true,
    excludePaths: ["/admin/"],
  };

  it("keeps the configuration while a plugin is off", () => {
    const saved = updatePlugins(readPlugins({}), {
      siteSearch: { version: 2, enabled: true, config: siteSearch },
      vitals: { version: 1, enabled: true, config: { sampleRate: 5 } },
    });
    const off = updatePlugins(saved, {
      siteSearch: { enabled: false },
      vitals: { enabled: false },
    });
    expect(activePlugins(off)).toMatchObject({
      siteSearch: false,
      vitals: false,
    });
    const on = updatePlugins(readPlugins(copy(off)), {
      siteSearch: { enabled: true },
      vitals: { enabled: true },
    });
    expect(on).toEqual(saved);
    expect(activePlugins(on).vitals).toEqual({ sampleRate: 5 });
  });

  it("accepts a complete configuration for a plugin that stays off", () => {
    const plugins = updatePlugins(readPlugins({}), {
      siteSearch: { version: 2, enabled: false, config: siteSearch },
    });
    expect(plugins.siteSearch).toEqual({
      version: 2,
      enabled: false,
      config: siteSearch,
    });
  });

  it.each([
    ["settings", null],
    ["settings", []],
    ["heatmap", { heatmap: { enabled: true } }],
    ["__proto__", JSON.parse('{"__proto__":{"enabled":true}}')],
    ["spa", { spa: false }],
    ["spa", { spa: { enabled: "false" } }],
    ["spa", { spa: { enabled: true, extra: 1 } }],
    ["spa", { spa: { version: 1, enabled: true, config: { extra: 1 } } }],
    ["spa", { spa: { version: 2, enabled: true } }],
    ["cmp", { cmp: { enabled: true, config: {} } }],
    ["cmp", { cmp: { version: 1, enabled: false, config: { a: 1 } } }],
    ["queue", { queue: { version: 1, enabled: true, config: { batch: 1 } } }],
    ["vitals", { vitals: { version: 1, config: { sampleRate: 0 } } }],
    ["youtube", { youtube: { enabled: true } }],
  ])("refuses an unusable change to %s", (plugin, patch) => {
    const plugins = readPlugins({});
    const before = copy(plugins);
    expect(() => updatePlugins(plugins, patch)).toThrow(`Plugin ${plugin}`);
    expect(plugins).toEqual(before);
  });

  it("can switch off, but not enable, a damaged configuration", () => {
    const plugins = unversioned({ cmp: { provider: "tcf" } });
    expect(
      updatePlugins(plugins, { cmp: { enabled: false } }).cmp,
    ).toMatchObject({ enabled: false, config: { provider: "tcf" } });
    expect(() => updatePlugins(plugins, { cmp: { enabled: true } })).toThrow(
      PluginSettingsError,
    );
  });
});

it("accepts no outbound URL when the stored list cannot be read", () => {
  expect(outboundUrlTargets(readPlugins({}))).toEqual([]);
  const targets = ["https://docs.example/guide"];
  expect(
    outboundUrlTargets(unversioned({ outboundUrlHookTargets: targets })),
  ).toEqual(targets);
  for (const stored of [null, ["https://docs.example/guide?x=1"], "all"]) {
    const plugins = unversioned({ outboundUrlHookTargets: stored }, true);
    expect(outboundUrlTargets(plugins)).toBeNull();
    expect(activePlugins(plugins).outbound).toBe(false);
  }
  expect(
    outboundUrlTargets(
      readPlugins({ outbound: { version: 2, enabled: true, config: {} } }),
    ),
  ).toBeNull();
});
