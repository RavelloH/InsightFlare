import { beforeEach, describe, expect, it, vi } from "vitest";

import { requireActor } from "@/lib/edge/admin/auth";
import {
  handleNotificationEmailConfigAdmin,
  handleNotificationEmailTestAdmin,
} from "@/lib/edge/admin/notifications/email";
import {
  decryptNotificationSecret,
  encryptNotificationSecret,
} from "@/lib/edge/auth/secret-encryption";
import type { Env } from "@/lib/edge/types";
import type { NotificationEmailConfig } from "@/lib/notifications/email-config";
vi.mock("@/lib/edge/admin/auth", () => ({
  requireActor: vi.fn(),
}));
interface MockStatement {
  bind: ReturnType<typeof vi.fn>;
  first: ReturnType<typeof vi.fn>;
  run: ReturnType<typeof vi.fn>;
}
const actor = {
  user: {
    id: "admin-1",
    username: "admin",
    email: "admin@example.test",
    name: "Admin",
    password_hash: null,
    system_role: "admin",
    preferences_json: JSON.stringify({ timeZone: "UTC" }),
    created_at: 1,
    updated_at: 1,
  },
  isAdmin: true,
};
function request(init?: RequestInit): Request {
  return new Request("https://app.test/api/private/admin/notification-email", {
    method: "GET",
    ...init,
  });
}
function jsonRequest(body: unknown, method: "POST" | "PATCH" = "PATCH") {
  return request({
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
function statement(options: { first?: unknown } = {}): MockStatement {
  const stmt = {
    bind: vi.fn(function (this: MockStatement) {
      return this;
    }),
    first: vi.fn().mockResolvedValue(options.first ?? null),
    run: vi.fn().mockResolvedValue({ success: true, meta: { changes: 1 } }),
  };
  return stmt;
}
function createEnv(statements: MockStatement[], extras: Partial<Env> = {}) {
  let index = 0;
  return {
    MAIN_SECRET: "main-secret",
    DB: {
      prepare: vi.fn(() => {
        const stmt = statements[index];
        index += 1;
        if (!stmt) throw new Error(`Unexpected SQL #${index}`);
        return stmt;
      }),
    } as unknown as D1Database,
    ...extras,
  } as Env;
}
function row(config: Partial<NotificationEmailConfig>) {
  return {
    value_json: JSON.stringify({
      version: 1,
      enabled: false,
      provider: "resend",
      fromName: "InsightFlare",
      fromEmail: "",
      replyTo: "",
      resend: {
        apiKeyEncrypted: "",
        apiKeyHint: "",
        configured: false,
      },
      updatedAt: 0,
      updatedByUserId: "",
      ...config,
    }),
  };
}
async function jsonOf(response: Response) {
  return (await response.json()) as Record<string, any>;
}
function memoryKv() {
  const values = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
  } as unknown as KVNamespace;
}
describe("admin notification email handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requireActor).mockResolvedValue(actor);
  });

  it("passes through unauthorized actor responses and rejects non-admins", async () => {
    const unauthorized = new Response("unauthorized", { status: 401 });
    vi.mocked(requireActor).mockResolvedValueOnce(unauthorized);
    await expect(
      handleNotificationEmailConfigAdmin(request(), createEnv([])),
    ).resolves.toBe(unauthorized);

    vi.mocked(requireActor).mockResolvedValueOnce({ ...actor, isAdmin: false });
    const response = await handleNotificationEmailConfigAdmin(
      request(),
      createEnv([]),
    );
    expect(response.status).toBe(403);
  });

  it("returns default redacted config for GET", async () => {
    const response = await handleNotificationEmailConfigAdmin(
      request(),
      createEnv([statement()]),
    );
    const body = await jsonOf(response);
    expect(body.ok).toBe(true);
    expect(body.data.resend.configured).toBe(false);
    expect(JSON.stringify(body)).not.toContain("apiKeyEncrypted");
  });

  it("saves a new Resend API key with DAILY_SALT_SECRET fallback and redacts response", async () => {
    const select = statement();
    const upsert = statement();
    const env = createEnv([select, upsert], {
      MAIN_SECRET: "",
      DAILY_SALT_SECRET: "daily-secret",
    });

    const response = await handleNotificationEmailConfigAdmin(
      jsonRequest({
        enabled: true,
        provider: "resend",
        fromEmail: "noreply@example.test",
        resendApiKey: "re_secret_1234",
      }),
      env,
    );
    const body = await jsonOf(response);
    expect(response.status).toBe(200);
    expect(body.data.resend).toEqual({
      configured: true,
      apiKeyHint: "••••1234",
    });
    expect(JSON.stringify(body)).not.toContain("re_secret_1234");

    const saved = JSON.parse(
      upsert.bind.mock.calls[0][1],
    ) as NotificationEmailConfig;
    expect(saved.resend.apiKeyEncrypted).toMatch(/^v1:/);
    expect(saved.resend.apiKeyEncrypted).not.toContain("re_secret_1234");
    await expect(
      decryptNotificationSecret(env, saved.resend.apiKeyEncrypted),
    ).resolves.toBe("re_secret_1234");
  });

  it("keeps an existing API key when the update omits a new key", async () => {
    const select = statement({
      first: row({
        resend: {
          apiKeyEncrypted: "v1:existing",
          apiKeyHint: "••••old",
          configured: true,
        },
      }),
    });
    const upsert = statement();

    const response = await handleNotificationEmailConfigAdmin(
      jsonRequest({ fromName: "InsightFlare Mail" }),
      createEnv([select, upsert]),
    );

    expect(response.status).toBe(200);
    const saved = JSON.parse(
      upsert.bind.mock.calls[0][1],
    ) as NotificationEmailConfig;
    expect(saved.fromName).toBe("InsightFlare Mail");
    expect(saved.resend.apiKeyEncrypted).toBe("v1:existing");
    expect(saved.resend.configured).toBe(true);
  });

  it("updates provider metadata and validates request methods and bodies", async () => {
    const unsupported = await handleNotificationEmailConfigAdmin(
      request({ method: "PUT" }),
      createEnv([]),
    );
    expect(unsupported.status).toBe(405);

    const invalid = await handleNotificationEmailConfigAdmin(
      jsonRequest({ enabled: "yes" }),
      createEnv([]),
    );
    expect(invalid.status).toBe(400);

    const select = statement();
    const upsert = statement();
    const response = await handleNotificationEmailConfigAdmin(
      jsonRequest({
        provider: "none",
        fromName: " Team Mail ",
        fromEmail: "",
        replyTo: "reply@example.test",
        clearResendApiKey: false,
      }),
      createEnv([select, upsert]),
    );

    expect(response.status).toBe(200);
    const saved = JSON.parse(
      upsert.bind.mock.calls[0][1],
    ) as NotificationEmailConfig;
    expect(saved).toMatchObject({
      provider: "none",
      fromName: "Team Mail",
      fromEmail: "",
      replyTo: "reply@example.test",
      updatedByUserId: "admin-1",
    });
  });

  it("reports encryption failures without saving config", async () => {
    const response = await handleNotificationEmailConfigAdmin(
      jsonRequest({
        enabled: true,
        provider: "resend",
        fromEmail: "noreply@example.test",
        resendApiKey: "re_secret_1234",
      }),
      createEnv([statement()], { MAIN_SECRET: "", DAILY_SALT_SECRET: "" }),
    );
    const body = await jsonOf(response);

    expect(response.status).toBe(400);
    expect(body.error.code).toBe("notification_secret_encryption_failed");
  });

  it("clears an existing API key and rejects enabling without a key", async () => {
    const clearSelect = statement({
      first: row({
        resend: {
          apiKeyEncrypted: "v1:existing",
          apiKeyHint: "••••old",
          configured: true,
        },
      }),
    });
    const clearUpsert = statement();
    const clearResponse = await handleNotificationEmailConfigAdmin(
      jsonRequest({ clearResendApiKey: true }),
      createEnv([clearSelect, clearUpsert]),
    );
    expect(clearResponse.status).toBe(200);
    const saved = JSON.parse(
      clearUpsert.bind.mock.calls[0][1],
    ) as NotificationEmailConfig;
    expect(saved.resend.configured).toBe(false);
    expect(saved.resend.apiKeyEncrypted).toBe("");

    const rejectResponse = await handleNotificationEmailConfigAdmin(
      jsonRequest({
        enabled: true,
        provider: "resend",
        fromEmail: "noreply@example.test",
      }),
      createEnv([statement()]),
    );
    expect(rejectResponse.status).toBe(400);
  });

  it("deletes the whole notification email config", async () => {
    const deleteStmt = statement();
    const response = await handleNotificationEmailConfigAdmin(
      request({ method: "DELETE" }),
      createEnv([deleteStmt]),
    );
    const body = await jsonOf(response);

    expect(response.status).toBe(200);
    expect(deleteStmt.bind).toHaveBeenCalledWith("system:notifications:email");
    expect(body.data).toMatchObject({
      enabled: false,
      provider: "resend",
      fromName: "InsightFlare",
      fromEmail: "",
      replyTo: "",
      resend: {
        configured: false,
        apiKeyHint: "",
      },
      updatedAt: 0,
    });
  });

  it("sends a Resend test email with decrypted API key", async () => {
    const env = createEnv([]);
    const encrypted = await encryptNotificationSecret(env, "re_test_secret");
    const select = statement({
      first: row({
        fromName: "InsightFlare",
        fromEmail: "noreply@example.test",
        resend: {
          apiKeyEncrypted: encrypted,
          apiKeyHint: "••••cret",
          configured: true,
        },
      }),
    });
    const testEnv = createEnv([select]);
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "email-1" }), { status: 200 }),
      );

    const response = await handleNotificationEmailTestAdmin(
      new Request(
        "https://app.test/api/private/admin/notification-email/test",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ to: "receiver@example.test" }),
        },
      ),
      testEnv,
    );
    const body = await jsonOf(response);

    expect(response.status).toBe(200);
    expect(body.data.messageId).toBe("email-1");
    expect(body.data.attempts).toBe(1);
    expect(body.data.retryCount).toBe(0);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.resend.com/emails",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          authorization: "Bearer re_test_secret",
        }),
      }),
    );
    // It looks like any other message and leads back here.
    const sent = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
    expect(sent.html).toContain('href="https://app.test/en/app/inbox"');
    expect(sent.text).toContain("https://app.test/en/app/inbox");
    fetchMock.mockRestore();
  });

  it("lets only a few test emails follow each other", async () => {
    const SITE_SETTINGS_KV = memoryKv();
    const apiKeyEncrypted = await encryptNotificationSecret(
      createEnv([]),
      "re_test_secret",
    );
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("{}", { status: 500 }));
    const statuses: string[] = [];
    for (let turn = 0; turn < 4; turn += 1) {
      const select = statement({
        first: row({
          fromEmail: "noreply@example.test",
          resend: { apiKeyEncrypted, apiKeyHint: "x", configured: true },
        }),
      });
      const response = await handleNotificationEmailTestAdmin(
        jsonRequest({ to: "receiver@example.test" }, "POST"),
        createEnv([select, statement()], { SITE_SETTINGS_KV }),
      );
      statuses.push(JSON.stringify(await jsonOf(response)));
    }

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(statuses[3]).toContain("notification_test_rate_limited");
    fetchMock.mockRestore();
  });

  it("asks Resend only once for a test email", async () => {
    const env = createEnv([]);
    const encrypted = await encryptNotificationSecret(env, "re_test_secret");
    const select = statement({
      first: row({
        fromName: "InsightFlare",
        fromEmail: "noreply@example.test",
        resend: {
          apiKeyEncrypted: encrypted,
          apiKeyHint: "••••cret",
          configured: true,
        },
      }),
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ message: "temporary" }), {
        status: 500,
      }),
    );

    const response = await handleNotificationEmailTestAdmin(
      jsonRequest({ to: "receiver@example.test" }, "POST"),
      createEnv([select]),
    );

    expect(response.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockRestore();
  });

  it("uses the actor email and includes reply-to for test emails", async () => {
    const env = createEnv([]);
    const encrypted = await encryptNotificationSecret(env, "re_test_secret");
    const select = statement({
      first: row({
        fromName: 'Insight "Flare"',
        fromEmail: "noreply@example.test",
        replyTo: "reply@example.test",
        resend: {
          apiKeyEncrypted: encrypted,
          apiKeyHint: "••••cret",
          configured: true,
        },
      }),
    });
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 123 }), { status: 200 }),
      );

    const response = await handleNotificationEmailTestAdmin(
      new Request(
        "https://app.test/api/private/admin/notification-email/test",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ to: " " }),
        },
      ),
      createEnv([select]),
    );
    const body = await jsonOf(response);
    const resendBody = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);

    expect(response.status).toBe(200);
    expect(body.data.messageId).toBe("");
    expect(resendBody).toMatchObject({
      from: "Insight Flare <noreply@example.test>",
      to: ["admin@example.test"],
      reply_to: "reply@example.test",
    });
    fetchMock.mockRestore();
  });

  it("validates test email permissions, method, recipient, and config", async () => {
    vi.mocked(requireActor).mockResolvedValueOnce(
      new Response("unauthorized", { status: 401 }),
    );
    const unauthorized = await handleNotificationEmailTestAdmin(
      request({ method: "POST" }),
      createEnv([]),
    );
    expect(unauthorized.status).toBe(401);

    vi.mocked(requireActor).mockResolvedValueOnce({ ...actor, isAdmin: false });
    const forbidden = await handleNotificationEmailTestAdmin(
      request({ method: "POST" }),
      createEnv([]),
    );
    expect(forbidden.status).toBe(403);

    const unsupported = await handleNotificationEmailTestAdmin(
      request(),
      createEnv([]),
    );
    expect(unsupported.status).toBe(405);

    vi.mocked(requireActor).mockResolvedValueOnce({
      ...actor,
      user: { ...actor.user, email: "" },
    });
    const invalidRecipient = await handleNotificationEmailTestAdmin(
      request({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: "" }),
      }),
      createEnv([]),
    );
    expect(invalidRecipient.status).toBe(400);

    const providerNone = await handleNotificationEmailTestAdmin(
      jsonRequest({ to: "receiver@example.test" }, "POST"),
      createEnv([statement({ first: row({ provider: "none" }) })]),
    );
    expect(providerNone.status).toBe(400);

    const invalidFrom = await handleNotificationEmailTestAdmin(
      jsonRequest({ to: "receiver@example.test" }, "POST"),
      createEnv([statement({ first: row({ fromEmail: "bad" }) })]),
    );
    expect(invalidFrom.status).toBe(400);

    const missingKey = await handleNotificationEmailTestAdmin(
      jsonRequest({ to: "receiver@example.test" }, "POST"),
      createEnv([
        statement({
          first: row({ fromEmail: "noreply@example.test" }),
        }),
      ]),
    );
    expect(missingKey.status).toBe(400);
  });

  it("handles test email decryption and network failures", async () => {
    const decryptFailure = await handleNotificationEmailTestAdmin(
      jsonRequest({ to: "receiver@example.test" }, "POST"),
      createEnv([
        statement({
          first: row({
            fromEmail: "noreply@example.test",
            resend: {
              apiKeyEncrypted: "v1:bad",
              apiKeyHint: "••••bad",
              configured: true,
            },
          }),
        }),
      ]),
    );
    expect(decryptFailure.status).toBe(400);

    const env = createEnv([]);
    const encrypted = await encryptNotificationSecret(env, "re_test_secret");
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new TypeError("offline"));
    const networkFailure = await handleNotificationEmailTestAdmin(
      jsonRequest({ to: "receiver@example.test" }, "POST"),
      createEnv([
        statement({
          first: row({
            fromEmail: "noreply@example.test",
            resend: {
              apiKeyEncrypted: encrypted,
              apiKeyHint: "••••cret",
              configured: true,
            },
          }),
        }),
      ]),
    );
    const body = await jsonOf(networkFailure);

    expect(networkFailure.status).toBe(400);
    expect(body.error.code).toBe("resend_request_failed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockRestore();
  });

  it("summarizes Resend errors without leaking API keys", async () => {
    const env = createEnv([]);
    const encrypted = await encryptNotificationSecret(env, "re_leaky_secret");
    const select = statement({
      first: row({
        fromEmail: "noreply@example.test",
        resend: {
          apiKeyEncrypted: encrypted,
          apiKeyHint: "••••cret",
          configured: true,
        },
      }),
    });
    const testEnv = createEnv([select]);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          message: "Domain is not verified",
        }),
        { status: 400 },
      ),
    );

    const response = await handleNotificationEmailTestAdmin(
      new Request(
        "https://app.test/api/private/admin/notification-email/test",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ to: "receiver@example.test" }),
        },
      ),
      testEnv,
    );
    const body = await jsonOf(response);

    expect(response.status).toBe(400);
    expect(JSON.stringify(body)).toContain("Domain is not verified");
    expect(JSON.stringify(body)).not.toContain("re_leaky_secret");
    fetchMock.mockRestore();
  });

  it("summarizes alternate Resend error payloads", async () => {
    const env = createEnv([]);
    const encrypted = await encryptNotificationSecret(env, "re_test_secret");
    const payloads = [
      { error: "bad_sender" },
      { name: "ValidationError" },
      { message: "" },
    ];

    for (const payload of payloads) {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(JSON.stringify(payload), { status: 400 }),
        );
      const response = await handleNotificationEmailTestAdmin(
        jsonRequest({ to: "receiver@example.test" }, "POST"),
        createEnv([
          statement({
            first: row({
              fromEmail: "noreply@example.test",
              resend: {
                apiKeyEncrypted: encrypted,
                apiKeyHint: "••••cret",
                configured: true,
              },
            }),
          }),
        ]),
      );
      expect(response.status).toBe(400);
      fetchMock.mockRestore();
    }
  });

  describe("the address of this instance", () => {
    const savedUrl = (upsert: MockStatement) =>
      JSON.parse(upsert.bind.mock.calls[0]![1]).baseUrl;

    const instance = (publicOrigin: unknown) =>
      statement({
        first: {
          value_json: JSON.stringify({ publicOrigin, epoch: "epoch" }),
        },
      });

    it("is the public one, or else where the settings were saved", async () => {
      const upsert = statement();
      const response = await handleNotificationEmailConfigAdmin(
        jsonRequest({ baseUrl: "https://ignored.example.test" }),
        createEnv([
          statement({ first: row({ baseUrl: "https://old.example.test" }) }),
          upsert,
          statement(),
        ]),
      );
      expect(savedUrl(upsert)).toBe("https://app.test");
      expect((await jsonOf(response)).data.baseUrl).toBe("https://app.test");

      const read = async (publicOrigin: unknown) =>
        (
          await jsonOf(
            await handleNotificationEmailConfigAdmin(
              request(),
              createEnv([
                statement({
                  first: row({ baseUrl: "https://app.test" }),
                }),
                instance(publicOrigin),
              ]),
            ),
          )
        ).data.baseUrl;
      expect(await read("https://stats.example.test")).toBe(
        "https://stats.example.test",
      );
      // One that cannot be used must not break the settings.
      expect(await read("stats.example.test/path")).toBe("https://app.test");
    });

    it("is added to settings from before it was known", async () => {
      const update = statement();
      const stored = row({ enabled: true });
      const response = await handleNotificationEmailConfigAdmin(
        request(),
        createEnv([statement({ first: stored }), update]),
      );
      // Only what was read is replaced: not a newer one, and nothing deleted.
      const values = update.bind.mock.calls[0]!;
      expect(values).toContain(stored.value_json);
      expect(values).toContain(
        JSON.stringify({
          ...JSON.parse(stored.value_json),
          baseUrl: "https://app.test",
        }),
      );
      expect((await jsonOf(response)).data.baseUrl).toBe("https://app.test");
    });

    it("ignores spoofed forwarded headers when persisting baseUrl", async () => {
      const upsert = statement();
      const response = await handleNotificationEmailConfigAdmin(
        new Request("https://app.test/api/admin/notifications/email", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-host": "untrusted.example",
            "x-forwarded-proto": "http",
          },
          body: JSON.stringify({}),
        }),
        createEnv([
          statement({ first: row({ baseUrl: "https://old.example.test" }) }),
          upsert,
          statement(),
        ]),
      );
      expect(savedUrl(upsert)).toBe("https://app.test");
      expect((await jsonOf(response)).data.baseUrl).toBe("https://app.test");
    });
  });
});
