import {
  and,
  compileD1Mutation,
  compileD1Query,
  createD1DatabaseClient,
  eq,
  filter,
  inList,
  limit,
  lt,
  lte,
  param,
  project,
  scan,
  schema,
  sort,
  update,
} from "@/lib/db";
import { canAccessMemberSite } from "@/lib/edge/auth/member-site-access";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { ScheduledTaskContext } from "@/lib/edge/scheduled-tasks/runner";
import type { Env } from "@/lib/edge/types";
import {
  buildChannelContent,
  buildChannelDetail,
  type NotificationDisclosure,
} from "@/lib/notifications/channel-content";
import type { NotificationEmailConfig } from "@/lib/notifications/email-config";
import { passesFilters } from "@/lib/notifications/filters";
import { safeParseRecord } from "@/lib/notifications/json";
import {
  NO_NOTIFICATION_PLACES,
  notificationLinks,
} from "@/lib/notifications/links";
import { resolveNotificationLocale } from "@/lib/notifications/locale";
import {
  normalizeNotificationMessageType,
  normalizeNotificationSeverity,
} from "@/lib/notifications/message-types";

import {
  type AccountEmailContent,
  accountEmailRefusal,
  recordAccountEmail,
  renderAccountEmail,
} from "./account-emails";
import {
  type NotificationChannelMessage,
  plainEmailRequest,
  sendToNotificationChannel,
} from "./channel-senders";
import { readChannelForSending } from "./channel-store";
import { notificationImageUrl } from "./chart-image-endpoint";
import { renderChannelEmail } from "./email-renderer";
import type { NotificationSendResult } from "./outbound";
import { loadNotificationPlaces } from "./places";
import { type ResendEmailPayload, sendResendOnce } from "./resend-client";
import { readResendSender } from "./resend-sender";
import {
  getNotificationRule,
  resolveNotificationRecipients,
} from "./rule-store";

const ATTEMPTS = 4;
/**
 * How many are sent in one invocation. Each one takes a request and about a
 * dozen queries, of which the Free plan allows 50 and 1,000.
 */
const BATCH = 20;
/** How far down the queue channels are looked for. */
const WINDOW = 500;
const CONCURRENCY = 2;
const LEASE_SECONDS = 60;
const FIRST_RETRY_SECONDS = 60;
/** News this old is not worth sending any more. */
const STALE_SECONDS = 24 * 60 * 60;

export interface DeliveryStats {
  /** Of channels. */
  sent: number;
  failed: number;
  /** Of the mail to the own addresses of members. */
  email: { sent: number; failed: number; skipped: string[] };
  /** Whether more is due now than this invocation took. */
  more: boolean;
}

/** Both queues are claimed and settled alike. */
type Queue = typeof schema.notification_deliveries;
const CHANNELS = schema.notification_deliveries;
const ACCOUNTS = schema.notification_account_emails as unknown as Queue;
const tableOf = ({ kind }: { kind: "channel" | "account" }) =>
  kind === "channel" ? CHANNELS : ACCOUNTS;

/** One of each channel in turn, each channel oldest first. */
function inTurns(queue: readonly { id: unknown; channelId: string }[]) {
  const seen = new Map<string, number>();
  return queue
    .map(({ id, channelId }) => {
      const turn = seen.get(channelId) ?? 0;
      seen.set(channelId, turn + 1);
      return { id: String(id), turn };
    })
    .sort((a, b) => a.turn - b.turn)
    .slice(0, BATCH)
    .map(({ id }) => id);
}

/** The ids of what is due in one queue, oldest first. */
async function readDueIds(
  env: Env,
  table: Queue,
  turnOf: "channel_id" | "user_id",
  now: number,
  ruleId?: string,
) {
  const deliveries = scan(table);
  const { columns } = deliveries;
  const isDue = and(
    eq(columns.status, param("pending")),
    lte(columns.next_attempt_at, param(now)),
    ...(ruleId ? [eq(columns.rule_id, param(ruleId))] : []),
  );
  const due = filter(deliveries, isDue);
  const oldest = sort(due, [
    { expression: due.columns.next_attempt_at, direction: "ASC" },
  ]);
  const { results } = await createD1DatabaseClient(env.DB).all(
    compileD1Query(
      limit(
        project(oldest, {
          id: oldest.columns.id,
          channelId: (oldest.columns as unknown as Record<string, never>)[
            turnOf
          ] as typeof oldest.columns.channel_id,
        }),
        WINDOW,
      ),
      { tag: "notifications.deliveries.due" },
    ),
  );
  return results.map(({ id, channelId }) => ({
    id: String(id),
    channelId: String(channelId),
  }));
}

async function readChannelRows(env: Env, ids: readonly string[]) {
  if (ids.length === 0) return [];
  const deliveries = scan(schema.notification_deliveries);
  // By id alone, so that the database does not walk the whole queue again.
  const taken = filter(deliveries, inList(deliveries.columns.id, ids));
  const { results } = await createD1DatabaseClient(env.DB).all(
    compileD1Query(
      project(taken, {
        id: taken.columns.id,
        eventKey: taken.columns.event_key,
        teamId: taken.columns.team_id,
        ruleId: taken.columns.rule_id,
        channelId: taken.columns.channel_id,
        targetVersion: taken.columns.target_version,
        attempts: taken.columns.attempts,
        type: taken.columns.type,
        contentJson: taken.columns.content_json,
        dataJson: taken.columns.data_json,
        requestJson: taken.columns.request_json,
        resultJson: taken.columns.result_json,
        createdAt: taken.columns.created_at,
        status: taken.columns.status,
        nextAttemptAt: taken.columns.next_attempt_at,
      }),
      { tag: "notifications.deliveries.take" },
    ),
  );
  return results.map((row) => ({ ...row, kind: "channel" as const }));
}

async function readAccountRows(env: Env, ids: readonly string[]) {
  if (ids.length === 0) return [];
  const emails = scan(schema.notification_account_emails);
  const taken = filter(emails, inList(emails.columns.id, ids));
  const { results } = await createD1DatabaseClient(env.DB).all(
    compileD1Query(
      project(taken, {
        id: taken.columns.id,
        messageId: taken.columns.message_id,
        userId: taken.columns.user_id,
        eventKey: taken.columns.event_key,
        teamId: taken.columns.team_id,
        ruleId: taken.columns.rule_id,
        address: taken.columns.address,
        attempts: taken.columns.attempts,
        contentJson: taken.columns.content_json,
        requestJson: taken.columns.request_json,
        resultJson: taken.columns.result_json,
        createdAt: taken.columns.created_at,
        status: taken.columns.status,
        nextAttemptAt: taken.columns.next_attempt_at,
      }),
      { tag: "notifications.account_emails.take" },
    ),
  );
  return results.map((row) => ({ ...row, kind: "account" as const }));
}

/** A channel with much to send must not hold back the others. */
async function readDue(env: Env, now: number, ruleId?: string) {
  const channels = await readDueIds(env, CHANNELS, "channel_id", now, ruleId);
  const accounts = await readDueIds(env, ACCOUNTS, "user_id", now, ruleId);
  const ids = inTurns([...channels, ...accounts]);
  const taken = new Set(ids);
  const idsOf = (queue: readonly { id: string }[]) =>
    queue.map(({ id }) => id).filter((id) => taken.has(id));
  const rows = new Map(
    [
      ...(await readChannelRows(env, idsOf(channels))),
      ...(await readAccountRows(env, idsOf(accounts))),
    ].map((row) => [String(row.id), row]),
  );
  return {
    more: channels.length + accounts.length > ids.length,
    due: ids.flatMap((id) => {
      const row = rows.get(id);
      // One may have been tried and put off since the queue was read.
      return row?.status === "pending" && Number(row.nextAttemptAt) <= now
        ? [{ ...row, id }]
        : [];
    }),
  };
}

type Delivery = Awaited<ReturnType<typeof readDue>>["due"][number];
type ChannelDelivery = Extract<Delivery, { kind: "channel" }>;
type AccountDelivery = Extract<Delivery, { kind: "account" }>;

/** Whether an attempt may have arrived without anybody knowing. */
const isUncertain = (delivery: Delivery): boolean =>
  safeParseRecord(delivery.resultJson).uncertain === true;

/** A sender that stopped midway may have sent; nobody can tell. */
async function closeAbandoned(env: Env, now: number): Promise<void> {
  const client = createD1DatabaseClient(env.DB);
  const emails = scan(schema.notification_account_emails);
  const left = filter(
    emails,
    and(
      eq(emails.columns.status, param("sending")),
      lt(emails.columns.lease_until, param(now)),
    ),
  );
  const { results } = await client.all(
    compileD1Query(project(left, { messageId: left.columns.message_id }), {
      tag: "notifications.account_emails.left",
    }),
  );
  for (const table of [CHANNELS, ACCOUNTS]) {
    await client.run(
      compileD1Mutation(
        update(table, (columns) => ({
          set: { status: "unknown", lease_token: null, updated_at: now },
          where: and(
            eq(columns.status, param("sending")),
            lt(columns.lease_until, param(now)),
          ),
        })),
        { tag: "notifications.deliveries.abandoned" },
      ),
    );
  }
  for (const { messageId } of results) {
    await recordAccountEmail(env, String(messageId), {
      status: "unknown",
      reason: "network_failed",
    });
  }
}

async function claim(
  env: Env,
  delivery: Delivery,
  now: number,
): Promise<string | null> {
  const token = crypto.randomUUID();
  const { meta } = await createD1DatabaseClient(env.DB).run(
    compileD1Mutation(
      update(tableOf(delivery), (columns) => ({
        set: {
          status: "sending",
          // Of earlier attempts only this is still of use.
          result_json: isUncertain(delivery) ? '{"uncertain":true}' : "{}",
          attempts: delivery.attempts + 1,
          lease_token: token,
          lease_until: now + LEASE_SECONDS,
          updated_at: now,
        },
        where: and(
          eq(columns.id, param(delivery.id)),
          eq(columns.status, param("pending")),
          eq(columns.attempts, param(delivery.attempts)),
        ),
      })),
      { tag: "notifications.deliveries.claim" },
    ),
  );
  return meta.changes ? token : null;
}

async function settle(
  env: Env,
  delivery: Delivery,
  token: string,
  status: "pending" | "accepted" | "failed" | "unknown" | "canceled",
  result: object,
  retryAt?: number,
  /** Empty: nothing has left yet, so the mail can still be laid out. */
  request?: "",
): Promise<void> {
  const now = Math.floor(appNow() / 1000);
  await createD1DatabaseClient(env.DB).run(
    compileD1Mutation(
      update(tableOf(delivery), (columns) => ({
        set: {
          status,
          result_json: JSON.stringify(result),
          next_attempt_at: retryAt ?? columns.next_attempt_at,
          request_json: request ?? columns.request_json,
          lease_token: null,
          lease_until: null,
          updated_at: now,
        },
        where: and(
          eq(columns.id, param(delivery.id)),
          eq(columns.lease_token, param(token)),
        ),
      })),
      { tag: "notifications.deliveries.settle" },
    ),
  );
}

/** Keeps a request before it leaves, to be repeated unchanged. */
async function freeze(
  env: Env,
  delivery: Delivery,
  token: string,
  frozen: object,
): Promise<void> {
  const { meta } = await createD1DatabaseClient(env.DB).run(
    compileD1Mutation(
      update(tableOf(delivery), (columns) => ({
        set: { request_json: JSON.stringify(frozen) },
        where: and(
          eq(columns.id, param(delivery.id)),
          eq(columns.lease_token, param(token)),
        ),
      })),
      { tag: "notifications.deliveries.freeze" },
    ),
  );
  // Somebody else has it now.
  if (!meta.changes) throw new Error("The delivery is no longer claimed");
}

async function teamSites(env: Env, teamId: string): Promise<Set<string>> {
  const sites = scan(schema.sites);
  const own = filter(sites, eq(sites.columns.team_id, param(teamId)));
  const { results } = await createD1DatabaseClient(env.DB).all(
    compileD1Query(project(own, { id: own.columns.id }), {
      tag: "notifications.deliveries.team_sites",
    }),
  );
  return new Set(results.map(({ id }) => String(id)));
}

/**
 * What was allowed when it was queued has to be allowed still. Returns where to
 * send it, or why not.
 */
async function destination(
  env: Env,
  delivery: ChannelDelivery,
  now: number,
  log: Record<string, unknown>,
) {
  const rule = await getNotificationRule(env, delivery.ruleId);
  const channel = await readChannelForSending(env, delivery.channelId);
  // For the task log, where a personal channel is not named.
  Object.assign(log, {
    rule: rule?.name ?? null,
    owner: channel ? (channel.userId ? "personal" : "team") : null,
    provider: channel?.provider ?? null,
    ...(channel?.teamId ? { channel: channel.name } : {}),
  });
  if (now - delivery.createdAt > STALE_SECONDS) return { reason: "stale" };
  if (
    !rule ||
    rule.teamId !== delivery.teamId ||
    // A rule that is off can still be run by hand.
    (!rule.enabled && !delivery.eventKey.includes(":manual:"))
  ) {
    return { reason: "rule_changed" };
  }
  if (
    !channel ||
    !channel.enabled ||
    channel.targetVersion !== delivery.targetVersion
  ) {
    return { reason: "channel_changed" };
  }
  // The sites the owner of a personal channel may see; empty means all.
  let readable: string[] = [];
  if (channel.userId) {
    if (channel.teamIds && !channel.teamIds.includes(delivery.teamId)) {
      return { reason: "out_of_scope" };
    }
    // They have to be told by this rule still.
    const owner = (await resolveNotificationRecipients(env, rule)).find(
      ({ id }) => id === channel.userId,
    );
    if (!owner) return { reason: "recipient_changed" };
    readable = owner.siteIds ?? [];
  } else if (
    channel.teamId !== delivery.teamId ||
    !rule.recipient.channels?.includes(delivery.channelId)
  ) {
    return { reason: "rule_changed" };
  }
  const { siteIds, severity } = safeParseRecord(delivery.contentJson);
  // Narrowed since it was queued.
  if (!passesFilters(channel, delivery.type, String(severity))) {
    return { reason: "filtered" };
  }
  const own = await teamSites(env, delivery.teamId);
  if (
    !Array.isArray(siteIds) ||
    // No sites named means numbers of all of them.
    (siteIds.length === 0 && channel.siteIds !== null) ||
    !siteIds.every(
      (id: string) =>
        own.has(id) &&
        canAccessMemberSite(readable, id) &&
        (channel.siteIds === null || channel.siteIds.includes(id)),
    )
  ) {
    return { reason: "out_of_scope" };
  }
  return { config: channel.config, disclosure: channel.disclosure };
}

/** Seconds until the next attempt, or null when there is none. */
function retryDelay(
  result: NotificationSendResult,
  provider: string,
  attempt: number,
): number | null {
  // Webhooks and Resend can tell a repeated delivery by its id.
  const again =
    result.outcome === "retryable" ||
    (result.outcome === "unknown" &&
      (provider === "webhook" || provider === "email"));
  if (!again || attempt >= ATTEMPTS) return null;
  const backoff = FIRST_RETRY_SECONDS * 2 ** (attempt - 1);
  return Math.min(
    STALE_SECONDS,
    Math.max(
      result.retryAfterSeconds ?? 0,
      Math.ceil(backoff * (1 + Math.random() / 2)),
    ),
  );
}

interface FrozenEmail {
  request: ResendEmailPayload;
  /** What the channel was allowed to see when the mail was laid out. */
  disclosure?: NotificationDisclosure;
}

const frozenEmail = (delivery: Delivery): FrozenEmail | null =>
  delivery.requestJson
    ? (JSON.parse(String(delivery.requestJson)) as FrozenEmail)
    : null;

const DISCLOSURE: Record<NotificationDisclosure, number> = {
  alert: 0,
  summary: 1,
  full: 2,
};

type Sending = NotificationSendResult & {
  providerMessageId?: string;
  errorMessage?: string;
};

/** Why not to send, or how. `failed` is for what can never work. */
type Prepared =
  | { canceled: string }
  | { failed: string }
  | { provider: string; send: () => Promise<Sending> };

const emailPrepared = (
  env: Env,
  apiKey: string,
  { request }: FrozenEmail,
  id: string,
  fetchImpl?: typeof fetch,
): Prepared => ({
  provider: "email",
  send: () => sendResendOnce(env, apiKey, request, id, fetchImpl),
});

/** The mail of a channel, laid out from what the channel may be told. */
async function channelEmail(
  env: Env,
  delivery: ChannelDelivery,
  config: NotificationEmailConfig,
  to: string,
  disclosure: NotificationDisclosure,
): Promise<ResendEmailPayload> {
  const content = safeParseRecord(delivery.contentJson);
  const data = safeParseRecord(delivery.dataJson);
  const type = normalizeNotificationMessageType(delivery.type);
  const severity = normalizeNotificationSeverity(content.severity);
  const locale = resolveNotificationLocale(String(content.locale ?? ""));
  const timeZone = String(content.timeZone ?? "") || undefined;
  const input = { disclosure, type, severity, data, locale, timeZone };
  const plain = plainEmailRequest(config, to, buildChannelContent(input));
  try {
    const { baseUrl } = config;
    const siteIds = Array.isArray(content.siteIds) ? content.siteIds : [];
    const about = {
      teamId: delivery.teamId,
      siteId: siteIds.length === 1 ? String(siteIds[0]) : null,
      type,
      data,
    };
    const paths = baseUrl
      ? notificationLinks(
          about,
          locale,
          await loadNotificationPlaces(env, [about]).catch(
            () => NO_NOTIFICATION_PLACES,
          ),
        )
      : null;
    const rendered = await renderChannelEmail({
      detail: buildChannelDetail(input),
      text: plain.text,
      severity,
      locale,
      ...(baseUrl
        ? {
            baseUrl,
            // Which site something is about is more than an alert tells.
            paths: paths && {
              open: disclosure === "full" ? paths.open : null,
              rules: paths.rules,
            },
            imageUrl: (chart, tone) =>
              notificationImageUrl(env, baseUrl, chart, tone),
          }
        : {}),
    });
    return {
      ...plain,
      // The subject stays what other channels are told.
      text: rendered.text,
      html: rendered.html,
    };
  } catch {
    return plain;
  }
}

async function prepareChannel(
  env: Env,
  delivery: ChannelDelivery,
  token: string,
  now: number,
  log: Record<string, unknown>,
): Promise<Prepared> {
  const target = await destination(env, delivery, now, log);
  if ("reason" in target) return { canceled: String(target.reason) };
  const { config, disclosure } = target;
  if (!config) return { failed: "unreadable_settings" };
  // Already tried as plain text: the same key has to carry the same body.
  const plainOnly = delivery.attempts > 0 && delivery.requestJson === null;
  if (config.provider === "email" && !plainOnly) {
    const { to } = config.settings;
    let frozen = frozenEmail(delivery);
    if (frozen) {
      if (frozen.request.to[0] !== to) return { canceled: "address_changed" };
      if (DISCLOSURE[disclosure] < DISCLOSURE[frozen.disclosure!])
        return { canceled: "disclosure_changed" };
    }
    const sender = await readResendSender(env);
    if ("reason" in sender) return { failed: sender.reason };
    if (!frozen) {
      frozen = {
        request: await channelEmail(
          env,
          delivery,
          sender.config,
          to,
          disclosure,
        ),
        disclosure,
      };
      await freeze(env, delivery, token, frozen);
    }
    return emailPrepared(env, sender.apiKey, frozen, delivery.id);
  }
  const content = safeParseRecord(delivery.contentJson);
  const severity = normalizeNotificationSeverity(content.severity);
  return {
    provider: config.provider,
    send: () =>
      sendToNotificationChannel(env, config, {
        type: delivery.type as NotificationChannelMessage["type"],
        id: delivery.id,
        eventId: delivery.eventKey,
        sentAt: new Date(appNow()).toISOString(),
        severity,
        // The cap of the channel as it is now, also when tried again.
        ...buildChannelContent({
          disclosure,
          type: normalizeNotificationMessageType(delivery.type),
          severity,
          data: safeParseRecord(delivery.dataJson),
          locale: resolveNotificationLocale(String(content.locale ?? "")),
          timeZone: String(content.timeZone ?? "") || undefined,
        }),
      }),
  };
}

async function prepareAccount(
  context: ScheduledTaskContext,
  delivery: AccountDelivery,
  token: string,
  now: number,
  log: Record<string, unknown>,
): Promise<Prepared> {
  const { env, logger } = context;
  Object.assign(log, {
    messageId: delivery.messageId,
    userId: delivery.userId,
    channel: "email",
  });
  if (now - delivery.createdAt > STALE_SECONDS) return { canceled: "stale" };
  const content = safeParseRecord(
    delivery.contentJson,
  ) as unknown as AccountEmailContent;
  const refusal = await accountEmailRefusal(env, delivery, content, (teamId) =>
    teamSites(env, teamId),
  );
  if (refusal) return { canceled: refusal };
  const sender = await readResendSender(env);
  if ("reason" in sender) return { failed: sender.reason };
  let frozen = frozenEmail(delivery);
  if (!frozen) {
    frozen = {
      request: await renderAccountEmail(
        env,
        content,
        delivery.address,
        sender.config,
        { logger, log },
      ),
    };
    await freeze(env, delivery, token, frozen);
  }
  return emailPrepared(
    env,
    sender.apiKey,
    frozen,
    delivery.id,
    context.externalFetch,
  );
}

/** What the inbox message shows of its mail once there is nothing left to do. */
async function recordOutcome(
  context: ScheduledTaskContext,
  delivery: Delivery,
  email: Parameters<typeof recordAccountEmail>[2],
): Promise<void> {
  if (delivery.kind !== "account") return;
  try {
    await recordAccountEmail(context.env, delivery.messageId, email);
  } catch (error) {
    // The queue knows what became of it; only the inbox does not yet.
    await context.logger.error(
      "notification_delivery_failed",
      "Email result could not be written to its message",
      {
        messageId: delivery.messageId,
        error: error instanceof Error ? error.name : "unknown",
      },
    );
  }
}

async function send(
  context: ScheduledTaskContext,
  delivery: Delivery,
  stats: DeliveryStats,
): Promise<void> {
  const { env, logger } = context;
  const now = Math.floor(appNow() / 1000);
  const token = await claim(env, delivery, now);
  if (!token) return;
  const log: Record<string, unknown> = { deliveryId: delivery.id };
  const attempts = delivery.attempts + 1;
  const fail = () => {
    if (delivery.kind === "channel") stats.failed += 1;
    else stats.email.failed += 1;
  };
  let prepared: Prepared;
  try {
    prepared =
      delivery.kind === "channel"
        ? await prepareChannel(env, delivery, token, now, log)
        : await prepareAccount(context, delivery, token, now, log);
  } catch (error) {
    // Nothing has left yet, so it can safely be tried again.
    const isLast = attempts >= ATTEMPTS;
    const uncertain = isUncertain(delivery);
    await settle(
      env,
      delivery,
      token,
      isLast ? (uncertain ? "unknown" : "failed") : "pending",
      { reason: "not_checked", ...(uncertain ? { uncertain } : {}) },
      isLast ? undefined : now + FIRST_RETRY_SECONDS,
      delivery.attempts === 0 || delivery.requestJson === "" ? "" : undefined,
    );
    if (isLast)
      await recordOutcome(context, delivery, {
        status: "failed",
        reason: "not_checked",
      });
    throw error;
  }
  if (!("send" in prepared) && isUncertain(delivery)) {
    // It may have arrived, so it is neither skipped nor known to have failed.
    const reason = "canceled" in prepared ? prepared.canceled : prepared.failed;
    fail();
    await settle(env, delivery, token, "unknown", { reason, uncertain: true });
    await recordOutcome(context, delivery, {
      status: "unknown",
      reason: "network_failed",
    });
    await logger.info(
      "notification_delivery",
      "Notification delivery given up",
      {
        ...log,
        reason,
      },
    );
    return;
  }
  if ("canceled" in prepared) {
    const reason = prepared.canceled;
    await settle(env, delivery, token, "canceled", { reason });
    if (delivery.kind === "account") stats.email.skipped.push(reason);
    await recordOutcome(context, delivery, { status: "skipped", reason });
    await logger.info(
      "notification_delivery",
      "Notification delivery canceled",
      { ...log, reason },
    );
    return;
  }
  if ("failed" in prepared) {
    const reason = prepared.failed;
    fail();
    await settle(env, delivery, token, "failed", { reason });
    await recordOutcome(context, delivery, { status: "failed", reason });
    await logger.info("notification_delivery", "Notification delivery failed", {
      ...log,
      reason,
    });
    return;
  }
  const result = await prepared.send();
  const delay = retryDelay(result, prepared.provider, attempts);
  const status =
    delay !== null
      ? "pending"
      : result.outcome === "accepted"
        ? "accepted"
        : result.outcome === "unknown"
          ? "unknown"
          : "failed";
  await settle(
    env,
    delivery,
    token,
    status,
    {
      outcome: result.outcome,
      status: result.status,
      ...(result.outcome === "unknown" || isUncertain(delivery)
        ? { uncertain: true }
        : {}),
    },
    delay === null ? undefined : Math.floor(appNow() / 1000) + delay,
  );
  if (status !== "accepted") fail();
  else if (delivery.kind === "channel") stats.sent += 1;
  else stats.email.sent += 1;
  if (status === "accepted") {
    await recordOutcome(context, delivery, {
      status: "sent",
      ...{ provider: "resend", messageId: result.providerMessageId },
      ...{ attempts, retryCount: attempts - 1 },
    });
  } else if (status !== "pending") {
    await recordOutcome(context, delivery, {
      status,
      ...{ provider: "resend", errorMessage: result.errorMessage },
      reason: status === "unknown" ? "network_failed" : "provider_failed",
      ...{ attempts, retryCount: attempts - 1 },
    });
  }
  await logger.info("notification_delivery", "Notification delivery tried", {
    ...log,
    outcome: result.outcome,
    status: result.status ?? null,
  });
}

/**
 * Sends what is due, of one rule or of all: one request for each, at most
 * BATCH of them.
 */
export async function sendDueDeliveries(
  context: ScheduledTaskContext,
  ruleId?: string,
): Promise<DeliveryStats> {
  const { env, logger } = context;
  const stats: DeliveryStats = {
    sent: 0,
    failed: 0,
    email: { sent: 0, failed: 0, skipped: [] },
    more: false,
  };
  const now = Math.floor(appNow() / 1000);
  let due: Delivery[];
  try {
    await closeAbandoned(env, now);
    ({ due, more: stats.more } = await readDue(env, now, ruleId));
  } catch (error) {
    // Whoever called has done its work; what is queued waits.
    await logger.error(
      "notification_delivery_failed",
      "Due notification deliveries could not be read",
      { error: error instanceof Error ? error.name : "unknown" },
    );
    return stats;
  }
  for (let index = 0; index < due.length; index += CONCURRENCY) {
    const stopped = context.shouldStop?.();
    if (stopped) {
      stats.more = stopped === "time_limit";
      break;
    }
    await Promise.all(
      due.slice(index, index + CONCURRENCY).map(async (delivery) => {
        try {
          await send(context, delivery, stats);
        } catch (error) {
          // One that stays claimed is closed when its lease runs out.
          if (delivery.kind === "channel") stats.failed += 1;
          else stats.email.failed += 1;
          await logger.error(
            "notification_delivery_failed",
            "Notification delivery failed",
            {
              deliveryId: delivery.id,
              error: error instanceof Error ? error.name : "unknown",
            },
          );
        }
      }),
    );
  }
  return stats;
}
