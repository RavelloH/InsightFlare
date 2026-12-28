export const PAGE_DETAIL_QUERY_PARAM = "pagePath";

/**
 * The page path to open details for, or null when it is not a rooted path.
 *
 * Visits keep the path exactly as the browser reported it, and details are read
 * with an exact match on it. `/docs/` and `/docs` are two pages, so a trailing
 * or repeated slash must stay.
 */
export function normalizePagePath(
  value: string | null | undefined,
): string | null {
  const path = String(value ?? "").trim();
  return path.startsWith("/") ? path : null;
}

export function slugifyPagePath(value: string): string {
  const normalized = normalizePagePath(value);
  if (!normalized) return "page";
  if (normalized === "/") return "home";

  const slug = normalized
    .slice(1)
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();

  return slug || "page";
}
