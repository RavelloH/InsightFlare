/** Visitors per name; for events, how often they happened. */
export type InsightCounts = Readonly<Record<string, number>>;
export type InsightDimension =
  "source" | "page" | "country" | "campaign" | "event";

export interface InsightGoalCounts {
  readonly visitors: number;
  readonly converted: number;
}

/** What a site had on one calendar day of its time zone. */
export interface InsightDaySummary {
  readonly visitors: number;
  readonly visits: number;
  readonly sessions: number;
  /** Sessions with one page view. */
  readonly bounces: number;
  readonly durationMs: number;
  readonly counts: Readonly<Record<InsightDimension, InsightCounts>>;
  /** Visitors per browser, system, country and time zone, as a JSON array. */
  readonly clients: InsightCounts;
}

export interface InsightDay extends InsightDaySummary {
  /** Days since 1970-01-01 on the calendar of the site. */
  readonly day: number;
  /** By goal ID. */
  readonly goals: Readonly<Record<string, InsightGoalCounts>>;
}

/**
 * Names kept per day and dimension. When a day has this many, a name that is
 * missing had at most as many as the last one that was kept.
 */
export const MAX_INSIGHT_NAMES = 200;
/** Raised when a stored day no longer means the same. */
export const INSIGHT_DAY_VERSION = 1;
export const UNKNOWN_COUNTRY = "";
