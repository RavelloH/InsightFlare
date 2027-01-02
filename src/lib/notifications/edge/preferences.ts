import {
  compileD1Mutation,
  compileD1Query,
  createD1DatabaseClient,
  eq,
  filter,
  limit,
  param,
  project,
  scan,
  unixepoch,
  update,
} from "@/lib/db";
import { schema } from "@/lib/db/schema";
import type { Env } from "@/lib/edge/types";
import {
  type NotificationFilters,
  readFilter,
} from "@/lib/notifications/filters";
import { safeJsonStringify } from "@/lib/notifications/json";
import type {
  NotificationChannel,
  NotificationMessageType,
} from "@/lib/notifications/message-types";

function database(env: Pick<Env, "DB">) {
  return createD1DatabaseClient(env.DB);
}

export interface NotificationPreferences {
  inApp: boolean;
  email: boolean;
  /** What is mailed; the inbox keeps everything. */
  emailScope: {
    teamIds: string[] | null;
    siteIds: string[] | null;
  } & NotificationFilters;
  /** Empty for the language of the account. */
  emailLocale: string;
  webPush: boolean;
  attention: {
    reportsCreateUnread: boolean;
    milestonesCreateUnread: boolean;
    alertsCreateUnread: boolean;
  };
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  inApp: true,
  email: true,
  emailScope: {
    teamIds: null,
    siteIds: null,
    types: null,
    severities: null,
  },
  emailLocale: "",
  webPush: false,
  attention: {
    reportsCreateUnread: false,
    milestonesCreateUnread: false,
    alertsCreateUnread: true,
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parseMaybeJson(input: unknown): unknown {
  if (typeof input !== "string") return input;
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return {};
  }
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** Anything unreadable is nothing, never everything. */
function idsOrAll(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string")
    : [];
}

function emailScopeOf(value: unknown): NotificationPreferences["emailScope"] {
  if (value === undefined || value === null) {
    return { teamIds: null, siteIds: null, types: null, severities: null };
  }
  if (!isRecord(value)) {
    return { teamIds: [], siteIds: [], types: [], severities: [] };
  }
  return {
    teamIds: idsOrAll(value.teamIds),
    siteIds: idsOrAll(value.siteIds),
    types: readFilter(value.types),
    severities: readFilter(value.severities),
  };
}

/** Whoever does not name types or severities leaves them as saved. */
function emailScopeUpdate(
  current: NotificationPreferences["emailScope"],
  value: unknown,
): NotificationPreferences["emailScope"] {
  if (value === undefined) return current;
  const next = emailScopeOf(value);
  if (!isRecord(value)) return next;
  return {
    ...next,
    ...(value.types === undefined ? { types: current.types } : {}),
    ...(value.severities === undefined
      ? { severities: current.severities }
      : {}),
  };
}

export function normalizeNotificationPreferences(
  input: unknown,
): NotificationPreferences {
  const raw = parseMaybeJson(input);
  if (!isRecord(raw)) return DEFAULT_NOTIFICATION_PREFERENCES;

  const attention = isRecord(raw.attention) ? raw.attention : {};
  const defaults = DEFAULT_NOTIFICATION_PREFERENCES;
  return {
    inApp: true,
    email: booleanOr(raw.email, defaults.email),
    emailScope: emailScopeOf(raw.emailScope),
    emailLocale: typeof raw.emailLocale === "string" ? raw.emailLocale : "",
    webPush: booleanOr(raw.webPush, defaults.webPush),
    attention: {
      reportsCreateUnread: booleanOr(
        attention.reportsCreateUnread,
        defaults.attention.reportsCreateUnread,
      ),
      milestonesCreateUnread: booleanOr(
        attention.milestonesCreateUnread,
        defaults.attention.milestonesCreateUnread,
      ),
      alertsCreateUnread: booleanOr(
        attention.alertsCreateUnread,
        defaults.attention.alertsCreateUnread,
      ),
    },
  };
}

export function mergeNotificationPreferencesUpdate(
  currentInput: unknown,
  updateInput: unknown,
): NotificationPreferences {
  const current = normalizeNotificationPreferences(currentInput);
  if (!isRecord(updateInput)) return current;
  const attention = isRecord(updateInput.attention)
    ? updateInput.attention
    : {};
  return {
    inApp: true,
    email: booleanOr(updateInput.email, current.email),
    emailScope: emailScopeUpdate(current.emailScope, updateInput.emailScope),
    emailLocale:
      typeof updateInput.emailLocale === "string"
        ? updateInput.emailLocale.trim().slice(0, 64)
        : current.emailLocale,
    webPush: current.webPush,
    attention: {
      reportsCreateUnread: booleanOr(
        attention.reportsCreateUnread,
        current.attention.reportsCreateUnread,
      ),
      milestonesCreateUnread: booleanOr(
        attention.milestonesCreateUnread,
        current.attention.milestonesCreateUnread,
      ),
      alertsCreateUnread: booleanOr(
        attention.alertsCreateUnread,
        current.attention.alertsCreateUnread,
      ),
    },
  };
}

export async function getUserNotificationPreferences(
  env: Env,
  userId: string,
): Promise<NotificationPreferences> {
  const users = scan(schema.users);
  const matchingUser = filter(users, eq(users.columns.id, param(userId)));
  const row = await database(env).first(
    compileD1Query(
      limit(
        project(matchingUser, {
          preferencesJson: matchingUser.columns.notification_preferences_json,
        }),
        1,
      ),
      { tag: "notifications.users.first" },
    ),
  );
  return normalizeNotificationPreferences(row?.preferencesJson);
}

export async function updateUserNotificationPreferences(
  env: Env,
  input: { userId: string; preferences: unknown },
): Promise<NotificationPreferences> {
  const current = await getUserNotificationPreferences(env, input.userId);
  const next = mergeNotificationPreferencesUpdate(current, input.preferences);
  await database(env).run(
    compileD1Mutation(
      update(schema.users, (columns) => ({
        set: {
          notification_preferences_json: safeJsonStringify(next),
          updated_at: unixepoch(),
        },
        where: eq(columns.id, param(input.userId)),
      })),
      { tag: "notifications.preferences.update" },
    ),
  );
  return next;
}

export function isNotificationChannelEnabled(
  preferences: NotificationPreferences,
  channel: NotificationChannel,
): boolean {
  if (channel === "inApp") return true;
  if (channel === "email") return preferences.email;
  if (channel === "webPush") return preferences.webPush;
  return false;
}

export function shouldCreateUnreadAttention(input: {
  preferences: NotificationPreferences;
  type: NotificationMessageType;
  fallback: boolean;
}): boolean {
  if (input.type === "report") {
    return input.preferences.attention.reportsCreateUnread;
  }
  if (input.type === "milestone") {
    return input.preferences.attention.milestonesCreateUnread;
  }
  if (
    input.type === "threshold" ||
    input.type === "change" ||
    input.type === "health" ||
    input.type === "insight"
  ) {
    return input.preferences.attention.alertsCreateUnread;
  }
  return input.fallback;
}
