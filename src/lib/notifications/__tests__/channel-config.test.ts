import { describe, expect, it } from "vitest";

import {
  notificationChannelHint,
  notificationChannelTarget,
  parseNotificationChannelConfig,
} from "@/lib/notifications/channel-config";

describe("notification channel config", () => {
  it("takes only the webhooks of Discord and Slack", () => {
    for (const [provider, url] of [
      ["discord", "https://example.com/api/webhooks/1/token"],
      ["discord", "https://discord.com/api/channels/1/messages"],
      ["discord", "https://discord.com:8443/api/webhooks/1/token"],
      ["slack", "https://hooks.slack.com.example.com/services/T/B/x"],
      ["slack", "https://slack.com/api/chat.postMessage"],
    ] as const) {
      expect(() => parseNotificationChannelConfig(provider, { url })).toThrow(
        "config.url",
      );
    }
    const discord = parseNotificationChannelConfig("discord", {
      url: "https://discord.com/api/webhooks/12345/secret?wait=false",
    });
    expect(discord.settings).toEqual({
      url: "https://discord.com/api/webhooks/12345/secret",
    });
    expect(notificationChannelTarget(discord)).toBe("12345");
    expect(notificationChannelHint(discord)).toBe("https://discord.com/…");
  });

  it("keeps the token of ntfy with its server", () => {
    const saved = parseNotificationChannelConfig("ntfy", {
      topic: "alerts",
      token: "tk_1",
    });
    expect(saved.settings).toEqual({
      server: "https://ntfy.sh/",
      topic: "alerts",
      token: "tk_1",
    });
    expect(notificationChannelHint(saved)).not.toContain("alerts");

    expect(
      parseNotificationChannelConfig("ntfy", { topic: "b" }, saved.settings)
        .settings,
    ).toMatchObject({ token: "tk_1" });
    expect(
      parseNotificationChannelConfig(
        "ntfy",
        { server: "https://other.example.com" },
        saved.settings,
      ).settings,
    ).toEqual({ server: "https://other.example.com/", topic: "alerts" });

    for (const input of [
      { topic: "a/b" },
      { topic: "a", server: "https://10.0.0.1" },
      { topic: "a", token: "one\r\ntwo" },
    ]) {
      expect(() => parseNotificationChannelConfig("ntfy", input)).toThrow(
        "config.",
      );
    }
    // A topic link pasted as the server would get the JSON as its message.
    expect(() =>
      parseNotificationChannelConfig("ntfy", {
        topic: "a",
        server: "https://ntfy.sh/a",
      }),
    ).toThrow("config.server");
  });

  it("takes only the official addresses of fixed platforms", () => {
    for (const [provider, url] of [
      ["feishu", "https://open.larksuite.com/open-apis/bot/v2/hook/h"],
      ["lark", "https://example.com/open-apis/bot/v2/hook/h"],
      ["wecom", "https://qyapi.weixin.qq.com/cgi-bin/webhook/send"],
      ["wecom", "https://qyapi.weixin.qq.com/cgi-bin/gettoken?key=k"],
      ["teams", "https://outlook.office.com/webhook/x?sig=s"],
      ["teams", "https://a.logic.azure.com.example.com/x?sig=s"],
      ["teams", "https://a.logic.azure.com/workflows/w"],
    ] as const) {
      expect(() => parseNotificationChannelConfig(provider, { url })).toThrow(
        "config.url",
      );
    }
    const wecom = parseNotificationChannelConfig("wecom", {
      url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc&debug=1",
    });
    expect(wecom.settings).toEqual({
      url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc",
    });
    expect(notificationChannelHint(wecom)).toBe(
      "https://qyapi.weixin.qq.com/…",
    );
    const teams = parseNotificationChannelConfig("teams", {
      url: "https://a.b.environment.api.powerplatform.com:443/w?sig=secret",
    });
    expect(notificationChannelTarget(teams)).toBe(
      "https://a.b.environment.api.powerplatform.com/w",
    );
    const lark = parseNotificationChannelConfig("lark", {
      url: "https://open.larksuite.com/open-apis/bot/v2/hook/h",
      signingSecret: "s",
    });
    expect(lark.settings).toMatchObject({ signingSecret: "s" });
    expect(notificationChannelTarget(lark)).not.toContain("=s");
  });

  it("keeps credentials with their servers", () => {
    for (const [provider, field] of [
      ["bark", "deviceKey"],
      ["gotify", "token"],
      ["apprise", "key"],
    ] as const) {
      const saved = parseNotificationChannelConfig(provider, {
        server: "https://push.example.com/base/?x=1",
        [field]: "secretvalue",
      });
      expect(saved.settings).toMatchObject({
        server: "https://push.example.com/base",
        [field]: "secretvalue",
      });
      expect(
        parseNotificationChannelConfig(provider, {}, saved.settings),
      ).toEqual(saved);
      expect(() =>
        parseNotificationChannelConfig(
          provider,
          { server: "https://other.example.com" },
          saved.settings,
        ),
      ).toThrow(`config.${field}`);
      expect(() =>
        parseNotificationChannelConfig(provider, {
          server: "https://127.0.0.1",
          [field]: "secretvalue",
        }),
      ).toThrow("config.server");
      expect(notificationChannelHint(saved)).not.toContain("secretvalue");
      expect(notificationChannelTarget(saved)).toContain("push.example.com");
    }
    expect(
      parseNotificationChannelConfig("bark", { deviceKey: "d" }).settings,
    ).toMatchObject({ server: "https://api.day.app" });
    expect(() =>
      parseNotificationChannelConfig("gotify", { token: "t" }),
    ).toThrow("config.server");
    expect(() =>
      parseNotificationChannelConfig("apprise", {
        server: "https://a.example.com",
        key: "k",
        tag: "a;b",
      }),
    ).toThrow("config.tag");
  });

  it("knows the keys of Server酱 and shows none of them", () => {
    for (const [sendKey, hint] of [
      ["SCT123456789", "Server酱 Turbo"],
      ["sctp42tabcdefgh", "Server酱³"],
      [`scx-7-${"a".repeat(24)}`, "Server酱 Max"],
    ] as const) {
      const config = parseNotificationChannelConfig("serverchan", { sendKey });
      expect(notificationChannelHint(config)).toBe(hint);
      expect(notificationChannelTarget(config)).toBe(sendKey);
    }
    for (const sendKey of [
      "abc",
      "SCT/../x",
      "scx-evil.com-a",
      "sctp1.evil.comtabcdefgh",
    ]) {
      expect(() =>
        parseNotificationChannelConfig("serverchan", { sendKey }),
      ).toThrow("config.sendKey");
    }
  });
});
