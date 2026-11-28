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
    ? all.filter((dimension) => dimension !== "event.name")
    : [];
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
  readonly dimension: CategoryDimension;
  readonly items: readonly CategoryItem[];
  /** Whether more rows exist beyond the requested top-N. */
  readonly truncated: boolean;
}

export function projectCategory(
  dimension: CategoryDimension,
  definitionId: string,
  rows: readonly OverviewTableRow[],
  hasMore: boolean,
): CategorySeries | null {
  const measure = categoryMeasure(definitionId);
  if (!measure) return null;
  return {
    dimension,
    items: rows.map((row) => ({
      key: row.key ?? row.value ?? row.label,
      label: row.label,
      value: row[measure],
    })),
    truncated: hasMore,
  };
}
