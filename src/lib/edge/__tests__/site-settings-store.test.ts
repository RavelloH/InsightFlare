import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  deleteSiteScriptSettings,
  InertQueryRulesError,
  normalizeSiteSettingsKey,
  previewSiteTrackingConfig,
  readSiteScriptSettings,
  readSiteTrackingConfig,
  readSiteTrackingConfigVersioned,
  upsertSiteScriptSettings,
  upsertSiteTrackingConfig,
  upsertSiteTrackingConfigVersioned,
} from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";
import { pluginPatch } from "@/test/plugins";

function envWithKv(kv: Partial<KVNamespace>): Env {
  return { SITE_SETTINGS_KV: kv as KVNamespace } as Env;
}
function cacheWithResponse(response: Response | null = null) {
  return {
    match: vi.fn().mockResolvedValue(response),
    put: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(true),
  };
}
describe("edge site settings store", () => {
  it("stores aliases per site, omits them from script config, and rejects unsafe writes", async () => {
    const original = JSON.stringify({ siteDomain: "example.com" });
    const memory = new Map([
      ["one", original],
      ["two", original],
    ]);
    const kv: Partial<KVNamespace> = {
      // The site store uses the single-key text overload only in this fixture.
      get: vi.fn(
        async (key: string) => memory.get(key) ?? null,
      ) as unknown as KVNamespace["get"],
      put: vi.fn(
        async (key: string, value: Parameters<KVNamespace["put"]>[1]) => {
          if (typeof value !== "string")
            throw new TypeError("Expected text settings");
          memory.set(key, value);
        },
      ),
    };
    const env = envWithKv(kv);
    const valid = {
      pathAliases: [{ from: "/catalog/v1", to: "/catalog" }],
      numericPathRules: [
        { from: "/catalog/item/{id}", to: "/catalog/item/:id" },
      ],
    };
    await upsertSiteTrackingConfig(env, "one", {
      settings: { ingestPathRules: valid },
    });
    await upsertSiteTrackingConfig(env, "one", {
      settings: { trackHash: false },
    });
    expect((await readSiteTrackingConfig(env, "one"))?.ingestPathRules).toEqual(
      valid,
    );
    expect(await readSiteScriptSettings(env, "one")).not.toHaveProperty(
      "ingestPathRules",
    );
    expect(await readSiteTrackingConfig(env, "two")).not.toHaveProperty(
      "ingestPathRules",
    );
    for (const bad of [
      { pathAliases: [{ from: "/secret?value=1", to: "/safe" }] },
      { pathAliases: [{ from: "/a", to: "/__insightflare_path_withheld__" }] },
      {
        pathAliases: [
          { from: "/a", to: "/b" },
          { from: "/b", to: "/a" },
        ],
      },
    ])
      await expect(
        upsertSiteTrackingConfig(env, "one", {
          settings: { ingestPathRules: bad },
        }),
      ).rejects.toThrow(/^Invalid ingest path rules$/);
    expect((await readSiteTrackingConfig(env, "one"))?.ingestPathRules).toEqual(
      valid,
    );
    expect(
      (
        await upsertSiteTrackingConfig(env, "one", {
          settings: { ingestPathRules: { pathAliases: [] } },
        })
      ).ingestPathRules,
    ).toEqual({ pathAliases: [] });
  });

  it("persists opt-in event projection privately and preserves proof-aware removal and legacy writes", async () => {
    const original = JSON.stringify({ siteDomain: "example.com" });
    const data = new Map([
      ["one", original],
      ["two", original],
    ]);
    const put = vi.fn(async (key: string, value: string) => {
      data.set(key, value);
    });
    const env = envWithKv({
      get: vi.fn(
        async (key: string) => data.get(key) ?? null,
      ) as unknown as KVNamespace["get"],
      put,
    });
    const rules = { rules: [{ from: "cta", to: "public_cta", fields: [] }] };
    const before = await readSiteTrackingConfigVersioned(env, "one");
    await upsertSiteTrackingConfig(env, "one", {
      settings: { ingestEventRules: rules },
    });
    const after = await readSiteTrackingConfigVersioned(env, "one");
    expect(after).not.toEqual(before);
    expect(
      (await readSiteTrackingConfig(env, "one"))?.ingestEventRules,
    ).toEqual(rules);
    expect(await readSiteTrackingConfig(env, "two")).not.toHaveProperty(
      "ingestEventRules",
    );
    expect(await readSiteScriptSettings(env, "one")).not.toHaveProperty(
      "ingestEventRules",
    );
    await upsertSiteScriptSettings(env, "one", {
      siteDomain: "example.com",
      settings: { trackHash: false },
    });
    expect(
      (await readSiteTrackingConfig(env, "one"))?.ingestEventRules,
    ).toEqual(rules);
    await expect(
      upsertSiteTrackingConfig(env, "one", {
        settings: {
          ingestEventRules: {
            rules: [{ from: "cta", to: "#private", fields: [] }],
          },
        },
      }),
    ).rejects.toThrow(/^Invalid ordinary event rules$/);
    expect(put).toHaveBeenCalledTimes(2);
    await upsertSiteTrackingConfig(env, "one", {
      settings: { ingestEventRules: { rules: [] } },
    });
    expect(
      (await readSiteTrackingConfig(env, "one"))?.ingestEventRules,
    ).toEqual({ rules: [] });
  });

  it("rejects overlaps in both save orders using the effective normalized bridge settings", async () => {
    const initial = JSON.stringify({ siteDomain: "example.com" });
    const data = new Map([
      ["a", initial],
      ["b", initial],
    ]);
    const put = vi.fn(async (key: string, value: string) => {
      data.set(key, value);
    });
    const env = envWithKv({
      get: vi.fn(
        async (key: string) => data.get(key) ?? null,
      ) as unknown as KVNamespace["get"],
      put,
    });
    const mapping = {
      rules: [{ from: "cta", to: "already_bridge", fields: [] }],
    };
    const customDom = {
      rules: [
        {
          source: "if:analytics:bookmark",
          target: "already_bridge",
          fields: [],
        },
      ],
    };
    await upsertSiteTrackingConfig(env, "a", {
      settings: { plugins: pluginPatch({ customDom }) },
    });
    expect(
      (await readSiteTrackingConfig(env, "a"))?.plugins.customDom.config,
    ).toEqual(customDom);
    await expect(
      upsertSiteTrackingConfig(env, "a", {
        settings: {
          ingestEventRules: mapping,
          plugins: pluginPatch({ click: false }),
        },
      }),
    ).rejects.toThrow(/^Invalid ordinary event rules$/);
    await upsertSiteTrackingConfig(env, "b", {
      settings: { ingestEventRules: mapping },
    });
    await expect(
      upsertSiteTrackingConfig(env, "b", {
        settings: { plugins: pluginPatch({ customDom }) },
      }),
    ).rejects.toThrow(/^Invalid ordinary event rules$/);
    expect(put).toHaveBeenCalledTimes(2);
    expect(
      (await readSiteTrackingConfig(env, "b"))?.plugins.customDom.enabled,
    ).toBe(false);
    // An explicit disabled adapter is not an owner; omitting it is not the same as disabling.
    await upsertSiteTrackingConfig(env, "a", {
      settings: {
        plugins: pluginPatch({ customDom: false }),
        ingestEventRules: mapping,
      },
    });
    expect((await readSiteTrackingConfig(env, "a"))?.ingestEventRules).toEqual(
      mapping,
    );
  });

  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("normalizes site setting keys", () => {
    expect(normalizeSiteSettingsKey(" site-1 ")).toBe("site-1");
    expect(normalizeSiteSettingsKey(null)).toBe("");
    expect(normalizeSiteSettingsKey("x".repeat(140))).toHaveLength(120);
  });

  it("returns null for blank site IDs before touching bindings", async () => {
    await expect(readSiteTrackingConfig({} as Env, "   ")).resolves.toBeNull();
    await expect(readSiteScriptSettings({} as Env, "")).resolves.toBeNull();
  });

  it("reads normalized settings from edge cache when available", async () => {
    const cache = cacheWithResponse(
      new Response(
        JSON.stringify({
          siteId: "cached-site",
          siteDomain: "https://Example.com/path",
          trackingStrength: "strong",
          trackQueryParams: "0",
          trackHash: "1",
          domainWhitelist: ["https://Docs.example.com", "bad*"],
          pathBlacklist: "/admin\nsettings",
          performanceSampleRate: "12.345",
        }),
      ),
    );
    vi.stubGlobal("caches", {
      open: vi.fn().mockResolvedValue(cache),
    });

    const config = await readSiteTrackingConfig(
      envWithKv({ get: vi.fn() }),
      "cached-site",
    );

    expect(config).toMatchObject({
      siteId: "cached-site",
      siteDomain: "example.com",
      trackingStrength: "strong",
      trackQueryParams: false,
      trackHash: true,
      domainWhitelist: ["docs.example.com"],
      pathBlacklist: ["/admin", "/settings"],
      plugins: { vitals: { enabled: true, config: { sampleRate: 12.35 } } },
    });
  });

  it.each(["match", "put"] as const)(
    "reads KV settings when the edge cache fails (%s)",
    async (method) => {
      const cache = cacheWithResponse();
      cache[method].mockRejectedValue(new Error("cache unavailable"));
      vi.stubGlobal("caches", { open: vi.fn().mockResolvedValue(cache) });
      const get = vi
        .fn()
        .mockResolvedValue(JSON.stringify({ siteDomain: "example.com" }));

      await expect(
        readSiteTrackingConfig(envWithKv({ get }), "site-1"),
      ).resolves.toMatchObject({ siteDomain: "example.com" });
      expect(get).toHaveBeenCalledTimes(1);

      get.mockRejectedValue(new Error("KV unavailable"));
      await expect(
        readSiteTrackingConfig(envWithKv({ get }), "site-1"),
      ).rejects.toThrow("KV unavailable");
    },
  );

  it("reads KV settings, handles invalid JSON, and writes normalized cache entries", async () => {
    const cache = cacheWithResponse();
    vi.stubGlobal("caches", {
      open: vi.fn().mockResolvedValue(cache),
    });
    const kv = {
      get: vi.fn().mockResolvedValue("{bad json"),
    };

    const config = await readSiteTrackingConfig(envWithKv(kv), " site-1 ");

    expect(kv.get).toHaveBeenCalledWith("site-1");
    expect(config).toMatchObject({
      siteId: "site-1",
      siteDomain: "",
      trackingStrength: "smart",
      respectPrivacySignals: false,
    });
    expect(cache.put).toHaveBeenCalledTimes(1);
    expect((cache.put.mock.calls[0]![0] as Request).url).toBe(
      "https://insightflare.internal/__site-settings/site-1",
    );
  });

  it("refuses settings that would make query rules ineffective", () => {
    const site = (settings: Record<string, unknown>, blockingPatch?: unknown) =>
      previewSiteTrackingConfig("site-1", null, {
        siteDomain: "example.com",
        settings,
        blockingPatch,
      });
    const rules = { queryParameters: ["token"] };
    const active = site({ trackQueryParams: true }, rules);
    expect(() =>
      previewSiteTrackingConfig("site-1", active, {
        settings: { trackQueryParams: false },
      }),
    ).toThrow(InertQueryRulesError);
    expect(() =>
      previewSiteTrackingConfig("site-1", site({ trackQueryParams: false }), {
        blockingPatch: rules,
      }),
    ).toThrow(InertQueryRulesError);

    // A site that already has the conflict can save anything else, or fix it.
    const conflicting = { ...active, trackQueryParams: false };
    expect(
      previewSiteTrackingConfig("site-1", conflicting, {
        settings: { trackHash: false },
      }),
    ).toMatchObject({ trackQueryParams: false, trackHash: false });
    expect(
      previewSiteTrackingConfig("site-1", conflicting, {
        settings: { trackQueryParams: true },
      }).trackQueryParams,
    ).toBe(true);
  });

  it("upserts tracking and script settings into KV and cache", async () => {
    const cache = cacheWithResponse();
    vi.stubGlobal("caches", {
      open: vi.fn().mockResolvedValue(cache),
    });
    const kv = {
      get: vi.fn().mockResolvedValue(
        JSON.stringify({
          siteDomain: "old.example",
          trackHash: true,
          performanceSampleRate: 10,
        }),
      ),
      put: vi.fn().mockResolvedValue(undefined),
    };

    const config = await upsertSiteTrackingConfig(envWithKv(kv), " site-1 ", {
      siteDomain: "https://New.example/path",
      settings: {
        trackHash: false,
        domainWhitelist: "https://Docs.example.com\nbad*",
        pathBlacklist: "admin,/checkout?step=1",
        plugins: pluginPatch({ vitals: { sampleRate: 25 } }),
      },
    });

    expect(config).toMatchObject({
      siteId: "site-1",
      siteDomain: "new.example",
      trackHash: false,
      domainWhitelist: ["docs.example.com"],
      pathBlacklist: ["/admin", "/checkout"],
      plugins: { vitals: { config: { sampleRate: 25 } } },
    });
    expect(kv.put).toHaveBeenCalledTimes(1);
    const stored = JSON.parse(kv.put.mock.calls[0]![1] as string) as Record<
      string,
      unknown
    >;
    expect(stored).toMatchObject({
      siteId: "site-1",
      siteDomain: "new.example",
      trackHash: false,
      performanceSampleRate: 25,
    });
    expect(stored.allowedHostnames).toBeUndefined();

    const scriptSettings = await upsertSiteScriptSettings(
      envWithKv({
        get: vi.fn().mockResolvedValue(null),
        put: vi.fn().mockResolvedValue(undefined),
      }),
      "site-2",
      {
        siteDomain: "example.org",
        settings: { trackHash: false },
      },
    );
    expect(scriptSettings).toMatchObject({
      trackHash: false,
      domainWhitelist: [],
    });
  });

  describe("plugin settings and older versions", () => {
    /** What v0.8 wrote for a site that changed every setting below. */
    const legacy = {
      siteId: "site-1",
      siteDomain: "example.com",
      trackingStrength: "smart",
      trackQueryParams: true,
      trackHash: true,
      autoTrackOutboundLinks: true,
      ignoreDoNotTrack: false,
      performanceSampleRate: 10,
    };
    function memory(initial?: unknown) {
      let raw = initial === undefined ? null : JSON.stringify(initial);
      const put = vi.fn(async (_key: string, value: string) => {
        raw = value;
      });
      return {
        put,
        env: envWithKv({
          get: vi.fn(async () => raw) as unknown as KVNamespace["get"],
          put: put as unknown as KVNamespace["put"],
        }),
        stored: () => JSON.parse(raw!) as Record<string, unknown>,
      };
    }

    it("converts an existing site with its next save, and only once", async () => {
      const site = memory(legacy);
      const before = await readSiteTrackingConfigVersioned(site.env, "site-1");
      expect(before.data?.plugins).toMatchObject({
        outbound: { enabled: true },
        vitals: { enabled: true, config: { sampleRate: 10 } },
        debug: { enabled: true },
      });
      // Reading never writes, and saving without a change does not either.
      await upsertSiteTrackingConfig(site.env, "site-1", {});
      expect(site.put).not.toHaveBeenCalled();
      await upsertSiteTrackingConfig(site.env, "site-1", {
        settings: { trackHash: false },
      });
      expect(site.stored().plugins).toEqual(before.data?.plugins);
      const after = await readSiteTrackingConfigVersioned(site.env, "site-1");
      expect(after.data).toEqual({ ...before.data, trackHash: false });
    });

    it("starts new sites without diagnostics", async () => {
      const site = memory();
      await upsertSiteTrackingConfig(site.env, "site-1", {
        siteDomain: "example.com",
      });
      expect(site.stored().plugins).toMatchObject({
        pageview: { enabled: true },
        vitals: { enabled: true },
        debug: { enabled: false },
        outbound: { enabled: false },
      });
      // Later saves of other settings must not turn it into an old site.
      const next = await upsertSiteTrackingConfig(site.env, "site-1", {
        settings: { trackHash: false },
      });
      expect(next.plugins.debug.enabled).toBe(false);
    });

    it("leaves v0.8 the choices it knows, in KV and in the edge cache", async () => {
      const cache = cacheWithResponse();
      vi.stubGlobal("caches", { open: vi.fn().mockResolvedValue(cache) });
      const site = memory(legacy);
      const known = {
        autoTrackOutboundLinks: true,
        ignoreDoNotTrack: false,
        performanceSampleRate: 10,
      };
      await upsertSiteTrackingConfig(site.env, "site-1", {
        settings: { trackHash: false },
      });
      expect(site.stored()).toMatchObject(known);
      const cached = cache.put.mock.calls.at(-1)![1] as Response;
      expect(await cached.json()).toMatchObject(known);

      await upsertSiteTrackingConfig(site.env, "site-1", {
        settings: {
          respectPrivacySignals: false,
          plugins: pluginPatch({
            vitals: false,
            outbound: { recordText: false },
          }),
        },
      });
      expect(site.stored()).toMatchObject({
        ignoreDoNotTrack: true,
        performanceSampleRate: 0,
        autoTrackOutboundLinks: true,
      });
      // The copies are never read back.
      const { data } = await readSiteTrackingConfigVersioned(
        site.env,
        "site-1",
      );
      expect(data).toMatchObject({
        respectPrivacySignals: false,
        plugins: {
          outbound: { enabled: true },
          vitals: { enabled: false, config: { sampleRate: 10 } },
        },
      });
    });

    it("takes over what v0.8 saved after a rollback", async () => {
      const site = memory(legacy);
      await upsertSiteTrackingConfig(site.env, "site-1", {
        settings: { trackHash: false },
      });
      const { plugins: _, respectPrivacySignals: __, ...known } = site.stored();
      const again = memory({
        ...known,
        autoTrackOutboundLinks: false,
        ignoreDoNotTrack: true,
      });
      const { data } = await readSiteTrackingConfigVersioned(
        again.env,
        "site-1",
      );
      expect(data).toMatchObject({
        respectPrivacySignals: false,
        plugins: {
          outbound: { enabled: false },
          vitals: { config: { sampleRate: 10 } },
        },
      });
    });

    it("writes nothing when one plugin of a change is refused", async () => {
      const site = memory(legacy);
      await expect(
        upsertSiteTrackingConfig(site.env, "site-1", {
          settings: {
            plugins: { spa: { enabled: false }, webMcp: { enabled: true } },
          },
        }),
      ).rejects.toThrow("Plugin webMcp");
      expect(site.put).not.toHaveBeenCalled();
    });

    it("refuses a plugin change based on an outdated version", async () => {
      const site = memory(legacy);
      const first = await readSiteTrackingConfigVersioned(site.env, "site-1");
      const change = (enabled: boolean, version: string) =>
        upsertSiteTrackingConfigVersioned(
          site.env,
          "site-1",
          { settings: { plugins: { spa: { enabled } } } },
          version,
        );
      const next = await change(false, first.version!);
      await expect(change(true, first.version!)).rejects.toThrow("conflict");
      expect(next.data.plugins.spa.enabled).toBe(false);
    });
  });

  it("allows server-only settings and rejects missing IDs or KV bindings", async () => {
    await expect(
      upsertSiteTrackingConfig(
        { SITE_SETTINGS_KV: {} as KVNamespace } as Env,
        "",
        {
          siteDomain: "example.com",
        },
      ),
    ).rejects.toThrow("siteId is required");

    const serverOnlyKv = {
      get: vi.fn().mockResolvedValue(null),
      put: vi.fn().mockResolvedValue(undefined),
    };
    await expect(
      upsertSiteTrackingConfig(envWithKv(serverOnlyKv), "site-1", {}),
    ).resolves.toMatchObject({ siteId: "site-1", siteDomain: "" });
    expect(serverOnlyKv.put).toHaveBeenCalledTimes(1);

    await expect(readSiteTrackingConfig({} as Env, "site-1")).rejects.toThrow(
      "SITE_SETTINGS_KV binding is missing",
    );
  });

  it("rejects unready URL parameter policy without changing the active blocking rules", async () => {
    const initial = JSON.stringify({
      siteDomain: "example.com",
      blockingRules: [
        { version: 2, data: { queryParameters: ["internal-key"] } },
      ],
    });
    const kv = {
      get: vi.fn().mockResolvedValue(initial),
      put: vi.fn().mockResolvedValue(undefined),
    };
    const env = envWithKv(kv);
    const projection = {
      query: { mode: "allow", keep: ["utm_source"], redact: [] },
    };
    await expect(
      upsertSiteTrackingConfig(env, "site-1", {
        settings: { urlParameterPolicy: projection },
      }),
    ).rejects.toThrow(
      /^URL parameter filtering is not available for live collection$/,
    );
    expect(kv.put).not.toHaveBeenCalled();
    const allowed = await upsertSiteTrackingConfig(env, "site-1", {
      settings: { urlParameterPolicy: false },
      blockingPatch: { referrers: ["partner.example.com"] },
    });
    expect(allowed).not.toHaveProperty("urlParameterPolicy");
    expect(allowed.blockingRules).toEqual([
      {
        version: 2,
        data: {
          queryParameters: ["internal-key"],
          referrers: ["partner.example.com"],
        },
      },
    ]);
  });

  it("stores blocking field patches in one canonical v2 layer", async () => {
    const kv = {
      get: vi.fn().mockResolvedValue(
        JSON.stringify({
          siteDomain: "example.com",
          domainWhitelist: ["old.example.com"],
          pathBlacklist: ["/private"],
          blockingRules: [
            { version: 2, data: { domains: ["old-v2.example.com"] } },
          ],
        }),
      ),
      put: vi.fn().mockResolvedValue(undefined),
    };

    const config = await upsertSiteTrackingConfig(envWithKv(kv), "site-1", {
      blockingPatch: {
        domains: ["*", "-new.example.com"],
      },
    });

    expect(config.blockingRules).toEqual([
      { version: 2, data: { domains: ["*", "-new.example.com"] } },
    ]);
    const stored = JSON.parse(kv.put.mock.calls[0]![1] as string) as Record<
      string,
      unknown
    >;
    expect(stored.domainWhitelist).toBeUndefined();
    expect(stored.pathBlacklist).toEqual(["/private"]);
    expect(stored.blockingRules).toEqual([
      { version: 2, data: { domains: ["*", "-new.example.com"] } },
    ]);
  });

  it("deletes KV and cache entries for non-empty site IDs", async () => {
    const cache = cacheWithResponse();
    vi.stubGlobal("caches", {
      open: vi.fn().mockResolvedValue(cache),
    });
    const kv = {
      delete: vi.fn().mockResolvedValue(undefined),
    };

    await deleteSiteScriptSettings(envWithKv(kv), " site/1 ");
    await deleteSiteScriptSettings(envWithKv(kv), " ");

    expect(kv.delete).toHaveBeenCalledTimes(1);
    expect(kv.delete).toHaveBeenCalledWith("site/1");
    expect(cache.delete).toHaveBeenCalledTimes(1);
    expect((cache.delete.mock.calls[0]![0] as Request).url).toBe(
      "https://insightflare.internal/__site-settings/site%2F1",
    );
  });
});

describe("KV-only management versions", () => {
  it("bypasses Edge Cache, rejects a stale visible version, and preserves unrelated fields", async () => {
    let raw = JSON.stringify({
      siteDomain: "example.org",
      trackHash: true,
      trackQueryParams: false,
    });
    const kv = {
      get: vi.fn(async () => raw),
      put: vi.fn(async (_id: string, value: string) => {
        raw = value;
      }),
    };
    const env = {
      ...envWithKv(kv as unknown as Partial<KVNamespace>),
      DB: {
        prepare: vi.fn(() => {
          throw Error("D1 must not be used");
        }),
      },
    } as unknown as Env;
    const first = await readSiteTrackingConfigVersioned(env, "site-1");
    const next = await upsertSiteTrackingConfigVersioned(
      env,
      "site-1",
      { settings: { trackHash: false, trackQueryParams: undefined } },
      first.version!,
    );
    expect(next.data).toMatchObject({
      trackHash: false,
      trackQueryParams: false,
    });
    expect(next.version).not.toBe(first.version);
    await expect(
      upsertSiteTrackingConfigVersioned(
        env,
        "site-1",
        { settings: { trackQueryParams: true } },
        first.version!,
      ),
    ).rejects.toThrow("conflict");
    const noOp = await upsertSiteTrackingConfigVersioned(
      env,
      "site-1",
      { settings: { trackHash: false } },
      next.version,
    );
    expect(noOp.version).toBe(next.version);
    expect(kv.put).toHaveBeenCalledTimes(1);
    expect(env.DB.prepare).not.toHaveBeenCalled();
  });

  it("resolves settings from the direct KV snapshot and aborts without writing when resolveSettings throws", async () => {
    const initial = JSON.stringify({
      siteId: "site-1",
      siteDomain: "example.com",
      trackQueryParams: true,
      trackHash: true,
    });
    const memory = new Map([["site-1", initial]]);
    const get = vi.fn(
      async (key: string) => memory.get(key) ?? null,
    ) as unknown as KVNamespace["get"];
    const put = vi.fn(async (key: string, value: string) => {
      memory.set(key, value);
    });
    const cache = cacheWithResponse();
    vi.stubGlobal("caches", { open: vi.fn().mockResolvedValue(cache) });
    try {
      const env = envWithKv({ get, put });
      await expect(
        upsertSiteTrackingConfig(env, "site-1", {
          resolveSettings: () => {
            throw new Error("rejected on snapshot");
          },
        }),
      ).rejects.toThrow("rejected on snapshot");
      expect(get).toHaveBeenCalledTimes(1);
      expect(put).not.toHaveBeenCalled();
      expect(cache.put).not.toHaveBeenCalled();

      const updated = await upsertSiteTrackingConfig(env, "site-1", {
        resolveSettings: (existing) => ({
          trackQueryParams: !existing?.trackQueryParams,
        }),
      });
      expect(updated.trackQueryParams).toBe(false);
      expect(put).toHaveBeenCalledTimes(1);
      expect(cache.put).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
