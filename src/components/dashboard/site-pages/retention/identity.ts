import type { RetentionData } from "@/lib/dashboard-api/client/edge";
import type { CalendarGranularity } from "@/lib/edge/analytics/contract/types";
import type { AppMessages } from "@/lib/i18n/messages";

// Where `smart` tracking keeps visitor IDs for a day only.
const EU_COUNTRIES = new Set(
  "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split(
    " ",
  ),
);

/** What daily visitor IDs hide from periods of a day or longer. */
export function retentionIdentityNotice(
  identity: RetentionData["visitorIdentity"],
  granularity: CalendarGranularity,
  labels: AppMessages["retention"],
): string | null {
  if (granularity === "minute" || granularity === "hour") return null;
  if (identity === "daily") return labels.identityDaily;
  return identity === "dailyEu" ? labels.identityDailyEu : null;
}

export function hasDailyVisitorIds(
  identity: RetentionData["visitorIdentity"],
  country: string,
): boolean {
  return identity === "dailyEu" && EU_COUNTRIES.has(country);
}
