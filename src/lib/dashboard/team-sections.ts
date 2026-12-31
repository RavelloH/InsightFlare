import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

export type TeamTab =
  | "sites"
  | "insights"
  | "site-management"
  | "widgets"
  | "notifications"
  | "public-links"
  | "api-keys"
  | "settings";

export type ManagementSectionKey =
  | "manage-users"
  | "manage-teams"
  | "version-updates"
  | "scheduled-tasks"
  | "request-observation"
  | "system-performance"
  | "smart-index"
  | "ai-services"
  | "system-settings";

export interface DashboardSectionItem {
  key: string;
  label: string;
  href: string;
}

const TEAM_TABS_ALWAYS: readonly TeamTab[] = ["sites", "insights"] as const;
const TEAM_TABS_MANAGE: readonly TeamTab[] = [
  "widgets",
  "notifications",
  "public-links",
  "api-keys",
  "site-management",
  "settings",
] as const;

function teamTabLabel(messages: AppMessages, tab: TeamTab): string {
  if (tab === "sites") return messages.teamManagement.sites.title;
  if (tab === "insights") return messages.insights.title;
  if (tab === "site-management") return messages.managementNav.sites;
  if (tab === "widgets") return messages.teamManagement.widgets.title;
  if (tab === "notifications")
    return messages.teamManagement.notifications.title;
  if (tab === "public-links") return messages.teamManagement.publicLinks.title;
  if (tab === "api-keys") return messages.teamManagement.apiKeys.title;
  return messages.teamManagement.settings.title;
}

function managementLabel(
  messages: AppMessages,
  key: ManagementSectionKey,
): string {
  if (key === "manage-users") return messages.managementNav.users;
  if (key === "manage-teams") return messages.managementNav.teams;
  if (key === "version-updates") return messages.managementNav.versionUpdates;
  if (key === "scheduled-tasks") return messages.managementNav.scheduledTasks;
  if (key === "request-observation")
    return messages.managementNav.requestObservation;
  if (key === "ai-services") return messages.aiUsage.title;
  if (key === "system-settings") return messages.managementNav.systemSettings;
  if (key === "smart-index") return messages.managementNav.smartIndex;
  return messages.managementNav.systemPerformance;
}

function buildTeamTabPath(
  locale: Locale,
  teamSlug: string,
  tab: TeamTab,
): string {
  const base = `/${locale}/app/${teamSlug}`;
  if (tab === "sites") return base;
  if (tab === "site-management") return `${base}/manage/sites`;
  // A site could already have the address "insights".
  if (tab === "insights") return `${base}/manage/insights`;
  return `${base}/${tab}`;
}

function buildManagementPath(
  locale: Locale,
  key: ManagementSectionKey,
): string {
  if (key === "manage-users") return `/${locale}/app/manage/users`;
  if (key === "manage-teams") return `/${locale}/app/manage/teams`;
  if (key === "version-updates") return `/${locale}/app/manage/version-updates`;
  if (key === "scheduled-tasks") return `/${locale}/app/manage/scheduled-tasks`;
  if (key === "request-observation")
    return `/${locale}/app/manage/request-observation`;
  if (key === "ai-services") return `/${locale}/app/manage/ai`;
  if (key === "system-settings") return `/${locale}/app/manage/system-settings`;
  if (key === "smart-index") return `/${locale}/app/manage/smart-index`;
  return `/${locale}/app/manage/system-performance`;
}

export function buildTeamSections(
  locale: Locale,
  teamSlug: string,
  messages: AppMessages,
  canManage: boolean,
): DashboardSectionItem[] {
  const tabs = canManage
    ? [...TEAM_TABS_ALWAYS, ...TEAM_TABS_MANAGE]
    : [...TEAM_TABS_ALWAYS];
  return tabs.map((tab) => ({
    key: tab,
    label: teamTabLabel(messages, tab),
    href: buildTeamTabPath(locale, teamSlug, tab),
  }));
}

export function buildManagementSections(
  locale: Locale,
  messages: AppMessages,
): DashboardSectionItem[] {
  const keys: readonly ManagementSectionKey[] = [
    "manage-users",
    "manage-teams",
    "version-updates",
    "scheduled-tasks",
    "request-observation",
    "system-performance",
    "smart-index",
    "ai-services",
    "system-settings",
  ] as const;
  return keys.map((key) => ({
    key,
    label: managementLabel(messages, key),
    href: buildManagementPath(locale, key),
  }));
}
