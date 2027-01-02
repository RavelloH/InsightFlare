import type { RetentionData } from "@/lib/dashboard-api/client/edge";
import { EU_COUNTRIES } from "@/lib/eu-presence";

/** Where `smart` tracking keeps visitor IDs for a day only. */
export function hasDailyVisitorIds(
  identity: RetentionData["visitorIdentity"],
  country: string,
): boolean {
  return identity === "dailyEu" && EU_COUNTRIES.has(country);
}
