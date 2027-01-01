import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { PrivacySettingsSchema } from "@/lib/api-v1/contract/resources";
import { apiV1SuccessEnvelopeSchema } from "@/lib/api-v1/contract/wire";
import { handlePlannedResourceRoute } from "@/lib/api-v1/resources/handler";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import {
  readSiteTrackingConfig,
  readSiteTrackingConfigDirect,
  upsertSiteTrackingConfig,
} from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";
import type { TrackingStrength } from "@/lib/site-settings";

const ReleasedV1StrictPrivacySettingsEnvelopeSchema =
  apiV1SuccessEnvelopeSchema(
    z
      .object({
        respectDoNotTrack: z.boolean(),
        anonymizeIp: z.literal(true),
        euMode: z.boolean(),
        visitorTokenMode: z.literal("daily"),
        dataRetentionDays: z.literal(180),
      })
      .strict(),
  );

const CurrentStrictPrivacySettingsEnvelopeSchema = apiV1SuccessEnvelopeSchema(
  PrivacySettingsSchema,
);

const SITE_ROW = {
  id: "site-1",
  teamId: "team-1",
  name: "Example",
  domain: "example.test",
  publicEnabled: 0,
  publicSlug: null,
  createdAt: 1_700_000_000,
  updatedAt: 1_700_000_001,
  siteVersion: 1,
};

function principal(scopes: ApiKeyPrincipal["scopes"]): ApiKeyPrincipal {
  return {
    keyId: "key-1",
    teamId: "team-1",
    prefix: "if_test",
    scopes,
    siteIds: ["site-1"],
  };
}

function createMemoryCacheStorage(): CacheStorage {
  const buckets = new Map<string, Map<string, Response>>();
  const open = async (name: string): Promise<Cache> => {
    let entries = buckets.get(name);
    if (!entries) {
      entries = new Map();
      buckets.set(name, entries);
    }
    const store = entries;
    return {
      match: async (request: RequestInfo | URL) => {
        const key = typeof request === "string" ? request : request.toString();
        const url = request instanceof Request ? request.url : key;
        const found = store.get(url);
        return found ? found.clone() : undefined;
      },
      put: async (request: RequestInfo | URL, response: Response) => {
        const key = typeof request === "string" ? request : request.toString();
        const url = request instanceof Request ? request.url : key;
        store.set(url, response.clone());
      },
      delete: async (request: RequestInfo | URL) => {
        const key = typeof request === "string" ? request : request.toString();
        const url = request instanceof Request ? request.url : key;
        return store.delete(url);
      },
    } as unknown as Cache;
  };
  return { open } as unknown as CacheStorage;
}

function createIntegrationEnv() {
  const kvStore = new Map<string, string>();
  const kvGet = vi.fn(async (key: string) => kvStore.get(key) ?? null);
  const kvPut = vi.fn(async (key: string, value: string) => {
    kvStore.set(key, value);
  });
  const kvDelete = vi.fn(async (key: string) => {
    kvStore.delete(key);
  });

  const prepare = vi.fn(() => ({
    bind: vi.fn(() => ({
      first: vi.fn().mockResolvedValue(SITE_ROW),
      all: vi.fn().mockResolvedValue({ results: [SITE_ROW] }),
      run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
    })),
  }));

  const env = {
    DB: { prepare },
    MAIN_SECRET: "privacy-cache-race-test-secret",
    SITE_SETTINGS_KV: {
      get: kvGet,
      put: kvPut,
      delete: kvDelete,
    },
  } as unknown as Env;

  return { env, kvStore, kvGet, kvPut };
}

/**
 * Seeds edge cache with `cachedStrength` and then updates KV directly to
 * `actualStrength` (simulating another edge PoP or concurrent writer updating
 * KV while the local edge cache still serves a stale record).
 */
async function seedStaleCacheAndActualKv(
  env: Env,
  kvStore: Map<string, string>,
  cachedStrength: TrackingStrength,
  actualStrength: TrackingStrength,
) {
  await upsertSiteTrackingConfig(env, "site-1", {
    siteDomain: "example.test",
    settings: {
      trackingStrength: cachedStrength,
      respectPrivacySignals: false,
    },
  });
  const raw = kvStore.get("site-1");
  expect(raw).toBeTruthy();
  const parsed = JSON.parse(raw!) as Record<string, unknown>;
  kvStore.set(
    "site-1",
    JSON.stringify({ ...parsed, trackingStrength: actualStrength }),
  );

  // Confirm the stale-cache precondition is genuinely active before PATCH.
  expect((await readSiteTrackingConfig(env, "site-1"))?.trackingStrength).toBe(
    cachedStrength,
  );
  expect(
    (await readSiteTrackingConfigDirect(env, "site-1"))?.trackingStrength,
  ).toBe(actualStrength);
}

describe("privacy settings euMode:false edge-cache race integration", () => {
  const originalCaches = (globalThis as { caches?: CacheStorage }).caches;

  beforeEach(() => {
    Object.defineProperty(globalThis, "caches", {
      value: createMemoryCacheStorage(),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    if (originalCaches === undefined) {
      delete (globalThis as { caches?: CacheStorage }).caches;
    } else {
      Object.defineProperty(globalThis, "caches", {
        value: originalCaches,
        configurable: true,
        writable: true,
      });
    }
  });

  it("preserves actual strong when edge cache is stale smart (default 5-field + opt-in detailed + fresh read)", async () => {
    const { env, kvStore, kvPut } = createIntegrationEnv();
    await seedStaleCacheAndActualKv(env, kvStore, "smart", "strong");
    kvPut.mockClear();

    // Default v1 PATCH without includeDetails must return strict 5-field response.
    const defaultPatch = await handlePlannedResourceRoute({
      routeId: "settings.privacy.update",
      request: new Request(
        "https://api.test/api/v1/sites/site-1/settings/privacy",
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ euMode: false }),
        },
      ),
      env,
      principal: principal(["site_config:write"]),
      siteId: "site-1",
    });
    expect(defaultPatch.status).toBe(200);
    const defaultPatchBody = await defaultPatch.json();
    expect(
      ReleasedV1StrictPrivacySettingsEnvelopeSchema.parse(defaultPatchBody)
        .data,
    ).toEqual({
      respectDoNotTrack: false,
      anonymizeIp: true,
      euMode: false,
      visitorTokenMode: "daily",
      dataRetentionDays: 180,
    });

    // KV must remain strong (not overwritten to smart) and no redundant KV write is needed.
    expect(
      (await readSiteTrackingConfigDirect(env, "site-1"))?.trackingStrength,
    ).toBe("strong");
    expect(kvPut).not.toHaveBeenCalled();

    // Fresh cached read and HTTP GET ?includeDetails=true must both observe strong.
    expect(
      (await readSiteTrackingConfig(env, "site-1"))?.trackingStrength,
    ).toBe("strong");
    const freshDetailedGet = await handlePlannedResourceRoute({
      routeId: "settings.privacy.get",
      request: new Request(
        "https://api.test/api/v1/sites/site-1/settings/privacy?includeDetails=true",
      ),
      env,
      principal: principal(["site_config:read"]),
      siteId: "site-1",
    });
    expect(freshDetailedGet.status).toBe(200);
    const freshDetailedBody = await freshDetailedGet.json();
    expect(
      CurrentStrictPrivacySettingsEnvelopeSchema.parse(freshDetailedBody).data,
    ).toEqual({
      respectDoNotTrack: false,
      anonymizeIp: true,
      euMode: false,
      trackingStrength: "strong",
      visitorIdentificationMode: "persistent_local_storage",
      trafficRetentionPolicy: "indefinite",
      visitorTokenMode: "daily",
      dataRetentionDays: 180,
    });
  });

  it("transitions actual weak to smart when edge cache is stale strong (opt-in detailed + default 5-field + fresh read)", async () => {
    const { env, kvStore, kvPut } = createIntegrationEnv();
    await seedStaleCacheAndActualKv(env, kvStore, "strong", "weak");
    kvPut.mockClear();

    // Opt-in detailed PATCH must return smart (not stale cached strong).
    const detailedPatch = await handlePlannedResourceRoute({
      routeId: "settings.privacy.update",
      request: new Request(
        "https://api.test/api/v1/sites/site-1/settings/privacy?includeDetails=true",
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ euMode: false }),
        },
      ),
      env,
      principal: principal(["site_config:write"]),
      siteId: "site-1",
    });
    expect(detailedPatch.status).toBe(200);
    const detailedPatchBody = await detailedPatch.json();
    expect(
      CurrentStrictPrivacySettingsEnvelopeSchema.parse(detailedPatchBody).data,
    ).toEqual({
      respectDoNotTrack: false,
      anonymizeIp: true,
      euMode: false,
      trackingStrength: "smart",
      visitorIdentificationMode: "eu_daily_hash_non_eu_local_storage",
      trafficRetentionPolicy: "indefinite",
      visitorTokenMode: "daily",
      dataRetentionDays: 180,
    });
    expect(
      ReleasedV1StrictPrivacySettingsEnvelopeSchema.safeParse(detailedPatchBody)
        .success,
    ).toBe(false);

    // KV must have transitioned weak -> smart.
    expect(kvPut).toHaveBeenCalledTimes(1);
    expect(
      (await readSiteTrackingConfigDirect(env, "site-1"))?.trackingStrength,
    ).toBe("smart");

    // Fresh cached read and default 5-field GET must reflect smart / euMode:false.
    expect(
      (await readSiteTrackingConfig(env, "site-1"))?.trackingStrength,
    ).toBe("smart");
    const freshDefaultGet = await handlePlannedResourceRoute({
      routeId: "settings.privacy.get",
      request: new Request(
        "https://api.test/api/v1/sites/site-1/settings/privacy",
      ),
      env,
      principal: principal(["site_config:read"]),
      siteId: "site-1",
    });
    expect(freshDefaultGet.status).toBe(200);
    expect(
      ReleasedV1StrictPrivacySettingsEnvelopeSchema.parse(
        await freshDefaultGet.json(),
      ).data,
    ).toEqual({
      respectDoNotTrack: false,
      anonymizeIp: true,
      euMode: false,
      visitorTokenMode: "daily",
      dataRetentionDays: 180,
    });
  });

  it("preserves actual strong when edge cache is stale weak while also applying respectDoNotTrack", async () => {
    const { env, kvStore, kvPut } = createIntegrationEnv();
    await seedStaleCacheAndActualKv(env, kvStore, "weak", "strong");
    kvPut.mockClear();

    const patch = await handlePlannedResourceRoute({
      routeId: "settings.privacy.update",
      request: new Request(
        "https://api.test/api/v1/sites/site-1/settings/privacy?includeDetails=true",
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ euMode: false, respectDoNotTrack: true }),
        },
      ),
      env,
      principal: principal(["site_config:write"]),
      siteId: "site-1",
    });
    expect(patch.status).toBe(200);
    expect(
      CurrentStrictPrivacySettingsEnvelopeSchema.parse(await patch.json()).data,
    ).toEqual({
      respectDoNotTrack: true,
      anonymizeIp: true,
      euMode: false,
      trackingStrength: "strong",
      visitorIdentificationMode: "persistent_local_storage",
      trafficRetentionPolicy: "indefinite",
      visitorTokenMode: "daily",
      dataRetentionDays: 180,
    });
    expect(kvPut).toHaveBeenCalledTimes(1);
    const direct = await readSiteTrackingConfigDirect(env, "site-1");
    expect(direct?.trackingStrength).toBe("strong");
    expect(direct?.respectPrivacySignals).toBe(true);
    const cached = await readSiteTrackingConfig(env, "site-1");
    expect(cached?.trackingStrength).toBe("strong");
    expect(cached?.respectPrivacySignals).toBe(true);
  });

  it("preserves actual smart when edge cache is stale strong", async () => {
    const { env, kvStore, kvPut } = createIntegrationEnv();
    await seedStaleCacheAndActualKv(env, kvStore, "strong", "smart");
    kvPut.mockClear();

    const patch = await handlePlannedResourceRoute({
      routeId: "settings.privacy.update",
      request: new Request(
        "https://api.test/api/v1/sites/site-1/settings/privacy?includeDetails=true",
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ euMode: false }),
        },
      ),
      env,
      principal: principal(["site_config:write"]),
      siteId: "site-1",
    });
    expect(patch.status).toBe(200);
    expect(
      CurrentStrictPrivacySettingsEnvelopeSchema.parse(await patch.json()).data,
    ).toEqual({
      respectDoNotTrack: false,
      anonymizeIp: true,
      euMode: false,
      trackingStrength: "smart",
      visitorIdentificationMode: "eu_daily_hash_non_eu_local_storage",
      trafficRetentionPolicy: "indefinite",
      visitorTokenMode: "daily",
      dataRetentionDays: 180,
    });
    expect(kvPut).not.toHaveBeenCalled();
    expect(
      (await readSiteTrackingConfigDirect(env, "site-1"))?.trackingStrength,
    ).toBe("smart");
    expect(
      (await readSiteTrackingConfig(env, "site-1"))?.trackingStrength,
    ).toBe("smart");
  });
});
