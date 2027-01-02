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
});
