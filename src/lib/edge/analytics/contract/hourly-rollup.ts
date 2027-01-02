export const ROLLUP_LAG_HOURS = 12;
export const ROLLUP_STALE_EVENT_SCHEMA_VERSION = 0;
export const ROLLUP_SCHEMA_VERSION = 2;
/**
 * Stored when an hour's exact inline identity JSON would exceed
 * ROLLUP_MAX_INLINE_IDENTITY_BYTES (keeping well below Cloudflare D1's
 * 2,000,000-byte string/BLOB/table-row limit). Exact scalar columns
 * (views/sessions/visitors/bounces/duration/perf) are preserved while
 * visitor_set_json and session_counts_json are stored as '[]'.
 */
export const ROLLUP_OVERFLOW_SCHEMA_VERSION = 3;
/** Conservative UTF-8 byte cap for visitor_set_json + session_counts_json per row. */
export const ROLLUP_MAX_INLINE_IDENTITY_BYTES = 1_000_000;

export interface BasicRollupRow {
  siteId: string;
  hourBucket: number;
  views: number;
  durationMsSum: number;
  durationMsCount: number;
  perfTtfbSum: number;
  perfTtfbCount: number;
  perfFcpSum: number;
  perfFcpCount: number;
  perfLcpSum: number;
  perfLcpCount: number;
  perfClsSum: number;
  perfClsCount: number;
  perfInpSum: number;
  perfInpCount: number;
}

export interface AggregateSiteHourMetricRow {
  metric: "basic" | "visitor" | "session";
  siteId: string;
  hourBucket: number;
  views: number | null;
  durationMsSum: number | null;
  durationMsCount: number | null;
  perfTtfbSum: number | null;
  perfTtfbCount: number | null;
  perfFcpSum: number | null;
  perfFcpCount: number | null;
  perfLcpSum: number | null;
  perfLcpCount: number | null;
  perfClsSum: number | null;
  perfClsCount: number | null;
  perfInpSum: number | null;
  perfInpCount: number | null;
  visitorId: string | null;
  sessionId: string | null;
  visitCount: number | null;
}

export interface StoredRollupRow extends BasicRollupRow {
  sessions: number;
  visitors: number;
  bounces: number;
  visitorSetJson: string;
  sessionCountsJson: string;
}
