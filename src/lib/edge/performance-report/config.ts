import { createDatabaseRuntime } from "@/lib/db";
import { upsertConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import {
  PERFORMANCE_REPORTING_CONFIG_KEY,
  type PerformanceReportingConfig,
} from "@/lib/performance-reporting-config";

export async function readPerformanceReportingConfig(
  env: Env,
): Promise<PerformanceReportingConfig> {
  const receiverReady =
    env.INSIGHTFLARE_PERFORMANCE_REPORTING_RECEIVER_READY === "1";
  let enabled = true;
  let reason: PerformanceReportingConfig["reason"] = "enabled";
  try {
    const row = await createDatabaseRuntime(env.DB).first<{
      value_json: string;
    }>({
      sql: "SELECT value_json FROM configs WHERE config_key = ?",
      bindings: [PERFORMANCE_REPORTING_CONFIG_KEY],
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
      env.DISABLE_PERFORMANCE_REPORTING === "1" ||
      env.INSIGHTFLARE_E2E === "1"
    )
      reason = "environment_disabled";
    else if (!receiverReady) reason = "receiver_not_ready";
  }
  return { enabled, effective: reason === "enabled", receiverReady, reason };
}

export async function writePerformanceReportingConfig(
  env: Env,
  enabled: boolean,
) {
  await upsertConfig(env, PERFORMANCE_REPORTING_CONFIG_KEY, { enabled });
  return readPerformanceReportingConfig(env);
}
