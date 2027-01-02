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
import type { NotificationChart } from "@/lib/notifications/chart";
import { isValidEmail } from "@/lib/notifications/email-config";
import { NOTIFICATION_EMAIL_MESSAGES } from "@/lib/notifications/email-i18n";
import { safeParseRecord } from "@/lib/notifications/json";
import { resolveNotificationLocale } from "@/lib/notifications/locale";
import { buildLocalizedNotificationMessageFields } from "@/lib/notifications/localized-message";
import {
  type NotificationMessage,
  type NotificationMessageDraft,
} from "@/lib/notifications/message";

import { draftWithin, type InsightItems } from "./channel-deliveries";
import type { NotificationLastDelivery } from "./channel-store";
import { readEmailConfig } from "./delivery";
import type { NotificationRuleEvaluationResult } from "./evaluator";
import type { NotificationSendResult } from "./outbound";
import type { NotificationPreferences } from "./preferences";
import {
  buildResendFromAddress,
  sendResendEmailWithRetry,
} from "./resend-client";
import type { NotificationRecipient, NotificationRule } from "./rule-store";

// The shortest expiry KV accepts.
const TEST_INTERVAL_SECONDS = 60;
/** How far back the last email is looked for. */
const RECENT_MESSAGES = 50;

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
  if (siteIds === null && locale === own) return undefined;

  const within = draftWithin(rule, evaluation, siteIds, draft, items);
  if (!within) return null;
  const data = { ...within.draft.data, ...(await overviewFor(locale)) };
  const localized = buildLocalizedNotificationMessageFields({
    draft: { ...within.draft, data },
    locale,
    timeZone: user.timeZone,
  });
  return {
    ...message,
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
  // Best effort: KV may let two near simultaneous tests through.
  const key = `notification-email-test:${user.id}`;
  if (await env.SITE_SETTINGS_KV?.get(key)) {
    throw new Error("Wait a minute before testing this channel again");
  }
  await env.SITE_SETTINGS_KV?.put(key, "1", {
    expirationTtl: TEST_INTERVAL_SECONDS,
  });
  const { title, text } =
    NOTIFICATION_EMAIL_MESSAGES[resolveNotificationLocale(locale)].channelTest;
  const apiKey = await decryptNotificationSecret(
    env,
    config.resend.apiKeyEncrypted,
  );
  const e2e = env.INSIGHTFLARE_E2E === "1";
  try {
    const result = await sendResendEmailWithRetry({
      apiKey,
      apiUrl: e2e ? env.INSIGHTFLARE_E2E_RESEND_API_URL : undefined,
      requireApiUrl: e2e,
      body: {
        from: buildResendFromAddress(config),
        to: [user.email],
        subject: title,
        text,
        reply_to: config.replyTo || undefined,
      },
    });
    return { outcome: result.ok ? "accepted" : "permanent" };
  } catch {
    return { outcome: "unknown" };
  }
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
    if (email.status !== "sent" && email.status !== "failed") continue;
    return {
      status: email.status === "sent" ? "accepted" : "failed",
      at: Math.min(Number(row.createdAt), now),
    };
  }
  return null;
}
