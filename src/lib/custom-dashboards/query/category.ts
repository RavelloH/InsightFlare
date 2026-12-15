import { eventDisplayLabel } from "@/lib/dashboard/event-display";
import type { OverviewTableRow } from "@/lib/dashboard-api/contract/types";

/**
 * Dimensions with a private breakdown endpoint, keyed by the dimension id
 * stored in `semanticParams.dimension`. Rows carry views/sessions/visitors.
 */
export const CATEGORY_DIMENSIONS = {
  "page.path": "overview-page-path",
  "page.title": "overview-page-title",
  "page.hostname": "overview-page-hostname",
  "page.entry": "overview-page-entry",
  "page.exit": "overview-page-exit",
  "source.domain": "overview-source-domain",
  "source.link": "overview-source-link",
  "source.channel": "overview-source-channel",
  "client.browser": "overview-client-browser",
  "client.osVersion": "overview-client-os-version",
  "client.deviceType": "overview-client-device-type",
  "client.language": "overview-client-language",
  "client.screenSize": "overview-client-screen-size",
  "geo.country": "overview-geo-country",
  "geo.region": "overview-geo-region",
  "geo.city": "overview-geo-city",
  "geo.continent": "overview-geo-continent",
  "geo.timezone": "overview-geo-timezone",
  "geo.organization": "overview-geo-organization",
  "event.name": "events-compare-name",
} as const;
export type CategoryDimension = keyof typeof CATEGORY_DIMENSIONS;

/**
 * Event breakdowns are only served with a reference period (the private
 * contract rejects them otherwise); cards read the current-period columns.
 */
export function categoryRequestsComparison(
  dimension: CategoryDimension,
): boolean {
  return dimension.startsWith("event.");
}

/**
 * Team sources break down by member site, read from the team snapshot
 * instead of a site endpoint; no other dimension applies to a team.
 */
export const TEAM_SITE_DIMENSION = "site";

export function isTeamSiteDimension(value: unknown): value is "site" {
  return value === TEAM_SITE_DIMENSION;
}

export function isCategoryDimension(
  value: unknown,
): value is CategoryDimension {
  return typeof value === "string" && Object.hasOwn(CATEGORY_DIMENSIONS, value);
}

/** Breakdown measure for a definition; only additive row counts qualify. */
const CATEGORY_MEASURES: Record<string, "views" | "visitors" | "sessions"> = {
  "traffic.views": "views",
  "traffic.visitors": "visitors",
  "traffic.sessions": "sessions",
  // Event breakdown rows count events in `views`.
  "event.count": "views",
};

/** Dimensions a definition can be broken down by for a source kind. */
export function dimensionsFor(
  definitionId: string,
  sourceKind: "site" | "team" | "sites" = "site",
): string[] {
  if (sourceKind === "team")
    return categoryMeasure(definitionId) && definitionId !== "event.count"
      ? [TEAM_SITE_DIMENSION]
      : [];
  const all = Object.keys(CATEGORY_DIMENSIONS) as CategoryDimension[];
  if (definitionId === "event.count") return ["event.name"];
  return categoryMeasure(definitionId)
    ? all.filter(
        (dimension) =>
          dimension !== "event.name" &&
          (definitionId !== "traffic.sessions" ||
            (dimension !== "source.domain" && dimension !== "source.link")),
      )
    : [];
}

/** These dimensions group each filtered visit once in the ordinary dimension reader. */
export function supportsFullViewDistribution(
  dimension: CategoryDimension,
): boolean {
  return (
    dimension.startsWith("client.") ||
    dimension.startsWith("geo.") ||
    dimension === "page.path" ||
    dimension === "page.title" ||
    dimension === "page.hostname" ||
    dimension === "source.channel"
  );
}

export function categoryMeasure(
  definitionId: string,
): "views" | "visitors" | "sessions" | undefined {
  return CATEGORY_MEASURES[definitionId];
}

export interface CategoryItem {
  /** Stable dimension key used for alignment and filter actions. */
  readonly key: string;
  readonly label: string;
  readonly value: number;
}

export interface CategorySeries {
  readonly dimension: CategoryDimension | "site";
  readonly items: readonly CategoryItem[];
  /** Whether more rows exist beyond the requested top-N. */
  readonly truncated: boolean;
  /** Count of all filtered visits before the page/empty-category cutoff. */
  readonly totalViews?: number;
}

/**
 * Category counts can overlap (especially distinct visitors/sessions).
 * A truncated page never supplies a whole-population denominator.
 * Only a complete member-site breakdown is a known partition of the
 * dashboard's sum-of-site-counts measure.
 */
export function categoryShareBasis(
  series: CategorySeries | null,
): "site-total" | "all-views" | "returned-counts" {
  if (series?.dimension === "site" && !series.truncated) return "site-total";
  if (series?.totalViews !== undefined) return "all-views";
  return "returned-counts";
}

/** One shared projection for all percentage renderers. Missing categories
 * contribute to Other only if the server returned a proven denominator. */
export function categorySlices(
  series: CategorySeries | null,
  maxNamed: number,
  otherLabel: string,
) {
  const items = series?.items ?? [];
  const returned = items.reduce((sum, item) => sum + item.value, 0);
  const total = series?.totalViews ?? returned;
  if (!Number.isFinite(total) || total <= 0 || total < returned) return [];
  const head = items.slice(0, maxNamed);
  const rest = Math.max(
    0,
    total - head.reduce((sum, item) => sum + item.value, 0),
  );
  let otherKey = "__other";
  const keys = new Set(items.map((item) => item.key));
  while (keys.has(otherKey)) otherKey += "_";
  return [
    ...head.map((item) => ({ ...item, synthetic: false })),
    ...(rest > 0
      ? [{ key: otherKey, label: otherLabel, value: rest, synthetic: true }]
      : []),
  ].map((item) => ({ ...item, share: item.value / total }));
}

export function projectCategory(
  dimension: CategoryDimension,
  definitionId: string,
  rows: readonly OverviewTableRow[],
  hasMore: boolean,
  totalViews?: number,
): CategorySeries | null {
  const measure = categoryMeasure(definitionId);
  if (!measure) return null;
  const items = rows.map((row) => ({
    key: row.key ?? row.value ?? row.label,
    // Event names show the plain name plus a system marker, never the
    // identity key; the key itself stays the stable alignment key.
    label:
      dimension === "event.name"
        ? eventDisplayLabel(row.label, row.kind)
        : row.label,
    value: row[measure],
  }));
  const sum = items.reduce((total, item) => total + item.value, 0);
  return {
    dimension,
    items,
    truncated: hasMore,
    ...(definitionId === "traffic.views" &&
    supportsFullViewDistribution(dimension) &&
    totalViews !== undefined &&
    Number.isSafeInteger(totalViews) &&
    totalViews >= sum &&
    items.every((item) => Number.isSafeInteger(item.value) && item.value >= 0)
      ? { totalViews }
      : {}),
  };
}
