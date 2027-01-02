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
import { buildChannelContent } from "@/lib/notifications/channel-content";
import { safeParseRecord } from "@/lib/notifications/json";
import { resolveNotificationLocale } from "@/lib/notifications/locale";
import {
  normalizeNotificationMessageType,
  normalizeNotificationSeverity,
} from "@/lib/notifications/message-types";

import {
  type NotificationChannelMessage,
  sendToNotificationChannel,
} from "./channel-senders";
import {
  notificationChannelsEnabled,
  readChannelForSending,
} from "./channel-store";
import type { NotificationSendResult } from "./outbound";
import {
  getNotificationRule,
  resolveNotificationRecipients,
} from "./rule-store";

const ATTEMPTS = 4;
const BATCH = 50;
/** How far down the queue channels are looked for. */
const WINDOW = 500;
const CONCURRENCY = 2;
const LEASE_SECONDS = 60;
const FIRST_RETRY_SECONDS = 60;
/** News this old is not worth sending any more. */
const STALE_SECONDS = 24 * 60 * 60;

export interface DeliveryStats {
  sent: number;
  failed: number;
}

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

/** A channel with much to send must not hold back the others. */
async function readDue(env: Env, now: number, ruleId?: string) {
  const deliveries = scan(schema.notification_deliveries);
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
  const client = createD1DatabaseClient(env.DB);
  const queue = await client.all(
    compileD1Query(
      limit(
        project(oldest, {
          id: oldest.columns.id,
          channelId: oldest.columns.channel_id,
        }),
        WINDOW,
      ),
      { tag: "notifications.deliveries.due" },
    ),
  );
  const ids = inTurns(queue.results);
  if (ids.length === 0) return [];
  // By id alone, so that the database does not walk the whole queue again.
  const taken = filter(deliveries, inList(columns.id, ids));
  const { results } = await client.all(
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
        createdAt: taken.columns.created_at,
        status: taken.columns.status,
        nextAttemptAt: taken.columns.next_attempt_at,
      }),
      { tag: "notifications.deliveries.take" },
    ),
  );
  const rows = new Map(results.map((row) => [String(row.id), row]));
  return ids.flatMap((id) => {
    const row = rows.get(id);
    // One may have been tried and put off since the queue was read.
    return row?.status === "pending" && Number(row.nextAttemptAt) <= now
      ? [{ ...row, id }]
      : [];
  });
}

type Delivery = Awaited<ReturnType<typeof readDue>>[number];

/** A sender that stopped midway may have sent; nobody can tell. */
async function closeAbandoned(env: Env, now: number): Promise<void> {
  await createD1DatabaseClient(env.DB).run(
    compileD1Mutation(
      update(schema.notification_deliveries, (columns) => ({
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

async function claim(
  env: Env,
  delivery: Delivery,
  now: number,
): Promise<string | null> {
  const token = crypto.randomUUID();
  const { meta } = await createD1DatabaseClient(env.DB).run(
    compileD1Mutation(
      update(schema.notification_deliveries, (columns) => ({
        set: {
          status: "sending",
          // What the last attempt came to says nothing about this one.
          result_json: "{}",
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
): Promise<void> {
  const now = Math.floor(appNow() / 1000);
  await createD1DatabaseClient(env.DB).run(
    compileD1Mutation(
      update(schema.notification_deliveries, (columns) => ({
        set: {
          status,
          result_json: JSON.stringify(result),
          next_attempt_at: retryAt ?? columns.next_attempt_at,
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
  delivery: Delivery,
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
  const { siteIds } = safeParseRecord(delivery.contentJson);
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
  let target: Awaited<ReturnType<typeof destination>>;
  try {
    target = await destination(env, delivery, now, log);
  } catch (error) {
    // Nothing has left yet, so it can safely be tried again.
    const isLast = delivery.attempts + 1 >= ATTEMPTS;
    await settle(
      env,
      delivery,
      token,
      isLast ? "failed" : "pending",
      { reason: "not_checked" },
      isLast ? undefined : now + FIRST_RETRY_SECONDS,
    );
    throw error;
  }
  if ("reason" in target) {
    await settle(env, delivery, token, "canceled", { reason: target.reason });
    await logger.info(
      "notification_delivery",
      "Notification delivery canceled",
      { ...log, reason: target.reason ?? null },
    );
    return;
  }
  if (!target.config) {
    stats.failed += 1;
    await settle(env, delivery, token, "failed", {
      reason: "unreadable_settings",
    });
    await logger.info("notification_delivery", "Notification delivery failed", {
      ...log,
      reason: "unreadable_settings",
    });
    return;
  }
  const content = safeParseRecord(delivery.contentJson);
  const severity = normalizeNotificationSeverity(content.severity);
  const result = await sendToNotificationChannel(env, target.config, {
    type: delivery.type as NotificationChannelMessage["type"],
    id: delivery.id,
    eventId: delivery.eventKey,
    sentAt: new Date(appNow()).toISOString(),
    severity,
    // The cap of the channel as it is now, also when tried again.
    ...buildChannelContent({
      disclosure: target.disclosure,
      type: normalizeNotificationMessageType(delivery.type),
      severity,
      data: safeParseRecord(delivery.dataJson),
      locale: resolveNotificationLocale(String(content.locale ?? "")),
      timeZone: String(content.timeZone ?? "") || undefined,
    }),
  });
  const delay = retryDelay(
    result,
    target.config.provider,
    delivery.attempts + 1,
  );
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
    { outcome: result.outcome, status: result.status },
    delay === null ? undefined : Math.floor(appNow() / 1000) + delay,
  );
  if (status === "accepted") stats.sent += 1;
  else stats.failed += 1;
  await logger.info("notification_delivery", "Notification delivery tried", {
    ...log,
    outcome: result.outcome,
    status: result.status ?? null,
  });
}

/** Sends what is due for channels, of one rule or of all. */
export async function sendDueDeliveries(
  context: ScheduledTaskContext,
  ruleId?: string,
): Promise<DeliveryStats> {
  const { env, logger } = context;
  const stats: DeliveryStats = { sent: 0, failed: 0 };
  if (!notificationChannelsEnabled(env)) return stats;
  const now = Math.floor(appNow() / 1000);
  let due: Delivery[];
  try {
    await closeAbandoned(env, now);
    due = await readDue(env, now, ruleId);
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
    if (context.shouldStop?.()) break;
    await Promise.all(
      due.slice(index, index + CONCURRENCY).map(async (delivery) => {
        try {
          await send(context, delivery, stats);
        } catch (error) {
          // One that stays claimed is closed when its lease runs out.
          stats.failed += 1;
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
