import type { Locale } from "@/lib/i18n/config";

export type SiteSection =
  | "insights"
  | "realtime"
  | "pages"
  | "referrers"
  | "sessions"
  | "paths"
  | "campaigns"
  | "attribution"
  | "patterns"
  | "events"
  | "funnels"
  | "goals"
  | "revenue"
  | "visitors"
  | "retention"
  | "geo"
  | "devices"
  | "browsers"
  | "performance"
  | "settings";

export function buildSitePath(
  locale: Locale,
  teamSlug: string,
  siteSlug: string,
  section?: SiteSection,
): string {
  const base = `/${locale}/app/${teamSlug}/${siteSlug}`;
  return section ? `${base}/${section}` : base;
}
