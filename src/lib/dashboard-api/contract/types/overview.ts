import type { RealtimeViewsBaseline } from "@/lib/realtime/types";

import type { PaginatedCollection } from "./pagination";

export interface OverviewMetrics {
  views: number;
  sessions: number;
  visitors: number;
  bounces: number;
  totalDurationMs: number;
  avgDurationMs: number;
  bounceRate: number;
  approximateVisitors?: boolean;
}

export interface OverviewChangeRates {
  views: number | null;
  sessions: number | null;
  visitors: number | null;
  bounces: number | null;
  bounceRate: number | null;
  avgDurationMs: number | null;
}

export interface OverviewDetailPoint {
  bucket: number;
  timestampMs: number;
  views: number;
  visitors: number;
  sessions: number;
  bounces: number;
  totalDurationMs: number;
  avgDurationMs: number;
  source: "detail";
}

export interface OverviewDetailData {
  interval: "minute" | "hour" | "day" | "week" | "month";
  data: OverviewDetailPoint[];
}

export interface OverviewData {
  ok: boolean;
  data: OverviewMetrics;
  viewsBaseline?: RealtimeViewsBaseline;
  previousData?: OverviewMetrics;
  changeRates?: OverviewChangeRates;
  detail?: OverviewDetailData;
}

export interface TrendPoint {
  bucket: number;
  timestampMs: number;
  views: number;
  visitors: number;
  sessions: number;
  bounces: number;
  totalDurationMs: number;
  avgDurationMs: number;
  source: "detail";
}

export interface TrendData {
  ok: boolean;
  interval: "minute" | "hour" | "day" | "week" | "month";
  data: TrendPoint[];
}

export interface OverviewClientDimensionTabsData {
  ok: boolean;
  tabs: {
    browser: Array<{ label: string; views: number; sessions: number }>;
    osVersion: Array<{ label: string; views: number; sessions: number }>;
    deviceType: Array<{ label: string; views: number; sessions: number }>;
    language: Array<{ label: string; views: number; sessions: number }>;
    screenSize: Array<{ label: string; views: number; sessions: number }>;
  };
}

export interface OverviewGeoDimensionTabsData {
  ok: boolean;
  tabs: {
    country: Array<{ label: string; views: number; sessions: number }>;
    region: Array<{ label: string; views: number; sessions: number }>;
    city: Array<{ label: string; views: number; sessions: number }>;
    continent: Array<{ label: string; views: number; sessions: number }>;
    timezone: Array<{ label: string; views: number; sessions: number }>;
    organization: Array<{ label: string; views: number; sessions: number }>;
  };
}

export interface OverviewGeoPointsData {
  /** Exclusive SQL cutoff, present only for an opted-in private live report. */
  liveCutMs?: number;
  ok: boolean;
  data: Array<{
    latitude: number;
    longitude: number;
    timestampMs: number;
    country: string;
    region?: string;
    regionCode?: string;
    city?: string;
    pointCount?: number;
  }>;
  countryCounts: Array<{
    country: string;
    views: number;
    sessions: number;
    visitors: number;
  }>;
  regionCounts: Array<{
    value: string;
    label: string;
    views: number;
    sessions: number;
    visitors: number;
  }>;
  cityCounts: Array<{
    value: string;
    label: string;
    views: number;
    sessions: number;
    visitors: number;
  }>;
}

export interface OverviewTabData {
  ok: boolean;
  data: PaginatedCollection<OverviewTableRow> & { totalViews?: number };
}

export interface OverviewGeoTabData {
  ok: boolean;
  data: PaginatedCollection<OverviewTableRow & { value?: string }>;
}

export interface OverviewTableRow {
  /** Canonical dimension key. Legacy responses may omit it. */
  key?: string;
  value?: string;
  label: string;
  /** Event-name rows only: "custom", "observation" or "business". */
  kind?: string;
  /** Event-name rows only: `custom:<name>` / `system:<name>`. */
  eventKey?: string;
  views: number;
  sessions: number;
  visitors: number;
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
}
