import { createHmac } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Env } from "@/lib/edge/types";
import type { NotificationChannelConfig } from "@/lib/notifications/channel-config";
import { sendToNotificationChannel } from "@/lib/notifications/edge/channel-senders";

const env = {} as Env;
const message = {
  type: "test",
  id: "d1",
  sentAt: "2027-01-02T00:00:00.000Z",
  title: "Title <at id=all></at>",
  text: "a\nb <@all> @here [site](https://evil.example)",
} as const;
const encoder = new TextEncoder();
const size = (value: string) => encoder.encode(value).length;

const server = "https://push.example.com/base";
const configs = {
  bark: { provider: "bark", settings: { server, deviceKey: "device" } },
  turbo: { provider: "serverchan", settings: { sendKey: "SCT123456789" } },
  third: { provider: "serverchan", settings: { sendKey: "sctp42tabcdefgh" } },
  max: {
    provider: "serverchan",
    settings: { sendKey: `scx-7-${"a".repeat(24)}` },
  },
  feishu: {
    provider: "feishu",
    settings: {
      url: "https://open.feishu.cn/open-apis/bot/v2/hook/h",
      signingSecret: "s",
    },
  },
  lark: {
    provider: "lark",
    settings: { url: "https://open.larksuite.com/open-apis/bot/v2/hook/h" },
  },
  wecom: {
    provider: "wecom",
    settings: { url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k" },
  },
  teams: {
    provider: "teams",
    settings: { url: "https://a.logic.azure.com/workflows/w?sig=s" },
  },
  gotify: { provider: "gotify", settings: { server, token: "app" } },
  apprise: {
    provider: "apprise",
    settings: { server, key: "team", tag: "ops" },
  },
} as const satisfies Record<string, NotificationChannelConfig>;

function answer(response: () => Response) {
  const fetched = vi.fn(async (_url: string, _init: RequestInit) => response());
  vi.stubGlobal("fetch", fetched);
  return fetched;
}

async function send(
  name: keyof typeof configs,
  response: () => Response,
  sent: Parameters<typeof sendToNotificationChannel>[2] = message,
) {
  const fetched = answer(response);
  const result = await sendToNotificationChannel(env, configs[name], sent);
  const [url, init] = fetched.mock.calls[0]!;
  expect(init).toMatchObject({ method: "POST", redirect: "manual" });
  return {
    url,
    result,
    headers: init.headers as Record<string, string>,
    body: JSON.parse(init.body as string),
    raw: init.body as string,
  };
}

const ok = () => Response.json({});

afterEach(() => vi.unstubAllGlobals());

describe("push notification senders", () => {
  it("pushes to Bark", async () => {
    const { url, body, result } = await send("bark", () =>
      Response.json({ code: 200, message: "success" }),
    );
    expect(url).toBe(`${server}/push`);
    expect(body).toEqual({
      device_key: "device",
      title: message.title,
      body: message.text,
      group: "InsightFlare",
    });
    expect(result.outcome).toBe("accepted");
  });

  it("picks the service of Server酱 from the SendKey", async () => {
    const success = () => Response.json({ code: 0 });
    const turbo = await send("turbo", success);
    expect(turbo.url).toBe("https://sctapi.ftqq.com/SCT123456789.send");
    expect(turbo.body.title.length).toBeLessThanOrEqual(32);
    expect(turbo.body.desp).toBe(
      "a\n\nb \\<@all\\> @here \\[site\\](https://evil.example)",
    );
    expect(turbo.result.outcome).toBe("accepted");

    const third = await send("third", success);
    expect(third.url).toBe(
      "https://42.push.ft07.com/send/sctp42tabcdefgh.send",
    );

    const max = await send("max", () => Response.json({ message_id: "m" }));
    expect(max.url).toBe("https://7.max.ft07.com/v1/send");
    expect(max.headers.authorization).toBe(
      `Bearer ${configs.max.settings.sendKey}`,
    );
    expect(max.raw).not.toContain(configs.max.settings.sendKey);
    expect(max.result.outcome).toBe("accepted");
  });

  it("signs for Feishu and calls nobody", async () => {
    const { body, result } = await send("feishu", () =>
      Response.json({ code: 0, msg: "success" }),
    );
    expect(body.timestamp).toBe("1798848000");
    expect(body.sign).toBe(
      createHmac("sha256", "1798848000\ns").digest("base64"),
    );
    const post = body.content.post.zh_cn;
    expect(post.title).toBe("Title <⁠at id=all><⁠/at>");
    expect(post.content[0][0].text).not.toContain("<@");
    expect(result.outcome).toBe("accepted");

    const lark = await send("lark", () => Response.json({ code: 0 }));
    expect(lark.body).not.toHaveProperty("sign");
    expect(lark.body.content.post).toHaveProperty("en_us");
  });

  it("sends WeCom plain text", async () => {
    const { url, body } = await send("wecom", () =>
      Response.json({ errcode: 0 }),
    );
    expect(url).toBe(configs.wecom.settings.url);
    expect(body.msgtype).toBe("text");
    expect(body.text.content).not.toContain("<@");
  });

  it("sends Teams a card of text runs", async () => {
    const { body, result } = await send(
      "teams",
      () => new Response(null, { status: 202 }),
    );
    const card = body.attachments[0].content;
    expect(card.type).toBe("AdaptiveCard");
    expect(card.body).toEqual([
      {
        type: "RichTextBlock",
        inlines: [{ type: "TextRun", text: message.title, weight: "bolder" }],
      },
      {
        type: "RichTextBlock",
        inlines: [{ type: "TextRun", text: message.text }],
      },
    ]);
    expect(result.outcome).toBe("accepted");
  });

  it("sends to Gotify and Apprise with their own credentials", async () => {
    const gotify = await send("gotify", () => Response.json({ id: 1 }));
    expect(gotify.url).toBe(`${server}/message`);
    expect(gotify.headers["x-gotify-key"]).toBe("app");
    expect(gotify.result.outcome).toBe("accepted");

    const apprise = await send("apprise", ok);
    expect(apprise.url).toBe(`${server}/notify/team`);
    expect(apprise.body).toMatchObject({ format: "text", tag: "ops" });
    expect(apprise.body.body).not.toMatch(/<@|@here|@all|\]\(/);
    expect(apprise.result.outcome).toBe("accepted");

    const nothing = await send(
      "apprise",
      () => new Response(null, { status: 204 }),
    );
    expect(nothing.result.outcome).toBe("permanent");
  });

  it("reads failures out of successful answers", async () => {
    for (const [name, response, outcome] of [
      ["bark", { code: 400 }, "permanent"],
      ["turbo", { code: 40001 }, "permanent"],
      ["feishu", { code: 19001 }, "permanent"],
      ["feishu", { code: 11232 }, "retryable"],
      ["wecom", { errcode: 93000 }, "permanent"],
      ["wecom", { errcode: 45009 }, "retryable"],
      ["max", { code: "invalid_key" }, "unknown"],
      ["lark", {}, "unknown"],
    ] as const) {
      const { result } = await send(name, () => Response.json(response));
      expect([name, result.outcome]).toEqual([name, outcome]);
    }
    const limited = await send("turbo", () =>
      Response.json({ code: 40001 }, { status: 429 }),
    );
    expect(limited.result.outcome).toBe("retryable");
    const refused = await send("max", () =>
      Response.json({ code: "invalid_key" }, { status: 401 }),
    );
    expect(refused.result.outcome).toBe("permanent");
  });

  it("stays within the limits of each platform", async () => {
    const long = {
      ...message,
      title: "名".repeat(2000),
      text: "长".repeat(40_000),
    };
    const sizes = {
      bark: 4096,
      turbo: 32_768,
      feishu: 20_000,
      gotify: 33_000,
      wecom: 2200,
      teams: 28_000,
      apprise: 33_000,
    } as const;
    for (const [name, limit] of Object.entries(sizes)) {
      const { raw } = await send(name as keyof typeof sizes, ok, long);
      expect([name, size(raw) <= limit]).toEqual([name, true]);
    }

    // Breaking up markup adds bytes, which count too.
    const angles = { ...message, text: "<".repeat(20_000) };
    const { raw } = await send("feishu", ok, angles);
    expect(size(raw)).toBeLessThanOrEqual(20_000);
  });
});
