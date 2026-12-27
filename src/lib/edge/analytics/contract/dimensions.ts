import { filterIdsForAudience } from "@/lib/filter-contract/filter-registry";
import type { FilterAudience } from "@/lib/filter-contract/types";

export const CROSS_BREAKDOWN_DIMENSIONS = [
  "page.path",
  "page.title",
  "page.hostname",
  "page.query",
  "page.hash",
  "referrer.domain",
  "referrer.url",
  "utm.source",
  "utm.medium",
  "utm.campaign",
  "utm.term",
  "utm.content",
  "client.browser",
  "browser",
  "client.browserVersion",
  "client.browserEngine",
  "client.os",
  "operatingSystem",
  "client.osVersion",
  "osVersion",
  "client.deviceType",
  "deviceType",
  "client.language",
  "language",
  "client.screenSize",
  "screenSize",
  "geo.country",
  "geo.region",
  "geo.city",
  "geo.continent",
  "geo.timeZone",
  "geo.organization",
  "user.id",
  "user.name",
] as const;

export type CrossBreakdownDimension =
  (typeof CROSS_BREAKDOWN_DIMENSIONS)[number];

const CROSS_BREAKDOWN_DIMENSION_ALIASES: Readonly<Record<string, string>> = {
  browser: "client.browser",
  operatingSystem: "client.os",
  osVersion: "client.osVersion",
  deviceType: "client.deviceType",
  language: "client.language",
  screenSize: "client.screenSize",
};

function canonicalCrossBreakdownField(
  dimension: CrossBreakdownDimension,
): string {
  return CROSS_BREAKDOWN_DIMENSION_ALIASES[dimension] ?? dimension;
}

export function crossBreakdownDimensionsForAudience(
  audience: FilterAudience,
): ReadonlySet<CrossBreakdownDimension> {
  const allowedFields = filterIdsForAudience(audience);
  return new Set(
    CROSS_BREAKDOWN_DIMENSIONS.filter((dimension) =>
      allowedFields.has(canonicalCrossBreakdownField(dimension)),
    ),
  );
}

const ALLOWED_CROSS_BREAKDOWN_BY_AUDIENCE: Readonly<
  Record<FilterAudience, ReadonlySet<CrossBreakdownDimension>>
> = {
  "public-share": crossBreakdownDimensionsForAudience("public-share"),
  "private-dashboard": crossBreakdownDimensionsForAudience("private-dashboard"),
  "api-v1": crossBreakdownDimensionsForAudience("api-v1"),
};

const NORMALIZED_ALLOWED_CROSS_BREAKDOWN_BY_AUDIENCE: Readonly<
  Record<FilterAudience, ReadonlySet<string>>
> = {
  "public-share": new Set(
    [...ALLOWED_CROSS_BREAKDOWN_BY_AUDIENCE["public-share"]].map((dimension) =>
      dimension.toLowerCase(),
    ),
  ),
  "private-dashboard": new Set(
    [...ALLOWED_CROSS_BREAKDOWN_BY_AUDIENCE["private-dashboard"]].map(
      (dimension) => dimension.toLowerCase(),
    ),
  ),
  "api-v1": new Set(
    [...ALLOWED_CROSS_BREAKDOWN_BY_AUDIENCE["api-v1"]].map((dimension) =>
      dimension.toLowerCase(),
    ),
  ),
};

export function isCrossBreakdownDimension(
  value: string,
): value is CrossBreakdownDimension {
  return CROSS_BREAKDOWN_DIMENSIONS.includes(value as CrossBreakdownDimension);
}

export function isCrossBreakdownDimensionAllowedForAudience(
  value: string,
  audience: FilterAudience,
): value is CrossBreakdownDimension {
  return ALLOWED_CROSS_BREAKDOWN_BY_AUDIENCE[audience].has(
    value as CrossBreakdownDimension,
  );
}

export function isNormalizedCrossBreakdownDimensionAllowedForAudience(
  value: string,
  audience: FilterAudience,
): boolean {
  return NORMALIZED_ALLOWED_CROSS_BREAKDOWN_BY_AUDIENCE[audience].has(
    value.trim().toLowerCase(),
  );
}
