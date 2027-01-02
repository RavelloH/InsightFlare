import type { VisitorIdentity } from "@/lib/dashboard/visitor-identity";
import { readSiteTrackingConfig } from "@/lib/edge/sites/settings-store";
import type { Env } from "@/lib/edge/types";

const BY_STRENGTH = {
  strong: "persistent",
  smart: "dailyEu",
  weak: "daily",
} as const;

/** Limits what a report can see; left out when the settings cannot be read. */
export async function visitorIdentityField(
  env: Env,
  siteId: string,
): Promise<{ visitorIdentity?: VisitorIdentity }> {
  const tracking = await readSiteTrackingConfig(env, siteId).catch(() => null);
  return tracking
    ? { visitorIdentity: BY_STRENGTH[tracking.trackingStrength] }
    : {};
}
