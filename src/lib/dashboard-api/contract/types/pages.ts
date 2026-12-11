import type { PaginatedCollection } from "./pagination";

export interface PageItem {
  pathname: string;
  query?: string;
  hash?: string;
  views: number;
  sessions: number;
}

export interface PagesData {
  ok: boolean;
  data: PaginatedCollection<PageItem>;
  tabs?: {
    path: Array<{
      label: string;
      views: number;
      sessions: number;
    }>;
    title: Array<{
      label: string;
      views: number;
      sessions: number;
    }>;
    hostname: Array<{
      label: string;
      views: number;
      sessions: number;
    }>;
    entry: Array<{
      label: string;
      views: number;
      sessions: number;
    }>;
    exit: Array<{
      label: string;
      views: number;
      sessions: number;
    }>;
  };
}

export interface PagesDashboardMetrics {
  views: number;
  visitors: number;
  sessions: number;
  entrances?: number;
  bounceRate: number | null;
  pagesPerSession: number;
  avgDurationMs: number;
}

export interface PagesDashboardChangeRates {
  views: number | null;
  visitors: number | null;
  sessions: number | null;
  bounceRate: number | null;
  pagesPerSession: number | null;
  avgDurationMs: number | null;
}

export type PagesDashboardMetric = Exclude<
  keyof PagesDashboardMetrics,
  "entrances"
>;

export interface PagesDashboardChange {
  views: { absolute: number; relative: number | null };
  visitors: { absolute: number; relative: number | null };
  sessions: { absolute: number; relative: number | null };
  bounceRate: { absolute: number | null; relative: number | null };
  pagesPerSession: { absolute: number; relative: number | null };
  avgDurationMs: { absolute: number; relative: number | null };
}

export interface PagesDashboardItem {
  pathname: string;
  titles: string[];
  trend: Array<{
    timestampMs: number;
    views: number;
    visitors: number;
  }>;
  referenceTrend?: Array<{
    timestampMs: number;
    views: number;
    visitors: number;
  }>;
  metrics: PagesDashboardMetrics;
  changeRates: PagesDashboardChangeRates;
  reference?: PagesDashboardMetrics;
  change?: PagesDashboardChange;
}

export interface PagesDashboardData {
  ok: boolean;
  interval: "minute" | "hour" | "day" | "week" | "month";
  data: PaginatedCollection<PagesDashboardItem>;
}
