import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  isAgentUsable,
  readAgentConnection,
} from "@/lib/edge/ai/agent/connection";
import { encryptSecret } from "@/lib/edge/auth/secret-encryption";
import { readConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import { SECRET_PURPOSES } from "@/lib/secrets";

vi.mock("@/lib/edge/system-config", () => ({ readConfig: vi.fn() }));

const env = {
  MAIN_SECRET: "m".repeat(48),
  AI_AGENT_DO: {},
  AI_LEDGER_DO: {},
} as unknown as Env;

describe("readAgentConnection", () => {
  let config: Record<string, unknown>;
  beforeEach(async () => {
    config = {
      enabled: true,
      baseUrl: "https://api.example.com/v1",
      model: "model",
      apiKeyEncrypted: await encryptSecret(
        env,
        "sk-1",
        SECRET_PURPOSES.chatProviderSecretEncryption,
      ),
      maxTokensField: "max_completion_tokens",
      dailyLimit: 1000,
      userDailyLimit: null,
    };
    vi.mocked(readConfig).mockImplementation(async () => config);
  });

  it("returns the key and the limits", async () => {
    expect(await isAgentUsable(env)).toBe(true);
    expect(await readAgentConnection(env)).toEqual({
      connection: {
        baseUrl: "https://api.example.com/v1",
        model: "model",
        apiKey: "sk-1",
        maxTokensField: "max_completion_tokens",
      },
      dailyLimit: 1000,
      userDailyLimit: 250,
      details: false,
    });
  });

  it("is null when it cannot be used", async () => {
    expect(await readAgentConnection({ ...env, AI_AGENT_DO: undefined })).toBe(
      null,
    );
    // The secret of the deployment was changed after the key was saved.
    expect(
      await readAgentConnection({ ...env, MAIN_SECRET: "n".repeat(48) }),
    ).toBe(null);
    config.enabled = false;
    expect(await isAgentUsable(env)).toBe(false);
    expect(await readAgentConnection(env)).toBe(null);
  });
});
