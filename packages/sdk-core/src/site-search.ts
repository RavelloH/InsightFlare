export { SITE_SEARCH_EVENT_NAME } from "./site-search-identifiers";

export const SITE_SEARCH_EVENT_ID = -115;

export const SITE_SEARCH_WITHHELD_PATH = "/__insightflare_path_withheld__";

export const has = (value: object, key: string) =>
  Object.prototype.hasOwnProperty.call(value, key);

export const slug = (s: unknown): s is string =>
  typeof s === "string" &&
  s.length <= 48 &&
  s.trim() === s &&
  /^[a-z][a-z0-9_-]*$/u.test(s);

export function siteSearchProperties(p: Record<string, unknown>): boolean {
  if (
    !Object.keys(p).every((k) =>
      ["method", "state", "searchKey", "resultCount", "query"].includes(k),
    ) ||
    (p.method !== "url" && p.method !== "form" && p.method !== "app") ||
    (has(p, "searchKey") && !slug(p.searchKey)) ||
    (has(p, "query") && (p.method === "url" || !slug(p.query)))
  )
    return false;
  if (p.method === "form" && !has(p, "searchKey")) return false;
  if (!has(p, "resultCount")) return p.state === "unknown";
  return (
    p.method !== "url" &&
    typeof p.resultCount === "number" &&
    Number.isInteger(p.resultCount) &&
    p.resultCount >= 0 &&
    p.resultCount <= 10_000 &&
    p.state === (p.resultCount === 0 ? "no_results" : "results")
  );
}
