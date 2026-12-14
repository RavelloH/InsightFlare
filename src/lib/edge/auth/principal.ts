import type { FilterExpression } from "@/lib/filter-contract/filters";

import type { ApiKeyPrincipal } from "./api-key-auth";
import type { EdgeSessionClaims } from "./session-auth";

export type SiteAccess =
  | { kind: "all" }
  | { kind: "none" }
  | { kind: "restricted"; ids: readonly [string, ...string[]] };
export interface OAuthPrincipal {
  kind: "oauth";
  userId: string;
  grantId: string;
  teamId: string;
  scopes: string[];
  siteIds: string[];
}
export type AnalyticsPrincipal = ApiKeyPrincipal | OAuthPrincipal;
export type AuthenticatedPrincipal =
  AnalyticsPrincipal | ({ kind: "session" } & EdgeSessionClaims);
export function siteAccess(principal: {
  kind?: "oauth" | "apiKey";
  siteIds: readonly string[];
}): SiteAccess {
  const [first, ...rest] = principal.siteIds;
  if (first) return { kind: "restricted", ids: [first, ...rest] };
  if (principal.kind === "oauth" || principal.siteIds.length > 0)
    return { kind: "none" };
  return { kind: "all" };
}
export function includesSite(access: SiteAccess, id: string) {
  return (
    access.kind === "all" ||
    (access.kind === "restricted" && access.ids.includes(id))
  );
}
export const aggregateFields = [
  "geo.country",
  "geo.continent",
  "client.os",
  "client.language",
  "client.browserEngine",
  "client.browser",
  "client.deviceType",
] as const;
export function aggregateFilter(node: FilterExpression): boolean {
  if (node.kind === "not") return aggregateFilter(node.child);
  if (node.kind !== "condition") return node.children.every(aggregateFilter);
  return (
    node.target.kind === "field" &&
    (aggregateFields as readonly string[]).includes(node.target.field) &&
    (node.value === null ||
      typeof node.value !== "object" ||
      (Array.isArray(node.value) &&
        node.value.every((v) => typeof v !== "object")))
  );
}
