import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  hasRequestFlag,
  REQUEST_ANALYTICS_FLAGS,
} from "@/lib/edge/analytics-engine/request-schema";
import {
  applyTrackingStrength,
  handleCollectOptionsRequest,
  handleCollectRequest,
} from "@/lib/edge/collector/collect";
import type * as SiteSettingsStoreModule from "@/lib/edge/sites/settings-store";
import type { TrackerClientPayload } from "@/lib/edge/types";
import { BODY_SIZE_LIMITS } from "@/lib/form-helpers";
import type * as SiteSettingsModule from "@/lib/site-settings";
import type { SiteSettingsJsonValue } from "@/lib/site-settings";
// Holds what KV may contain; the real reader brings it up to date.
const readSiteTrackingConfigMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/edge/sites/settings-store", async () => {
  const actual = await vi.importActual<typeof SiteSettingsStoreModule>(
    "@/lib/edge/sites/settings-store",
  );
  const { normalizeSiteTrackingConfig } = await vi.importActual<
    typeof SiteSettingsModule
  >("@/lib/site-settings");
  return {
    ...actual,
    readSiteTrackingConfig: async (...args: unknown[]) => {
      const stored: unknown = await readSiteTrackingConfigMock(...args);
      return stored && normalizeSiteTrackingConfig(stored);
    },
  };
});
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const baseSettings = {
  siteId: "site-1",
  siteDomain: "example.com",
  allowedHostnames: [],
  trackingStrength: "smart",
  trackQueryParams: true,
  trackHash: true,
  domainWhitelist: [],
  pathBlacklist: [],
  respectPrivacySignals: false,
};
const env = {
  INGEST_DO: {
    idFromName: vi.fn(),
    get: vi.fn(),
  },
  REQUEST_ANALYTICS: {
    writeDataPoint: vi.fn(),
  },
  SITE_SETTINGS_KV: {},
  MAIN_SECRET: "main-secret",
};
const ctx = {
  waitUntil: vi.fn(),
};
async function makePayload(overrides: Record<string, unknown> = {}) {
  const siteId = String(overrides.siteId ?? "site-1");
  return {
    siteId,
    kind: "pageview",
    visitId: "visit-1",
    previousVisitId: "previous-visit-1",
    eventId: "event-1",
    pathname: "/pricing?plan=pro#hero",
    hostname: "Example.COM.",
    timestamp: 1_800_000_000_000,
    ...overrides,
  };
}
function makeRuntimeRequest(input: {
  url?: string;
  origin?: string;
  body?: unknown;
  method?: string;
  headers?: HeadersInit;
  cf?: unknown;
}) {
  const headers = new Headers(input.headers);
  if (!headers.has("cf-connecting-ip")) {
    headers.set("cf-connecting-ip", "203.0.113.10");
  }
  if (input.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  const request = new Request(input.url ?? "https://collector.test/collect", {
    method: input.method ?? "POST",
    headers,
    body:
      input.body === undefined
        ? undefined
        : typeof input.body === "string"
          ? input.body
          : JSON.stringify(input.body),
  });

  if (input.origin) {
    const getHeader = request.headers.get.bind(request.headers);
    vi.spyOn(request.headers, "get").mockImplementation((name) =>
      name.toLowerCase() === "origin" ? input.origin! : getHeader(name),
    );
  }

  if (input.cf !== undefined) {
    Object.defineProperty(request, "cf", {
      value: input.cf,
      configurable: true,
    });
  }

  return request;
}
type BlockingCollectorCase = {
  name: string;
  rules: Record<string, string[]>;
  payload: Record<string, unknown>;
  headers?: Record<string, string>;
  cf?: Record<string, unknown>;
};
/** Collect, then wait for the delivery left running behind the response. */
async function collectNow(body: unknown, logger?: object) {
  const request = makeRuntimeRequest({ origin: "https://example.com", body });
  const pending = handleCollectRequest(
    request,
    env as never,
    ctx as never,
    new URL(request.url),
    logger &&
      ({
        measure: (_name: string, action: () => unknown) => action(),
        track: (work: unknown) => work,
        ...logger,
      } as never),
  ).then(async (response) => {
    await ctx.waitUntil.mock.calls[0]?.[0];
    return response;
  });
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(10_000);
  return pending;
}
async function readForwardedEnvelope() {
  const waitUntilPromise = ctx.waitUntil.mock.calls.at(-1)?.[0];
  await waitUntilPromise;
  const stub = env.INGEST_DO.get.mock.results.at(-1)?.value;
  const fetchInit = stub.fetch.mock.calls[0]?.[1] as RequestInit;
  return JSON.parse(String(fetchInit.body)) as Record<string, unknown>;
}
describe("applyTrackingStrength", () => {
  const payload = {
    siteId: "site-1",
    visitId: "visit-1",
    visitorId: "client-visitor",
    kind: "pageview",
  } as TrackerClientPayload;

  it("keeps the client visitor ID for strong tracking, including EU visitors", () => {
    expect(applyTrackingStrength(payload, "strong", true).visitorId).toBe(
      "client-visitor",
    );
    expect(applyTrackingStrength(payload, "strong", false).visitorId).toBe(
      "client-visitor",
    );
  });

  it("drops the client visitor ID only for EU visitors under smart tracking", () => {
    expect(applyTrackingStrength(payload, "smart", true).visitorId).toBe("");
    expect(applyTrackingStrength(payload, "smart", false).visitorId).toBe(
      "client-visitor",
    );
  });

  it("always drops the client visitor ID for weak tracking", () => {
    expect(applyTrackingStrength(payload, "weak", true).visitorId).toBe("");
    expect(applyTrackingStrength(payload, "weak", false).visitorId).toBe("");
  });
});

describe("collect route", () => {
  beforeEach(() => {
    vi.useRealTimers();
    readSiteTrackingConfigMock.mockReset();
    env.REQUEST_ANALYTICS.writeDataPoint.mockReset();
    env.INGEST_DO.idFromName.mockReset();
    env.INGEST_DO.get.mockReset();
    env.INGEST_DO.idFromName.mockReturnValue("do-id");
    env.INGEST_DO.get.mockReturnValue({
      fetch: vi.fn().mockResolvedValue(new Response("queued", { status: 202 })),
    });
    ctx.waitUntil.mockReset();
    readSiteTrackingConfigMock.mockResolvedValue(baseSettings);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("answers CORS preflight with the parsed origin", async () => {
    const request = new Request("https://collector.test/collect", {
      method: "OPTIONS",
    });
    vi.spyOn(request.headers, "get").mockImplementation((name) =>
      name.toLowerCase() === "origin" ? "https://Example.com/path" : null,
    );

    const response = await handleCollectOptionsRequest(request);

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://example.com",
    );
    expect(response.headers.get("access-control-allow-credentials")).toBe(
      "true",
    );
    expect(response.headers.get("access-control-allow-methods")).toBe(
      "GET, POST, PATCH, OPTIONS",
    );
    expect(response.headers.get("vary")).toBe("Origin");
  });

  it("omits allow-origin when the request origin is invalid", async () => {
    const request = new Request("https://collector.test/collect", {
      method: "OPTIONS",
    });
    vi.spyOn(request.headers, "get").mockImplementation((name) =>
      name.toLowerCase() === "origin" ? "not a url" : null,
    );

    const response = await handleCollectOptionsRequest(request);

    expect(response.status).toBe(204);
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
    expect(response.headers.get("vary")).toBe("Origin");
  });

  it("answers CORS preflight without allow-origin when no origin is present", async () => {
    const request = new Request("https://collector.test/collect", {
      method: "OPTIONS",
    });

    const response = await handleCollectOptionsRequest(request);

    expect(response.status).toBe(204);
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
    expect(response.headers.has("access-control-allow-credentials")).toBe(
      false,
    );
    expect(response.headers.get("vary")).toBe("Origin");
  });

  it("returns a JSON error for invalid JSON without reading settings", async () => {
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: "{",
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "Invalid JSON payload",
    });
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(readSiteTrackingConfigMock).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it("rejects custom event payloads with invalid eventData before forwarding", async () => {
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload({
        kind: "custom_event",
        eventName: "Signup",
        eventData: ["not", "an", "object"],
      }),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "eventData must be a JSON object",
    });
    expect(response.status).toBe(422);
    expect(readSiteTrackingConfigMock).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it("returns a controlled validation error when custom event payloads omit eventData", async () => {
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload({
        kind: "custom_event",
        eventName: "Signup",
      }),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "eventData is required",
    });
    expect(response.status).toBe(422);
    expect(readSiteTrackingConfigMock).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it("rejects custom event payloads when eventData cannot be JSON serialized", async () => {
    const body = JSON.stringify(
      await makePayload({
        kind: "custom_event",
        eventName: "Signup",
        eventData: { explode: true },
      }),
    );
    const stringify = JSON.stringify;
    const stringifySpy = vi
      .spyOn(JSON, "stringify")
      .mockImplementation((value, replacer, space) => {
        if (
          value &&
          typeof value === "object" &&
          "explode" in value &&
          value.explode === true
        ) {
          throw new TypeError("cannot serialize");
        }
        return stringify(value, replacer, space);
      });
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body,
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "eventData must be JSON serializable",
    });
    expect(response.status).toBe(422);
    expect(readSiteTrackingConfigMock).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();

    stringifySpy.mockRestore();
  });

  it("does not forward browser events for server-only projects", async () => {
    readSiteTrackingConfigMock.mockResolvedValue({
      ...baseSettings,
      siteDomain: "",
      allowedHostnames: [],
    });
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload(),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(env.INGEST_DO.idFromName).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(env.REQUEST_ANALYTICS.writeDataPoint).not.toHaveBeenCalled();
  });

  it("blocks bot traffic by default and records a bot disposition", async () => {
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload(),
      headers: {
        "user-agent": "Googlebot/2.1",
      },
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(env.REQUEST_ANALYTICS.writeDataPoint).toHaveBeenCalledTimes(1);
    const dataPoint = env.REQUEST_ANALYTICS.writeDataPoint.mock.calls[0]?.[0];
    expect(dataPoint).toMatchObject({
      indexes: ["site-1"],
    });
    expect(dataPoint?.blobs).toEqual(
      expect.arrayContaining([
        "pageview",
        "bot",
        expect.stringContaining("ua_isbot"),
        "Googlebot/2.1",
      ]),
    );
    expect(
      hasRequestFlag(
        dataPoint?.doubles?.[18],
        REQUEST_ANALYTICS_FLAGS.dispositionBlocked,
      ),
    ).toBe(true);
    expect(readSiteTrackingConfigMock).toHaveBeenCalledWith(env, "site-1");
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it("forwards bot traffic when bot protection is disabled and keeps its category", async () => {
    readSiteTrackingConfigMock.mockResolvedValue({
      ...baseSettings,
      botProtectionEnabled: false,
    });
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload(),
      headers: {
        "user-agent": "Googlebot/2.1",
      },
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(env.INGEST_DO.idFromName).toHaveBeenCalledWith("site-1");
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    const dataPoint = env.REQUEST_ANALYTICS.writeDataPoint.mock.calls[0]?.[0];
    expect(dataPoint?.blobs?.[1]).toBe("bot");
    expect(dataPoint?.blobs?.[3]).toBe("");
    expect(
      hasRequestFlag(
        dataPoint?.doubles?.[18],
        REQUEST_ANALYTICS_FLAGS.dispositionBlocked,
      ),
    ).toBe(false);
  });

  it("blocks suspected hosting traffic only when hosting proxy blocking is enabled", async () => {
    readSiteTrackingConfigMock.mockResolvedValue({
      ...baseSettings,
      hostingProxyBlockingEnabled: true,
    });
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload(),
      headers: {
        "user-agent": CHROME_UA,
      },
      cf: { asn: 13335 },
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(env.INGEST_DO.idFromName).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    const dataPoint = env.REQUEST_ANALYTICS.writeDataPoint.mock.calls[0]?.[0];
    expect(dataPoint?.blobs?.[1]).toBe("suspected_bot");
    expect(dataPoint?.blobs?.[3]).toBe("");
    expect(
      hasRequestFlag(
        dataPoint?.doubles?.[18],
        REQUEST_ANALYTICS_FLAGS.dispositionBlocked,
      ),
    ).toBe(true);
  });

  it("forwards suspected hosting traffic with the original category when hosting proxy blocking is disabled", async () => {
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload(),
      headers: {
        "user-agent": CHROME_UA,
      },
      cf: { asn: 13335 },
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(env.INGEST_DO.idFromName).toHaveBeenCalledWith("site-1");
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    const dataPoint = env.REQUEST_ANALYTICS.writeDataPoint.mock.calls[0]?.[0];
    expect(dataPoint?.blobs?.[1]).toBe("suspected_bot");
    expect(dataPoint?.blobs?.[3]).toBe("");
    expect(
      hasRequestFlag(
        dataPoint?.doubles?.[18],
        REQUEST_ANALYTICS_FLAGS.dispositionBlocked,
      ),
    ).toBe(false);
  });

  it("drops empty, malformed, and unsupported payloads with no forwarding", async () => {
    const scenarios: unknown[] = [
      undefined,
      null,
      [],
      await makePayload({ kind: "screenview" }),
    ];

    for (const body of scenarios) {
      const request = makeRuntimeRequest({
        origin: "https://example.com",
        body,
      });

      const response = await handleCollectRequest(
        request,
        env as never,
        ctx as never,
        new URL(request.url),
      );

      expect(response.status).toBe(204);
      expect(ctx.waitUntil).not.toHaveBeenCalled();
      ctx.waitUntil.mockClear();
      readSiteTrackingConfigMock.mockClear();
    }
  });

  it("drops payloads of unknown sites with an empty 204", async () => {
    readSiteTrackingConfigMock.mockResolvedValue(null);
    const response = await collectNow(await makePayload());

    expect(response.status).toBe(204);
    expect(readSiteTrackingConfigMock).toHaveBeenCalledTimes(1);
    expect(env.INGEST_DO.idFromName).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  describe("when a part of the platform fails", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    const ingestFetch = (...results: (Error | Response)[]) => {
      const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
        const result = results.length > 1 ? results.shift()! : results[0]!;
        if (result instanceof Error) throw result;
        return result;
      });
      env.INGEST_DO.get.mockImplementation(() => ({ fetch }));
      return fetch;
    };
    const queued = () => new Response("ok", { status: 202 });

    it("stores the visit if the settings can be read a moment later", async () => {
      const fetch = ingestFetch(queued());
      readSiteTrackingConfigMock.mockRejectedValueOnce(new Error("KV"));
      const response = await collectNow(await makePayload());

      expect(response.status).toBe(204);
      expect(readSiteTrackingConfigMock).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("answers 503 if the settings stay unreadable", async () => {
      readSiteTrackingConfigMock.mockRejectedValue(new Error("KV"));
      const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
      const response = await collectNow(await makePayload(), logger);

      expect(response.status).toBe(503);
      expect(response.headers.get("access-control-allow-origin")).toBe(
        "https://example.com",
      );
      expect(readSiteTrackingConfigMock).toHaveBeenCalledTimes(3);
      expect(env.INGEST_DO.get).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        "collect.settings_read_failed",
        expect.objectContaining({ errorMessage: "KV" }),
      );
    });

    it("repeats a failed delivery on a new stub with the same event ID", async () => {
      const fetch = ingestFetch(
        new Error("Network connection lost."),
        queued(),
      );
      const response = await collectNow(
        await makePayload({
          kind: "custom_event",
          eventId: undefined,
          eventName: "signup",
          eventData: { plan: "pro" },
        }),
      );

      expect(response.status).toBe(204);
      expect(env.INGEST_DO.get).toHaveBeenCalledTimes(2);
      const bodies = fetch.mock.calls.map(([, init]) => String(init.body));
      expect(bodies[1]).toBe(bodies[0]);
      expect(
        (JSON.parse(bodies[0]!) as { client: TrackerClientPayload }).client
          .eventId,
      ).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("does not repeat a user report, which has no order", async () => {
      const fetch = ingestFetch(
        new Error("Network connection lost."),
        queued(),
      );
      await collectNow(
        await makePayload({ kind: "identify", userId: "user-1" }),
      );
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["always fails", new Error("Network connection lost."), 3, "error"],
      [
        "is overloaded",
        Object.assign(new Error("overloaded"), { overloaded: true }),
        1,
        "error",
      ],
      ["refuses", new Response(null, { status: 503 }), 1, "error"],
      ["is deleted", new Response(null, { status: 410 }), 1, "warn"],
    ] as const)(
      "reports a lost visit if the Durable Object %s",
      async (_case, result, attempts, level) => {
        const fetch = ingestFetch(result);
        const logger = {
          error: vi.fn(),
          warn: vi.fn(),
          info: vi.fn(),
        };
        const response = await collectNow(await makePayload(), logger);

        expect(response.status).toBe(204);
        expect(fetch).toHaveBeenCalledTimes(attempts);
        expect(logger.error.mock.calls.length + logger.warn.mock.calls.length)
          // Nothing else is reported.
          .toBe(1);
        expect(logger[level]).toHaveBeenCalledWith(
          "collect.downstream_unavailable",
          expect.anything(),
        );
      },
    );
  });

  it("enforces domain whitelist privacy settings before forwarding", async () => {
    readSiteTrackingConfigMock.mockResolvedValue({
      ...baseSettings,
      domainWhitelist: ["allowed.example"],
      allowedHostnames: ["allowed.example"],
    });
    const request = makeRuntimeRequest({
      origin: "https://blocked.example",
      body: await makePayload(),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://blocked.example",
    );
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it("rejects opaque file origins when a hostname whitelist is configured", async () => {
    readSiteTrackingConfigMock.mockResolvedValue({
      ...baseSettings,
      domainWhitelist: ["allowed.example"],
      allowedHostnames: ["allowed.example"],
    });
    const request = makeRuntimeRequest({
      origin: "file:///Users/example/page.html",
      body: await makePayload(),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("null");
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it("forwards when a whitelisted origin hostname matches case-insensitively", async () => {
    readSiteTrackingConfigMock.mockResolvedValue({
      ...baseSettings,
      domainWhitelist: ["allowed.example"],
      allowedHostnames: [" Allowed.Example "],
    });
    const request = makeRuntimeRequest({
      origin: "https://Allowed.Example.",
      body: await makePayload(),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://allowed.example.",
    );
    expect(env.INGEST_DO.idFromName).toHaveBeenCalledWith("site-1");
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
  });

  it("enforces path blacklist settings after normalizing payload paths", async () => {
    readSiteTrackingConfigMock.mockResolvedValue({
      ...baseSettings,
      pathBlacklist: ["/private"],
    });
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload({
        pathname: "https://example.com/private/account?tab=billing",
      }),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "domains",
      rules: { domains: ["blocked.example"] },
      payload: { hostname: "blocked.example" },
    },
    {
      name: "paths",
      rules: { paths: ["/private/*"] },
      payload: { pathname: "/private/account" },
    },
    {
      name: "query parameters",
      rules: { queryParameters: ["utm_*"] },
      payload: { query: "?utm_source=campaign" },
    },
    {
      name: "referrers",
      rules: { referrers: ["ads.example"] },
      payload: { referrerUrl: "https://ads.example/landing" },
      headers: { referer: "https://ads.example/landing" },
    },
    {
      name: "user agents",
      rules: { userAgents: ["*crawler*"] },
      payload: {},
      headers: { "user-agent": "ExampleCrawler/1.0" },
    },
    {
      name: "IP ranges",
      rules: { ips: ["203.0.113.0/24"] },
      payload: {},
    },
    {
      name: "ASNs",
      rules: { asns: ["4837"] },
      payload: {},
      cf: { asn: 4837 },
    },
    {
      name: "countries",
      rules: { countries: ["CN"] },
      payload: {},
      cf: { country: "CN" },
    },
    {
      name: "regions",
      rules: { regions: ["CN-SD"] },
      payload: {},
      cf: { country: "CN", regionCode: "SD" },
    },
  ] satisfies BlockingCollectorCase[])(
    "applies v2 $name rules to collector request context",
    async (item) => {
      readSiteTrackingConfigMock.mockResolvedValue({
        ...baseSettings,
        blockingRules: [
          {
            version: 2,
            data: item.rules as unknown as Record<
              string,
              SiteSettingsJsonValue
            >,
          },
        ],
      });
      const request = makeRuntimeRequest({
        origin: "https://example.com",
        headers: item.headers as unknown as HeadersInit,
        cf: item.cf,
        body: await makePayload(item.payload),
      });

      const response = await handleCollectRequest(
        request,
        env as never,
        ctx as never,
        new URL(request.url),
      );

      expect(response.status).toBe(204);
      expect(ctx.waitUntil).not.toHaveBeenCalled();
      expect(env.INGEST_DO.idFromName).not.toHaveBeenCalled();
      expect(env.REQUEST_ANALYTICS.writeDataPoint).toHaveBeenCalledTimes(1);
      expect(
        env.REQUEST_ANALYTICS.writeDataPoint.mock.calls[0]?.[0]?.blobs,
      ).toEqual(expect.arrayContaining(["custom_block"]));
    },
  );

  it("records all matching custom-block fields once without storing rule details", async () => {
    readSiteTrackingConfigMock.mockResolvedValue({
      ...baseSettings,
      blockingRules: [
        {
          version: 2,
          data: {
            domains: ["blocked.example"],
            paths: ["/private/*"],
            queryParameters: ["utm_source"],
          },
        },
      ],
    });
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload({
        hostname: "blocked.example",
        pathname: "/private/account",
        query: "?utm_source=campaign",
      }),
      headers: { "user-agent": "Googlebot/2.1" },
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(env.REQUEST_ANALYTICS.writeDataPoint).toHaveBeenCalledTimes(1);
    expect(env.INGEST_DO.idFromName).not.toHaveBeenCalled();
    const dataPoint = env.REQUEST_ANALYTICS.writeDataPoint.mock.calls[0]?.[0];
    expect(dataPoint?.blobs?.[2]).toBe(
      "custom_block,blocked_domains,blocked_paths,blocked_query_parameters",
    );
    expect(dataPoint?.blobs?.[2]).not.toContain("ua_isbot");
    expect(dataPoint?.blobs?.[3]).toBe("");
    expect(
      hasRequestFlag(
        dataPoint?.doubles?.[18],
        REQUEST_ANALYTICS_FLAGS.dispositionBlocked,
      ),
    ).toBe(true);
    expect(JSON.stringify(dataPoint?.blobs?.[19])).not.toContain(
      "blocked.example",
    );
    expect(JSON.stringify(dataPoint?.blobs?.[19])).not.toContain("version");
  });

  it("allows a later negative v2 rule to override a blocking IP range", async () => {
    readSiteTrackingConfigMock.mockResolvedValue({
      ...baseSettings,
      blockingRules: [
        {
          version: 2,
          data: { ips: ["203.0.113.0/24", "-203.0.113.10"] },
        },
      ],
    });
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload(),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(env.INGEST_DO.idFromName).toHaveBeenCalledWith("site-1");
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
  });

  it("preserves header-first and payload referrer blocking for old scripts across same-site, external, raw, and normalized values", async () => {
    readSiteTrackingConfigMock.mockResolvedValue({
      ...baseSettings,
      blockingRules: [
        {
          version: 2,
          data: {
            referrers: ["ads.example", "example.com"],
          },
        },
      ],
    });

    const blockedCases: Array<{
      readonly label: string;
      readonly headers?: Record<string, string>;
      readonly payload?: Record<string, unknown>;
    }> = [
      {
        label: "old-script transport Referer external raw (no referrerUrl)",
        headers: { referer: "https://ads.example/landing" },
      },
      {
        label: "old-script transport Referer external normalized",
        headers: { referer: "https://ADS.EXAMPLE./landing" },
      },
      {
        label: "old-script transport Referer external raw hostname",
        headers: { referer: "ADS.EXAMPLE." },
      },
      {
        label: "old-script transport Referer same-site raw",
        headers: { referer: "https://example.com/pricing" },
      },
      {
        label: "old-script transport Referer same-site normalized",
        headers: { referer: "https://EXAMPLE.COM./pricing" },
      },
      {
        label: "header-first precedence over non-blocked payload referrerUrl",
        headers: { referer: "https://ads.example/transport" },
        payload: { referrerUrl: "https://partner.example/ok" },
      },
      {
        label: "payload referrerUrl external raw when transport header absent",
        payload: { referrerUrl: "https://ads.example/landing" },
      },
      {
        label:
          "payload referrerUrl external normalized when transport header absent",
        payload: { referrerUrl: "https://ADS.EXAMPLE./landing" },
      },
      {
        label:
          "payload referrerUrl external raw hostname when transport header absent",
        payload: { referrerUrl: "ADS.EXAMPLE." },
      },
      {
        label: "payload referrerUrl same-site raw when transport header absent",
        payload: { referrerUrl: "https://example.com/previous" },
      },
      {
        label:
          "payload referrerUrl same-site normalized when transport header absent",
        payload: { referrerUrl: "https://EXAMPLE.COM./previous" },
      },
    ];

    for (const testCase of blockedCases) {
      env.INGEST_DO.idFromName.mockClear();
      ctx.waitUntil.mockClear();
      env.REQUEST_ANALYTICS.writeDataPoint.mockClear();

      const request = makeRuntimeRequest({
        origin: "https://example.com",
        headers: {
          "user-agent": CHROME_UA,
          ...testCase.headers,
        },
        body: await makePayload({
          hostname: "example.com",
          ...testCase.payload,
        }),
      });
      const response = await handleCollectRequest(
        request,
        env as never,
        ctx as never,
        new URL(request.url),
      );

      expect(response.status, testCase.label).toBe(204);
      expect(env.INGEST_DO.idFromName, testCase.label).not.toHaveBeenCalled();
      expect(ctx.waitUntil, testCase.label).not.toHaveBeenCalled();
      expect(
        env.REQUEST_ANALYTICS.writeDataPoint.mock.calls[0]?.[0]?.blobs?.[2],
        testCase.label,
      ).toBe("custom_block,blocked_referrers");
    }

    // Non-matching external referrer continues to forward normally.
    env.INGEST_DO.idFromName.mockClear();
    ctx.waitUntil.mockClear();
    const allowedRequest = makeRuntimeRequest({
      origin: "https://example.com",
      headers: {
        "user-agent": CHROME_UA,
        referer: "https://partner.example/ok",
      },
      body: await makePayload({
        hostname: "example.com",
        referrerUrl: "https://partner.example/ok",
      }),
    });
    const allowedResponse = await handleCollectRequest(
      allowedRequest,
      env as never,
      ctx as never,
      new URL(allowedRequest.url),
    );
    expect(allowedResponse.status).toBe(204);
    expect(env.INGEST_DO.idFromName).toHaveBeenCalledWith("site-1");
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
  });

  it("forwards Cloudflare bot score 0, 30, and null while diverting computed low scores 1 and 29", async () => {
    for (const score of [0, 30, null, undefined]) {
      const doFetch = vi
        .fn()
        .mockResolvedValue(new Response(null, { status: 202 }));
      env.INGEST_DO.get.mockReturnValue({ fetch: doFetch });
      env.INGEST_DO.idFromName.mockClear();
      ctx.waitUntil.mockClear();
      env.REQUEST_ANALYTICS.writeDataPoint.mockClear();

      const request = makeRuntimeRequest({
        origin: "https://example.com",
        headers: { "user-agent": CHROME_UA },
        cf: score === undefined ? {} : { botManagement: { score } },
        body: await makePayload(),
      });

      const response = await handleCollectRequest(
        request,
        env as never,
        ctx as never,
        new URL(request.url),
      );

      expect(response.status).toBe(204);
      expect(doFetch).toHaveBeenCalledTimes(1);
      expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
      expect(
        env.REQUEST_ANALYTICS.writeDataPoint.mock.calls[0]?.[0]?.blobs?.[2],
      ).not.toContain("cf_bot_score_low");
    }

    for (const lowScore of [1, 29]) {
      const doFetch = vi
        .fn()
        .mockResolvedValue(new Response(null, { status: 202 }));
      env.INGEST_DO.get.mockReturnValue({ fetch: doFetch });
      env.INGEST_DO.idFromName.mockClear();
      ctx.waitUntil.mockClear();
      env.REQUEST_ANALYTICS.writeDataPoint.mockClear();

      const request = makeRuntimeRequest({
        origin: "https://example.com",
        headers: { "user-agent": CHROME_UA },
        cf: { botManagement: { score: lowScore } },
        body: await makePayload(),
      });

      const response = await handleCollectRequest(
        request,
        env as never,
        ctx as never,
        new URL(request.url),
      );

      expect(response.status).toBe(204);
      expect(doFetch).not.toHaveBeenCalled();
      expect(ctx.waitUntil).not.toHaveBeenCalled();
      expect(
        env.REQUEST_ANALYTICS.writeDataPoint.mock.calls[0]?.[0]?.blobs?.[2],
      ).toContain("cf_bot_score_low");
    }
  });

  it("canonicalizes trailing-dot Origin and payload hostname while enforcing legacy v1 domainWhitelist", async () => {
    readSiteTrackingConfigMock.mockResolvedValue({
      ...baseSettings,
      domainWhitelist: ["example.com"],
    });

    const allowedRequest = makeRuntimeRequest({
      origin: "https://Example.COM.",
      headers: { "user-agent": CHROME_UA },
      body: await makePayload({ hostname: "Example.COM." }),
    });
    const allowedResponse = await handleCollectRequest(
      allowedRequest,
      env as never,
      ctx as never,
      new URL(allowedRequest.url),
    );
    expect(allowedResponse.status).toBe(204);
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    expect(
      env.REQUEST_ANALYTICS.writeDataPoint.mock.calls[0]?.[0]?.blobs?.[2],
    ).not.toContain("origin_hostname_mismatch");

    ctx.waitUntil.mockClear();
    env.INGEST_DO.idFromName.mockClear();
    const spoofedOriginRequest = makeRuntimeRequest({
      origin: "https://evil.example.",
      headers: { "user-agent": CHROME_UA },
      body: await makePayload({ hostname: "example.com" }),
    });
    const spoofedOriginResponse = await handleCollectRequest(
      spoofedOriginRequest,
      env as never,
      ctx as never,
      new URL(spoofedOriginRequest.url),
    );
    expect(spoofedOriginResponse.status).toBe(204);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(env.INGEST_DO.idFromName).not.toHaveBeenCalled();
  });

  it("forwards normalized pageview payloads to the ingest Durable Object", async () => {
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload({
        siteId: "  site-1  ",
        pathname: "pricing//plans?from=nav#hero",
        hostname: "Example.COM.",
        uaClientHints: {
          brands: [
            { brand: "Chromium", version: "125" },
            { brand: "", version: "ignored" },
          ],
          fullVersionList: "invalid",
          mobile: false,
          platform: " Windows ",
          formFactors: ["Desktop", ""],
          ignored: "field",
        },
      }),
      cf: {
        country: "US",
      },
      headers: {
        "user-agent": CHROME_UA,
      },
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(env.INGEST_DO.idFromName).toHaveBeenCalledWith("site-1");
    const stub = env.INGEST_DO.get.mock.results[0]?.value;
    expect(stub.fetch).toHaveBeenCalledWith("https://ingest.internal/ingest", {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: expect.any(String),
    });
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);

    const envelope = await readForwardedEnvelope();
    expect(envelope.client).toMatchObject({
      siteId: "site-1",
      kind: "pageview",
      visitId: "visit-1",
      pathname: "/pricing/plans",
      hostname: "example.com",
      uaClientHints: {
        brands: [{ brand: "Chromium", version: "125" }],
        mobile: false,
        platform: "Windows",
        formFactors: ["Desktop"],
      },
    });
    expect(envelope.request).toMatchObject({
      method: "POST",
      url: "https://collector.test/collect",
      cf: {
        country: "US",
      },
    });
    expect(envelope.trace).toMatchObject({
      source: "collect",
      id: expect.any(String),
      acceptedAt: expect.any(Number),
    });
    const dataPoint = env.REQUEST_ANALYTICS.writeDataPoint.mock.calls[0]?.[0];
    expect(dataPoint?.blobs?.[1]).toBe("normal");
    expect(dataPoint?.blobs?.[3]).toBe("");
    expect(
      hasRequestFlag(
        dataPoint?.doubles?.[18],
        REQUEST_ANALYTICS_FLAGS.dispositionBlocked,
      ),
    ).toBe(false);
  });

  it("removes literal tab and Unicode whitespace before ingest forwarding", async () => {
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload({
        pathname: "pricing\t/plan\u00a0\u3000",
      }),
      headers: { "user-agent": CHROME_UA },
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    const envelope = await readForwardedEnvelope();
    expect(envelope.client).toMatchObject({ pathname: "/pricing/plan" });
  });

  it("normalizes query-only pageview paths to root while ignoring empty blacklist entries", async () => {
    readSiteTrackingConfigMock.mockResolvedValue({
      ...baseSettings,
      pathBlacklist: ["", "/private"],
    });
    const request = makeRuntimeRequest({
      body: await makePayload({
        pathname: "?utm_source=newsletter",
      }),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
    const envelope = await readForwardedEnvelope();
    expect(envelope.client).toMatchObject({
      siteId: "site-1",
      kind: "pageview",
      pathname: "/",
    });
  });

  it("falls back to the query siteId and removes empty UA hints when forwarding", async () => {
    const request = makeRuntimeRequest({
      url: "https://collector.test/collect?siteId=query-site",
      origin: "https://example.com",
      body: await makePayload({
        siteId: "",
        kind: "identify",
        pathname: "not-needed",
        hostname: "not-needed",
        userId: "user-1",
        uaClientHints: {
          brands: [{ brand: "", version: "ignored" }],
          mobile: "no",
        },
      }),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(readSiteTrackingConfigMock).toHaveBeenCalledWith(env, "query-site");
    expect(env.INGEST_DO.idFromName).toHaveBeenCalledWith("query-site");
    const envelope = await readForwardedEnvelope();
    expect(envelope.client).toMatchObject({
      siteId: "query-site",
      kind: "identify",
      visitId: "visit-1",
    });
    expect(envelope.client).not.toHaveProperty("uaClientHints");
  });

  it("uses the default siteId when the payload and query omit one", async () => {
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload({
        siteId: "",
        kind: "leave",
        pathname: "",
      }),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(readSiteTrackingConfigMock).toHaveBeenCalledWith(env, "default");
    expect(env.INGEST_DO.idFromName).toHaveBeenCalledWith("default");
    const envelope = await readForwardedEnvelope();
    expect(envelope.client).toMatchObject({
      siteId: "default",
      kind: "leave",
      visitId: "visit-1",
    });
    expect(envelope.client).toHaveProperty("pathname", "");
  });

  it("rejects whitespace-only siteIds before reading settings", async () => {
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload({
        siteId: "   ",
      }),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(readSiteTrackingConfigMock).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it("forwards custom events after event name normalization", async () => {
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload({
        kind: "custom_event",
        eventName: "  Trial Started  ",
        eventData: {
          plan: "pro",
        },
        pathname: "https://example.com/events/trial?utm_source=test",
      }),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    expect(env.INGEST_DO.idFromName).toHaveBeenCalledWith("site-1");
    const envelope = await readForwardedEnvelope();
    expect(envelope.client).toMatchObject({
      siteId: "site-1",
      kind: "custom_event",
      visitId: "visit-1",
      eventName: "Trial Started",
      pathname: "/events/trial",
      eventData: {
        plan: "pro",
      },
    });
  });

  it("forwards visibility events after state and path normalization", async () => {
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload({
        kind: "visibility",
        visibilityState: "hidden",
        pathname: "https://example.com/docs/page?tab=one",
      }),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    const envelope = await readForwardedEnvelope();
    expect(envelope.client).toMatchObject({
      siteId: "site-1",
      kind: "visibility",
      visitId: "visit-1",
      visibilityState: "hidden",
      pathname: "/docs/page",
    });
  });

  it("falls back to timestamp/random trace ids when randomUUID is unavailable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-25T12:00:00.000Z"));
    const randomUuidSpy = vi
      .spyOn(crypto, "randomUUID")
      .mockImplementation(() => {
        throw new Error("randomUUID unavailable");
      });
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const expectedTraceId = `${Date.now().toString(36)}-i`;
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload(),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    const envelope = await readForwardedEnvelope();
    expect(envelope.trace).toMatchObject({
      id: expectedTraceId,
      source: "collect",
    });

    randomUuidSpy.mockRestore();
    randomSpy.mockRestore();
  });

  it("rejects normalized payloads with missing required fields", async () => {
    const scenarios = [
      { kind: "pageview", visitId: "" },
      { kind: "pageview", hostname: "bad:host" },
      { kind: "pageview", pathname: "https://%" },
      { kind: "custom_event", eventName: "", eventData: {} },
    ];

    for (const overrides of scenarios) {
      const request = makeRuntimeRequest({
        origin: "https://example.com",
        body: await makePayload(overrides),
      });

      const response = await handleCollectRequest(
        request,
        env as never,
        ctx as never,
        new URL(request.url),
      );

      expect(response.status).toBe(204);
      expect(ctx.waitUntil).not.toHaveBeenCalled();
      ctx.waitUntil.mockClear();
      env.INGEST_DO.idFromName.mockClear();
    }
  });

  it("forwards relative pathnames containing embedded URL schemes across collect kinds", async () => {
    const scenarios = [
      {
        overrides: {
          kind: "pageview",
          pathname: "/proxy/https://example.com/page",
        },
        expectedPathname: "/proxy/https:/example.com/page",
      },
      {
        overrides: {
          kind: "pageview",
          pathname: "/wiki/http://example.org",
        },
        expectedPathname: "/wiki/http:/example.org",
      },
      {
        overrides: {
          kind: "pageview",
          pathname: "/web/2026/https://site.test/doc?q=1#top",
        },
        expectedPathname: "/web/2026/https:/site.test/doc",
      },
      {
        overrides: {
          kind: "custom_event",
          eventName: "proxy_click",
          eventData: {},
          pathname: "/proxy/https://example.com/page",
        },
        expectedPathname: "/proxy/https:/example.com/page",
      },
      {
        overrides: {
          kind: "visibility",
          visibilityState: "hidden",
          pathname: "/wiki/http://example.org",
        },
        expectedPathname: "/wiki/http:/example.org",
      },
      {
        overrides: {
          kind: "leave",
          pathname: "/web/2026/https://site.test/doc",
        },
        expectedPathname: "/web/2026/https:/site.test/doc",
      },
      {
        overrides: {
          kind: "pageview",
          pathname: "https://example.com/pricing?a=1",
        },
        expectedPathname: "/pricing",
      },
    ];

    for (const { overrides, expectedPathname } of scenarios) {
      const doFetch = vi
        .fn()
        .mockResolvedValue(new Response("queued", { status: 202 }));
      env.INGEST_DO.get.mockReturnValue({ fetch: doFetch });

      const request = makeRuntimeRequest({
        origin: "https://example.com",
        body: await makePayload(overrides),
      });

      const response = await handleCollectRequest(
        request,
        env as never,
        ctx as never,
        new URL(request.url),
      );

      expect(response.status).toBe(204);
      expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
      const envelope = await readForwardedEnvelope();
      expect(envelope.client).toMatchObject({
        kind: overrides.kind,
        pathname: expectedPathname,
      });

      ctx.waitUntil.mockClear();
      env.INGEST_DO.idFromName.mockClear();
    }
  });

  it("does not emit a second log when Durable Object forwarding fails asynchronously", async () => {
    const forwardError = new Error("DO unavailable");
    env.INGEST_DO.get.mockReturnValue({
      fetch: vi.fn().mockRejectedValue(forwardError),
    });
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload(),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    await expect(ctx.waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("does not emit a second log for non-ok Durable Object responses", async () => {
    env.INGEST_DO.get.mockReturnValue({
      fetch: vi
        .fn()
        .mockResolvedValue(new Response("bad gateway", { status: 502 })),
    });
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload(),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    await expect(ctx.waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("does not read Durable Object response bodies after queuing the forward", async () => {
    env.INGEST_DO.get.mockReturnValue({
      fetch: vi.fn().mockResolvedValue({
        ok: true,
        status: 202,
        text: vi.fn().mockRejectedValue(new Error("stream closed")),
      }),
    });
    const request = makeRuntimeRequest({
      origin: "https://example.com",
      body: await makePayload(),
    });

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );

    expect(response.status).toBe(204);
    await expect(ctx.waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined();
    expect(console.log).not.toHaveBeenCalled();
  });

  it("rejects streaming bodies over BODY_SIZE_LIMITS.COLLECT when Content-Length is missing or understated", async () => {
    const encoder = new TextEncoder();

    const makeStreamedCollectRequest = (
      chunks: Uint8Array[],
      extraHeaders: Record<string, string> = {},
      onCancel?: () => void,
    ) => {
      let index = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = chunks[index++];
          if (!next) {
            controller.close();
            return;
          }
          controller.enqueue(next);
        },
        cancel() {
          onCancel?.();
        },
      });
      return new Request("https://collector.test/collect", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.10",
          "content-type": "application/json",
          ...extraHeaders,
        },
        body: stream,
        duplex: "half",
      } as RequestInit);
    };

    let missingCancelled = false;
    const missingClRequest = makeStreamedCollectRequest(
      [
        encoder.encode("a".repeat(BODY_SIZE_LIMITS.COLLECT)),
        encoder.encode("b"),
        encoder.encode("c".repeat(1024)),
      ],
      {},
      () => {
        missingCancelled = true;
      },
    );
    const missingClResponse = await handleCollectRequest(
      missingClRequest,
      env as never,
      ctx as never,
      new URL(missingClRequest.url),
    );
    expect(missingClResponse.status).toBe(413);
    await expect(missingClResponse.json()).resolves.toEqual({
      ok: false,
      error: "Payload Too Large",
      maxSize: BODY_SIZE_LIMITS.COLLECT,
    });
    expect(missingCancelled).toBe(true);

    let understatedCancelled = false;
    const understatedClRequest = makeStreamedCollectRequest(
      [
        encoder.encode("a".repeat(BODY_SIZE_LIMITS.COLLECT)),
        encoder.encode("b"),
      ],
      { "content-length": "16" },
      () => {
        understatedCancelled = true;
      },
    );
    const understatedClResponse = await handleCollectRequest(
      understatedClRequest,
      env as never,
      ctx as never,
      new URL(understatedClRequest.url),
    );
    expect(understatedClResponse.status).toBe(413);
    await expect(understatedClResponse.json()).resolves.toEqual({
      ok: false,
      error: "Payload Too Large",
      maxSize: BODY_SIZE_LIMITS.COLLECT,
    });
    expect(understatedCancelled).toBe(true);
    expect(readSiteTrackingConfigMock).not.toHaveBeenCalled();
  });

  it("accepts a valid JSON body at exact BODY_SIZE_LIMITS.COLLECT bytes and empty bodies", async () => {
    const basePayload = await makePayload({ pathname: "/" });
    const baseJson = JSON.stringify(basePayload);
    const padLength = BODY_SIZE_LIMITS.COLLECT - baseJson.length;
    expect(padLength).toBeGreaterThan(0);
    const exactPayload = {
      ...basePayload,
      pathname: `/${"a".repeat(padLength)}`,
    };
    const exactJson = JSON.stringify(exactPayload);
    expect(new TextEncoder().encode(exactJson).byteLength).toBe(
      BODY_SIZE_LIMITS.COLLECT,
    );

    const exactRequest = makeRuntimeRequest({
      origin: "https://example.com",
      body: exactJson,
    });
    const exactResponse = await handleCollectRequest(
      exactRequest,
      env as never,
      ctx as never,
      new URL(exactRequest.url),
    );
    expect(exactResponse.status).toBe(204);

    const emptyRequest = makeRuntimeRequest({
      url: "https://collector.test/collect?siteId=site-1",
      origin: "https://example.com",
    });
    const emptyResponse = await handleCollectRequest(
      emptyRequest,
      env as never,
      ctx as never,
      new URL(emptyRequest.url),
    );
    expect(emptyResponse.status).toBe(204);
  });

  it("rejects invalid UTF-8 bytes with HTTP 400 and CORS headers", async () => {
    const request = new Request("https://collector.test/collect", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "203.0.113.10",
        "content-type": "application/json",
      },
      body: new Uint8Array([0xff, 0xfe]),
    });
    const getHeader = request.headers.get.bind(request.headers);
    vi.spyOn(request.headers, "get").mockImplementation((name) =>
      name.toLowerCase() === "origin" ? "https://example.com" : getHeader(name),
    );

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://example.com",
    );
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "Invalid JSON payload",
    });
    expect(readSiteTrackingConfigMock).not.toHaveBeenCalled();
  });

  it("returns HTTP 400 with CORS headers when the collect body stream reader rejects", async () => {
    const request = new Request("https://collector.test/collect", {
      method: "POST",
      headers: {
        "cf-connecting-ip": "203.0.113.10",
        "content-type": "application/json",
      },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("stream read failed"));
        },
      }),
      duplex: "half",
    } as RequestInit);
    const getHeader = request.headers.get.bind(request.headers);
    vi.spyOn(request.headers, "get").mockImplementation((name) =>
      name.toLowerCase() === "origin" ? "https://example.com" : getHeader(name),
    );

    const response = await handleCollectRequest(
      request,
      env as never,
      ctx as never,
      new URL(request.url),
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://example.com",
    );
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: "Invalid JSON payload",
    });
    expect(readSiteTrackingConfigMock).not.toHaveBeenCalled();
  });
});
