export const SYSTEM_CHAT_PROVIDER_KEY = "system.ai-chat-provider.v1";
/** Requests that try a connection before it is saved. */
export const AI_CONNECTION_TEST_FEATURE = "connection_test";
export const MAX_CHAT_DAILY_TOKENS = 10_000_000_000;

/** The two names that OpenAI-compatible APIs have for the same limit. */
export const CHAT_MAX_TOKENS_FIELDS = [
  "max_tokens",
  "max_completion_tokens",
] as const;
export type ChatMaxTokensField = (typeof CHAT_MAX_TOKENS_FIELDS)[number];

export interface ChatProviderConfig {
  enabled: boolean;
  /** Without a slash at the end, e.g. https://api.example.com/v1 */
  baseUrl: string;
  model: string;
  apiKeyEncrypted: string;
  apiKeyHint: string;
  maxTokensField: ChatMaxTokensField;
  /** False when each request has to be counted by its estimate. */
  reportsUsage: boolean;
  /** Tokens per UTC day for the whole instance. */
  dailyLimit: number;
  /** Tokens per UTC day for one user. Null is a quarter of the daily limit. */
  userDailyLimit: number | null;
  /**
   * Whether conversations may read event properties, regions and cities, whose
   * values then go to the provider. Sites can write personal data into them.
   */
  shareDetails: boolean;
  /**
   * Whether chart explanations, rule filling and report summaries use this
   * service instead of Workers AI. Independent of `enabled`, which is about
   * conversations.
   */
  assist: boolean;
  /** Tokens per UTC day for scheduled work. Null is a quarter of the daily limit. */
  backgroundDailyLimit: number | null;
  testedAt: number;
  updatedAt: number;
}

export type ChatFailure =
  | "invalid_address"
  | "key_required"
  | "changed"
  | "unsupported"
  | "unauthorized"
  | "no_credit"
  | "rate_limited"
  | "not_found"
  | "rejected"
  | "server_error"
  | "redirected"
  | "unreachable"
  | "timeout"
  | "too_long"
  | "not_streaming"
  | "no_tool_call"
  | "wrong_answer"
  | "assist_failed";

export type PublicChatProvider = Pick<
  ChatProviderConfig,
  | "enabled"
  | "baseUrl"
  | "model"
  | "apiKeyHint"
  | "reportsUsage"
  | "dailyLimit"
  | "userDailyLimit"
  | "shareDetails"
  | "assist"
  | "backgroundDailyLimit"
  | "testedAt"
>;

export interface ChatProviderState {
  /** False when the deployment has no ledger, without which nothing runs. */
  bindingAvailable: boolean;
  provider: PublicChatProvider | null;
}

export interface ChatProviderResult {
  state: ChatProviderState;
  /** Why the connection cannot be used. Nothing was saved then. */
  failure: { reason: ChatFailure; detail: string } | null;
}

export interface ChatProviderUpdate {
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  dailyLimit?: number;
  userDailyLimit?: number | null;
  shareDetails?: boolean;
  assist?: boolean;
  backgroundDailyLimit?: number | null;
}

export function chatUserDailyLimit(
  config: Pick<ChatProviderConfig, "dailyLimit" | "userDailyLimit">,
): number {
  return config.userDailyLimit ?? Math.ceil(config.dailyLimit / 4);
}

export function chatBackgroundDailyLimit(
  config: Pick<ChatProviderConfig, "dailyLimit" | "backgroundDailyLimit">,
): number {
  return config.backgroundDailyLimit ?? Math.ceil(config.dailyLimit / 4);
}

export function isChatTokenLimit(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_CHAT_DAILY_TOKENS
  );
}

const textOf = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() && value.trim().length <= max
    ? value.trim()
    : null;

/** Null when nothing usable is stored. */
export function normalizeChatProvider(
  raw: Record<string, unknown> | null,
): ChatProviderConfig | null {
  if (!raw) return null;
  const baseUrl = textOf(raw.baseUrl, 2048);
  const model = textOf(raw.model, 200);
  const apiKeyEncrypted = textOf(raw.apiKeyEncrypted, 8192);
  if (!baseUrl || !model || !apiKeyEncrypted) return null;
  if (!isChatTokenLimit(raw.dailyLimit)) return null;
  const at = (value: unknown) => (typeof value === "number" ? value : 0);
  return {
    enabled: raw.enabled === true,
    baseUrl,
    model,
    apiKeyEncrypted,
    apiKeyHint: textOf(raw.apiKeyHint, 80) ?? "",
    maxTokensField:
      CHAT_MAX_TOKENS_FIELDS.find((field) => field === raw.maxTokensField) ??
      "max_tokens",
    reportsUsage: raw.reportsUsage === true,
    dailyLimit: raw.dailyLimit,
    userDailyLimit: isChatTokenLimit(raw.userDailyLimit)
      ? raw.userDailyLimit
      : null,
    shareDetails: raw.shareDetails === true,
    assist: raw.assist === true,
    backgroundDailyLimit: isChatTokenLimit(raw.backgroundDailyLimit)
      ? raw.backgroundDailyLimit
      : null,
    testedAt: at(raw.testedAt),
    updatedAt: at(raw.updatedAt),
  };
}

export function publicChatProvider(
  config: ChatProviderConfig | null,
): PublicChatProvider | null {
  if (!config) return null;
  const { enabled, baseUrl, model, apiKeyHint, reportsUsage } = config;
  const { dailyLimit, userDailyLimit, shareDetails, testedAt } = config;
  const { assist, backgroundDailyLimit } = config;
  return {
    enabled,
    baseUrl,
    model,
    apiKeyHint,
    reportsUsage,
    dailyLimit,
    userDailyLimit,
    shareDetails,
    assist,
    backgroundDailyLimit,
    testedAt,
  };
}

export function parseChatProviderUpdate(
  raw: unknown,
): { ok: true; input: ChatProviderUpdate } | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { ok: false, message: "Invalid request body" };
  const body = raw as Record<string, unknown>;
  const input: ChatProviderUpdate = {};
  for (const key of ["enabled", "shareDetails", "assist"] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean")
      return { ok: false, message: `${key} must be a boolean` };
    input[key] = value;
  }
  for (const [key, max] of [
    ["baseUrl", 2048],
    ["model", 200],
    ["apiKey", 4096],
  ] as const) {
    if (body[key] === undefined) continue;
    const value = textOf(body[key], max);
    // Anything else could not be sent as a header, or would hide a typo.
    if (!value || !/^[\x21-\x7e]+$/.test(value))
      return { ok: false, message: `${key} is not valid` };
    input[key] = value;
  }
  if (body.dailyLimit !== undefined) {
    if (!isChatTokenLimit(body.dailyLimit))
      return {
        ok: false,
        message: "dailyLimit must be a whole number above 0",
      };
    input.dailyLimit = body.dailyLimit;
  }
  for (const key of ["userDailyLimit", "backgroundDailyLimit"] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (value !== null && !isChatTokenLimit(value))
      return {
        ok: false,
        message: `${key} must be null or a whole number above 0`,
      };
    input[key] = value;
  }
  if (Object.keys(input).length === 0)
    return { ok: false, message: "No setting to change" };
  return { ok: true, input };
}
