import type { ScheduledTaskLogger } from "@/lib/edge/scheduled-tasks/runner";
import type { Env } from "@/lib/edge/types";
import { isValidEmail } from "@/lib/notifications/email-config";
import { passesFilters } from "@/lib/notifications/filters";
import { resolveNotificationMessageLocale } from "@/lib/notifications/locale";
import type { NotificationMessage } from "@/lib/notifications/message";

import { queueAccountEmail, renderAccountEmail } from "./account-emails";
import { updateNotificationDeliveryResult } from "./message-store";
import type { NotificationInvocationCache } from "./notification-cache";
import { normalizeNotificationPreferences } from "./preferences";
import { sendResendOnce } from "./resend-client";
import { readEmailConfig, readResendSender } from "./resend-sender";

type NotificationDeliveryLogger = Pick<
  ScheduledTaskLogger,
  "info" | "warn" | "error"
>;

export interface NotificationDeliveryUser {
  id: string;
  email: string;
  preferencesJson?: string | null;
  preferredLocale?: string | null;
  timeZone?: string | null;
}

function cachedEmailConfig(env: Env, cache?: NotificationInvocationCache) {
  if (!cache) return readEmailConfig(env);
  if (!cache.emailConfig) {
    const promise = readEmailConfig(env);
    cache.emailConfig = promise;
    void promise.catch(() => {
      if (cache.emailConfig === promise) cache.emailConfig = null;
    });
  }
  return cache.emailConfig.then((config) => config!);
}

/**
 * Finishes an inbox message and sees to its mail. The mail of a rule is queued
 * and nothing is sent here; only a test, which somebody waits for, is sent at
 * once and only once.
 */
export async function deliverNotificationMessage(
  env: Env,
  message: NotificationMessage,
  user: NotificationDeliveryUser,
  context: {
    logger?: NotificationDeliveryLogger;
    cache?: NotificationInvocationCache;
    /**
     * What is mailed when it is not the inbox message itself; null when the
     * person takes no email about it.
     */
    email?: NotificationMessage | null;
    /** The rule the mail is about; without it the mail is sent at once. */
    queue?: { ruleId: string; eventKey: string };
    fetchImpl?: typeof fetch;
  },
): Promise<NotificationMessage | null> {
  const preferences = normalizeNotificationPreferences(user.preferencesJson);
  const log = { messageId: message.id, userId: user.id, channel: "email" };
  const record = (
    email: Record<string, unknown>,
    status: "created" | "sent" | "failed" = "sent",
    errorMessage?: string,
  ) =>
    updateNotificationDeliveryResult(env, {
      messageId: message.id,
      status,
      channels: { inApp: true, email: preferences.email },
      deliveryResults: { inApp: { status: "sent" }, email },
      errorMessage,
    });
  const skip = async (reason: string, level: "info" | "warn" = "info") => {
    await context.logger?.[level](
      "notification_delivery_skipped",
      "Email delivery skipped",
      { ...log, reason },
    );
    return record({ status: "skipped", reason });
  };

  const mailed = context.email === undefined ? message : context.email;
  if (!preferences.email) return skip("user_preference_disabled");
  if (!mailed) return skip("user_scope_excluded");
  if (!passesFilters(preferences.emailScope, mailed.type, mailed.severity))
    return skip("user_filter_excluded");
  const sender = await readResendSender(env, () =>
    cachedEmailConfig(env, context.cache),
  );
  if ("reason" in sender && sender.reason === "system_email_unconfigured")
    return skip(sender.reason);
  if (!isValidEmail(user.email)) return skip("recipient_email_invalid", "warn");
  if ("reason" in sender) return skip(sender.reason, "warn");

  const content = {
    teamId: message.teamId,
    siteId: mailed.siteId,
    type: mailed.type,
    severity: mailed.severity,
    title: mailed.title,
    summary: mailed.summary,
    bodyText: mailed.bodyText,
    data: mailed.data,
    locale: resolveNotificationMessageLocale({
      messageLocale: mailed.data.locale,
      userLocale: user.preferredLocale,
    }),
    timeZone: user.timeZone ?? "",
  };

  if (context.queue) {
    // Recorded first: a mail already sent must not be shown as waiting.
    // Not "sent" yet, which would also set the time it was.
    const recorded = await record({ status: "pending" }, "created");
    await queueAccountEmail(env, {
      message,
      content,
      user,
      ...context.queue,
    });
    await context.logger?.info(
      "notification_delivery_queued",
      "Email delivery queued",
      log,
    );
    return recorded;
  }

  const request = await renderAccountEmail(
    env,
    content,
    user.email,
    sender.config,
    { logger: context.logger, log, cache: context.cache },
  );
  const result = await sendResendOnce(
    env,
    sender.apiKey,
    request,
    undefined,
    context.fetchImpl,
  );
  if (result.outcome === "accepted") {
    await context.logger?.info(
      "notification_delivery_success",
      "Email delivery succeeded",
      { ...log, providerMessageId: result.providerMessageId },
    );
    return record({
      status: "sent",
      provider: "resend",
      messageId: result.providerMessageId,
      attempts: 1,
      retryCount: 0,
    });
  }
  await context.logger?.error(
    "notification_delivery_failed",
    "Email delivery failed",
    {
      ...log,
      status: result.status ?? null,
      errorMessage: result.errorMessage,
    },
  );
  return record(
    {
      status: "failed",
      provider: "resend",
      reason:
        result.outcome === "unknown" ? "network_failed" : "provider_failed",
      errorMessage: result.errorMessage,
      attempts: 1,
      retryCount: 0,
    },
    "failed",
    result.errorMessage,
  );
}
