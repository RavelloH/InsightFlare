/**
 * Workers Paid list prices, read from the official pages on the date below.
 * Included amounts are per account and month, shared by every Worker in it.
 */
export const PRICING_AS_OF = "2027-01-01";

export const PRICING_SOURCES = [
  "https://developers.cloudflare.com/workers/platform/pricing/",
  "https://developers.cloudflare.com/durable-objects/platform/pricing/",
  "https://developers.cloudflare.com/d1/platform/pricing/",
  "https://developers.cloudflare.com/kv/platform/pricing/",
  "https://developers.cloudflare.com/observability/pricing/",
  "https://developers.cloudflare.com/analytics/analytics-engine/pricing/",
] as const;

export const BASE_FEE_USD = 5;

interface Rate {
  label: string;
  /** Shown next to quantities. */
  unit: string;
  /** Included per account and month. */
  included: number;
  /** USD for `per` units above the included amount. */
  usd: number;
  per: number;
  /** Overage is rounded up to a whole `per` before the rate applies. */
  roundsUp?: true;
  /** Published price that is not charged yet. */
  planned?: true;
}

const M = 1e6;

/** One GB ingested stays 7 days, so it adds 7/30 GB-month of storage. */
export const LOG_RETENTION_MONTHS = 7 / 30;

export const RATES = {
  d1RowsWritten: {
    label: "D1 rows written",
    unit: "rows",
    included: 50 * M,
    usd: 1,
    per: M,
  },
  d1RowsRead: {
    label: "D1 rows read",
    unit: "rows",
    included: 25_000 * M,
    usd: 0.001,
    per: M,
  },
  logGb: {
    label: "Workers Logs ingested",
    unit: "GB",
    included: 50,
    usd: 0.25,
    per: 1,
  },
  logStorageGbMonth: {
    label: "Workers Logs stored",
    unit: "GB-month",
    included: 10,
    usd: 0.1,
    per: 1,
  },
  doRowsWritten: {
    label: "DO SQLite rows written",
    unit: "rows",
    included: 50 * M,
    usd: 1,
    per: M,
  },
  doRowsRead: {
    label: "DO SQLite rows read",
    unit: "rows",
    included: 25_000 * M,
    usd: 0.001,
    per: M,
  },
  doRequests: {
    label: "DO requests (HTTP, RPC, alarms)",
    unit: "requests",
    included: M,
    usd: 0.15,
    per: M,
    roundsUp: true,
  },
  doGbSeconds: {
    label: "DO duration",
    unit: "GB-s",
    included: 400_000,
    usd: 12.5,
    per: M,
    roundsUp: true,
  },
  workerRequests: {
    label: "Worker requests",
    unit: "requests",
    included: 10 * M,
    usd: 0.3,
    per: M,
  },
  workerCpuMs: {
    label: "Worker CPU",
    unit: "ms",
    included: 30 * M,
    usd: 0.02,
    per: M,
  },
  kvReads: {
    label: "KV reads",
    unit: "reads",
    included: 10 * M,
    usd: 0.5,
    per: M,
  },
  aePoints: {
    label: "Analytics Engine points",
    unit: "points",
    included: 10 * M,
    usd: 0.25,
    per: M,
    planned: true,
  },
} as const satisfies Record<string, Rate>;

/** Stored data is billed by its average size, not by what a window wrote. */
export const STORAGE_RATES = {
  d1: { label: "D1", includedGb: 5, usdPerGbMonth: 0.75 },
  objects: { label: "DO SQLite", includedGb: 5, usdPerGbMonth: 0.2 },
} as const;

export type Resource = keyof typeof RATES;
export const RESOURCES = Object.keys(RATES) as Resource[];

export function rateOf(resource: Resource): Rate {
  return RATES[resource];
}
