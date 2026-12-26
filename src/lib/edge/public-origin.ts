import { readConfig } from "@/lib/edge/system-config";
import type { Env } from "@/lib/edge/types";
import { canonicalOrigin } from "@/lib/instance-origin";

/**
 * The public address from the instance settings, for links that are sent out.
 * Empty when it is not set or cannot be used. It is only ever changed in those
 * settings, as OAuth connections depend on it.
 */
export async function readPublicOrigin(env: Pick<Env, "DB">): Promise<string> {
  try {
    const instance = await readConfig(env as Env, "instance");
    const origin = instance?.publicOrigin;
    return canonicalOrigin(origin) ? origin : "";
  } catch {
    return "";
  }
}
