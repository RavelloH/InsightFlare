import type {
  AppriseChannelConfig,
  BarkChannelConfig,
  ChatWebhookChannelConfig,
  FeishuChannelConfig,
  GotifyChannelConfig,
  ServerChanChannelConfig,
} from "@/lib/notifications/channel-config";
import {
  channelContentBlocks,
  fitNotificationText,
} from "@/lib/notifications/channel-content";
import { safeParseRecord } from "@/lib/notifications/json";
import { escapeMarkdown } from "@/lib/notifications/markdown";

import type { NotificationChannelMessage } from "./channel-senders";
import {
  type NotificationSendOutcome,
  type NotificationSendResult,
  postNotification,
} from "./outbound";

const encoder = new TextEncoder();
const bytes = (value: string) => encoder.encode(value).length;

/** Keeps a name from a site from being read as markup or as a mention. */
const inert = (value: string) => value.replaceAll("<", "<\u2060");

type Verdict = (
  answer: Record<string, unknown>,
) => NotificationSendOutcome | undefined;

/**
 * Some platforms report a failure inside a successful answer. An answer that
 * says neither leaves it unknown whether the message arrived.
 */
async function post(
  url: string,
  body: Record<string, unknown>,
  verdict?: Verdict,
  headers: Record<string, string> = {},
): Promise<NotificationSendResult> {
  const { body: answer, ...result } = await postNotification(
    url,
    { "content-type": "application/json", ...headers },
    JSON.stringify(body),
  );
  if (!verdict || result.status === undefined) return result;
  const said = verdict(safeParseRecord(answer));
  if (result.outcome === "accepted") result.outcome = said ?? "unknown";
  else if (said === "retryable") result.outcome = "retryable";
  return result;
}

/** A business code, where one number means success and some mean "later". */
const byCode =
  (field: string, success: number, later: number[] = []): Verdict =>
  (answer) => {
    const code = answer[field];
    if (typeof code !== "number") return undefined;
    if (code === success) return "accepted";
    return later.includes(code) ? "retryable" : "permanent";
  };

export function sendBark(
  settings: BarkChannelConfig,
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  return post(
    `${settings.server}/push`,
    // Apple takes 4096 bytes for the whole notification.
    {
      device_key: settings.deviceKey,
      title: fitNotificationText([message.title], 200, bytes),
      body: fitNotificationText(channelContentBlocks(message), 3000, bytes),
      group: "InsightFlare",
    },
    byCode("code", 200),
  );
}

export function sendServerChan(
  { sendKey }: ServerChanChannelConfig,
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  // A single line break does not end a line of Markdown.
  const desp = fitNotificationText(
    channelContentBlocks(message).map((block) =>
      escapeMarkdown(block).replace(/\n+/g, "\n\n"),
    ),
    30_000,
    bytes,
  );
  const title = message.title.replace(/\s+/g, " ");
  const max = /^scx-(\d+)-/.exec(sendKey);
  if (max) {
    return post(
      `https://${max[1]}.max.ft07.com/v1/send`,
      { title: fitNotificationText([title], 100), desp },
      (answer) => (answer.message_id || answer.pushid ? "accepted" : undefined),
      { authorization: `Bearer ${sendKey}` },
    );
  }
  const third = /^sctp(\d+)t/.exec(sendKey);
  return post(
    third
      ? `https://${third[1]}.push.ft07.com/send/${sendKey}.send`
      : `https://sctapi.ftqq.com/${sendKey}.send`,
    { title: fitNotificationText([title], 32), desp },
    byCode("code", 0),
  );
}

async function feishuSignature(
  secret: string,
  timestamp: string,
): Promise<string> {
  // The platform takes both as the key and signs nothing.
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(`${timestamp}\n${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = await crypto.subtle.sign("HMAC", key, new Uint8Array());
  return btoa(String.fromCharCode(...new Uint8Array(signed)));
}

export async function sendFeishu(
  provider: "feishu" | "lark",
  settings: FeishuChannelConfig,
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  const timestamp = String(Math.floor(Date.parse(message.sentAt) / 1000));
  return post(
    settings.url,
    {
      ...(settings.signingSecret
        ? {
            timestamp,
            sign: await feishuSignature(settings.signingSecret, timestamp),
          }
        : {}),
      msg_type: "post",
      content: {
        post: {
          [provider === "feishu" ? "zh_cn" : "en_us"]: {
            title: fitNotificationText([inert(message.title)], 500, bytes),
            // The whole request may take 20 KB.
            content: [
              [
                {
                  tag: "text",
                  text: fitNotificationText(
                    channelContentBlocks(message).map(inert),
                    15_000,
                    bytes,
                  ),
                },
              ],
            ],
          },
        },
      },
    },
    byCode("code", 0, [11232]),
  );
}

export function sendWecom(
  settings: ChatWebhookChannelConfig,
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  return post(
    settings.url,
    {
      msgtype: "text",
      text: {
        content: fitNotificationText(
          [message.title, ...channelContentBlocks(message)].map(inert),
          2048,
          bytes,
        ),
      },
    },
    byCode("errcode", 0, [45009]),
  );
}

export function sendTeams(
  settings: ChatWebhookChannelConfig,
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  // A message may take 28 KB, card and all.
  const text = fitNotificationText(
    channelContentBlocks(message),
    18_000,
    bytes,
  );
  // Text runs are shown as they are: no Markdown, links or mentions.
  const block = (value: string, weight?: "bolder") => ({
    type: "RichTextBlock",
    inlines: [{ type: "TextRun", text: value, ...(weight ? { weight } : {}) }],
  });
  return post(settings.url, {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.2",
          body: [
            block(fitNotificationText([message.title], 500), "bolder"),
            ...text.split("\n\n").map((part) => block(part)),
          ],
        },
      },
    ],
  });
}

export function sendGotify(
  settings: GotifyChannelConfig,
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  return post(
    `${settings.server}/message`,
    {
      title: fitNotificationText([message.title], 250),
      message: fitNotificationText(
        channelContentBlocks(message),
        16_000,
        bytes,
      ),
      priority: 5,
    },
    undefined,
    { "x-gotify-key": settings.token },
  );
}

export async function sendApprise(
  settings: AppriseChannelConfig,
  message: NotificationChannelMessage,
): Promise<NotificationSendResult> {
  // Where the gateway sends it is not known, so mentions and links that hide
  // their address are broken up here.
  const quiet = (value: string) =>
    inert(value)
      .replace(/@(?=\S)/g, "@\u2060")
      .replaceAll("](", "]\u2060(");
  const result = await post(
    `${settings.server}/notify/${encodeURIComponent(settings.key)}`,
    {
      title: fitNotificationText([quiet(message.title)], 200),
      body: fitNotificationText(
        channelContentBlocks(message).map(quiet),
        16_000,
        bytes,
      ),
      format: "text",
      type: "info",
      ...(settings.tag ? { tag: settings.tag } : {}),
    },
    undefined,
    { accept: "application/json" },
  );
  // Nothing is saved under the key, so nothing was sent.
  if (result.status === 204) result.outcome = "permanent";
  return result;
}
