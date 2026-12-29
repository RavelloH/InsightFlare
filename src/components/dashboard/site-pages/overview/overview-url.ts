export function sanitizeHostname(value: string): string {
  return value
    .trim()
    .replace(/^[a-z][a-z\d+\-.]*:\/\//i, "")
    .replace(/\/+.*$/, "");
}

/**
 * The address of a stored page path on the site. Paths come from visitors, so
 * one such as `//other.example/` must not be read as another host.
 */
export function sitePageUrl(hostname: string, pagePath: string): URL {
  const url = new URL(`https://${hostname}`);
  url.pathname = pagePath;
  return url;
}

export { toAbsoluteHttpsUrl } from "@/lib/dashboard/url-display";
export { resolveFaviconUrlForLabel } from "@insightflare/product-ui/site-icon";

export function leadingLabelLetter(value: string): string {
  const normalized = value.trim();
  if (!normalized) return "?";
  return normalized.slice(0, 1).toUpperCase();
}
