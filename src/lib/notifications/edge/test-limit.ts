import type { Env } from "@/lib/edge/types";

const TESTS_PER_WINDOW = 3;
// The shortest expiry KV accepts.
const WINDOW_SECONDS = 60;

/**
 * Whether one more test may be sent under all of these keys. A few may follow
 * each other, then it takes a minute without one. Best effort, as KV may lag.
 */
async function takeTurns(
  env: Env,
  limits: ReadonlyArray<readonly [key: string, most: number]>,
): Promise<boolean> {
  const used = await Promise.all(
    limits.map(async ([key]) =>
      Number((await env.SITE_SETTINGS_KV?.get(key)) ?? 0),
    ),
  );
  if (limits.some(([, most], index) => used[index]! >= most)) return false;
  await Promise.all(
    limits.map(async ([key], index) =>
      env.SITE_SETTINGS_KV?.put(key, String(used[index]! + 1), {
        expirationTtl: WINDOW_SECONDS,
      }),
    ),
  );
  return true;
}

export const takeTestTurn = (env: Env, key: string) =>
  takeTurns(env, [[key, TESTS_PER_WINDOW]]);

/**
 * A connection test counts against who asks, where it is asked from and where it
 * goes, so that another channel is no way around the limit.
 */
export async function takeConnectionTestTurn(
  env: Env,
  {
    userId,
    teamId,
    target,
  }: { userId: string; teamId: string | null; target: string },
): Promise<boolean> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(target),
  );
  const hash = Array.from(new Uint8Array(digest, 0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return takeTurns(env, [
    [`notification-test:user:${userId}`, 5],
    teamId
      ? [`notification-test:team:${teamId}`, 10]
      : ["notification-test:instance", 30],
    [`notification-test:target:${hash}`, 1],
  ]);
}
