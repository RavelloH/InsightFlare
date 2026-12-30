import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  askChat,
  CHAT_IDLE_TIMEOUT_MS,
  CHAT_TOTAL_TIMEOUT_MS,
  type ChatApiError,
  type ChatConnection,
  type ChatRequest,
  normalizeChatBaseUrl,
  requestChat,
} from "@/lib/edge/ai/chat-api";
import { RESERVATION_TTL_MS } from "@/lib/edge/ai/ledger";

const connection: ChatConnection = {
  baseUrl: "https://api.provider.com/v1",
  model: "model-a",
  apiKey: "sk-secret",
  maxTokensField: "max_tokens",
};
const request: ChatRequest = {
  messages: [{ role: "user", content: "Hi" }],
  maxTokens: 100,
};
const fetcher = vi.fn();

const sse = (...chunks: unknown[]) =>
  chunks
    .map(
      (chunk) =>
        `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\r\n\r\n`,
    )
    .join("");
const delta = (value: object, finish_reason: string | null = null) => ({
  choices: [{ delta: value, finish_reason }],
});
const stream = (text: string, pieceSize = 7) => {
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let at = 0; at < bytes.length; at += pieceSize)
          controller.enqueue(bytes.slice(at, at + pieceSize));
        controller.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
  );
};
const failure = async (promise: Promise<unknown>) => {
  const { reason, detail, billable } = (await promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => error,
  )) as ChatApiError;
  return { reason, detail, billable };
};
const egress = (enforced: boolean) =>
  vi.stubGlobal("Cloudflare", {
    compatibilityFlags: { global_fetch_strictly_public: enforced },
  });

beforeEach(() => {
  fetcher.mockReset();
  vi.stubGlobal("fetch", fetcher);
  egress(true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("chat API address", () => {
  it("accepts the API or its chat endpoint", () => {
    for (const input of [
      "https://api.provider.com/v1",
      "https://api.provider.com/v1/",
      "https://API.provider.com/v1/chat/completions",
    ])
      expect(normalizeChatBaseUrl(input)).toBe("https://api.provider.com/v1");
    expect(normalizeChatBaseUrl("https://api.provider.com")).toBe(
      "https://api.provider.com",
    );
  });

  it.each([
    "http://api.provider.com",
    "https://api.provider.com:8443",
    "https://127.0.0.1/v1",
    "https://models.internal/v1",
    "https://user:pass@api.provider.com",
    "https://api.provider.com/v1?key=1",
    "nonsense",
  ])("refuses %s", (input) => {
    expect(() => normalizeChatBaseUrl(input)).toThrow();
  });
});

describe("chat request", () => {
  it("streams text and reports usage", async () => {
    fetcher.mockResolvedValue(
      stream(
        ": keep-alive\n\n" +
          sse(
            delta({ role: "assistant", content: "" }),
            delta({ content: "你好" }),
            delta({ content: ", world" }),
            delta({}, "stop"),
            {
              choices: [],
              usage: {
                prompt_tokens: 50,
                completion_tokens: 9,
                prompt_cache_hit_tokens: 32,
              },
            },
            "[DONE]",
          ),
      ),
    );
    const pieces: string[] = [];
    const answer = await requestChat(connection, {
      ...request,
      onText: (text) => pieces.push(text),
    });
    expect(answer).toEqual({
      message: { role: "assistant", content: "你好, world" },
      finishReason: "stop",
      usage: { inputTokens: 50, cachedTokens: 32, outputTokens: 9 },
    });
    expect(pieces).toEqual(["你好", ", world"]);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://api.provider.com/v1/chat/completions");
    expect(init.redirect).toBe("manual");
    expect(init.headers.Authorization).toBe("Bearer sk-secret");
    expect(JSON.parse(init.body)).toEqual({
      model: "model-a",
      messages: request.messages,
      max_tokens: 100,
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it("puts split tool calls together and keeps the reasoning", async () => {
    const call = (index: number | undefined, id?: string, fn: object = {}) =>
      delta({ tool_calls: [{ index, id, function: fn }] });
    fetcher.mockResolvedValue(
      stream(
        sse(
          delta({ reasoning_content: "Let me " }),
          delta({ reasoning_content: "look." }),
          call(0, "a", { name: "cli", arguments: '{"x"' }),
          call(0, undefined, { arguments: ":1}" }),
          call(1, undefined, { name: "run_js", arguments: "{}" }),
          delta({}, "tool_calls"),
          {
            choices: [],
            usage: {
              prompt_tokens: 5,
              completion_tokens: 2,
              prompt_tokens_details: { cached_tokens: 4 },
            },
          },
        ),
      ),
    );
    const onActivity = vi.fn();
    const answer = await requestChat(
      { ...connection, maxTokensField: "max_completion_tokens" },
      {
        ...request,
        onActivity,
        tools: [
          {
            type: "function",
            function: { name: "cli", description: "", parameters: {} },
          },
        ],
      },
    );
    expect(answer.message).toEqual({
      role: "assistant",
      content: "",
      reasoning_content: "Let me look.",
      tool_calls: [
        {
          id: "a",
          type: "function",
          function: { name: "cli", arguments: '{"x":1}' },
        },
        {
          id: "call_1",
          type: "function",
          function: { name: "run_js", arguments: "{}" },
        },
      ],
    });
    expect(answer.usage?.cachedTokens).toBe(4);
    expect(onActivity).toHaveBeenCalledTimes(5);
    const body = JSON.parse(fetcher.mock.calls[0]![1].body);
    expect(body).toMatchObject({ max_completion_tokens: 100 });
    expect(body.tools).toHaveLength(1);
  });

  it("keeps line separators that JSON allows inside a text", async () => {
    const text = "A B C";
    fetcher.mockResolvedValue(stream(sse(delta({ content: text }, "stop"))));
    expect((await requestChat(connection, request)).message.content).toBe(text);
  });

  it("reads a long line that arrives in many pieces", async () => {
    const content = "é".repeat(100_000);
    const bytes = new TextEncoder().encode(
      sse(delta({ content }), delta({}, "stop")) + "data: [DONE]",
    );
    fetcher.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(stream) {
            for (let at = 0; at < bytes.length; at += 101)
              stream.enqueue(bytes.subarray(at, at + 101));
            stream.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    const { message } = await requestChat(connection, request);
    expect(message.content).toBe(content);
  });

  it("ends with the end marker, even when the connection stays open", async () => {
    const cancel = vi.fn();
    fetcher.mockResolvedValue(
      new Response(
        new ReadableStream({
          start: (controller) =>
            controller.enqueue(
              new TextEncoder().encode(
                sse(delta({ content: "Hi" }, "stop"), "[DONE]"),
              ),
            ),
          cancel,
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    expect((await requestChat(connection, request)).message.content).toBe("Hi");
    expect(cancel).toHaveBeenCalled();
  });

  it.each([
    { prompt_tokens: null, completion_tokens: null },
    { prompt_tokens: 40 },
    { prompt_tokens: 40, completion_tokens: -1 },
  ])("does not take %j for a report of usage", async (usage) => {
    fetcher.mockResolvedValue(
      stream(sse(delta({ content: "Hi" }, "stop"), { choices: [], usage })),
    );
    expect((await requestChat(connection, request)).usage).toBeNull();
  });

  it("accepts tool calls without an index", async () => {
    fetcher.mockResolvedValue(
      stream(
        sse(
          delta({
            tool_calls: [
              { id: "a", function: { name: "cli", arguments: "{" } },
              { function: { arguments: "}" } },
              { id: "b", function: { name: "cli", arguments: "[]" } },
            ],
          }),
          delta({}, "tool_calls"),
        ),
      ),
    );
    const { message, usage } = await requestChat(connection, request);
    expect(message.tool_calls?.map((item) => item.function.arguments)).toEqual([
      "{}",
      "[]",
    ]);
    expect(usage).toBeNull();
  });

  it.each([
    [302, "redirected"],
    [401, "unauthorized"],
    [402, "no_credit"],
    [404, "not_found"],
    [422, "rejected"],
    [429, "rate_limited"],
    [503, "server_error"],
  ])("explains status %d", async (status, reason) => {
    fetcher.mockResolvedValue(
      new Response(
        JSON.stringify({ error: { message: "Bad  key sk-secret here" } }),
        { status },
      ),
    );
    expect(await failure(requestChat(connection, request))).toEqual({
      reason,
      detail: `${status} Bad key *** here`,
      billable: false,
    });
  });

  it("shortens long errors and drops pages", async () => {
    const detail = async (body: string | null) => {
      fetcher.mockResolvedValue(new Response(body, { status: 500 }));
      return (await failure(requestChat(connection, request))).detail;
    };
    expect(await detail("<html>Bad gateway</html>")).toBe("500");
    expect(await detail(null)).toBe("500");
    expect(await detail('{"error":"down"}')).toBe("500 down");
    expect(await detail('{"message":"gone"}')).toBe("500 gone");
    expect(await detail("x".repeat(20_000))).toHaveLength(300);
  });

  it("refuses answers that are not a complete stream", async () => {
    fetcher.mockResolvedValue(Response.json({ choices: [] }));
    expect(await failure(requestChat(connection, request))).toMatchObject({
      reason: "not_streaming",
      billable: true,
    });
    const after = async (...chunks: unknown[]) => {
      fetcher.mockResolvedValue(stream(sse(...chunks)));
      return failure(requestChat(connection, request));
    };
    expect(await after("{broken")).toMatchObject({ reason: "not_streaming" });
    expect(await after(delta({ content: "Hal" }))).toMatchObject({
      reason: "unreachable",
      billable: true,
    });
    expect(await after({ error: { message: "overloaded sk-secret" } })).toEqual(
      {
        reason: "server_error",
        detail: "overloaded ***",
        billable: true,
      },
    );
    expect(await after({ error: "down" })).toMatchObject({ detail: "down" });
    expect(await after({ error: {} })).toMatchObject({ detail: "" });
    expect(
      await after(delta({ tool_calls: [{ index: 1e9, function: {} }] })),
    ).toMatchObject({ reason: "too_long" });
  });

  it("stops reading an endless answer", async () => {
    const chunk = new TextEncoder().encode(`: ${"x".repeat(1024 * 1024)}\n`);
    const cancel = vi.fn();
    fetcher.mockResolvedValue(
      new Response(
        new ReadableStream({
          pull: (controller) => controller.enqueue(chunk),
          cancel,
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    expect(await failure(requestChat(connection, request))).toMatchObject({
      reason: "too_long",
    });
    expect(cancel).toHaveBeenCalled();
  });

  it("ends an answer that never stops before its reservation expires", async () => {
    expect(CHAT_TOTAL_TIMEOUT_MS).toBeLessThan(RESERVATION_TTL_MS);
    vi.useFakeTimers();
    const piece = new TextEncoder().encode(sse(delta({ content: "x" })));
    let ticks: ReturnType<typeof setInterval>;
    fetcher.mockImplementation(
      async (_url, { signal }: { signal: AbortSignal }) =>
        new Response(
          new ReadableStream({
            start(controller) {
              ticks = setInterval(() => controller.enqueue(piece), 30_000);
              signal.addEventListener("abort", () => {
                clearInterval(ticks);
                controller.error(new Error("aborted"));
              });
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
    );
    const endless = failure(requestChat(connection, request));
    await vi.advanceTimersByTimeAsync(CHAT_TOTAL_TIMEOUT_MS);
    expect(await endless).toMatchObject({ reason: "timeout", billable: true });
  });

  it("does not connect where private networks could be reached", async () => {
    egress(false);
    expect(await failure(requestChat(connection, request))).toMatchObject({
      reason: "unsupported",
      billable: false,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("tells a lost connection, a timeout and a cancellation apart", async () => {
    fetcher.mockRejectedValue(new TypeError("network"));
    expect(await failure(requestChat(connection, request))).toMatchObject({
      reason: "unreachable",
      billable: false,
    });

    vi.useFakeTimers();
    fetcher.mockImplementation(
      (_url, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    );
    const slow = failure(requestChat(connection, request));
    await vi.advanceTimersByTimeAsync(CHAT_IDLE_TIMEOUT_MS);
    expect(await slow).toMatchObject({ reason: "timeout", billable: true });

    // A refusal whose explanation never arrives is still one.
    fetcher.mockImplementationOnce(
      async (_url, { signal }: { signal: AbortSignal }) =>
        new Response(
          new ReadableStream({
            start: (stream) =>
              signal.addEventListener("abort", () =>
                stream.error(new Error("aborted")),
              ),
          }),
          { status: 401 },
        ),
    );
    const refused = failure(requestChat(connection, request));
    await vi.advanceTimersByTimeAsync(CHAT_IDLE_TIMEOUT_MS);
    expect(await refused).toMatchObject({
      reason: "unauthorized",
      billable: false,
    });

    const controller = new AbortController();
    const stopped = failure(
      requestChat(connection, { ...request, signal: controller.signal }),
    );
    controller.abort();
    expect(await stopped).toMatchObject({
      reason: "cancelled",
      billable: true,
    });
    expect(
      await failure(
        requestChat(connection, { ...request, signal: controller.signal }),
      ),
    ).toMatchObject({ reason: "cancelled", billable: false });
  });
});

describe("metered chat request", () => {
  const reserve = vi.fn();
  const settle = vi.fn();
  const env = {
    AI_LEDGER_DO: {
      idFromName: (name: string) => name,
      get: () => ({ reserve, settle }),
    },
  } as never;
  const metered = {
    ...request,
    userId: "u",
    feature: "chat",
    dailyLimit: 1000,
    userDailyLimit: 250,
  };
  beforeEach(() => {
    reserve.mockReset().mockResolvedValue({ ok: true });
    settle.mockReset().mockResolvedValue(undefined);
  });

  it("reserves the most it can use and settles what was used", async () => {
    fetcher.mockResolvedValue(
      stream(
        sse(delta({ content: "Hi" }, "stop"), {
          choices: [],
          usage: { prompt_tokens: 40, completion_tokens: 10 },
        }),
      ),
    );
    expect(await askChat(env, connection, metered)).toMatchObject({
      ok: true,
      answer: { message: { content: "Hi" } },
    });
    const reserved = reserve.mock.calls[0]![0];
    expect(reserved).toMatchObject({
      unit: "tokens",
      userId: "u",
      feature: "chat",
      model: "model-a",
      dailyLimit: 1000,
      userDailyLimit: 250,
    });
    expect(reserved.estimate).toBeGreaterThan(metered.maxTokens);
    expect(settle).toHaveBeenCalledWith({
      id: reserved.id,
      amount: 50,
      inputTokens: 40,
      cachedTokens: 0,
      outputTokens: 10,
    });
  });

  it("charges the estimate when usage is not reported", async () => {
    fetcher.mockResolvedValue(stream(sse(delta({ content: "Hi" }, "stop"))));
    settle.mockRejectedValue(new Error("offline"));
    expect(await askChat(env, connection, metered)).toMatchObject({ ok: true });
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({ amount: null }),
    );
  });

  it("does not ask when a limit is reached", async () => {
    reserve.mockResolvedValue({ ok: false, reason: "user_limit" });
    expect(await askChat(env, connection, metered)).toEqual({
      ok: false,
      reason: "user_limit",
      detail: "",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("charges a failure only when the model may have worked", async () => {
    fetcher.mockResolvedValue(new Response("", { status: 401 }));
    expect(await askChat(env, connection, metered)).toMatchObject({
      ok: false,
      reason: "unauthorized",
    });
    expect(settle).toHaveBeenLastCalledWith(
      expect.objectContaining({ amount: 0 }),
    );
    fetcher.mockResolvedValue(stream(sse(delta({ content: "Hal" }))));
    await askChat(env, connection, metered);
    expect(settle).toHaveBeenLastCalledWith(
      expect.objectContaining({ amount: null }),
    );
    fetcher.mockResolvedValue(stream(sse(delta({ content: "Hi" }, "stop"))));
    expect(
      await askChat(env, connection, {
        ...metered,
        onText: () => {
          throw new Error("listener");
        },
      }),
    ).toMatchObject({ ok: false, reason: "unreachable" });
  });
});
