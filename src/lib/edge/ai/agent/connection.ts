import {
  type ChatProviderConfig,
  chatUserDailyLimit,
  normalizeChatProvider,
  SYSTEM_CHAT_PROVIDER_KEY,
} from "@/lib/ai/chat-provider";
import type { ChatConnection } from "@/lib/edge/ai/chat-api";
import { decryptSecret } from "@/lib/edge/auth/secret-encryption";
import { readConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import { SECRET_PURPOSES } from "@/lib/secrets";

export interface AgentConnection {
  connection: ChatConnection;
  dailyLimit: number;
  userDailyLimit: number;
  /** Whether event properties, regions and cities may be read. */
  details: boolean;
}

export function hasAgentBindings(
  env: Env,
): env is Env & Required<Pick<Env, "AI_AGENT_DO" | "AI_LEDGER_DO">> {
  return Boolean(env.AI_AGENT_DO && env.AI_LEDGER_DO);
}

/** Null when the saved key can no longer be decrypted. */
export async function openConnection(
  env: Env,
  config: ChatProviderConfig,
): Promise<ChatConnection | null> {
  const apiKey = await decryptSecret(
    env,
    config.apiKeyEncrypted,
    SECRET_PURPOSES.chatProviderSecretEncryption,
  ).catch(() => null);
  if (!apiKey) return null;
  const { baseUrl, model, maxTokensField } = config;
  return { baseUrl, model, apiKey, maxTokensField };
}

async function readUsable(env: Env): Promise<ChatProviderConfig | null> {
  if (!hasAgentBindings(env)) return null;
  const config = normalizeChatProvider(
    await readConfig(env, SYSTEM_CHAT_PROVIDER_KEY),
  );
  return config?.enabled ? config : null;
}

/** Whether questions can be asked, without touching the key. */
export async function isAgentUsable(env: Env): Promise<boolean> {
  return (await readUsable(env)) !== null;
}

/** Null when the connection is missing, switched off or cannot be decrypted. */
export async function readAgentConnection(
  env: Env,
): Promise<AgentConnection | null> {
  const config = await readUsable(env);
  if (!config) return null;
  const connection = await openConnection(env, config);
  if (!connection) return null;
  return {
    connection,
    dailyLimit: config.dailyLimit,
    userDailyLimit: chatUserDailyLimit(config),
    details: config.shareDetails,
  };
}
