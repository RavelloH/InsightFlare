/** Visitors per name; for events, how often they happened. */
export type InsightCounts = Readonly<Record<string, number>>;
export type InsightDimension =
  "source" | "page" | "country" | "campaign" | "event";

export interface InsightGoalCounts {
  readonly visitors: number;
  readonly converted: number;
}

/**
 * What was usual at each time of a day, to compare what is happening now. The
 * lists have one number for each half hour of the day.
 */
export interface InsightWindows {
  /** Different visitors in the hour up to the end of the half hour. */
  readonly one: readonly number[];
  /** Different visitors in the 3 hours up to then. */
  readonly three: readonly number[];
  /** The first and last visit in milliseconds; null without any. */
  readonly first: number | null;
  readonly last: number | null;
  /** The longest time between two visits of the day, in milliseconds. */
  readonly gap: number;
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
  /** Days that were counted before this was added do not have it. */
  readonly windows?: InsightWindows;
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
