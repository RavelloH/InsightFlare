import type { InsightPerf } from "./performance";

/** Visitors per name; for events, how often they happened. */
export type InsightCounts = Readonly<Record<string, number>>;
export type InsightDimension =
  "source" | "page" | "country" | "campaign" | "event";

export type InsightLandings = Readonly<
  Record<string, readonly [sessions: number, engaged: number]>
>;

export interface InsightGoalCounts {
  readonly visitors: number;
  readonly converted: number;
  /** Of the condition that was counted. */
  readonly fingerprint?: string;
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

/** The pairs of dimensions that causes are looked for in. */
export const INSIGHT_SPLIT_PAIRS = [
  ["source", "page"],
  ["source", "country"],
  ["page", "source"],
  ["page", "country"],
  ["country", "source"],
  ["country", "page"],
  ["campaign", "source"],
  ["campaign", "page"],
] as const;
/** Names of the first dimension of a pair that are split per day. */
export const MAX_SPLIT_NAMES = 10;
/** Names kept of the second dimension; a missing one had at most the least. */
export const MAX_SPLIT_PARTS = 5;

/**
 * Visitors with both names, as in `splits["source>page"]["a.com"]["/docs"]`.
 * The source is the one that brought the session. Those of all visitors are in
 * `splits["visitors>source"][""]`.
 */
export type InsightSplits = Readonly<
  Record<string, Readonly<Record<string, InsightCounts>>>
>;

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
  /** Visitors that an AI assistant brought. Older days do not have it. */
  readonly ai?: number;
  /** Days that were counted before this was added do not have it. */
  readonly windows?: InsightWindows;
  /**
   * Sessions with another page or 10 seconds, by the host that brought them
   * from elsewhere. Older days do not have it.
   */
  readonly engaged?: InsightCounts;
  /**
   * Sessions and those that did more than arrive, by the host that brought
   * them from elsewhere. Older days do not have it.
   */
  readonly landed?: InsightLandings;
  /** Only read for the days that a cause is looked for in. */
  readonly splits?: InsightSplits;
  /** Orders and their amount in minor units, by currency. */
  readonly revenue?: Readonly<Record<string, readonly [number, number]>>;
  /** Read apart; older days do not have it. */
  readonly perf?: InsightPerf;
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
