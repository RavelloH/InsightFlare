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

import { loadNotificationChart } from "./chart-data";
import { notificationRecipientRows } from "./database-projections";
import { deliverNotificationMessage } from "./delivery";
import {
  evaluateNotificationRule,
  type NotificationRuleEvaluationResult,
} from "./evaluator";
import {
  readLiveInsightsForRule,
  readLiveInsightsWindow,
  readLiveReceipts,
  readToldInsights,
} from "./insight-rule";
import { createNotificationMessage } from "./message-store";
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
  listDueNotificationRules,
  listEnabledHealthRules,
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
    if (reason === "user_preference_disabled") {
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
): Promise<{ user: NotificationRecipient; draft: NotificationMessageDraft }[]> {
  const recipients = await resolveNotificationRecipients(env, rule);
  if (!insights || recipients.length === 0)
    return recipients.map((user) => ({ user, draft: message }));
  const isLive = "liveUpTo" in insights;
  const heard = isLive
    ? { liveUpTo: insights.liveUpTo }
    : { upTo: insights.upTo };
  const told = await readToldInsights(
    env,
    rule,
    isLive ? insights.since : undefined,
  );
  const toldLive = isLive ? null : insights.toldLive;
  const receipts =
    toldLive && toldLive.size > 0
      ? await readLiveReceipts(env, rule, Math.floor(appNow() / 1000))
      : null;
  return recipients.flatMap((user) => {
    const items = insights.items.filter(
      ({ siteId, changeId, insightId = "" }) =>
        canAccessMemberSite(user.siteIds ?? [], siteId) &&
        changeId > (told.get(user.id) ?? 0) &&
        (receipts?.get(user.id)?.get(insightId) ?? 0) <
          (toldLive?.get(insightId) ?? Infinity),
    );
    const draft = insightMessageDraft(rule, items, heard);
    return draft ? [{ user, draft }] : [];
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
  /** Resume recipient delivery strictly after this user ID. */
  afterUserId?: string;
  /** True when earlier rules already made progress in this invocation. */
  canStopBeforeFirstRecipient?: boolean;
}

/** Typical D1 operations per recipient (insert + read message, update + read delivery). */
const ESTIMATED_RECIPIENT_SUBREQUESTS = 4;

interface DeliverMessagesResult {
  readonly messages: NotificationMessage[];
  readonly stopped: boolean;
  readonly lastUserId?: string;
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
  const allRecipients = (await recipientDrafts(env, rule, evaluation))
    .slice()
    .sort((left, right) =>
      left.user.id < right.user.id ? -1 : left.user.id > right.user.id ? 1 : 0,
    );
  const recipients = lastUserId
    ? allRecipients.filter(({ user }) => user.id > lastUserId!)
    : allRecipients;
  if (allRecipients.length === 0) {
    summary.rulesSkipped += 1;
    await context.logger.warn(
      "notification_rule_skipped",
      "Notification rule has no recipients",
      { ruleId: rule.id, recipientMode: rule.recipient.mode },
    );
    return { messages: [], stopped: false };
  }
  if (recipients.length === 0) {
    return {
      messages: [],
      stopped: false,
      ...(lastUserId ? { lastUserId } : {}),
    };
  }

  const batchId = crypto.randomUUID();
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
      stopped: true,
      ...(lastUserId ? { lastUserId } : {}),
    };
  }

  const course = await chartFor(input);
  // Everybody who reads the same language gets the same sentences.
  const overviews = new Map<Locale, { overview?: string[] }>();
  let stopped = false;
  let deliveredCount = 0;
  for (const { user, draft: shared } of recipients) {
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
    try {
      const locale = resolveNotificationLocale(user.preferredLocale);
      const overview =
        overviews.get(locale) ?? (await overviewFor(input, locale));
      overviews.set(locale, overview);
      const draft = { ...shared, data: { ...shared.data, ...overview } };
      const localized = buildLocalizedNotificationMessageFields({
        draft,
        locale,
        timeZone: user.timeZone,
      });
      const preferences = normalizeNotificationPreferences(
        user.preferencesJson,
      );
      const requiresAttention = shouldCreateUnreadAttention({
        preferences,
        type: draft.type,
        fallback: draft.requiresAttention,
      });
      const message = await createNotificationMessage(env, {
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
      });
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
      const delivered = await deliverNotificationMessage(env, message, user, {
        logger: context.logger,
        fetchImpl: context.externalFetch,
        cache,
      });
      collectDeliveryStats(summary, delivered);
      if (delivered) messages.push(delivered);
      lastUserId = user.id;
      deliveredCount += 1;
    } catch (error) {
      if (isSubrequestLimitError(error)) {
        stopped = true;
        break;
      }
      throw error;
    }
  }
  return {
    messages,
    stopped,
    ...(lastUserId ? { lastUserId } : {}),
  };
}
interface NotificationTickCheckpoint {
  readonly activeRuleId?: string;
  readonly afterUserId?: string;
}

function parseNotificationTickCheckpoint(
  raw: Record<string, unknown> | undefined,
): NotificationTickCheckpoint {
  if (!raw || typeof raw !== "object") return {};
  const activeRuleId =
    typeof raw.activeRuleId === "string" && raw.activeRuleId.length > 0
      ? raw.activeRuleId
      : undefined;
  const afterUserId =
    activeRuleId &&
    typeof raw.afterUserId === "string" &&
    raw.afterUserId.length > 0
      ? raw.afterUserId
      : undefined;
  return {
    ...(activeRuleId ? { activeRuleId } : {}),
    ...(afterUserId ? { afterUserId } : {}),
  };
}

function serializeNotificationTickCheckpoint(
  checkpoint: NotificationTickCheckpoint,
): Record<string, unknown> | undefined {
  if (!checkpoint.activeRuleId) return undefined;
  return {
    activeRuleId: checkpoint.activeRuleId,
    ...(checkpoint.afterUserId ? { afterUserId: checkpoint.afterUserId } : {}),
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
  let stoppedReason: ScheduledTaskStopReason | null =
    context.shouldStop?.() ?? null;

  await logger.info("notification_tick_start", "Notification tick started", {
    now,
  });
  if (stoppedReason) {
    const nextCheckpoint = serializeNotificationTickCheckpoint({
      activeRuleId,
      afterUserId,
    });
    summary.durationMs = Date.now() - startedAt;
    await logger.info(
      "notification_tick_finish",
      "Notification tick paused before scanning rules",
      { ...summary, stopped: stoppedReason },
    );
    return {
      status: "success",
      summary: { ...summary },
      stopped: stoppedReason,
      ...(nextCheckpoint ? { checkpoint: nextCheckpoint } : {}),
    };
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
      activeRuleId = undefined;
      afterUserId = undefined;
    }
  }

  for (const rule of orderedRules) {
    stoppedReason = context.shouldStop?.() ?? null;
    if (stoppedReason) break;

    const checkedAt = Math.floor(appNow() / 1000);
    const resumingUserId = rule.id === activeRuleId ? afterUserId : undefined;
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
        if (rule.id === activeRuleId) {
          activeRuleId = undefined;
          afterUserId = undefined;
        }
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
        if (rule.id === activeRuleId) {
          activeRuleId = undefined;
          afterUserId = undefined;
        }
        await advanceNotificationRuleSchedule(env, {
          rule,
          checkedAt,
          state: evaluation.state,
          retryAt: evaluation.retryAt,
        });
        continue;
      }

      summary.rulesTriggered += 1;
      const delivery = await createAndDeliverMessages({
        env,
        context,
        rule,
        evaluation,
        evaluatedAt: now,
        triggeredAt: checkedAt,
        summary,
        cache,
        retention,
        ...(resumingUserId ? { afterUserId: resumingUserId } : {}),
      });
      if (delivery.stopped) {
        activeRuleId = rule.id;
        afterUserId = delivery.lastUserId;
        stoppedReason = context.shouldStop?.() ?? "time_limit";
        break;
      }
      if (rule.id === activeRuleId) {
        activeRuleId = undefined;
        afterUserId = undefined;
      }
      if (delivery.messages.length === 0 && !resumingUserId) {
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
      summary.rulesSkipped += 1;
      if (rule.id === activeRuleId) {
        activeRuleId = undefined;
        afterUserId = undefined;
      }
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

  const nextCheckpoint = stoppedReason
    ? serializeNotificationTickCheckpoint({ activeRuleId, afterUserId })
    : undefined;
  summary.durationMs = Date.now() - startedAt;
  await logger.info("notification_tick_finish", "Notification tick finished", {
    ...summary,
    ...(stoppedReason ? { stopped: stoppedReason } : {}),
  });
  return {
    status: summary.emailFailed > 0 ? "partial" : "success",
    summary: { ...summary },
    ...(stoppedReason ? { stopped: stoppedReason } : {}),
    ...(nextCheckpoint ? { checkpoint: nextCheckpoint } : {}),
  };
}
export interface SendLiveInsightsOptions {
  readonly afterRuleId?: string;
  readonly activeRuleId?: string;
  readonly afterUserId?: string;
}

export interface SendLiveInsightsResult {
  readonly failed: number;
  readonly done: boolean;
  readonly lastRuleId?: string;
  readonly activeRuleId?: string;
  readonly lastUserId?: string;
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
  const progressResult = (
    failed: number,
    done: boolean,
  ): SendLiveInsightsResult => ({
    failed,
    done,
    ...(lastRuleId ? { lastRuleId } : {}),
    ...(!done && activeRuleId
      ? { activeRuleId, ...(lastUserId ? { lastUserId } : {}) }
      : {}),
  });
  if (context.shouldStop?.()) {
    return progressResult(0, false);
  }
  const now = Math.floor(appNow() / 1000);
  const rules = (await listEnabledHealthRules(env))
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
    const resumingUserId = rule.id === activeRuleId ? lastUserId : undefined;
    const failedBefore = summary.emailFailed;
    try {
      const entry = await readLiveInsightsForRule(env, rule, window);
      if (!entry) {
        lastRuleId = rule.id;
        activeRuleId = undefined;
        lastUserId = undefined;
        processedRules += 1;
        continue;
      }
      const { items, liveUpTo, since } = entry;
      const message = insightMessageDraft(rule, items, { liveUpTo });
      if (!message) {
        lastRuleId = rule.id;
        activeRuleId = undefined;
        lastUserId = undefined;
        processedRules += 1;
        continue;
      }
      if (context.shouldStop?.()) {
        stoppedEarly = true;
        break;
      }
      const delivery = await createAndDeliverMessages({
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
        canStopBeforeFirstRecipient: processedRules > 0,
      });
      if (summary.emailFailed > failedBefore) failed += 1;
      if (delivery.stopped) {
        activeRuleId = rule.id;
        lastUserId = delivery.lastUserId;
        stoppedEarly = true;
        break;
      }
      lastRuleId = rule.id;
      activeRuleId = undefined;
      lastUserId = undefined;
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
  const { messages } = await createAndDeliverMessages({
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
    messages.length === 0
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
