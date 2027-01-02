import type { RetentionData } from "@/lib/dashboard-api/client/edge";

// Where `smart` tracking keeps visitor IDs for a day only.
const EU_COUNTRIES = new Set(
  "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split(
    " ",
  ),
);

export function hasDailyVisitorIds(
  identity: RetentionData["visitorIdentity"],
  country: string,
): boolean {
  return identity === "dailyEu" && EU_COUNTRIES.has(country);
}
