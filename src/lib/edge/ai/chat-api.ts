import type { ChatFailure, ChatMaxTokensField } from "@/lib/ai/chat-provider";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";
import {
  normalizeTarget,
  publicEgressEnforced,
} from "@/lib/edge/resources/site-meta";
import type { Env } from "@/lib/edge/types";

import type { AiReservationRefusal, AiSettlement } from "./ledger";
import { aiLedger, estimateInputTokens } from "./workers-ai";

/** Without a sign of life for this long, the provider is taken as gone. */
export const CHAT_IDLE_TIMEOUT_MS = 90_000;
/** Ends before the ledger gives up on the reservation of the request. */
export const CHAT_TOTAL_TIMEOUT_MS = 8 * 60_000;
const MAX_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const MAX_ERROR_LENGTH = 300;
const MAX_TOOL_CALLS = 64;

export interface ChatConnection {
  baseUrl: string;
  model: string;
  apiKey: string;
  maxTokensField: ChatMaxTokensField;
}

export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "tool"; tool_call_id: string; content: string }
  | {
      role: "assistant";
      content: string;
      tool_calls?: ChatToolCall[];
      /** Some providers refuse the next request when this is left out. */
      reasoning_content?: string;
    };

export interface ChatTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Readonly<Record<string, unknown>>;
  };
}

export interface ChatRequest {
  messages: readonly ChatMessage[];
  tools?: readonly ChatTool[];
  maxTokens: number;
  signal?: AbortSignal;
  /** Called with each piece of the answer as it arrives. */
  onText?: (text: string) => void;
  /** Called when the model works on something that is not the answer yet. */
  onActivity?: () => void;
}

export interface ChatUsage {
  inputTokens: number;
  /** Part of the input that the provider read from its cache. */
  cachedTokens: number;
  outputTokens: number;
}

export interface ChatAnswer {
  message: Extract<ChatMessage, { role: "assistant" }>;
  /** "stop", "tool_calls", "length", or whatever else the provider says. */
  finishReason: string;
  /** Null when the provider did not report it. */
  usage: ChatUsage | null;
}

export class ChatApiError extends Error {
  constructor(
    readonly reason: ChatFailure | "cancelled",
    /** What the provider said, for an administrator. Not to be trusted. */
    readonly detail = "",
    /** True when the model may have worked, so the request may cost. */
    readonly billable = false,
  ) {
    super(reason);
  }
}

/** Accepts the address of the API or of its chat endpoint. */
export function normalizeChatBaseUrl(input: string): string {
  const url = normalizeTarget(input);
  if (url.search) throw new Error("Invalid URL");
  const path = url.pathname
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/, "");
  return url.origin + path;
}

const failureOf = (status: number): ChatFailure => {
  if (status >= 300 && status < 400) return "redirected";
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 402) return "no_credit";
  if (status === 404 || status === 405) return "not_found";
  if (status === 429) return "rate_limited";
  return status >= 500 ? "server_error" : "rejected";
};

const errorText = (text: string, secret: string): string =>
  text
    .replaceAll(secret, "***")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ERROR_LENGTH);

async function readErrorText(
  response: Response,
  secret: string,
): Promise<string> {
  let text = "";
  const reader = response.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder();
    try {
      while (text.length < MAX_ERROR_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      // What was read so far is enough.
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  }
  try {
    const body = JSON.parse(text) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    const message =
      typeof body.error === "string"
        ? body.error
        : (body.error?.message ?? body.message);
    if (typeof message === "string") text = message;
  } catch {
    // Not JSON: a page of a proxy says nothing useful.
    if (/^\s*</.test(text)) text = "";
  }
  return errorText(`${response.status} ${text}`, secret);
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

type StreamUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
  prompt_cache_hit_tokens?: number;
};
type StreamChunk = {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: StreamUsage | null;
  error?: { message?: unknown } | string | null;
};

/** Puts the pieces of one streamed answer together. */
class AnswerBuilder {
  private content = "";
  private reasoning = "";
  private readonly calls: ChatToolCall[] = [];
  private finishReason = "";
  private usage: ChatUsage | null = null;

  constructor(
    private readonly request: ChatRequest,
    private readonly secret: string,
  ) {}

  add(chunk: StreamChunk): void {
    if (chunk.error) {
      const message =
        typeof chunk.error === "string" ? chunk.error : chunk.error.message;
      throw new ChatApiError(
        "server_error",
        typeof message === "string" ? errorText(message, this.secret) : "",
        true,
      );
    }
    const { usage } = chunk;
    // Half a report would count the rest as free.
    if (isCount(usage?.prompt_tokens) && isCount(usage?.completion_tokens)) {
      const cached =
        usage.prompt_tokens_details?.cached_tokens ??
        usage.prompt_cache_hit_tokens;
      this.usage = {
        inputTokens: usage.prompt_tokens,
        cachedTokens: isCount(cached) ? cached : 0,
        outputTokens: usage.completion_tokens,
      };
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) this.finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (delta?.content) {
      this.content += delta.content;
      this.request.onText?.(delta.content);
    }
    if (delta?.reasoning_content) {
      this.reasoning += delta.reasoning_content;
      this.request.onActivity?.();
    }
    for (const part of delta?.tool_calls ?? []) {
      // Some providers send whole calls without an index.
      const index =
        part.index ??
        (part.id || this.calls.length === 0
          ? this.calls.length
          : this.calls.length - 1);
      if (!Number.isInteger(index) || index < 0 || index >= MAX_TOOL_CALLS)
        throw new ChatApiError("too_long", "", true);
      const call = (this.calls[index] ??= {
        id: "",
        type: "function",
        function: { name: "", arguments: "" },
      });
      if (part.id) call.id = part.id;
      if (part.function?.name) call.function.name = part.function.name;
      call.function.arguments += part.function?.arguments ?? "";
      this.request.onActivity?.();
    }
  }

  finish(): ChatAnswer {
    const calls = this.calls.filter((call) => call?.function.name);
    calls.forEach((call, index) => {
      call.id ||= `call_${index}`;
    });
    // A stream that ends without saying so was cut off on the way.
    if (!this.finishReason)
      throw new ChatApiError("unreachable", "The answer was cut off.", true);
    return {
      message: {
        role: "assistant",
        content: this.content,
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
        ...(this.reasoning ? { reasoning_content: this.reasoning } : {}),
      },
      finishReason: this.finishReason,
      usage: this.usage,
    };
  }
}

async function readStream(
  body: ReadableStream<Uint8Array>,
  request: ChatRequest,
  secret: string,
  alive: () => void,
): Promise<ChatAnswer> {
  const answer = new AnswerBuilder(request, secret);
  const reader = body.getReader();
  const decoder = new TextDecoder();
  // Pieces of a line that is not complete. A long one arrives in many.
  let rest: string[] = [];
  let size = 0;
  let ended = false;
  const line = (text: string) => {
    if (!text.startsWith("data:")) return;
    const data = text.slice(5).trim();
    if (data === "[DONE]") ended = true;
    if (!data || ended) return;
    let chunk: StreamChunk;
    try {
      chunk = JSON.parse(data) as StreamChunk;
    } catch {
      throw new ChatApiError("not_streaming", "", true);
    }
    if (chunk && typeof chunk === "object") answer.add(chunk);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      alive();
      size += value.byteLength;
      if (size > MAX_STREAM_BYTES) throw new ChatApiError("too_long", "", true);
      const text = decoder.decode(value, { stream: true });
      const end = text.lastIndexOf("\n");
      if (end < 0) {
        rest.push(text);
        continue;
      }
      const lines = (rest.join("") + text.slice(0, end)).split("\n");
      rest = [text.slice(end + 1)];
      lines.forEach(line);
      if (ended) {
        // The connection may stay open after the end of the answer.
        void reader.cancel().catch(() => undefined);
        return answer.finish();
      }
    }
    line(rest.join("") + decoder.decode());
    return answer.finish();
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  }
}

/** One streamed request to an OpenAI-compatible API. Throws ChatApiError. */
export async function requestChat(
  connection: ChatConnection,
  request: ChatRequest,
): Promise<ChatAnswer> {
  // The address is set by an administrator, but it must not reach anything
  // that only this Worker can reach.
  if (!publicEgressEnforced()) throw new ChatApiError("unsupported");
  const controller = new AbortController();
  let timedOut = false;
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expire = () => {
    timedOut = true;
    controller.abort();
  };
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(expire, CHAT_IDLE_TIMEOUT_MS);
  };
  const cancel = () => controller.abort();
  if (request.signal?.aborted) throw new ChatApiError("cancelled");
  request.signal?.addEventListener("abort", cancel, { once: true });
  alive();
  const total = setTimeout(expire, CHAT_TOTAL_TIMEOUT_MS);
  try {
    const response = await fetch(`${connection.baseUrl}/chat/completions`, {
      method: "POST",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Authorization: `Bearer ${connection.apiKey}`,
      },
      body: JSON.stringify({
        model: connection.model,
        messages: request.messages,
        ...(request.tools?.length ? { tools: request.tools } : {}),
        [connection.maxTokensField]: request.maxTokens,
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
    if (!response.ok)
      throw new ChatApiError(
        failureOf(response.status),
        await readErrorText(response, connection.apiKey),
      );
    if (
      !response.body ||
      !/^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")
    ) {
      void response.body?.cancel().catch(() => undefined);
      throw new ChatApiError("not_streaming", "", true);
    }
    started = true;
    return await readStream(response.body, request, connection.apiKey, alive);
  } catch (error) {
    if (request.signal?.aborted) throw new ChatApiError("cancelled", "", true);
    // A refusal stays one, also when its explanation never arrives.
    if (error instanceof ChatApiError) throw error;
    if (timedOut) throw new ChatApiError("timeout", "", true);
    // Before the answer starts, this is mostly a service that is down. Charging
    // the estimate for that would use up the limits of the day with nothing.
    throw new ChatApiError("unreachable", "", started);
  } finally {
    clearTimeout(timer);
    clearTimeout(total);
    request.signal?.removeEventListener("abort", cancel);
  }
}

export interface MeteredChatRequest extends ChatRequest {
  userId: string;
  feature: string;
  dailyLimit: number;
  userDailyLimit: number;
}

export type MeteredChatResult =
  | { ok: true; answer: ChatAnswer }
  | {
      ok: false;
      reason: ChatFailure | "cancelled" | AiReservationRefusal;
      detail: string;
    };

/**
 * Reserves the most a request can use before it is sent, and settles what the
 * provider reports afterwards. Cached input counts like any other.
 */
export async function askChat(
  env: Required<Pick<Env, "AI_LEDGER_DO">>,
  connection: ChatConnection,
  request: MeteredChatRequest,
): Promise<MeteredChatResult> {
  const ledger = aiLedger(env);
  const id = crypto.randomUUID();
  const reservation = await ledger.reserve({
    id,
    unit: "tokens",
    userId: request.userId,
    feature: request.feature,
    model: connection.model,
    estimate:
      estimateInputTokens([
        {
          role: "user",
          content: JSON.stringify([request.messages, request.tools]),
        },
      ]) + request.maxTokens,
    dailyLimit: request.dailyLimit,
    userDailyLimit: request.userDailyLimit,
  });
  if (!reservation.ok)
    return { ok: false, reason: reservation.reason, detail: "" };
  const settle = async (settlement: Omit<AiSettlement, "id">) => {
    try {
      await ledger.settle({ id, ...settlement });
    } catch {
      // The reservation stays and is charged in full when it expires.
      currentInvocationLogger()?.warn("ai.settle_failed");
    }
  };
  try {
    const answer = await requestChat(connection, request);
    const { usage } = answer;
    await settle({
      ...usage,
      amount: usage && usage.inputTokens + usage.outputTokens,
    });
    return { ok: true, answer };
  } catch (error) {
    const failure =
      error instanceof ChatApiError
        ? error
        : new ChatApiError("unreachable", "", true);
    await settle({ amount: failure.billable ? null : 0 });
    if (failure.reason !== "cancelled")
      currentInvocationLogger()?.warn("ai.chat_failed", {
        reason: failure.reason,
      });
    return { ok: false, reason: failure.reason, detail: failure.detail };
  }
}
