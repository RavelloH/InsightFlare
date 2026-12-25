import type { FieldPrivacy } from "./privacy";
import { QUERY_MAX_LENGTH } from "./privacy";

export { SITE_SEARCH_EVENT_NAME } from "./site-search-identifiers";

export const SITE_SEARCH_EVENT_ID = -115;

export const SITE_SEARCH_METHODS = ["url", "form", "input", "app"] as const;

export type SiteSearchMethod = (typeof SITE_SEARCH_METHODS)[number];

export const SITE_SEARCH_FIELDS = {
  query: "userInput",
  method: "fact",
  resultCount: "fact",
} as const satisfies Record<string, FieldPrivacy>;

export function siteSearchProperties(p: Record<string, unknown>): boolean {
  const { query, method, resultCount } = p;
  return (
    Object.keys(p).every((key) =>
      Object.prototype.hasOwnProperty.call(SITE_SEARCH_FIELDS, key),
    ) &&
    (SITE_SEARCH_METHODS as readonly unknown[]).includes(method) &&
    (query === undefined ||
      (typeof query === "string" &&
        !!query.trim() &&
        Array.from(query).length <= QUERY_MAX_LENGTH)) &&
    (resultCount === undefined ||
      (Number.isSafeInteger(resultCount) && (resultCount as number) >= 0))
  );
}
