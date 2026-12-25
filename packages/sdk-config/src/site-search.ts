import { excludesPath } from "@insightflare/sdk-core/privacy";

export interface SiteSearchConfig {
  /** Query parameters that carry a search term; the first with a value wins. */
  params: string[];
  recordQuery: boolean;
  /** Searches typed into a search box without submitting a form. */
  instant: boolean;
  /** Exact paths, or with a trailing slash everything below. */
  excludePaths: string[];
}

export const DEFAULT_SITE_SEARCH: SiteSearchConfig = {
  params: ["q", "query", "search", "searchword", "keyword", "keywords", "s"],
  recordQuery: true,
  instant: true,
  excludePaths: [],
};

const list = (value: unknown, pattern: RegExp) =>
  Array.isArray(value) &&
  value.length <= 32 &&
  new Set(value).size === value.length &&
  value.every((item) => typeof item === "string" && pattern.test(item));

export const validSearchParams = (value: unknown) =>
  list(value, /^[^\s&=?#]{1,64}$/u);

export const validExcludePaths = (value: unknown) =>
  list(value, /^\/[^\s?#]{0,511}$/u);

export function isSiteSearchConfig(input: unknown): input is SiteSearchConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const config = input as Record<string, unknown>;
  return (
    Object.keys(config).length === 4 &&
    validSearchParams(config.params) &&
    typeof config.recordQuery === "boolean" &&
    typeof config.instant === "boolean" &&
    validExcludePaths(config.excludePaths)
  );
}

/** Apply the site's settings again to what a page sent, which may still run an
 * older script. Undefined when the search must not be recorded. */
export function permittedSiteSearch(
  config: SiteSearchConfig | false | undefined,
  pathname: unknown,
  properties: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (
    !config ||
    typeof pathname !== "string" ||
    excludesPath(config.excludePaths, pathname) ||
    (properties.method === "input" && !config.instant)
  )
    return;
  if (config.recordQuery) return properties;
  const { query: _, ...rest } = properties;
  return rest;
}
