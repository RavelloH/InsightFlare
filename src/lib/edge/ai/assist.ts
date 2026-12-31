/**
 * The one way of chart explanations, rule filling and report summaries to a
 * model: Workers AI, or the connected model service when an administrator has
 * switched them over. One never stands in for the other.
 */
import type { AssistFailure } from "@/lib/ai/chart-explanation";
import {
  chatBackgroundDailyLimit,
  type ChatFailure,
  type ChatProviderConfig,
  chatUserDailyLimit,
  normalizeChatProvider,
  SYSTEM_CHAT_PROVIDER_KEY,
} from "@/lib/ai/chat-provider";
import { aiBackgroundDailyLimit } from "@/lib/ai/config";
import { readConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";

import { openConnection } from "./agent/connection";
import { askChat, type ChatConnection, type ChatMessage } from "./chat-api";
import type { AiReservationRefusal } from "./ledger";
import {
  type AiMessage,
  type AiRequest,
  askWorkersAi,
  isAiUsable,
  isBackgroundAiUsable,
  readAiConfig,
} from "./workers-ai";

export const SERVICE_TIMEOUT_MS = 60_000;
/** Reasoning models count their thinking as output, beside the answer. */
export const SERVICE_REASONING_TOKENS = 4_000;

/** What a prompt asks for, whoever it is for. */
export interface AssistPrompt extends Pick<
  AiRequest,
  "messages" | "maxTokens" | "timeoutMs" | "json"
> {
  /** The messages name what only goes to a service when it is shared. */
  detailed?: boolean;
}

export interface AssistRequest extends AssistPrompt, AiRequest {
  /** Scheduled work, which has a limit of its own instead of one per user. */
  background?: boolean;
  /** How long the caller can still wait, if that is less than usual. */
  leftMs?: number;
}

export type AssistAnswer =
  { ok: true; text: string } | { ok: false; reason: AssistFailure };

export type AssistAsk = (prompt: AssistPrompt) => Promise<AssistAnswer>;

/** The service that does these tasks, or null when Workers AI does. */
async function readService(env: Env): Promise<ChatProviderConfig | null> {
  // Without the ledger neither of the two runs.
  if (!env.AI_LEDGER_DO) return null;
  const config = normalizeChatProvider(
    await readConfig(env, SYSTEM_CHAT_PROVIDER_KEY),
  );
  return config?.assist ? config : null;
}

/** Whether people can ask, and whether places and the like may be sent. */
export async function readAssistStatus(
  env: Env,
): Promise<{ available: boolean; details: boolean }> {
  const service = await readService(env);
  return service
    ? { available: true, details: service.shareDetails }
    : { available: isAiUsable(env, await readAiConfig(env)), details: true };
}

export async function isBackgroundAssistUsable(env: Env): Promise<boolean> {
  if (await readService(env)) return true;
  return isBackgroundAiUsable(env, await readAiConfig(env));
}

export type ServiceAnswer =
  | { ok: true; text: string }
  | { ok: false; reason: ChatFailure | AiReservationRefusal; detail: string };

/** One metered answer of a model service, within the given time. */
export async function askService(
  env: Required<Pick<Env, "AI_LEDGER_DO">>,
  connection: ChatConnection,
  request: {
    messages: readonly AiMessage[];
    maxTokens: number;
    timeoutMs: number;
    userId: string;
    feature: string;
    dailyLimit: number;
    userDailyLimit: number;
  },
): Promise<ServiceAnswer> {
  const { userId, feature, dailyLimit, userDailyLimit } = request;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  try {
    const result = await askChat(env, connection, {
      messages: request.messages as readonly ChatMessage[],
      maxTokens: request.maxTokens + SERVICE_REASONING_TOKENS,
      signal: controller.signal,
      userId,
      feature,
      dailyLimit,
      userDailyLimit,
    });
    if (!result.ok)
      return {
        ok: false,
        // Only the timer cancels.
        reason: result.reason === "cancelled" ? "timeout" : result.reason,
        detail: result.detail,
      };
    const { finishReason, message } = result.answer;
    if (finishReason === "length")
      return { ok: false, reason: "too_long", detail: "" };
    const text = message.content.trim();
    return text
      ? { ok: true, text }
      : { ok: false, reason: "wrong_answer", detail: "" };
  } finally {
    clearTimeout(timer);
  }
}

/** What the service says stays with the administrator. */
function failureOf(reason: ChatFailure | AiReservationRefusal): AssistFailure {
  switch (reason) {
    case "daily_limit":
    case "user_limit":
    case "provider_exhausted":
    case "timeout":
      return reason;
    default:
      return "failed";
  }
}

/** Reads the settings on every call, as they may change between attempts. */
export async function askAssist(
  env: Env,
  { background, detailed, leftMs = Infinity, ...request }: AssistRequest,
): Promise<AssistAnswer> {
  const service = await readService(env);
  if (!service) {
    const config = await readAiConfig(env);
    return askWorkersAi(
      env,
      background
        ? { ...config, userDailyLimit: aiBackgroundDailyLimit(config) }
        : config,
      { ...request, timeoutMs: Math.min(request.timeoutMs, leftMs) },
    );
  }
  if (detailed && !service.shareDetails)
    return { ok: false, reason: "not_shared" };
  const connection = await openConnection(env, service);
  if (!connection) return { ok: false, reason: "failed" };
  const answer = await askService(
    env as Env & Required<Pick<Env, "AI_LEDGER_DO">>,
    connection,
    {
      ...request,
      timeoutMs: Math.min(SERVICE_TIMEOUT_MS, leftMs),
      dailyLimit: service.dailyLimit,
      userDailyLimit: background
        ? chatBackgroundDailyLimit(service)
        : chatUserDailyLimit(service),
    },
  );
  return answer.ok ? answer : { ok: false, reason: failureOf(answer.reason) };
}
