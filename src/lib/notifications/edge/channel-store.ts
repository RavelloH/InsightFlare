import {
  aggregate,
  and,
  compileD1Mutation,
  compileD1Query,
  count,
  createD1DatabaseClient,
  deleteFrom,
  eq,
  filter,
  inList,
  insertFromQuery,
  join,
  limit,
  lt,
  param,
  project,
  scan,
  schema,
  sort,
  update,
} from "@/lib/db";
import {
  canManageTeam,
  canReadSite,
  isTeamMemberOrOwner,
  siteTeam,
} from "@/lib/edge/admin/access";
import type { Actor } from "@/lib/edge/admin/auth";
import {
  decryptNotificationSecret,
  encryptNotificationSecret,
} from "@/lib/edge/auth/secret-encryption";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";
import { clampString } from "@/lib/edge/utils";
import {
  isNotificationChannelProvider,
  type NotificationChannelConfig,
  notificationChannelHint,
  type NotificationChannelProvider,
  notificationChannelTarget,
  parseNotificationChannelConfig,
} from "@/lib/notifications/channel-config";
import { sendToNotificationChannel } from "@/lib/notifications/edge/channel-senders";
import type { NotificationSendResult } from "@/lib/notifications/edge/outbound";
import { takeConnectionTestTurn } from "@/lib/notifications/edge/test-limit";
import { NOTIFICATION_EMAIL_MESSAGES } from "@/lib/notifications/email-i18n";
import {
  filtersForWrite,
  type NotificationFilters,
  readFilter,
} from "@/lib/notifications/filters";
import { safeJsonStringify, safeParseRecord } from "@/lib/notifications/json";
import { resolveNotificationLocale } from "@/lib/notifications/locale";

const CHANNELS_PER_OWNER = 100;

export type NotificationChannelOwner = { teamId: string } | { userId: string };

/** Null means everything, including what is added later. */
export interface NotificationChannelScope extends NotificationFilters {
  /** Only personal channels choose teams. */
  teamIds: string[] | null;
  siteIds: string[] | null;
}

export type NotificationChannelDisclosure = "alert" | "summary" | "full";

export interface NotificationLastDelivery {
  status: "accepted" | "failed" | "unknown" | "pending" | "skipped";
  /** When it was tried, in seconds. */
  at: number;
}

export interface NotificationChannel {
  id: string;
  owner: NotificationChannelOwner;
  provider: string;
  name: string;
  enabled: boolean;
  hint: string;
  scope: NotificationChannelScope;
  locale: string;
  timeZone: string;
  disclosure: NotificationChannelDisclosure;
  configVersion: number;
  targetVersion: number;
  rules: Array<{ id: string; name: string }>;
  createdAt: number;
  updatedAt: number;
  /** Only given when channels are listed. */
  lastDelivery?: NotificationLastDelivery | null;
}

export interface NotificationChannelInput {
  name?: unknown;
  enabled?: unknown;
  config?: unknown;
  scope?: unknown;
  locale?: unknown;
  timeZone?: unknown;
  disclosure?: unknown;
}

function database(env: Env) {
  return createD1DatabaseClient(env.DB);
}

function channelRows() {
  const channels = scan(schema.notification_channels);
  return project(channels, {
    id: channels.columns.id,
    teamId: channels.columns.team_id,
    userId: channels.columns.user_id,
    name: channels.columns.name,
    provider: channels.columns.provider,
    enabled: channels.columns.enabled,
    configEncrypted: channels.columns.config_encrypted,
    targetHint: channels.columns.target_hint,
    configVersion: channels.columns.config_version,
    targetVersion: channels.columns.target_version,
    scopeJson: channels.columns.scope_json,
    locale: channels.columns.locale,
    timeZone: channels.columns.time_zone,
    disclosure: channels.columns.disclosure,
    createdAt: channels.columns.created_at,
    updatedAt: channels.columns.updated_at,
  });
}

function ids(value: unknown): string[] | null {
  if (value === null) return null;
  // Anything unreadable is nothing, never everything.
  return Array.isArray(value)
    ? [...new Set(value.filter((id): id is string => typeof id === "string"))]
    : [];
}

function readScope(json: string): NotificationChannelScope {
  const raw = safeParseRecord(json);
  // A scope that is not one at all takes nothing.
  if (!("siteIds" in raw)) {
    return { teamIds: [], siteIds: [], types: [], severities: [] };
  }
  return {
    teamIds: ids(raw.teamIds),
    siteIds: ids(raw.siteIds),
    types: readFilter(raw.types),
    severities: readFilter(raw.severities),
  };
}

async function getRow(env: Env, channelId: string) {
  const rows = channelRows();
  const matching = filter(rows, eq(rows.columns.id, param(channelId)));
  return database(env).first(
    compileD1Query(limit(matching, 1), {
      tag: "notifications.channels.first",
    }),
  );
}

type ChannelRow = NonNullable<Awaited<ReturnType<typeof getRow>>>;

function toChannel(
  row: ChannelRow,
  rules: NotificationChannel["rules"],
): NotificationChannel {
  return {
    id: String(row.id),
    owner: row.teamId ? { teamId: row.teamId } : { userId: String(row.userId) },
    provider: row.provider,
    name: row.name,
    enabled: row.enabled === 1,
    hint: row.targetHint,
    scope: readScope(row.scopeJson),
    locale: row.locale,
    timeZone: row.timeZone,
    disclosure: row.disclosure as NotificationChannelDisclosure,
    configVersion: row.configVersion,
    targetVersion: row.targetVersion,
    rules,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function rulesUsing(
  env: Env,
  channelIds: readonly string[],
): Promise<Map<string, NotificationChannel["rules"]>> {
  const found = new Map<string, NotificationChannel["rules"]>();
  for (let offset = 0; offset < channelIds.length; offset += 90) {
    const refs = scan(schema.notification_rule_channel_refs);
    const rules = scan(schema.notification_rules);
    const joined = join(
      refs,
      rules,
      eq(refs.columns.rule_id, rules.columns.id),
    );
    const matching = filter(
      joined,
      inList(
        joined.columns.left_channel_id,
        channelIds.slice(offset, offset + 90),
      ),
    );
    const { results } = await database(env).all(
      compileD1Query(
        project(matching, {
          channelId: matching.columns.left_channel_id,
          id: matching.columns.right_id,
          name: matching.columns.right_name,
        }),
        { tag: "notifications.channels.rules" },
      ),
    );
    for (const row of results) {
      const list = found.get(row.channelId) ?? [];
      list.push({ id: String(row.id), name: row.name });
      found.set(row.channelId, list);
    }
  }
  return found;
}

/** Team channels belong to its managers, personal ones to nobody else. */
async function canManage(
  env: Env,
  actor: Actor,
  owner: NotificationChannelOwner,
): Promise<boolean> {
  return "teamId" in owner
    ? canManageTeam(env, actor, owner.teamId)
    : owner.userId === actor.user.id;
}

async function requireManageable(
  env: Env,
  actor: Actor,
  channelId: string,
): Promise<ChannelRow> {
  const row = await getRow(env, channelId);
  if (!row) throw new Error("Not Found");
  const owner = row.teamId
    ? { teamId: row.teamId }
    : { userId: String(row.userId) };
  // Somebody else's personal channel is not even said to exist.
  if (!(await canManage(env, actor, owner))) {
    throw new Error(row.teamId ? "Forbidden" : "Not Found");
  }
  return row;
}

function selection(value: unknown, field: string): string[] | null {
  if (value === undefined || value === null) return null;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > 200 ||
    !value.every((id) => typeof id === "string" && id)
  ) {
    throw new Error(`Invalid notification channel scope.${field}`);
  }
  return [...new Set(value as string[])];
}

export async function scopeForWrite(
  env: Env,
  actor: Actor,
  owner: NotificationChannelOwner,
  input: unknown,
): Promise<
  Pick<NotificationChannelScope, "teamIds" | "siteIds"> &
    Partial<NotificationFilters>
> {
  const raw = safeParseRecord(input);
  // Reaching all teams, also later ones, has to be said.
  if ("userId" in owner && raw.teamIds === undefined) {
    throw new Error("Invalid notification channel scope.teamIds");
  }
  const teamIds = selection(raw.teamIds, "teamIds");
  const siteIds = selection(raw.siteIds, "siteIds");
  const filters = filtersForWrite(raw);
  if ("teamId" in owner) {
    if (teamIds) throw new Error("Invalid notification channel scope.teamIds");
    for (const siteId of siteIds ?? []) {
      if ((await siteTeam(env, siteId)) !== owner.teamId) {
        throw new Error("Forbidden");
      }
    }
    return { teamIds: null, siteIds, ...filters };
  }
  for (const teamId of teamIds ?? []) {
    if (!(await isTeamMemberOrOwner(env, teamId, owner.userId))) {
      throw new Error("Forbidden");
    }
  }
  for (const siteId of siteIds ?? []) {
    if (!(await canReadSite(env, actor, siteId))) throw new Error("Forbidden");
  }
  return { teamIds, siteIds, ...filters };
}

function nameForWrite(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name) throw new Error("Invalid notification channel name");
  return clampString(name, 120);
}

function disclosureForWrite(value: unknown): NotificationChannelDisclosure {
  if (value === undefined) return "summary";
  if (value === "alert" || value === "summary" || value === "full") {
    return value;
  }
  throw new Error("Invalid notification channel disclosure");
}

function textForWrite(value: unknown): string {
  return typeof value === "string" ? clampString(value.trim(), 64) : "";
}

export async function listNotificationChannels(
  env: Env,
  actor: Actor,
  owner: NotificationChannelOwner,
): Promise<NotificationChannel[]> {
  if (!(await canManage(env, actor, owner))) throw new Error("Forbidden");
  const rows = channelRows();
  const matching = filter(
    rows,
    "teamId" in owner
      ? eq(rows.columns.teamId, param(owner.teamId))
      : eq(rows.columns.userId, param(owner.userId)),
  );
  const { results } = await database(env).all(
    compileD1Query(
      limit(
        sort(matching, [
          { expression: matching.columns.createdAt, direction: "ASC" },
        ]),
        CHANNELS_PER_OWNER,
      ),
      { tag: "notifications.channels.all" },
    ),
  );
  const rules = await rulesUsing(
    env,
    results.map((row) => String(row.id)),
  );
  return results.map((row) => toChannel(row, rules.get(String(row.id)) ?? []));
}

async function readChannel(
  env: Env,
  channelId: string,
): Promise<NotificationChannel> {
  const row = await getRow(env, channelId);
  if (!row) throw new Error("Not Found");
  const rules = await rulesUsing(env, [channelId]);
  return toChannel(row, rules.get(channelId) ?? []);
}

export async function createNotificationChannel(
  env: Env,
  actor: Actor,
  owner: NotificationChannelOwner,
  input: NotificationChannelInput & { provider?: unknown },
): Promise<NotificationChannel> {
  if (!(await canManage(env, actor, owner))) throw new Error("Forbidden");
  if (!isNotificationChannelProvider(input.provider)) {
    throw new Error("Invalid notification channel provider");
  }
  // People already get emails at their own address; this one is not verified.
  // Email belongs to teams only, and Bark to a person's own device.
  if (input.provider === ("teamId" in owner ? "bark" : "email")) {
    throw new Error("Invalid notification channel provider");
  }
  const config = parseNotificationChannelConfig(
    input.provider,
    safeParseRecord(input.config),
  );
  const scope = await scopeForWrite(env, actor, owner, input.scope);
  const id = crypto.randomUUID();
  const now = Math.floor(appNow() / 1000);
  const values = {
    id: param(id),
    team_id: param("teamId" in owner ? owner.teamId : null),
    user_id: param("userId" in owner ? owner.userId : null),
    created_by_user_id: param(actor.user.id),
    name: param(nameForWrite(input.name)),
    provider: param(config.provider),
    enabled: param(input.enabled === false ? 0 : 1),
    config_encrypted: param(
      await encryptNotificationSecret(env, safeJsonStringify(config.settings)),
    ),
    target_hint: param(notificationChannelHint(config)),
    scope_json: param(
      safeJsonStringify({ types: null, severities: null, ...scope }),
    ),
    locale: param(textForWrite(input.locale)),
    time_zone: param(textForWrite(input.timeZone)),
    disclosure: param(disclosureForWrite(input.disclosure)),
    created_at: param(now),
    updated_at: param(now),
  };
  // Counted in the statement that inserts, so that two cannot take one place.
  const rows = channelRows();
  const owned = aggregate(
    filter(
      rows,
      "teamId" in owner
        ? eq(rows.columns.teamId, param(owner.teamId))
        : eq(rows.columns.userId, param(owner.userId)),
    ),
    { groupBy: {}, aggregates: { total: count() } },
  );
  const result = await database(env).run(
    compileD1Mutation(
      insertFromQuery(
        schema.notification_channels,
        Object.keys(values) as Array<keyof typeof values>,
        project(
          filter(owned, lt(owned.columns.total, param(CHANNELS_PER_OWNER))),
          values,
        ),
      ),
      { tag: "notifications.channels.insert" },
    ),
  );
  if (!result.meta.changes) throw new Error("Too many notification channels");
  return readChannel(env, id);
}

/** Null when the saved settings can no longer be read. */
async function savedConfig(
  env: Env,
  row: ChannelRow,
): Promise<NotificationChannelConfig | null> {
  try {
    const settings = safeParseRecord(
      await decryptNotificationSecret(env, row.configEncrypted),
    );
    return parseNotificationChannelConfig(
      row.provider as NotificationChannelProvider,
      settings,
    );
  } catch {
    return null;
  }
}

async function targetConfirmation(
  row: ChannelRow,
  config: NotificationChannelConfig,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([
        row.id,
        row.configVersion,
        notificationChannelTarget(config),
      ]),
    ),
  );
  return Array.from(new Uint8Array(digest, 0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** A channel as it is now, for something that is about to be sent to it. */
export async function readChannelForSending(env: Env, channelId: string) {
  const row = await getRow(env, channelId);
  return (
    row && {
      teamId: row.teamId,
      userId: row.userId,
      name: row.name,
      provider: row.provider,
      enabled: row.enabled === 1,
      targetVersion: row.targetVersion,
      ...readScope(row.scopeJson),
      disclosure: row.disclosure as NotificationChannelDisclosure,
      config: await savedConfig(env, row),
    }
  );
}

export async function updateNotificationChannel(
  env: Env,
  actor: Actor,
  channelId: string,
  input: NotificationChannelInput & {
    configVersion?: unknown;
    confirmTargetChange?: unknown;
  },
): Promise<NotificationChannel> {
  const row = await requireManageable(env, actor, channelId);
  const conflict = "Notification channel changed, reload and try again";
  if (
    input.configVersion !== undefined &&
    input.configVersion !== row.configVersion
  ) {
    throw new Error(conflict);
  }
  const owner = row.teamId
    ? { teamId: row.teamId }
    : { userId: String(row.userId) };

  let configValues = {};
  if (input.config !== undefined) {
    if (!isNotificationChannelProvider(row.provider)) {
      throw new Error("Invalid notification channel provider");
    }
    const saved = await savedConfig(env, row);
    const config = parseNotificationChannelConfig(
      row.provider,
      safeParseRecord(input.config),
      saved?.settings,
    );
    const moved =
      !saved ||
      notificationChannelTarget(saved) !== notificationChannelTarget(config);
    if (moved) {
      // Holds for this target and this state of the channel only.
      const confirmation = await targetConfirmation(row, config);
      const used =
        input.confirmTargetChange === confirmation
          ? undefined
          : (await rulesUsing(env, [channelId])).get(channelId);
      if (used) {
        throw new Error(
          `Confirm the new target (${confirmation}): ${used.length} rules will send there`,
        );
      }
    }
    configValues = {
      config_encrypted: await encryptNotificationSecret(
        env,
        safeJsonStringify(config.settings),
      ),
      target_hint: notificationChannelHint(config),
      target_version: row.targetVersion + (moved ? 1 : 0),
    };
  }

  // Left out means all sites, which an edit has to say outright.
  if (
    input.scope !== undefined &&
    !Object.prototype.hasOwnProperty.call(
      safeParseRecord(input.scope),
      "siteIds",
    )
  ) {
    throw new Error("Invalid notification channel scope.siteIds");
  }
  const values = {
    ...configValues,
    ...(input.name !== undefined ? { name: nameForWrite(input.name) } : {}),
    ...(typeof input.enabled === "boolean"
      ? { enabled: Number(input.enabled) }
      : {}),
    ...(input.scope !== undefined
      ? {
          scope_json: safeJsonStringify({
            // Whoever does not name these leaves them as saved.
            types: readScope(row.scopeJson).types,
            severities: readScope(row.scopeJson).severities,
            ...(await scopeForWrite(env, actor, owner, input.scope)),
          }),
        }
      : {}),
    ...(input.locale !== undefined
      ? { locale: textForWrite(input.locale) }
      : {}),
    ...(input.timeZone !== undefined
      ? { time_zone: textForWrite(input.timeZone) }
      : {}),
    ...(input.disclosure !== undefined
      ? { disclosure: disclosureForWrite(input.disclosure) }
      : {}),
  };
  const result = await database(env).run(
    compileD1Mutation(
      update(schema.notification_channels, (columns) => ({
        set: {
          ...values,
          config_version: row.configVersion + 1,
          updated_at: Math.floor(appNow() / 1000),
        },
        where: and(
          eq(columns.id, param(channelId)),
          eq(columns.config_version, param(row.configVersion)),
        ),
      })),
      { tag: "notifications.channels.update" },
    ),
  );
  if (!result.meta.changes) throw new Error(conflict);
  return readChannel(env, channelId);
}

/** Sends made up content, so that nothing about a site reaches a new target. */
export async function testNotificationChannel(
  env: Env,
  actor: Actor,
  channelId: string,
): Promise<NotificationSendResult> {
  const row = await requireManageable(env, actor, channelId);
  const config = await savedConfig(env, row);
  if (!config) {
    throw new Error("Notification channel settings can no longer be read");
  }
  const turn = await takeConnectionTestTurn(env, {
    userId: actor.user.id,
    teamId: row.teamId,
    target: notificationChannelTarget(config),
  });
  if (!turn) {
    throw new Error("Wait a minute before testing this channel again");
  }
  const { title, text } =
    NOTIFICATION_EMAIL_MESSAGES[resolveNotificationLocale(row.locale)]
      .channelTest;
  return sendToNotificationChannel(env, config, {
    type: "test",
    id: crypto.randomUUID(),
    sentAt: new Date(appNow()).toISOString(),
    title,
    text,
  });
}

function inUse(rules: NotificationChannel["rules"] | undefined): Error {
  const names = rules?.map((rule) => rule.name).join(", ");
  return new Error(
    `Notification channel is used by rules${names ? `: ${names}` : ""}`,
  );
}

export async function deleteNotificationChannel(
  env: Env,
  actor: Actor,
  channelId: string,
): Promise<void> {
  await requireManageable(env, actor, channelId);
  const used = (await rulesUsing(env, [channelId])).get(channelId);
  if (used) throw inUse(used);
  try {
    await database(env).run(
      compileD1Mutation(
        deleteFrom(schema.notification_channels, (columns) =>
          eq(columns.id, param(channelId)),
        ),
        { tag: "notifications.channels.delete" },
      ),
    );
  } catch (error) {
    // A rule took the channel after it was looked at.
    if (String(error).includes("FOREIGN KEY")) throw inUse(undefined);
    throw error;
  }
}

export interface SendingChannel {
  id: string;
  locale: string;
  timeZone: string;
  /** Null for every site of the team. */
  siteIds: string[] | null;
  types: string[] | null;
  severities: string[] | null;
  targetVersion: number;
}

/** The channels among these that messages of the team may leave for now. */
export async function listSendingChannels(
  env: Env,
  teamId: string,
  channelIds: readonly string[],
): Promise<SendingChannel[]> {
  if (channelIds.length === 0) return [];
  const rows = channelRows();
  const matching = filter(
    rows,
    and(
      eq(rows.columns.teamId, param(teamId)),
      eq(rows.columns.enabled, param(1)),
      inList(rows.columns.id, channelIds),
    ),
  );
  const { results } = await database(env).all(
    compileD1Query(matching, { tag: "notifications.channels.sending" }),
  );
  return results.map(toSendingChannel);
}

function toSendingChannel(row: ChannelRow): SendingChannel {
  const { siteIds, types, severities } = readScope(row.scopeJson);
  return {
    id: String(row.id),
    locale: row.locale,
    timeZone: row.timeZone,
    siteIds,
    types,
    severities,
    targetVersion: row.targetVersion,
  };
}

/** The own channels of these people that take news of the team. */
export async function listPersonalSendingChannels(
  env: Env,
  teamId: string,
  userIds: readonly string[],
): Promise<Map<string, SendingChannel[]>> {
  const found = new Map<string, SendingChannel[]>();
  for (let offset = 0; offset < userIds.length; offset += 90) {
    const rows = channelRows();
    const matching = filter(
      rows,
      and(
        inList(rows.columns.userId, userIds.slice(offset, offset + 90)),
        eq(rows.columns.enabled, param(1)),
      ),
    );
    const { results } = await database(env).all(
      compileD1Query(matching, { tag: "notifications.channels.personal" }),
    );
    for (const row of results) {
      const { teamIds } = readScope(row.scopeJson);
      if (teamIds && !teamIds.includes(teamId)) continue;
      const list = found.get(String(row.userId)) ?? [];
      list.push(toSendingChannel(row));
      found.set(String(row.userId), list);
    }
  }
  return found;
}

/** Refuses channels a rule of this team and site may not send to. */
export async function requireRuleChannels(
  env: Env,
  rule: { teamId: string; siteId: string | null },
  channelIds: readonly string[],
): Promise<void> {
  if (channelIds.length === 0) return;
  const rows = channelRows();
  const matching = filter(
    rows,
    and(
      eq(rows.columns.teamId, param(rule.teamId)),
      inList(rows.columns.id, channelIds),
    ),
  );
  const { results } = await database(env).all(
    compileD1Query(matching, { tag: "notifications.channels.for_rule" }),
  );
  const found = new Map(results.map((row) => [row.id, row]));
  channelIds.forEach((channelId, index) => {
    const row = found.get(channelId);
    const field = `recipient.channels[${index}].channelId`;
    if (!row) throw new Error(`Unknown notification channel at ${field}`);
    const { siteIds } = readScope(row.scopeJson);
    if (rule.siteId && siteIds && !siteIds.includes(rule.siteId)) {
      throw new Error(`Notification channel cannot see the site at ${field}`);
    }
  });
}
