import {
  analyticsFilterRegistry,
  filterIdsForAudience,
} from "@/lib/filter-contract/filter-registry";
import {
  assertFilterAudience,
  type FilterDocument,
} from "@/lib/filter-contract/filters";

/**
 * Carried by conversations in the dashboard, whose user can see events there.
 * It is not an OAuth scope, so no grant or key can ever hold it.
 */
export const EVENT_KEY_FILTER_SCOPE = "internal:event_key_filter";

/** Also only of conversations, where an administrator allowed it. */
export const PLACES_FILTER_SCOPE = "internal:places_filter";

/** API keys retain the existing Team API contract. User grants must not gain
 * private identity/URL fields just because they can read aggregate analytics. */
export function analyticsFilterFieldsForPrincipal(
  principal: {
    readonly kind: "oauth" | "apiKey";
    readonly scopes: readonly string[];
  },
  operation?: "explore",
): ReadonlySet<string> {
  if (principal.kind === "apiKey") return filterIdsForAudience("api-v1");
  const fields = new Set(filterIdsForAudience("public-share"));
  // Event names are already available in aggregate event queries.
  fields.add("event.name");
  if (operation === "explore") {
    fields.add("event.key");
    fields.add("event.source");
  }
  if (principal.scopes.includes(EVENT_KEY_FILTER_SCOPE))
    fields.add("event.key");
  if (principal.scopes.includes(PLACES_FILTER_SCOPE)) {
    fields.add("geo.region");
    fields.add("geo.city");
  }
  if (
    principal.scopes.includes("analytics_detail:read") &&
    principal.scopes.includes("event_schema:read")
  )
    fields.add("event.payload");
  return fields;
}
export function assertAnalyticsFilterAccess(
  document: FilterDocument,
  principal: Parameters<typeof analyticsFilterFieldsForPrincipal>[0],
  operation?: "explore",
): void {
  assertFilterAudience(
    document,
    analyticsFilterRegistry,
    "api-v1",
    analyticsFilterFieldsForPrincipal(principal, operation),
  );
}
