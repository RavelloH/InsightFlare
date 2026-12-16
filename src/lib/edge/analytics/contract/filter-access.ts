import {
  analyticsFilterRegistry,
  filterIdsForAudience,
} from "@/lib/filter-contract/filter-registry";
import {
  assertFilterAudience,
  type FilterDocument,
} from "@/lib/filter-contract/filters";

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
