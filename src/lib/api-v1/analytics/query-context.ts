import {
  type QueryContext,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import type { AnalyticsPrincipal } from "@/lib/edge/auth/principal";
import { aggregateFields, siteAccess } from "@/lib/edge/auth/principal";
export type ApiV1QueryContextResult =
  | { readonly ok: true; readonly context: QueryContext }
  | {
      readonly ok: false;
      readonly error: "missing_scope" | "site_not_found" | "token_inactive";
    };
/**
 * Converts an authenticated analytics principal to a trusted query context.
 * Untrusted request bodies never participate in subject or policy selection.
 */
export function createApiV1SiteQueryContext(
  principal: AnalyticsPrincipal,
  siteId: string,
): ApiV1QueryContextResult {
  if (!("kind" in principal) && (principal.status ?? "active") !== "active") {
    return { ok: false, error: "token_inactive" };
  }
  if (!principal.scopes.includes("analytics:read")) {
    return { ok: false, error: "missing_scope" };
  }
  const access = siteAccess(principal);
  if (
    access.kind === "none" ||
    (access.kind === "restricted" && !access.ids.includes(siteId))
  ) {
    // Site access intentionally uses not-found semantics for API-key callers.
    return { ok: false, error: "site_not_found" };
  }
  const context = siteQueryContext(siteId, "api-v1");
  if (!("kind" in principal)) return { ok: true, context };
  return {
    ok: true,
    context: {
      ...context,
      policy: {
        ...context.policy,
        revision: context.policy.revision + ":oauth-aggregate-v1",
        allowedOperations: new Set([
          "overview",
          "trend",
          "channels",
          "retention",
          "performance",
          "event-trend",
        ]),
        allowedFilters: new Set(aggregateFields),
        allowedDetails: new Set(),
      },
    },
  };
}
