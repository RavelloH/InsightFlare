import { decryptNotificationSecret } from "@/lib/edge/auth/secret-encryption";
import { readConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import type { NotificationChannelConfig } from "@/lib/notifications/channel-config";
import {
  channelContentBlocks,
  fitNotificationText,
  type NotificationChannelContent,
} from "@/lib/notifications/channel-content";
import {
  type NotificationSendResult,
  postNotification,
} from "@/lib/notifications/edge/outbound";
import {
  normalizeNotificationEmailConfig,
  SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY,
} from "@/lib/notifications/email-config";
import { safeParseRecord } from "@/lib/notifications/json";
import { escapeMarkdown as discordText } from "@/lib/notifications/markdown";
import type {
  NotificationRuleType,
  NotificationSeverity,
} from "@/lib/notifications/message-types";

import {
  sendApprise,
  sendBark,
  sendFeishu,
  sendGotify,
  sendServerChan,
  sendTeams,
  sendWecom,
} from "./push-senders";
import { buildResendFromAddress } from "./resend-client";

const RESEND_URL = "https://api.resend.com/emails";

/** Telegram counts this many characters at most. */
const TELEGRAM_LIMIT = 4096;
const DISCORD_TITLE_LIMIT = 256;
const DISCORD_LIMIT = 4096;
const SLACK_BLOCKS = 50;
const SLACK_TEXT_LIMIT = 3000;
/** ntfy turns a longer message, counted in bytes, into a file. */
const NTFY_LIMIT = 4000;

export interface NotificationChannelMessage extends NotificationChannelContent {
  type: "test" | NotificationRuleType;
  /** Stays the same when a message is sent again. */
  id: string;
  /** Shared by all deliveries of one event. */
  eventId?: string;
  sentAt: string;
  severity?: NotificationSeverity;
}

async function signature(secret: string, value: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return Array.from(new Uint8Array(signed), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function sendWebhook(
  settings: { url: string; signingSecret?: string },
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  const body = JSON.stringify({ version: 1, ...message });
  const timestamp = String(Math.floor(Date.parse(message.sentAt) / 1000));
  const signed = settings.signingSecret
    ? await signature(settings.signingSecret, `${timestamp}.${body}`)
    : "";
  const { body: _, ...result } = await postNotification(
    settings.url,
    {
      "content-type": "application/json",
      "user-agent": "InsightFlare-Notifications",
      "x-insightflare-delivery": message.id,
      "x-insightflare-timestamp": timestamp,
      ...(signed ? { "x-insightflare-signature": `sha256=${signed}` } : {}),
    },
    body,
  );
  return result;
}

async function sendTelegram(
  settings: { botToken: string; chatId: string; topicId?: string },
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  const { body, ...result } = await postNotification(
    `https://api.telegram.org/bot${settings.botToken}/sendMessage`,
    { "content-type": "application/json" },
    // No parse_mode: the text is shown as it is and needs no escaping.
    JSON.stringify({
      chat_id: settings.chatId,
      ...(settings.topicId
        ? { message_thread_id: Number(settings.topicId) }
        : {}),
      // A name from a site must not call anyone in the chat.
      text: fitNotificationText(
        [message.title, ...channelContentBlocks(message)].map((block) =>
          block.replace(/@(?=\w)/g, "@\u2060"),
        ),
        TELEGRAM_LIMIT,
      ),
      link_preview_options: { is_disabled: true },
    }),
  );
  const answer = safeParseRecord(body);
  const retryAfter = Number(
    safeParseRecord(answer.parameters).retry_after ?? 0,
  );
  if (retryAfter > 0) result.retryAfterSeconds = retryAfter;
  if (result.outcome === "accepted" && answer.ok !== true) {
    result.outcome = "unknown";
  }
  return result;
}

async function sendDiscord(
  settings: { url: string },
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  const url = new URL(settings.url);
  // Without this a message that is not saved is answered as a success.
  url.searchParams.set("wait", "true");
  const { body: _, ...result } = await postNotification(
    url.toString(),
    { "content-type": "application/json" },
    JSON.stringify({
      embeds: [
        {
          title: fitNotificationText(
            [discordText(message.title)],
            DISCORD_TITLE_LIMIT,
          ),
          description: fitNotificationText(
            channelContentBlocks(message).map(discordText),
            DISCORD_LIMIT,
          ),
        },
      ],
      allowed_mentions: { parse: [] },
    }),
  );
  return result;
}

async function sendSlack(
  settings: { url: string },
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  const blocks = [message.title, ...channelContentBlocks(message)].filter(
    Boolean,
  );
  if (blocks.length > SLACK_BLOCKS)
    blocks.splice(SLACK_BLOCKS - 1, Infinity, "…");
  const { body: _, ...result } = await postNotification(
    settings.url,
    { "content-type": "application/json" },
    JSON.stringify({
      // Shown in the notification of the device, where markup still counts.
      text: message.title
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;"),
      // Plain text mentions nobody and needs no escaping.
      blocks: blocks.map((block) => ({
        type: "section",
        text: {
          type: "plain_text",
          text: fitNotificationText([block], SLACK_TEXT_LIMIT),
          emoji: false,
        },
      })),
    }),
  );
  return result;
}

async function sendNtfy(
  settings: { server: string; topic: string; token?: string },
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  const encoder = new TextEncoder();
  const bytes = (value: string) => encoder.encode(value).length;
  const { body: _, ...result } = await postNotification(
    settings.server,
    {
      "content-type": "application/json",
      ...(settings.token ? { authorization: `Bearer ${settings.token}` } : {}),
    },
    JSON.stringify({
      topic: settings.topic,
      title: fitNotificationText([message.title], 250, bytes),
      message: fitNotificationText(
        channelContentBlocks(message),
        NTFY_LIMIT,
        bytes,
      ),
    }),
  );
  return result;
}

/** One request through the email settings of the instance. */
async function sendEmail(
  env: Env,
  settings: { to: string },
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  let saved: Record<string, unknown> | null;
  try {
    saved = await readConfig(env, SYSTEM_NOTIFICATION_EMAIL_CONFIG_KEY);
  } catch {
    // Nothing has left yet.
    return { outcome: "retryable" };
  }
  const config = normalizeNotificationEmailConfig(saved);
  const url =
    env.INSIGHTFLARE_E2E === "1"
      ? env.INSIGHTFLARE_E2E_RESEND_API_URL
      : RESEND_URL;
  if (
    !url ||
    !config.enabled ||
    config.provider !== "resend" ||
    !config.fromEmail ||
    !config.resend.configured
  ) {
    return { outcome: "permanent" };
  }
  let apiKey: string;
  try {
    apiKey = await decryptNotificationSecret(
      env,
      config.resend.apiKeyEncrypted,
    );
  } catch {
    return { outcome: "permanent" };
  }
  const { body: _, ...result } = await postNotification(
    url,
    {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      // A new key for each test, the same one for each try of a delivery.
      "idempotency-key": message.id,
    },
    JSON.stringify({
      from: buildResendFromAddress(config),
      to: [settings.to],
      subject: message.title,
      text: channelContentBlocks(message).join("\n\n"),
      ...(config.replyTo ? { reply_to: config.replyTo } : {}),
    }),
  );
  return result;
}

export async function sendToNotificationChannel(
  env: Env,
  config: NotificationChannelConfig,
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  switch (config.provider) {
    case "webhook":
      return sendWebhook(config.settings, message);
    case "telegram":
      return sendTelegram(config.settings, message);
    case "email":
      return sendEmail(env, config.settings, message);
    case "discord":
      return sendDiscord(config.settings, message);
    case "slack":
      return sendSlack(config.settings, message);
    case "ntfy":
      return sendNtfy(config.settings, message);
    case "bark":
      return sendBark(config.settings, message);
    case "serverchan":
      return sendServerChan(config.settings, message);
    case "feishu":
    case "lark":
      return sendFeishu(config.provider, config.settings, message);
    case "wecom":
      return sendWecom(config.settings, message);
    case "teams":
      return sendTeams(config.settings, message);
    case "gotify":
      return sendGotify(config.settings, message);
    case "apprise":
      return sendApprise(config.settings, message);
  }
}
