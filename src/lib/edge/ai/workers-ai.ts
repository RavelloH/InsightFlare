import type { AiFailure } from "@/lib/ai/chart-explanation";
import {
  AI_MODELS,
  aiBackgroundDailyLimit,
  type AiConfig,
  type AiModelDefinition,
  findAiModel,
  normalizeAiConfig,
  SYSTEM_AI_CONFIG_KEY,
} from "@/lib/ai/config";
import { currentInvocationLogger } from "@/lib/edge/observability/logger";
import { readConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";

import type { AiSettlement } from "./ledger";

export interface AiMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface AiRequest {
  userId: string;
  feature: string;
  messages: readonly AiMessage[];
  maxTokens: number;
  timeoutMs: number;
  /** Ask for one JSON object, with as little variation as possible. */
  json?: boolean;
}

export type AiAnswer =
  { ok: true; text: string } | { ok: false; reason: AiFailure };

interface WorkersAiOutput {
  choices?: Array<{ message?: { content?: unknown } }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    neurons?: number;
  };
}

export function hasAiBindings(
  env: Env,
): env is Env & Required<Pick<Env, "AI" | "AI_LEDGER_DO">> {
  return Boolean(env.AI && env.AI_LEDGER_DO);
}

export function aiLedger(env: Required<Pick<Env, "AI_LEDGER_DO">>) {
  return env.AI_LEDGER_DO.get(env.AI_LEDGER_DO.idFromName("global"));
}

export async function readAiConfig(env: Pick<Env, "DB">): Promise<AiConfig> {
  return normalizeAiConfig(await readConfig(env, SYSTEM_AI_CONFIG_KEY));
}

export function isAiUsable(env: Env, config: AiConfig): boolean {
  return (
    hasAiBindings(env) &&
    config.enabled &&
    config.dailyLimit > 0 &&
    config.userDailyLimit > 0
  );
}

/** Scheduled work does not depend on the limit per user. */
export function isBackgroundAiUsable(env: Env, config: AiConfig): boolean {
  return isAiUsable(env, {
    ...config,
    userDailyLimit: aiBackgroundDailyLimit(config),
  });
}

/**
 * A cautious estimate: 3 letters or spaces per token, and one token for every
 * digit, punctuation mark or other character.
 */
export function estimateInputTokens(messages: readonly AiMessage[]): number {
  let tokens = 0;
  for (const { content } of messages) {
    const other = content.replace(/[a-z\s]/gi, "").length;
    tokens += Math.ceil((content.length - other) / 3) + other + 16;
  }
  return tokens;
}

export function neuronsFor(
  model: AiModelDefinition,
  inputTokens: number,
  outputTokens: number,
): number {
  return (
    (inputTokens * model.inputRate + outputTokens * model.outputRate) /
    1_000_000
  );
}

function errorText(error: unknown): string {
  return error instanceof Error
    ? `${error.name} ${error.message}`
    : String(error);
}

const isAllowanceError = (text: string) =>
  /\b(3036|4006)\b|daily free allocation/i.test(text);
const isMissingModelError = (text: string) =>
  /\b(5007|5016|5018)\b|no such model|model has been deprecated/i.test(text);

function modelOrder(preferred: string): AiModelDefinition[] {
  const first = findAiModel(preferred) ?? AI_MODELS[0];
  return [first, ...AI_MODELS.filter((model) => model.id !== first.id)];
}

class AiTimeoutError extends Error {}

async function callModel(
  ai: Ai,
  model: AiModelDefinition,
  request: AiRequest,
): Promise<WorkersAiOutput> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new AiTimeoutError());
      controller.abort();
    }, request.timeoutMs);
  });
  const run = ai.run as unknown as (
    this: Ai,
    name: string,
    input: Record<string, unknown>,
    options: AiOptions,
  ) => Promise<WorkersAiOutput>;
  try {
    return await Promise.race([
      run.call(
        ai,
        model.id,
        {
          messages: request.messages,
          temperature: request.json ? 0 : 0.2,
          max_tokens: request.maxTokens,
          ...(request.json ? { response_format: { type: "json_object" } } : {}),
          ...model.options,
        },
        { signal: controller.signal },
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One metered Workers AI call. The estimated cost is reserved first, so a
 * request that would pass a limit never reaches the model. Cloudflare decides
 * the real cost, which the ledger records afterwards.
 */
export async function askWorkersAi(
  env: Env,
  config: AiConfig,
  request: AiRequest,
): Promise<AiAnswer> {
  if (!isAiUsable(env, config) || !hasAiBindings(env))
    return { ok: false, reason: "disabled" };
  const logger = currentInvocationLogger();
  const ledger = aiLedger(env);
  const inputTokens = estimateInputTokens(request.messages);
  const settle = async (settlement: AiSettlement) => {
    try {
      await ledger.settle(settlement);
    } catch {
      // The reservation stays and is charged in full when it expires.
      logger?.warn("ai.settle_failed");
    }
  };

  for (const model of modelOrder(config.model)) {
    const id = crypto.randomUUID();
    const reservation = await ledger.reserve({
      id,
      unit: "neurons",
      userId: request.userId,
      feature: request.feature,
      model: model.id,
      estimate: neuronsFor(model, inputTokens, request.maxTokens),
      dailyLimit: config.dailyLimit,
      userDailyLimit: config.userDailyLimit,
    });
    if (!reservation.ok) return { ok: false, reason: reservation.reason };

    let output: WorkersAiOutput;
    try {
      output = await callModel(env.AI, model, request);
    } catch (error) {
      if (error instanceof AiTimeoutError) {
        // The model may still finish and be billed.
        await settle({ id, amount: null });
        logger?.warn("ai.timeout");
        return { ok: false, reason: "timeout" };
      }
      const text = errorText(error);
      const providerExhausted = isAllowanceError(text);
      await settle({ id, amount: 0, providerExhausted });
      if (providerExhausted) return { ok: false, reason: "provider_exhausted" };
      if (isMissingModelError(text)) {
        logger?.warn("ai.model_unavailable");
        continue;
      }
      logger?.warn("ai.request_failed");
      return { ok: false, reason: "failed" };
    }

    const usage = output.usage;
    const measured =
      usage?.prompt_tokens !== undefined &&
      usage.completion_tokens !== undefined
        ? neuronsFor(model, usage.prompt_tokens, usage.completion_tokens)
        : null;
    await settle({
      id,
      amount: usage?.neurons ?? measured,
      inputTokens: usage?.prompt_tokens,
      outputTokens: usage?.completion_tokens,
    });
    const content = output.choices?.[0]?.message?.content;
    return typeof content === "string" && content.trim()
      ? { ok: true, text: content.trim() }
      : { ok: false, reason: "failed" };
  }
  return { ok: false, reason: "failed" };
}
