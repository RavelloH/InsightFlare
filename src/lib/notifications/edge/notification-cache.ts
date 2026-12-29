import {
  REPORT_SUMMARY_TIME_MS,
  type ReportSummaryTime,
} from "@/lib/edge/ai/report-summary";
import type { queryOverviewAggregate } from "@/lib/edge/analytics/providers/d1/internal/overview";
import type { NotificationEmailConfig } from "@/lib/notifications/email-config";
import type { NotificationPlaces } from "@/lib/notifications/links";

import type { NotificationReportType, ReportData } from "./report-data";

export type NotificationOverviewLoaderResult = Awaited<
  ReturnType<typeof queryOverviewAggregate>
>;

export interface NotificationSiteInfo {
  name: string;
  domain: string;
  teamId: string;
}

/**
 * Request-local state shared by one notification evaluation invocation.
 * Nothing in this object is stored at module scope or persisted between ticks.
 */
export interface NotificationInvocationCache {
  sites: Map<string, Promise<NotificationSiteInfo | null>>;
  overviews: Map<string, Promise<NotificationOverviewLoaderResult>>;
  reports: Map<string, Promise<ReportData | null>>;
  /** Unfiltered event counts of a window, by event name id. */
  eventCounts: Map<string, Promise<Map<number, number>>>;
  eventTotals: Map<string, Promise<number>>;
  cumulativeMetrics: Map<string, Promise<number>>;
  lastSeenAt: Map<string, Promise<number | null>>;
  emailConfig: Promise<NotificationEmailConfig> | null;
  places: Map<string, Promise<NotificationPlaces>>;
  reportSummaryTime: ReportSummaryTime;
}

export function createNotificationInvocationCache(): NotificationInvocationCache {
  return {
    sites: new Map(),
    overviews: new Map(),
    reports: new Map(),
    eventCounts: new Map(),
    eventTotals: new Map(),
    cumulativeMetrics: new Map(),
    lastSeenAt: new Map(),
    emailConfig: null,
    places: new Map(),
    reportSummaryTime: { leftMs: REPORT_SUMMARY_TIME_MS },
  };
}

export function getOrCreateCachedPromise<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  loader: () => Promise<T>,
): Promise<T> {
  const existing = cache.get(key);
  if (existing) return existing;

  const promise = loader();
  cache.set(key, promise);
  void promise.catch(() => {
    if (cache.get(key) === promise) cache.delete(key);
  });
  return promise;
}

export function notificationCacheKey(parts: readonly unknown[]): string {
  return parts
    .map((part) => {
      if (typeof part === "string") return part;
      return JSON.stringify(part);
    })
    .join("|");
}

export type NotificationReportCacheKey = readonly [
  string,
  NotificationReportType,
  number,
  string,
];
