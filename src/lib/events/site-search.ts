import type { SiteSearchConfig } from "@/tracker/next/config";

export { SITE_SEARCH_EVENT_NAME } from "./site-search-identifiers";
export const SITE_SEARCH_EVENT_ID = -115;
export const SITE_SEARCH_WITHHELD_PATH = "/__insightflare_path_withheld__";

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const has = (value: object, key: string) =>
  Object.prototype.hasOwnProperty.call(value, key);
const slug = (s: unknown): s is string =>
  typeof s === "string" &&
  s.length <= 48 &&
  s.trim() === s &&
  /^[a-z][a-z0-9_-]*$/u.test(s);
const term = (s: unknown): s is string =>
  typeof s === "string" &&
  s.trim() === s &&
  /^[a-z]{2,20}(?:[ -][a-z]{2,20}){0,2}$/u.test(s);
const path = (s: unknown): s is string =>
  typeof s === "string" &&
  s.length <= 160 &&
  s.trim() === s &&
  /^\/(?:[A-Za-z0-9_~-]+\/)*[A-Za-z0-9_~-]*$/u.test(s) &&
  s !== SITE_SEARCH_WITHHELD_PATH;

function unique<T>(values: readonly T[]) {
  return new Set(values).size === values.length;
}

export function isSiteSearchConfig(input: unknown): input is SiteSearchConfig {
  if (
    !record(input) ||
    Object.keys(input).length !== 3 ||
    !has(input, "searchKeys") ||
    !has(input, "routes") ||
    !has(input, "terms")
  )
    return false;
  const { searchKeys, routes, terms } = input;
  if (
    !Array.isArray(searchKeys) ||
    searchKeys.length > 24 ||
    !searchKeys.every(slug) ||
    !unique(searchKeys) ||
    !Array.isArray(routes) ||
    routes.length > 12 ||
    !Array.isArray(terms) ||
    terms.length > 24
  )
    return false;
  const paths = new Set<string>();
  for (const route of routes) {
    if (
      !record(route) ||
      !Object.keys(route).every((k) =>
        ["path", "mode", "queryKeys", "searchKey"].includes(k),
      ) ||
      !path(route.path) ||
      paths.has(route.path) ||
      (route.mode !== "url" && route.mode !== "app") ||
      !Array.isArray(route.queryKeys) ||
      route.queryKeys.length > 4 ||
      (route.mode === "url" && route.queryKeys.length === 0) ||
      !route.queryKeys.every(slug) ||
      !unique(route.queryKeys) ||
      (has(route, "searchKey") &&
        (!slug(route.searchKey) || !searchKeys.includes(route.searchKey)))
    )
      return false;
    paths.add(route.path);
  }
  const termsSeen = new Set<string>();
  for (const entry of terms) {
    if (
      !record(entry) ||
      Object.keys(entry).length !== 2 ||
      !has(entry, "term") ||
      !has(entry, "alias") ||
      !term(entry.term) ||
      !slug(entry.alias) ||
      !/^[a-z]{2,20}(?:_[a-z]{2,20}){0,2}$/u.test(entry.alias) ||
      termsSeen.has(entry.term)
    )
      return false;
    termsSeen.add(entry.term);
  }
  return true;
}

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

export function acceptsSiteSearch(
  config: SiteSearchConfig | false | undefined,
  input: unknown,
): boolean {
  return (
    !!config &&
    record(input) &&
    siteSearchProperties(input) &&
    (!has(input, "searchKey") ||
      config.searchKeys.includes(input.searchKey as string)) &&
    (!has(input, "query") ||
      config.terms.some(({ alias }) => alias === input.query)) &&
    (input.method !== "url" ||
      config.routes.some(
        (route) => route.mode === "url" && route.searchKey === input.searchKey,
      ))
  );
}
