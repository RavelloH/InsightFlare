import { QueryClient } from "@tanstack/react-query";
import type * as ReactStartModule from "@tanstack/react-start";
import type * as ReactStartServerModule from "@tanstack/react-start/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { managementQueryOptions } from "@/lib/dashboard/management-data";
import type * as DashboardServerModule from "@/lib/dashboard/server";
import { pluginSettings } from "@/test/plugins";
const { teamDashboardExecute } = vi.hoisted(() => ({
  teamDashboardExecute: vi.fn(),
}));
vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof ReactStartModule>();
  return {
    ...actual,
    createServerFn: () => {
      let validatorFn: ((value: unknown) => unknown) | null = null;
      const callable = ((...args: unknown[]) =>
        callable.__handler(
          ...(validatorFn && args[0] && typeof args[0] === "object"
            ? [
                {
                  ...(args[0] as Record<string, unknown>),
                  data: validatorFn((args[0] as Record<string, unknown>).data),
                },
                ...args.slice(1),
              ]
            : args),
        )) as unknown as {
        __handler: (...args: unknown[]) => unknown;
        handler: (fn: (...args: unknown[]) => unknown) => unknown;
        validator: (v: unknown) => {
          handler: (fn: (...args: unknown[]) => unknown) => unknown;
        };
      };
      callable.__handler = () => undefined as unknown;
      callable.handler = (fn) => {
        callable.__handler = fn;
        return callable;
      };
      callable.validator = (v) => {
        validatorFn = v as (value: unknown) => unknown;
        return {
          handler: (fn) => {
            callable.__handler = fn;
            return callable;
          },
        };
      };
      return callable as never;
    },
  };
});
vi.mock("@tanstack/react-start/server", async (importOriginal) => {
  const actual = await importOriginal<typeof ReactStartServerModule>();
  return { ...actual, getRequest: vi.fn() };
});
vi.mock("@/lib/dashboard/server", () => ({
  getDashboardRootContext: vi.fn(),
  getDashboardProfile: vi.fn(),
  getDashboardRuntime: vi.fn(),
  getDashboardTeamContext: vi.fn(),
  getTeamSiteContext: vi.fn(),
  readDashboardAdmin: vi.fn(),
}));
vi.mock("@/lib/dashboard/query-preferences", () => ({
  resolveDashboardInitialWindow: vi.fn(),
}));
vi.mock("@/lib/dashboard/server/query", () => ({
  readCachedSidebarTeamDashboard: vi.fn(),
  resolveTeamDashboardRequest: vi.fn(),
  startSiteAnalyticsStream: vi.fn(),
}));
vi.mock("@/lib/edge/analytics/composition/ssr-query-runtime", () => ({
  createTeamDashboardQueryRuntime: vi.fn(() => ({
    execute: teamDashboardExecute,
  })),
}));
vi.mock("@/lib/edge/auth/site-access", () => ({
  fetchPublicSite: vi.fn(),
}));
vi.mock("@/lib/edge/runtime", () => ({
  resolveEdgeRuntime: vi.fn(),
}));
vi.mock("@/lib/dashboard-api/client/edge", () => ({
  normalizeNotificationPreferencesData: vi.fn((value: unknown) => value),
}));
vi.mock("@/lib/dashboard/client/request", () => ({
  publicDashboardSiteId: vi.fn((slug: string) => `public-${slug}`),
}));
import { getRequest } from "@tanstack/react-start/server";

import { resolveDashboardInitialWindow } from "@/lib/dashboard/query-preferences";
import {
  loadAccountNotificationPreferences,
  loadAdminTeamsInitialData,
  loadAdminUsersInitialData,
  loadAeSetupState,
  loadAnalyticsEngineSnapshot,
  loadApiKeysInitialData,
  loadDashboardBootstrap,
  loadDashboardInitialWindow,
  loadDashboardRoot,
  loadDashboardSite,
  loadDashboardTeam,
  loadLoginTurnstileSnapshot,
  loadNotificationCenterInitialData,
  loadNotificationEmailSnapshot,
  loadRequestOrigin,
  loadRetentionSnapshot,
  loadScheduledTasksInitialData,
  loadShareSite,
  loadSiteAnalyticsStream,
  loadSiteConfigSnapshot,
  loadSiteSettingsInitialData,
  loadSiteSnippetSnapshot,
  loadSystemSettingsInitialData,
  loadTeamDashboardSnapshot,
  loadTeamManagementInitialData,
  loadTeamNotificationsInitialData,
  loadWorkspaceSiteInventory,
  loadWorkspaceSnapshots,
  WORKSPACE_TEAM_LIMIT,
} from "@/lib/dashboard/route-data";
import {
  getDashboardProfile,
  getDashboardRootContext,
  getDashboardRuntime,
  getDashboardTeamContext,
  readDashboardAdmin,
} from "@/lib/dashboard/server";
import {
  readCachedSidebarTeamDashboard,
  resolveTeamDashboardRequest,
  startSiteAnalyticsStream,
} from "@/lib/dashboard/server/query";
import { normalizeNotificationPreferencesData } from "@/lib/dashboard-api/client/edge";
import { createTeamDashboardQueryRuntime } from "@/lib/edge/analytics/composition/ssr-query-runtime";
import { fetchPublicSite } from "@/lib/edge/auth/site-access";
import {
  createInvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import { resolveEdgeRuntime } from "@/lib/edge/runtime";
function headersOf(init: Record<string, string>, url = "https://app.test/") {
  return {
    url,
    headers: {
      get: (name: string) => init[name] ?? null,
    },
  } as unknown as Request;
}
function mockAdminReads(reads: Record<string, unknown>) {
  vi.mocked(readDashboardAdmin).mockImplementation(async (route) => {
    const key = String(route);
    return Object.prototype.hasOwnProperty.call(reads, key)
      ? (reads[key] as never)
      : null;
  });
}
describe("Dashboard route data loaders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getDashboardProfile).mockReset().mockResolvedValue(null);
    vi.mocked(getRequest).mockReturnValue(
      headersOf({ host: "app.test" }) as never,
    );
    vi.mocked(fetchPublicSite).mockResolvedValue({
      id: "site-1",
      name: "Site",
      domain: "app.test",
    } as never);
    vi.mocked(getDashboardRuntime).mockResolvedValue({
      request: getRequest(),
      env: { DB: {} },
    } as never);
    vi.mocked(resolveEdgeRuntime).mockResolvedValue({
      env: { DB: {} },
    } as never);
    vi.mocked(resolveTeamDashboardRequest).mockResolvedValue({
      env: { DB: {} },
      teamId: "team-1",
      allowedSiteIds: ["site-1"],
    } as never);
    vi.mocked(resolveDashboardInitialWindow).mockReturnValue({
      preset: "7d",
      from: 100,
      to: 200,
      interval: "day",
      timeZone: "Asia/Tokyo",
    });
    teamDashboardExecute.mockReset().mockResolvedValue({
      ok: true,
      data: { sites: [], trend: [] },
      meta: { source: "raw", approximateVisitors: false },
    });
    mockAdminReads({ sites: [] });
  });

  describe("loadRequestOrigin", () => {
    it("prefers x-forwarded-host and x-forwarded-proto", async () => {
      vi.mocked(getRequest).mockReturnValue(
        headersOf({
          "x-forwarded-host": "edge.example.com",
          "x-forwarded-proto": "https",
        }) as never,
      );
      expect(loadRequestOrigin()).toBe("https://edge.example.com");
    });

    it("falls back to the host header when x-forwarded-host is absent", async () => {
      vi.mocked(getRequest).mockReturnValue(
        headersOf({ host: "app.test", "x-forwarded-proto": "http" }) as never,
      );
      expect(loadRequestOrigin()).toBe("http://app.test");
    });

    it("returns empty when no host header is present", async () => {
      vi.mocked(getRequest).mockReturnValue(headersOf({}) as never);
      expect(loadRequestOrigin()).toBe("");
    });

    it("treats a plain non-localhost host without forwarded proto as https", async () => {
      vi.mocked(getRequest).mockReturnValue(
        headersOf({ host: "app.test" }) as never,
      );
      expect(loadRequestOrigin()).toBe("https://app.test");
    });

    it("treats localhost hosts as http", async () => {
      vi.mocked(getRequest).mockReturnValue(
        headersOf({ host: "localhost:5173" }) as never,
      );
      expect(loadRequestOrigin()).toBe("http://localhost:5173");
    });

    it("treats 127.0.0.1 hosts as http", async () => {
      vi.mocked(getRequest).mockReturnValue(
        headersOf({ host: "127.0.0.1:8787" }) as never,
      );
      expect(loadRequestOrigin()).toBe("http://127.0.0.1:8787");
    });
  });

  it("derives the initial dashboard window from the request cookie", async () => {
    const window = await loadDashboardInitialWindow();
    expect(resolveDashboardInitialWindow).toHaveBeenCalledWith(null);
    expect(window).toMatchObject({
      preset: "7d",
      interval: "day",
      timeZone: "Asia/Tokyo",
    });
  });

  it("uses the authenticated account timezone for the canonical SSR window", async () => {
    vi.mocked(getDashboardProfile).mockResolvedValue({
      user: { timeZone: "Asia/Tokyo" },
      teams: [],
    } as never);
    await loadDashboardInitialWindow();
    expect(resolveDashboardInitialWindow).toHaveBeenCalledWith(
      null,
      undefined,
      "Asia/Tokyo",
    );
  });

  describe("loadShareSite", () => {
    it("resolves the public site in-process and returns the site and public id", async () => {
      const request = headersOf(
        {
          host: "app.test",
          "x-forwarded-host": "evil.example.test",
        },
        "https://app.test/en/share/demo",
      );
      vi.mocked(getRequest).mockReturnValue(request as never);
      vi.mocked(resolveEdgeRuntime).mockResolvedValueOnce({
        env: { DB: { id: "d1" } },
        url: new URL("https://app.test/en/share/demo"),
      } as never);

      const result = (await loadShareSite({
        data: { slug: "demo" },
      } as never)) as {
        site: unknown;
        publicSiteId: string;
      };
      expect(result).toEqual({
        site: {
          id: "site-1",
          slug: "demo",
          name: "Site",
          domain: "app.test",
        },
        publicSiteId: "public-demo",
      });
      expect(resolveEdgeRuntime).toHaveBeenCalledWith(request);
      expect(fetchPublicSite).toHaveBeenCalledWith(
        { DB: { id: "d1" } },
        new URL("https://app.test/api/public/share/demo/site"),
      );
    });

    it("returns null when the public site is not found", async () => {
      vi.mocked(fetchPublicSite).mockResolvedValueOnce(
        new Response("Public site not found", { status: 404 }),
      );
      await expect(
        loadShareSite({ data: { slug: "missing" } } as never),
      ).resolves.toBeNull();
    });

    it("returns null when the site cannot be resolved", async () => {
      vi.mocked(fetchPublicSite).mockRejectedValueOnce(new Error("nope"));
      await expect(
        loadShareSite({ data: { slug: "missing" } } as never),
      ).resolves.toBeNull();
    });
  });

  it("returns team bootstrap without awaiting or starting analytics snapshots", async () => {
    const profile = {
      user: { id: "user" },
      teams: [{ id: "team-a", slug: "acme" }],
    };
    vi.mocked(getDashboardProfile).mockResolvedValue(profile as never);
    vi.mocked(getDashboardTeamContext).mockResolvedValue({
      activeTeam: profile.teams[0],
      sites: [],
    } as never);
    let finishRoot!: (value: never) => void;
    vi.mocked(getDashboardRootContext).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishRoot = resolve;
        }),
    );
    const result = loadDashboardBootstrap({
      data: { teamSlug: "acme", page: "team" },
    });
    await vi.waitFor(() =>
      expect(getDashboardTeamContext).toHaveBeenCalledWith("acme"),
    );
    expect(getDashboardTeamContext).toHaveBeenCalledWith("acme");
    finishRoot(profile as never);
    const bootstrap = await result;
    expect(bootstrap.teamDashboardSnapshot).toBeNull();
    expect(teamDashboardExecute).not.toHaveBeenCalled();
    expect(bootstrap.bootstrapTeamContext?.activeTeam.id).toBe("team-a");
    expect(resolveDashboardInitialWindow).toHaveBeenCalledTimes(1);
  });

  it("records dashboard page and server function phases for actual bootstrap reads", async () => {
    const profile = {
      user: { id: "user" },
      teams: [{ id: "team-a", slug: "acme" }],
    };
    vi.mocked(getDashboardProfile).mockResolvedValue(profile as never);
    vi.mocked(getDashboardRootContext).mockResolvedValue(profile as never);
    for (const [url, expected] of [
      ["https://app.test/zh/app", "page.dashboard.workspace"],
      [
        "https://app.test/_serverFn/bootstrap",
        "server_function.dashboard.bootstrap",
      ],
    ]) {
      const request = headersOf({}, url);
      vi.mocked(getRequest).mockReturnValue(request);
      vi.mocked(getDashboardRuntime).mockResolvedValue({
        request,
        env: { DB: {} },
      } as never);
      const logger = createInvocationLogger({
        source: "worker",
        trigger: "request",
      });
      const result = await runWithInvocationLogger(logger, () =>
        loadDashboardBootstrap({ data: { page: "workspace" } }),
      );
      expect(result.workspaceSnapshots).toBeNull();
      expect(teamDashboardExecute).not.toHaveBeenCalled();
      const snapshot = logger.snapshot();
      expect(snapshot.routeKey).toBe(expected);
      expect(
        snapshot.operations.find((op) => op.name === "dashboard.bootstrap")
          ?.count,
      ).toBe(1);
      expect(
        snapshot.operations.find((op) => op.name === "dashboard.team_snapshot"),
      ).toBeUndefined();
    }
  });

  it("uses existing team counts to identify a truly empty workspace without additional reads", async () => {
    vi.mocked(getDashboardRootContext).mockResolvedValue({
      user: { id: "user", systemRole: "user" },
      teams: [{ id: "team-a", siteCount: 0, membershipRole: "owner" }],
    } as never);
    const result = await loadDashboardBootstrap({
      data: { page: "workspace" },
    });
    expect(result.workspaceHasSites).toBe(false);
    expect(readDashboardAdmin).not.toHaveBeenCalled();
    expect(teamDashboardExecute).not.toHaveBeenCalled();
  });

  it("uses existing counts for a manageable team and checks restricted memberships", async () => {
    const user = { id: "user", systemRole: "user" };
    vi.mocked(getDashboardRootContext).mockResolvedValue({
      user,
      teams: [{ id: "team-a", siteCount: 3, membershipRole: "owner" }],
    } as never);
    expect(
      (await loadDashboardBootstrap({ data: { page: "workspace" } }))
        .workspaceHasSites,
    ).toBe(true);
    expect(readDashboardAdmin).not.toHaveBeenCalled();
    vi.mocked(getDashboardRootContext).mockResolvedValue({
      user,
      teams: [{ id: "team-b", siteCount: 3, membershipRole: "member" }],
    } as never);
    expect(
      (await loadDashboardBootstrap({ data: { page: "workspace" } }))
        .workspaceHasSites,
    ).toBe(false);
    expect(readDashboardAdmin).toHaveBeenCalledWith("sites", {
      teamId: "team-b",
    });
    vi.mocked(readDashboardAdmin).mockResolvedValueOnce([
      { id: "accessible" },
    ] as never);
    expect(
      (await loadDashboardBootstrap({ data: { page: "workspace" } }))
        .workspaceHasSites,
    ).toBe(true);
    vi.mocked(readDashboardAdmin).mockRejectedValueOnce(
      new Error("unavailable"),
    );
    expect(
      (await loadDashboardBootstrap({ data: { page: "workspace" } }))
        .workspaceHasSites,
    ).toBeNull();
  });

  it("does not disclose AE setup metadata to non-admins even during preview", async () => {
    vi.stubEnv("VITE_ONBOARDING_PREVIEW", "ae-reader");
    try {
      vi.mocked(getDashboardProfile).mockResolvedValue({
        user: { systemRole: "user" },
      } as never);
      expect(
        await loadAeSetupState({ data: { feature: "requests" } }),
      ).toBeNull();
      expect(readDashboardAdmin).not.toHaveBeenCalled();
      vi.mocked(getDashboardProfile).mockResolvedValue({
        user: { systemRole: "admin" },
      } as never);
      expect(
        await loadAeSetupState({ data: { feature: "performance" } }),
      ).toEqual({ reason: "reader_not_configured", enableUrl: "" });
      expect(readDashboardAdmin).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not fetch snapshots for unauthenticated or unrelated team routes", async () => {
    vi.mocked(getDashboardRootContext).mockResolvedValue(null);
    const missing = await loadDashboardBootstrap({
      data: { page: "workspace" },
    });
    expect(missing.workspaceSnapshots).toBeNull();
    expect(missing.teamDashboardSnapshot).toBeNull();
    expect(teamDashboardExecute).not.toHaveBeenCalled();
    vi.mocked(getDashboardProfile).mockResolvedValue({
      user: { id: "user" },
      teams: [],
    } as never);
    const unrelated = await loadDashboardBootstrap({
      data: { page: "team", teamSlug: "unrelated" },
    });
    expect(unrelated.teamDashboardSnapshot).toBeNull();
    expect(teamDashboardExecute).not.toHaveBeenCalled();
  });

  it("loads authorized workspace inventory without analytics or other teams", async () => {
    vi.mocked(getDashboardProfile).mockResolvedValue({
      user: { id: "user" },
      teams: [{ id: "team-a" }, { id: "team-b" }, { id: "team-c" }],
    } as never);
    const site = { id: "site-a", name: "A", domain: "a.test" };
    vi.mocked(readDashboardAdmin).mockImplementation(async (route, params) => {
      expect(route).toBe("sites");
      const teamId = (params as { teamId: string }).teamId;
      if (teamId === "team-a") return [site] as never;
      if (teamId === "team-b") return [] as never;
      throw new Error("unavailable");
    });
    const inventory = await loadWorkspaceSiteInventory({
      data: { teamIds: ["team-a", "team-b", "team-c", "forbidden", "team-a"] },
    });
    expect(inventory).toEqual({
      "team-a": [site],
      "team-b": [],
      "team-c": null,
    });
    expect(readDashboardAdmin).toHaveBeenCalledTimes(3);
    expect(teamDashboardExecute).not.toHaveBeenCalled();
  });

  describe("dashboard context loaders", () => {
    it("loads a typed SSR snapshot with the resolved request scope", async () => {
      const result = await loadTeamDashboardSnapshot({
        data: { teamId: "team-requested" },
      } as never);

      expect(result).toEqual({
        data: { sites: [], trend: [] },
        window: {
          from: 100,
          to: 200,
          interval: "day",
          timeZone: "Asia/Tokyo",
        },
        range: "7d",
        fetchedAt: expect.any(Number),
      });
      expect(resolveTeamDashboardRequest).toHaveBeenCalledWith({
        request: expect.anything(),
        env: { DB: {} },
        teamId: "team-requested",
      });
      expect(createTeamDashboardQueryRuntime).toHaveBeenCalledWith({
        env: { DB: {} },
        teamId: "team-1",
        window: {
          startMs: 100,
          endExclusiveMs: 200,
          nowMs: expect.any(Number),
          timeZone: "Asia/Tokyo",
        },
        interval: "day",
        allowedSiteIds: ["site-1"],
        preloadedSites: [],
      });
      expect(teamDashboardExecute).toHaveBeenCalledWith(
        "team-dashboard",
        expect.objectContaining({
          filters: { version: 1, root: null },
          time: expect.objectContaining({
            range: { startMs: 100, endExclusiveMs: 200 },
            reportingTimeZone: "Asia/Tokyo",
          }),
        }),
      );
    });

    it("uses the authorized cached adapter for sidebar snapshots and omits failed snapshots", async () => {
      vi.mocked(readCachedSidebarTeamDashboard)
        .mockResolvedValueOnce({ sites: [], trend: [] })
        .mockResolvedValueOnce(null);
      const result = await loadTeamDashboardSnapshot({
        data: { teamId: "team-requested", sidebar: true },
      });
      expect(result).toMatchObject({
        data: { sites: [], trend: [] },
        window: { from: 100, to: 200 },
        range: "7d",
      });
      expect(readCachedSidebarTeamDashboard).toHaveBeenCalledWith(
        expect.objectContaining({
          teamId: "team-1",
          allowedSiteIds: ["site-1"],
        }),
        expect.objectContaining({ from: 100, to: 200, timeZone: "Asia/Tokyo" }),
      );
      expect(teamDashboardExecute).not.toHaveBeenCalled();
      expect(readDashboardAdmin).not.toHaveBeenCalled();
      await expect(
        loadTeamDashboardSnapshot({
          data: { teamId: "team-requested", sidebar: true },
        }),
      ).resolves.toBeNull();
    });

    it("reuses nonempty site data with the analytics reader's public flag", async () => {
      const site = {
        id: "site-1",
        teamId: "team-1",
        name: "Site",
        domain: "example.test",
        publicEnabled: true,
        publicSlug: null,
        createdAt: 100,
        updatedAt: 200,
      };
      mockAdminReads({ sites: [site] });
      await loadTeamDashboardSnapshot({
        data: { teamId: "team-1" },
      });
      expect(createTeamDashboardQueryRuntime).toHaveBeenCalledWith(
        expect.objectContaining({
          allowedSiteIds: ["site-1"],
          preloadedSites: [{ ...site, publicEnabled: 1 }],
        }),
      );
    });

    it("falls back to the authorized site query if the management read fails", async () => {
      mockAdminReads({ sites: null });
      await loadTeamDashboardSnapshot({
        data: { teamId: "team-requested" },
      });
      expect(createTeamDashboardQueryRuntime).toHaveBeenCalledWith(
        expect.objectContaining({
          teamId: "team-1",
          allowedSiteIds: ["site-1"],
          preloadedSites: undefined,
        }),
      );
    });

    it("loads every workspace team on its own and drops failed teams", async () => {
      teamDashboardExecute.mockRejectedValueOnce(new Error("internal"));
      const result = await loadWorkspaceSnapshots({
        data: { teamIds: ["team-a", "team-b", "team-a"] },
      } as never);

      expect(Object.keys(result)).toEqual(["team-a", "team-b"]);
      expect(result["team-a"]).toBeNull();
      expect(result["team-b"]).toMatchObject({
        data: { sites: [], trend: [] },
      });
      expect(resolveTeamDashboardRequest).toHaveBeenCalledWith(
        expect.objectContaining({ teamId: "team-b" }),
      );
    });

    it("caps the workspace team list and ignores malformed input", async () => {
      const many = Array.from(
        { length: WORKSPACE_TEAM_LIMIT + 5 },
        (_, index) => `team-${index}`,
      );
      const capped = await loadWorkspaceSnapshots({
        data: { teamIds: many },
      } as never);
      expect(Object.keys(capped)).toHaveLength(WORKSPACE_TEAM_LIMIT);
      expect(
        await loadWorkspaceSnapshots({
          data: { teamIds: "team-a" },
        } as never),
      ).toEqual({});
    });

    it("keeps typed operation failures as SSR errors", async () => {
      teamDashboardExecute.mockRejectedValueOnce(new Error("internal"));

      await expect(
        loadTeamDashboardSnapshot({
          data: { teamId: "team-requested" },
        } as never),
      ).rejects.toThrow("internal");
      expect(teamDashboardExecute).toHaveBeenCalled();
    });

    it("does not carry stale site URL filters into unfiltered team snapshots", async () => {
      vi.mocked(getRequest).mockReturnValue(
        headersOf(
          { host: "app.test" },
          "https://app.test/?filter%5Bpage.path%5D=%2Fdocs",
        ) as never,
      );

      await loadTeamDashboardSnapshot({
        data: { teamId: "team-requested" },
      } as never);

      expect(teamDashboardExecute).toHaveBeenCalledWith(
        "team-dashboard",
        expect.objectContaining({
          filters: {
            version: 1,
            root: null,
          },
        }),
      );
    });

    it("loads the dashboard root context", async () => {
      const server =
        (await import("@/lib/dashboard/server")) as typeof DashboardServerModule;
      vi.mocked(server.getDashboardRootContext).mockResolvedValue({
        ok: true,
      } as never);
      await expect(loadDashboardRoot()).resolves.toEqual({ ok: true });
    });

    it("loads the team context with the team slug", async () => {
      const server =
        (await import("@/lib/dashboard/server")) as typeof DashboardServerModule;
      vi.mocked(server.getDashboardTeamContext).mockResolvedValue({
        team: "t",
      } as never);
      await expect(
        loadDashboardTeam({ data: { teamSlug: "acme" } } as never),
      ).resolves.toEqual({ team: "t" });
      expect(server.getDashboardTeamContext).toHaveBeenCalledWith("acme");
    });

    it("loads the site context with team and site slugs", async () => {
      const server =
        (await import("@/lib/dashboard/server")) as typeof DashboardServerModule;
      vi.mocked(server.getTeamSiteContext).mockResolvedValue({
        site: "s",
      } as never);
      await expect(
        loadDashboardSite({
          data: { teamSlug: "acme", siteSlug: "web" },
        } as never),
      ).resolves.toEqual({ site: "s" });
      expect(server.getTeamSiteContext).toHaveBeenCalledWith("acme", "web");
    });
  });

  describe("management initial data loaders", () => {
    it("loads team management data without exposing invite secrets", async () => {
      mockAdminReads({
        members: [{ id: "member-1" }],
        sites: [{ id: "site-1" }],
        "team-invites": [
          {
            id: "invite-1",
            email: "member@example.com",
            payload: { teamRole: "member" },
            code: "secret-code",
            url: "https://app.test/invite/secret-code",
            createdByUserId: "user-1",
            createdAt: 1,
            expiresAt: 2,
            usedAt: null,
            usedByUserId: "",
            revokedAt: null,
            status: "active",
          },
        ],
      });

      const result = await loadTeamManagementInitialData({
        data: { teamId: "team-1" },
      } as never);

      expect(result).toMatchObject({
        members: [{ id: "member-1" }],
        sites: [{ id: "site-1" }],
        invites: [{ id: "invite-1", email: "member@example.com" }],
        fetchedAt: expect.any(Number),
      });
      expect(result?.invites[0]).not.toHaveProperty("code");
      expect(result?.invites[0]).not.toHaveProperty("url");
    });

    it("loads normalized site settings and the install snippet", async () => {
      vi.mocked(getRequest).mockReturnValue({
        ...headersOf({}),
        url: "https://edge.example/zh/app/site/settings",
      } as never);
      mockAdminReads({
        "site-config": {
          trackingStrength: "strong",
          trackQueryParams: "true",
          trackHash: false,
          domainWhitelist: "edge.example",
          pathBlacklist: "/private",
          respectPrivacySignals: false,
          plugins: pluginSettings({ vitals: { sampleRate: 80 } }),
        },
        "script-snippet": { snippet: "<script data-test />" },
      });

      const result = await loadSiteSettingsInitialData({
        data: { siteId: "site-1" },
      } as never);

      expect(result).toMatchObject({
        config: {
          trackingStrength: "strong",
          trackQueryParams: true,
          plugins: { vitals: { enabled: true, config: { sampleRate: 80 } } },
        },
        scriptSnippet: "<script data-test />",
        origin: "https://edge.example",
        fetchedAt: expect.any(Number),
      });
    });

    it("loads API keys, teams, and users snapshots", async () => {
      mockAdminReads({ "api-keys": [{ id: "key-1" }] });
      await expect(
        loadApiKeysInitialData({ data: { teamId: "team-1" } } as never),
      ).resolves.toMatchObject({
        keys: [{ id: "key-1" }],
        fetchedAt: expect.any(Number),
      });

      mockAdminReads({ teams: [{ id: "team-1" }] });
      await expect(loadAdminTeamsInitialData()).resolves.toMatchObject({
        teams: [{ id: "team-1" }],
        fetchedAt: expect.any(Number),
      });

      mockAdminReads({ users: [{ id: "user-1" }] });
      await expect(loadAdminUsersInitialData()).resolves.toMatchObject({
        users: [{ id: "user-1" }],
        fetchedAt: expect.any(Number),
      });
    });

    it("serializes team notifications and computes email availability", async () => {
      mockAdminReads({
        "notification-rules": [
          {
            id: "rule-1",
            schedule: { type: "daily" },
            condition: { field: "views" },
            recipient: { type: "team" },
            state: { lastStatus: "ok" },
          },
        ],
        sites: [{ id: "site-1" }],
        members: [{ id: "member-1" }],
        "notification-email": {
          enabled: true,
          provider: "resend",
          fromEmail: "alerts@example.com",
          resend: { configured: true },
        },
      });

      const result = await loadTeamNotificationsInitialData({
        data: { teamId: "team-1" },
      } as never);

      expect(result).toMatchObject({
        rules: [
          {
            id: "rule-1",
            schedule: { type: "daily" },
            condition: { field: "views" },
            recipient: { type: "team" },
            state: { lastStatus: "ok" },
          },
        ],
        emailConfigured: true,
        fetchedAt: expect.any(Number),
      });
    });

    it("serializes notification center messages with the requested scope", async () => {
      mockAdminReads({
        notifications: {
          messages: [
            {
              id: "message-1",
              data: { source: "test" },
              channels: { inApp: true },
              deliveryResults: { inApp: "created" },
            },
          ],
          unreadAttentionCount: 3,
        },
      });

      const result = await loadNotificationCenterInitialData({
        data: { teamId: "team-1", ruleId: "rule-1", locale: "zh" },
      } as never);

      expect(result).toMatchObject({
        messages: [
          {
            id: "message-1",
            data: { source: "test" },
            channels: { inApp: true },
            deliveryResults: { inApp: "created" },
          },
        ],
        unreadAttentionCount: 3,
        fetchedAt: expect.any(Number),
      });
      expect(readDashboardAdmin).toHaveBeenCalledWith("notifications", {
        teamId: "team-1",
        ruleId: "rule-1",
        locale: "zh",
        limit: 80,
      });
    });

    it("normalizes account preferences and loads system settings", async () => {
      const preferences = {
        inApp: true,
        email: false,
        webPush: false,
        attention: {
          reportsCreateUnread: true,
          milestonesCreateUnread: false,
          alertsCreateUnread: true,
        },
      };
      mockAdminReads({ "notifications/preferences": preferences });

      await expect(loadAccountNotificationPreferences()).resolves.toEqual({
        preferences,
        fetchedAt: expect.any(Number),
      });
      expect(normalizeNotificationPreferencesData).toHaveBeenCalledWith(
        preferences,
      );

      mockAdminReads({
        "analytics-engine-config": { enabled: true },
        "login-turnstile": { enabled: true },
        "notification-email": { enabled: true },
      });
      await expect(loadSystemSettingsInitialData()).resolves.toMatchObject({
        analyticsEngine: { enabled: true },
        loginTurnstile: { enabled: true },
        notificationEmail: { enabled: true },
        fetchedAt: expect.any(Number),
      });
    });

    it("streams settings cards independently and never returns a fabricated retention configuration", async () => {
      mockAdminReads({
        "analytics-engine-config": { enabled: true },
        "login-turnstile": { enabled: false },
        "notification-email": { enabled: true },
        "site-config": { trackingStrength: "balanced" },
        "script-snippet": { snippet: "<script></script>" },
      });
      await expect(loadAnalyticsEngineSnapshot()).resolves.toMatchObject({
        analyticsEngine: { enabled: true },
      });
      expect(readDashboardAdmin).toHaveBeenCalledTimes(1);
      await expect(loadLoginTurnstileSnapshot()).resolves.toMatchObject({
        loginTurnstile: { enabled: false },
      });
      await expect(loadNotificationEmailSnapshot()).resolves.toMatchObject({
        notificationEmail: { enabled: true },
      });
      await expect(loadRetentionSnapshot()).resolves.toBeNull();
      await expect(
        loadSiteConfigSnapshot({ data: { siteId: "site-a" } }),
      ).resolves.toHaveProperty("config");
      await expect(
        loadSiteSnippetSnapshot({ data: { siteId: "site-a" } }),
      ).resolves.toMatchObject({ scriptSnippet: "<script></script>" });
      expect(readDashboardAdmin).toHaveBeenCalledWith("site-config", {
        siteId: "site-a",
      });
      expect(readDashboardAdmin).toHaveBeenCalledWith("script-snippet", {
        siteId: "site-a",
      });
    });

    it("loads the first scheduled-task page and system performance snapshot", async () => {
      const scheduledTasks = {
        ok: true,
        generatedAt: 100,
        retentionDays: 30,
        tasks: [],
        runs: {
          items: [],
          pagination: {
            limit: 50,
            returned: 0,
            hasMore: false,
            nextCursor: null,
          },
        },
        logs: {
          items: [],
          pagination: {
            limit: 200,
            returned: 0,
            hasMore: false,
            nextCursor: null,
          },
        },
        selectedRun: null,
        health: {
          totalRuns24h: 0,
          failedRuns24h: 0,
          partialRuns24h: 0,
          runningRuns: 0,
          staleRunningRuns: 0,
          successRate24h: null,
          lastRunAt: null,
        },
      };
      mockAdminReads({ "scheduled-tasks": scheduledTasks });

      await expect(loadScheduledTasksInitialData()).resolves.toMatchObject({
        ...scheduledTasks,
        fetchedAt: expect.any(Number),
      });
      expect(readDashboardAdmin).toHaveBeenCalledWith("scheduled-tasks", {
        limit: 50,
      });
    });
  });
});

describe("site overview stream setup", () => {
  it("returns unresolved per-read promises without awaiting the slow read", async () => {
    let resolve!: (value: { value: { ok: boolean } }) => void;
    const deferred = new Promise<{ value: { ok: boolean } }>((done) => {
      resolve = done;
    });
    vi.mocked(startSiteAnalyticsStream).mockResolvedValueOnce({
      overview: deferred,
    });
    vi.mocked(getDashboardRuntime).mockResolvedValueOnce({
      request: new Request("https://app.test/en/app/team/site"),
      env: {} as never,
      url: new URL("https://app.test/en/app/team/site"),
    });
    vi.mocked(getRequest).mockReturnValueOnce(
      new Request("https://app.test/en/app/team/site"),
    );
    vi.mocked(resolveDashboardInitialWindow).mockReturnValueOnce({
      preset: "custom",
      from: 100,
      to: 300,
      timeZone: "UTC",
      interval: "day",
    });
    const reads = await loadSiteAnalyticsStream({
      data: { siteId: "site-a", search: "" },
    });
    expect(reads.overview).toBe(deferred);
    resolve({ value: { ok: true } });
    await expect(reads.overview).resolves.toEqual({ value: { ok: true } });
  });
});

describe("streamed management query options", () => {
  const client = () =>
    new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity, gcTime: 0 },
      },
    });
  const select = (snapshot: { fetchedAt: number; value: string }) =>
    snapshot.value;
  it("joins a pending server snapshot once and refetches live data after invalidation", async () => {
    const queryClient = client();
    const key = ["admin", "one"];
    const fetchData = vi.fn(async () => "live");
    let resolve!: (snapshot: { fetchedAt: number; value: string }) => void;
    const deferred = new Promise<{ fetchedAt: number; value: string }>(
      (done) => {
        resolve = done;
      },
    );
    const options = managementQueryOptions(key, fetchData, select, deferred);
    const first = queryClient.fetchQuery(options);
    const second = queryClient.fetchQuery(options);
    expect(fetchData).not.toHaveBeenCalled();
    resolve({ fetchedAt: Date.now(), value: "streamed" });
    await expect(Promise.all([first, second])).resolves.toEqual([
      "streamed",
      "streamed",
    ]);
    await queryClient.invalidateQueries({ queryKey: key });
    await expect(queryClient.fetchQuery(options)).resolves.toBe("live");
    expect(fetchData).toHaveBeenCalledTimes(1);
    queryClient.clear();
  });
  it("falls back for null or rejected snapshots and never replaces an existing cache with a late snapshot", async () => {
    const queryClient = client();
    const fetchData = vi.fn(async () => "live");
    for (const [key, deferred] of [
      [["admin", "null"], Promise.resolve(null)],
      [["admin", "rejected"], Promise.reject(new Error("server"))],
    ] as const) {
      await expect(
        queryClient.fetchQuery(
          managementQueryOptions(key, fetchData, select, deferred),
        ),
      ).resolves.toBe("live");
    }
    const key = ["admin", "cached"];
    queryClient.setQueryData(key, "cached");
    await queryClient.invalidateQueries({ queryKey: key });
    await expect(
      queryClient.fetchQuery(
        managementQueryOptions(
          key,
          fetchData,
          select,
          Promise.resolve({ fetchedAt: Date.now(), value: "old" }),
        ),
      ),
    ).resolves.toBe("live");
    expect(fetchData).toHaveBeenCalledTimes(3);
    queryClient.clear();
  });
  it("keeps prefetched requests alive without consuming abort signals and partitions account keys", async () => {
    const queryClient = client();
    const fetchData = vi.fn(async (_signal?: AbortSignal) => "user-one");
    const key = ["admin", "account-one"];
    await queryClient.prefetchQuery(
      managementQueryOptions(key, fetchData, select, null, true),
    );
    expect(fetchData).toHaveBeenCalledWith(undefined);
    expect(queryClient.getQueryData(key)).toBe("user-one");
    expect(queryClient.getQueryData(["admin", "account-two"])).toBeUndefined();
    queryClient.clear();
  });
});
