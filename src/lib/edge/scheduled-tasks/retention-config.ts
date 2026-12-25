import { readConfig, upsertConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import {
  DEFAULT_RETENTION_CONFIG,
  normalizeRetentionConfig,
  RETENTION_CONFIG_KEY,
} from "@/lib/retention";
import type { ScheduledTaskRetentionConfig } from "@/lib/scheduled-tasks";
/**
 * Throws when the settings cannot be read. For deleting data or changing the
 * settings, where the defaults must not stand in for a longer retention.
 */
export async function loadRetentionConfig(
  env: Pick<Env, "DB">,
): Promise<ScheduledTaskRetentionConfig> {
  return normalizeRetentionConfig(await readConfig(env, RETENTION_CONFIG_KEY));
}
export async function readRetentionConfig(
  env: Pick<Env, "DB">,
): Promise<ScheduledTaskRetentionConfig> {
  try {
    return await loadRetentionConfig(env);
  } catch {
    return DEFAULT_RETENTION_CONFIG;
  }
}
export async function writeRetentionConfig(
  env: Pick<Env, "DB">,
  value: ScheduledTaskRetentionConfig,
): Promise<ScheduledTaskRetentionConfig> {
  const normalized = normalizeRetentionConfig(value);
  await upsertConfig(env, RETENTION_CONFIG_KEY, { ...normalized });
  return normalized;
}
