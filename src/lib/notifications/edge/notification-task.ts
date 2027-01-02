import {
  and,
  compileD1Query,
  createD1DatabaseClient,
  eq,
  filter,
  isNotNull,
  join,
  limit,
  or,
  param,
  project,
  scan,
  schema,
} from "@/lib/db";
import { summarizeReport } from "@/lib/edge/ai/report-summary";
import { canAccessMemberSite } from "@/lib/edge/auth/member-site-access";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type {
  ScheduledTaskContext,
  ScheduledTaskOutcome,
  ScheduledTaskStopReason,
} from "@/lib/edge/scheduled-tasks/runner";
import { isSubrequestLimitError } from "@/lib/edge/scheduled-tasks/subrequest-budget";
import type { Env } from "@/lib/edge/types";
import { clampString } from "@/lib/edge/utils";
import type { Locale } from "@/lib/i18n/config";
import type { NotificationChart } from "@/lib/notifications/chart";
import {
  insightMessageDraft,
  type InsightNotificationItem,
} from "@/lib/notifications/insight-message";
import { safeJsonStringify } from "@/lib/notifications/json";
import { resolveNotificationLocale } from "@/lib/notifications/locale";
import { buildLocalizedNotificationMessageFields } from "@/lib/notifications/localized-message";
import type {
  NotificationMessage,
  NotificationMessageDraft,
} from "@/lib/notifications/message";
import { normalizeNotificationSeverity } from "@/lib/notifications/message-types";
import { DEFAULT_RETENTION_CONFIG } from "@/lib/retention";
import type { ScheduledTaskRetentionConfig } from "@/lib/scheduled-tasks";

import {
  type InsightItems,
  queueChannelDeliveries,
  queuePersonalDeliveries,
} from "./channel-deliveries";
import { listPersonalSendingChannels } from "./channel-store";
import { loadNotificationChart } from "./chart-data";
import { notificationRecipientRows } from "./database-projections";
import { deliverNotificationMessage } from "./delivery";
import { sendDueDeliveries } from "./delivery-sender";
import { emailMessageFor } from "./email-channel";
import {
  evaluateNotificationRule,
  type NotificationRuleEvaluationResult,
} from "./evaluator";
import {
  readLiveInsightsForRule,
  readLiveInsightsWindow,
  readUnheardInsights,
} from "./insight-rule";
import {
  createNotificationMessage,
  getNotificationMessage,
  updatePendingNotificationMessageContent,
} from "./message-store";
import {
  createNotificationInvocationCache,
  type NotificationInvocationCache,
} from "./notification-cache";
import {
  normalizeNotificationPreferences,
  shouldCreateUnreadAttention,
} from "./preferences";
import {
  advanceNotificationRuleSchedule,
  applyNotificationRuleManualRunResult,
  backfillInsightRuleType,
  listDueNotificationRules,
  listEnabledInsightRules,
  type NotificationRecipient,
  type NotificationRule,
  resolveNotificationRecipients,
} from "./rule-store";
export const NOTIFICATION_TASK_KEY = "notification_tick";
export const NOTIFICATION_TASK_NAME = "Notification dispatch";
export interface NotificationTaskSummary {
  rulesScanned: number;
  rulesChecked: number;
  rulesSkipped: number;
  rulesTriggered: number;
  messagesCreated: number;
  /** Channels that have something to be sent. */
  channelsQueued: number;
  channelsSent: number;
  channelsFailed: number;
  inAppCreated: number;
  emailAttempted: number;
  emailSent: number;
  emailFailed: number;
  skippedByPreference: number;
  emailSkipped: number;
  emailSkippedByPreference: number;
  emailSkippedBySystem: number;
  emailSkippedInvalidRecipient: number;
  durationMs: number;
}
function emptySummary(startedAt: number): NotificationTaskSummary {
  return {
    rulesScanned: 0,
    rulesChecked: 0,
    rulesSkipped: 0,
    rulesTriggered: 0,
    messagesCreated: 0,
    channelsQueued: 0,
    channelsSent: 0,
    channelsFailed: 0,
    inAppCreated: 0,
    emailAttempted: 0,
    emailSent: 0,
    emailFailed: 0,
    skippedByPreference: 0,
    emailSkipped: 0,
    emailSkippedByPreference: 0,
    emailSkippedBySystem: 0,
    emailSkippedInvalidRecipient: 0,
    durationMs: Date.now() - startedAt,
  };
}
function collectDeliveryStats(
  summary: NotificationTaskSummary,
  message: NotificationMessage | null,
) {
  const email = message?.deliveryResults.email;
  if (!email || typeof email !== "object" || Array.isArray(email)) return;
  const status = String((email as Record<string, unknown>).status ?? "");
  if (status === "sent") {
    summary.emailAttempted += 1;
    summary.emailSent += 1;
    return;
  }
  if (status === "failed") {
    summary.emailAttempted += 1;
    summary.emailFailed += 1;
    return;
  }
  if (status === "skipped") {
    const reason = String((email as Record<string, unknown>).reason ?? "");
    summary.emailSkipped += 1;
    if (
      reason === "user_preference_disabled" ||
      reason === "user_scope_excluded"
    ) {
      summary.skippedByPreference += 1;
      summary.emailSkippedByPreference += 1;
      return;
    }
    if (reason === "recipient_email_invalid") {
      summary.emailSkippedInvalidRecipient += 1;
      return;
    }
    if (
      reason === "system_email_unconfigured" ||
      reason === "secret_decryption_failed"
    ) {
      summary.emailSkippedBySystem += 1;
    }
  }
}
type TriggeredEvaluation = Extract<
  NotificationRuleEvaluationResult,
  { status: "triggered" }
>;
/** What each of these people hears about; not the same for everybody. */
async function recipientDrafts(
  env: Env,
  rule: NotificationRule,
  { message, insights }: TriggeredEvaluation,
  pendingDelivery?: PendingNotificationDelivery,
): Promise<
  {
    user: NotificationRecipient;
    draft: NotificationMessageDraft;
    items?: InsightItems;
  }[]
> {
  const recipients = await resolveNotificationRecipients(env, rule);
  if (!insights || recipients.length === 0)
    return recipients.map((user) => ({ user, draft: message }));
  const unheard = await readUnheardInsights(
    env,
    rule,
    insights,
    "user",
    pendingDelivery?.messageId,
  );
  const heard =
    "liveUpTo" in insights
      ? { liveUpTo: insights.liveUpTo }
      : { upTo: insights.upTo };
  return recipients.flatMap((user) => {
    const items = unheard(user.id).filter(({ siteId }) =>
      canAccessMemberSite(user.siteIds ?? [], siteId),
    );
    const draft = insightMessageDraft(rule, items, heard);
    return draft ? [{ user, draft, items }] : [];
  });
}
export interface PendingNotificationDelivery {
  readonly userId: string;
  readonly messageId: string;
  readonly message?: NotificationMessage;
}

interface TriggeredRun {
  env: Env;
  context: ScheduledTaskContext;
  rule: NotificationRule;
  evaluation: TriggeredEvaluation;
  /** The moment the rule looked at, which can be before it was triggered. */
  evaluatedAt: number;
  triggeredAt: number;
  summary: NotificationTaskSummary;
  cache: NotificationInvocationCache;
  retention: ScheduledTaskRetentionConfig;
  /** Resume recipient delivery strictly after this user ID. */
  afterUserId?: string;
  /** Stable batch identifier reused across continuations of the same trigger. */
  batchId?: string;
  /** In-flight recipient whose message was created or attempted before stopping. */
  pendingDelivery?: PendingNotificationDelivery;
  /** True when earlier rules already made progress in this invocation. */
  canStopBeforeFirstRecipient?: boolean;
  /** Names this triggering; a run that is done again names it the same. */
  eventKey: string;
}

/** Typical D1 operations per recipient (insert + read message, update + read delivery). */
const ESTIMATED_RECIPIENT_SUBREQUESTS = 4;

interface DeliverMessagesResult {
  readonly messages: NotificationMessage[];
  /** Whether anybody, a person or a channel, is told. */
  readonly told: boolean;
  readonly stopped: boolean;
  readonly stopReason?: ScheduledTaskStopReason;
  readonly lastUserId?: string;
  readonly batchId?: string;
  readonly pendingDelivery?: PendingNotificationDelivery;
}

/**
 * Deterministic RFC 4122 UUID derived from `(ruleId, batchId, userId)` so
 * retries after insertion-before-transport failures reuse the same row ID.
 */
async function stableNotificationMessageId(
  ruleId: string,
  batchId: string,
  userId: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(
    `notification-message:v1:${ruleId}:${batchId}:${userId}`,
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = Array.from(digest.slice(0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parsePendingNotificationDelivery(
  raw: unknown,
): PendingNotificationDelivery | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const userId =
    typeof raw.userId === "string" && raw.userId.length > 0
      ? raw.userId
      : undefined;
  const messageId =
    typeof raw.messageId === "string" && raw.messageId.length > 0
      ? raw.messageId
      : undefined;
  if (!userId || !messageId) return undefined;
  const message =
    isPlainRecord(raw.message) &&
    typeof raw.message.id === "string" &&
    typeof raw.message.userId === "string"
      ? (raw.message as unknown as NotificationMessage)
      : undefined;
  return {
    userId,
    messageId,
    ...(message ? { message } : {}),
  };
}

export function serializePendingNotificationDelivery(
  pending: PendingNotificationDelivery | undefined,
): Record<string, unknown> | undefined {
  if (!pending) return undefined;
  return {
    userId: pending.userId,
    messageId: pending.messageId,
    ...(pending.message ? { message: pending.message } : {}),
  };
}
/** Returns true when a persisted pending message already matches recomputed content. */
function pendingContentMatches(
  existing: NotificationMessage,
  next: {
    readonly severity: NotificationMessage["severity"];
    readonly requiresAttention: boolean;
    readonly title: string;
    readonly summary: string;
    readonly bodyText: string;
    readonly bodyHtml: string;
    readonly data: Record<string, unknown>;
  },
): boolean {
  return (
    existing.severity === normalizeNotificationSeverity(next.severity) &&
    existing.requiresAttention === next.requiresAttention &&
    existing.title === clampString(next.title.trim(), 240) &&
    existing.summary === clampString(next.summary.trim(), 500) &&
    existing.bodyText === clampString(next.bodyText.trim(), 4000) &&
    existing.bodyHtml === clampString(next.bodyHtml.trim(), 12000) &&
    safeJsonStringify(existing.data) === safeJsonStringify(next.data)
  );
}

/** The numbers of a message without the many of its chart. */
function loggedData({ chart: _chart, ...data }: Record<string, unknown> = {}) {
  return data;
}
/** A message is sent without a chart rather than not at all. */
async function chartFor({
  env,
  context,
  rule,
  evaluation,
  evaluatedAt,
}: TriggeredRun): Promise<{ chart?: NotificationChart }> {
  try {
    const chart = await loadNotificationChart(
      env,
      rule,
      evaluation.message,
      evaluatedAt,
    );
    return chart ? { chart } : {};
  } catch (error) {
    await context.logger.warn(
      "notification_chart_failed",
      "Notification chart could not be read; sending without it",
      {
        ruleId: rule.id,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return {};
  }
}
/** A report is sent without its summary rather than not at all. */
async function overviewFor(
  { env, context, rule, evaluation, cache }: TriggeredRun,
  locale: Locale,
): Promise<{ overview?: string[] }> {
  if (rule.type !== "report" || rule.condition.aiSummary !== true) return {};
  let reason: string;
  try {
    const result = await summarizeReport(
      env,
      locale,
      evaluation.message.data ?? {},
      cache.reportSummaryTime,
    );
    if (result.ok) return { overview: result.sentences };
    ({ reason } = result);
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  await context.logger.warn(
    "notification_report_summary_skipped",
    "Report is sent without an AI summary",
    { ruleId: rule.id, locale, reason },
  );
  return {};
}
async function createAndDeliverMessages(
  input: TriggeredRun,
): Promise<DeliverMessagesResult> {
  const { env, context, rule, evaluation, triggeredAt, summary } = input;
  const { cache, retention } = input;
  let lastUserId = input.afterUserId;
  let pendingDelivery = input.pendingDelivery;
  if (pendingDelivery && lastUserId && pendingDelivery.userId <= lastUserId) {
    pendingDelivery = undefined;
  }
  const allRecipients = (
    await recipientDrafts(env, rule, evaluation, pendingDelivery)
  )
    .slice()
    .sort((left, right) =>
      left.user.id < right.user.id ? -1 : left.user.id > right.user.id ? 1 : 0,
    );
  const recipients = lastUserId
    ? allRecipients.filter(({ user }) => user.id > lastUserId!)
    : allRecipients;
  const hasChannels = (rule.recipient.channels?.length ?? 0) > 0;
  if (allRecipients.length === 0 && !hasChannels) {
    summary.rulesSkipped += 1;
    await context.logger.warn(
      "notification_rule_skipped",
      "Notification rule has no recipients",
      { ruleId: rule.id, recipientMode: rule.recipient.mode },
    );
    return { messages: [], told: false, stopped: false };
  }
  if (recipients.length === 0 && !hasChannels) {
    return {
      messages: [],
      told: false,
      stopped: false,
      ...(lastUserId ? { lastUserId } : {}),
    };
  }

  const batchId = input.batchId ?? crypto.randomUUID();
  const messages: NotificationMessage[] = [];
  await context.logger.info(
    "notification_rule_triggered",
    "Notification rule triggered",
    {
      ruleId: rule.id,
      batchId,
      recipientCount: recipients.length,
      ...loggedData(
        evaluation.insights ? evaluation.data : evaluation.message.data,
      ),
    },
  );

  if (context.shouldStop?.()) {
    return {
      messages,
      told: false,
      stopped: true,
      ...(lastUserId ? { lastUserId } : {}),
      batchId,
      ...(pendingDelivery ? { pendingDelivery } : {}),
    };
  }

  const course = await chartFor(input);
  // Everybody who reads the same language gets the same sentences.
  const overviews = new Map<Locale, { overview?: string[] }>();
  const overviewIn = async (locale: Locale) => {
    const overview =
      overviews.get(locale) ?? (await overviewFor(input, locale));
    overviews.set(locale, overview);
    return overview;
  };
  let ownChannels: Awaited<ReturnType<typeof listPersonalSendingChannels>>;
  try {
    ownChannels = await listPersonalSendingChannels(
      env,
      rule.teamId,
      recipients.map(({ user }) => user.id),
    );
  } catch (error) {
    if (isSubrequestLimitError(error)) {
      return {
        messages,
        told: false,
        stopped: true,
        stopReason: "subrequest_limit",
        ...(lastUserId ? { lastUserId } : {}),
        batchId,
        ...(pendingDelivery ? { pendingDelivery } : {}),
      };
    }
    throw error;
  }
  let stopped = false;
  let stopReason: ScheduledTaskStopReason | undefined;
  let deliveredCount = 0;
  for (const { user, draft: shared, items } of recipients) {
    if (context.shouldStop?.()) {
      stopped = true;
      break;
    }
    if (
      (deliveredCount > 0 || input.canStopBeforeFirstRecipient) &&
      context.subrequestBudget &&
      context.subrequestBudget.remaining() < ESTIMATED_RECIPIENT_SUBREQUESTS
    ) {
      stopped = true;
      break;
    }
    if (pendingDelivery && pendingDelivery.userId < user.id) {
      // Pending recipient is no longer authorized or eligible.
      pendingDelivery = undefined;
    }
    const activePending =
      pendingDelivery && pendingDelivery.userId === user.id
        ? pendingDelivery
        : undefined;
    const deterministicMessageId = await stableNotificationMessageId(
      rule.id,
      batchId,
      user.id,
    );
    let currentMessageId = activePending?.messageId ?? deterministicMessageId;
    let createdMessage: NotificationMessage | undefined;
    try {
      let alreadyDelivered = false;
      let fromDb: NotificationMessage | null = null;
      if (activePending) {
        fromDb = env?.DB
          ? await getNotificationMessage(env, activePending.messageId, {
              includeExpired: true,
            })
          : null;
        if (fromDb) {
          createdMessage = fromDb;
          alreadyDelivered =
            fromDb.deliveryStatus === "sent" ||
            fromDb.deliveryStatus === "failed";
        } else if (activePending.message) {
          createdMessage = activePending.message;
        }
      }
      const preferences = normalizeNotificationPreferences(
        user.preferencesJson,
      );
      if (!createdMessage || (!alreadyDelivered && evaluation.insights)) {
        const locale = resolveNotificationLocale(user.preferredLocale);
        const overview = await overviewIn(locale);
        const draft = { ...shared, data: { ...shared.data, ...overview } };
        const localized = buildLocalizedNotificationMessageFields({
          draft,
          locale,
          timeZone: user.timeZone,
        });
        const requiresAttention = shouldCreateUnreadAttention({
          preferences,
          type: draft.type,
          fallback: draft.requiresAttention,
        });
        const nextContent = {
          severity: draft.severity,
          requiresAttention,
          title: localized.title,
          summary: localized.summary,
          bodyText: localized.bodyText,
          bodyHtml: "",
          data: {
            ruleId: rule.id,
            batchId,
            ...draft.data,
            ...course,
            locale: localized.locale,
          },
        };
        if (createdMessage) {
          if (!pendingContentMatches(createdMessage, nextContent)) {
            if (fromDb && env?.DB) {
              // Avoid caching stale content in checkpoint if the update hits a subrequest limit.
              createdMessage = undefined;
              const refreshed = await updatePendingNotificationMessageContent(
                env,
                {
                  messageId: fromDb.id,
                  ...nextContent,
                },
              );
              if (refreshed) {
                createdMessage = refreshed;
                alreadyDelivered =
                  refreshed.deliveryStatus === "sent" ||
                  refreshed.deliveryStatus === "failed";
              }
            } else {
              createdMessage = {
                ...createdMessage,
                severity: normalizeNotificationSeverity(nextContent.severity),
                requiresAttention: nextContent.requiresAttention,
                title: clampString(nextContent.title.trim(), 240),
                summary: clampString(nextContent.summary.trim(), 500),
                bodyText: clampString(nextContent.bodyText.trim(), 4000),
                bodyHtml: clampString(nextContent.bodyHtml.trim(), 12000),
                data: nextContent.data,
              };
            }
          }
        }
        if (!createdMessage) {
          createdMessage = await createNotificationMessage(env, {
            id: currentMessageId,
            teamId: rule.teamId,
            siteId: rule.siteId,
            userId: user.id,
            ruleId: rule.id,
            runId: context.runId,
            batchId,
            type: draft.type,
            ...nextContent,
            triggeredAt,
            retention,
          });
          currentMessageId = createdMessage.id;
          summary.messagesCreated += 1;
          summary.inAppCreated += 1;
          await context.logger.info(
            "notification_messages_created",
            "Notification message created",
            {
              ruleId: rule.id,
              messageId: createdMessage.id,
              userId: user.id,
              batchId,
            },
          );
        }
      }
      if (alreadyDelivered) {
        collectDeliveryStats(summary, createdMessage);
        messages.push(createdMessage);
      } else {
        const userChannels = ownChannels.get(user.id) ?? [];
        if (userChannels.length > 0) {
          // At once: what this person has heard is not told to them again.
          try {
            summary.channelsQueued += await queuePersonalDeliveries(env, {
              rule,
              eventKey: input.eventKey,
              evaluation,
              ...course,
              overviewFor: overviewIn,
              retention,
              channels: userChannels,
              user,
              draft: shared,
              items,
            });
          } catch (error) {
            if (isSubrequestLimitError(error)) throw error;
            // Their email, and everybody after them, are still to be told.
            await context.logger.error(
              "notification_delivery_failed",
              "Personal channel deliveries could not be queued",
              {
                ruleId: rule.id,
                userId: user.id,
                error: error instanceof Error ? error.name : "unknown",
              },
            );
          }
        }
        const delivered = await deliverNotificationMessage(
          env,
          createdMessage,
          user,
          {
            logger: context.logger,
            fetchImpl: context.externalFetch,
            cache,
            email: await emailMessageFor({
              rule,
              evaluation,
              message: createdMessage,
              user,
              preferences,
              draft: shared,
              items,
              ...course,
              overviewFor: overviewIn,
            }),
          },
        );
        collectDeliveryStats(summary, delivered);
        if (delivered) messages.push(delivered);
      }
      lastUserId = user.id;
      if (pendingDelivery?.userId === user.id) pendingDelivery = undefined;
      deliveredCount += 1;
    } catch (error) {
      if (isSubrequestLimitError(error)) {
        pendingDelivery = {
          userId: user.id,
          messageId: currentMessageId,
          ...(createdMessage ? { message: createdMessage } : {}),
        };
        stopped = true;
        stopReason = "subrequest_limit";
        break;
      }
      throw error;
    }
  }
  if (stopped) {
    return {
      messages,
      told: messages.length > 0,
      stopped: true,
      ...(stopReason ? { stopReason } : {}),
      ...(lastUserId ? { lastUserId } : {}),
      batchId,
      ...(pendingDelivery ? { pendingDelivery } : {}),
    };
  }

  // After the members: a run that fails on them queues nothing that the next
  // interval would queue again.
  let queued = 0;
  if (hasChannels) {
    if (context.shouldStop?.()) {
      return {
        messages,
        told: messages.length > 0,
        stopped: true,
        ...(lastUserId ? { lastUserId } : {}),
        batchId,
      };
    }
    try {
      queued = await queueChannelDeliveries(env, {
        rule,
        eventKey: input.eventKey,
        evaluation,
        ...course,
        overviewFor: overviewIn,
        retention,
      });
    } catch (error) {
      if (isSubrequestLimitError(error)) {
        return {
          messages,
          told: messages.length > 0,
          stopped: true,
          stopReason: "subrequest_limit",
          ...(lastUserId ? { lastUserId } : {}),
          batchId,
        };
      }
      throw error;
    }
    summary.channelsQueued += queued;
  }
  if (allRecipients.length === 0 && queued === 0) {
    summary.rulesSkipped += 1;
    await context.logger.warn(
      "notification_rule_skipped",
      "Notification rule has no recipients",
      { ruleId: rule.id, recipientMode: rule.recipient.mode },
    );
  }
  return {
    messages,
    told: messages.length > 0 || queued > 0,
    stopped: false,
    ...(lastUserId ? { lastUserId } : {}),
  };
}
async function sendToChannels(
  context: ScheduledTaskContext,
  summary: NotificationTaskSummary,
  ruleId?: string,
): Promise<void> {
  const { sent, failed } = await sendDueDeliveries(context, ruleId);
  summary.channelsSent += sent;
  summary.channelsFailed += failed;
}

interface NotificationTickCheckpoint {
  readonly activeRuleId?: string;
  readonly afterUserId?: string;
  readonly batchId?: string;
  readonly evaluatedAt?: number;
  readonly triggeredAt?: number;
  readonly evaluation?: TriggeredEvaluation;
  readonly pendingDelivery?: PendingNotificationDelivery;
  readonly deliveredAny?: boolean;
}

function parseTriggeredEvaluation(
  raw: unknown,
): TriggeredEvaluation | undefined {
  if (!isPlainRecord(raw) || raw.status !== "triggered") return undefined;
  if (
    !isPlainRecord(raw.message) ||
    typeof raw.message.type !== "string" ||
    typeof raw.message.severity !== "string" ||
    typeof raw.message.requiresAttention !== "boolean" ||
    typeof raw.message.title !== "string" ||
    typeof raw.message.summary !== "string" ||
    typeof raw.message.bodyText !== "string"
  ) {
    return undefined;
  }
  const message = raw.message as unknown as NotificationMessageDraft;
  const cooldownUntil =
    raw.cooldownUntil === null
      ? null
      : typeof raw.cooldownUntil === "number" &&
          Number.isFinite(raw.cooldownUntil)
        ? raw.cooldownUntil
        : undefined;
  const state = isPlainRecord(raw.state) ? raw.state : undefined;
  const data = isPlainRecord(raw.data) ? raw.data : undefined;

  let insights: TriggeredEvaluation["insights"];
  if (isPlainRecord(raw.insights) && Array.isArray(raw.insights.items)) {
    const items = raw.insights.items as readonly InsightNotificationItem[];
    if (
      typeof raw.insights.liveUpTo === "number" &&
      Number.isFinite(raw.insights.liveUpTo) &&
      typeof raw.insights.since === "number" &&
      Number.isFinite(raw.insights.since)
    ) {
      insights = {
        items,
        liveUpTo: raw.insights.liveUpTo,
        since: raw.insights.since,
      };
    } else if (
      typeof raw.insights.upTo === "number" &&
      Number.isFinite(raw.insights.upTo)
    ) {
      const toldLive = new Map<string, number>();
      if (raw.insights.toldLive instanceof Map) {
        for (const [key, value] of raw.insights.toldLive.entries()) {
          if (typeof key === "string" && typeof value === "number") {
            toldLive.set(key, value);
          }
        }
      } else if (isPlainRecord(raw.insights.toldLive)) {
        for (const [key, value] of Object.entries(raw.insights.toldLive)) {
          if (typeof value === "number" && Number.isFinite(value)) {
            toldLive.set(key, value);
          }
        }
      }
      insights = {
        items,
        upTo: raw.insights.upTo,
        toldLive,
      };
    }
  }

  return {
    status: "triggered",
    message,
    ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    ...(state ? { state } : {}),
    ...(data ? { data } : {}),
    ...(insights ? { insights } : {}),
  };
}

function serializeTriggeredEvaluation(
  evaluation: TriggeredEvaluation,
): Record<string, unknown> {
  let insights: Record<string, unknown> | undefined;
  if (evaluation.insights) {
    if ("liveUpTo" in evaluation.insights) {
      insights = {
        items: evaluation.insights.items,
        liveUpTo: evaluation.insights.liveUpTo,
        since: evaluation.insights.since,
      };
    } else {
      insights = {
        items: evaluation.insights.items,
        upTo: evaluation.insights.upTo,
        toldLive: Object.fromEntries(evaluation.insights.toldLive.entries()),
      };
    }
  }
  return {
    status: "triggered",
    message: evaluation.message,
    ...(evaluation.cooldownUntil !== undefined
      ? { cooldownUntil: evaluation.cooldownUntil }
      : {}),
    ...(evaluation.state ? { state: evaluation.state } : {}),
    ...(evaluation.data ? { data: evaluation.data } : {}),
    ...(insights ? { insights } : {}),
  };
}

function parseNotificationTickCheckpoint(
  raw: Record<string, unknown> | undefined,
): NotificationTickCheckpoint {
  if (!raw || typeof raw !== "object") return {};
  const activeRuleId =
    typeof raw.activeRuleId === "string" && raw.activeRuleId.length > 0
      ? raw.activeRuleId
      : undefined;
  if (!activeRuleId) return {};
  const afterUserId =
    typeof raw.afterUserId === "string" && raw.afterUserId.length > 0
      ? raw.afterUserId
      : undefined;
  const batchId =
    typeof raw.batchId === "string" && raw.batchId.length > 0
      ? raw.batchId
      : undefined;
  const evaluatedAt =
    typeof raw.evaluatedAt === "number" && Number.isFinite(raw.evaluatedAt)
      ? Math.trunc(raw.evaluatedAt)
      : undefined;
  const triggeredAt =
    typeof raw.triggeredAt === "number" && Number.isFinite(raw.triggeredAt)
      ? Math.trunc(raw.triggeredAt)
      : undefined;
  const evaluation = parseTriggeredEvaluation(raw.evaluation);
  const pendingDelivery = parsePendingNotificationDelivery(raw.pendingDelivery);
  const deliveredAny = raw.deliveredAny === true ? true : undefined;
  return {
    activeRuleId,
    ...(afterUserId ? { afterUserId } : {}),
    ...(batchId ? { batchId } : {}),
    ...(evaluatedAt !== undefined ? { evaluatedAt } : {}),
    ...(triggeredAt !== undefined ? { triggeredAt } : {}),
    ...(evaluation ? { evaluation } : {}),
    ...(pendingDelivery ? { pendingDelivery } : {}),
    ...(deliveredAny ? { deliveredAny } : {}),
  };
}

function serializeNotificationTickCheckpoint(
  checkpoint: NotificationTickCheckpoint,
): Record<string, unknown> | undefined {
  if (!checkpoint.activeRuleId) return undefined;
  const serializedPending = serializePendingNotificationDelivery(
    checkpoint.pendingDelivery,
  );
  return {
    activeRuleId: checkpoint.activeRuleId,
    ...(checkpoint.afterUserId ? { afterUserId: checkpoint.afterUserId } : {}),
    ...(checkpoint.batchId ? { batchId: checkpoint.batchId } : {}),
    ...(checkpoint.evaluatedAt !== undefined
      ? { evaluatedAt: checkpoint.evaluatedAt }
      : {}),
    ...(checkpoint.triggeredAt !== undefined
      ? { triggeredAt: checkpoint.triggeredAt }
      : {}),
    ...(checkpoint.evaluation
      ? { evaluation: serializeTriggeredEvaluation(checkpoint.evaluation) }
      : {}),
    ...(serializedPending ? { pendingDelivery: serializedPending } : {}),
    ...(checkpoint.deliveredAny ? { deliveredAny: true } : {}),
  };
}

export async function runNotificationTick(
  context: ScheduledTaskContext,
): Promise<ScheduledTaskOutcome> {
  const { env, logger, startedAt } = context;
  const now = Math.floor(appNow() / 1000);
  const summary = emptySummary(startedAt);
  const cache = createNotificationInvocationCache();
  const retention = context.retention ?? DEFAULT_RETENTION_CONFIG;
  const initialCheckpoint = parseNotificationTickCheckpoint(context.checkpoint);
  let activeRuleId = initialCheckpoint.activeRuleId;
  let afterUserId = initialCheckpoint.afterUserId;
  let activeBatchId = initialCheckpoint.batchId;
  let activeEvaluatedAt = initialCheckpoint.evaluatedAt;
  let activeTriggeredAt = initialCheckpoint.triggeredAt;
  let activeEvaluation = initialCheckpoint.evaluation;
  let activePendingDelivery = initialCheckpoint.pendingDelivery;
  let activeDeliveredAny = initialCheckpoint.deliveredAny ?? false;
  const clearActiveRule = () => {
    activeRuleId = undefined;
    afterUserId = undefined;
    activeBatchId = undefined;
    activeEvaluatedAt = undefined;
    activeTriggeredAt = undefined;
    activeEvaluation = undefined;
    activePendingDelivery = undefined;
    activeDeliveredAny = false;
  };
  let stoppedReason: ScheduledTaskStopReason | null =
    context.shouldStop?.() ?? null;

  await logger.info("notification_tick_start", "Notification tick started", {
    now,
  });
  const pauseBeforeScan = async (reason: ScheduledTaskStopReason) => {
    const nextCheckpoint = serializeNotificationTickCheckpoint({
      activeRuleId,
      afterUserId,
      batchId: activeBatchId,
      evaluatedAt: activeEvaluatedAt,
      triggeredAt: activeTriggeredAt,
      evaluation: activeEvaluation,
      pendingDelivery: activePendingDelivery,
      deliveredAny: activeDeliveredAny,
    });
    summary.durationMs = Date.now() - startedAt;
    await logger.info(
      "notification_tick_finish",
      "Notification tick paused before scanning rules",
      { ...summary, stopped: reason },
    );
    return {
      status: "success" as const,
      summary: { ...summary },
      stopped: reason,
      ...(nextCheckpoint ? { checkpoint: nextCheckpoint } : {}),
    };
  };
  if (stoppedReason) {
    return pauseBeforeScan(stoppedReason);
  }
  await backfillInsightRuleType(env);
  stoppedReason = context.shouldStop?.() ?? null;
  if (stoppedReason) {
    return pauseBeforeScan(stoppedReason);
  }
  const rules = await listDueNotificationRules(env, now);
  summary.rulesScanned = rules.length;
  await logger.info(
    "notification_candidates",
    "Loaded due notification rules",
    {
      count: rules.length,
    },
  );

  // Resume a partially delivered rule first so its remaining recipients finish
  // before other due rules consume the invocation deadline.
  let orderedRules = rules;
  if (activeRuleId) {
    const activeIndex = rules.findIndex((rule) => rule.id === activeRuleId);
    if (activeIndex >= 0) {
      orderedRules = [
        rules[activeIndex]!,
        ...rules.slice(0, activeIndex),
        ...rules.slice(activeIndex + 1),
      ];
    } else {
      clearActiveRule();
    }
  }

  for (const rule of orderedRules) {
    stoppedReason = context.shouldStop?.() ?? null;
    if (stoppedReason) break;

    const checkedAt = Math.floor(appNow() / 1000);
    const isResumingActive = rule.id === activeRuleId;
    const resumingUserId = isResumingActive ? afterUserId : undefined;
    const resumingEvaluation = isResumingActive ? activeEvaluation : undefined;
    const resumingBatchId = isResumingActive ? activeBatchId : undefined;
    const resumingPendingDelivery = isResumingActive
      ? activePendingDelivery
      : undefined;
    const resumingDeliveredAny = isResumingActive ? activeDeliveredAny : false;
    try {
      let triggeredEvaluation: TriggeredEvaluation;
      let effectiveEvaluatedAt = now;
      let effectiveTriggeredAt = checkedAt;

      if (resumingEvaluation) {
        triggeredEvaluation = resumingEvaluation;
        effectiveEvaluatedAt = activeEvaluatedAt ?? now;
        effectiveTriggeredAt = activeTriggeredAt ?? checkedAt;
        await logger.info(
          "notification_rule_resumed",
          "Resuming unfinished notification delivery for rule",
          {
            ruleId: rule.id,
            teamId: rule.teamId,
            siteId: rule.siteId,
            type: rule.type,
            ...(resumingUserId ? { afterUserId: resumingUserId } : {}),
            ...(resumingPendingDelivery
              ? { pendingUserId: resumingPendingDelivery.userId }
              : {}),
          },
        );
      } else {
        await logger.info(
          "notification_rule_checked",
          "Evaluating notification rule",
          {
            ruleId: rule.id,
            teamId: rule.teamId,
            siteId: rule.siteId,
            type: rule.type,
          },
        );
        // Every rule of a run looks at the same moment, so equal windows are
        // read only once.
        const evaluation = await evaluateNotificationRule(
          env,
          rule,
          now,
          cache,
          undefined,
          true,
        );
        summary.rulesChecked += 1;

        if (evaluation.status === "skipped") {
          summary.rulesSkipped += 1;
          await logger.info(
            "notification_rule_skipped",
            "Notification rule was skipped",
            {
              ruleId: rule.id,
              type: rule.type,
              reason: evaluation.reason,
              ...(evaluation.data ?? {}),
            },
          );
          if (isResumingActive) clearActiveRule();
          await advanceNotificationRuleSchedule(env, { rule, checkedAt });
          continue;
        }

        if (evaluation.status === "checked") {
          await logger.info(
            "notification_rule_not_triggered",
            "Notification rule was checked and did not trigger",
            {
              ruleId: rule.id,
              type: rule.type,
              summary: evaluation.summary,
              ...(evaluation.data ?? {}),
            },
          );
          if (isResumingActive) clearActiveRule();
          await advanceNotificationRuleSchedule(env, {
            rule,
            checkedAt,
            state: evaluation.state,
            retryAt: evaluation.retryAt,
          });
          continue;
        }
        triggeredEvaluation = evaluation;
      }

      summary.rulesTriggered += 1;
      const delivery = await createAndDeliverMessages({
        eventKey: `${rule.id}:${rule.nextRunAt}`,
        env,
        context,
        rule,
        evaluation: triggeredEvaluation,
        evaluatedAt: effectiveEvaluatedAt,
        triggeredAt: effectiveTriggeredAt,
        summary,
        cache,
        retention,
        ...(resumingUserId ? { afterUserId: resumingUserId } : {}),
        ...(resumingBatchId ? { batchId: resumingBatchId } : {}),
        ...(resumingPendingDelivery
          ? { pendingDelivery: resumingPendingDelivery }
          : {}),
      });
      if (delivery.stopped) {
        activeRuleId = rule.id;
        afterUserId = delivery.lastUserId;
        activeBatchId = delivery.batchId ?? resumingBatchId;
        activeEvaluatedAt = effectiveEvaluatedAt;
        activeTriggeredAt = effectiveTriggeredAt;
        activeEvaluation = triggeredEvaluation;
        activePendingDelivery = delivery.pendingDelivery;
        activeDeliveredAny = resumingDeliveredAny || delivery.told;
        stoppedReason =
          context.shouldStop?.() ?? delivery.stopReason ?? "time_limit";
        break;
      }
      if (isResumingActive) clearActiveRule();
      if (!delivery.told && !resumingDeliveredAny && !resumingUserId) {
        // Nobody was told, so the rule must not remember having reported it.
        // Insights are only for who was there to hear about them.
        await advanceNotificationRuleSchedule(env, {
          rule,
          checkedAt,
          ...(triggeredEvaluation.insights
            ? { state: triggeredEvaluation.state }
            : {}),
        });
        continue;
      }

      await advanceNotificationRuleSchedule(env, {
        rule,
        checkedAt,
        triggeredAt: effectiveTriggeredAt,
        cooldownUntil: triggeredEvaluation.cooldownUntil ?? null,
        state: triggeredEvaluation.state ?? rule.state,
      });
    } catch (error) {
      summary.rulesSkipped += 1;
      if (isResumingActive) clearActiveRule();
      await logger.error(
        "notification_rule_failed",
        "Notification rule failed; continuing with remaining rules",
        {
          ruleId: rule.id,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      await advanceNotificationRuleSchedule(env, { rule, checkedAt });
    }
  }

  if (!stoppedReason) {
    await sendToChannels(context, summary);
  }
  const nextCheckpoint = stoppedReason
    ? serializeNotificationTickCheckpoint({
        activeRuleId,
        afterUserId,
        batchId: activeBatchId,
        evaluatedAt: activeEvaluatedAt,
        triggeredAt: activeTriggeredAt,
        evaluation: activeEvaluation,
        pendingDelivery: activePendingDelivery,
        deliveredAny: activeDeliveredAny,
      })
    : undefined;
  summary.durationMs = Date.now() - startedAt;
  await logger.info("notification_tick_finish", "Notification tick finished", {
    ...summary,
    ...(stoppedReason ? { stopped: stoppedReason } : {}),
  });
  return {
    status:
      summary.emailFailed + summary.channelsFailed > 0 ? "partial" : "success",
    summary: { ...summary },
    ...(stoppedReason ? { stopped: stoppedReason } : {}),
    ...(nextCheckpoint ? { checkpoint: nextCheckpoint } : {}),
  };
}
export interface SendLiveInsightsOptions {
  readonly afterRuleId?: string;
  readonly activeRuleId?: string;
  readonly afterUserId?: string;
  readonly batchId?: string;
  readonly pendingDelivery?: PendingNotificationDelivery;
}

export interface SendLiveInsightsResult {
  readonly failed: number;
  readonly done: boolean;
  readonly lastRuleId?: string;
  readonly activeRuleId?: string;
  readonly lastUserId?: string;
  readonly batchId?: string;
  readonly pendingDelivery?: PendingNotificationDelivery;
}

/**
 * Sends what insight rules tell about at once, evaluating rules one at a time
 * and resuming strictly after `afterRuleId` (or mid-rule after `afterUserId`
 * for `activeRuleId`) so continuations never starve later rules or recipients.
 */
export async function sendLiveInsightsWithProgress(
  context: ScheduledTaskContext,
  options?: SendLiveInsightsOptions,
): Promise<SendLiveInsightsResult> {
  const { env, logger } = context;
  let lastRuleId = options?.afterRuleId;
  let activeRuleId = options?.activeRuleId;
  let lastUserId = options?.afterUserId;
  let activeBatchId = options?.batchId;
  let activePendingDelivery = options?.pendingDelivery;
  const progressResult = (
    failed: number,
    done: boolean,
  ): SendLiveInsightsResult => ({
    failed,
    done,
    ...(lastRuleId ? { lastRuleId } : {}),
    ...(!done && activeRuleId
      ? {
          activeRuleId,
          ...(lastUserId ? { lastUserId } : {}),
          ...(activeBatchId ? { batchId: activeBatchId } : {}),
          ...(activePendingDelivery
            ? { pendingDelivery: activePendingDelivery }
            : {}),
        }
      : {}),
  });
  if (context.shouldStop?.()) {
    return progressResult(0, false);
  }
  const now = Math.floor(appNow() / 1000);
  const rules = (await listEnabledInsightRules(env))
    .slice()
    .sort((left, right) =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
    )
    .filter((rule) => {
      if (activeRuleId) return rule.id >= activeRuleId;
      return !lastRuleId || rule.id > lastRuleId;
    });
  if (rules.length === 0) {
    activeRuleId = undefined;
    lastUserId = undefined;
    activeBatchId = undefined;
    activePendingDelivery = undefined;
    return progressResult(0, true);
  }
  if (context.shouldStop?.()) {
    return progressResult(0, false);
  }
  const window = await readLiveInsightsWindow(env, now);
  if (!window) {
    lastRuleId = rules.at(-1)!.id;
    activeRuleId = undefined;
    lastUserId = undefined;
    activeBatchId = undefined;
    activePendingDelivery = undefined;
    return progressResult(0, true);
  }
  const summary = emptySummary(Date.now());
  let failed = 0;
  let stoppedEarly = false;
  let processedRules = 0;
  const budget = context.subrequestBudget;
  for (const rule of rules) {
    if (context.shouldStop?.()) {
      stoppedEarly = true;
      break;
    }
    if (processedRules > 0 && budget && budget.remaining() < 2) {
      stoppedEarly = true;
      break;
    }
    const isResumingRule = rule.id === activeRuleId;
    const resumingUserId = isResumingRule ? lastUserId : undefined;
    const resumingBatchId = isResumingRule ? activeBatchId : undefined;
    const resumingPendingDelivery = isResumingRule
      ? activePendingDelivery
      : undefined;
    const failedBefore = summary.emailFailed;
    try {
      const entry = await readLiveInsightsForRule(env, rule, window);
      if (!entry) {
        lastRuleId = rule.id;
        activeRuleId = undefined;
        lastUserId = undefined;
        activeBatchId = undefined;
        activePendingDelivery = undefined;
        processedRules += 1;
        continue;
      }
      const { items, liveUpTo, since } = entry;
      const message = insightMessageDraft(rule, items, { liveUpTo });
      if (!message) {
        lastRuleId = rule.id;
        activeRuleId = undefined;
        lastUserId = undefined;
        activeBatchId = undefined;
        activePendingDelivery = undefined;
        processedRules += 1;
        continue;
      }
      if (context.shouldStop?.()) {
        stoppedEarly = true;
        break;
      }
      const delivery = await createAndDeliverMessages({
        eventKey: `${rule.id}:live:${liveUpTo}`,
        env,
        context,
        rule,
        evaluation: {
          status: "triggered",
          message,
          data: { insights: items.length, liveUpTo },
          insights: { items, liveUpTo, since },
        },
        evaluatedAt: now,
        triggeredAt: now,
        summary,
        cache: createNotificationInvocationCache(),
        retention: context.retention ?? DEFAULT_RETENTION_CONFIG,
        ...(resumingUserId ? { afterUserId: resumingUserId } : {}),
        ...(resumingBatchId ? { batchId: resumingBatchId } : {}),
        ...(resumingPendingDelivery
          ? { pendingDelivery: resumingPendingDelivery }
          : {}),
        canStopBeforeFirstRecipient: processedRules > 0,
      });
      if (summary.emailFailed > failedBefore) failed += 1;
      if (delivery.stopped) {
        activeRuleId = rule.id;
        lastUserId = delivery.lastUserId;
        activeBatchId = delivery.batchId ?? resumingBatchId;
        activePendingDelivery = delivery.pendingDelivery;
        stoppedEarly = true;
        break;
      }
      lastRuleId = rule.id;
      activeRuleId = undefined;
      lastUserId = undefined;
      activeBatchId = undefined;
      activePendingDelivery = undefined;
      processedRules += 1;
    } catch (error) {
      if (isSubrequestLimitError(error)) {
        stoppedEarly = true;
        break;
      }
      failed += 1;
      lastRuleId = rule.id;
      activeRuleId = undefined;
      lastUserId = undefined;
      activeBatchId = undefined;
      activePendingDelivery = undefined;
      processedRules += 1;
      await logger.error(
        "live_insight_rule_failed",
        "What an insight rule tells about at once could not be sent",
        {
          ruleId: rule.id,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }
  if (!stoppedEarly && !context.shouldStop?.()) {
    await sendToChannels(context, summary);
  }
  return progressResult(failed, !stoppedEarly);
}

/**
 * Sends what insight rules tell about at once. Runs right after the last hours
 * were looked at, so nobody waits for the next check of all rules. Returns how
 * many rules failed.
 */
export async function sendLiveInsights(
  context: ScheduledTaskContext,
): Promise<number> {
  const { failed } = await sendLiveInsightsWithProgress(context);
  return failed;
}
export async function createNotificationRulePreview(
  env: Env,
  rule: NotificationRule,
): Promise<NotificationRuleEvaluationResult> {
  const evaluation = await evaluateNotificationRule(
    env,
    rule,
    Math.floor(appNow() / 1000),
    createNotificationInvocationCache(),
  );
  if (evaluation.status !== "triggered") return evaluation;
  const { insights: _insights, ...shown } = evaluation;
  return shown;
}
export async function runNotificationRuleManually(input: {
  env: Env;
  context: ScheduledTaskContext;
  rule: NotificationRule;
}): Promise<{
  evaluation: NotificationRuleEvaluationResult;
  messages: NotificationMessage[];
  messageCount: number;
  summary: NotificationTaskSummary;
}> {
  const { env, context, rule } = input;
  const checkedAt = Math.floor(appNow() / 1000);
  const summary = emptySummary(context.startedAt);
  const cache = createNotificationInvocationCache();
  const retention = context.retention ?? DEFAULT_RETENTION_CONFIG;
  summary.rulesScanned = 1;

  await context.logger.info(
    "notification_rule_manual_run_start",
    "Manually running notification rule",
    {
      ruleId: rule.id,
      teamId: rule.teamId,
      siteId: rule.siteId,
      type: rule.type,
    },
  );
  const evaluation = await evaluateNotificationRule(
    env,
    rule,
    checkedAt,
    cache,
  );
  summary.rulesChecked = 1;

  if (evaluation.status === "skipped") {
    summary.rulesSkipped = 1;
    await context.logger.info(
      "notification_rule_skipped",
      "Notification rule was skipped during manual run",
      {
        ruleId: rule.id,
        type: rule.type,
        reason: evaluation.reason,
        ...(evaluation.data ?? {}),
      },
    );
    await applyNotificationRuleManualRunResult(env, { rule, checkedAt });
    summary.durationMs = Date.now() - context.startedAt;
    return { evaluation, messages: [], messageCount: 0, summary };
  }

  if (evaluation.status === "checked") {
    await context.logger.info(
      "notification_rule_not_triggered",
      "Notification rule was checked during manual run and did not trigger",
      {
        ruleId: rule.id,
        type: rule.type,
        summary: evaluation.summary,
        ...(evaluation.data ?? {}),
      },
    );
    await applyNotificationRuleManualRunResult(env, {
      rule,
      checkedAt,
      state: evaluation.state,
    });
    summary.durationMs = Date.now() - context.startedAt;
    return { evaluation, messages: [], messageCount: 0, summary };
  }

  summary.rulesTriggered = 1;
  const { messages, told } = await createAndDeliverMessages({
    eventKey: `${rule.id}:manual:${crypto.randomUUID()}`,
    env,
    context,
    rule,
    evaluation,
    evaluatedAt: checkedAt,
    triggeredAt: checkedAt,
    summary,
    cache,
    retention,
  });
  await applyNotificationRuleManualRunResult(
    env,
    !told
      ? {
          rule,
          checkedAt,
          ...(evaluation.insights ? { state: evaluation.state } : {}),
        }
      : {
          rule,
          checkedAt,
          triggeredAt: checkedAt,
          cooldownUntil: evaluation.cooldownUntil ?? null,
          state: evaluation.state ?? rule.state,
        },
  );
  // After the rule has moved on, and only for this rule: someone is waiting.
  await sendToChannels(context, summary, rule.id);
  summary.durationMs = Date.now() - context.startedAt;
  return {
    evaluation,
    messages,
    messageCount: messages.length,
    summary,
  };
}
export async function createManualTestNotification(input: {
  env: Env;
  context: ScheduledTaskContext;
  teamId: string;
  siteId?: string | null;
  userId: string;
}): Promise<{
  message: NotificationMessage | null;
  summary: NotificationTaskSummary;
}> {
  const { env, context, teamId, siteId, userId } = input;
  const summary = emptySummary(context.startedAt);
  const cache = createNotificationInvocationCache();
  const retention = context.retention ?? DEFAULT_RETENTION_CONFIG;
  const now = Math.floor(appNow() / 1000);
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
    eq(teams.columns.id, param(teamId)),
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
  const matchingUser = filter(
    withMembership,
    and(
      eq(withMembership.columns.left_left_left_id, param(userId)),
      or(
        eq(
          withMembership.columns.left_right_owner_user_id,
          withMembership.columns.left_left_left_id,
        ),
        isNotNull(withMembership.columns.right_user_id),
        eq(withMembership.columns.left_left_right_system_role, param("admin")),
      ),
    ),
  );
  const userQuery = limit(
    project(matchingUser, {
      id: matchingUser.columns.left_left_left_id,
      email: matchingUser.columns.left_left_left_email,
      preferencesJson: matchingUser.columns.left_left_left_preferencesJson,
      preferredLocale: matchingUser.columns.left_left_left_preferredLocale,
      timeZone: matchingUser.columns.left_left_left_timeZone,
    }),
    1,
  );
  const userRow = await createD1DatabaseClient(env.DB).first(
    compileD1Query(userQuery, { tag: "notifications.users.first" }),
  );
  const user =
    userRow && typeof userRow.id === "string"
      ? { ...userRow, id: userRow.id }
      : null;
  if (!user) {
    await context.logger.warn(
      "notification_delivery_skipped",
      "Manual test notification recipient was not found",
      { userId },
    );
    return { message: null, summary };
  }
  const locale = resolveNotificationLocale(user.preferredLocale);
  const localized = buildLocalizedNotificationMessageFields({
    draft: {
      type: "test",
      severity: "info",
      requiresAttention: false,
      title: "InsightFlare notification test",
      summary: "This is a test notification from InsightFlare.",
      bodyText:
        "This is a test notification from InsightFlare. If email is configured and enabled, this message also verifies Resend delivery.",
      data: { source: "manual_test" },
    },
    locale,
    timeZone: user.timeZone,
  });
  const message = await createNotificationMessage(env, {
    teamId,
    siteId: siteId ?? null,
    userId,
    runId: context.runId,
    batchId: crypto.randomUUID(),
    type: "test",
    severity: "info",
    requiresAttention: false,
    title: localized.title,
    summary: localized.summary,
    bodyText: localized.bodyText,
    bodyHtml: "",
    data: { source: "manual_test", locale: localized.locale },
    triggeredAt: now,
    retention,
  });
  summary.messagesCreated = 1;
  summary.inAppCreated = 1;
  await context.logger.info(
    "notification_messages_created",
    "Manual test notification message created",
    { messageId: message.id, userId, teamId, siteId: siteId ?? null },
  );
  const delivered = await deliverNotificationMessage(env, message, user, {
    logger: context.logger,
    fetchImpl: context.externalFetch,
    cache,
  });
  collectDeliveryStats(summary, delivered);
  summary.durationMs = Date.now() - context.startedAt;
  return { message: delivered, summary };
}
