import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handlePlannedResourceRoute } from "@/lib/api-v1/resources/handler";
import { matchBlockingRules, parseBlockingRules } from "@/lib/blocking";
import { handleCollectRequest } from "@/lib/edge/collector/collect";
import {
  readSiteTrackingConfig,
  readSiteTrackingConfigDirect,
} from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";

const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const SITE_ID = "site-1";
const PRIMARY_DOMAIN = "example.test";

function makePrincipal() {
  return {
    keyId: "key-1",
    teamId: "team-1",
    prefix: "if_test",
    siteIds: [SITE_ID],
    scopes: ["site_config:read", "site_config:write"],
  } as never;
}

function makeEnv() {
  const kv = new Map<string, string>();
  const siteRow = {
    id: SITE_ID,
    teamId: "team-1",
    name: "Example",
    domain: PRIMARY_DOMAIN,
    projectType: "web",
    slug: null,
    publicEnabled: 0,
    publicSlug: null,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_100,
    siteVersion: 1,
  };
  const prepare = vi.fn(() => ({
    bind: vi.fn(() => ({
      first: vi.fn().mockResolvedValue(siteRow),
      all: vi.fn().mockResolvedValue({ results: [siteRow] }),
      run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
    })),
  }));
  const doFetch = vi
    .fn()
    .mockResolvedValue(new Response(null, { status: 204 }));
  const ingestDo = {
    idFromName: vi.fn((name: string) => name),
    get: vi.fn(() => ({ fetch: doFetch })),
  };
  const kvGet = vi.fn(async (key: string) => kv.get(key) ?? null);
  const kvPut = vi.fn(async (key: string, value: string) => {
    kv.set(key, value);
  });
  const cacheStore = new Map<string, string>();
  const cachePut = vi.fn(async (request: RequestInfo, response: Response) => {
    const key = typeof request === "string" ? request : request.url;
    cacheStore.set(key, await response.clone().text());
  });
  const cacheMatch = vi.fn(async (request: RequestInfo) => {
    const key = typeof request === "string" ? request : request.url;
    const raw = cacheStore.get(key);
    if (!raw) return undefined;
    return new Response(raw, {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  });
  const cacheDelete = vi.fn(async (request: RequestInfo) => {
    const key = typeof request === "string" ? request : request.url;
    return cacheStore.delete(key);
  });
  vi.stubGlobal("caches", {
    open: vi.fn(async () => ({
      match: cacheMatch,
      put: cachePut,
      delete: cacheDelete,
    })),
  });
  const env = {
    DB: { prepare },
    SITE_SETTINGS_KV: {
      get: kvGet,
      put: kvPut,
      delete: vi.fn(async (key: string) => {
        kv.delete(key);
      }),
    },
    INGEST_DO: ingestDo,
    REQUEST_ANALYTICS: {
      writeDataPoint: vi.fn(),
    },
    MAIN_SECRET: "integration-test-secret",
  } as unknown as Env;
  return { env, kv, kvGet, kvPut, cacheStore, cachePut, ingestDo, doFetch };
}

async function patchTrackingResponse(env: Env, body: Record<string, unknown>) {
  return handlePlannedResourceRoute({
    request: new Request(
      `https://app.test/api/v1/sites/${SITE_ID}/settings/tracking`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    ),
    env,
    principal: makePrincipal(),
    routeId: "settings.tracking.update",
    siteId: SITE_ID,
  });
}

async function patchTracking(env: Env, body: Record<string, unknown>) {
  const response = await patchTrackingResponse(env, body);
  expect(response.status).toBe(200);
  return (await response.json()) as {
    data: {
      allowedDomains: string[];
      excludedPaths: string[];
      trackQuery: boolean;
    };
  };
}

async function getTracking(env: Env) {
  const response = await handlePlannedResourceRoute({
    request: new Request(
      `https://app.test/api/v1/sites/${SITE_ID}/settings/tracking`,
      { method: "GET" },
    ),
    env,
    principal: makePrincipal(),
    routeId: "settings.tracking.get",
    siteId: SITE_ID,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    data: {
      allowedDomains: string[];
      excludedPaths: string[];
      trackQuery: boolean;
    };
  };
}

async function sendCollectFromOrigin(
  env: Env,
  ingestDo: ReturnType<typeof makeEnv>["ingestDo"],
  origin: string,
) {
  ingestDo.idFromName.mockClear();
  const waitUntil = vi.fn((promise: Promise<unknown>) => {
    void promise;
  });
  const hostname = new URL(origin).hostname;
  const headers = new Headers({
    "content-type": "application/json",
    "cf-connecting-ip": "203.0.113.10",
    "user-agent": CHROME_UA,
  });
  const request = new Request("https://collector.test/collect", {
    method: "POST",
    headers,
    body: JSON.stringify({
      siteId: SITE_ID,
      kind: "pageview",
      visitId: "visit-1",
      previousVisitId: "previous-visit-1",
      eventId: "event-1",
      pathname: "/pricing",
      hostname,
      timestamp: 1_800_000_000_000,
    }),
  });
  const getHeader = request.headers.get.bind(request.headers);
  vi.spyOn(request.headers, "get").mockImplementation((name) =>
    name.toLowerCase() === "origin" ? origin : getHeader(name),
  );

  const response = await handleCollectRequest(
    request,
    env,
    { waitUntil } as never,
    new URL(request.url),
  );
  expect(response.status).toBe(204);
  return {
    accepted:
      waitUntil.mock.calls.length === 1 &&
      ingestDo.idFromName.mock.calls.length === 1,
  };
}

describe("PATCH /api/v1/sites/{siteId}/settings/tracking allowedDomains -> collector end-to-end", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("enforces additional-only allowlist (blocks primary and unrelated origins)", async () => {
    const { env, ingestDo } = makeEnv();

    const patched = await patchTracking(env, {
      allowedDomains: ["docs.example.test"],
    });
    expect(patched.data.allowedDomains).toEqual(["docs.example.test"]);
    expect((await getTracking(env)).data.allowedDomains).toEqual([
      "docs.example.test",
    ]);

    const stored = await readSiteTrackingConfigDirect(env, SITE_ID);
    expect(stored?.domainWhitelist).toEqual(["docs.example.test"]);
    expect(parseBlockingRules(stored).fields.domains.lines).toEqual([
      "*",
      "-docs.example.test",
    ]);

    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://docs.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, `https://${PRIMARY_DOMAIN}`),
    ).toEqual({ accepted: false });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: false });
  });

  it("enforces primary-only allowlist without broadening to empty list", async () => {
    const { env, ingestDo } = makeEnv();

    const patched = await patchTracking(env, {
      allowedDomains: [PRIMARY_DOMAIN],
    });
    expect(patched.data.allowedDomains).toEqual([PRIMARY_DOMAIN]);
    expect((await getTracking(env)).data.allowedDomains).toEqual([
      PRIMARY_DOMAIN,
    ]);

    const stored = await readSiteTrackingConfigDirect(env, SITE_ID);
    expect(stored?.domainWhitelist).toEqual([PRIMARY_DOMAIN]);
    expect(parseBlockingRules(stored).fields.domains.lines).toEqual([
      "*",
      `-${PRIMARY_DOMAIN}`,
    ]);

    expect(
      await sendCollectFromOrigin(env, ingestDo, `https://${PRIMARY_DOMAIN}`),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://docs.example.test"),
    ).toEqual({ accepted: false });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: false });
  });

  it("allows primary and additional domains regardless of order and deduplicates entries", async () => {
    const { env, ingestDo } = makeEnv();

    const reordered = await patchTracking(env, {
      allowedDomains: [
        "docs.example.test",
        "DOCS.EXAMPLE.TEST",
        "https://Example.Test/",
        "example.test",
      ],
    });
    expect(reordered.data.allowedDomains).toEqual([
      "docs.example.test",
      PRIMARY_DOMAIN,
    ]);
    expect((await getTracking(env)).data.allowedDomains).toEqual([
      "docs.example.test",
      PRIMARY_DOMAIN,
    ]);

    const stored = await readSiteTrackingConfigDirect(env, SITE_ID);
    expect(stored?.domainWhitelist).toEqual([
      "docs.example.test",
      PRIMARY_DOMAIN,
    ]);
    expect(parseBlockingRules(stored).fields.domains.lines).toEqual([
      "*",
      "-docs.example.test",
      `-${PRIMARY_DOMAIN}`,
    ]);

    expect(
      await sendCollectFromOrigin(env, ingestDo, `https://${PRIMARY_DOMAIN}`),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://docs.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: false });

    // Partial PATCH omitting allowedDomains preserves the stored allowlist.
    const partial = await patchTracking(env, { trackQuery: false });
    expect(partial.data.trackQuery).toBe(false);
    expect(partial.data.allowedDomains).toEqual([
      "docs.example.test",
      PRIMARY_DOMAIN,
    ]);
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: false });
  });

  it("clears domain allowlist restriction when patched with an empty list", async () => {
    const { env, ingestDo } = makeEnv();

    await patchTracking(env, { allowedDomains: [PRIMARY_DOMAIN] });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: false });

    const cleared = await patchTracking(env, { allowedDomains: [] });
    expect(cleared.data.allowedDomains).toEqual([]);
    expect((await getTracking(env)).data.allowedDomains).toEqual([]);

    const stored = await readSiteTrackingConfigDirect(env, SITE_ID);
    expect(stored?.domainWhitelist).toEqual([]);
    expect(parseBlockingRules(stored).fields.domains.lines).toEqual([]);

    expect(
      await sendCollectFromOrigin(env, ingestDo, `https://${PRIMARY_DOMAIN}`),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://docs.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: true });
  });

  it("rejects non-empty allowedDomains that compile no collector rule without mutating KV or edge cache", async () => {
    const { env, kvPut, cachePut, ingestDo } = makeEnv();

    await patchTracking(env, { allowedDomains: [PRIMARY_DOMAIN] });
    expect(kvPut).toHaveBeenCalledTimes(1);
    expect(cachePut).toHaveBeenCalledTimes(1);
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: false });

    for (const invalidList of [
      [""],
      ["   "],
      ["*.example.test"],
      ["not a domain!"],
      ["-bad.test"],
      ["bad-.test"],
      ["a..b.test"],
      ["singlelabel"],
      [`${"a".repeat(64)}.test`],
    ]) {
      const response = await patchTrackingResponse(env, {
        allowedDomains: invalidList,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: "validation_failed" },
      });
    }

    expect(kvPut).toHaveBeenCalledTimes(1);
    expect(cachePut).toHaveBeenCalledTimes(1);
    expect((await getTracking(env)).data.allowedDomains).toEqual([
      PRIMARY_DOMAIN,
    ]);
    expect(
      await sendCollectFromOrigin(env, ingestDo, `https://${PRIMARY_DOMAIN}`),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://unrelated.test"),
    ).toEqual({ accepted: false });
  });

  it("rejects allowedDomains PATCH without writing when v2 domain blocking rules are active, preserves v2 rules on non-domain PATCH, and keeps legacy projection empty", async () => {
    const { env, kv, kvPut, ingestDo } = makeEnv();
    const initialRaw = JSON.stringify({
      siteId: SITE_ID,
      siteDomain: PRIMARY_DOMAIN,
      trackingStrength: "smart",
      trackQueryParams: true,
      trackHash: true,
      respectPrivacySignals: false,
      blockingRules: [
        { version: 2, data: { domains: ["*", "-old.example.test"] } },
      ],
    });
    kv.set(SITE_ID, initialRaw);

    // Fresh GET distinguishes legacy projection ([]) from effective v2 rules.
    expect((await getTracking(env)).data.allowedDomains).toEqual([]);
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://old.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://new.example.test"),
    ).toEqual({ accepted: false });
    expect(
      await sendCollectFromOrigin(env, ingestDo, `https://${PRIMARY_DOMAIN}`),
    ).toEqual({ accepted: false });

    // PATCH with new allowedDomains or empty [] must be rejected without writing to KV.
    for (const attempted of [["new.example.test"], []]) {
      const rejected = await patchTrackingResponse(env, {
        allowedDomains: attempted,
      });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({
        error: { code: "validation_failed" },
      });
    }
    expect(kvPut).not.toHaveBeenCalled();
    expect(kv.get(SITE_ID)).toBe(initialRaw);

    // Fresh GET and collector still follow the untouched v2 rules.
    expect((await getTracking(env)).data.allowedDomains).toEqual([]);
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://old.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://new.example.test"),
    ).toEqual({ accepted: false });

    // Non-domain PATCH still succeeds and preserves the v2 domain rules.
    const partial = await patchTracking(env, { trackQuery: false });
    expect(partial.data.trackQuery).toBe(false);
    expect(partial.data.allowedDomains).toEqual([]);
    expect(kvPut).toHaveBeenCalledTimes(1);

    const freshAfterPartial = await getTracking(env);
    expect(freshAfterPartial.data.trackQuery).toBe(false);
    expect(freshAfterPartial.data.allowedDomains).toEqual([]);

    const stored = await readSiteTrackingConfigDirect(env, SITE_ID);
    expect(parseBlockingRules(stored).fields.domains).toMatchObject({
      source: "versioned",
      lines: ["*", "-old.example.test"],
    });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://old.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://new.example.test"),
    ).toEqual({ accepted: false });
  });

  it("rejects excludedPaths PATCH when v2 path rules are active while still allowing legacy allowedDomains updates", async () => {
    const { env, kv, kvPut, ingestDo } = makeEnv();
    kv.set(
      SITE_ID,
      JSON.stringify({
        siteId: SITE_ID,
        siteDomain: PRIMARY_DOMAIN,
        blockingRules: [{ version: 2, data: { paths: ["/secret/*"] } }],
      }),
    );

    const rejected = await patchTrackingResponse(env, {
      excludedPaths: ["/admin"],
    });
    expect(rejected.status).toBe(400);
    expect(kvPut).not.toHaveBeenCalled();

    const updated = await patchTracking(env, {
      allowedDomains: ["docs.example.test"],
    });
    expect(updated.data.allowedDomains).toEqual(["docs.example.test"]);
    expect(updated.data.excludedPaths).toEqual([]);
    expect(kvPut).toHaveBeenCalledTimes(1);
    expect((await getTracking(env)).data).toMatchObject({
      allowedDomains: ["docs.example.test"],
      excludedPaths: [],
    });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://docs.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, `https://${PRIMARY_DOMAIN}`),
    ).toEqual({ accepted: false });
  });

  it("rejects allowedDomains and excludedPaths PATCH without mutating KV or edge cache when explicit versioned v1 blockingRules are active", async () => {
    const { env, kv, kvPut, cachePut, ingestDo } = makeEnv();
    const initialRaw = JSON.stringify({
      siteId: SITE_ID,
      siteDomain: PRIMARY_DOMAIN,
      trackingStrength: "smart",
      trackQueryParams: true,
      trackHash: true,
      respectPrivacySignals: false,
      blockingRules: [
        {
          version: 1,
          data: {
            domainWhitelist: ["old.example.test"],
            pathBlacklist: ["/secret/*"],
          },
        },
      ],
    });
    kv.set(SITE_ID, initialRaw);

    // Fresh GET distinguishes empty legacy projection from effective v1 versioned rules.
    expect((await getTracking(env)).data).toMatchObject({
      allowedDomains: [],
      excludedPaths: [],
    });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://old.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://new.example.test"),
    ).toEqual({ accepted: false });
    expect(
      await sendCollectFromOrigin(env, ingestDo, `https://${PRIMARY_DOMAIN}`),
    ).toEqual({ accepted: false });

    const cacheWritesAfterRead = cachePut.mock.calls.length;
    for (const attempted of [
      { allowedDomains: ["new.example.test"] },
      { allowedDomains: [] },
      { excludedPaths: ["/admin"] },
    ]) {
      const rejected = await patchTrackingResponse(env, attempted);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({
        error: { code: "validation_failed" },
      });
    }
    expect(kvPut).not.toHaveBeenCalled();
    expect(cachePut).toHaveBeenCalledTimes(cacheWritesAfterRead);
    expect(kv.get(SITE_ID)).toBe(initialRaw);

    // Non-domain/non-path PATCH succeeds and preserves explicit v1 rules.
    const partial = await patchTracking(env, { trackQuery: false });
    expect(partial.data.trackQuery).toBe(false);
    expect(partial.data.allowedDomains).toEqual([]);
    expect(partial.data.excludedPaths).toEqual([]);
    expect(kvPut).toHaveBeenCalledTimes(1);

    const stored = await readSiteTrackingConfigDirect(env, SITE_ID);
    expect(parseBlockingRules(stored).fields.domains).toMatchObject({
      source: "versioned",
      lines: ["*", "-old.example.test"],
    });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://old.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://new.example.test"),
    ).toEqual({ accepted: false });
  });

  it("validates versioned rules against the single direct KV snapshot used by upsert without a separate preflight read", async () => {
    const { env, kv, kvGet, kvPut, cachePut, ingestDo } = makeEnv();

    // Seed edge cache with a stale legacy record while KV already holds versioned v2 rules.
    kv.set(
      SITE_ID,
      JSON.stringify({
        siteId: SITE_ID,
        siteDomain: PRIMARY_DOMAIN,
        domainWhitelist: [PRIMARY_DOMAIN],
      }),
    );
    await readSiteTrackingConfig(env, SITE_ID);
    expect(cachePut).toHaveBeenCalledTimes(1);

    const versionedRaw = JSON.stringify({
      siteId: SITE_ID,
      siteDomain: PRIMARY_DOMAIN,
      blockingRules: [
        { version: 2, data: { domains: ["*", "-old.example.test"] } },
      ],
    });
    kv.set(SITE_ID, versionedRaw);
    kvGet.mockClear();
    kvPut.mockClear();
    cachePut.mockClear();

    const rejected = await patchTrackingResponse(env, {
      allowedDomains: ["new.example.test"],
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({
      error: { code: "validation_failed" },
    });
    // Single direct KV read inside upsertSiteTrackingConfig; zero KV/cache writes.
    expect(kvGet).toHaveBeenCalledTimes(1);
    expect(kvPut).not.toHaveBeenCalled();
    expect(cachePut).not.toHaveBeenCalled();
    expect(kv.get(SITE_ID)).toBe(versionedRaw);

    // If KV were to flip between hypothetical read #1 and read #2, single-snapshot
    // execution never returns a false 200 whose write is silently dropped.
    const legacyRaw = JSON.stringify({
      siteId: SITE_ID,
      siteDomain: PRIMARY_DOMAIN,
      domainWhitelist: [PRIMARY_DOMAIN],
    });
    kv.set(SITE_ID, legacyRaw);
    let reads = 0;
    kvGet.mockImplementation(async (key: string) => {
      reads += 1;
      return reads === 1 ? legacyRaw : versionedRaw;
    });

    const accepted = await patchTracking(env, {
      allowedDomains: ["new.example.test"],
    });
    expect(reads).toBe(1);
    expect(accepted.data.allowedDomains).toEqual(["new.example.test"]);
    expect(kvPut).toHaveBeenCalledTimes(1);
    expect(cachePut).toHaveBeenCalledTimes(1);

    // Restore normal KV reader and verify persisted KV + cache + collector agree.
    kvGet.mockImplementation(async (key: string) => kv.get(key) ?? null);
    expect((await getTracking(env)).data.allowedDomains).toEqual([
      "new.example.test",
    ]);
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://new.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://old.example.test"),
    ).toEqual({ accepted: false });
  });

  it("returns normalized legacy uncompilable domainWhitelist on GET while actual collector matcher imposes no restriction, without mutating legacy data", async () => {
    const { env, kv, kvPut, ingestDo } = makeEnv();
    const legacyUncompilableRaw = JSON.stringify({
      siteId: SITE_ID,
      siteDomain: PRIMARY_DOMAIN,
      domainWhitelist: ["abc"],
    });
    kv.set(SITE_ID, legacyUncompilableRaw);

    // GET returns the normalized legacy list without injecting primary domain or mutating existing data.
    expect((await getTracking(env)).data.allowedDomains).toEqual(["abc"]);
    expect(kvPut).not.toHaveBeenCalled();
    expect(kv.get(SITE_ID)).toBe(legacyUncompilableRaw);

    // Actual collector parser + matcher compiles zero domain rules and permits other.example.
    const stored = await readSiteTrackingConfigDirect(env, SITE_ID);
    const parsed = parseBlockingRules(stored);
    expect(parsed.fields.domains.source).toBe("legacy");
    expect(parsed.fields.domains.rules).toEqual([]);
    expect(
      matchBlockingRules(parsed, {
        originHostname: "other.example",
        hostname: "other.example",
      }).allowed,
    ).toBe(true);
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://other.example"),
    ).toEqual({ accepted: true });

    // A new PATCH with the same invalid-only list is still rejected without mutating KV.
    const rejected = await patchTrackingResponse(env, {
      allowedDomains: ["abc"],
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({
      error: { code: "validation_failed" },
    });
    expect(kvPut).not.toHaveBeenCalled();
    expect(kv.get(SITE_ID)).toBe(legacyUncompilableRaw);

    // Contrast: a legacy list with an executable allow rule restricts other.example.
    const {
      env: restrictedEnv,
      kv: restrictedKv,
      ingestDo: restrictedDo,
    } = makeEnv();
    restrictedKv.set(
      SITE_ID,
      JSON.stringify({
        siteId: SITE_ID,
        siteDomain: PRIMARY_DOMAIN,
        domainWhitelist: ["allowed.example"],
      }),
    );
    expect((await getTracking(restrictedEnv)).data.allowedDomains).toEqual([
      "allowed.example",
    ]);
    const restrictedParsed = parseBlockingRules(
      await readSiteTrackingConfigDirect(restrictedEnv, SITE_ID),
    );
    expect(restrictedParsed.fields.domains.source).toBe("legacy");
    expect(restrictedParsed.fields.domains.lines).toEqual([
      "*",
      "-allowed.example",
    ]);
    expect(
      matchBlockingRules(restrictedParsed, {
        originHostname: "other.example",
        hostname: "other.example",
      }).allowed,
    ).toBe(false);
    expect(
      matchBlockingRules(restrictedParsed, {
        originHostname: "allowed.example",
        hostname: "allowed.example",
      }).allowed,
    ).toBe(true);
    expect(
      await sendCollectFromOrigin(
        restrictedEnv,
        restrictedDo,
        "https://other.example",
      ),
    ).toEqual({ accepted: false });
    expect(
      await sendCollectFromOrigin(
        restrictedEnv,
        restrictedDo,
        "https://allowed.example",
      ),
    ).toEqual({ accepted: true });
  });

  it("returns normalized legacy KV domainWhitelist without injecting primary domain and matches actual collector behavior", async () => {
    const { env, kv, kvPut, ingestDo } = makeEnv();
    const legacyMixedRaw = JSON.stringify({
      siteId: SITE_ID,
      siteDomain: PRIMARY_DOMAIN,
      domainWhitelist: ["https://Docs.Example.com", "bad*"],
    });
    kv.set(SITE_ID, legacyMixedRaw);

    // GET returns the normalized legacy list without injecting primary domain or mutating KV.
    expect((await getTracking(env)).data.allowedDomains).toEqual([
      "docs.example.com",
    ]);
    expect(kvPut).not.toHaveBeenCalled();
    expect(kv.get(SITE_ID)).toBe(legacyMixedRaw);

    // Actual collector parser + matcher allows docs.example.com and blocks primary + unrelated origins.
    const stored = await readSiteTrackingConfigDirect(env, SITE_ID);
    const parsed = parseBlockingRules(stored);
    expect(parsed.fields.domains.source).toBe("legacy");
    expect(parsed.fields.domains.lines).toEqual(["*", "-docs.example.com"]);
    expect(
      matchBlockingRules(parsed, {
        originHostname: "docs.example.com",
        hostname: "docs.example.com",
      }).allowed,
    ).toBe(true);
    expect(
      matchBlockingRules(parsed, {
        originHostname: PRIMARY_DOMAIN,
        hostname: PRIMARY_DOMAIN,
      }).allowed,
    ).toBe(false);
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://docs.example.com"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, `https://${PRIMARY_DOMAIN}`),
    ).toEqual({ accepted: false });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://other.example"),
    ).toEqual({ accepted: false });
  });

  it("enforces the 200 distinct normalized domain boundary on REST PATCH and rejects 201 without truncating or mutating KV/cache", async () => {
    const { env, kv, kvPut, cachePut, ingestDo } = makeEnv();
    const domains200 = Array.from(
      { length: 200 },
      (_, index) => `d${index + 1}.example.test`,
    );

    // Exactly 200 distinct valid domains succeeds and all 200 are persisted and enforced.
    const accepted200 = await patchTracking(env, {
      allowedDomains: domains200,
    });
    expect(accepted200.data.allowedDomains).toEqual(domains200);
    expect((await getTracking(env)).data.allowedDomains).toEqual(domains200);

    const parsed200 = parseBlockingRules(
      await readSiteTrackingConfigDirect(env, SITE_ID),
    );
    expect(
      matchBlockingRules(parsed200, {
        originHostname: "d1.example.test",
        hostname: "d1.example.test",
      }).allowed,
    ).toBe(true);
    expect(
      matchBlockingRules(parsed200, {
        originHostname: "d200.example.test",
        hostname: "d200.example.test",
      }).allowed,
    ).toBe(true);
    expect(
      matchBlockingRules(parsed200, {
        originHostname: "d201.example.test",
        hostname: "d201.example.test",
      }).allowed,
    ).toBe(false);
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://d1.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://d200.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://d201.example.test"),
    ).toEqual({ accepted: false });

    // >200 raw inputs that normalize/deduplicate to <=200 distinct entries are accepted.
    const acceptedNormalized200 = await patchTracking(env, {
      allowedDomains: [
        "https://D1.Example.Test/path",
        "bad*",
        "   ",
        ...domains200,
      ],
    });
    expect(acceptedNormalized200.data.allowedDomains).toEqual(domains200);

    const persistedBeforeRejected = kv.get(SITE_ID);
    kvPut.mockClear();
    cachePut.mockClear();

    // 201 distinct normalized valid domains is rejected with 400 validation_failed (no silent truncation).
    const domains201 = [...domains200, "d201.example.test"];
    const rejected201 = await patchTrackingResponse(env, {
      allowedDomains: domains201,
    });
    expect(rejected201.status).toBe(400);
    expect(await rejected201.json()).toMatchObject({
      error: { code: "validation_failed" },
    });
    expect(kvPut).not.toHaveBeenCalled();
    expect(cachePut).not.toHaveBeenCalled();
    expect(kv.get(SITE_ID)).toBe(persistedBeforeRejected);

    // 200 valid + 1 distinct normalized uncompilable entry (201 normalized total) is also rejected.
    const rejected201Mixed = await patchTrackingResponse(env, {
      allowedDomains: [...domains200, "abc"],
    });
    expect(rejected201Mixed.status).toBe(400);
    expect(await rejected201Mixed.json()).toMatchObject({
      error: { code: "validation_failed" },
    });
    expect(kvPut).not.toHaveBeenCalled();
    expect(cachePut).not.toHaveBeenCalled();

    // Existing persisted allowlist and collector behavior remain unchanged after rejected PATCHes.
    expect((await getTracking(env)).data.allowedDomains).toEqual(domains200);
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://d1.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://d200.example.test"),
    ).toEqual({ accepted: true });
    expect(
      await sendCollectFromOrigin(env, ingestDo, "https://d201.example.test"),
    ).toEqual({ accepted: false });
  });
});
