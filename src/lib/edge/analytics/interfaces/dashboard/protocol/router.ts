import {
  isNormalizedCrossBreakdownDimensionAllowedForAudience,
  type QueryOperation,
} from "@/lib/edge/analytics/contract";

/** Protocol route exposure. Query execution belongs to the three adapters. */
export const PUBLIC_QUERY_PATHS = [
  "overview",
  "trend",
  "pages",
  "pages-dashboard",
  "referrers",
  "retention",
  "performance",
  "countries",
  "filter-values",
  "event-types",
  "overview-page-path",
  "overview-page-title",
  "overview-page-hostname",
  "overview-page-entry",
  "overview-page-exit",
  "overview-source-domain",
  "overview-source-channel",
  "overview-client-browser",
  "overview-client-os-version",
  "overview-client-device-type",
  "overview-client-language",
  "overview-client-screen-size",
  "overview-geo-country",
  "overview-geo-continent",
  "overview-geo-timezone",
  "overview-geo-points",
  "browser-trend",
  "browser-engine-trend",
  "browser-version-breakdown",
  "browser-cross-breakdown",
  "client-cross-breakdown",
  "browser-radar",
  "referrer-radar",
  "referrer-dimension-trend",
  "referrer-channel-dimension-trend",
  "client-dimension-trend",
  "utm-dimension-trend",
  "utm-source",
  "utm-medium",
  "utm-campaign",
  "utm-term",
  "utm-content",
] as const;

export const DASHBOARD_QUERY_PATHS = [
  ...PUBLIC_QUERY_PATHS,
  "overview-geo-region",
  "overview-geo-city",
  "overview-geo-organization",
  "events-compare-name",
  "events-compare-path",
  "events-compare-title",
  "events-compare-hostname",
  "events-summary",
  "revenue-report",
  "revenue-breakdown",
  "revenue-distribution",
  "revenue-orders",
  "attribution-report",
  "attribution-paths",
  "session-paths",
  "traffic-patterns",
  "events-trend",
  "events-records",
  "event-type-fields",
  "event-type-field-values",
  "event-type-context",
  "event-type-detail",
  "event-record-detail",
  "journey-event-detail",
  "visitor-events",
  "visitor-sessions",
  "session-events",
  "sessions",
  "session-detail",
  "visitor-detail",
  "visitors",
  "funnels",
  "goal-summary",
  "goal-timeseries",
  "team-dashboard",
] as const;

const publicDashboardQueryPaths = new Set<string>([
  ...PUBLIC_QUERY_PATHS,
  "referrer-summary",
]);
export function isPublicDashboardQueryPath(pathname: string): boolean {
  return publicDashboardQueryPaths.has(pathname);
}

const PUBLIC_HIDDEN_FILTER_PARAMS = new Set(["query", "sourceLink"]);
const PUBLIC_HIDDEN_FILTER_OPTION_KEYS = new Set(["sourceLink"]);

export interface PublicQueryPolicyDecision {
  readonly allowed: boolean;
  readonly url: URL;
}

/**
 * Public sharing policy runs in the public protocol adapter before any source
 * reader is selected. Detailed filter semantics remain a future concern.
 */
export function applyPublicQueryPolicy(url: URL): PublicQueryPolicyDecision {
  const filterKey = url.searchParams.get("filterKey")?.trim();
  const dimensions = [
    ...url.searchParams.getAll("primaryDimension"),
    ...url.searchParams.getAll("secondaryDimension"),
  ];
  const requestsHiddenFilter = [...PUBLIC_HIDDEN_FILTER_PARAMS].some((key) =>
    url.searchParams.has(key),
  );
  const requestsHiddenDimension = dimensions.some(
    (dimension) =>
      !isNormalizedCrossBreakdownDimensionAllowedForAudience(
        dimension,
        "public-share",
      ),
  );
  if (
    requestsHiddenFilter ||
    (filterKey !== undefined &&
      PUBLIC_HIDDEN_FILTER_OPTION_KEYS.has(filterKey)) ||
    requestsHiddenDimension
  ) {
    return { allowed: false, url };
  }
  if (!url.searchParams.has("details") && !url.searchParams.has("fullUrl")) {
    return { allowed: true, url };
  }
  const sanitizedUrl = new URL(url);
  sanitizedUrl.searchParams.delete("details");
  sanitizedUrl.searchParams.delete("fullUrl");
  return { allowed: true, url: sanitizedUrl };
}

export function operationForQueryRoute(pathname: string): QueryOperation {
  if (pathname === "overview") return "overview";
  if (pathname === "trend") return "trend";
  if (pathname === "pages") return "pages";
  if (pathname === "pages-dashboard") return "pages-dashboard";
  if (pathname === "referrers") return "referrers";
  if (pathname === "referrer-summary") return "referrers";
  if (pathname === "filter-values") return "filter-values";
  if (pathname === "overview-geo-points") return "geo-points";
  if (pathname === "retention") return "retention";
  if (pathname === "performance") return "performance";
  if (pathname === "funnels") return "funnel-analysis";
  if (pathname === "goal-summary") return "goal-summary";
  if (pathname === "goal-timeseries") return "goal-timeseries";
  if (pathname === "team-dashboard") return "team-dashboard";
  if (pathname === "events-summary") return "event-summary";
  if (pathname === "revenue-report") return "revenue-report";
  if (pathname === "revenue-breakdown") return "revenue-breakdown";
  if (pathname === "revenue-distribution") return "revenue-distribution";
  if (pathname === "revenue-orders") return "revenue-orders";
  if (pathname === "attribution-report") return "attribution-report";
  if (pathname === "attribution-paths") return "attribution-paths";
  if (pathname === "session-paths") return "session-paths";
  if (pathname === "traffic-patterns") return "traffic-patterns";
  if (pathname === "events-trend") return "event-trend";
  if (pathname === "event-types") return "event-types";
  if (pathname === "event-type-detail") return "event-type-detail";
  if (pathname === "event-type-fields") return "event-fields";
  if (pathname === "event-type-field-values") return "event-field-values";
  if (pathname === "event-type-context") return "event-context";
  if (pathname === "events-records") return "event-records";
  if (pathname === "event-record-detail") return "event-record-detail";
  if (pathname === "journey-event-detail") return "journey-event-detail";
  if (pathname === "visitor-events") return "visitor-events";
  if (pathname === "visitor-sessions") return "visitor-sessions";
  if (pathname === "session-events") return "session-events";
  if (pathname === "visitors") return "visitors";
  if (pathname === "visitor-detail") return "visitor-detail";
  if (pathname === "sessions") return "sessions";
  if (pathname === "session-detail") return "session-detail";
  if (pathname.includes("radar") || pathname === "browser-version-breakdown")
    return "radar";
  if (pathname.includes("cross-breakdown")) return "cross-dimension";
  if (pathname.includes("trend")) return "share-trend";
  if (pathname === "overview-source-channel") return "channels";
  if (pathname.startsWith("overview-source-")) return "referrers";
  return "dimension";
}
