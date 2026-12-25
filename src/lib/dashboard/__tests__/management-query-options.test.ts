import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AccountNotificationPreferencesInitialData,
  AdminTeamsInitialData,
  AdminUsersInitialData,
  ApiKeysInitialData,
  NotificationCenterInitialData,
  ScheduledTasksInitialData,
  SiteSettingsInitialData,
  SystemSettingsInitialData,
  TeamManagementInitialData,
  TeamNotificationsInitialData,
} from "@/lib/dashboard/management-data";
import {
  accountPreferencesQueryOptions,
  adminTeamsQueryOptions,
  adminUsersQueryOptions,
  analyticsEngineSettingsQueryOptions,
  apiKeysQueryOptions,
  emailSettingsQueryOptions,
  notificationCenterQueryOptions,
  retentionSettingsQueryOptions,
  SCHEDULED_TASK_RUN_PAGE_SIZE,
  scheduledTasksQueryOptions,
  siteConfigQueryOptions,
  siteSnippetQueryOptions,
  teamManagementQueryOptions,
  teamNotificationsQueryOptions,
  turnstileSettingsQueryOptions,
  type WorkspaceInventory,
  workspaceInventoryQueryOptions,
} from "@/lib/dashboard/management-query-options";
import { loadWorkspaceSiteInventory } from "@/lib/dashboard/route-data";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type {
  AccountUserData,
  ApiKeyData,
  MemberData,
  NotificationMessageData,
  NotificationPreferencesData,
  NotificationRuleData,
  SiteData,
  TeamData,
} from "@/lib/dashboard-api/client/edge";
import type { ScheduledTasksData } from "@/lib/scheduled-tasks";
import type { SiteSettingsConfig } from "@/lib/site-settings";

vi.mock("@/lib/dashboard-api/client/admin-service", () => ({
  requestAdminService: vi.fn(),
}));

vi.mock("@/lib/dashboard/route-data", () => ({
  loadWorkspaceSiteInventory: vi.fn(),
}));

const mockedRequestAdminService = vi.mocked(requestAdminService);
const mockedLoadWorkspaceSiteInventory = vi.mocked(loadWorkspaceSiteInventory);

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

describe("management-query-options", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("siteConfigQueryOptions fetches from admin service and consumes deferred snapshots", async () => {
    const config = {
      id: "site-1",
      name: "Site One",
      domain: "example.com",
    } as unknown as SiteSettingsConfig;
    mockedRequestAdminService.mockResolvedValueOnce(config);

    const client = createQueryClient();
    const fetched = await client.fetchQuery(
      siteConfigQueryOptions("user-1", "site-1"),
    );
    expect(fetched).toEqual(config);
    expect(mockedRequestAdminService).toHaveBeenCalledWith(
      "site-config",
      expect.objectContaining({ params: { siteId: "site-1" } }),
    );

    const snapshotClient = createQueryClient();
    const deferred = Promise.resolve({
      config,
      fetchedAt: Date.now(),
    } as Pick<SiteSettingsInitialData, "config" | "fetchedAt">);
    const fromSnapshot = await snapshotClient.fetchQuery(
      siteConfigQueryOptions("user-1", "site-1", deferred),
    );
    expect(fromSnapshot).toEqual(config);
  });

  it("siteSnippetQueryOptions fetches script snippet and consumes deferred snapshots", async () => {
    mockedRequestAdminService.mockResolvedValueOnce({
      siteId: "site-1",
      src: "https://example.com/script.js",
      snippet: "<script src='https://example.com/script.js'></script>",
    });

    const client = createQueryClient();
    const fetched = await client.fetchQuery(
      siteSnippetQueryOptions("user-1", "site-1"),
    );
    expect(fetched).toBe(
      "<script src='https://example.com/script.js'></script>",
    );
    expect(mockedRequestAdminService).toHaveBeenCalledWith(
      "script-snippet",
      expect.objectContaining({ params: { siteId: "site-1" } }),
    );

    const snapshotClient = createQueryClient();
    const deferred = Promise.resolve({
      scriptSnippet: "<script />",
      fetchedAt: Date.now(),
    } as Pick<SiteSettingsInitialData, "scriptSnippet" | "fetchedAt">);
    const fromSnapshot = await snapshotClient.fetchQuery(
      siteSnippetQueryOptions("user-1", "site-1", deferred),
    );
    expect(fromSnapshot).toBe("<script />");
  });

  it("notificationCenterQueryOptions builds query keys, forwards params, and consumes snapshots", async () => {
    const payload = {
      messages: [{ id: "m-1" }] as unknown as NotificationMessageData[],
      unreadAttentionCount: 2,
    };
    mockedRequestAdminService.mockResolvedValueOnce(payload);

    const client = createQueryClient();
    const opts = notificationCenterQueryOptions("user-1", "en", undefined, "");
    expect(opts.queryKey).toEqual([
      "dashboard",
      "notification-messages",
      "",
      "",
      "en",
      "user-1",
    ]);
    const fetched = await client.fetchQuery(opts);
    expect(fetched).toEqual(payload);
    expect(mockedRequestAdminService).toHaveBeenCalledWith(
      "notifications",
      expect.objectContaining({
        params: {
          teamId: undefined,
          ruleId: undefined,
          locale: "en",
          limit: 80,
        },
      }),
    );

    const snapshotClient = createQueryClient();
    const deferred = Promise.resolve({
      messages: payload.messages,
      unreadAttentionCount: 1,
      fetchedAt: Date.now(),
    } as unknown as NotificationCenterInitialData);
    const fromSnapshot = await snapshotClient.fetchQuery(
      notificationCenterQueryOptions(
        "user-1",
        "en",
        "team-1",
        "rule-1",
        deferred,
      ),
    );
    expect(fromSnapshot).toEqual({
      messages: payload.messages,
      unreadAttentionCount: 1,
    });
  });

  it("apiKeysQueryOptions fetches api keys and consumes deferred snapshots", async () => {
    const keys = [{ id: "k-1" }] as unknown as ApiKeyData[];
    mockedRequestAdminService.mockResolvedValueOnce(keys);

    const client = createQueryClient();
    const fetched = await client.fetchQuery(
      apiKeysQueryOptions("user-1", "team-1"),
    );
    expect(fetched).toEqual(keys);

    const snapshotClient = createQueryClient();
    const deferred = Promise.resolve({
      keys,
      fetchedAt: Date.now(),
    } as ApiKeysInitialData);
    const fromSnapshot = await snapshotClient.fetchQuery(
      apiKeysQueryOptions("user-1", "team-1", deferred),
    );
    expect(fromSnapshot).toEqual(keys);
  });

  it("teamNotificationsQueryOptions fetches parallel resources, handles email config errors, and consumes snapshots", async () => {
    const rules = [{ id: "r-1" }] as unknown as NotificationRuleData[];
    const sites = [{ id: "s-1" }] as unknown as SiteData[];
    const members = [{ userId: "u-1" }] as unknown as MemberData[];

    mockedRequestAdminService
      .mockResolvedValueOnce(rules)
      .mockResolvedValueOnce(sites)
      .mockResolvedValueOnce(members)
      .mockResolvedValueOnce({
        enabled: true,
        provider: "resend",
        fromEmail: "alerts@example.com",
        resend: { configured: true },
      });

    const client = createQueryClient();
    const configured = await client.fetchQuery(
      teamNotificationsQueryOptions("user-1", "team-1"),
    );
    expect(configured).toEqual({
      rules,
      sites,
      members,
      emailConfigured: true,
    });

    mockedRequestAdminService
      .mockResolvedValueOnce(rules)
      .mockResolvedValueOnce(sites)
      .mockResolvedValueOnce(members)
      .mockRejectedValueOnce(new Error("forbidden"));

    const client2 = createQueryClient();
    const unconfigured = await client2.fetchQuery(
      teamNotificationsQueryOptions("user-1", "team-1"),
    );
    expect(unconfigured.emailConfigured).toBe(false);

    const snapshotClient = createQueryClient();
    const deferred = Promise.resolve({
      rules,
      sites,
      members,
      emailConfigured: true,
      fetchedAt: Date.now(),
    } as unknown as TeamNotificationsInitialData);
    const fromSnapshot = await snapshotClient.fetchQuery(
      teamNotificationsQueryOptions("user-1", "team-1", deferred),
    );
    expect(fromSnapshot).toEqual({
      rules,
      sites,
      members,
      emailConfigured: true,
    });
  });

  it("teamManagementQueryOptions respects canManage and consumes deferred snapshots", async () => {
    const members = [{ userId: "u-1" }] as unknown as MemberData[];
    const invites = [{ id: "inv-1" }];
    const sites = [{ id: "s-1" }] as unknown as SiteData[];

    mockedRequestAdminService
      .mockResolvedValueOnce(members)
      .mockResolvedValueOnce(invites)
      .mockResolvedValueOnce(sites);

    const client = createQueryClient();
    const managed = await client.fetchQuery(
      teamManagementQueryOptions("user-1", "team-1", true),
    );
    expect(managed.members).toEqual(members);
    expect(managed.invites).toEqual(invites);
    expect(managed.sites).toEqual(sites);

    mockedRequestAdminService.mockResolvedValueOnce(members);
    const viewerClient = createQueryClient();
    const viewer = await viewerClient.fetchQuery(
      teamManagementQueryOptions("user-1", "team-1", false),
    );
    expect(viewer.members).toEqual(members);
    expect(viewer.invites).toEqual([]);
    expect(viewer.sites).toEqual([]);

    const snapshot = {
      members,
      invites,
      sites,
      fetchedAt: Date.now(),
    } as unknown as TeamManagementInitialData;
    const snapshotClient = createQueryClient();
    const fromSnapshot = await snapshotClient.fetchQuery(
      teamManagementQueryOptions(
        "user-1",
        "team-1",
        true,
        Promise.resolve(snapshot),
      ),
    );
    expect(fromSnapshot).toEqual(snapshot);
  });

  it("accountPreferencesQueryOptions normalizes preferences and consumes snapshots", async () => {
    const rawPrefs = {
      emailDigest: { enabled: true },
    } as unknown as NotificationPreferencesData;
    mockedRequestAdminService.mockResolvedValueOnce(rawPrefs);

    const client = createQueryClient();
    const fetched = await client.fetchQuery(
      accountPreferencesQueryOptions("user-1"),
    );
    expect(fetched).toBeDefined();
    expect(mockedRequestAdminService).toHaveBeenCalledWith(
      "notifications/preferences",
      expect.any(Object),
    );

    const snapshotClient = createQueryClient();
    const deferred = Promise.resolve({
      preferences: fetched,
      fetchedAt: Date.now(),
    } as AccountNotificationPreferencesInitialData);
    const fromSnapshot = await snapshotClient.fetchQuery(
      accountPreferencesQueryOptions("user-1", deferred),
    );
    expect(fromSnapshot).toEqual(fetched);
  });

  it("workspaceInventoryQueryOptions uses deferred value or falls back to loadWorkspaceSiteInventory", async () => {
    const deferredInventory: WorkspaceInventory = {
      "team-1": [{ id: "site-1" }] as unknown as SiteData[],
    };
    const fallbackInventory: WorkspaceInventory = {
      "team-1": [{ id: "site-2" }] as unknown as SiteData[],
    };
    mockedLoadWorkspaceSiteInventory.mockResolvedValue(fallbackInventory);

    const client1 = createQueryClient();
    const fromDeferred = await client1.fetchQuery(
      workspaceInventoryQueryOptions("user-1", ["team-1"], () =>
        Promise.resolve(deferredInventory),
      ),
    );
    expect(fromDeferred).toEqual(deferredInventory);
    expect(mockedLoadWorkspaceSiteInventory).not.toHaveBeenCalled();

    const client2 = createQueryClient();
    const fromRejectedDeferred = await client2.fetchQuery(
      workspaceInventoryQueryOptions("user-1", ["team-1"], () =>
        Promise.reject(new Error("stream failed")),
      ),
    );
    expect(fromRejectedDeferred).toEqual(fallbackInventory);
    expect(mockedLoadWorkspaceSiteInventory).toHaveBeenCalledWith({
      data: { teamIds: ["team-1"] },
    });

    const client3 = createQueryClient();
    const fromDirectFallback = await client3.fetchQuery(
      workspaceInventoryQueryOptions("user-1", ["team-1"]),
    );
    expect(fromDirectFallback).toEqual(fallbackInventory);
  });

  it("scheduledTasksQueryOptions handles snapshots, pagination, filters, and retainInFlight", async () => {
    const page1 = {
      tasks: [],
      runs: {
        items: [],
        pagination: { hasMore: true, nextCursor: "cursor-2" },
      },
      selectedRun: null,
      logs: { items: [], pagination: { hasMore: false, nextCursor: null } },
      retention: { days: 30 },
    } as unknown as ScheduledTasksData;
    const page2 = {
      ...page1,
      runs: {
        items: [],
        pagination: { hasMore: false, nextCursor: null },
      },
    } as unknown as ScheduledTasksData;

    const allOpts = scheduledTasksQueryOptions(
      "user-1",
      "all",
      Promise.resolve({
        ...page1,
        fetchedAt: Date.now(),
      } as unknown as ScheduledTasksInitialData),
    );
    expect(allOpts.staleTime).toBe(30_000);
    expect(allOpts.getNextPageParam(page1, [page1], null, [null])).toBe(
      "cursor-2",
    );
    expect(
      allOpts.getNextPageParam(page2, [page2], null, [null]),
    ).toBeUndefined();

    const client1 = createQueryClient();
    const first = await client1.fetchInfiniteQuery(allOpts);
    expect(first.pages[0]).toMatchObject({ runs: page1.runs });
    expect(mockedRequestAdminService).not.toHaveBeenCalled();

    mockedRequestAdminService.mockResolvedValueOnce(page2);
    const failedOpts = scheduledTasksQueryOptions(
      "user-1",
      "failed",
      null,
      true,
    );
    expect(failedOpts.staleTime).toBe(0);
    const client2 = createQueryClient();
    const failedResult = await client2.fetchInfiniteQuery(failedOpts);
    expect(failedResult.pages[0]).toEqual(page2);
    expect(mockedRequestAdminService).toHaveBeenCalledWith("scheduled-tasks", {
      params: { limit: SCHEDULED_TASK_RUN_PAGE_SIZE, status: "failed" },
      signal: undefined,
    });

    mockedRequestAdminService.mockResolvedValueOnce(page1);
    mockedRequestAdminService.mockResolvedValueOnce(page2);
    const client3 = createQueryClient();
    const allNoSnapshot = scheduledTasksQueryOptions(
      "user-1",
      "all",
      null,
      false,
    );
    await client3.fetchInfiniteQuery({
      ...allNoSnapshot,
      pages: 2,
    });
    expect(mockedRequestAdminService).toHaveBeenCalledWith(
      "scheduled-tasks",
      expect.objectContaining({
        params: { limit: SCHEDULED_TASK_RUN_PAGE_SIZE },
      }),
    );
    expect(mockedRequestAdminService).toHaveBeenCalledWith(
      "scheduled-tasks",
      expect.objectContaining({
        params: { limit: SCHEDULED_TASK_RUN_PAGE_SIZE, cursor: "cursor-2" },
      }),
    );
  });

  it("system settings and admin query options fetch and consume deferred snapshots", async () => {
    const aeConfig = {
      enabled: true,
    } as unknown as SystemSettingsInitialData["analyticsEngine"];
    const turnstileConfig = {
      enabled: false,
    } as unknown as SystemSettingsInitialData["loginTurnstile"];
    const emailConfig = {
      enabled: true,
    } as unknown as SystemSettingsInitialData["notificationEmail"];
    const retention = {
      days: 14,
    } as unknown as SystemSettingsInitialData["scheduledTaskRetention"];
    const teams = [{ id: "t-1" }] as unknown as TeamData[];
    const users = [{ id: "u-1" }] as unknown as AccountUserData[];

    mockedRequestAdminService
      .mockResolvedValueOnce(aeConfig)
      .mockResolvedValueOnce(turnstileConfig)
      .mockResolvedValueOnce(emailConfig)
      .mockResolvedValueOnce({ retention } as unknown as ScheduledTasksData)
      .mockResolvedValueOnce(teams)
      .mockResolvedValueOnce(users);

    const client = createQueryClient();
    expect(
      await client.fetchQuery(analyticsEngineSettingsQueryOptions("user-1")),
    ).toEqual(aeConfig);
    expect(
      await client.fetchQuery(turnstileSettingsQueryOptions("user-1")),
    ).toEqual(turnstileConfig);
    expect(
      await client.fetchQuery(emailSettingsQueryOptions("user-1")),
    ).toEqual(emailConfig);
    expect(
      await client.fetchQuery(retentionSettingsQueryOptions("user-1")),
    ).toEqual(retention);
    expect(await client.fetchQuery(adminTeamsQueryOptions("user-1"))).toEqual(
      teams,
    );
    expect(await client.fetchQuery(adminUsersQueryOptions("user-1"))).toEqual(
      users,
    );

    const snapClient = createQueryClient();
    expect(
      await snapClient.fetchQuery(
        analyticsEngineSettingsQueryOptions(
          "user-1",
          Promise.resolve({ analyticsEngine: aeConfig, fetchedAt: Date.now() }),
        ),
      ),
    ).toEqual(aeConfig);
    expect(
      await snapClient.fetchQuery(
        turnstileSettingsQueryOptions(
          "user-1",
          Promise.resolve({
            loginTurnstile: turnstileConfig,
            fetchedAt: Date.now(),
          }),
        ),
      ),
    ).toEqual(turnstileConfig);
    expect(
      await snapClient.fetchQuery(
        emailSettingsQueryOptions(
          "user-1",
          Promise.resolve({
            notificationEmail: emailConfig,
            fetchedAt: Date.now(),
          }),
        ),
      ),
    ).toEqual(emailConfig);
    expect(
      await snapClient.fetchQuery(
        retentionSettingsQueryOptions(
          "user-1",
          Promise.resolve({
            scheduledTaskRetention: retention,
            fetchedAt: Date.now(),
          }),
        ),
      ),
    ).toEqual(retention);
    expect(
      await snapClient.fetchQuery(
        adminTeamsQueryOptions(
          "user-1",
          Promise.resolve({
            teams,
            fetchedAt: Date.now(),
          } as AdminTeamsInitialData),
        ),
      ),
    ).toEqual(teams);
    expect(
      await snapClient.fetchQuery(
        adminUsersQueryOptions(
          "user-1",
          Promise.resolve({
            users,
            fetchedAt: Date.now(),
          } as AdminUsersInitialData),
        ),
      ),
    ).toEqual(users);
  });
});
