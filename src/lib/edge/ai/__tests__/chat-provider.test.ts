import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type ChatProviderConfig,
  type ChatProviderResult,
  chatUserDailyLimit,
  MAX_CHAT_DAILY_TOKENS,
  normalizeChatProvider,
  parseChatProviderUpdate,
} from "@/lib/ai/chat-provider";
import { handleChatProviderAdmin } from "@/lib/edge/admin/ai/chat-provider";
import { requireActor } from "@/lib/edge/admin/auth";
import {
  deleteConfig,
  insertConfig,
  readConfig,
  replaceConfig,
} from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";

vi.mock("@/lib/edge/admin/auth", () => ({ requireActor: vi.fn() }));
vi.mock("@/lib/edge/system-config", () => ({
  readConfig: vi.fn(),
  insertConfig: vi.fn(),
  replaceConfig: vi.fn(),
  deleteConfig: vi.fn(),
}));

const KEY = "sk-very-secret-1234";
const ledger = {
  reserve: vi.fn(),
  settle: vi.fn(),
};
const env = {
  MAIN_SECRET: "m".repeat(48),
  AI_LEDGER_DO: { idFromName: (name: string) => name, get: () => ledger },
} as unknown as Env;
const fetcher = vi.fn();
let stored: Record<string, unknown> | null;

const stream = (chunks: object[]) =>
  new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
const usage = {
  choices: [],
  usage: { prompt_tokens: 9, completion_tokens: 3 },
};
const toolCall = [
  {
    choices: [
      {
        delta: {
          reasoning_content: "I need the tool.",
          tool_calls: [
            {
              index: 0,
              id: "c1",
              function: { name: "read_counter", arguments: "{}" },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  },
  usage,
];
const says = (content: string) => [
  { choices: [{ delta: { content }, finish_reason: "stop" }] },
  usage,
];
const answers = (...list: Array<object[] | Response>) => {
  fetcher.mockReset();
  for (const item of list)
    fetcher.mockResolvedValueOnce(Array.isArray(item) ? stream(item) : item);
};

const call = async (method: string, body?: unknown, target = env) => {
  const response = await handleChatProviderAdmin(
    new Request("https://app.test/api/private/admin/ai-chat-provider", {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    target,
  );
  const text = await response.text();
  expect(text).not.toContain(KEY);
  return {
    status: response.status,
    data: (JSON.parse(text) as { data: ChatProviderResult }).data,
  };
};
const connect = {
  baseUrl: "https://api.provider.com/v1/",
  model: "model-a",
  apiKey: KEY,
  dailyLimit: 1000,
};
const connected = async () => {
  answers(toolCall, says("4,827"));
  await call("PATCH", connect);
  fetcher.mockReset();
};

beforeEach(() => {
  vi.resetAllMocks();
  stored = null;
  vi.mocked(readConfig).mockImplementation(async (_env, key) =>
    key.includes("chat-provider") ? stored : null,
  );
  vi.mocked(insertConfig).mockImplementation(async (_env, _key, value) => {
    if (stored) return false;
    stored = value;
    return true;
  });
  vi.mocked(replaceConfig).mockImplementation(
    async (_env, _key, before, value) => {
      if (JSON.stringify(stored) !== JSON.stringify(before)) return false;
      stored = value;
      return true;
    },
  );
  vi.mocked(deleteConfig).mockImplementation((async () => {
    stored = null;
  }) as never);
  vi.mocked(requireActor).mockResolvedValue({
    user: { id: "admin" },
    isAdmin: true,
  } as never);
  ledger.reserve.mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", fetcher);
  vi.stubGlobal("Cloudflare", {
    compatibilityFlags: { global_fetch_strictly_public: true },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("chat provider settings", () => {
  it("is limited to system administrators", async () => {
    vi.mocked(requireActor).mockResolvedValue({
      user: { id: "u" },
      isAdmin: false,
    } as never);
    for (const method of ["GET", "PATCH", "DELETE"])
      expect(
        (await call(method, method === "PATCH" ? connect : undefined)).status,
      ).toBe(403);
    vi.mocked(requireActor).mockResolvedValue(
      new Response("{}", { status: 401 }) as never,
    );
    expect((await call("GET")).status).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("tests a new service with a whole round, then saves it", async () => {
    expect((await call("GET")).data).toMatchObject({
      state: { bindingAvailable: true, provider: null },
      failure: null,
    });
    answers(toolCall, says("4,827"));
    const { data } = await call("PATCH", connect);
    expect(data.failure).toBeNull();
    expect(data.state.provider).toEqual({
      enabled: true,
      baseUrl: "https://api.provider.com/v1",
      model: "model-a",
      apiKeyHint: "••••1234",
      reportsUsage: true,
      dailyLimit: 1000,
      userDailyLimit: null,
      shareDetails: false,
      assist: false,
      backgroundDailyLimit: null,
      testedAt: expect.any(Number),
    });
    expect(JSON.stringify(stored)).not.toContain(KEY);

    const messages = JSON.parse(fetcher.mock.calls[1]![1].body).messages;
    expect(messages[1]).toMatchObject({
      role: "assistant",
      reasoning_content: "I need the tool.",
    });
    expect(messages[2]).toEqual({
      role: "tool",
      tool_call_id: "c1",
      content: "4827",
    });
    // Counted for the administrator, but not held back by a limit.
    expect(ledger.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        feature: "connection_test",
        userId: "admin",
        dailyLimit: Number.MAX_SAFE_INTEGER,
      }),
    );
    expect(ledger.settle).toHaveBeenCalledTimes(2);
  });

  it("saves switches and limits without another test", async () => {
    await connected();
    const { data } = await call("PATCH", {
      enabled: false,
      dailyLimit: 500,
      userDailyLimit: 400,
    });
    expect(data.state.provider).toMatchObject({
      enabled: false,
      dailyLimit: 500,
      userDailyLimit: 400,
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(
      (await call("PATCH", { userDailyLimit: null })).data.state.provider,
    ).toMatchObject({ userDailyLimit: null });
  });

  it("uses the saved key for another model, but not for another host", async () => {
    await connected();
    answers(toolCall, says("4827"));
    expect((await call("PATCH", { model: "model-b" })).data).toMatchObject({
      failure: null,
      state: { provider: { model: "model-b", apiKeyHint: "••••1234" } },
    });
    expect(fetcher.mock.calls[0]![1].headers.Authorization).toBe(
      `Bearer ${KEY}`,
    );
    answers(toolCall, says("4827"));
    expect(
      (await call("PATCH", { baseUrl: "https://api.provider.com/v2" })).data
        .failure,
    ).toBeNull();

    fetcher.mockReset();
    const moved = { baseUrl: "https://api.other.com/v1" };
    expect((await call("PATCH", moved)).data).toMatchObject({
      failure: { reason: "key_required" },
      state: { provider: { baseUrl: "https://api.provider.com/v2" } },
    });
    expect(fetcher).not.toHaveBeenCalled();
    // A key that can no longer be read has to be entered again too.
    stored!.apiKeyEncrypted = "damaged";
    expect(
      (await call("PATCH", { model: "model-c" })).data.failure,
    ).toMatchObject({ reason: "key_required" });
  });

  it.each([
    ["no_tool_call", [says("4827")]],
    ["wrong_answer", [toolCall, says("I do not know")]],
    ["unauthorized", [new Response("{}", { status: 401 })]],
    ["server_error", [toolCall, new Response("{}", { status: 500 })]],
  ])("keeps the old settings after %s", async (reason, list) => {
    await connected();
    const before = stored;
    answers(...(list as Array<object[] | Response>));
    const { status, data } = await call("PATCH", { model: "model-b" });
    expect(status).toBe(200);
    expect(data.failure?.reason).toBe(reason);
    expect(data.state.provider?.model).toBe("model-a");
    expect(stored).toBe(before);
  });

  it("does not undo what was saved or deleted during the test", async () => {
    await connected();
    answers(toolCall);
    fetcher.mockImplementationOnce(async () => {
      await call("DELETE");
      return stream(says("4827"));
    });
    const { data } = await call("PATCH", { model: "model-b" });
    expect(data).toMatchObject({
      failure: { reason: "changed" },
      state: { provider: null },
    });
    expect(stored).toBeNull();
  });

  it("does not undo what was saved or deleted between reading and writing", async () => {
    await connected();
    const change = async (body: object, meanwhile: () => void) => {
      const { readConfig: read } = { readConfig: vi.mocked(readConfig) };
      read.mockImplementationOnce(async () => {
        const before = stored;
        meanwhile();
        return before;
      });
      return (await call("PATCH", body)).data;
    };
    const off = { ...stored, enabled: false };
    expect(
      await change({ dailyLimit: 5 }, () => {
        stored = off;
      }),
    ).toMatchObject({
      failure: { reason: "changed" },
      state: { provider: { enabled: false } },
    });
    expect(stored).toBe(off);
    expect(
      await change({ dailyLimit: 5 }, () => {
        stored = null;
      }),
    ).toMatchObject({ failure: { reason: "changed" } });
    expect(stored).toBeNull();

    // Two administrators add a service at once.
    answers(toolCall, says("4827"));
    expect(
      await change(connect, () => {
        stored = off;
      }),
    ).toMatchObject({ failure: { reason: "changed" } });
    expect(stored).toBe(off);
  });

  it("switches to the other name of the token limit when it is asked to", async () => {
    answers(
      Response.json(
        { error: { message: "Use 'max_completion_tokens' instead." } },
        { status: 400 },
      ),
      [toolCall[0]!],
      [says("4827")[0]!],
    );
    const { data } = await call("PATCH", connect);
    expect(data.state.provider?.reportsUsage).toBe(false);
    expect(stored).toMatchObject({ maxTokensField: "max_completion_tokens" });
    expect(JSON.parse(fetcher.mock.calls[2]![1].body)).toHaveProperty(
      "max_completion_tokens",
    );
  });

  it("refuses incomplete or invalid settings", async () => {
    expect((await call("PATCH", { dailyLimit: 5 })).status).toBe(400);
    expect((await call("PATCH", {})).status).toBe(400);
    expect((await call("POST", connect)).status).toBe(405);
    expect(
      (await call("PATCH", { ...connect, baseUrl: "https://10.0.0.1" })).data
        .failure,
    ).toMatchObject({ reason: "invalid_address" });
    const unbound = { MAIN_SECRET: env.MAIN_SECRET } as Env;
    expect((await call("PATCH", connect, unbound)).status).toBe(400);
    expect((await call("GET", undefined, unbound)).data.state).toEqual({
      bindingAvailable: false,
      provider: null,
    });
    expect(insertConfig).not.toHaveBeenCalled();
  });

  const chartAnswer = says("- Views of /docs rose by 50% to 1,200.");
  const ruleAnswer = says(
    JSON.stringify({
      rule: "change",
      site: 1,
      conditions: [{ metric: "visitors", operator: "<=", value: 30 }],
    }),
  );
  const sentBodies = () =>
    fetcher.mock.calls.map(([, init]) => JSON.parse(init.body));

  it("does not take a model that finds no rule in the test", async () => {
    await connected();
    answers(toolCall, says("4827"), chartAnswer, says('{"rule":"none"}'));
    const { data } = await call("PATCH", { assist: true });
    expect(data.failure).toMatchObject({ reason: "assist_failed" });
    expect(data.state.provider).toMatchObject({ assist: false });
  });

  it("tries the other tasks with made-up data before taking them over", async () => {
    await connected();
    ledger.reserve.mockClear();
    answers(toolCall, says("4827"), chartAnswer, ruleAnswer);
    const { data } = await call("PATCH", {
      assist: true,
      backgroundDailyLimit: 300,
    });
    expect(data.failure).toBeNull();
    expect(data.state.provider).toMatchObject({
      assist: true,
      backgroundDailyLimit: 300,
    });
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(sentBodies()[2])).toContain("/pricing");
    expect(sentBodies()[3]).not.toHaveProperty("response_format");
    for (const [reservation] of ledger.reserve.mock.calls)
      expect(reservation).toMatchObject({
        feature: "connection_test",
        userId: "admin",
        userDailyLimit: Number.MAX_SAFE_INTEGER,
      });

    // Another model is tried again, a limit or switching off is not.
    answers(toolCall, says("4827"), chartAnswer, ruleAnswer);
    await call("PATCH", { model: "model-b" });
    expect(fetcher).toHaveBeenCalledTimes(4);
    fetcher.mockReset();
    await call("PATCH", { backgroundDailyLimit: null });
    await call("PATCH", { assist: false });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    [
      "assist_failed",
      "a made-up number",
      [says("- Views rose by 999%."), says("- Views rose by 999%.")],
    ],
    ["assist_failed", "no rule", [chartAnswer, says("no"), says("no")]],
    [
      "assist_failed",
      "a cut off answer",
      [[{ choices: [{ delta: {}, finish_reason: "length" }] }, usage]],
    ],
    ["rate_limited", "a refusal", [new Response("{}", { status: 429 })]],
  ])("does not take them over: %s after %s", async (reason, _name, list) => {
    await connected();
    const before = stored;
    answers(toolCall, says("4827"), ...(list as Array<object[] | Response>));
    const { data } = await call("PATCH", { assist: true });
    expect(data.failure?.reason).toBe(reason);
    expect(data.state.provider?.assist).toBe(false);
    expect(stored).toBe(before);
  });

  it("deletes the service", async () => {
    await connected();
    expect((await call("GET")).data.state).toMatchObject({
      provider: { model: "model-a" },
    });
    expect((await call("DELETE")).data.state.provider).toBeNull();
    expect(stored).toBeNull();
  });
});

describe("chat provider values", () => {
  const raw = {
    enabled: true,
    baseUrl: "https://api.provider.com",
    model: "m",
    apiKeyEncrypted: "x",
    dailyLimit: 10,
  };

  it("ignores stored settings that cannot work", () => {
    expect(normalizeChatProvider(null)).toBeNull();
    for (const key of ["baseUrl", "model", "apiKeyEncrypted", "dailyLimit"])
      expect(normalizeChatProvider({ ...raw, [key]: undefined })).toBeNull();
    expect(normalizeChatProvider(raw)).toEqual({
      ...raw,
      apiKeyHint: "",
      maxTokensField: "max_tokens",
      reportsUsage: false,
      userDailyLimit: null,
      shareDetails: false,
      assist: false,
      backgroundDailyLimit: null,
      testedAt: 0,
      updatedAt: 0,
    } satisfies ChatProviderConfig);
  });

  it("gives each user a quarter unless a limit is set", () => {
    expect(chatUserDailyLimit({ dailyLimit: 10, userDailyLimit: null })).toBe(
      3,
    );
    expect(chatUserDailyLimit({ dailyLimit: 10, userDailyLimit: 9 })).toBe(9);
  });

  it.each([
    null,
    [],
    {},
    { enabled: 1 },
    { model: " " },
    { apiKey: "two words" },
    { apiKey: "密钥" },
    { baseUrl: "x".repeat(2049) },
    { dailyLimit: 0 },
    { dailyLimit: MAX_CHAT_DAILY_TOKENS + 1 },
    { dailyLimit: null },
    { userDailyLimit: 1.5 },
    { assist: "yes" },
    { backgroundDailyLimit: 0 },
  ])("refuses the update %j", (value) => {
    expect(parseChatProviderUpdate(value).ok).toBe(false);
  });
});
