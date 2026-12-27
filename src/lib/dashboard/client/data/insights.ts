import {
  fetchPrivateJson,
  fetchPrivateJsonMutate,
} from "@/lib/dashboard/client/request";
import type {
  InsightDetail,
  InsightFeed,
  InsightFilters,
  InsightHandling,
  InsightItem,
  InsightPage,
  InsightSettings,
} from "@/lib/insights/api";

const PATH = "/api/private/insights";

export const insightKeys = {
  site: (siteId: string) => ["dashboard", "insights", siteId] as const,
  /** Of several sites, for a team or for all teams. */
  feeds: ["dashboard", "insights", "feed"] as const,
  feed: (
    teamIds: readonly string[],
    siteId: string | undefined,
    filters: InsightFilters | "current",
  ) => [...insightKeys.feeds, teamIds, siteId ?? "", filters] as const,
  settings: (siteId: string) =>
    [...insightKeys.site(siteId), "settings"] as const,
  /** Whether the site has an important change; for the dot on its tab. */
  important: (siteId: string) =>
    [...insightKeys.site(siteId), "important"] as const,
  list: (siteId: string, filters: InsightFilters) =>
    [...insightKeys.site(siteId), "list", filters] as const,
  /** Read again when an analysis has changed the insight. */
  detail: (
    siteId: string,
    {
      id,
      status,
      lastDay,
      important,
    }: Pick<InsightItem, "id" | "status" | "lastDay" | "important">,
  ) =>
    [
      ...insightKeys.site(siteId),
      "detail",
      id,
      status,
      lastDay,
      important,
    ] as const,
};

export function fetchInsights(
  siteId: string,
  { category, status, important }: InsightFilters,
  options: {
    readonly cursor?: string | null;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<InsightPage> {
  return fetchPrivateJson<InsightPage>(
    PATH,
    {
      siteId,
      ...(category ? { category } : {}),
      ...(status ? { status } : {}),
      ...(important ? { important: "1" } : {}),
      ...(options.cursor ? { cursor: options.cursor } : {}),
      ...(options.limit ? { limit: options.limit } : {}),
    },
    // Read again right after a change, so an earlier read must not answer.
    { signal: options.signal, dedupe: false },
  );
}

export function fetchInsightFeed(
  teamIds: readonly string[],
  { category, status, important }: InsightFilters,
  options: {
    readonly siteId?: string;
    readonly current?: boolean;
    readonly cursor?: string | null;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<InsightFeed> {
  return fetchPrivateJson<InsightFeed>(
    "/api/private/insight-feed",
    {
      teamIds: teamIds.join(","),
      ...(options.siteId ? { siteId: options.siteId } : {}),
      ...(options.current ? { current: "1" } : {}),
      ...(category ? { category } : {}),
      ...(status ? { status } : {}),
      ...(important ? { important: "1" } : {}),
      ...(options.cursor ? { cursor: options.cursor } : {}),
      ...(options.limit ? { limit: options.limit } : {}),
    },
    { signal: options.signal, dedupe: false },
  );
}

export const saveInsightHandling = (
  siteId: string,
  { id, updatedAt }: Pick<InsightItem, "id" | "updatedAt">,
  handling: InsightHandling | null,
) =>
  fetchPrivateJsonMutate<{ handling: InsightHandling | null }>(
    `${PATH}/${encodeURIComponent(id)}/handling`,
    "PUT",
    { siteId },
    { handling, seenAt: updatedAt },
  );

/** An analysis has updated the insight since it was read. */
export const isInsightConflict = (error: Error) =>
  error.message.startsWith("Request failed (409 ");

export const fetchInsightDetail = (
  siteId: string,
  insightId: string,
  signal?: AbortSignal,
) =>
  fetchPrivateJson<InsightDetail>(
    `${PATH}/${encodeURIComponent(insightId)}`,
    { siteId },
    { signal },
  );

export const saveInsightSettings = (
  siteId: string,
  input: {
    readonly enabled: boolean;
    readonly timeZone: string;
    readonly runSlot?: number;
    /** Uses the time zone only for a site that has no settings yet. */
    readonly onlySwitch?: boolean;
  },
) =>
  fetchPrivateJsonMutate<InsightSettings>(
    `${PATH}/settings`,
    "PUT",
    { siteId },
    input,
  );

export const runInsights = (siteId: string) =>
  fetchPrivateJsonMutate<InsightSettings>(`${PATH}/run`, "POST", { siteId });
