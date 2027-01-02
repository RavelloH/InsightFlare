import { PluginSettingsError } from "@insightflare/sdk-config/plugin-settings";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  GetPrivacySettingsInputSchema,
  PrivacySettingsSchema,
  UpdateFunnelInputSchema,
  UpdatePrivacySettingsBodySchema,
  UpdatePrivacySettingsInputSchema,
  UpdateSharingSettingsInputSchema,
  UpdateSiteInputSchema,
  UpdateTrackingSettingsInputSchema,
} from "@/lib/api-v1/contract/resources";
import { apiV1SuccessEnvelopeSchema } from "@/lib/api-v1/contract/wire";
import { createResourceApplicationService } from "@/lib/api-v1/resources/application-service";
import { handlePlannedResourceRoute } from "@/lib/api-v1/resources/handler";
import type { ApiKeyPrincipal } from "@/lib/edge/auth/api-key-auth";
import { InertQueryRulesError } from "@/lib/edge/sites/settings-store";
import { pluginSettings } from "@/test/plugins";
const resourceDependencies = vi.hoisted(() => ({
  createSiteWithDefaultSettings: vi.fn(),
  deleteSiteData: vi.fn(),
  ensurePublicSlugAvailable: vi.fn(),
  readSiteTrackingConfig: vi.fn(),
  upsertSiteScriptSettings: vi.fn(),
  upsertSiteTrackingConfig: vi.fn(),
}));
vi.mock("@/lib/edge/admin/sites/handler", () => ({
  createSiteWithDefaultSettings:
    resourceDependencies.createSiteWithDefaultSettings,
  deleteSiteData: resourceDependencies.deleteSiteData,
  ensurePublicSlugAvailable: resourceDependencies.ensurePublicSlugAvailable,
}));
vi.mock("@/lib/edge/sites/settings-store", () => ({
  InertQueryRulesError: class InertQueryRulesError extends Error {},
  readSiteTrackingConfig: resourceDependencies.readSiteTrackingConfig,
  upsertSiteScriptSettings: resourceDependencies.upsertSiteScriptSettings,
  upsertSiteTrackingConfig: resourceDependencies.upsertSiteTrackingConfig,
}));
const principal = (
  scopes: ApiKeyPrincipal["scopes"] = ["site:read"],
): ApiKeyPrincipal => ({
  keyId: "key-1",
  teamId: "team-1",
  prefix: "if_test",
  scopes,
  siteIds: ["site-1"],
});
const siteRow = {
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
function envWithSite() {
  const first = vi.fn().mockResolvedValue(siteRow);
  const all = vi.fn().mockResolvedValue({ results: [siteRow] });
  const bind = vi.fn().mockReturnValue({ first, all, run: vi.fn() });
  return {
    env: { DB: { prepare: vi.fn().mockReturnValue({ bind }) } } as never,
    prepare: bind.mock.instances as unknown[],
    first,
    all,
  };
}
const scriptSettings = {
  trackingStrength: "smart" as const,
  trackQueryParams: true,
  trackHash: true,
  plugins: pluginSettings(),
  domainWhitelist: [],
  pathBlacklist: [],
  respectPrivacySignals: false,
};
const funnelRow = {
  id: "funnel-1",
  site_id: "site-1",
  name: "Signup",
  config_json: JSON.stringify({
    steps: [
      { type: "pageview", value: "/pricing" },
      { type: "event", value: "signup" },
    ],
  }),
  created_at: 1_700_000_000,
  updated_at: 1_700_000_001,
};
function resourceEnv(
  rows: {
    readonly site: typeof siteRow | null;
    readonly funnel: typeof funnelRow | null;
  } = { site: siteRow, funnel: funnelRow },
  listRows: {
    readonly sites: readonly (typeof siteRow)[];
    readonly funnels: readonly (typeof funnelRow)[];
  } = { sites: [siteRow], funnels: [funnelRow] },
) {
  const runs = vi
    .fn()
    .mockResolvedValue({ success: true, meta: { changes: 1 } });
  const prepare = vi.fn((sql: string) => ({
    bind: vi.fn((...parameters: unknown[]) => ({
      first: vi
        .fn()
        .mockResolvedValue(
          sql.includes("analysis_definitions") ? rows.funnel : rows.site,
        ),
      all: vi.fn().mockResolvedValue({
        results: (() => {
          const source = sql.includes("analysis_definitions")
            ? listRows.funnels
            : listRows.sites;
          const cursorId = parameters.length >= 4 ? parameters.at(-2) : null;
          const scoped = /\sIN\s*\(/i.test(sql)
            ? source.filter((row) => parameters.includes(row.id))
            : source;
          return typeof cursorId === "string"
            ? scoped.filter((row) => row.id > cursorId)
            : scoped;
        })(),
      }),
      run: runs,
    })),
  }));
  return {
    env: { DB: { prepare }, MAIN_SECRET: "resource-test-secret" } as never,
    prepare,
    runs,
  };
}
describe("typed API v1 resource boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resourceDependencies.ensurePublicSlugAvailable.mockResolvedValue(true);
    resourceDependencies.readSiteTrackingConfig.mockResolvedValue(
      scriptSettings,
    );
    resourceDependencies.upsertSiteTrackingConfig.mockImplementation(
      async (
        _env: unknown,
        _siteId: string,
        input?: { resolveSettings?: (existing: unknown) => unknown },
      ) => {
        input?.resolveSettings?.(scriptSettings);
        return scriptSettings;
      },
    );
    resourceDependencies.upsertSiteScriptSettings.mockResolvedValue(
      scriptSettings,
    );
    resourceDependencies.createSiteWithDefaultSettings.mockResolvedValue(
      "site-1",
    );
  });

  it("rejects wrong methods, media types, and scopes before resource execution", async () => {
    const noScope = await handlePlannedResourceRoute({
      request: new Request("https://app.test/api/v1/sites/site-1"),
      env: {} as never,
      principal: principal([]),
      routeId: "sites.get",
      siteId: "site-1",
    });
    expect(noScope.status).toBe(403);

    const media = await handlePlannedResourceRoute({
      request: new Request("https://app.test/api/v1/sites", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "nope",
      }),
      env: {} as never,
      principal: principal(["site:write"]),
      routeId: "sites.create",
    });
    expect(media.status).toBe(415);

    const method = await handlePlannedResourceRoute({
      request: new Request("https://app.test/api/v1/sites/site-1", {
        method: "POST",
      }),
      env: {} as never,
      principal: principal(),
      routeId: "sites.get",
      siteId: "site-1",
    });
    expect(method.status).toBe(405);
    expect(method.headers.get("allow")).toBe("GET");

    const collectionMethod = await handlePlannedResourceRoute({
      request: new Request("https://app.test/api/v1/sites", { method: "PUT" }),
      env: {} as never,
      principal: principal(),
      routeId: "sites.list",
      allow: "GET, POST",
    });
    expect(collectionMethod.headers.get("allow")).toBe("GET, POST");
  });

  it("serializes a typed site resource and keeps a restricted principal out of D1", async () => {
    const db = envWithSite();
    const response = await handlePlannedResourceRoute({
      request: new Request("https://app.test/api/v1/sites/site-1"),
      env: db.env,
      principal: principal(),
      routeId: "sites.get",
      siteId: "site-1",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: { id: "site-1", sharing: { publicEnabled: false } },
    });

    const prepare = vi.fn();
    const denied = await handlePlannedResourceRoute({
      request: new Request("https://app.test/api/v1/sites/site-2"),
      env: { DB: { prepare } } as never,
      principal: principal(),
      routeId: "sites.get",
      siteId: "site-2",
    });
    expect(denied.status).toBe(404);
    expect(prepare).not.toHaveBeenCalled();
  });

  it("accepts the server-derived origin for a tracking-script read", async () => {
    const db = resourceEnv();
    const response = await handlePlannedResourceRoute({
      request: new Request(
        "https://app.test/api/v1/sites/site-1/settings/tracking-script",
      ),
      env: db.env,
      principal: principal(["site_config:read"]),
      routeId: "settings.trackingScript.get",
      siteId: "site-1",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: {
        siteId: "site-1",
        src: "https://app.test/script.js?siteId=site-1",
      },
    });
  });

  it("keeps resource service inputs HTTP-free and filters a site list by the trusted context", async () => {
    const db = resourceEnv();
    const service = createResourceApplicationService(db.env);
    const result = await service.execute(
      { teamId: "team-1", siteIds: ["site-2"] },
      "sites.list",
      { page: { limit: 100 } },
      {},
    );
    expect(result).toMatchObject({ ok: true, value: { items: [] } });
    expect(db.prepare).toHaveBeenCalledOnce();
  });

  it("paginates sites and funnels with stable keyset cursors", async () => {
    const secondSite = { ...siteRow, id: "site-2", name: "Second" };
    const secondFunnel = { ...funnelRow, id: "funnel-2", name: "Second" };
    const db = resourceEnv(undefined, {
      sites: [siteRow, secondSite],
      funnels: [funnelRow, secondFunnel],
    });
    const service = createResourceApplicationService(db.env);
    const context = { teamId: "team-1", siteIds: [] };

    const firstSites = await service.execute(
      context,
      "sites.list",
      { page: { limit: 1 } },
      {},
    );
    expect(firstSites).toMatchObject({
      ok: true,
      value: {
        items: [{ id: "site-1" }],
        pagination: {
          returned: 1,
          hasMore: true,
          nextCursor: expect.any(String),
        },
      },
    });
    if (!firstSites.ok) throw new Error("expected first site page");
    const secondSites = await service.execute(
      context,
      "sites.list",
      { page: { limit: 1, cursor: firstSites.value.pagination.nextCursor } },
      {},
    );
    expect(secondSites).toMatchObject({
      ok: true,
      value: {
        items: [{ id: "site-2" }],
        pagination: { returned: 1, hasMore: false, nextCursor: null },
      },
    });

    const firstFunnels = await service.execute(
      context,
      "funnels.list",
      { siteId: "site-1", page: { limit: 1 } },
      {},
    );
    expect(firstFunnels).toMatchObject({
      ok: true,
      value: {
        items: [
          {
            id: "funnel-1",
            links: {
              self: "/api/v1/sites/site-1/funnels/funnel-1",
              analysis: "/api/v1/sites/site-1/analytics/funnel-analysis",
            },
          },
        ],
        pagination: {
          returned: 1,
          hasMore: true,
          nextCursor: expect.any(String),
        },
      },
    });
  });

  it("maps an invalid resource cursor to HTTP 400", async () => {
    const response = await handlePlannedResourceRoute({
      request: new Request("https://app.test/api/v1/sites?limit=1&cursor=bad"),
      env: resourceEnv(undefined, { sites: [siteRow], funnels: [] }).env,
      principal: { ...principal(), siteIds: [] },
      routeId: "sites.list",
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "invalid_cursor" },
    });
  });

  it("rejects immutable settings fields and oversized mutation bodies at the HTTP boundary", async () => {
    expect(
      UpdateTrackingSettingsInputSchema.safeParse({
        siteId: "site-1",
        trackPageviews: true,
      }).success,
    ).toBe(false);
    expect(
      UpdateTrackingSettingsInputSchema.safeParse({
        siteId: "site-1",
        trackQuery: false,
      }).success,
    ).toBe(true);
    expect(
      UpdateSharingSettingsInputSchema.safeParse({
        siteId: "site-1",
        publicSlug: "team-example",
      }).success,
    ).toBe(true);
    expect(
      UpdateSharingSettingsInputSchema.safeParse({ siteId: "site-1" }).success,
    ).toBe(false);

    const immutable = await handlePlannedResourceRoute({
      request: new Request(
        "https://app.test/api/v1/sites/site-1/settings/tracking",
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ trackPageviews: true }),
        },
      ),
      env: {} as never,
      principal: principal(["site_config:write"]),
      routeId: "settings.tracking.update",
      siteId: "site-1",
    });
    expect(immutable.status).toBe(400);

    const oversized = await handlePlannedResourceRoute({
      request: new Request("https://app.test/api/v1/sites", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Example", domain: "x".repeat(70_000) }),
      }),
      env: {} as never,
      principal: principal(["site:write"]),
      routeId: "sites.create",
    });
    expect(oversized.status).toBe(413);
    await expect(oversized.json()).resolves.toMatchObject({
      error: { code: "payload_too_large" },
    });
  });

  it("merges resource settings and preserves sharing state for slug-only patches", async () => {
    const db = resourceEnv();
    const service = createResourceApplicationService(db.env);
    const context = { teamId: "team-1", siteIds: [] };

    const tracking = await service.execute(
      context,
      "settings.tracking.update",
      {
        siteId: "site-1",
        trackQuery: false,
        allowedDomains: ["example.test", "www.example.test"],
        excludedPaths: ["/admin"],
      },
      {},
    );
    expect(tracking).toMatchObject({
      ok: true,
      value: { trackQuery: true, allowedDomains: [] },
    });
    const trackingCall =
      resourceDependencies.upsertSiteTrackingConfig.mock.calls.at(-1) as [
        unknown,
        string,
        { resolveSettings?: (existing: unknown) => unknown },
      ];
    expect(trackingCall[0]).toBe(db.env);
    expect(trackingCall[1]).toBe("site-1");
    expect(trackingCall[2].resolveSettings?.(scriptSettings)).toEqual(
      expect.objectContaining({
        trackQueryParams: false,
        domainWhitelist: ["example.test", "www.example.test"],
        pathBlacklist: ["/admin"],
      }),
    );

    const sharing = await service.execute(
      context,
      "settings.sharing.update",
      { siteId: "site-1", publicSlug: "public-example" },
      {},
    );
    expect(sharing).toEqual({
      ok: true,
      value: { publicEnabled: false, publicSlug: null },
    });

    const conflict = await service.execute(
      context,
      "settings.sharing.update",
      { siteId: "site-1", publicEnabled: true, publicSlug: "taken" },
      {},
    );
    expect(conflict).toMatchObject({ ok: true });
    resourceDependencies.ensurePublicSlugAvailable.mockResolvedValueOnce(false);
    await expect(
      service.execute(
        context,
        "settings.sharing.update",
        { siteId: "site-1", publicEnabled: true, publicSlug: "taken" },
        {},
      ),
    ).resolves.toEqual({ ok: false, error: { code: "conflict" } });
  });

  it("forwards allowedDomains directly to domainWhitelist on tracking PATCH via resolveSettings", async () => {
    const db = resourceEnv();
    const service = createResourceApplicationService(db.env);
    const context = { teamId: "team-1", siteIds: [] };
    const lastResolvedSettings = (existing: unknown = scriptSettings) => {
      const call = resourceDependencies.upsertSiteTrackingConfig.mock.calls.at(
        -1,
      ) as [unknown, string, { resolveSettings?: (cur: unknown) => unknown }];
      expect(call[0]).toBe(db.env);
      expect(call[1]).toBe("site-1");
      expect(typeof call[2].resolveSettings).toBe("function");
      return call[2].resolveSettings!(existing);
    };

    await service.execute(
      context,
      "settings.tracking.update",
      {
        siteId: "site-1",
        allowedDomains: ["docs.example.test"],
      },
      {},
    );
    expect(lastResolvedSettings()).toEqual(
      expect.objectContaining({
        domainWhitelist: ["docs.example.test"],
      }),
    );

    await service.execute(
      context,
      "settings.tracking.update",
      {
        siteId: "site-1",
        allowedDomains: [
          "docs.example.test",
          "EXAMPLE.TEST",
          "https://Example.Test/",
          "blog.example.test",
        ],
      },
      {},
    );
    expect(lastResolvedSettings()).toEqual(
      expect.objectContaining({
        domainWhitelist: [
          "docs.example.test",
          "EXAMPLE.TEST",
          "https://Example.Test/",
          "blog.example.test",
        ],
      }),
    );

    await service.execute(
      context,
      "settings.tracking.update",
      {
        siteId: "site-1",
        allowedDomains: [],
      },
      {},
    );
    expect(lastResolvedSettings()).toEqual(
      expect.objectContaining({
        domainWhitelist: [],
      }),
    );

    await service.execute(
      context,
      "settings.tracking.update",
      {
        siteId: "site-1",
        trackQuery: true,
      },
      {},
    );
    expect(lastResolvedSettings()).toEqual(
      expect.objectContaining({
        domainWhitelist: undefined,
      }),
    );
  });

  it("rejects legacy allowedDomains/excludedPaths PATCH when versioned v1/v2 blocking rules govern the field and rejects non-compiling allowedDomains", async () => {
    const db = resourceEnv();
    const service = createResourceApplicationService(db.env);
    const context = { teamId: "team-1", siteIds: [] };

    for (const versionedDomains of [
      [{ version: 2, data: { domains: ["*", "-old.example.test"] } }],
      [{ version: 1, data: { domainWhitelist: ["old.example.test"] } }],
    ]) {
      resourceDependencies.upsertSiteTrackingConfig.mockImplementationOnce(
        async (
          _env: unknown,
          _siteId: string,
          input?: { resolveSettings?: (existing: unknown) => unknown },
        ) => {
          input?.resolveSettings?.({
            ...scriptSettings,
            blockingRules: versionedDomains,
          });
          return scriptSettings;
        },
      );
      await expect(
        service.execute(
          context,
          "settings.tracking.update",
          { siteId: "site-1", allowedDomains: ["new.example.test"] },
          {},
        ),
      ).resolves.toEqual({ ok: false, error: { code: "invalid_input" } });
    }

    for (const versionedPaths of [
      [{ version: 2, data: { paths: ["/secret/*"] } }],
      [{ version: 1, data: { pathBlacklist: ["/secret/*"] } }],
    ]) {
      resourceDependencies.upsertSiteTrackingConfig.mockImplementationOnce(
        async (
          _env: unknown,
          _siteId: string,
          input?: { resolveSettings?: (existing: unknown) => unknown },
        ) => {
          input?.resolveSettings?.({
            ...scriptSettings,
            blockingRules: versionedPaths,
          });
          return scriptSettings;
        },
      );
      await expect(
        service.execute(
          context,
          "settings.tracking.update",
          { siteId: "site-1", excludedPaths: ["/admin"] },
          {},
        ),
      ).resolves.toEqual({ ok: false, error: { code: "invalid_input" } });
    }

    resourceDependencies.upsertSiteTrackingConfig.mockClear();
    for (const invalidOnly of [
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
      await expect(
        service.execute(
          context,
          "settings.tracking.update",
          { siteId: "site-1", allowedDomains: invalidOnly },
          {},
        ),
      ).resolves.toEqual({ ok: false, error: { code: "invalid_input" } });
    }
    expect(
      resourceDependencies.upsertSiteTrackingConfig,
    ).not.toHaveBeenCalled();
  });

  it("executes site and funnel mutations through the resource service without HTTP state", async () => {
    const db = resourceEnv();
    const service = createResourceApplicationService(db.env);
    const context = { teamId: "team-1", siteIds: [] };

    await expect(
      service.execute(
        context,
        "sites.update",
        { siteId: "site-1", name: "Renamed", domain: "renamed.test" },
        {},
      ),
    ).resolves.toMatchObject({ ok: true, value: { id: "site-1" } });
    expect(db.runs).toHaveBeenCalled();

    await expect(
      service.execute(
        context,
        "funnels.update",
        {
          siteId: "site-1",
          funnelId: "funnel-1",
          name: "Onboarding",
          steps: [
            { id: "start", filterDsl: 'page.path eq "/"' },
            { id: "complete", filterDsl: 'event.name eq "complete"' },
          ],
        },
        {},
      ),
    ).resolves.toMatchObject({
      ok: true,
      value: { id: "funnel-1", name: "Onboarding" },
    });
    await expect(
      service.execute(
        context,
        "funnels.delete",
        { siteId: "site-1", funnelId: "funnel-1" },
        {},
      ),
    ).resolves.toEqual({ ok: true, value: undefined });

    await expect(
      service.execute(context, "sites.delete", { siteId: "site-1" }, {}),
    ).resolves.toEqual({ ok: true, value: undefined });
    expect(resourceDependencies.deleteSiteData).toHaveBeenCalledWith(
      db.env,
      "site-1",
    );
  });

  it("covers resource reads, creates, privacy merge, and execution guards", async () => {
    const db = resourceEnv();
    const service = createResourceApplicationService(db.env);
    const context = { teamId: "team-1", siteIds: [] };

    await expect(
      service.execute(context, "sites.list", { page: { limit: 100 } }, {}),
    ).resolves.toMatchObject({
      ok: true,
      value: { items: [{ id: "site-1" }] },
    });
    await expect(
      service.execute(
        context,
        "sites.create",
        {
          name: "New site",
          domain: "new.example.test",
          publicEnabled: true,
          publicSlug: "new-site",
        },
        {},
      ),
    ).resolves.toMatchObject({ ok: true, value: { id: "site-1" } });
    await expect(
      service.execute(
        { ...context, siteIds: ["other-site"] },
        "sites.create",
        { name: "Denied", domain: "denied.example.test", publicEnabled: false },
        {},
      ),
    ).resolves.toEqual({ ok: false, error: { code: "forbidden" } });

    await expect(
      service.execute(
        context,
        "settings.tracking.get",
        { siteId: "site-1" },
        {},
      ),
    ).resolves.toMatchObject({
      ok: true,
      value: { trackPageviews: true, allowedDomains: [] },
    });
    await expect(
      service.execute(
        context,
        "settings.privacy.get",
        { siteId: "site-1" },
        {},
      ),
    ).resolves.toMatchObject({
      ok: true,
      value: { anonymizeIp: true, dataRetentionDays: 180 },
    });
    await expect(
      service.execute(
        context,
        "settings.privacy.update",
        { siteId: "site-1", respectDoNotTrack: true, euMode: true },
        {},
      ),
    ).resolves.toMatchObject({ ok: true, value: { respectDoNotTrack: false } });
    await expect(
      service.execute(
        context,
        "settings.trackingScript.get",
        { siteId: "site-1", origin: "https://app.test/" },
        {},
      ),
    ).resolves.toMatchObject({
      ok: true,
      value: { src: "https://app.test/script.js?siteId=site-1" },
    });

    await expect(
      service.execute(
        context,
        "funnels.list",
        { siteId: "site-1", page: { limit: 100 } },
        {},
      ),
    ).resolves.toMatchObject({
      ok: true,
      value: { items: [{ id: "funnel-1" }] },
    });
    await expect(
      service.execute(
        context,
        "funnels.create",
        {
          siteId: "site-1",
          name: "New funnel",
          filterDslVersion: 1,
          progressionScope: "session",
          conversionWindowMs: null,
          steps: [
            { id: "start", filterDsl: 'page.path eq "/"' },
            { id: "signup", filterDsl: 'event.name eq "signup"' },
          ],
        },
        {},
      ),
    ).resolves.toMatchObject({ ok: true, value: { name: "New funnel" } });
    await expect(
      service.execute(
        context,
        "funnels.get",
        { siteId: "site-1", funnelId: "funnel-1" },
        {},
      ),
    ).resolves.toMatchObject({ ok: true, value: { id: "funnel-1" } });

    const controller = new AbortController();
    controller.abort();
    await expect(
      service.execute(
        context,
        "sites.get",
        { siteId: "site-1" },
        { signal: controller.signal },
      ),
    ).resolves.toEqual({ ok: false, error: { code: "internal_error" } });
    await expect(
      service.execute(
        context,
        "sites.get",
        { siteId: "site-1" },
        { deadlineMs: Date.now() - 1 },
      ),
    ).resolves.toEqual({ ok: false, error: { code: "internal_error" } });
  });

  it("keeps resource transport failures and JSON negotiation outside D1", async () => {
    const unsupportedEncoding = await handlePlannedResourceRoute({
      request: new Request("https://app.test/api/v1/sites/site-1", {
        headers: { "content-encoding": "gzip" },
      }),
      env: {} as never,
      principal: principal(),
      routeId: "sites.get",
      siteId: "site-1",
    });
    expect(unsupportedEncoding.status).toBe(415);

    const unacceptable = await handlePlannedResourceRoute({
      request: new Request("https://app.test/api/v1/sites/site-1", {
        headers: { accept: "text/html" },
      }),
      env: {} as never,
      principal: principal(),
      routeId: "sites.get",
      siteId: "site-1",
    });
    expect(unacceptable.status).toBe(406);

    const compatible = await handlePlannedResourceRoute({
      request: new Request("https://app.test/api/v1/sites/site-1", {
        headers: { accept: "text/html, application/json; q=0.9" },
      }),
      env: envWithSite().env,
      principal: principal(),
      routeId: "sites.get",
      siteId: "site-1",
    });
    expect(compatible.status).toBe(200);

    const malformed = await handlePlannedResourceRoute({
      request: new Request("https://app.test/api/v1/sites", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
      env: {} as never,
      principal: principal(["site:write"]),
      routeId: "sites.create",
    });
    expect(malformed.status).toBe(400);
  });

  it("maps missing resources returned by the application service to the public 404", async () => {
    const response = await handlePlannedResourceRoute({
      request: new Request("https://app.test/api/v1/sites/site-1"),
      env: resourceEnv({ site: null, funnel: null }).env,
      principal: principal(),
      routeId: "sites.get",
      siteId: "site-1",
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "resource_not_found" },
    });
  });

  it("contains defensive service failures for missing rows, conflicting slugs, and invalid funnels", async () => {
    const context = { teamId: "team-1", siteIds: [] };
    const db = resourceEnv();
    const service = createResourceApplicationService(db.env);

    resourceDependencies.ensurePublicSlugAvailable.mockResolvedValueOnce(false);
    await expect(
      service.execute(
        context,
        "sites.create",
        {
          name: "Conflicting site",
          domain: "conflict.example.test",
          publicEnabled: true,
          publicSlug: "taken",
        },
        {},
      ),
    ).resolves.toEqual({ ok: false, error: { code: "conflict" } });

    await expect(
      service.execute(
        context,
        "settings.sharing.get",
        { siteId: "site-1" },
        {},
      ),
    ).resolves.toMatchObject({
      ok: true,
      value: { publicEnabled: false, publicSlug: null },
    });

    const missing = createResourceApplicationService(
      resourceEnv({ site: null, funnel: null }).env,
    );
    await expect(
      missing.execute(context, "sites.get", { siteId: "site-1" }, {}),
    ).resolves.toEqual({ ok: false, error: { code: "not_found" } });
    await expect(
      missing.execute(
        context,
        "funnels.get",
        { siteId: "site-1", funnelId: "funnel-1" },
        {},
      ),
    ).resolves.toEqual({ ok: false, error: { code: "not_found" } });

    const malformedFunnel = createResourceApplicationService(
      resourceEnv({
        site: siteRow,
        funnel: { ...funnelRow, config_json: "not json" },
      }).env,
    );
    await expect(
      malformedFunnel.execute(
        context,
        "funnels.update",
        { siteId: "site-1", funnelId: "funnel-1" } as never,
        {},
      ),
    ).resolves.toEqual({ ok: false, error: { code: "internal_error" } });

    const failingDatabase = resourceEnv();
    failingDatabase.prepare.mockImplementationOnce(() => {
      throw new Error("database unavailable");
    });
    await expect(
      createResourceApplicationService(failingDatabase.env).execute(
        context,
        "sites.get",
        { siteId: "site-1" },
        {},
      ),
    ).resolves.toEqual({ ok: false, error: { code: "internal_error" } });
  });

  it("requires an actual mutable field for every PATCH contract", () => {
    expect(UpdateSiteInputSchema.safeParse({ siteId: "site-1" }).success).toBe(
      false,
    );
    for (const patch of [
      { name: "Renamed" },
      { domain: "renamed.example.test" },
      { publicEnabled: true },
      { publicSlug: "public-example" },
    ]) {
      expect(
        UpdateSiteInputSchema.safeParse({ siteId: "site-1", ...patch }).success,
      ).toBe(true);
    }
    for (const patch of [
      { trackQuery: false },
      { trackHash: false },
      { trackWebVitals: false },
      { autoTrackOutboundLinks: true },
      { trackingStrength: "weak" },
      { allowedDomains: ["example.test"] },
      { excludedPaths: ["/admin"] },
    ]) {
      expect(
        UpdateTrackingSettingsInputSchema.safeParse({
          siteId: "site-1",
          ...patch,
        }).success,
      ).toBe(true);
    }
    expect(
      UpdatePrivacySettingsInputSchema.safeParse({ siteId: "site-1" }).success,
    ).toBe(false);
    expect(
      UpdatePrivacySettingsInputSchema.safeParse({
        siteId: "site-1",
        respectDoNotTrack: false,
      }).success,
    ).toBe(true);
    expect(
      UpdatePrivacySettingsInputSchema.safeParse({
        siteId: "site-1",
        euMode: false,
      }).success,
    ).toBe(true);
    expect(
      UpdateFunnelInputSchema.safeParse({
        siteId: "site-1",
        funnelId: "funnel-1",
      }).success,
    ).toBe(false);
    expect(
      UpdateFunnelInputSchema.safeParse({
        siteId: "site-1",
        funnelId: "funnel-1",
        name: "Renamed",
      }).success,
    ).toBe(true);
  });

  it("fails closed for unauthorized IDs and missing post-mutation reads", async () => {
    const context = { teamId: "team-1", siteIds: ["site-2"] };
    const service = createResourceApplicationService(resourceEnv().env);
    await expect(
      service.execute(context, "sites.get", { siteId: "site-1" }, {}),
    ).resolves.toEqual({ ok: false, error: { code: "not_found" } });

    resourceDependencies.createSiteWithDefaultSettings.mockResolvedValueOnce(
      "created-site",
    );
    const missingRead = createResourceApplicationService(
      resourceEnv({ site: null, funnel: null }).env,
    );
    await expect(
      missingRead.execute(
        { teamId: "team-1", siteIds: [] },
        "sites.create",
        {
          name: "Created but unreadable",
          domain: "created.example.test",
          publicEnabled: false,
        },
        {},
      ),
    ).resolves.toEqual({ ok: false, error: { code: "internal_error" } });
  });

  it("preserves explicit false settings and normalizes default settings reads", async () => {
    const db = resourceEnv();
    resourceDependencies.readSiteTrackingConfig.mockResolvedValueOnce(null);
    resourceDependencies.upsertSiteScriptSettings.mockResolvedValueOnce({
      ...scriptSettings,
      trackingStrength: "weak",
      respectPrivacySignals: true,
    });
    const service = createResourceApplicationService(db.env);
    const context = { teamId: "team-1", siteIds: [] };

    await expect(
      service.execute(
        context,
        "settings.tracking.get",
        { siteId: "site-1" },
        {},
      ),
    ).resolves.toMatchObject({ ok: true, value: { trackQuery: true } });
    await expect(
      service.execute(
        context,
        "settings.privacy.update",
        { siteId: "site-1", respectDoNotTrack: false, euMode: false },
        {},
      ),
    ).resolves.toMatchObject({
      ok: true,
      value: { respectDoNotTrack: true, euMode: true },
    });
    expect(resourceDependencies.upsertSiteScriptSettings).toHaveBeenCalledWith(
      db.env,
      "site-1",
      expect.objectContaining({
        siteDomain: "example.test",
        resolveSettings: expect.any(Function),
      }),
    );
    const firstPrivacyCall =
      resourceDependencies.upsertSiteScriptSettings.mock.calls.at(-1)?.[2] as {
        resolveSettings: (existing: typeof scriptSettings | null) => unknown;
      };
    expect(firstPrivacyCall.resolveSettings(null)).toEqual({
      respectPrivacySignals: false,
      trackingStrength: "smart",
    });
  });

  it("maps euMode: false safely across trackingStrength states, preserves default v1 response compatibility, and supports opt-in includeDetails", async () => {
    const db = resourceEnv();
    const service = createResourceApplicationService(db.env);
    const context = { teamId: "team-1", siteIds: [] };
    // Exact released v1 strict client response schema (5 fields only, no extra keys).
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
    const CurrentStrictPrivacySettingsEnvelopeSchema =
      apiV1SuccessEnvelopeSchema(PrivacySettingsSchema);

    expect(
      GetPrivacySettingsInputSchema.safeParse({
        siteId: "site-1",
        includeDetails: true,
      }).success,
    ).toBe(true);
    expect(
      UpdatePrivacySettingsBodySchema.safeParse({
        trackingStrength: "strong",
      }).success,
    ).toBe(true);
    // Request body schema must not accept query params or read-only response fields.
    for (const invalidBody of [
      { respectDoNotTrack: true, includeDetails: true },
      { respectDoNotTrack: true, anonymizeIp: true },
      {
        respectDoNotTrack: true,
        visitorIdentificationMode: "daily_server_hash",
      },
      { respectDoNotTrack: true, trafficRetentionPolicy: "indefinite" },
    ]) {
      expect(
        UpdatePrivacySettingsBodySchema.safeParse(invalidBody).success,
      ).toBe(false);
    }
    expect(
      UpdatePrivacySettingsInputSchema.safeParse({
        siteId: "site-1",
        trackingStrength: "strong",
      }).success,
    ).toBe(true);
    expect(
      UpdatePrivacySettingsInputSchema.safeParse({
        siteId: "site-1",
        euMode: true,
        trackingStrength: "weak",
      }).success,
    ).toBe(true);
    expect(
      UpdatePrivacySettingsInputSchema.safeParse({
        siteId: "site-1",
        euMode: false,
        trackingStrength: "smart",
      }).success,
    ).toBe(true);
    expect(
      UpdatePrivacySettingsInputSchema.safeParse({
        siteId: "site-1",
        euMode: false,
        trackingStrength: "strong",
      }).success,
    ).toBe(true);
    for (const conflicting of [
      { siteId: "site-1", euMode: true, trackingStrength: "smart" },
      { siteId: "site-1", euMode: true, trackingStrength: "strong" },
      { siteId: "site-1", euMode: false, trackingStrength: "weak" },
    ]) {
      expect(
        UpdatePrivacySettingsInputSchema.safeParse(conflicting).success,
      ).toBe(false);
    }

    const cases = [
      {
        current: "weak" as const,
        expectedStrength: "smart" as const,
        expectedMode: "eu_daily_hash_non_eu_local_storage" as const,
      },
      {
        current: "smart" as const,
        expectedStrength: "smart" as const,
        expectedMode: "eu_daily_hash_non_eu_local_storage" as const,
      },
      {
        current: "strong" as const,
        expectedStrength: "strong" as const,
        expectedMode: "persistent_local_storage" as const,
      },
    ];

    // Default v1 responses (no includeDetails) omit additive fields for old strict clients.
    resourceDependencies.readSiteTrackingConfig.mockClear();
    for (const testCase of cases) {
      resourceDependencies.upsertSiteScriptSettings.mockResolvedValueOnce({
        ...scriptSettings,
        trackingStrength: testCase.expectedStrength,
      });

      const updated = await service.execute(
        context,
        "settings.privacy.update",
        { siteId: "site-1", euMode: false },
        {},
      );
      expect(updated).toEqual({
        ok: true,
        value: {
          respectDoNotTrack: false,
          anonymizeIp: true,
          euMode: false,
          visitorTokenMode: "daily",
          dataRetentionDays: 180,
        },
      });
      expect(
        resourceDependencies.upsertSiteScriptSettings,
      ).toHaveBeenLastCalledWith(
        expect.anything(),
        "site-1",
        expect.objectContaining({
          siteDomain: "example.test",
          resolveSettings: expect.any(Function),
        }),
      );
      const lastCall =
        resourceDependencies.upsertSiteScriptSettings.mock.calls.at(
          -1,
        )?.[2] as {
          resolveSettings: (
            existing:
              | (Omit<typeof scriptSettings, "trackingStrength"> & {
                  trackingStrength: "strong" | "smart" | "weak";
                })
              | null,
          ) => unknown;
        };
      expect(
        lastCall.resolveSettings({
          ...scriptSettings,
          trackingStrength: testCase.current,
        }),
      ).toEqual({ trackingStrength: testCase.expectedStrength });
    }
    expect(resourceDependencies.readSiteTrackingConfig).not.toHaveBeenCalled();

    // Opt-in includeDetails: true returns trackingStrength, visitorIdentificationMode, and trafficRetentionPolicy.
    resourceDependencies.readSiteTrackingConfig.mockResolvedValueOnce({
      ...scriptSettings,
      trackingStrength: "weak",
    });
    await expect(
      service.execute(
        context,
        "settings.privacy.get",
        { siteId: "site-1", includeDetails: true },
        {},
      ),
    ).resolves.toEqual({
      ok: true,
      value: {
        respectDoNotTrack: false,
        anonymizeIp: true,
        euMode: true,
        trackingStrength: "weak",
        visitorIdentificationMode: "daily_server_hash",
        trafficRetentionPolicy: "indefinite",
        visitorTokenMode: "daily",
        dataRetentionDays: 180,
      },
    });

    resourceDependencies.upsertSiteScriptSettings.mockResolvedValueOnce({
      ...scriptSettings,
      trackingStrength: "strong",
    });
    await expect(
      service.execute(
        context,
        "settings.privacy.update",
        { siteId: "site-1", trackingStrength: "strong", includeDetails: true },
        {},
      ),
    ).resolves.toEqual({
      ok: true,
      value: {
        respectDoNotTrack: false,
        anonymizeIp: true,
        euMode: false,
        trackingStrength: "strong",
        visitorIdentificationMode: "persistent_local_storage",
        trafficRetentionPolicy: "indefinite",
        visitorTokenMode: "daily",
        dataRetentionDays: 180,
      },
    });

    // HTTP compatibility: old strict v1 client -> new server (default GET and PATCH without includeDetails).
    resourceDependencies.readSiteTrackingConfig.mockResolvedValueOnce({
      ...scriptSettings,
      trackingStrength: "smart",
    });
    const defaultGetResponse = await handlePlannedResourceRoute({
      routeId: "settings.privacy.get",
      request: new Request(
        "https://api.test/api/v1/sites/site-1/settings/privacy",
      ),
      env: db.env,
      principal: principal(["site_config:read"]),
      siteId: "site-1",
    });
    expect(defaultGetResponse.status).toBe(200);
    const defaultGetPayload = await defaultGetResponse.json();
    expect(
      ReleasedV1StrictPrivacySettingsEnvelopeSchema.safeParse(defaultGetPayload)
        .success,
    ).toBe(true);
    expect(
      CurrentStrictPrivacySettingsEnvelopeSchema.safeParse(defaultGetPayload)
        .success,
    ).toBe(true);

    resourceDependencies.upsertSiteScriptSettings.mockResolvedValueOnce({
      ...scriptSettings,
      trackingStrength: "smart",
    });
    const defaultPatchResponse = await handlePlannedResourceRoute({
      routeId: "settings.privacy.update",
      request: new Request(
        "https://api.test/api/v1/sites/site-1/settings/privacy",
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ euMode: false }),
        },
      ),
      env: db.env,
      principal: principal(["site_config:write"]),
      siteId: "site-1",
    });
    expect(defaultPatchResponse.status).toBe(200);
    const defaultPatchPayload = await defaultPatchResponse.json();
    expect(
      ReleasedV1StrictPrivacySettingsEnvelopeSchema.safeParse(
        defaultPatchPayload,
      ).success,
    ).toBe(true);
    expect(
      resourceDependencies.upsertSiteScriptSettings,
    ).toHaveBeenLastCalledWith(
      expect.anything(),
      "site-1",
      expect.objectContaining({
        siteDomain: "example.test",
        resolveSettings: expect.any(Function),
      }),
    );
    const defaultPatchCall =
      resourceDependencies.upsertSiteScriptSettings.mock.calls.at(-1)?.[2] as {
        resolveSettings: (existing: typeof scriptSettings | null) => unknown;
      };
    expect(
      defaultPatchCall.resolveSettings({
        ...scriptSettings,
        trackingStrength: "smart",
      }),
    ).toEqual({ trackingStrength: "smart" });

    // HTTP opt-in: ?includeDetails=true returns extended metadata (accepted by current strict schema, rejected by old strict schema).
    resourceDependencies.readSiteTrackingConfig.mockResolvedValueOnce({
      ...scriptSettings,
      trackingStrength: "smart",
    });
    const detailedGetResponse = await handlePlannedResourceRoute({
      routeId: "settings.privacy.get",
      request: new Request(
        "https://api.test/api/v1/sites/site-1/settings/privacy?includeDetails=true",
      ),
      env: db.env,
      principal: principal(["site_config:read"]),
      siteId: "site-1",
    });
    expect(detailedGetResponse.status).toBe(200);
    const detailedGetPayload = await detailedGetResponse.json();
    expect(
      CurrentStrictPrivacySettingsEnvelopeSchema.parse(detailedGetPayload).data,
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
      ReleasedV1StrictPrivacySettingsEnvelopeSchema.safeParse(
        detailedGetPayload,
      ).success,
    ).toBe(false);

    // Explicit ?includeDetails=false preserves default 5-field response.
    resourceDependencies.readSiteTrackingConfig.mockResolvedValueOnce({
      ...scriptSettings,
      trackingStrength: "smart",
    });
    const explicitFalseResponse = await handlePlannedResourceRoute({
      routeId: "settings.privacy.get",
      request: new Request(
        "https://api.test/api/v1/sites/site-1/settings/privacy?includeDetails=false",
      ),
      env: db.env,
      principal: principal(["site_config:read"]),
      siteId: "site-1",
    });
    expect(explicitFalseResponse.status).toBe(200);
    expect(
      ReleasedV1StrictPrivacySettingsEnvelopeSchema.safeParse(
        await explicitFalseResponse.json(),
      ).success,
    ).toBe(true);

    // Invalid includeDetails query value and includeDetails inside PATCH JSON body are rejected.
    const invalidQueryResponse = await handlePlannedResourceRoute({
      routeId: "settings.privacy.get",
      request: new Request(
        "https://api.test/api/v1/sites/site-1/settings/privacy?includeDetails=yes",
      ),
      env: db.env,
      principal: principal(["site_config:read"]),
      siteId: "site-1",
    });
    expect(invalidQueryResponse.status).toBe(400);

    const bodyQueryLeakResponse = await handlePlannedResourceRoute({
      routeId: "settings.privacy.update",
      request: new Request(
        "https://api.test/api/v1/sites/site-1/settings/privacy",
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            respectDoNotTrack: true,
            includeDetails: true,
          }),
        },
      ),
      env: db.env,
      principal: principal(["site_config:write"]),
      siteId: "site-1",
    });
    expect(bodyQueryLeakResponse.status).toBe(400);
  });

  it("reports refused settings as invalid input, not a server error", async () => {
    const service = createResourceApplicationService(resourceEnv().env);
    const update = () =>
      service.execute(
        { teamId: "team-1", siteIds: ["site-1"] },
        "settings.tracking.update",
        { siteId: "site-1", trackQuery: false },
        {},
      );
    for (const refused of [
      new InertQueryRulesError(),
      new PluginSettingsError("outbound", "invalid settings"),
    ]) {
      resourceDependencies.upsertSiteTrackingConfig.mockRejectedValueOnce(
        refused,
      );
      await expect(update()).resolves.toMatchObject({
        ok: false,
        error: { code: "invalid_input" },
      });
    }
    resourceDependencies.upsertSiteTrackingConfig.mockRejectedValueOnce(
      new Error("KV unavailable"),
    );
    await expect(update()).resolves.toMatchObject({
      ok: false,
      error: { code: "internal_error" },
    });
  });

  it("covers optional resource mutation fields without widening their contract", async () => {
    const db = resourceEnv();
    const service = createResourceApplicationService(db.env);
    const context = { teamId: "team-1", siteIds: [] };

    await expect(
      service.execute(
        context,
        "sites.create",
        {
          name: "Private site",
          domain: "private.example.test",
          publicEnabled: false,
        },
        {},
      ),
    ).resolves.toMatchObject({ ok: true, value: { id: "site-1" } });
    await expect(
      service.execute(
        context,
        "sites.create",
        {
          name: "Public site",
          domain: "public.example.test",
          publicEnabled: true,
        },
        {},
      ),
    ).resolves.toMatchObject({ ok: true, value: { id: "site-1" } });
    await expect(
      service.execute(
        context,
        "sites.update",
        { siteId: "site-1", publicEnabled: true },
        {},
      ),
    ).resolves.toMatchObject({ ok: true, value: { id: "site-1" } });
    await expect(
      service.execute(
        context,
        "sites.update",
        { siteId: "site-1", publicEnabled: false },
        {},
      ),
    ).resolves.toMatchObject({ ok: true, value: { id: "site-1" } });
    await expect(
      service.execute(
        context,
        "sites.update",
        { siteId: "site-1", name: "Name only" },
        {},
      ),
    ).resolves.toMatchObject({ ok: true, value: { id: "site-1" } });

    for (const trackWebVitals of [true, false]) {
      await expect(
        service.execute(
          context,
          "settings.tracking.update",
          { siteId: "site-1", trackWebVitals },
          {},
        ),
      ).resolves.toMatchObject({ ok: true });
    }
    await expect(
      service.execute(
        context,
        "settings.privacy.update",
        { siteId: "site-1", respectDoNotTrack: true },
        {},
      ),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      service.execute(
        context,
        "settings.privacy.update",
        { siteId: "site-1", euMode: true },
        {},
      ),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      service.execute(
        context,
        "settings.sharing.update",
        { siteId: "site-1", publicEnabled: true },
        {},
      ),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      service.execute(
        context,
        "funnels.update",
        {
          siteId: "site-1",
          funnelId: "funnel-1",
          steps: [
            { id: "start", filterDsl: 'page.path eq "/"' },
            { id: "signup", filterDsl: 'event.name eq "signup"' },
          ],
        },
        {},
      ),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      service.execute(
        context,
        "funnels.update",
        { siteId: "site-1" } as never,
        {},
      ),
    ).resolves.toEqual({ ok: false, error: { code: "not_found" } });
    await expect(
      createResourceApplicationService(
        resourceEnv({ site: siteRow, funnel: null }).env,
      ).execute(
        context,
        "funnels.get",
        { siteId: "site-1", funnelId: "missing" },
        {},
      ),
    ).resolves.toEqual({ ok: false, error: { code: "not_found" } });
  });
});
