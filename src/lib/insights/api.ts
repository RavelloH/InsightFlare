import type { InsightSignal } from "./detect";
import type {
  InsightChangeKind,
  InsightHandling,
  InsightRecord,
  InsightStatus,
} from "./lifecycle";

/** What a reader can choose; the two kinds of data problems are one. */
export const INSIGHT_CATEGORIES = [
  "traffic",
  "event",
  "goal",
  "revenue",
  "quality",
  "trend",
  "performance",
  "discovery",
  "data",
] as const;
export type InsightCategory = (typeof INSIGHT_CATEGORIES)[number];

export const INSIGHT_CATEGORY_FAMILIES: Readonly<
  Record<InsightCategory, readonly InsightRecord["family"][]>
> = {
  traffic: ["traffic"],
  event: ["event"],
  goal: ["goal"],
  revenue: ["revenue"],
  quality: ["quality", "poorSource"],
  trend: ["trend"],
  performance: ["performance"],
  discovery: ["referrer"],
  data: ["unknownCountry", "stopped"],
};
export const INSIGHT_STATUSES = [
  "open",
  "recovered",
  "level",
  "handled",
] as const satisfies readonly (InsightStatus | "handled")[];

export interface InsightItem extends Pick<
  InsightRecord,
  | "id"
  | "family"
  | "direction"
  | "status"
  | "important"
  | "startDay"
  | "lastDay"
  | "signals"
  | "automated"
  | "weekly"
  | "handling"
  | "series"
  | "live"
  | "hourly"
  | "cause"
  | "referrer"
  | "untracked"
> {
  /** Days are counted from 1970-01-01 on the calendar of this time zone. */
  readonly timeZone: string;
  readonly createdAt: number;
  /** Tells a decision which state of the insight it was about. */
  readonly updatedAt: number;
  readonly handledAt: number | null;
  /** Null as well when the person is gone. */
  readonly handledBy: string | null;
}

export type { InsightHandling };

export interface InsightSettings {
  readonly enabled: boolean;
  readonly timeZone: string;
  readonly runSlot: number;
  /** Asked for but not finished yet. */
  readonly pending: "history" | "run" | null;
  readonly lastDay: number | null;
  readonly lastRunAt: number | null;
  readonly failed: boolean;
  /** Days with data up to the last analyzed one. */
  readonly historyDays: number | null;
}

export interface InsightPage {
  /** Null until the first data of a site; insights are on from then. */
  readonly settings: InsightSettings | null;
  readonly items: readonly InsightItem[];
  /** Names of the goals in the items by ID. */
  readonly goals: Readonly<Record<string, string>>;
  readonly next: string | null;
}

export interface InsightFeedItem extends InsightItem {
  readonly siteId: string;
}

export interface InsightFeedSite {
  readonly id: string;
  readonly enabled: boolean;
  /** Null until insights have started. */
  readonly timeZone: string | null;
  readonly runSlot: number | null;
  readonly lastDay: number | null;
}

/** The insights of all sites of some teams that a person may see. */
export interface InsightFeed {
  readonly sites: readonly InsightFeedSite[];
  readonly items: readonly InsightFeedItem[];
  readonly goals: Readonly<Record<string, string>>;
  readonly next: string | null;
}

export interface InsightDetail {
  readonly changes: readonly {
    readonly kind: InsightChangeKind;
    readonly day: number;
    /** What led on that day; null when the change was over. */
    readonly lead: InsightSignal | null;
  }[];
}

export interface InsightFilters {
  readonly category?: InsightCategory;
  readonly status?: (typeof INSIGHT_STATUSES)[number];
  readonly important?: boolean;
}
