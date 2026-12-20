import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  COLLECT_TOKEN_TTL_SECONDS,
  verifyCollectToken,
} from "@/lib/edge/auth/collect-token";
import { handleTrackerScriptRequest } from "@/lib/edge/collector/script-endpoint";
import type * as SiteSettingsStoreModule from "@/lib/edge/sites/settings-store";
import {
  readSiteTrackingConfig,
  readSiteTrackingConfigDirect,
} from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";
import type {
  SiteSettingsJsonValue,
  SiteTrackingConfig,
} from "@/lib/site-settings";
import {
  DEFAULT_TRACKER_FEATURE_SETTINGS,
  type TrackerFeatureSettings,
} from "@/lib/tracker-settings";

vi.mock("@/lib/edge/sites/settings-store", async () => {
  const actual = await vi.importActual<typeof SiteSettingsStoreModule>(
    "@/lib/edge/sites/settings-store",
  );
  return {
    ...actual,
    readSiteTrackingConfig: vi.fn(),
    readSiteTrackingConfigDirect: vi.fn(),
  };
});

const readSiteTrackingConfigMock = vi.mocked(readSiteTrackingConfig);
const readDirect = vi.mocked(readSiteTrackingConfigDirect);

function makeEnv(overrides: Partial<Env> & Record<string, unknown> = {}): Env {
  return overrides as Env;
}

function makeSettings(
  overrides: Partial<SiteTrackingConfig> = {},
): SiteTrackingConfig {
  return {
    siteId: "site-1",
    siteDomain: "example.com",
    allowedHostnames: ["example.com"],
    trackingStrength: "smart",
    trackQueryParams: true,
    trackHash: true,
    autoTrackOutboundLinks: false,
    domainWhitelist: [],
    pathBlacklist: [],
    ignoreDoNotTrack: true,
    performanceSampleRate: 50,
    ...overrides,
  };
}

function makeRequest(input: {
  url?: string;
  method?: string;
  isEUCountry?: boolean;
  ip?: string;
}): Request {
  const headers = new Headers();
  if (input.ip) headers.set("cf-connecting-ip", input.ip);
  const request = new Request(
    input.url ?? "https://example.com/script.js?siteId=site-1",
    { method: input.method ?? "GET", headers },
  );
  if (input.isEUCountry !== undefined) {
    Object.defineProperty(request, "cf", {
      value: { isEUCountry: input.isEUCountry },
      configurable: true,
    });
  }
  return request;
}

function cacheStorageWith(cache: Partial<Cache>) {
  return {
    open: vi.fn().mockResolvedValue(cache),
  };
}

describe("edge script endpoint", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    readSiteTrackingConfigMock.mockReset();
    readSiteTrackingConfigMock.mockResolvedValue(makeSettings());
    readDirect.mockReset();
    readDirect.mockResolvedValue(makeSettings());
  });

  it("rejects non-GET requests and missing site IDs", async () => {
    const postResponse = await handleTrackerScriptRequest(
      makeRequest({ method: "POST" }),
      makeEnv(),
    );
    const missingSiteResponse = await handleTrackerScriptRequest(
      makeRequest({ url: "https://example.com/script.js?siteId=%20%20" }),
      makeEnv(),
    );

    await expect(postResponse.text()).resolves.toBe("Method Not Allowed");
    expect(postResponse.status).toBe(405);
    await expect(missingSiteResponse.text()).resolves.toBe("Missing siteId");
    expect(missingSiteResponse.status).toBe(400);
    expect(readSiteTrackingConfigMock).not.toHaveBeenCalled();
  });

  it("returns settings lookup errors and missing-site responses", async () => {
    readSiteTrackingConfigMock.mockRejectedValueOnce(new Error("KV down"));
    const errorResponse = await handleTrackerScriptRequest(
      makeRequest({}),
      makeEnv(),
    );

    readSiteTrackingConfigMock.mockRejectedValueOnce("boom");
    const unknownErrorResponse = await handleTrackerScriptRequest(
      makeRequest({}),
      makeEnv(),
    );

    readSiteTrackingConfigMock.mockResolvedValueOnce(null);
    const notFoundResponse = await handleTrackerScriptRequest(
      makeRequest({}),
      makeEnv(),
    );

    await expect(errorResponse.text()).resolves.toBe("KV down");
    expect(errorResponse.status).toBe(500);
    await expect(unknownErrorResponse.text()).resolves.toBe(
      "site_settings_unavailable",
    );
    expect(unknownErrorResponse.status).toBe(500);
    await expect(notFoundResponse.text()).resolves.toBe("Not Found");
    expect(notFoundResponse.status).toBe(404);
  });

  it("does not issue browser scripts for server-only projects", async () => {
    readSiteTrackingConfigMock.mockResolvedValueOnce(
      makeSettings({ siteDomain: "", allowedHostnames: [] }),
    );

    const response = await handleTrackerScriptRequest(
      makeRequest({}),
      makeEnv({ MAIN_SECRET: "main-secret" }),
    );

    await expect(response.text()).resolves.toBe("Not Found");
    expect(response.status).toBe(404);
  });

  it("v7: injects site settings into the full SDK and writes cache entries", async () => {
    const cache = {
      match: vi.fn().mockResolvedValue(null),
      put: vi.fn().mockResolvedValue(undefined),
    };
    const storage = cacheStorageWith(cache);
    vi.stubGlobal("caches", storage);
    readSiteTrackingConfigMock.mockResolvedValueOnce(
      makeSettings({
        trackingStrength: "smart",
        trackQueryParams: false,
        trackHash: true,
        ignoreDoNotTrack: false,
        autoTrackOutboundLinks: true,
        performanceSampleRate: 125,
      }),
    );

    const response = await handleTrackerScriptRequest(
      makeRequest({
        url: "https://example.com/script.js?siteId=%20site-1%20",
        isEUCountry: true,
        ip: "203.0.113.9",
      }),
      makeEnv({
        TRACKER_SDK: "v6",
        MAIN_SECRET: "main-secret",
        SCRIPT_CACHE_TTL_SECONDS: "12.9",
        SESSION_WINDOW_MINUTES: "0",
      }),
    );

    const script = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/javascript; charset=utf-8",
    );
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(script).toContain('"site":"site-1"');
    expect(script).toContain('"query":false');
    expect(script).toContain('"hash":true');
    expect(script).toContain('"window":1800000');
    expect(script).toContain('"vitals":100');
    expect(script).toContain('"token":"eyJ');
    expect(response.headers.get("x-insightflare-sdk")).toContain("outbound");
    expect(storage.open).toHaveBeenCalledWith("insightflare-script-cache");
    expect(cache.match).toHaveBeenCalledTimes(1);
    expect(cache.put).toHaveBeenCalledTimes(1);
    const cachedResponse = cache.put.mock.calls[0]![1] as Response;
    expect(cachedResponse.headers.get("cache-control")).toBe(
      "public, max-age=12, s-maxage=12",
    );
    expect((cache.put.mock.calls[0]![0] as Request).url).toContain(
      "https://insightflare.internal/__script/site-1?eu=1&fp=",
    );
  });

  it("ships URL parameter policy only with its active fields and keeps the script cache isolated", async () => {
    const cache = {
      match: vi.fn().mockResolvedValue(null),
      put: vi.fn().mockResolvedValue(undefined),
    };
    vi.stubGlobal("caches", cacheStorageWith(cache));
    const env = makeEnv({ MAIN_SECRET: "main-secret" });
    const settings = makeSettings({ trackHash: false });
    const urlParameterPolicy = {
      query: { mode: "allow", keep: ["campaign-fixture"], redact: [] },
      hash: { mode: "remove", remove: ["hash-fixture"], redact: [] },
    } satisfies SiteSettingsJsonValue;
    const scripts = [];
    for (const current of [
      settings,
      { ...settings, urlParameterPolicy },
      { ...settings, trackQueryParams: false, urlParameterPolicy },
      { ...settings, trackQueryParams: false },
      {
        ...settings,
        urlParameterPolicy,
        blockingRules: [
          { version: 2, data: { queryParameters: ["campaign-fixture"] } },
        ],
      },
      { ...settings, urlParameterPolicy: { query: [] } },
    ] satisfies SiteTrackingConfig[]) {
      readSiteTrackingConfigMock.mockResolvedValueOnce(current);
      const response = await handleTrackerScriptRequest(makeRequest({}), env);
      scripts.push({ status: response.status, script: await response.text() });
    }
    const cfg = (index: number) => {
      const script = scripts[index].script;
      return JSON.parse(script.slice(script.lastIndexOf("})(") + 3, -3));
    };
    expect(scripts.map((r) => r.status)).toEqual([
      200, 200, 200, 200, 500, 500,
    ]);
    expect(cfg(0)).not.toHaveProperty("urlParameterPolicy");
    expect(cfg(1)).toHaveProperty("urlParameterPolicy", {
      query: urlParameterPolicy.query,
    });
    expect(scripts[1].script).not.toContain("hash-fixture");
    expect(cfg(2)).not.toHaveProperty("urlParameterPolicy");
    expect(cfg(3)).not.toHaveProperty("urlParameterPolicy");
    expect(scripts[2].script.split("})(")[0]).toBe(
      scripts[3].script.split("})(")[0],
    );
    expect(cache.match).toHaveBeenCalledTimes(4);
    const cacheKeys = cache.match.mock.calls.map(([r]) => (r as Request).url);
    expect(cacheKeys[0]).not.toBe(cacheKeys[1]);
    expect(cacheKeys[2]).toBe(cacheKeys[3]);
  });

  it("uses cached script responses before rendering a new SDK", async () => {
    const cached = new Response("cached script", {
      headers: {
        "cache-control": "public, max-age=600, s-maxage=600",
        "x-cache-hit": "1",
      },
    });
    const cache = {
      match: vi.fn().mockResolvedValue(cached),
      put: vi.fn(),
    };
    vi.stubGlobal("caches", cacheStorageWith(cache));

    const response = await handleTrackerScriptRequest(
      makeRequest({}),
      makeEnv({ MAIN_SECRET: "main-secret" }),
    );

    await expect(response.text()).resolves.toBe("cached script");
    expect(response.headers.get("x-cache-hit")).toBe("1");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("v7: serves no-perf scripts and clamps weak-mode cache/session settings", async () => {
    readSiteTrackingConfigMock.mockResolvedValueOnce(
      makeSettings({
        trackingStrength: "weak",
        trackQueryParams: true,
        trackHash: false,
        performanceSampleRate: -10,
      }),
    );

    const response = await handleTrackerScriptRequest(
      makeRequest({ isEUCountry: false }),
      makeEnv({
        TRACKER_SDK: "v6",
        MAIN_SECRET: "main-secret",
        SCRIPT_CACHE_TTL_SECONDS: "999999",
        SESSION_WINDOW_MINUTES: "99999",
      }),
    );

    const script = await response.text();
    expect(script).toContain('"window":86400000');
    expect(script).not.toContain("PerformanceObserver");
    expect(response.headers.get("x-insightflare-sdk")).not.toContain("visitor");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("v7: forces strong-mode non-EU scripts and ignores unavailable caches", async () => {
    vi.stubGlobal("caches", {
      open: vi.fn().mockRejectedValue(new Error("cache unavailable")),
    });
    readSiteTrackingConfigMock.mockResolvedValueOnce(
      makeSettings({
        trackingStrength: "strong",
        performanceSampleRate: 1,
      }),
    );

    const response = await handleTrackerScriptRequest(
      makeRequest({ isEUCountry: true }),
      makeEnv({
        TRACKER_SDK: "v6",
        MAIN_SECRET: "main-secret",
        SCRIPT_CACHE_TTL_SECONDS: "-1",
        SESSION_WINDOW_MINUTES: "abc",
      }),
    );

    expect(response.headers.get("x-insightflare-sdk")).toContain("visitor");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("varies script cache entries by client IP because collect tokens are IP-bound", async () => {
    const cache = {
      match: vi.fn().mockResolvedValue(null),
      put: vi.fn().mockResolvedValue(undefined),
    };
    vi.stubGlobal("caches", cacheStorageWith(cache));

    await handleTrackerScriptRequest(
      makeRequest({ ip: "203.0.113.1" }),
      makeEnv({ MAIN_SECRET: "main-secret" }),
    );
    await handleTrackerScriptRequest(
      makeRequest({ ip: "203.0.113.2" }),
      makeEnv({ MAIN_SECRET: "main-secret" }),
    );

    const firstKey = (cache.match.mock.calls[0]![0] as Request).url;
    const secondKey = (cache.match.mock.calls[1]![0] as Request).url;
    expect(firstKey).not.toBe(secondKey);
  });

  describe("v7 modular SDK", () => {
    async function serve(
      overrides: Partial<SiteTrackingConfig> = {},
      request: Parameters<typeof makeRequest>[0] = {},
    ) {
      readSiteTrackingConfigMock.mockResolvedValueOnce(makeSettings(overrides));
      const response = await handleTrackerScriptRequest(
        makeRequest(request),
        makeEnv({ TRACKER_SDK: "v7", MAIN_SECRET: "main-secret" }),
      );
      return { response, script: await response.text() };
    }
    const configOf = (script: string) =>
      JSON.parse(script.slice(script.lastIndexOf("})(") + 3, -3));

    it("serves the v6-equivalent default feature set for sites without trackerFeatures", async () => {
      const { response, script } = await serve();
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("x-insightflare-sdk")).toMatch(
        /^7; build=[0-9a-f]{16}; features=visitor,hints,pageview,spa,lifecycle,vitals,click,form,debug$/,
      );
      expect(script.startsWith("(cfg=>{")).toBe(true);
      expect(configOf(script)).toMatchObject({
        site: "site-1",
        query: true,
        hash: true,
        vitals: 50,
        window: 1800000,
      });
      expect(configOf(script).token).toMatch(/^eyJ/);
      expect(configOf(script)).not.toHaveProperty("ignoreDnt");
      expect(script).not.toContain("doNotTrack");
    });

    it("only ships the page URL validator for an explicitly enabled site without raw URL requirements", async () => {
      const { script: defaultScript } = await serve();
      expect(defaultScript).toContain("transformUrl"); // tiny fail-closed no-feature guard
      expect(defaultScript).not.toContain("5500"); // validation is statically absent
      expect(configOf(defaultScript)).not.toHaveProperty("allowPageUrlHook");
      const chosen = await serve({ pageUrlHookEnabled: true });
      expect(chosen.script).toContain("5500");
      expect(configOf(chosen.script)).not.toHaveProperty("allowPageUrlHook");
      const disabled = await serve({ pageUrlHookEnabled: false });
      expect(disabled.script).not.toContain("5500");
      expect(
        (await serve({ pageUrlHookEnabled: true, pathBlacklist: ["/private"] }))
          .script,
      ).not.toContain("5500");
      const deniedContexts: SiteSettingsJsonValue[] = [
        { paths: ["/private"] },
        { queryParameters: ["token"] },
        { referrers: ["private.example.com"] },
        { queryParameters: ["bad value"] },
      ];
      for (const data of deniedContexts) {
        const r = await serve({
          pageUrlHookEnabled: true,
          blockingRules: [{ version: 2, data }],
        });
        expect(r.response.status).toBe(200);
        expect(r.script).not.toContain("5500");
        expect(r.script).not.toContain("private.example.com");
      }
      const allowed = await serve({
        pageUrlHookEnabled: true,
        blockingRules: [{ version: 2, data: { domains: ["example.com"] } }],
      });
      expect(allowed.script).toContain("5500");
    });

    it("includes the browser DNT probe only for sites that respect it", async () => {
      const request = { ip: "203.0.113.10" };
      const ignored = await serve({}, request);
      const respected = await serve({ ignoreDoNotTrack: false }, request);
      const ignoredConfig = configOf(ignored.script);
      const respectedConfig = configOf(respected.script);
      expect(ignored.script).not.toContain("doNotTrack");
      expect(respected.script).toContain("doNotTrack");
      expect(respected.response.status).toBe(200);
      expect(respected.response.headers.get("x-insightflare-sdk")).toBe(
        ignored.response.headers.get("x-insightflare-sdk"),
      );
      for (const config of [ignoredConfig, respectedConfig]) {
        expect(config).not.toHaveProperty("ignoreDnt");
        const verification = await verifyCollectToken({
          env: { MAIN_SECRET: "main-secret" },
          token: config.token,
          siteId: "site-1",
          ip: request.ip,
        });
        expect(verification).toMatchObject({
          ok: true,
          payload: { siteId: "site-1", ip: request.ip },
        });
        if (verification.ok) {
          expect(verification.payload.exp - verification.payload.iat).toBe(
            COLLECT_TOKEN_TTL_SECONDS,
          );
        }
      }
      expect(respectedConfig.policy).not.toBe(ignoredConfig.policy);
    });

    it("ships only the server-selected features", async () => {
      const { response, script } = await serve({
        performanceSampleRate: 0,
        autoTrackOutboundLinks: true,
        trackerFeatures: {
          visitor: false,
          hints: false,
          pageview: false,
          spa: false,
          lifecycle: false,
          click: false,
          form: false,
          debug: false,
          deferred: { max: 10, ttlSeconds: 60 },
          queue: { batch: 5, waitMs: 500, retries: 1, max: 50 },
        },
      });
      expect(response.headers.get("x-insightflare-sdk")).toMatch(
        /features=outbound,deferred,queue$/,
      );
      expect(script).not.toContain("localStorage");
      expect(script).not.toContain("PerformanceObserver");
      expect(configOf(script)).toMatchObject({
        deferred: { max: 10, ttl: 60000 },
        queue: { batch: 5, wait: 500, retries: 1, max: 50 },
      });
    });

    it("does not ship visitor storage in EU mode", async () => {
      const { response, script } = await serve({}, { isEUCountry: true });
      expect(response.headers.get("x-insightflare-sdk")).not.toContain(
        "visitor",
      );
      expect(script).not.toContain("localStorage");
    });

    it("applies the same site privacy decision to every opt-in pathless fragment independently of 404", async () => {
      const trackerFeatures: TrackerFeatureSettings = {
        ...DEFAULT_TRACKER_FEATURE_SETTINGS,
        fileDownloads: true,
        webMcp: {
          toolKeys: ["search_docs"],
          recordErrors: false,
          maxConcurrent: 2,
          maxPerMinute: 3,
        },
        elementClick: { markers: [{ key: "plan_cta" }] },
        elementImpression: {
          markers: [{ key: "pricing" }],
          threshold: 50,
          minVisibleMs: 1000,
          maxObserved: 10,
        },
        formInteraction: { rules: [{ key: "signup" }] },
        clipboard: { rules: [{ key: "snippet" }] },
      };
      const optional = [
        "fileDownloads",
        "webMcp",
        "elementClick",
        "elementImpression",
        "formInteraction",
        "clipboard",
      ];
      for (const pathless of [true, false]) {
        const { response, script } = await serve(
          pathless
            ? { trackerFeatures }
            : {
                trackerFeatures: {
                  ...trackerFeatures,
                  notFound: { configuredPaths: ["/404"] },
                },
                pathBlacklist: ["/private"],
              },
        );
        expect(response.status).toBe(200);
        const config = configOf(script);
        const sdk = response.headers.get("x-insightflare-sdk");
        for (const key of optional) {
          expect(sdk?.includes(key)).toBe(pathless);
          expect(Object.hasOwn(config, key)).toBe(pathless);
        }
        expect(config.notFound).toEqual(pathless ? undefined : ["/404"]);
        expect(config).not.toHaveProperty("pathless404");
      }
    });

    it("renews only through the existing script route, without stale caches", async () => {
      const initial = await serve({}, { ip: "203.0.113.10" });
      const config = configOf(initial.script);
      expect(config.policy).toMatch(/^[0-9a-f]{32}$/);
      expect(initial.response.headers.has("x-insightflare-collect-token")).toBe(
        false,
      );

      const cache = cacheStorageWith({
        match: vi.fn().mockResolvedValue(new Response("stale")),
        put: vi.fn(),
      });
      vi.stubGlobal("caches", cache);
      const renewUrl =
        "https://example.com/script.js?siteId=site-1&if_refresh=1";
      const env = makeEnv({ TRACKER_SDK: "v7", MAIN_SECRET: "main-secret" });
      const renewed = await handleTrackerScriptRequest(
        makeRequest({ url: renewUrl, ip: "203.0.113.11" }),
        env,
      );
      expect(readDirect).toHaveBeenCalledWith(env, "site-1");
      expect(cache.open).not.toHaveBeenCalled();
      expect(renewed.headers.get("cache-control")).toBe("private, no-store");
      expect(renewed.headers.get("access-control-expose-headers")).toMatch(
        /X-InsightFlare-Collect-Token/,
      );
      expect(renewed.headers.get("x-insightflare-tracker-policy")).toBe(
        config.policy,
      );
      const renewedToken = renewed.headers.get("x-insightflare-collect-token");
      expect(renewedToken).toMatch(/^eyJ/);
      expect(renewedToken).not.toBe(config.token);
      expect(configOf(await renewed.text()).token).toBe(renewedToken);

      readDirect.mockResolvedValueOnce(
        makeSettings({ trackQueryParams: false }),
      );
      const changed = await handleTrackerScriptRequest(
        makeRequest({ url: renewUrl }),
        env,
      );
      expect(changed.headers.get("x-insightflare-tracker-policy")).not.toBe(
        config.policy,
      );
    });

    it("serves v7 even with obsolete rollout settings", async () => {
      const url = "https://example.com/script.js?siteId=site-1&if_refresh=1";
      for (const rollout of [
        {},
        { TRACKER_SDK: "v6" },
        { TRACKER_SDK: "v7", INGEST_ENGINE: "v1" },
        { TRACKER_SDK: "v7", INGEST_ENGINE_V2_SITES: "other" },
      ] as const) {
        const response = await handleTrackerScriptRequest(
          makeRequest({ url }),
          makeEnv({ MAIN_SECRET: "main-secret", ...rollout }),
        );
        expect(response.headers.get("x-insightflare-sdk")).toMatch(/^7;/);
        expect(response.headers.has("x-insightflare-collect-token")).toBe(true);
      }
      expect(readDirect).toHaveBeenCalledTimes(4);
    });

    it("keys the cache by build and feature selection", async () => {
      const cache = {
        match: vi.fn().mockResolvedValue(null),
        put: vi.fn().mockResolvedValue(undefined),
      };
      vi.stubGlobal("caches", cacheStorageWith(cache));
      await serve();
      await serve({
        trackerFeatures: {
          visitor: true,
          hints: false,
          pageview: true,
          spa: true,
          lifecycle: true,
          click: true,
          form: true,
          debug: true,
          deferred: false,
          queue: false,
        },
      });
      const [first, second] = cache.match.mock.calls.map(
        ([request]) => (request as Request).url,
      );
      expect(first).toContain(encodeURIComponent("sdk-v7-"));
      expect(first).not.toBe(second);
    });
  });
});
