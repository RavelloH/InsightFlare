import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import type { PublicAnalyticsEngineConfig } from "@/lib/analytics-engine-config";
import type { AdminPublicLoginTurnstileConfig } from "@/lib/auth/login-turnstile-config";
import {
  type AccountNotificationPreferencesInitialData,
  type AdminTeamsInitialData,
  type AdminUsersInitialData,
  type ApiKeysInitialData,
  consumeManagementSnapshot,
  managementQueryOptions,
  type NotificationCenterInitialData,
  type ScheduledTasksInitialData,
  type SiteSettingsInitialData,
  type SystemSettingsInitialData,
  type TeamInviteData,
  type TeamManagementInitialData,
  type TeamNotificationsInitialData,
} from "@/lib/dashboard/management-data";
import { loadWorkspaceSiteInventory } from "@/lib/dashboard/route-data";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import {
  type AccountUserData,
  type ApiKeyData,
  type MemberData,
  normalizeNotificationPreferencesData,
  type NotificationMessageData,
  type NotificationPreferencesData,
  type NotificationRuleData,
  type SiteData,
  type TeamData,
} from "@/lib/dashboard-api/client/edge";
import type { Locale } from "@/lib/i18n/config";
import type { PublicNotificationEmailConfig } from "@/lib/notifications/email-config";
import type { NotificationPlaces } from "@/lib/notifications/links";
import type { ScheduledTasksData } from "@/lib/scheduled-tasks";
import type { SiteSettingsConfig } from "@/lib/site-settings";

export const SCHEDULED_TASK_RUN_PAGE_SIZE = 50;

export type WorkspaceInventory = Record<string, SiteData[] | null>;

export function siteConfigQueryOptions(
  userId: string,
  siteId: string,
  deferred?: Promise<Pick<
    SiteSettingsInitialData,
    "config" | "fetchedAt"
  > | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "site-config", siteId, userId],
    (signal) =>
      requestAdminService<SiteSettingsConfig>("site-config", {
        params: { siteId },
        signal,
      }),
    (snapshot: Pick<SiteSettingsInitialData, "config" | "fetchedAt">) =>
      snapshot.config,
    deferred,
    retainInFlight,
  );
}

export function siteSnippetQueryOptions(
  userId: string,
  siteId: string,
  deferred?: Promise<Pick<
    SiteSettingsInitialData,
    "scriptSnippet" | "fetchedAt"
  > | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "site-script-snippet", siteId, userId],
    async (signal) =>
      (
        await requestAdminService<{
          siteId: string;
          src: string;
          snippet: string;
        }>("script-snippet", { params: { siteId }, signal })
      ).snippet,
    (snapshot: Pick<SiteSettingsInitialData, "scriptSnippet" | "fetchedAt">) =>
      snapshot.scriptSnippet,
    deferred,
    retainInFlight,
  );
}

export function notificationCenterQueryOptions(
  userId: string,
  locale: Locale,
  teamId: string | undefined,
  ruleId: string,
  deferred?: Promise<NotificationCenterInitialData | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    [
      "dashboard",
      "notification-messages",
      teamId ?? "",
      ruleId,
      locale,
      userId,
    ],
    (signal) =>
      requestAdminService<{
        messages: NotificationMessageData[];
        places?: NotificationPlaces;
        unreadAttentionCount: number;
      }>("notifications", {
        params: { teamId, ruleId: ruleId || undefined, locale, limit: 80 },
        signal,
      }),
    (snapshot: NotificationCenterInitialData) => ({
      messages: snapshot.messages as NotificationMessageData[],
      places: snapshot.places,
      unreadAttentionCount: snapshot.unreadAttentionCount,
    }),
    deferred,
    retainInFlight,
  );
}

export function apiKeysQueryOptions(
  userId: string,
  teamId: string,
  deferred?: Promise<ApiKeysInitialData | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "api-keys", teamId, userId],
    (signal) =>
      requestAdminService<ApiKeyData[]>("api-keys", {
        params: { teamId },
        signal,
      }),
    (snapshot: ApiKeysInitialData) => snapshot.keys,
    deferred,
    retainInFlight,
  );
}

export function teamNotificationsQueryOptions(
  userId: string,
  teamId: string,
  deferred?: Promise<TeamNotificationsInitialData | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "team-notification-rules", teamId, userId],
    async (signal) => {
      const [rules, sites, members, emailConfig] = await Promise.all([
        requestAdminService<NotificationRuleData[]>("notification-rules", {
          params: { teamId },
          signal,
        }),
        requestAdminService<SiteData[]>("sites", {
          params: { teamId },
          signal,
        }),
        requestAdminService<MemberData[]>("members", {
          params: { teamId },
          signal,
        }),
        requestAdminService<PublicNotificationEmailConfig>(
          "notification-email",
          { signal },
        ).catch(() => null),
      ]);
      return {
        rules,
        sites,
        members,
        emailConfigured: Boolean(
          emailConfig?.enabled &&
          emailConfig.provider === "resend" &&
          emailConfig.fromEmail &&
          emailConfig.resend.configured,
        ),
      };
    },
    (snapshot: TeamNotificationsInitialData) => ({
      rules: snapshot.rules as NotificationRuleData[],
      sites: snapshot.sites,
      members: snapshot.members,
      emailConfigured: snapshot.emailConfigured,
    }),
    deferred,
    retainInFlight,
  );
}

export function teamManagementQueryOptions(
  userId: string,
  teamId: string,
  canManage: boolean,
  deferred?: Promise<TeamManagementInitialData | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "team-management-data", teamId, canManage, userId],
    async (signal) => {
      const [members, invites, sites] = await Promise.all([
        requestAdminService<MemberData[]>("members", {
          params: { teamId },
          signal,
        }),
        canManage
          ? requestAdminService<TeamInviteData[]>("team-invites", {
              params: { teamId },
              signal,
            })
          : Promise.resolve([]),
        canManage
          ? requestAdminService<SiteData[]>("sites", {
              params: { teamId },
              signal,
            })
          : Promise.resolve([]),
      ]);
      return { members, invites, sites, fetchedAt: Date.now() };
    },
    (snapshot: TeamManagementInitialData) => snapshot,
    deferred,
    retainInFlight,
  );
}

export function accountPreferencesQueryOptions(
  userId: string,
  deferred?: Promise<AccountNotificationPreferencesInitialData | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "notification-preferences", userId],
    (signal) =>
      requestAdminService<NotificationPreferencesData>(
        "notifications/preferences",
        { signal },
      ).then(normalizeNotificationPreferencesData),
    (snapshot: AccountNotificationPreferencesInitialData) =>
      snapshot.preferences,
    deferred,
    retainInFlight,
  );
}

export function workspaceInventoryQueryOptions(
  userId: string,
  teamIds: string[],
  readDeferred?: () => Promise<WorkspaceInventory | null> | undefined,
) {
  return queryOptions({
    queryKey: ["workspace", "inventory", userId, ...teamIds],
    queryFn: async () =>
      (await readDeferred?.()?.catch(() => null)) ??
      loadWorkspaceSiteInventory({ data: { teamIds } }),
    staleTime: 15_000,
  });
}

async function fetchScheduledTasksPage(params: {
  status?: string;
  limit?: number;
  cursor?: string | null;
  signal?: AbortSignal;
}): Promise<ScheduledTasksData> {
  const query: Record<string, string | number> = {
    limit: params.limit ?? SCHEDULED_TASK_RUN_PAGE_SIZE,
  };
  if (params.cursor) query.cursor = params.cursor;
  if (params.status && params.status !== "all") {
    query.status = params.status;
  }
  return requestAdminService<ScheduledTasksData>("scheduled-tasks", {
    params: query,
    signal: params.signal,
  });
}

export function scheduledTasksQueryOptions(
  userId: string,
  status: string,
  deferred?: Promise<ScheduledTasksInitialData | null> | null,
  retainInFlight = false,
) {
  const key = ["dashboard", "scheduled-tasks", status, userId] as const;
  return infiniteQueryOptions({
    queryKey: key,
    queryFn: async (context): Promise<ScheduledTasksData> => {
      if (status === "all" && context.pageParam === null) {
        const snapshot = await consumeManagementSnapshot(
          context.client,
          key,
          deferred,
        );
        if (snapshot) return snapshot;
      }
      return fetchScheduledTasksPage({
        status,
        cursor: context.pageParam,
        limit: SCHEDULED_TASK_RUN_PAGE_SIZE,
        signal: retainInFlight ? undefined : context.signal,
      });
    },
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) =>
      lastPage.runs.pagination.hasMore
        ? lastPage.runs.pagination.nextCursor
        : undefined,
    staleTime: status === "all" ? 30_000 : 0,
  });
}

export function analyticsEngineSettingsQueryOptions(
  userId: string,
  deferred?: Promise<Pick<
    SystemSettingsInitialData,
    "analyticsEngine" | "fetchedAt"
  > | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "analytics-engine-config", userId],
    (signal) =>
      requestAdminService<PublicAnalyticsEngineConfig>(
        "analytics-engine-config",
        { signal },
      ),
    (
      snapshot: Pick<
        SystemSettingsInitialData,
        "analyticsEngine" | "fetchedAt"
      >,
    ) => snapshot.analyticsEngine,
    deferred,
    retainInFlight,
  );
}

export function turnstileSettingsQueryOptions(
  userId: string,
  deferred?: Promise<Pick<
    SystemSettingsInitialData,
    "loginTurnstile" | "fetchedAt"
  > | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "login-turnstile-config", userId],
    (signal) =>
      requestAdminService<AdminPublicLoginTurnstileConfig>("login-turnstile", {
        signal,
      }),
    (
      snapshot: Pick<SystemSettingsInitialData, "loginTurnstile" | "fetchedAt">,
    ) => snapshot.loginTurnstile,
    deferred,
    retainInFlight,
  );
}

export function emailSettingsQueryOptions(
  userId: string,
  deferred?: Promise<Pick<
    SystemSettingsInitialData,
    "notificationEmail" | "fetchedAt"
  > | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "notification-email-config", userId],
    (signal) =>
      requestAdminService<PublicNotificationEmailConfig>("notification-email", {
        signal,
      }),
    (
      snapshot: Pick<
        SystemSettingsInitialData,
        "notificationEmail" | "fetchedAt"
      >,
    ) => snapshot.notificationEmail,
    deferred,
    retainInFlight,
  );
}

export function retentionSettingsQueryOptions(
  userId: string,
  deferred?: Promise<Pick<
    SystemSettingsInitialData,
    "scheduledTaskRetention" | "fetchedAt"
  > | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "scheduled-task-retention", userId],
    async (signal) =>
      (
        await requestAdminService<ScheduledTasksData>("scheduled-tasks", {
          params: { limit: 1 },
          signal,
        })
      ).retention,
    (
      snapshot: Pick<
        SystemSettingsInitialData,
        "scheduledTaskRetention" | "fetchedAt"
      >,
    ) => snapshot.scheduledTaskRetention,
    deferred,
    retainInFlight,
  );
}

export function adminTeamsQueryOptions(
  userId: string,
  deferred?: Promise<AdminTeamsInitialData | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "admin-teams", userId],
    (signal) => requestAdminService<TeamData[]>("teams", { signal }),
    (snapshot: AdminTeamsInitialData) => snapshot.teams,
    deferred,
    retainInFlight,
  );
}

export function adminUsersQueryOptions(
  userId: string,
  deferred?: Promise<AdminUsersInitialData | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "admin-users", userId],
    (signal) => requestAdminService<AccountUserData[]>("users", { signal }),
    (snapshot: AdminUsersInitialData) => snapshot.users,
    deferred,
    retainInFlight,
  );
}
