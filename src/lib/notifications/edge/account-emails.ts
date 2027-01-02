import {
  compileD1Mutation,
  createD1DatabaseClient,
  insertOrIgnore,
  schema,
} from "@/lib/db";
import { canAccessMemberSite } from "@/lib/edge/auth/member-site-access";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { ScheduledTaskLogger } from "@/lib/edge/scheduled-tasks/runner";
import type { Env } from "@/lib/edge/types";
import type { Locale } from "@/lib/i18n/config";
import type { NotificationEmailConfig } from "@/lib/notifications/email-config";
import { passesFilters } from "@/lib/notifications/filters";
import { safeJsonStringify } from "@/lib/notifications/json";
import {
  NO_NOTIFICATION_PLACES,
  notificationSiteIds,
} from "@/lib/notifications/links";
import { resolveNotificationLocale } from "@/lib/notifications/locale";
import type { NotificationMessage } from "@/lib/notifications/message";

import { notificationImageUrl } from "./chart-image-endpoint";
import { renderNotificationEmail } from "./email-renderer";
import {
  getNotificationMessage,
  updateNotificationDeliveryResult,
} from "./message-store";
import {
  getOrCreateCachedPromise,
  notificationCacheKey,
  type NotificationInvocationCache,
} from "./notification-cache";
import { loadNotificationPlaces } from "./places";
import { normalizeNotificationPreferences } from "./preferences";
import {
  buildResendFromAddress,
  type ResendEmailPayload,
} from "./resend-client";
import {
  getNotificationRule,
  resolveNotificationRecipients,
} from "./rule-store";

/** What is still to be sent outlives the retries of the run that queued it. */
const LEAST_KEPT_SECONDS = 3 * 24 * 60 * 60;

/** What a queued mail is made of, kept until it is first sent. */
export type AccountEmailContent = Pick<
  NotificationMessage,
  | "teamId"
  | "siteId"
  | "type"
  | "severity"
  | "title"
  | "summary"
  | "bodyText"
  | "data"
> & { locale: Locale; timeZone: string };

/**
 * Keeps a mail to be sent. Doing it again for the same inbox message adds
 * nothing.
 */
export async function queueAccountEmail(
  env: Env,
  {
    message,
    content,
    user,
    ruleId,
    eventKey,
  }: {
    /** The inbox message the mail belongs to. */
    message: NotificationMessage;
    content: AccountEmailContent;
    user: { id: string; email: string };
    ruleId: string;
    eventKey: string;
  },
): Promise<void> {
  const now = Math.floor(appNow() / 1000);
  await createD1DatabaseClient(env.DB).run(
    compileD1Mutation(
      insertOrIgnore(schema.notification_account_emails, {
        id: crypto.randomUUID(),
        message_id: message.id,
        user_id: user.id,
        team_id: message.teamId,
        rule_id: ruleId,
        event_key: eventKey,
        address: user.email,
        next_attempt_at: now,
        content_json: safeJsonStringify(content),
        created_at: now,
        updated_at: now,
        expires_at: Math.max(message.expiresAt ?? 0, now + LEAST_KEPT_SECONDS),
      }),
      { tag: "notifications.account_emails.insert" },
    ),
  );
}

/**
 * Whether the mail may still go to where it was queued for. Returns why not, or
 * null.
 */
export async function accountEmailRefusal(
  env: Env,
  row: {
    userId: string;
    teamId: string;
    ruleId: string;
    eventKey: string;
    address: string;
  },
  content: AccountEmailContent,
  teamSites: (teamId: string) => Promise<Set<string>>,
): Promise<string | null> {
  const rule = await getNotificationRule(env, row.ruleId);
  if (
    !rule ||
    rule.teamId !== row.teamId ||
    // A rule that is off can still be run by hand.
    (!rule.enabled && !row.eventKey.includes(":manual:"))
  ) {
    return "rule_changed";
  }
  const owner = (await resolveNotificationRecipients(env, rule)).find(
    ({ id }) => id === row.userId,
  );
  if (!owner) return "recipient_changed";
  if (owner.email !== row.address) return "address_changed";
  const preferences = normalizeNotificationPreferences(owner.preferencesJson);
  if (!preferences.email) return "user_preference_disabled";
  const scope = preferences.emailScope;
  if (scope.teamIds && !scope.teamIds.includes(row.teamId))
    return "user_scope_excluded";
  if (!passesFilters(scope, content.type, content.severity))
    return "user_filter_excluded";
  const siteIds = notificationSiteIds(content);
  // No sites named means numbers of all of them.
  if (siteIds.length === 0)
    return scope.siteIds === null ? null : "user_scope_excluded";
  if (scope.siteIds && !siteIds.every((id) => scope.siteIds!.includes(id)))
    return "user_scope_excluded";
  const own = await teamSites(row.teamId);
  return siteIds.every(
    (id) => own.has(id) && canAccessMemberSite(owner.siteIds ?? [], id),
  )
    ? null
    : "recipient_changed";
}

/** Everybody who gets a message is led to the same place. */
function placesFor(
  env: Env,
  message: AccountEmailContent,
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

/** The request for the mail of a member, as it is to be sent. */
export async function renderAccountEmail(
  env: Env,
  content: AccountEmailContent,
  to: string,
  config: NotificationEmailConfig,
  {
    logger,
    log,
    cache,
  }: {
    logger?: Pick<ScheduledTaskLogger, "warn">;
    log?: Record<string, unknown>;
    cache?: NotificationInvocationCache;
  } = {},
): Promise<ResendEmailPayload> {
  let rendered: Pick<ResendEmailPayload, "subject" | "text" | "html"> = {
    subject: content.title,
    text:
      content.bodyText ||
      content.summary ||
      "You have a new InsightFlare notification.",
  };
  try {
    const { baseUrl } = config;
    rendered = await renderNotificationEmail({
      message: content as unknown as NotificationMessage,
      locale: resolveNotificationLocale(content.locale),
      timeZone: content.timeZone || undefined,
      ...(baseUrl
        ? {
            baseUrl,
            places: await placesFor(env, content, cache),
            imageUrl: (chart, tone) =>
              notificationImageUrl(env, baseUrl, chart, tone),
          }
        : {}),
    });
  } catch (error) {
    await logger?.warn(
      "notification_email_render_failed",
      "Notification email render failed; falling back to plain text delivery",
      {
        ...log,
        channel: "email",
        error: error instanceof Error ? error.name : "unknown",
      },
    );
  }
  return {
    from: buildResendFromAddress(config),
    to: [to],
    subject: rendered.subject,
    text: rendered.text,
    ...(rendered.html ? { html: rendered.html } : {}),
    ...(config.replyTo ? { reply_to: config.replyTo } : {}),
  };
}

/** Writes what became of the mail to its inbox message, and nothing else. */
export async function recordAccountEmail(
  env: Env,
  messageId: string,
  email: { status: string; reason?: string; errorMessage?: string },
): Promise<void> {
  const message = await getNotificationMessage(env, messageId, {
    includeExpired: true,
  });
  if (!message) return;
  // Nobody can tell whether it left, so it is not shown as sent.
  const failed = email.status === "failed" || email.status === "unknown";
  await updateNotificationDeliveryResult(env, {
    messageId,
    status: failed ? "failed" : "sent",
    deliveryResults: {
      ...message.deliveryResults,
      email: failed ? { ...email, status: "failed" } : email,
    },
    errorMessage: email.errorMessage,
  });
}
