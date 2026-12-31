export const SYSTEM_AI_CONFIG_KEY = "system.ai.v1";

export interface AiModelDefinition {
  readonly id: string;
  readonly label: string;
  /** Neurons per million tokens, from Cloudflare's published prices. */
  readonly inputRate: number;
  readonly outputRate: number;
  /** Turns off the hidden reasoning that would otherwise use up the output. */
  readonly options: Readonly<Record<string, unknown>>;
}

/** The first entry is the default. Order is also the fallback order. */
export const AI_MODELS: readonly [AiModelDefinition, ...AiModelDefinition[]] = [
  {
    id: "@cf/google/gemma-4-26b-a4b-it",
    label: "Gemma 4 26B",
    inputRate: 9091,
    outputRate: 27273,
    options: { chat_template_kwargs: { enable_thinking: false } },
  },
  {
    id: "@cf/openai/gpt-oss-120b",
    label: "gpt-oss 120B",
    inputRate: 31818,
    outputRate: 68182,
    options: { reasoning_effort: "low" },
  },
];

export const DEFAULT_AI_DAILY_LIMIT = 8000;
export const DEFAULT_AI_USER_DAILY_LIMIT = 2000;
export const MAX_AI_DAILY_LIMIT = 10_000_000;
export const AI_REPORT_FEATURE = "report_summary";
/** Stands for scheduled work in the ledger, where nobody asked for it. */
export const AI_BACKGROUND_USER_ID = "background";
const MAX_AI_BACKGROUND_DAILY_LIMIT = 2000;

export interface AiConfig {
  enabled: boolean;
  /** Neurons per UTC day for the whole instance. */
  dailyLimit: number;
  /** Neurons per UTC day for one user. */
  userDailyLimit: number;
  model: string;
  updatedAt: number;
}

export const AI_UNITS = ["neurons", "tokens"] as const;
/** Workers AI counts neurons, a connected model service counts tokens. */
export type AiUnit = (typeof AI_UNITS)[number];

export interface AiUsageEntry {
  userId: string;
  feature: string;
  model: string;
  amount: number;
  inputTokens: number;
  /** Part of the input that the provider read from its cache. */
  cachedTokens: number;
  outputTokens: number;
  requests: number;
}

export interface AiUsageDay {
  /** UTC date, YYYY-MM-DD. Cloudflare resets its allowance at the same time. */
  day: string;
  used: number;
  /** Held by requests that are still running. */
  reserved: number;
  /** The provider refused further requests today. */
  providerExhausted: boolean;
  entries: AiUsageEntry[];
}

/** Longest range that is shown, however long usage is kept. */
export const AI_USAGE_MAX_DAYS = 90;

/** Neurons or tokens, depending on the account.
 * Settled usage of one UTC day. Days without a request are left out. */
export interface AiUsagePoint {
  day: string;
  amount: number;
  requests: number;
}

export interface AiUsageReport {
  /** Can be fewer than asked for, as older usage is deleted. */
  days: number;
  /** The last UTC day, by the clock of the server. */
  lastDay: string;
  /** Of the last day, with what running requests hold. */
  used: number;
  reserved: number;
  providerExhausted: boolean;
  points: AiUsagePoint[];
  /** Of all days together, largest first. */
  entries: AiUsageEntry[];
}

export interface PublicAiConfig extends AiConfig {
  /** False when the deployment has no AI or ledger binding. */
  bindingAvailable: boolean;
  models: Array<{
    id: string;
    label: string;
    /** Null when Cloudflare's catalogue could not be read. */
    available: boolean | null;
  }>;
}

export type AiConfigUpdate = Partial<
  Pick<AiConfig, "enabled" | "dailyLimit" | "userDailyLimit" | "model">
>;

export function defaultAiConfig(): AiConfig {
  return {
    enabled: true,
    dailyLimit: DEFAULT_AI_DAILY_LIMIT,
    userDailyLimit: DEFAULT_AI_USER_DAILY_LIMIT,
    model: AI_MODELS[0].id,
    updatedAt: 0,
  };
}

/**
 * Neurons per UTC day for all scheduled work together. As with every limit,
 * requests are let in by their estimate, which is a cautious one.
 */
export function aiBackgroundDailyLimit({
  dailyLimit,
}: Pick<AiConfig, "dailyLimit">): number {
  return Math.min(MAX_AI_BACKGROUND_DAILY_LIMIT, dailyLimit / 4);
}

export function findAiModel(id: string): AiModelDefinition | undefined {
  return AI_MODELS.find((model) => model.id === id);
}

export function isAiLimit(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_AI_DAILY_LIMIT
  );
}

export function normalizeAiConfig(
  raw: Record<string, unknown> | null,
): AiConfig {
  const config = defaultAiConfig();
  if (!raw) return config;
  if (typeof raw.enabled === "boolean") config.enabled = raw.enabled;
  if (isAiLimit(raw.dailyLimit)) config.dailyLimit = raw.dailyLimit;
  if (isAiLimit(raw.userDailyLimit)) config.userDailyLimit = raw.userDailyLimit;
  if (typeof raw.model === "string" && findAiModel(raw.model))
    config.model = raw.model;
  if (typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt))
    config.updatedAt = raw.updatedAt;
  return config;
}

export function parseAiConfigUpdate(
  raw: unknown,
): { ok: true; input: AiConfigUpdate } | { ok: false; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { ok: false, message: "Invalid request body" };
  const body = raw as Record<string, unknown>;
  const input: AiConfigUpdate = {};
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean")
      return { ok: false, message: "enabled must be a boolean" };
    input.enabled = body.enabled;
  }
  for (const key of ["dailyLimit", "userDailyLimit"] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (!isAiLimit(value))
      return {
        ok: false,
        message: `${key} must be a whole number from 0 to ${MAX_AI_DAILY_LIMIT}`,
      };
    input[key] = value;
  }
  if (body.model !== undefined) {
    if (typeof body.model !== "string" || !findAiModel(body.model))
      return { ok: false, message: "Unknown AI model" };
    input.model = body.model;
  }
  if (Object.keys(input).length === 0)
    return { ok: false, message: "No AI setting to change" };
  return { ok: true, input };
}
