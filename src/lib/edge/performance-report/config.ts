import {
  AUTOMATIC_ISSUE_FEEDBACK_CONFIG_KEY,
  type AutomaticIssueFeedbackConfig,
} from "@/lib/automatic-issue-feedback-config";
import { createDatabaseRuntime } from "@/lib/db";
import { upsertConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";

export async function readAutomaticIssueFeedbackConfig(
  env: Env,
): Promise<AutomaticIssueFeedbackConfig> {
  let enabled = true;
  let reason: AutomaticIssueFeedbackConfig["reason"] = "enabled";
  try {
    const row = await createDatabaseRuntime(env.DB).first<{
      value_json: string;
    }>({
      sql: "SELECT value_json FROM configs WHERE config_key = ?",
      bindings: [AUTOMATIC_ISSUE_FEEDBACK_CONFIG_KEY],
      tag: "system.configs.performance_reporting",
    });
    if (row !== null && row !== undefined) {
      try {
        const value: unknown = JSON.parse(row.value_json);
        if (
          !value ||
          typeof value !== "object" ||
          Array.isArray(value) ||
          Object.keys(value).length !== 1 ||
          !("enabled" in value) ||
          typeof value.enabled !== "boolean"
        )
          throw new Error("invalid_config");
        enabled = value.enabled;
      } catch {
        enabled = false;
        reason = "invalid_config";
      }
    }
  } catch {
    enabled = false;
    reason = "config_read_failed";
  }
  if (reason === "enabled") {
    if (!enabled) reason = "disabled";
    else if (env.DEMO_MODE === "1" || import.meta.env.VITE_DEMO_MODE === "1")
      reason = "demo";
    else if (
      env.DISABLE_AUTOMATIC_ISSUE_FEEDBACK === "1" ||
      env.DISABLE_PERFORMANCE_REPORTING === "1" ||
      env.INSIGHTFLARE_E2E === "1"
    )
      reason = "environment_disabled";
  }
  return { enabled, effective: reason === "enabled", reason };
}

export async function writeAutomaticIssueFeedbackConfig(
  env: Env,
  enabled: boolean,
) {
  await upsertConfig(env, AUTOMATIC_ISSUE_FEEDBACK_CONFIG_KEY, { enabled });
  return readAutomaticIssueFeedbackConfig(env);
}
