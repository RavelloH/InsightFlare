import type { Env } from "@/lib/edge/types";

const TESTS_PER_WINDOW = 3;
// The shortest expiry KV accepts.
const WINDOW_SECONDS = 60;

/**
 * Whether one more test may be sent under this key. A few may follow each other,
 * then it takes a minute without one. Best effort, as KV may lag.
 */
export async function takeTestTurn(env: Env, key: string): Promise<boolean> {
  const used = Number((await env.SITE_SETTINGS_KV?.get(key)) ?? 0);
  if (used >= TESTS_PER_WINDOW) return false;
  await env.SITE_SETTINGS_KV?.put(key, String(used + 1), {
    expirationTtl: WINDOW_SECONDS,
  });
  return true;
}
