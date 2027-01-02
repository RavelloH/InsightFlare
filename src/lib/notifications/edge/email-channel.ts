import {
  compileD1Query,
  createD1DatabaseClient,
  eq,
  filter,
  limit,
  param,
  project,
  scan,
  schema,
  sort,
} from "@/lib/db";
import { decryptNotificationSecret } from "@/lib/edge/auth/secret-encryption";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";
import type { Locale } from "@/lib/i18n/config";
import { notificationChannelTarget } from "@/lib/notifications/channel-config";
import type { NotificationChart } from "@/lib/notifications/chart";
import { isValidEmail } from "@/lib/notifications/email-config";
import { NOTIFICATION_EMAIL_MESSAGES } from "@/lib/notifications/email-i18n";
import { passesFilters } from "@/lib/notifications/filters";
import { safeParseRecord } from "@/lib/notifications/json";
import { resolveNotificationLocale } from "@/lib/notifications/locale";
import { buildLocalizedNotificationMessageFields } from "@/lib/notifications/localized-message";
import {
  type NotificationMessage,
  type NotificationMessageDraft,
} from "@/lib/notifications/message";

import {
  draftWithin,
  type InsightItems,
  takesInsight,
} from "./channel-deliveries";
import type { NotificationLastDelivery } from "./channel-store";
import type { NotificationRuleEvaluationResult } from "./evaluator";
import type { NotificationSendResult } from "./outbound";
import type { NotificationPreferences } from "./preferences";
import { buildResendFromAddress, sendResendOnce } from "./resend-client";
import { readEmailConfig } from "./resend-sender";
import type { NotificationRecipient, NotificationRule } from "./rule-store";
import { takeConnectionTestTurn } from "./test-limit";

/** How far back the last email is looked for. */
const RECENT_MESSAGES = 50;
const LAST_EMAIL_STATUS: Record<string, NotificationLastDelivery["status"]> = {
  sent: "accepted",
  pending: "pending",
  failed: "failed",
  skipped: "skipped",
  unknown: "unknown",
};
const PREFERRED_NOT = new Set([
  "user_preference_disabled",
  "user_scope_excluded",
  "user_filter_excluded",
]);

/**
 * What a member is mailed about a rule: undefined for the inbox message as it
 * is, null for nothing.
 */
export async function emailMessageFor({
  rule,
  evaluation,
  message,
  user,
  preferences,
  draft,
  items,
  chart,
  overviewFor,
}: {
  rule: NotificationRule;
  evaluation: Extract<
    NotificationRuleEvaluationResult,
    { status: "triggered" }
  >;
  message: NotificationMessage;
  user: NotificationRecipient;
  preferences: NotificationPreferences;
  draft: NotificationMessageDraft;
  items?: InsightItems;
  chart?: NotificationChart;
  overviewFor: (locale: Locale) => Promise<{ overview?: string[] }>;
}): Promise<NotificationMessage | null | undefined> {
  if (!preferences.email) return undefined;
  const { teamIds, siteIds } = preferences.emailScope;
  if (teamIds && !teamIds.includes(rule.teamId)) return null;
  const own = resolveNotificationLocale(user.preferredLocale);
  const locale = preferences.emailLocale
    ? resolveNotificationLocale(preferences.emailLocale)
    : own;
  const scope = preferences.emailScope;
  const leavesOut =
    !!evaluation.insights &&
    !!items?.some((item) => !takesInsight(scope, item));
  if (siteIds === null && locale === own && !leavesOut) return undefined;

  const visible = draftWithin(rule, evaluation, siteIds, draft, items);
  if (!visible) return null;
  const within = draftWithin(rule, evaluation, siteIds, draft, items, scope);
  // Not worth writing out; the delivery says why it is skipped.
  if (
    !within ||
    !passesFilters(scope, within.draft.type, within.draft.severity)
  ) {
    const { type, severity } = visible.draft;
    return { ...message, type, severity };
  }
  const data = { ...within.draft.data, ...(await overviewFor(locale)) };
  const localized = buildLocalizedNotificationMessageFields({
    draft: { ...within.draft, data },
    locale,
    timeZone: user.timeZone,
  });
  return {
    ...message,
    // Of what is left, not of everything in the inbox.
    severity: within.draft.severity,
    title: localized.title,
    summary: localized.summary,
    bodyText: localized.bodyText,
    data: {
      ruleId: rule.id,
      batchId: message.data.batchId,
      ...data,
      ...(chart ? { chart } : {}),
      locale: localized.locale,
    },
  };
}

/** Sends made up content to the person's own address. */
export async function sendTestEmail(
  env: Env,
  user: { id: string; email: string },
  locale: string,
): Promise<NotificationSendResult> {
  const config = await readEmailConfig(env);
  if (
    !config.enabled ||
    !config.fromEmail ||
    !config.resend.apiKeyEncrypted ||
    !isValidEmail(user.email)
  ) {
    throw new Error("System email is not configured");
  }
  const turn = await takeConnectionTestTurn(env, {
    userId: user.id,
    teamId: null,
    target: notificationChannelTarget({
      provider: "email",
      settings: { to: user.email },
    }),
  });
  if (!turn) {
    throw new Error("Wait a minute before testing this channel again");
  }
  const { title, text } =
    NOTIFICATION_EMAIL_MESSAGES[resolveNotificationLocale(locale)].channelTest;
  const apiKey = await decryptNotificationSecret(
    env,
    config.resend.apiKeyEncrypted,
  );
  const { outcome } = await sendResendOnce(env, apiKey, {
    from: buildResendFromAddress(config),
    to: [user.email],
    subject: title,
    text,
    ...(config.replyTo ? { reply_to: config.replyTo } : {}),
  });
  return { outcome };
}

export async function readLastEmailDelivery(
  env: Env,
  userId: string,
): Promise<NotificationLastDelivery | null> {
  const messages = scan(schema.notification_messages);
  const own = filter(messages, eq(messages.columns.user_id, param(userId)));
  const newest = sort(own, [
    { expression: own.columns.created_at, direction: "DESC" },
  ]);
  const { results } = await createD1DatabaseClient(env.DB).all(
    compileD1Query(
      limit(
        project(newest, {
          results: newest.columns.delivery_results_json,
          createdAt: newest.columns.created_at,
        }),
        RECENT_MESSAGES,
      ),
      { tag: "notifications.messages.last_email" },
    ),
  );
  const now = Math.floor(appNow() / 1000);
  for (const row of results) {
    const email = safeParseRecord(
      safeParseRecord(String(row.results ?? "")).email,
    );
    const status = LAST_EMAIL_STATUS[String(email.status)];
    // Somebody who asked for no such email was not failed by it.
    if (!status || PREFERRED_NOT.has(String(email.reason))) continue;
    return { status, at: Math.min(Number(row.createdAt), now) };
  }
  return null;
}
