// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import type { Env } from "@/lib/edge/types";
import {
  canUse,
  extra,
  requiredScopes,
  resourceOperationScope,
} from "@/lib/mcp/operations";
import {
  createManagedSite,
  readManagedSite,
  readTrackingSettings,
  readTrackingSetup,
  updateManagedSite,
  updateTrackingSettings,
} from "@/lib/mcp/site-resource";
import type { ResolvedGrantAccess } from "@/lib/oauth/grant-access";
import {
  initialScopeSelection,
  permitted,
  supported,
  validScopes,
} from "@/lib/oauth/scopes";
import { pluginSettings } from "@/test/plugins";

const { execute, readConfig, readVersioned, upsertVersioned, siteVersionRow } =
  vi.hoisted(() => ({
    execute: vi.fn(),
    readConfig: vi.fn(),
    readVersioned: vi.fn(),
    upsertVersioned: vi.fn(),
    siteVersionRow: vi.fn().mockResolvedValue({ site_version: 1 }),
  }));
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    createDatabaseRuntime: () => ({ first: siteVersionRow }),
  };
});
vi.mock(
  "@/lib/api-v1/resources/application-service",
  async (importOriginal) => {
    const actual = (await importOriginal()) as object;
    return {
      ...actual,
      createResourceApplicationService: () => ({ execute }),
      siteVersion: vi.fn(async () => "site-version"),
    };
  },
);
vi.mock("@/lib/edge/sites/settings-store", async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    readSiteTrackingConfigDirect: readConfig,
    readSiteTrackingConfigVersioned: readVersioned,
    upsertSiteTrackingConfigVersioned: upsertVersioned,
  };
});
const env = {} as Env;
const principal: ResolvedGrantAccess = {
  kind: "oauth",
  grantId: "g",
  userId: "u",
  teamId: "t",
  siteIds: ["s"],
  scopes: [
    "analytics:read",
    "site:read",
    "site:write",
    "tracking:read",
    "tracking:write",
  ],
};
const signal = new AbortController().signal;

describe("MCP site management read scopes", () => {
  it("does not require analysis permissions for management reads", () => {
    expect(canUse("get_resource", principal)).toBe(true);
    expect(canUse("save_resource", principal)).toBe(false);
    expect(canUse("get_tracking_setup", principal)).toBe(true);
    expect(canUse("verify_tracking", principal)).toBe(true);
    expect(
      requiredScopes(
        resourceOperationScope("get_resource", {
          type: "site",
          includeConfig: true,
        }),
      ),
    ).toEqual(["analytics:read", "site:read"]);
    expect(resourceOperationScope("get_resource", { type: "site" })).toBe(
      "site:read",
    );
    expect(
      resourceOperationScope("get_resource", {
        type: "dashboard",
        includeConfig: true,
      }),
    ).toBe("analysis:read");
    expect(
      resourceOperationScope("get_resource", { type: "tracking_settings" }),
    ).toBe("tracking:read");
    expect(
      canUse("get_tracking_setup", {
        kind: "apiKey",
        scopes: principal.scopes,
      }),
    ).toBe(false);
    expect(
      canUse("get_tracking_setup", {
        kind: "oauth",
        scopes: ["analytics:read"],
      }),
    ).toBe(false);
  });

  it("uses explicit consent and preserves existing grants", () => {
    expect(validScopes("analytics:read analysis:read")).toBe(true);
    expect(validScopes(principal.scopes.join(" "))).toBe(true);
    expect(initialScopeSelection(["tracking:read"], supported, false)).toBe(
      "analytics:read tracking:read",
    );
    expect(permitted(principal.scopes.join(" "), "member", "user")).toEqual([
      "analytics:read",
      "site:read",
      "tracking:read",
    ]);
  });

  it("uses strict schemas for the new tools", () => {
    expect(
      extra.get_tracking_setup.schema.safeParse({
        subject: { type: "site", id: "s" },
        origin: "https://attacker.example",
      }).success,
    ).toBe(false);
    expect(
      extra.verify_tracking.schema.safeParse({
        subject: { type: "team", id: "t" },
      }).success,
    ).toBe(false);
    expect(
      extra.get_resource.schema.safeParse({
        type: "tracking_settings",
        subject: { type: "site", id: "s" },
        id: "s",
      }).success,
    ).toBe(true);
  });
});

describe("shared site management reads", () => {
  it("rejects out-of-scope sites and untrusted origins", async () => {
    execute.mockClear();
    readConfig.mockClear();
    readVersioned.mockReset();
    upsertVersioned.mockReset();
    await expect(
      readManagedSite(env, principal, "other", signal),
    ).rejects.toThrow("denied");
    await expect(readTrackingSettings(env, principal, "other")).rejects.toThrow(
      "denied",
    );
    await expect(
      readTrackingSetup(env, principal, "s", "http://example.org", signal),
    ).rejects.toThrow("unavailable");
    expect(execute).not.toHaveBeenCalled();
    expect(readConfig).not.toHaveBeenCalled();
    expect(readVersioned).not.toHaveBeenCalled();
  });

  it("reuses the public API service with an explicit site restriction", async () => {
    execute.mockResolvedValueOnce({
      ok: true,
      value: { id: "s", name: "Example" },
    });
    await expect(
      readManagedSite(env, principal, "s", signal),
    ).resolves.toMatchObject({
      data: { id: "s", name: "Example" },
      version: expect.any(String),
    });
    expect(execute).toHaveBeenLastCalledWith(
      { teamId: "t", siteIds: ["s"] },
      "sites.get",
      { siteId: "s" },
      { signal },
    );
    execute.mockResolvedValueOnce({
      ok: true,
      value: {
        siteId: "s",
        src: "https://example.org/script.js?siteId=s",
        snippet: "<script defer></script>",
      },
    });
    await expect(
      readTrackingSetup(env, principal, "s", "https://example.org", signal),
    ).resolves.toMatchObject({ data: { type: "script", siteId: "s" } });
    expect(execute).toHaveBeenLastCalledWith(
      { teamId: "t", siteIds: ["s"] },
      "settings.trackingScript.get",
      { siteId: "s", origin: "https://example.org" },
      { signal },
    );
    readVersioned.mockResolvedValueOnce({ data: null, version: null });
    await expect(readTrackingSettings(env, principal, "s")).resolves.toEqual({
      data: null,
      version: null,
    });
  });
});

describe("site mutation service failure boundaries", () => {
  it("rejects scoped site creation and missing or cancelled execution keys", async () => {
    const data = { name: "Example", domain: "example.org" };
    const wholeTeam = { ...principal, siteIds: [] };
    await expect(
      createManagedSite(
        env,
        principal,
        { data, dryRun: false, idempotencyKey: "retry-001" },
        signal,
      ),
    ).rejects.toThrow("denied");
    await expect(
      createManagedSite(env, wholeTeam, { data, dryRun: false }, signal),
    ).rejects.toThrow("invalid_input");
    await expect(
      createManagedSite(
        env,
        wholeTeam,
        { data, dryRun: false, idempotencyKey: "retry-001" },
        AbortSignal.abort(),
      ),
    ).rejects.toThrow("cancelled");
  });

  it("validates target IDs, write permission and visible tracking versions before writing", async () => {
    const settings = {
      id: "s",
      type: "privacy" as const,
      data: { euMode: true },
      expectedVersion: "v1",
      dryRun: false,
    };
    const metadata = {
      id: "s",
      data: { name: "Updated" },
      expectedVersion: "site-version",
      dryRun: false,
    };
    const readOnly = {
      ...principal,
      scopes: ["analytics:read", "site:read", "tracking:read"],
    };
    upsertVersioned.mockClear();
    await expect(
      updateTrackingSettings(env, principal, "s", { ...settings, id: "other" }),
    ).rejects.toThrow("invalid_input");
    await expect(
      updateTrackingSettings(env, readOnly, "s", settings),
    ).rejects.toThrow("denied");
    readVersioned.mockResolvedValueOnce({ data: null, version: null });
    await expect(
      updateTrackingSettings(env, principal, "s", settings),
    ).rejects.toThrow("conflict");
    readVersioned.mockResolvedValueOnce({
      data: { siteDomain: "example.org" },
      version: "v1",
    });
    await expect(
      updateTrackingSettings(
        env,
        principal,
        "s",
        settings,
        AbortSignal.abort(),
      ),
    ).rejects.toThrow("cancelled");
    expect(upsertVersioned).not.toHaveBeenCalled();
    await expect(
      updateManagedSite(
        env,
        principal,
        "s",
        { ...metadata, id: "other" },
        signal,
      ),
    ).rejects.toThrow("invalid_input");
    await expect(
      updateManagedSite(env, readOnly, "s", metadata, signal),
    ).rejects.toThrow("denied");
    for (const code of ["conflict", "not_found"]) {
      execute
        .mockResolvedValueOnce({
          ok: true,
          value: {
            id: "s",
            sharing: { publicEnabled: false, publicSlug: null },
          },
        })
        .mockResolvedValueOnce({ ok: false, error: { code } });
      await expect(
        updateManagedSite(env, principal, "s", metadata, signal),
      ).rejects.toThrow(code === "conflict" ? "conflict" : "unavailable");
    }
  });

  it("reports missing site revisions or failed script setup as unavailable", async () => {
    execute.mockResolvedValueOnce({ ok: true, value: { id: "s" } });
    siteVersionRow.mockResolvedValueOnce(null);
    await expect(readManagedSite(env, principal, "s", signal)).rejects.toThrow(
      "unavailable",
    );
    execute.mockResolvedValueOnce({ ok: false, error: { code: "not_found" } });
    await expect(readManagedSite(env, principal, "s", signal)).rejects.toThrow(
      "unavailable",
    );
    execute.mockResolvedValueOnce({ ok: false, error: { code: "not_found" } });
    await expect(
      readTrackingSetup(env, principal, "s", "https://example.org", signal),
    ).rejects.toThrow("unavailable");
  });

  it("maps euMode: false safely across trackingStrength states and rejects conflicting privacy patches", async () => {
    const baseConfig = {
      siteId: "s",
      siteDomain: "example.org",
      allowedHostnames: ["example.org"],
      trackQueryParams: true,
      trackHash: true,
      domainWhitelist: [],
      pathBlacklist: [],
      respectPrivacySignals: false,
      botProtectionEnabled: true,
      hostingProxyBlockingEnabled: false,
      plugins: pluginSettings(),
    };

    for (const conflicting of [
      { euMode: true, trackingStrength: "smart" },
      { euMode: true, trackingStrength: "strong" },
      { euMode: false, trackingStrength: "weak" },
    ]) {
      expect(
        extra.update_site_settings.schema.safeParse({
          subject: { type: "site", id: "s" },
          id: "s",
          type: "privacy",
          expectedVersion: "v1",
          dryRun: false,
          data: conflicting,
        }).success,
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

    for (const testCase of cases) {
      readVersioned.mockResolvedValueOnce({
        data: { ...baseConfig, trackingStrength: testCase.current },
        version: "v1",
      });
      upsertVersioned.mockResolvedValueOnce({
        data: { ...baseConfig, trackingStrength: testCase.expectedStrength },
        version: "v2",
      });
      const result = await updateTrackingSettings(env, principal, "s", {
        id: "s",
        type: "privacy",
        data: { euMode: false },
        expectedVersion: "v1",
        dryRun: false,
      });
      expect(upsertVersioned).toHaveBeenLastCalledWith(
        env,
        "s",
        {
          siteDomain: "example.org",
          settings: { trackingStrength: testCase.expectedStrength },
        },
        "v1",
      );
      expect(result).toEqual({
        data: {
          respectDoNotTrack: false,
          anonymizeIp: true,
          euMode: false,
          trackingStrength: testCase.expectedStrength,
          visitorIdentificationMode: testCase.expectedMode,
          trafficRetentionPolicy: "indefinite",
          visitorTokenMode: "daily",
          dataRetentionDays: 180,
        },
        version: "v2",
      });
    }

    readVersioned.mockResolvedValueOnce({
      data: { ...baseConfig, trackingStrength: "smart" },
      version: "v2",
    });
    upsertVersioned.mockResolvedValueOnce({
      data: { ...baseConfig, trackingStrength: "strong" },
      version: "v3",
    });
    const explicit = await updateTrackingSettings(env, principal, "s", {
      id: "s",
      type: "privacy",
      data: { trackingStrength: "strong" },
      expectedVersion: "v2",
      dryRun: false,
    });
    expect(upsertVersioned).toHaveBeenLastCalledWith(
      env,
      "s",
      {
        siteDomain: "example.org",
        settings: { trackingStrength: "strong" },
      },
      "v2",
    );
    expect(explicit).toMatchObject({
      data: {
        euMode: false,
        trackingStrength: "strong",
        visitorIdentificationMode: "persistent_local_storage",
        trafficRetentionPolicy: "indefinite",
        visitorTokenMode: "daily",
        dataRetentionDays: 180,
      },
      version: "v3",
    });

    // MCP readTrackingSettings returns full extended privacy metadata.
    readVersioned.mockResolvedValueOnce({
      data: { ...baseConfig, trackingStrength: "smart" },
      version: "v3",
    });
    const readResult = await readTrackingSettings(env, principal, "s");
    expect(readResult).toMatchObject({
      data: {
        privacy: {
          respectDoNotTrack: false,
          anonymizeIp: true,
          euMode: false,
          trackingStrength: "smart",
          visitorIdentificationMode: "eu_daily_hash_non_eu_local_storage",
          trafficRetentionPolicy: "indefinite",
          visitorTokenMode: "daily",
          dataRetentionDays: 180,
        },
      },
      version: "v3",
    });

    // Dry-run preview emits relatedChanges when euMode is patched, but NOT when only trackingStrength is patched.
    readVersioned.mockResolvedValueOnce({
      data: { ...baseConfig, trackingStrength: "weak" },
      version: "v3",
    });
    const euModePreview = await updateTrackingSettings(env, principal, "s", {
      id: "s",
      type: "privacy",
      data: { euMode: false },
      expectedVersion: "v3",
      dryRun: true,
    });
    expect(euModePreview).toMatchObject({
      valid: true,
      executed: false,
      preview: {
        relatedChanges: ["eu_mode_selects_tracking_strength"],
        effectiveSettings: {
          euMode: false,
          trackingStrength: "smart",
          visitorIdentificationMode: "eu_daily_hash_non_eu_local_storage",
          trafficRetentionPolicy: "indefinite",
        },
      },
    });

    readVersioned.mockResolvedValueOnce({
      data: { ...baseConfig, trackingStrength: "smart" },
      version: "v3",
    });
    const directStrengthPreview = await updateTrackingSettings(
      env,
      principal,
      "s",
      {
        id: "s",
        type: "privacy",
        data: { trackingStrength: "strong" },
        expectedVersion: "v3",
        dryRun: true,
      },
    );
    expect(directStrengthPreview).toMatchObject({
      valid: true,
      executed: false,
      preview: {
        effectiveSettings: {
          euMode: false,
          trackingStrength: "strong",
          visitorIdentificationMode: "persistent_local_storage",
          trafficRetentionPolicy: "indefinite",
        },
      },
    });
    expect(
      "preview" in directStrengthPreview &&
        "relatedChanges" in directStrengthPreview.preview,
    ).toBe(false);
  });
});
