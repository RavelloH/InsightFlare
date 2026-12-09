export function sanitizeHostname(value: string): string {
  return value
    .trim()
    .replace(/^[a-z][a-z\d+\-.]*:\/\//i, "")
    .replace(/\/+.*$/, "");
}

export { toAbsoluteHttpsUrl } from "@/lib/dashboard/url-display";
export { resolveFaviconUrlForLabel } from "@insightflare/product-ui/site-icon";

export function leadingLabelLetter(value: string): string {
  const normalized = value.trim();
  if (!normalized) return "?";
  return normalized.slice(0, 1).toUpperCase();
}
