import {
  AI_CONNECTION_TEST_FEATURE,
  type ChatFailure,
  type ChatMaxTokensField,
  type ChatProviderConfig,
  type ChatProviderResult,
  type ChatProviderState,
  normalizeChatProvider,
  parseChatProviderUpdate,
  publicChatProvider,
  SYSTEM_CHAT_PROVIDER_KEY,
} from "@/lib/ai/chat-provider";
import { makeSecretHint } from "@/lib/analytics-engine-config";
import { requireActor } from "@/lib/edge/admin/auth";
import {
  bad,
  forb,
  jsonResponseFor,
  na,
  parseJson,
} from "@/lib/edge/admin/response";
import {
  askService,
  SERVICE_TIMEOUT_MS,
  type ServiceAnswer,
} from "@/lib/edge/ai/assist";
import {
  testChartExplanation,
  testRuleFilling,
} from "@/lib/edge/ai/assist-test";
import {
  askChat,
  type ChatConnection,
  type ChatMessage,
  type ChatTool,
  normalizeChatBaseUrl,
} from "@/lib/edge/ai/chat-api";
import {
  decryptSecret,
  encryptSecret,
} from "@/lib/edge/auth/secret-encryption";
import {
  deleteConfig,
  insertConfig,
  readConfig,
  replaceConfig,
} from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import { SECRET_PURPOSES } from "@/lib/secrets";

type LedgerEnv = Env & Required<Pick<Env, "AI_LEDGER_DO">>;

const TEST_MAX_TOKENS = 4_000;
const TEST_VALUE = "4827";
const TEST_TOOL: ChatTool = {
  type: "function",
  function: {
    name: "read_counter",
    description: "Returns the value of a counter.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
};

type TestResult =
  | { ok: true; maxTokensField: ChatMaxTokensField; reportsUsage: boolean }
  | { ok: false; reason: ChatFailure; detail: string };

/**
 * Goes through one round of what a conversation does: the model streams a call
 * of a tool, gets the result, and streams an answer with it.
 */
async function testConnection(
  env: LedgerEnv,
  connection: ChatConnection,
  userId: string,
): Promise<TestResult> {
  let maxTokensField = connection.maxTokensField;
  const messages: ChatMessage[] = [
    {
      role: "user",
      content: `Call the tool read_counter with the name "visits". Then reply with only the value that it returns.`,
    },
  ];
  const ask = async () => {
    const result = await askChat(
      env,
      { ...connection, maxTokensField },
      {
        messages,
        tools: [TEST_TOOL],
        maxTokens: TEST_MAX_TOKENS,
        userId,
        feature: AI_CONNECTION_TEST_FEATURE,
        // Counted, but never refused: limits are for conversations.
        dailyLimit: Number.MAX_SAFE_INTEGER,
        userDailyLimit: Number.MAX_SAFE_INTEGER,
      },
    );
    return result.ok
      ? result
      : { ...result, reason: result.reason as ChatFailure };
  };

  let first = await ask();
  if (
    !first.ok &&
    first.reason === "rejected" &&
    /max_completion_tokens/.test(first.detail)
  ) {
    maxTokensField = "max_completion_tokens";
    first = await ask();
  }
  if (!first.ok) return first;
  const { message } = first.answer;
  const call = message.tool_calls?.[0];
  if (call?.function.name !== TEST_TOOL.function.name)
    return { ok: false, reason: "no_tool_call", detail: "" };
  messages.push(
    message,
    ...message.tool_calls!.map((item) => ({
      role: "tool" as const,
      tool_call_id: item.id,
      content: TEST_VALUE,
    })),
  );
  const second = await ask();
  if (!second.ok) return second;
  if (!second.answer.message.content.replace(/\D/g, "").includes(TEST_VALUE))
    return { ok: false, reason: "wrong_answer", detail: "" };
  return {
    ok: true,
    maxTokensField,
    reportsUsage: Boolean(first.answer.usage && second.answer.usage),
  };
}

/**
 * One real round of each task with made-up data, as a service can pass the
 * connection test and still not keep to the prompts. Null when both work.
 */
async function testAssist(
  env: LedgerEnv,
  connection: ChatConnection,
  userId: string,
): Promise<ChatProviderResult["failure"]> {
  let last = undefined as ServiceAnswer | undefined;
  for (const test of [testChartExplanation, testRuleFilling]) {
    const passed = await test(async (prompt) => {
      last = await askService(env, connection, {
        ...prompt,
        timeoutMs: SERVICE_TIMEOUT_MS,
        userId,
        feature: AI_CONNECTION_TEST_FEATURE,
        // Counted, but never refused: limits are for real use.
        dailyLimit: Number.MAX_SAFE_INTEGER,
        userDailyLimit: Number.MAX_SAFE_INTEGER,
      });
      return last.ok ? last : { ok: false, reason: "failed" };
    });
    if (passed) continue;
    // What is wrong with the service says more than that a task failed.
    if (last && !last.ok && !["too_long", "wrong_answer"].includes(last.reason))
      return { reason: last.reason as ChatFailure, detail: last.detail };
    return {
      reason: "assist_failed",
      detail: last?.ok ? last.text.slice(0, 300) : "",
    };
  }
  return null;
}

async function readProvider(env: Env): Promise<ChatProviderConfig | null> {
  return normalizeChatProvider(await readConfig(env, SYSTEM_CHAT_PROVIDER_KEY));
}

function stateOf(
  env: Env,
  config: ChatProviderConfig | null,
): ChatProviderState {
  return {
    bindingAvailable: Boolean(env.AI_LEDGER_DO),
    provider: publicChatProvider(config),
  };
}

export async function handleChatProviderAdmin(
  request: Request,
  env: Env,
): Promise<Response> {
  const actor = await requireActor(env, request);
  if (actor instanceof Response) return actor;
  if (!actor.isAdmin)
    return forb("Only system admin can manage AI settings", undefined, request);
  const respond = (
    config: ChatProviderConfig | null,
    failure: ChatProviderResult["failure"] = null,
  ) =>
    jsonResponseFor(request, {
      ok: true,
      data: {
        state: stateOf(env, config),
        failure,
      } satisfies ChatProviderResult,
    });

  const stored = await readConfig(env, SYSTEM_CHAT_PROVIDER_KEY);
  const current = normalizeChatProvider(stored);
  if (request.method === "GET") return respond(current);
  if (request.method === "DELETE") {
    await deleteConfig(env, SYSTEM_CHAT_PROVIDER_KEY);
    return respond(null);
  }
  if (request.method !== "PATCH") return na(request);

  const update = parseChatProviderUpdate(await parseJson(request));
  if (!update.ok) return bad(update.message, undefined, request);
  const { apiKey: newKey, ...input } = update.input;
  let baseUrl = current?.baseUrl;
  if (input.baseUrl !== undefined) {
    try {
      baseUrl = normalizeChatBaseUrl(input.baseUrl);
    } catch {
      return respond(current, { reason: "invalid_address", detail: "" });
    }
  }
  const model = input.model ?? current?.model;
  const dailyLimit = input.dailyLimit ?? current?.dailyLimit;
  if (!baseUrl || !model || !dailyLimit || !(newKey || current))
    return bad(
      "baseUrl, model, apiKey and dailyLimit are required",
      undefined,
      request,
    );
  const next: ChatProviderConfig = {
    apiKeyEncrypted: "",
    apiKeyHint: "",
    maxTokensField: "max_tokens",
    reportsUsage: false,
    testedAt: 0,
    userDailyLimit: null,
    shareDetails: false,
    assist: false,
    backgroundDailyLimit: null,
    enabled: true,
    ...current,
    ...input,
    baseUrl,
    model,
    dailyLimit,
    updatedAt: Date.now(),
  };

  const moved = current !== null && current.baseUrl !== baseUrl;
  if (
    !current ||
    moved ||
    current.model !== model ||
    newKey ||
    (next.assist && !current.assist)
  ) {
    // The saved key was given for the saved address only.
    if (
      moved &&
      !newKey &&
      new URL(baseUrl).origin !== new URL(current.baseUrl).origin
    )
      return respond(current, { reason: "key_required", detail: "" });
    if (!env.AI_LEDGER_DO)
      return bad(
        "The deployment has no AI_LEDGER_DO binding",
        "ai_ledger_unavailable",
        request,
      );
    let apiKey = newKey;
    if (newKey) {
      next.apiKeyEncrypted = await encryptSecret(
        env,
        newKey,
        SECRET_PURPOSES.chatProviderSecretEncryption,
      );
      next.apiKeyHint = makeSecretHint(newKey);
    } else {
      apiKey = await decryptSecret(
        env,
        next.apiKeyEncrypted,
        SECRET_PURPOSES.chatProviderSecretEncryption,
      ).catch(() => undefined);
    }
    // MAIN_SECRET may have changed since the key was saved.
    if (!apiKey)
      return respond(current, { reason: "key_required", detail: "" });
    const test = await testConnection(
      env as LedgerEnv,
      { baseUrl, model, apiKey, maxTokensField: "max_tokens" },
      actor.user.id,
    );
    if (!test.ok)
      return respond(current, { reason: test.reason, detail: test.detail });
    next.maxTokensField = test.maxTokensField;
    next.reportsUsage = test.reportsUsage;
    if (next.assist) {
      const failure = await testAssist(
        env as LedgerEnv,
        { baseUrl, model, apiKey, maxTokensField: test.maxTokensField },
        actor.user.id,
      );
      if (failure) return respond(current, failure);
    }
    next.testedAt = Date.now();
  }
  // What was saved or deleted meanwhile must not be undone.
  const saved = stored
    ? await replaceConfig(env, SYSTEM_CHAT_PROVIDER_KEY, stored, { ...next })
    : await insertConfig(env, SYSTEM_CHAT_PROVIDER_KEY, { ...next });
  return saved
    ? respond(next)
    : respond(await readProvider(env), { reason: "changed", detail: "" });
}
