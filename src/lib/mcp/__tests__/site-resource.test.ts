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
  readManagedSite,
  readTrackingSettings,
  readTrackingSetup,
  updateTrackingSettings,
} from "@/lib/mcp/site-resource";
import type { ResolvedGrantAccess } from "@/lib/oauth/grant-access";
import {
  initialScopeSelection,
  permitted,
  supported,
  validScopes,
} from "@/lib/oauth/scopes";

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
vi.mock("@/lib/api-v1/resources/application-service", () => ({
  createResourceApplicationService: () => ({ execute }),
  siteVersion: vi.fn(async () => "site-version"),
}));
vi.mock("@/lib/edge/sites/settings-store", () => ({
  readSiteTrackingConfigDirect: readConfig,
  readSiteTrackingConfigVersioned: readVersioned,
  upsertSiteTrackingConfigVersioned: upsertVersioned,
}));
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
      "analysis:read",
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
