import type { Env } from "@/lib/edge/types";

/** One object for each user, found by the ID of the account. */
export function conversationsOf(
  env: Required<Pick<Env, "AI_AGENT_DO">>,
  userId: string,
) {
  return env.AI_AGENT_DO.get(env.AI_AGENT_DO.idFromName(userId));
}
