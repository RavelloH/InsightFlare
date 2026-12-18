import { isLogDoEnabled, wantsLogDo } from "@/lib/edge/ingest/v2/selection";
import type { Env } from "@/lib/edge/types";

/** Script and wire roll out together. Preflight cannot identify a site. */
export function trackerV7Enabled(env: Env, siteId?: string): boolean {
  if (env.TRACKER_SDK !== "v7") return false;
  if (siteId !== undefined) return wantsLogDo(env, siteId);
  return (
    isLogDoEnabled(env) &&
    (env.INGEST_ENGINE_V2_SITES?.split(",").some((site) => site.trim()) ?? true)
  );
}
