import type { Env } from "@/lib/edge/types";

/** Explicit operational switch; absent allowlist means all named sites. */
export function wantsLogDo(
  env: Pick<Env, "INGEST_ENGINE" | "INGEST_ENGINE_V2_SITES">,
  siteId: string,
): boolean {
  if (env.INGEST_ENGINE !== "v2" || !siteId) return false;
  const configured = env.INGEST_ENGINE_V2_SITES;
  if (configured === undefined) return true;
  const sites = configured.split(",").map((s) => s.trim());
  return sites.includes("*") || sites.includes(siteId);
}
