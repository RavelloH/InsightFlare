import type { Env } from "@/lib/edge/types";

/** V2 is the default; an explicit V1 or invalid value keeps the legacy engine. */
export function isLogDoEnabled(env: Pick<Env, "INGEST_ENGINE">): boolean {
  return env.INGEST_ENGINE === undefined || env.INGEST_ENGINE === "v2";
}

/** An absent allowlist means all named sites; an empty one selects none. */
export function wantsLogDo(
  env: Pick<Env, "INGEST_ENGINE" | "INGEST_ENGINE_V2_SITES">,
  siteId: string,
): boolean {
  if (!isLogDoEnabled(env) || !siteId) return false;
  const configured = env.INGEST_ENGINE_V2_SITES;
  if (configured === undefined) return true;
  const sites = configured.split(",").map((s) => s.trim());
  return sites.includes("*") || sites.includes(siteId);
}
