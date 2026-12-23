import type { TimeWindow } from "@/lib/dashboard/query-state";
import type {
  DashboardFilterOption,
  OverviewClientDimensionTabsData as OverviewClientDimensionTabsResponse,
  OverviewGeoDimensionTabsData as OverviewGeoDimensionTabsResponse,
  OverviewTabData,
  PagesDashboardData,
  PagesData,
} from "@/lib/dashboard-api/client/edge";
import type { PagesDashboardMetric } from "@/lib/dashboard-api/contract/types/pages";
import type { JourneyAnalysisContext } from "@/lib/edge/analytics/contract";
import type {
  AnalyticsFilterFieldId,
  FilterDocument,
} from "@/lib/filter-contract";
export type DashboardFilterOptionData = DashboardFilterOption;
export type PageCardTabsData = NonNullable<PagesData["tabs"]>;
export type OverviewClientDimensionTabsData =
  OverviewClientDimensionTabsResponse["tabs"];
export type OverviewGeoDimensionTabsData =
  OverviewGeoDimensionTabsResponse["tabs"];
export type OverviewTabRows = OverviewTabData["data"]["items"];
export type OverviewTabCollection = OverviewTabData["data"];
export type OverviewGeoTabRows = Array<{
  value: string;
  label: string;
  views: number;
  sessions: number;
  visitors: number;
  key?: string;
  reference?: {
    views: number;
    sessions: number;
    visitors: number;
  };
  change?: {
    views: { absolute: number; relative: number | null };
    sessions: { absolute: number; relative: number | null };
    visitors: { absolute: number; relative: number | null };
  };
}>;
export type PagesDashboardRows = PagesDashboardData["data"]["items"];
export type PagesDashboardRow = PagesDashboardRows[number];
export type SortDirection = "asc" | "desc";
export type VisitorListSortKey =
  "firstSeenAt" | "lastSeenAt" | "sessions" | "views";
export type SessionListSortKey = "startedAt" | "durationMs" | "views";
export type { JourneyAnalysisContext };
export type EventRecordSortKey = "occurredAt" | "eventName" | "pathname";
export type RetentionGranularity = TimeWindow["interval"];
export type PrivateRequestParams = Record<string, string | number>;
export type PrivateReadTransport = <T>(
  path: string,
  params?: PrivateRequestParams,
  options?: FetchPrivateJsonOptions,
) => Promise<T>;
export type DashboardListRequestOptions = {
  transport?: PrivateReadTransport;
  batchOverview?: boolean;
  limit?: number;
  cursor?: string | null;
  search?: string;
  sort?: "views" | "sessions" | "visitors";
  direction?: SortDirection;
  comparison?: {
    mode: "same" | "previous";
    window: TimeWindow;
    filters: FilterDocument;
  } | null;
  comparisonMetric?: "views" | "visitors" | "sessions";
  comparisonSortBy?: "current" | "reference" | "change";
  signal?: AbortSignal;
};
export type PagesDashboardListRequestOptions = Omit<
  DashboardListRequestOptions,
  "sort" | "comparisonMetric"
> & {
  sort?: PagesDashboardMetric;
  comparisonMetric?: PagesDashboardMetric;
};
export type FetchPrivateJsonOptions = {
  transport?: PrivateReadTransport;
  /** Once-only handoff miss; the caller may route this read through its own batch. */
  deferredFallback?: PrivateReadTransport;
  batchOverview?: boolean;
  signal?: AbortSignal;
  dedupe?: boolean;
  cache?: RequestCache;
};
export type OverviewPageCardTab =
  "path" | "query" | "title" | "hostname" | "entry" | "exit";
export type OverviewSourceCardTab = "domain" | "link" | "channel";
export type OverviewClientDimensionTab =
  "browser" | "osVersion" | "deviceType" | "language" | "screenSize";
export type OverviewGeoDimensionTab =
  "country" | "region" | "city" | "continent" | "timezone" | "organization";
export type DashboardFilterOptionKey = Exclude<
  AnalyticsFilterFieldId,
  "event.payload"
>;
export type UtmDimensionTab =
  "source" | "medium" | "campaign" | "term" | "content";
