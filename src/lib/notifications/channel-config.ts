import { isValidEmail } from "./email-config";

export const NOTIFICATION_CHANNEL_PROVIDERS = [
  "webhook",
  "telegram",
  "email",
  "discord",
  "slack",
  "ntfy",
] as const;

export type NotificationChannelProvider =
  (typeof NOTIFICATION_CHANNEL_PROVIDERS)[number];

export interface WebhookChannelConfig {
  url: string;
  signingSecret?: string;
}

export interface TelegramChannelConfig {
  botToken: string;
  chatId: string;
  topicId?: string;
}

export interface EmailChannelConfig {
  to: string;
}

/** An incoming webhook of Discord or Slack; its address is the credential. */
export interface ChatWebhookChannelConfig {
  url: string;
}

export interface NtfyChannelConfig {
  server: string;
  topic: string;
  token?: string;
}

export type NotificationChannelConfig =
  | { provider: "webhook"; settings: WebhookChannelConfig }
  | { provider: "telegram"; settings: TelegramChannelConfig }
  | { provider: "email"; settings: EmailChannelConfig }
  | { provider: "discord"; settings: ChatWebhookChannelConfig }
  | { provider: "slack"; settings: ChatWebhookChannelConfig }
  | { provider: "ntfy"; settings: NtfyChannelConfig };

export function isNotificationChannelProvider(
  value: unknown,
): value is NotificationChannelProvider {
  return (NOTIFICATION_CHANNEL_PROVIDERS as readonly unknown[]).includes(value);
}

function invalid(field: string): Error {
  return new Error(`Invalid notification channel config.${field}`);
}

/** A field that is left out keeps its value; null or "" removes it. */
function merged(
  input: Record<string, unknown>,
  current: object | undefined,
  field: string,
): string {
  const value = Object.prototype.hasOwnProperty.call(input, field)
    ? input[field]
    : (current as Record<string, unknown> | undefined)?.[field];
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw invalid(field);
  return value.trim();
}

// Deployed Workers cannot reach private addresses, whatever a name resolves to.
// This refuses what is evidently not meant to be a receiver.
function webhookUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid("url");
  }
  const host = url.hostname.replace(/\.$/, "");
  if (
    value.length > 2048 ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    // Lower ports belong to other services than a web receiver.
    (url.port && Number(url.port) < 1024) ||
    !host.includes(".") ||
    host.startsWith("[") ||
    /^[\d.]+$/.test(host) ||
    /(^|\.)(localhost|local|internal|home\.arpa)$/.test(host)
  ) {
    throw invalid("url");
  }
  url.hash = "";
  return url.toString();
}

const CHAT_WEBHOOKS = {
  discord: {
    hosts: ["discord.com", "discordapp.com"],
    path: /^\/api\/webhooks\/\d{1,20}\/[\w-]{1,200}$/,
  },
  slack: {
    hosts: ["hooks.slack.com", "hooks.slack-gov.com"],
    path: /^\/services\/\w+\/\w+\/\w+$/,
  },
};

function chatWebhookUrl(provider: "discord" | "slack", value: string): string {
  const url = new URL(webhookUrl(value));
  const { hosts, path } = CHAT_WEBHOOKS[provider];
  if (!hosts.includes(url.hostname) || url.port || !path.test(url.pathname)) {
    throw invalid("url");
  }
  // Only the thread of a Discord channel may be chosen beside the address.
  const thread = url.searchParams.get("thread_id") ?? "";
  url.search =
    provider === "discord" && /^\d{1,20}$/.test(thread)
      ? `?thread_id=${thread}`
      : "";
  return url.toString();
}

function ntfyConfig(
  input: Record<string, unknown>,
  current?: NtfyChannelConfig,
): NtfyChannelConfig {
  let url: URL;
  try {
    url = new URL(
      webhookUrl(merged(input, current, "server") || "https://ntfy.sh"),
    );
  } catch {
    throw invalid("server");
  }
  // JSON is only read at the root; at a topic it would be the message itself.
  if (url.pathname !== "/") throw invalid("server");
  url.search = "";
  const server = url.toString();
  const topic = merged(input, current, "topic");
  if (!/^[\w-]{1,64}$/.test(topic)) throw invalid("topic");
  // A saved token is not handed to another server.
  const token = merged(
    input,
    current?.server === server ? current : undefined,
    "token",
  );
  if (token && !/^[!-~]{1,256}$/.test(token)) throw invalid("token");
  return { server, topic, ...(token ? { token } : {}) };
}

export function parseNotificationChannelConfig(
  provider: NotificationChannelProvider,
  input: Record<string, unknown>,
  current?: NotificationChannelConfig["settings"],
): NotificationChannelConfig {
  if (provider === "webhook") {
    const url = webhookUrl(merged(input, current, "url"));
    const signingSecret = merged(input, current, "signingSecret");
    if (signingSecret.length > 256) throw invalid("signingSecret");
    return {
      provider,
      settings: { url, ...(signingSecret ? { signingSecret } : {}) },
    };
  }
  if (provider === "email") {
    const to = merged(input, current, "to");
    // One address, and nothing that a mail server could read as more of them.
    if (!isValidEmail(to) || /[,;<>"]/.test(to)) throw invalid("to");
    return { provider, settings: { to } };
  }
  if (provider === "discord" || provider === "slack") {
    const url = chatWebhookUrl(provider, merged(input, current, "url"));
    return { provider, settings: { url } };
  }
  if (provider === "ntfy") {
    const settings = ntfyConfig(
      input,
      current as NtfyChannelConfig | undefined,
    );
    return { provider, settings };
  }
  const botToken = merged(input, current, "botToken");
  if (!/^\d{1,20}:[\w-]{30,100}$/.test(botToken)) throw invalid("botToken");
  const chatId = merged(input, current, "chatId");
  if (!/^(-?\d{1,20}|@\w{5,32})$/.test(chatId)) throw invalid("chatId");
  const topicId = merged(input, current, "topicId");
  if (topicId && !/^[1-9]\d{0,19}$/.test(topicId)) throw invalid("topicId");
  return {
    provider,
    settings: { botToken, chatId, ...(topicId ? { topicId } : {}) },
  };
}

/** Where messages end up; a renewed credential for the same place is equal. */
export function notificationChannelTarget(
  config: NotificationChannelConfig,
): string {
  if (config.provider === "webhook") return config.settings.url;
  if (config.provider === "email") return config.settings.to.toLowerCase();
  if (config.provider === "slack") return config.settings.url;
  if (config.provider === "discord") {
    // The token of a webhook can be renewed; its number stays.
    const { pathname, search } = new URL(config.settings.url);
    return `${pathname.split("/")[3]}${search}`;
  }
  if (config.provider === "ntfy") {
    return `${config.settings.server}#${config.settings.topic}`;
  }
  const { botToken, chatId, topicId } = config.settings;
  return [botToken.split(":")[0], chatId, topicId ?? ""].join(":");
}

/** What may be shown of a saved target. */
export function notificationChannelHint(
  config: NotificationChannelConfig,
): string {
  if (
    config.provider === "webhook" ||
    config.provider === "discord" ||
    config.provider === "slack"
  ) {
    return `https://${new URL(config.settings.url).host}/…`;
  }
  // Whoever knows a topic can read it.
  if (config.provider === "ntfy") {
    return `https://${new URL(config.settings.server).host}/…`;
  }
  if (config.provider === "email") {
    const [local = "", domain = ""] = config.settings.to.split("@");
    return `${local.length > 2 ? local.slice(0, 2) : ""}***@${domain}`;
  }
  const { botToken, chatId } = config.settings;
  return `bot ${botToken.split(":")[0]} → …${chatId.slice(-4)}`;
}
