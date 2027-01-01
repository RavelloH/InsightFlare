import { toTeamRole } from "@/lib/dashboard/permissions";
import {
  and,
  caseWhen,
  coalesce,
  compileD1Mutation,
  compileD1Query,
  createD1DatabaseClient,
  deleteFrom,
  distinct,
  eq,
  filter,
  gt,
  inList,
  insert,
  inSubquery,
  isNotNull,
  isNull,
  join,
  limit,
  lte,
  neq,
  or,
  param,
  project,
  scan,
  schema,
  sort,
  update,
} from "@/lib/db";
import {
  canManageSite,
  canManageTeam,
  siteTeam,
  teamById,
} from "@/lib/edge/admin/access";
import type { Actor } from "@/lib/edge/admin/auth";
import {
  canAccessMemberSite,
  hasFullMemberSiteAccess,
  parseMemberSiteIdsJson,
} from "@/lib/edge/auth/member-site-access";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";
import { clampString } from "@/lib/edge/utils";
import {
  notificationRecipientRows,
  notificationRuleRows,
} from "@/lib/notifications/edge/database-projections";
import { isInsightRule } from "@/lib/notifications/insight-condition";
import { safeJsonStringify, safeParseRecord } from "@/lib/notifications/json";
import {
  normalizeNotificationRuleType,
  type NotificationRuleType,
  type StoredNotificationRuleType,
} from "@/lib/notifications/message-types";
import {
  isMetricRuleType,
  readMetricRuleCondition,
} from "@/lib/notifications/metric-condition";
import {
  computeNextNotificationRunAt,
  normalizeNotificationSchedule,
  type NotificationScheduleConfig,
} from "@/lib/notifications/schedule";

import {
  requireNotificationChannelsEnabled,
  requireRuleChannels,
} from "./channel-store";
import { initialInsightRuleState } from "./insight-rule";
import {
  NotificationConditionError,
  notificationConditionError,
  notificationConditionForWrite,
} from "./metric-filter";
export type NotificationRecipientConfig = (
  | { mode: "creator" }
  | { mode: "team_admins" }
  | { mode: "all_team_members" }
  | { mode: "users"; userIds: string[] }
  /** No members, channels only. */
  | { mode: "none" }
  /** Saved by a version that knows more; nobody is told. */
  | { mode: "unsupported" }
) & {
  /** Team channels told besides the members. */
  channels?: string[];
};
const CHANNELS_PER_RULE = 20;
export interface NotificationRule {
  id: string;
  teamId: string;
  siteId: string | null;
  name: string;
  description: string;
  type: StoredNotificationRuleType;
  enabled: boolean;
  schedule: NotificationScheduleConfig;
  condition: Record<string, unknown>;
  recipient: NotificationRecipientConfig;
  state: Record<string, unknown>;
  lastCheckedAt: number | null;
  lastTriggeredAt: number | null;
  nextRunAt: number | null;
  cooldownUntil: number | null;
  createdByUserId: string | null;
  createdAt: number;
  updatedAt: number;
}
interface RuleRow {
  id: string;
  teamId: string;
  siteId: string | null;
  name: string;
  description: string | null;
  type: string;
  enabled: number;
  scheduleJson: string;
  conditionJson: string;
  recipientJson: string;
  stateJson?: string | null;
  lastCheckedAt: number | null;
  lastTriggeredAt: number | null;
  nextRunAt: number | null;
  cooldownUntil: number | null;
  createdByUserId: string | null;
  createdAt: number;
  updatedAt: number;
}
interface NotificationRuleStorageRow extends Omit<RuleRow, "id"> {
  id: string | null;
}
export interface NotificationRecipient {
  id: string;
  email: string;
  preferencesJson: string;
  preferredLocale?: string | null;
  timeZone?: string | null;
  /** The only sites this person may see; missing when there is no limit. */
  siteIds?: string[];
}
interface NotificationRecipientStorageRow extends Omit<
  NotificationRecipient,
  "id" | "siteIds"
> {
  id: string | null;
  email: string;
  preferencesJson: string;
  systemRole: string;
  teamOwnerId: string;
  /** Null for people who are not members of the team. */
  teamRole: string | null;
  siteIdsJson: string | null;
}
export interface CreateNotificationRuleInput {
  teamId: string;
  siteId?: string | null;
  name: string;
  description?: string;
  type?: NotificationRuleType;
  enabled?: boolean;
  schedule?: unknown;
  condition?: Record<string, unknown>;
  recipient?: NotificationRecipientConfig;
}
export interface UpdateNotificationRuleInput {
  ruleId: string;
  teamId?: string;
  siteId?: string | null;
  name?: string;
  description?: string;
  type?: NotificationRuleType;
  enabled?: boolean;
  schedule?: unknown;
  condition?: Record<string, unknown>;
  recipient?: NotificationRecipientConfig;
}
function notificationRuleDatabase(env: Env) {
  return createD1DatabaseClient(env.DB);
}

function requireNotificationRuleRow(row: NotificationRuleStorageRow): RuleRow {
  if (typeof row.id !== "string") {
    throw new Error("notification_rule_row_missing_id");
  }
  return { ...row, id: row.id };
}

function requireNotificationRecipientRow(
  row: NotificationRecipientStorageRow,
): NotificationRecipient {
  if (typeof row.id !== "string" || typeof row.email !== "string") {
    throw new Error("notification_recipient_row_missing_identity");
  }
  if (
    typeof row.preferencesJson !== "string" ||
    (typeof row.preferredLocale !== "string" && row.preferredLocale !== null) ||
    (typeof row.timeZone !== "string" && row.timeZone !== null)
  ) {
    throw new Error("notification_recipient_row_invalid_preferences");
  }
  // Owners and admins see every site, whatever is stored for them.
  const siteIds =
    row.systemRole !== "admin" &&
    row.teamOwnerId !== row.id &&
    row.teamRole !== null &&
    toTeamRole(row.teamRole) === "member"
      ? parseMemberSiteIdsJson(row.siteIdsJson)
      : [];
  return {
    id: row.id,
    email: row.email,
    preferencesJson: row.preferencesJson,
    preferredLocale: row.preferredLocale,
    timeZone: row.timeZone,
    ...(hasFullMemberSiteAccess(siteIds) ? {} : { siteIds }),
  };
}
function cleanUserIds(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return Array.from(
    new Set(
      input
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter(Boolean)
        .map((item) => clampString(item, 120)),
    ),
  ).slice(0, 200);
}
function memberRecipient(
  raw: Record<string, unknown>,
): NotificationRecipientConfig {
  if (raw.mode === undefined || raw.mode === "creator") {
    return { mode: "creator" };
  }
  if (raw.mode === "team_admins") return { mode: "team_admins" };
  if (raw.mode === "all_team_members") return { mode: "all_team_members" };
  if (raw.mode === "users") {
    return { mode: "users", userIds: cleanUserIds(raw.userIds) };
  }
  return { mode: "unsupported" };
}
/**
 * Rules with members only are saved without a version; one that has channels
 * is saved as `{ version: 2, members, channels: [{ channelId }] }`.
 */
export function normalizeNotificationRecipientConfig(
  input: unknown,
): NotificationRecipientConfig {
  const raw = safeParseRecord(input);
  if (raw.version === undefined) return memberRecipient(raw);
  if (raw.version !== 2 || !Array.isArray(raw.channels)) {
    return { mode: "unsupported" };
  }
  const channels = raw.channels.map((item) => safeParseRecord(item).channelId);
  if (!channels.every((id): id is string => typeof id === "string" && !!id)) {
    return { mode: "unsupported" };
  }
  const saved = safeParseRecord(raw.members);
  const members: NotificationRecipientConfig =
    raw.members === null
      ? { mode: "none" }
      : saved.mode === undefined
        ? { mode: "unsupported" }
        : memberRecipient(saved);
  if (members.mode === "unsupported" || channels.length === 0) return members;
  return { ...members, channels: [...new Set(channels)] };
}
function storedRecipient(recipient: NotificationRecipientConfig): string {
  const { channels, ...members } = recipient;
  if (!channels) return safeJsonStringify(members);
  return safeJsonStringify({
    version: 2,
    members: members.mode === "none" ? null : members,
    channels: channels.map((channelId) => ({ channelId })),
  });
}
function recipientForWrite(
  env: Env,
  input: unknown,
  savedChannels: readonly string[] = [],
): NotificationRecipientConfig {
  const recipient = normalizeNotificationRecipientConfig(input);
  if (
    recipient.mode === "unsupported" ||
    (recipient.mode === "none" && !recipient.channels) ||
    (recipient.channels?.length ?? 0) > CHANNELS_PER_RULE
  ) {
    throw new Error("Invalid notification recipient");
  }
  // Turning channels off still allows saving rules that already have them.
  if (recipient.channels?.some((id) => !savedChannels.includes(id))) {
    requireNotificationChannelsEnabled(env);
  }
  return recipient;
}
function channelRefInserts(ruleId: string, channelIds: readonly string[] = []) {
  return channelIds.map((channelId) =>
    compileD1Mutation(
      insert(schema.notification_rule_channel_refs, {
        rule_id: ruleId,
        channel_id: channelId,
      }),
      { tag: "notifications.channel_refs.insert" },
    ),
  );
}
function ruleTypeForWrite(
  input: unknown,
  condition: Record<string, unknown>,
): NotificationRuleType {
  const type = normalizeNotificationRuleType(input);
  if (type === "unsupported") {
    throw new Error("Invalid notification rule type");
  }
  return isInsightRule(type, condition) ? "insight" : type;
}
export function mapNotificationRule(row: RuleRow): NotificationRule {
  const type = normalizeNotificationRuleType(row.type);
  const condition = safeParseRecord(row.conditionJson);
  return {
    id: String(row.id ?? ""),
    teamId: String(row.teamId ?? ""),
    siteId:
      row.siteId === null || row.siteId === undefined
        ? null
        : String(row.siteId),
    name: String(row.name ?? ""),
    description: String(row.description ?? ""),
    type: isInsightRule(type, condition) ? "insight" : type,
    enabled: Number(row.enabled ?? 0) === 1,
    schedule: normalizeNotificationSchedule(row.scheduleJson),
    condition,
    recipient: normalizeNotificationRecipientConfig(row.recipientJson),
    state: safeParseRecord(row.stateJson),
    lastCheckedAt:
      row.lastCheckedAt === null || row.lastCheckedAt === undefined
        ? null
        : Number(row.lastCheckedAt),
    lastTriggeredAt:
      row.lastTriggeredAt === null || row.lastTriggeredAt === undefined
        ? null
        : Number(row.lastTriggeredAt),
    nextRunAt:
      row.nextRunAt === null || row.nextRunAt === undefined
        ? null
        : Number(row.nextRunAt),
    cooldownUntil:
      row.cooldownUntil === null || row.cooldownUntil === undefined
        ? null
        : Number(row.cooldownUntil),
    createdByUserId:
      row.createdByUserId === null || row.createdByUserId === undefined
        ? null
        : String(row.createdByUserId),
    createdAt: Number(row.createdAt ?? 0),
    updatedAt: Number(row.updatedAt ?? 0),
  };
}
export async function getNotificationRule(
  env: Env,
  ruleId: string,
): Promise<NotificationRule | null> {
  const selected = notificationRuleRows();
  const matching = filter(selected, eq(selected.columns.id, param(ruleId)));
  const row = await notificationRuleDatabase(env).first(
    compileD1Query(limit(matching, 1), {
      tag: "notifications.notification_rules.first",
    }),
  );
  return row ? mapNotificationRule(requireNotificationRuleRow(row)) : null;
}
async function requireCanManageRuleScope(
  env: Env,
  actor: Actor,
  input: { teamId: string; siteId?: string | null },
): Promise<boolean> {
  if (!input.teamId) return false;
  if (!(await canManageTeam(env, actor, input.teamId))) return false;
  if (input.siteId) {
    const ownerTeamId = await siteTeam(env, input.siteId);
    if (ownerTeamId !== input.teamId) return false;
    if (!(await canManageSite(env, actor, input.siteId))) {
      return false;
    }
  }
  return true;
}
async function canManageSourceRule(
  env: Env,
  actor: Actor,
  rule: { teamId: string; siteId: string | null },
): Promise<{ allowed: boolean; mismatchedSite: boolean }> {
  if (!rule.teamId) return { allowed: false, mismatchedSite: false };
  if (!(await canManageTeam(env, actor, rule.teamId))) {
    return { allowed: false, mismatchedSite: false };
  }
  if (!rule.siteId) {
    return { allowed: true, mismatchedSite: false };
  }
  const ownerTeamId = await siteTeam(env, rule.siteId);
  if (ownerTeamId !== rule.teamId) {
    return { allowed: false, mismatchedSite: true };
  }
  const allowed = await canManageSite(env, actor, rule.siteId);
  return { allowed, mismatchedSite: false };
}
function isDisableOnlyRuleUpdate(input: UpdateNotificationRuleInput): boolean {
  return (
    input.enabled === false &&
    input.teamId === undefined &&
    !Object.prototype.hasOwnProperty.call(input, "siteId") &&
    input.name === undefined &&
    input.description === undefined &&
    input.type === undefined &&
    input.schedule === undefined &&
    input.condition === undefined &&
    input.recipient === undefined
  );
}
async function areUsersInTeam(
  env: Env,
  teamId: string,
  userIds: readonly string[],
): Promise<boolean> {
  if (userIds.length === 0) return true;
  const team = await teamById(env, teamId);
  if (!team) return false;
  const allowedIds = new Set<string>();
  if (team.ownerUserId) {
    allowedIds.add(team.ownerUserId);
  }
  const pendingIds = userIds.filter((id) => !allowedIds.has(id));
  if (pendingIds.length === 0) return true;
  const database = notificationRuleDatabase(env);
  const members = scan(schema.team_members);
  for (let offset = 0; offset < pendingIds.length; offset += 90) {
    const chunk = pendingIds.slice(offset, offset + 90);
    const matching = filter(
      members,
      and(
        eq(members.columns.team_id, param(teamId)),
        inList(members.columns.user_id, chunk),
      ),
    );
    const rows = await database.all(
      compileD1Query(project(matching, { userId: matching.columns.user_id }), {
        tag: "notifications.team_members.all",
      }),
    );
    for (const row of rows.results) {
      if (typeof row.userId === "string") {
        allowedIds.add(row.userId);
      }
    }
  }
  return userIds.every((id) => allowedIds.has(id));
}
export async function createNotificationRule(
  env: Env,
  actor: Actor,
  input: CreateNotificationRuleInput,
): Promise<NotificationRule> {
  if (!(await requireCanManageRuleScope(env, actor, input))) {
    throw new Error("Forbidden");
  }
  const now = Math.floor(appNow() / 1000);
  const id = crypto.randomUUID();
  const schedule = normalizeNotificationSchedule(input.schedule);
  const nextRunAt = computeNextNotificationRunAt(schedule, now);
  const type = ruleTypeForWrite(input.type ?? "test", input.condition ?? {});
  const condition = notificationConditionForWrite(
    type,
    input.condition ?? {},
    schedule,
  );
  const recipient = recipientForWrite(
    env,
    input.recipient ?? { mode: "creator" },
  );
  await requireRuleChannels(
    env,
    { teamId: input.teamId, siteId: input.siteId ?? null },
    recipient.channels ?? [],
  );
  if (
    recipient.mode === "users" &&
    recipient.userIds.length > 0 &&
    !(await areUsersInTeam(env, input.teamId, recipient.userIds))
  ) {
    throw new Error("Forbidden");
  }
  await notificationRuleDatabase(env).batch([
    compileD1Mutation(
      insert(schema.notification_rules, {
        id,
        team_id: input.teamId,
        site_id: input.siteId ?? null,
        name: clampString(input.name.trim() || "Notification rule", 160),
        description: clampString((input.description ?? "").trim(), 1000),
        type,
        enabled: input.enabled === false ? 0 : 1,
        schedule_json: safeJsonStringify(schedule),
        condition_json: safeJsonStringify(condition),
        recipient_json: storedRecipient(recipient),
        state_json: safeJsonStringify(
          await initialRuleState(env, type, condition),
        ),
        next_run_at: nextRunAt,
        created_by_user_id: actor.user.id,
        created_at: now,
        updated_at: now,
      }),
      { tag: "notifications.rules.insert" },
    ),
    ...channelRefInserts(id, recipient.channels),
  ]);
  const rule = await getNotificationRule(env, id);
  if (!rule) throw new Error("Notification rule was not created");
  return rule;
}
export async function listNotificationRules(
  env: Env,
  actor: Actor,
  filters: { teamId?: string; siteId?: string } = {},
): Promise<NotificationRule[]> {
  const rules = notificationRuleRows();
  const where = [];
  if (filters.teamId) {
    if (!(await canManageTeam(env, actor, filters.teamId))) {
      throw new Error("Forbidden");
    }
    where.push(eq(rules.columns.teamId, param(filters.teamId)));
  } else if (!actor.isAdmin) {
    const members = scan(schema.team_members);
    const teams = scan(schema.teams);
    const joined = join(
      members,
      teams,
      eq(members.columns.team_id, teams.columns.id),
      "left",
    );
    const manageableMemberships = filter(
      joined,
      and(
        eq(joined.columns.left_user_id, param(actor.user.id)),
        or(
          inList(joined.columns.left_role, ["owner", "admin"]),
          eq(joined.columns.right_owner_user_id, param(actor.user.id)),
        ),
      ),
    );
    const manageableTeamIds = project(manageableMemberships, {
      team_id: manageableMemberships.columns.left_team_id,
    });
    where.push(inSubquery(rules.columns.teamId, manageableTeamIds));
  }
  if (filters.siteId) {
    where.push(eq(rules.columns.siteId, param(filters.siteId)));
  }
  const matching =
    where.length === 0
      ? rules
      : filter(
          rules,
          where.length === 1 ? where[0]! : and(where[0]!, ...where.slice(1)),
        );
  const ordered = sort(matching, [
    { expression: matching.columns.updatedAt, direction: "DESC" },
  ]);
  const rows = await notificationRuleDatabase(env).all(
    compileD1Query(limit(ordered, 200), {
      tag: "notifications.notification_rules.all",
    }),
  );
  return rows.results.map((row) =>
    mapNotificationRule(requireNotificationRuleRow(row)),
  );
}
async function initialRuleState(
  env: Env,
  type: string,
  condition: object,
): Promise<Record<string, unknown>> {
  if (isInsightRule(type, condition as Record<string, unknown>))
    return initialInsightRuleState(env);
  // Tells the first check of a milestone rule from one an older version
  // already checked: those left no milestone state behind.
  return type === "milestone" ? { milestone: {} } : {};
}
type RuleColumns = Parameters<
  Parameters<typeof update<typeof schema.notification_rules>>[1]
>[0];
/** Whether no later check of the rule has been saved. */
function isLatestCheck(columns: RuleColumns, checkedAt: number) {
  return or(
    isNull(columns.last_checked_at),
    lte(columns.last_checked_at, param(checkedAt)),
  );
}
/**
 * Whether a rule still asks what a check answered. Renaming it or changing its
 * recipients does not matter. The time covers rows whose JSON was written
 * differently; every save and every check moves it.
 */
function stillEvaluates(
  columns: RuleColumns,
  rule: NotificationRule,
  checkedAt: number,
) {
  // The schedule has the time zone some conditions are read in.
  const schedule = conditionUsesTimezone(
    rule.type,
    rule.condition,
    rule.schedule,
  )
    ? [eq(columns.schedule_json, param(safeJsonStringify(rule.schedule)))]
    : [];
  return and(
    isLatestCheck(columns, checkedAt),
    // Turning it on again starts over without another condition, maybe in the
    // same second.
    ...(isInsightRule(rule.type, rule.condition)
      ? [eq(columns.state_json, param(safeJsonStringify(rule.state)))]
      : []),
    or(
      eq(columns.updated_at, param(rule.updatedAt)),
      and(
        eq(columns.type, param(rule.type)),
        rule.siteId === null
          ? isNull(columns.site_id)
          : eq(columns.site_id, param(rule.siteId)),
        eq(columns.condition_json, param(safeJsonStringify(rule.condition))),
        ...schedule,
      ),
    ),
  );
}
/** What a finished check may write to a rule somebody could have edited. */
function checkedRuleValues(
  columns: RuleColumns,
  input: {
    rule: NotificationRule;
    checkedAt: number;
    triggeredAt?: number | null;
    cooldownUntil?: number | null;
    state?: Record<string, unknown>;
  },
  nextRunAt: number | null,
) {
  const { rule, checkedAt } = input;
  return {
    last_checked_at: caseWhen(
      [{ when: isLatestCheck(columns, checkedAt), then: param(checkedAt) }],
      columns.last_checked_at,
    ),
    last_triggered_at: coalesce(
      param(input.triggeredAt ?? null),
      columns.last_triggered_at,
    ),
    next_run_at: caseWhen(
      [
        {
          when: and(
            isLatestCheck(columns, checkedAt),
            or(
              eq(columns.updated_at, param(rule.updatedAt)),
              eq(
                columns.schedule_json,
                param(safeJsonStringify(rule.schedule)),
              ),
            ),
          ),
          then: param(nextRunAt),
        },
      ],
      columns.next_run_at,
    ),
    state_json: input.state
      ? caseWhen(
          [
            {
              when: stillEvaluates(columns, rule, checkedAt),
              then: param(safeJsonStringify(input.state)),
            },
          ],
          columns.state_json,
        )
      : columns.state_json,
    cooldown_until: caseWhen(
      [
        {
          when: and(
            isNotNull(param(input.cooldownUntil ?? null)),
            stillEvaluates(columns, rule, checkedAt),
          ),
          then: param(input.cooldownUntil ?? null),
        },
        {
          when: and(
            isNotNull(columns.cooldown_until),
            lte(columns.cooldown_until, param(checkedAt)),
          ),
          then: param(null),
        },
      ],
      columns.cooldown_until,
    ),
    updated_at: checkedAt,
  };
}
function readCondition(
  type: string,
  condition: object,
  schedule: NotificationScheduleConfig,
) {
  if (!isMetricRuleType(type)) return null;
  const read = readMetricRuleCondition(
    type,
    condition as Record<string, unknown>,
    "timezone" in schedule ? schedule.timezone : undefined,
  );
  return read.ok ? read.condition : null;
}
/** The time zone does not matter to windows that only count hours back. */
function conditionUsesTimezone(
  ...rule: Parameters<typeof readCondition>
): boolean {
  return (
    readCondition(...rule)?.conditions.some(
      (item) =>
        item.window.kind !== "rolling" ||
        item.compare === "same_period_last_week" ||
        item.filter !== undefined,
    ) ?? false
  );
}
/** Saving a rule in the current version is not a change of its condition. */
function comparableCondition(
  ...rule: Parameters<typeof readCondition>
): string {
  const condition = readCondition(...rule);
  if (!condition) return safeJsonStringify(rule[1]);
  return safeJsonStringify(
    conditionUsesTimezone(...rule)
      ? condition
      : { ...condition, timezone: "UTC" },
  );
}
export async function updateNotificationRule(
  env: Env,
  actor: Actor,
  input: UpdateNotificationRuleInput,
): Promise<NotificationRule> {
  const current = await getNotificationRule(env, input.ruleId);
  if (!current) throw new Error("Not Found");
  const sourceAccess = await canManageSourceRule(env, actor, current);
  const teamId = input.teamId ?? current.teamId;
  const siteId = Object.prototype.hasOwnProperty.call(input, "siteId")
    ? (input.siteId ?? null)
    : current.siteId;
  const scopeChanged = teamId !== current.teamId || siteId !== current.siteId;
  const disableOnlyMismatched =
    sourceAccess.mismatchedSite && isDisableOnlyRuleUpdate(input);
  const repairMismatched =
    sourceAccess.mismatchedSite &&
    scopeChanged &&
    (await requireCanManageRuleScope(env, actor, { teamId, siteId }));
  if (!sourceAccess.allowed && !disableOnlyMismatched && !repairMismatched) {
    throw new Error("Forbidden");
  }
  if (
    sourceAccess.allowed &&
    scopeChanged &&
    !(await requireCanManageRuleScope(env, actor, { teamId, siteId }))
  ) {
    throw new Error("Forbidden");
  }
  const now = Math.floor(appNow() / 1000);
  const nextType =
    input.type !== undefined
      ? ruleTypeForWrite(input.type, input.condition ?? current.condition)
      : current.type;
  const schedule =
    input.schedule !== undefined
      ? normalizeNotificationSchedule(input.schedule)
      : current.schedule;
  if (
    input.schedule !== undefined &&
    input.condition === undefined &&
    notificationConditionError(nextType, current.condition, schedule) ===
      "filter_interval_too_short"
  ) {
    throw new NotificationConditionError("filter_interval_too_short");
  }
  // What belongs together is written together, and the rest stays as it is in
  // the row, where another edit may have changed it since it was read.
  const writesScope =
    input.teamId !== undefined ||
    Object.prototype.hasOwnProperty.call(input, "siteId");
  const writesCondition =
    input.condition !== undefined || nextType !== current.type;
  // Writing the condition writes the type too, which would lose the saved one.
  if (writesCondition && nextType === "unsupported") {
    throw new Error("Invalid notification rule type");
  }
  const nextCondition = writesCondition
    ? notificationConditionForWrite(
        nextType,
        input.condition ?? current.condition,
        schedule,
      )
    : current.condition;
  // An editor that does not know about channels would drop them.
  if (
    input.recipient !== undefined &&
    current.recipient.channels &&
    safeParseRecord(input.recipient).version === undefined
  ) {
    throw new Error("Reload the page to edit the recipients of this rule");
  }
  const recipient =
    input.recipient !== undefined
      ? recipientForWrite(env, input.recipient, current.recipient.channels)
      : current.recipient;
  if (
    !disableOnlyMismatched &&
    (input.recipient !== undefined || scopeChanged)
  ) {
    await requireRuleChannels(
      env,
      { teamId, siteId },
      recipient.channels ?? [],
    );
  }
  if (
    !disableOnlyMismatched &&
    recipient.mode === "users" &&
    recipient.userIds.length > 0 &&
    (input.recipient !== undefined ||
      teamId !== current.teamId ||
      sourceAccess.mismatchedSite) &&
    !(await areUsersInTeam(env, teamId, recipient.userIds))
  ) {
    throw new Error("Forbidden");
  }
  const isInsight = isInsightRule(
    nextType,
    nextCondition as Record<string, unknown>,
  );
  const stateShouldReset =
    nextType !== current.type ||
    siteId !== current.siteId ||
    // What happened while the rule was off, or to another team, is old news.
    (isInsight &&
      (teamId !== current.teamId ||
        (input.enabled === true && !current.enabled))) ||
    comparableCondition(nextType, nextCondition, schedule) !==
      comparableCondition(current.type, current.condition, current.schedule);
  const newState = stateShouldReset
    ? await initialRuleState(env, nextType, nextCondition)
    : null;
  await notificationRuleDatabase(env).batch([
    // Old references go first: a rule cannot change teams while it has them.
    ...(input.recipient !== undefined
      ? [
          compileD1Mutation(
            deleteFrom(schema.notification_rule_channel_refs, (columns) =>
              eq(columns.rule_id, param(input.ruleId)),
            ),
            { tag: "notifications.channel_refs.delete" },
          ),
        ]
      : []),
    compileD1Mutation(
      update(schema.notification_rules, (columns) => ({
        set: {
          team_id: writesScope ? teamId : columns.team_id,
          site_id: writesScope ? siteId : columns.site_id,
          name:
            input.name !== undefined
              ? clampString(input.name.trim(), 160)
              : columns.name,
          description:
            input.description !== undefined
              ? clampString(input.description.trim(), 1000)
              : columns.description,
          type: writesCondition ? nextType : columns.type,
          enabled:
            input.enabled !== undefined
              ? Number(input.enabled)
              : columns.enabled,
          schedule_json:
            input.schedule !== undefined
              ? safeJsonStringify(schedule)
              : columns.schedule_json,
          condition_json: writesCondition
            ? safeJsonStringify(nextCondition)
            : columns.condition_json,
          recipient_json:
            input.recipient !== undefined
              ? storedRecipient(recipient)
              : columns.recipient_json,
          // A check may have written these since the rule was read.
          state_json: newState
            ? safeJsonStringify(newState)
            : columns.state_json,
          cooldown_until: stateShouldReset ? null : columns.cooldown_until,
          next_run_at:
            input.schedule !== undefined
              ? computeNextNotificationRunAt(schedule, now)
              : columns.next_run_at,
          updated_at: now,
        },
        where: and(
          eq(columns.id, param(input.ruleId)),
          eq(columns.team_id, param(current.teamId)),
        ),
      })),
      { tag: "notifications.rules.update" },
    ),
    ...(input.recipient !== undefined
      ? channelRefInserts(input.ruleId, recipient.channels)
      : []),
  ]);
  const updated = await getNotificationRule(env, input.ruleId);
  if (!updated) throw new Error("Notification rule disappeared");
  return updated;
}
export async function deleteNotificationRule(
  env: Env,
  actor: Actor,
  ruleId: string,
): Promise<boolean> {
  const rule = await getNotificationRule(env, ruleId);
  if (!rule) return false;
  const sourceAccess = await canManageSourceRule(env, actor, rule);
  if (!sourceAccess.allowed && !sourceAccess.mismatchedSite) {
    throw new Error("Forbidden");
  }
  await notificationRuleDatabase(env).run(
    compileD1Mutation(
      deleteFrom(schema.notification_rules, (columns) =>
        and(
          eq(columns.id, param(ruleId)),
          eq(columns.team_id, param(rule.teamId)),
        ),
      ),
      { tag: "notifications.rules.delete" },
    ),
  );
  return true;
}
export async function listDueNotificationRules(
  env: Env,
  now: number,
): Promise<NotificationRule[]> {
  const rules = notificationRuleRows();
  const matching = filter(
    rules,
    and(
      eq(rules.columns.enabled, param(1)),
      neq(rules.columns.type, param("test")),
      isNotNull(rules.columns.nextRunAt),
      lte(rules.columns.nextRunAt, param(now)),
      or(
        // Keep NULL cooldowns eligible and exclude only future cooldowns.
        isNull(rules.columns.cooldownUntil),
        lte(rules.columns.cooldownUntil, param(now)),
      ),
    ),
  );
  const ordered = sort(matching, [
    { expression: matching.columns.nextRunAt, direction: "ASC" },
  ]);
  const rows = await notificationRuleDatabase(env).all(
    compileD1Query(limit(ordered, 100), {
      tag: "notifications.notification_rules.all",
    }),
  );
  return rows.results.map((row) =>
    mapNotificationRule(requireNotificationRuleRow(row)),
  );
}
const RULES_PER_PAGE = 200;
/**
 * Gives insight rules that an older version saved their own type. Not a
 * migration: those run before the new Worker does, and the old one takes a
 * type it does not know for a test rule.
 */
export async function backfillInsightRuleType(env: Env): Promise<void> {
  const database = notificationRuleDatabase(env);
  const rules = notificationRuleRows();
  let after = "";
  for (;;) {
    const matching = filter(
      rules,
      and(
        eq(rules.columns.type, param("health")),
        gt(rules.columns.id, param(after)),
      ),
    );
    const ordered = sort(matching, [
      { expression: matching.columns.id, direction: "ASC" },
    ]);
    const { results } = await database.all(
      compileD1Query(limit(ordered, RULES_PER_PAGE), {
        tag: "notifications.notification_rules.health",
      }),
    );
    const rows = results.map(requireNotificationRuleRow);
    for (const row of rows) {
      const condition = safeParseRecord(row.conditionJson);
      if (!isInsightRule("health", condition)) continue;
      await database.run(
        compileD1Mutation(
          update(schema.notification_rules, (columns) => ({
            set: { type: "insight" },
            where: and(
              eq(columns.id, param(row.id)),
              eq(columns.type, param("health")),
              eq(columns.condition_json, param(row.conditionJson)),
            ),
          })),
          { tag: "notifications.rules.backfill_type" },
        ),
      );
    }
    if (rows.length < RULES_PER_PAGE) return;
    after = rows.at(-1)!.id;
  }
}
export async function listEnabledInsightRules(
  env: Env,
): Promise<NotificationRule[]> {
  const rules = notificationRuleRows();
  const found: NotificationRule[] = [];
  let after = "";
  for (;;) {
    const matching = filter(
      rules,
      and(
        eq(rules.columns.enabled, param(1)),
        inList(rules.columns.type, ["insight", "health"]),
        gt(rules.columns.id, param(after)),
      ),
    );
    const ordered = sort(matching, [
      { expression: matching.columns.id, direction: "ASC" },
    ]);
    const { results } = await notificationRuleDatabase(env).all(
      compileD1Query(limit(ordered, RULES_PER_PAGE), {
        tag: "notifications.notification_rules.insight",
      }),
    );
    const page = results.map((row) =>
      mapNotificationRule(requireNotificationRuleRow(row)),
    );
    found.push(...page.filter((rule) => rule.type === "insight"));
    if (page.length < RULES_PER_PAGE) return found;
    after = page.at(-1)!.id;
  }
}
export async function advanceNotificationRuleSchedule(
  env: Env,
  input: {
    rule: NotificationRule;
    checkedAt: number;
    triggeredAt?: number | null;
    cooldownUntil?: number | null;
    state?: Record<string, unknown>;
    /** Before the next time of the schedule. */
    retryAt?: number;
  },
): Promise<void> {
  const nextRunAt =
    input.retryAt ??
    computeNextNotificationRunAt(input.rule.schedule, input.checkedAt);
  await notificationRuleDatabase(env).run(
    compileD1Mutation(
      update(schema.notification_rules, (columns) => ({
        set: checkedRuleValues(columns, input, nextRunAt),
        where: eq(columns.id, param(input.rule.id)),
      })),
      { tag: "notifications.rules.advance_schedule" },
    ),
  );
}

export async function applyNotificationRuleManualRunResult(
  env: Env,
  input: {
    rule: NotificationRule;
    checkedAt: number;
    triggeredAt?: number | null;
    cooldownUntil?: number | null;
    state?: Record<string, unknown>;
  },
): Promise<void> {
  const shouldAdvanceNextRunAt =
    input.rule.nextRunAt === null || input.rule.nextRunAt <= input.checkedAt;
  const nextRunAt = shouldAdvanceNextRunAt
    ? computeNextNotificationRunAt(input.rule.schedule, input.checkedAt)
    : input.rule.nextRunAt;
  await notificationRuleDatabase(env).run(
    compileD1Mutation(
      update(schema.notification_rules, (columns) => ({
        set: checkedRuleValues(columns, input, nextRunAt),
        where: eq(columns.id, param(input.rule.id)),
      })),
      { tag: "notifications.rules.apply_manual_run" },
    ),
  );
}
export async function updateNotificationRuleState(
  env: Env,
  input: {
    ruleId: string;
    state: Record<string, unknown>;
    now?: number;
  },
): Promise<void> {
  const now = Math.trunc(input.now ?? appNow() / 1000);
  await notificationRuleDatabase(env).run(
    compileD1Mutation(
      update(schema.notification_rules, (columns) => ({
        set: {
          state_json: safeJsonStringify(input.state),
          updated_at: now,
        },
        where: eq(columns.id, param(input.ruleId)),
      })),
      { tag: "notifications.rules.update_state" },
    ),
  );
}
/** The people a rule is for, without those who may not see its site. */
export async function resolveNotificationRecipients(
  env: Env,
  rule: NotificationRule,
): Promise<NotificationRecipient[]> {
  const chosen = await chosenRecipients(env, rule);
  return chosen.filter(
    ({ siteIds = [] }) =>
      rule.siteId === null || canAccessMemberSite(siteIds, rule.siteId),
  );
}

async function chosenRecipients(
  env: Env,
  rule: NotificationRule,
): Promise<NotificationRecipient[]> {
  if (rule.recipient.mode === "unsupported" || rule.recipient.mode === "none") {
    return [];
  }
  const database = notificationRuleDatabase(env);
  if (rule.recipient.mode === "creator") {
    if (!rule.createdByUserId) return [];
    const users = notificationRecipientRows();
    const userRecords = scan(schema.users);
    const teams = scan(schema.teams);
    const members = scan(schema.team_members);
    const withUserRecord = join(
      users,
      userRecords,
      eq(users.columns.id, userRecords.columns.id),
    );
    const withTeam = join(
      withUserRecord,
      teams,
      eq(teams.columns.id, param(rule.teamId)),
    );
    const withMembership = join(
      withTeam,
      members,
      and(
        eq(members.columns.team_id, withTeam.columns.right_id),
        eq(members.columns.user_id, withTeam.columns.left_left_id),
      ),
      "left",
    );
    const creator = filter(
      withMembership,
      and(
        eq(
          withMembership.columns.left_left_left_id,
          param(rule.createdByUserId),
        ),
        or(
          eq(
            withMembership.columns.left_right_owner_user_id,
            withMembership.columns.left_left_left_id,
          ),
          isNotNull(withMembership.columns.right_user_id),
          eq(
            withMembership.columns.left_left_right_system_role,
            param("admin"),
          ),
        ),
      ),
    );
    const projected = project(creator, {
      id: creator.columns.left_left_left_id,
      email: creator.columns.left_left_left_email,
      preferencesJson: creator.columns.left_left_left_preferencesJson,
      preferredLocale: creator.columns.left_left_left_preferredLocale,
      timeZone: creator.columns.left_left_left_timeZone,
      systemRole: creator.columns.left_left_left_systemRole,
      teamOwnerId: creator.columns.left_right_owner_user_id,
      teamRole: creator.columns.right_role,
      siteIdsJson: creator.columns.right_site_ids_json,
    });
    const row = await database.first(
      compileD1Query(limit(projected, 1), { tag: "notifications.users.first" }),
    );
    return row ? [requireNotificationRecipientRow(row)] : [];
  }
  if (rule.recipient.mode === "users") {
    if (rule.recipient.userIds.length === 0) return [];
    const users = notificationRecipientRows();
    const teams = scan(schema.teams);
    const members = scan(schema.team_members);
    const recipients: NotificationRecipient[] = [];
    for (let offset = 0; offset < rule.recipient.userIds.length; offset += 90) {
      const chunk = rule.recipient.userIds.slice(offset, offset + 90);
      const withTeam = join(
        users,
        teams,
        eq(teams.columns.id, param(rule.teamId)),
      );
      const withMembership = join(
        withTeam,
        members,
        and(
          eq(members.columns.team_id, withTeam.columns.right_id),
          eq(members.columns.user_id, withTeam.columns.left_id),
        ),
        "left",
      );
      const selected = filter(
        withMembership,
        and(
          inList(withMembership.columns.left_left_id, chunk),
          or(
            eq(
              withMembership.columns.left_right_owner_user_id,
              withMembership.columns.left_left_id,
            ),
            isNotNull(withMembership.columns.right_user_id),
          ),
        ),
      );
      const projected = distinct(
        project(selected, {
          id: selected.columns.left_left_id,
          email: selected.columns.left_left_email,
          preferencesJson: selected.columns.left_left_preferencesJson,
          preferredLocale: selected.columns.left_left_preferredLocale,
          timeZone: selected.columns.left_left_timeZone,
          systemRole: selected.columns.left_left_systemRole,
          teamOwnerId: selected.columns.left_right_owner_user_id,
          teamRole: selected.columns.right_role,
          siteIdsJson: selected.columns.right_site_ids_json,
        }),
      );
      const rows = await database.all(
        compileD1Query(projected, { tag: "notifications.users.all" }),
      );
      recipients.push(...rows.results.map(requireNotificationRecipientRow));
    }
    return recipients;
  }
  const users = notificationRecipientRows();
  const members = scan(schema.team_members);
  const teams = scan(schema.teams);
  const userRecords = scan(schema.users);
  const recipientsWithUserRecord = join(
    users,
    userRecords,
    eq(users.columns.id, userRecords.columns.id),
  );
  const userMemberships = join(
    recipientsWithUserRecord,
    members,
    eq(recipientsWithUserRecord.columns.left_id, members.columns.user_id),
  );
  const teamUserMemberships = join(
    userMemberships,
    teams,
    eq(userMemberships.columns.right_team_id, teams.columns.id),
  );
  const teamCondition = eq(
    teamUserMemberships.columns.left_right_team_id,
    param(rule.teamId),
  );
  const matching = filter(
    teamUserMemberships,
    rule.recipient.mode === "team_admins"
      ? and(
          teamCondition,
          or(
            inList(teamUserMemberships.columns.left_right_role, [
              "owner",
              "admin",
            ]),
            eq(
              teamUserMemberships.columns.right_owner_user_id,
              teamUserMemberships.columns.left_left_left_id,
            ),
          ),
        )
      : teamCondition,
  );
  const withOrdering = project(matching, {
    id: matching.columns.left_left_left_id,
    email: matching.columns.left_left_left_email,
    preferencesJson: matching.columns.left_left_left_preferencesJson,
    preferredLocale: matching.columns.left_left_left_preferredLocale,
    timeZone: matching.columns.left_left_left_timeZone,
    systemRole: matching.columns.left_left_left_systemRole,
    teamOwnerId: matching.columns.right_owner_user_id,
    teamRole: matching.columns.left_right_role,
    siteIdsJson: matching.columns.left_right_site_ids_json,
    createdAt: matching.columns.left_left_right_created_at,
  });
  const uniqueRecipients = distinct(withOrdering);
  const orderedDistinct = sort(uniqueRecipients, [
    { expression: uniqueRecipients.columns.createdAt, direction: "ASC" },
  ]);
  const rows = await database.all(
    compileD1Query(orderedDistinct, { tag: "notifications.users.all" }),
  );
  return rows.results.map((row) => {
    const { createdAt: _createdAt, ...recipient } = row;
    return requireNotificationRecipientRow(recipient);
  });
}
