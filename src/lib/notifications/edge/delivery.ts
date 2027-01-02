import { decryptNotificationSecret } from "@/lib/edge/auth/secret-encryption";
import { readPublicOrigin } from "@/lib/edge/public-origin";
import type { ScheduledTaskLogger } from "@/lib/edge/scheduled-tasks/runner";
import { readConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import { notificationImageUrl } from "@/lib/notifications/edge/chart-image-endpoint";
import { renderNotificationEmail } from "@/lib/notifications/edge/email-renderer";
import {
  isValidEmail,
  normalizeNotificationEmailConfig,
  type NotificationEmailConfig,
  SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY,
} from "@/lib/notifications/email-config";
import {
  NO_NOTIFICATION_PLACES,
  notificationSiteIds,
} from "@/lib/notifications/links";
import { resolveNotificationMessageLocale } from "@/lib/notifications/locale";
import type { NotificationMessage } from "@/lib/notifications/message";

import { updateNotificationDeliveryResult } from "./message-store";
import {
  getOrCreateCachedPromise,
  notificationCacheKey,
  type NotificationInvocationCache,
} from "./notification-cache";
import { loadNotificationPlaces } from "./places";
import { normalizeNotificationPreferences } from "./preferences";
import {
  buildResendFromAddress,
  sendResendEmailWithRetry,
} from "./resend-client";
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
function maskEmail(value: string): string {
  const [local = "", domain = ""] = value.split("@");
  if (!local || !domain) return "";
  return `${local.slice(0, 2)}***@${domain}`;
}
function fallbackRenderedEmail(message: NotificationMessage) {
  return {
    subject: message.title,
    text:
      message.bodyText ||
      message.summary ||
      "You have a new InsightFlare notification.",
    html: message.bodyHtml || undefined,
  };
}
/** Links use the public address of the instance, if it has one. */
export async function readEmailConfig(
  env: Env,
): Promise<NotificationEmailConfig> {
  const config = normalizeNotificationEmailConfig(
    await readConfig(env, SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY),
  );
  if (config.enabled)
    config.baseUrl = (await readPublicOrigin(env)) || config.baseUrl;
  return config;
}
async function loadNotificationEmailConfig(
  env: Env,
  cache?: NotificationInvocationCache,
) {
  if (!cache) {
    return readEmailConfig(env);
  }
  if (!cache.emailConfig) {
    const promise = readEmailConfig(env);
    cache.emailConfig = promise;
    void promise.catch(() => {
      if (cache.emailConfig === promise) cache.emailConfig = null;
    });
  }
  return cache.emailConfig;
}
/** Everybody who gets a message is led to the same place. */
function placesFor(
  env: Env,
  message: NotificationMessage,
  cache?: NotificationInvocationCache,
) {
  const load = () => loadNotificationPlaces(env, [message]);
  const places = cache
    ? getOrCreateCachedPromise(
        cache.places,
        notificationCacheKey([message.teamId, notificationSiteIds(message)]),
        load,
      )
    : load();
  // Without them there is no button, but everything else.
  return places.catch(() => NO_NOTIFICATION_PLACES);
}
export async function deliverNotificationMessage(
  env: Env,
  message: NotificationMessage,
  user: NotificationDeliveryUser,
  context: {
    logger?: NotificationDeliveryLogger;
    fetchImpl?: typeof fetch;
    cache?: NotificationInvocationCache;
    /**
     * What is mailed when it is not the inbox message itself; null when the
     * person takes no email about it.
     */
    email?: NotificationMessage | null;
  },
): Promise<NotificationMessage | null> {
  const preferences = normalizeNotificationPreferences(user.preferencesJson);
  const channels = { inApp: true, email: preferences.email };
  const results: Record<string, unknown> = {
    inApp: { status: "sent" },
  };

  const mailed = context.email === undefined ? message : context.email;
  if (!preferences.email || !mailed) {
    const reason = preferences.email
      ? "user_scope_excluded"
      : "user_preference_disabled";
    results.email = {
      status: "skipped",
      reason,
    };
    await context.logger?.info(
      "notification_delivery_skipped",
      "Email delivery skipped by user preference",
      {
        messageId: message.id,
        userId: user.id,
        channel: "email",
        reason,
      },
    );
    return updateNotificationDeliveryResult(env, {
      messageId: message.id,
      status: "sent",
      channels,
      deliveryResults: results,
    });
  }

  const config = await loadNotificationEmailConfig(env, context.cache);
  if (
    !config.enabled ||
    config.provider !== "resend" ||
    !config.fromEmail ||
    !config.resend.configured ||
    !config.resend.apiKeyEncrypted
  ) {
    results.email = {
      status: "skipped",
      reason: "system_email_unconfigured",
    };
    await context.logger?.info(
      "notification_delivery_skipped",
      "Email delivery skipped because system email is not configured",
      {
        messageId: message.id,
        userId: user.id,
        channel: "email",
        provider: "resend",
        reason: "system_email_unconfigured",
      },
    );
    return updateNotificationDeliveryResult(env, {
      messageId: message.id,
      status: "sent",
      channels,
      deliveryResults: results,
    });
  }

  if (!isValidEmail(user.email)) {
    results.email = {
      status: "skipped",
      reason: "recipient_email_invalid",
    };
    await context.logger?.warn(
      "notification_delivery_skipped",
      "Email delivery skipped because recipient email is invalid",
      {
        messageId: message.id,
        userId: user.id,
        channel: "email",
        provider: "resend",
        reason: "recipient_email_invalid",
      },
    );
    return updateNotificationDeliveryResult(env, {
      messageId: message.id,
      status: "sent",
      channels,
      deliveryResults: results,
    });
  }

  let apiKey = "";
  try {
    apiKey = await decryptNotificationSecret(
      env,
      config.resend.apiKeyEncrypted,
    );
  } catch {
    results.email = {
      status: "skipped",
      reason: "secret_decryption_failed",
    };
    await context.logger?.warn(
      "notification_delivery_skipped",
      "Email delivery skipped because saved credentials cannot be decrypted",
      {
        messageId: message.id,
        userId: user.id,
        channel: "email",
        provider: "resend",
        reason: "secret_decryption_failed",
      },
    );
    return updateNotificationDeliveryResult(env, {
      messageId: message.id,
      status: "sent",
      channels,
      deliveryResults: results,
    });
  }

  await context.logger?.info("notification_delivery_attempt", "Sending email", {
    messageId: message.id,
    userId: user.id,
    channel: "email",
    provider: "resend",
    recipient: maskEmail(user.email),
  });

  try {
    let rendered = fallbackRenderedEmail(mailed);
    try {
      const locale = resolveNotificationMessageLocale({
        messageLocale: mailed.data.locale,
        userLocale: user.preferredLocale,
      });
      const { baseUrl } = config;
      rendered = await renderNotificationEmail({
        message: mailed,
        locale,
        timeZone: user.timeZone,
        ...(baseUrl
          ? {
              baseUrl,
              places: await placesFor(env, mailed, context.cache),
              imageUrl: (chart, tone) =>
                notificationImageUrl(env, baseUrl, chart, tone),
            }
          : {}),
      });
    } catch (error) {
      await context.logger?.warn(
        "notification_email_render_failed",
        "Notification email render failed; falling back to plain text delivery",
        {
          messageId: message.id,
          userId: user.id,
          channel: "email",
          provider: "resend",
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }

    const sendResult = await sendResendEmailWithRetry({
      apiKey,
      apiUrl:
        env.INSIGHTFLARE_E2E === "1"
          ? env.INSIGHTFLARE_E2E_RESEND_API_URL
          : undefined,
      fetchImpl: context.fetchImpl,
      requireApiUrl: env.INSIGHTFLARE_E2E === "1",
      body: {
        from: buildResendFromAddress(config),
        to: [user.email],
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
        reply_to: config.replyTo || undefined,
      },
    });

    if (!sendResult.ok) {
      results.email = {
        status: "failed",
        provider: "resend",
        reason: sendResult.reason,
        errorMessage: sendResult.errorMessage,
        durationMs: sendResult.durationMs,
        attempts: sendResult.attempts,
        retryCount: sendResult.retryCount,
      };
      await context.logger?.error(
        "notification_delivery_failed",
        "Email delivery failed",
        {
          messageId: message.id,
          userId: user.id,
          channel: "email",
          provider: "resend",
          recipient: maskEmail(user.email),
          errorMessage: sendResult.errorMessage,
          durationMs: sendResult.durationMs,
          attempts: sendResult.attempts,
          retryCount: sendResult.retryCount,
        },
      );
      return updateNotificationDeliveryResult(env, {
        messageId: message.id,
        status: "failed",
        channels,
        deliveryResults: results,
        errorMessage: sendResult.errorMessage,
      });
    }
    results.email = {
      status: "sent",
      provider: "resend",
      messageId: sendResult.providerMessageId,
      durationMs: sendResult.durationMs,
      attempts: sendResult.attempts,
      retryCount: sendResult.retryCount,
    };
    await context.logger?.info(
      "notification_delivery_success",
      "Email delivery succeeded",
      {
        messageId: message.id,
        userId: user.id,
        channel: "email",
        provider: "resend",
        recipient: maskEmail(user.email),
        providerMessageId: sendResult.providerMessageId,
        durationMs: sendResult.durationMs,
        attempts: sendResult.attempts,
        retryCount: sendResult.retryCount,
      },
    );
    return updateNotificationDeliveryResult(env, {
      messageId: message.id,
      status: "sent",
      channels,
      deliveryResults: results,
    });
  } catch {
    const errorMessage = "Unable to reach Resend email API";
    results.email = {
      status: "failed",
      provider: "resend",
      reason: "network_failed",
      errorMessage,
      durationMs: 0,
      attempts: 0,
      retryCount: 0,
    };
    await context.logger?.error(
      "notification_delivery_failed",
      "Email delivery failed",
      {
        messageId: message.id,
        userId: user.id,
        channel: "email",
        provider: "resend",
        recipient: maskEmail(user.email),
        errorMessage,
        durationMs: 0,
      },
    );
    return updateNotificationDeliveryResult(env, {
      messageId: message.id,
      status: "failed",
      channels,
      deliveryResults: results,
      errorMessage,
    });
  }
}
