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
} from "@/lib/edge/scheduled-tasks/runner";
import type { Env } from "@/lib/edge/types";
import type { Locale } from "@/lib/i18n/config";
import type { NotificationChart } from "@/lib/notifications/chart";
import { insightMessageDraft } from "@/lib/notifications/insight-message";
import { resolveNotificationLocale } from "@/lib/notifications/locale";
import { buildLocalizedNotificationMessageFields } from "@/lib/notifications/localized-message";
import type {
  NotificationMessage,
  NotificationMessageDraft,
} from "@/lib/notifications/message";
import { DEFAULT_RETENTION_CONFIG } from "@/lib/retention";
import type { ScheduledTaskRetentionConfig } from "@/lib/scheduled-tasks";

import { recordAccountEmail } from "./account-emails";
import {
  deliveryKey,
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
import { readLiveInsights, readUnheardInsights } from "./insight-rule";
import {
  createNotificationMessage,
  getNotificationMessage,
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
  rulesFailed: number;
  /** People whose own channels could not be queued. */
  recipientsFailed: number;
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
    rulesFailed: 0,
    recipientsFailed: 0,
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
/** How long after it was due a run that failed is tried again. */
const RETRY_WINDOW_SECONDS = 3 * 60 * 60;

async function messageId(key: string, userId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([key, userId])),
  );
  return Array.from(new Uint8Array(digest, 0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Queuing is keyed and may be repeated, unlike a check of the rule. */
async function queueWithRetry<T>(queue: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await queue();
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
}

/** Counts what is known at once; queued mail is counted when it is sent. */
function countSkipped(summary: NotificationTaskSummary, reason: string) {
  summary.emailSkipped += 1;
  if (
    reason === "user_preference_disabled" ||
    reason === "user_scope_excluded" ||
    reason === "user_filter_excluded"
  ) {
    summary.skippedByPreference += 1;
    summary.emailSkippedByPreference += 1;
  } else if (reason === "recipient_email_invalid") {
    summary.emailSkippedInvalidRecipient += 1;
  } else if (
    reason === "system_email_unconfigured" ||
    reason === "secret_decryption_failed"
  ) {
    summary.emailSkippedBySystem += 1;
  }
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
  if (status === "skipped")
    countSkipped(
      summary,
      String((email as Record<string, unknown>).reason ?? ""),
    );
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
  const unheard = await readUnheardInsights(env, rule, insights, "user");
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
  /** Names this triggering; a run that is done again names it the same. */
  eventKey: string;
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
async function createAndDeliverMessages(input: TriggeredRun): Promise<{
  messages: NotificationMessage[];
  /** Whether anybody, a person or a channel, is told. */
  told: boolean;
  /** Whether somebody is still to be told. */
  incomplete: boolean;
}> {
  const { env, context, rule, evaluation, triggeredAt, summary } = input;
  const { cache, retention } = input;
  const recipients = await recipientDrafts(env, rule, evaluation);
  const course = await chartFor(input);
  // Everybody who reads the same language gets the same sentences.
  const overviews = new Map<Locale, { overview?: string[] }>();
  const overviewIn = async (locale: Locale) => {
    const overview =
      overviews.get(locale) ?? (await overviewFor(input, locale));
    overviews.set(locale, overview);
    return overview;
  };
  const batchId = crypto.randomUUID();
  const messages: NotificationMessage[] = [];
  let toldBefore = 0;
  let incomplete = false;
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

  const ownChannels = await listPersonalSendingChannels(
    env,
    rule.teamId,
    recipients.map(({ user }) => user.id),
  );
  for (const { user, draft: shared, items } of recipients) {
    const locale = resolveNotificationLocale(user.preferredLocale);
    const overview = await overviewIn(locale);
    const draft = { ...shared, data: { ...shared.data, ...overview } };
    const localized = buildLocalizedNotificationMessageFields({
      draft,
      locale,
      timeZone: user.timeZone,
    });
    const preferences = normalizeNotificationPreferences(user.preferencesJson);
    const requiresAttention = shouldCreateUnreadAttention({
      preferences,
      type: draft.type,
      fallback: draft.requiresAttention,
    });
    const id = await messageId(
      deliveryKey(input.eventKey, evaluation),
      user.id,
    );
    const existing = await getNotificationMessage(env, id, {
      includeExpired: true,
    });
    const message =
      existing ??
      (await createNotificationMessage(env, {
        id,
        teamId: rule.teamId,
        siteId: rule.siteId,
        userId: user.id,
        ruleId: rule.id,
        runId: context.runId,
        batchId,
        type: draft.type,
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
        triggeredAt,
        retention,
      }));
    // After the message, which must arrive whatever becomes of the channels.
    try {
      summary.channelsQueued += await queueWithRetry(() =>
        queuePersonalDeliveries(env, {
          rule,
          eventKey: input.eventKey,
          evaluation,
          ...course,
          overviewFor: overviewIn,
          retention,
          channels: ownChannels.get(user.id) ?? [],
          user,
          draft: shared,
          items,
        }),
      );
    } catch (error) {
      incomplete = true;
      summary.recipientsFailed += 1;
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
    if (existing) {
      toldBefore += 1;
      // A run that stopped before its mail was queued is made up for.
      const email = existing.deliveryResults.email as
        { status?: unknown; reason?: unknown } | undefined;
      if (email && email.status !== "pending" && email.reason !== "not_queued")
        continue;
    } else {
      summary.messagesCreated += 1;
      summary.inAppCreated += 1;
      await context.logger.info(
        "notification_messages_created",
        "Notification message created",
        {
          ruleId: rule.id,
          messageId: message.id,
          userId: user.id,
          batchId,
        },
      );
    }
    try {
      // Queued once per message, so doing it again cannot mail it twice.
      const delivered = await queueWithRetry(async () =>
        deliverNotificationMessage(env, message, user, {
          logger: context.logger,
          cache,
          queue: { ruleId: rule.id, eventKey: input.eventKey },
          email: await emailMessageFor({
            rule,
            evaluation,
            message,
            user,
            preferences,
            draft: shared,
            items,
            ...course,
            overviewFor: overviewIn,
          }),
        }),
      );
      collectDeliveryStats(summary, delivered);
      if (!existing) messages.push(delivered ?? message);
    } catch (error) {
      incomplete = true;
      summary.recipientsFailed += 1;
      if (!existing) messages.push(message);
      // Nothing may come by again; a run that repeats the event still queues it.
      await recordAccountEmail(env, message.id, {
        status: "failed",
        reason: "not_queued",
      }).catch(() => {});
      await context.logger.error(
        "notification_delivery_failed",
        "Email delivery could not be queued",
        {
          ruleId: rule.id,
          userId: user.id,
          error: error instanceof Error ? error.name : "unknown",
        },
      );
    }
  }

  // After the members: a run that fails on them queues nothing that the next
  // interval would queue again.
  let excluded = 0;
  const queued = await queueWithRetry(() =>
    queueChannelDeliveries(
      env,
      {
        rule,
        eventKey: input.eventKey,
        evaluation,
        ...course,
        overviewFor: overviewIn,
        retention,
      },
      (channels) => (excluded = channels),
    ),
  );
  summary.channelsQueued += queued;
  if (recipients.length === 0 && queued === 0 && excluded === 0) {
    summary.rulesSkipped += 1;
    await context.logger.warn(
      "notification_rule_skipped",
      "Notification rule has no recipients",
      { ruleId: rule.id, recipientMode: rule.recipient.mode },
    );
  }
  return {
    messages,
    // What a channel chose not to take is dealt with, not left to tell.
    told: messages.length > 0 || toldBefore > 0 || queued > 0 || excluded > 0,
    incomplete,
  };
}
async function sendToChannels(
  context: ScheduledTaskContext,
  summary: NotificationTaskSummary,
  ruleId?: string,
): Promise<boolean> {
  const { sent, failed, email, more } = await sendDueDeliveries(
    context,
    ruleId,
  );
  summary.channelsSent += sent;
  summary.channelsFailed += failed;
  summary.emailAttempted += email.sent + email.failed;
  summary.emailSent += email.sent;
  summary.emailFailed += email.failed;
  for (const reason of email.skipped) countSkipped(summary, reason);
  return more;
}

export async function runNotificationTick(
  context: ScheduledTaskContext,
): Promise<ScheduledTaskOutcome> {
  const { env, logger, startedAt } = context;
  const now = Math.floor(appNow() / 1000);
  const summary = emptySummary(startedAt);
  const cache = createNotificationInvocationCache();
  const retention = context.retention ?? DEFAULT_RETENTION_CONFIG;

  await logger.info("notification_tick_start", "Notification tick started", {
    now,
  });
  await backfillInsightRuleType(env);
  // A continuation only sends what the run before it had no room for.
  const rules = context.continuation
    ? []
    : await listDueNotificationRules(env, now);
  summary.rulesScanned = rules.length;
  await logger.info(
    "notification_candidates",
    "Loaded due notification rules",
    {
      count: rules.length,
    },
  );

  for (const rule of rules) {
    const checkedAt = Math.floor(appNow() / 1000);
    // The schedule keeps its time, so that the next tick repeats this event.
    // A rule is only looked at once its cooldown is over.
    const dueSince = Math.max(
      rule.nextRunAt ?? checkedAt,
      rule.cooldownUntil ?? 0,
    );
    const retryable = checkedAt - dueSince < RETRY_WINDOW_SECONDS;
    try {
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
        await advanceNotificationRuleSchedule(env, {
          rule,
          checkedAt,
          state: evaluation.state,
          retryAt: evaluation.retryAt,
        });
        continue;
      }

      summary.rulesTriggered += 1;
      const { told, incomplete } = await createAndDeliverMessages({
        eventKey: `${rule.id}:${rule.nextRunAt}`,
        env,
        context,
        rule,
        evaluation,
        evaluatedAt: now,
        triggeredAt: checkedAt,
        summary,
        cache,
        retention,
      });
      // Holding back a cooldown or a memory would alert those already told
      // again, and what an insight rule has told is not queued a second time.
      const holdable =
        !evaluation.insights && !evaluation.state && !evaluation.cooldownUntil;
      if (incomplete && retryable && holdable) {
        summary.rulesFailed += 1;
        continue;
      }
      if (!told) {
        // Nobody was told, so the rule must not remember having reported it.
        // Insights are only for who was there to hear about them.
        await advanceNotificationRuleSchedule(env, {
          rule,
          checkedAt,
          ...(evaluation.insights ? { state: evaluation.state } : {}),
        });
        continue;
      }

      await advanceNotificationRuleSchedule(env, {
        rule,
        checkedAt,
        triggeredAt: checkedAt,
        cooldownUntil: evaluation.cooldownUntil ?? null,
        state: evaluation.state ?? rule.state,
      });
    } catch (error) {
      summary.rulesFailed += 1;
      await logger.error(
        "notification_rule_failed",
        "Notification rule failed; continuing with remaining rules",
        {
          ruleId: rule.id,
          error: error instanceof Error ? error.message : String(error),
          retryable,
        },
      );
      if (!retryable) {
        await advanceNotificationRuleSchedule(env, { rule, checkedAt });
      }
    }
  }

  const more = await sendToChannels(context, summary);
  summary.durationMs = Date.now() - startedAt;
  await logger.info("notification_tick_finish", "Notification tick finished", {
    ...summary,
  });
  return {
    status:
      summary.emailFailed +
        summary.channelsFailed +
        summary.rulesFailed +
        summary.recipientsFailed >
      0
        ? "partial"
        : "success",
    summary: { ...summary },
    ...(more ? { more: true } : {}),
  };
}
/**
 * Sends what insight rules tell about at once. Runs right after the last hours
 * were looked at, so nobody waits for the next check of all rules. Returns how
 * many rules failed.
 */
export async function sendLiveInsights(
  context: ScheduledTaskContext,
): Promise<number> {
  const { env, logger } = context;
  const now = Math.floor(appNow() / 1000);
  const rules = await listEnabledInsightRules(env);
  const summary = emptySummary(Date.now());
  let failed = 0;
  for (const { rule, items, liveUpTo, since } of await readLiveInsights(
    env,
    rules,
    now,
  )) {
    const message = insightMessageDraft(rule, items, { liveUpTo });
    if (!message) continue;
    const failedBefore = summary.emailFailed;
    try {
      const { incomplete } = await createAndDeliverMessages({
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
      });
      if (summary.emailFailed > failedBefore || incomplete) failed += 1;
    } catch (error) {
      failed += 1;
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
  await sendToChannels(context, summary);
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
    cache,
    fetchImpl: context.externalFetch,
  });
  collectDeliveryStats(summary, delivered);
  summary.durationMs = Date.now() - context.startedAt;
  return { message: delivered, summary };
}
