import { beforeEach, describe, expect, it, vi } from "vitest";

import { readEmailConfig } from "@/lib/notifications/edge/delivery";
import {
  emailMessageFor,
  readLastEmailDelivery,
  sendTestEmail,
} from "@/lib/notifications/edge/email-channel";
import { normalizeNotificationPreferences } from "@/lib/notifications/edge/preferences";
import { sendResendEmailWithRetry } from "@/lib/notifications/edge/resend-client";

vi.mock("@/lib/notifications/edge/delivery", () => ({
  readEmailConfig: vi.fn(),
}));
vi.mock("@/lib/notifications/edge/resend-client", () => ({
  buildResendFromAddress: () => "InsightFlare <from@example.test>",
  sendResendEmailWithRetry: vi.fn(),
}));
vi.mock("@/lib/edge/auth/secret-encryption", () => ({
  decryptNotificationSecret: vi.fn(async () => "re_secret"),
}));

describe("what a member is mailed", () => {
  const draft = {
    type: "test" as const,
    severity: "info" as const,
    requiresAttention: false,
    title: "Title",
    summary: "Summary",
    bodyText: "Body",
  };
  const message = { title: "Inbox", data: { batchId: "batch-1" } };
  const mail = (
    emailPreferences: Record<string, unknown>,
    rule: Record<string, unknown> = {},
  ) =>
    emailMessageFor({
      rule: { id: "rule-1", teamId: "team-1", siteId: "site-1", ...rule },
      evaluation: { status: "triggered" },
      message,
      user: { id: "user-1", preferredLocale: "en" },
      preferences: normalizeNotificationPreferences(emailPreferences),
      draft,
      overviewFor: async () => ({}),
    } as never);

  it("is the inbox message when nothing narrows it", async () => {
    await expect(mail({})).resolves.toBeUndefined();
    await expect(mail({ email: false })).resolves.toBeUndefined();
    await expect(mail({ emailLocale: "en" })).resolves.toBeUndefined();
  });

  it("is nothing for a team or site that was left out", async () => {
    await expect(
      mail({ emailScope: { teamIds: ["team-2"] } }),
    ).resolves.toBeNull();
    await expect(
      mail({ emailScope: { siteIds: ["site-2"] } }),
    ).resolves.toBeNull();
    // Numbers over several sites cannot be cut down to one of them.
    await expect(
      mail({ emailScope: { siteIds: ["site-1"] } }, { siteId: null }),
    ).resolves.toBeNull();
    await expect(
      mail({ emailScope: { teamIds: "unreadable" } }),
    ).resolves.toBeNull();
  });

  it("keeps a chosen site and follows the chosen language", async () => {
    await expect(
      mail({
        emailScope: { teamIds: ["team-1"], siteIds: ["site-1"] },
        emailLocale: "zh",
      }),
    ).resolves.toMatchObject({
      data: { ruleId: "rule-1", batchId: "batch-1", locale: "zh" },
    });
  });
});

describe("the test email", () => {
  const user = { id: "user-1", email: "me@example.test" };
  const config = {
    enabled: true,
    fromEmail: "from@example.test",
    replyTo: "",
    resend: { apiKeyEncrypted: "encrypted" },
  };
  const kv = new Map<string, string>();
  const env = {
    SITE_SETTINGS_KV: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string) => void kv.set(key, value),
    },
  } as never;

  beforeEach(() => {
    vi.clearAllMocks();
    kv.clear();
    vi.mocked(readEmailConfig).mockResolvedValue(config as never);
    vi.mocked(sendResendEmailWithRetry).mockResolvedValue({
      ok: true,
    } as never);
  });

  it("goes to the own address once a minute", async () => {
    await expect(sendTestEmail(env, user, "en")).resolves.toEqual({
      outcome: "accepted",
    });
    expect(
      vi.mocked(sendResendEmailWithRetry).mock.calls[0]?.[0].body.to,
    ).toEqual(["me@example.test"]);
    await expect(sendTestEmail(env, user, "en")).rejects.toThrow("Wait");
    expect(sendResendEmailWithRetry).toHaveBeenCalledTimes(1);
  });

  it("says what became of it", async () => {
    vi.mocked(sendResendEmailWithRetry).mockResolvedValue({
      ok: false,
    } as never);
    await expect(sendTestEmail(env, user, "en")).resolves.toEqual({
      outcome: "permanent",
    });
    kv.clear();
    vi.mocked(sendResendEmailWithRetry).mockRejectedValue(new Error("down"));
    await expect(sendTestEmail(env, user, "en")).resolves.toEqual({
      outcome: "unknown",
    });
  });

  it("needs system email to be set up", async () => {
    vi.mocked(readEmailConfig).mockResolvedValue({
      ...config,
      enabled: false,
    } as never);
    await expect(sendTestEmail(env, user, "en")).rejects.toThrow(
      "not configured",
    );
    expect(sendResendEmailWithRetry).not.toHaveBeenCalled();
  });
});

describe("the last email", () => {
  const envWith = (rows: Array<{ results: string; createdAt: number }>) =>
    ({
      DB: {
        prepare: () => ({
          bind: () => ({ all: async () => ({ results: rows }) }),
        }),
      },
    }) as never;
  const row = (status: string, createdAt: number) => ({
    results: JSON.stringify({ email: { status } }),
    createdAt,
  });

  it("skips messages that were not mailed", async () => {
    await expect(
      readLastEmailDelivery(
        envWith([row("skipped", 30), row("failed", 20), row("sent", 10)]),
        "user-1",
      ),
    ).resolves.toEqual({ status: "failed", at: 20 });
    await expect(
      readLastEmailDelivery(envWith([row("sent", 10)]), "user-1"),
    ).resolves.toEqual({ status: "accepted", at: 10 });
    await expect(
      readLastEmailDelivery(envWith([]), "user-1"),
    ).resolves.toBeNull();
  });
});
