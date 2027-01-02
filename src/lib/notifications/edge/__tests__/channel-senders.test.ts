import { createHmac } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Env } from "@/lib/edge/types";
import { sendToNotificationChannel } from "@/lib/notifications/edge/channel-senders";

// Only email reads anything from it.
const env = {} as Env;
const message = {
  type: "test",
  id: "d1",
  sentAt: "2027-01-02T00:00:00.000Z",
  title: "Title",
  text: "<b>@all</b>",
} as const;
const webhook = {
  provider: "webhook",
  settings: { url: "https://hooks.example.com/in", signingSecret: "s" },
} as const;
const telegram = {
  provider: "telegram",
  settings: { botToken: "1:token", chatId: "-100", topicId: "7" },
} as const;

function answer(response: Response | Error) {
  const fetched = vi.fn(async (_url: string, _init: RequestInit) => {
    if (response instanceof Error) throw response;
    return response;
  });
  vi.stubGlobal("fetch", fetched);
  return fetched;
}

afterEach(() => vi.unstubAllGlobals());

describe("notification channel senders", () => {
  it("signs a webhook and follows no redirect", async () => {
    const fetched = answer(new Response(null, { status: 204 }));
    await expect(
      sendToNotificationChannel(env, webhook, message),
    ).resolves.toEqual({
      outcome: "accepted",
      status: 204,
    });
    const [url, init] = fetched.mock.calls[0]!;
    expect(url).toBe("https://hooks.example.com/in");
    expect(init).toMatchObject({ method: "POST", redirect: "manual" });
    expect(JSON.parse(init.body as string)).toEqual({
      version: 1,
      ...message,
    });
    const headers = init.headers as Record<string, string>;
    expect(headers["x-insightflare-signature"]).toBe(
      `sha256=${createHmac("sha256", "s")
        .update(`${headers["x-insightflare-timestamp"]}.${init.body}`)
        .digest("hex")}`,
    );
  });

  it("sends Telegram plain text to the topic", async () => {
    const fetched = answer(Response.json({ ok: true }));
    await expect(
      sendToNotificationChannel(env, telegram, message),
    ).resolves.toMatchObject({ outcome: "accepted" });
    const [url, init] = fetched.mock.calls[0]!;
    expect(url).toBe("https://api.telegram.org/bot1:token/sendMessage");
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({
      chat_id: "-100",
      message_thread_id: 7,
      text: "Title\n\n<b>@⁠all</b>",
    });
    expect(body).not.toHaveProperty("parse_mode");
  });

  it("tells failures apart without repeating the answer", async () => {
    for (const [response, outcome] of [
      [new Response("secret", { status: 302 }), "permanent"],
      [new Response("secret", { status: 404 }), "permanent"],
      [new Response("secret", { status: 503 }), "retryable"],
      [new Error("https://hooks.example.com/in"), "unknown"],
    ] as const) {
      answer(response);
      const result = await sendToNotificationChannel(env, webhook, message);
      expect(result.outcome).toBe(outcome);
      expect(JSON.stringify(result)).not.toMatch(/secret|hooks/);
    }
    answer(
      Response.json(
        { ok: false, parameters: { retry_after: 30 } },
        { status: 429 },
      ),
    );
    await expect(
      sendToNotificationChannel(env, telegram, message),
    ).resolves.toEqual({
      outcome: "retryable",
      status: 429,
      retryAfterSeconds: 30,
    });
  });

  const sent = (fetched: ReturnType<typeof answer>) => {
    const [url, init] = fetched.mock.calls[0]!;
    return {
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string),
    };
  };
  const hostile = {
    ...message,
    title: "[x](https://evil.test) <!channel> & co",
    text: "@everyone *bold*",
  };

  it("sends Discord an embed that mentions and hides nothing", async () => {
    const fetched = answer(Response.json({ id: "1" }));
    await sendToNotificationChannel(
      env,
      {
        provider: "discord",
        settings: {
          url: "https://discord.com/api/webhooks/1/token?thread_id=2",
        },
      },
      hostile,
    );
    const { url, body } = sent(fetched);
    expect(url).toBe(
      "https://discord.com/api/webhooks/1/token?thread_id=2&wait=true",
    );
    expect(body).toEqual({
      embeds: [
        {
          title: "\\[x\\](https://evil.test) \\<!channel\\> & co",
          description: "@everyone \\*bold\\*",
        },
      ],
      allowed_mentions: { parse: [] },
    });
  });

  it("sends Slack plain text", async () => {
    const fetched = answer(new Response("ok"));
    await sendToNotificationChannel(
      env,
      {
        provider: "slack",
        settings: { url: "https://hooks.slack.com/services/T/B/x" },
      },
      { ...hostile, text: "a".repeat(5000) },
    );
    const { body } = sent(fetched);
    expect(body.text).toBe("[x](https://evil.test) &lt;!channel&gt; &amp; co");
    expect(body.blocks[0]).toEqual({
      type: "section",
      text: { type: "plain_text", text: hostile.title, emoji: false },
    });
    expect(body.blocks[1].text.text).toHaveLength(3000);
  });

  it("keeps an ntfy message within its bytes", async () => {
    const fetched = answer(Response.json({ id: "1" }));
    await sendToNotificationChannel(
      env,
      {
        provider: "ntfy",
        settings: {
          server: "https://ntfy.example.com/",
          topic: "alerts",
          token: "tk_1",
        },
      },
      { ...message, text: "访".repeat(3000) },
    );
    const { url, headers, body } = sent(fetched);
    expect(url).toBe("https://ntfy.example.com/");
    expect(headers.authorization).toBe("Bearer tk_1");
    expect(body).toMatchObject({ topic: "alerts", title: "Title" });
    const size = new TextEncoder().encode(body.message).length;
    expect(size).toBeLessThanOrEqual(4000);
    expect(size).toBeGreaterThan(3990);
  });
});
