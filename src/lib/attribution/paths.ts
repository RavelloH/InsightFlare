import { currencyExponent } from "@insightflare/sdk-core/currencies";

import type { RevenueReporting } from "@/lib/revenue/report";

/**
 * Conversion paths: the last sessions before each conversion, in order. The
 * sessions are the touches of the attribution report, so both agree on the
 * numbers. No model is involved.
 */

/** The sessions that a path names. The ones before them are only marked. */
export const ATTRIBUTION_PATH_STEPS = 4;

/** Lower bounds of the groups; each one ends where the next one starts. */
export const PATH_SESSION_BOUNDS = [1, 2, 3, 4, 5, 10, 20] as const;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const PATH_DELAY_BOUNDS = [
  0,
  HOUR_MS,
  DAY_MS,
  3 * DAY_MS,
  7 * DAY_MS,
  14 * DAY_MS,
  30 * DAY_MS,
] as const;

interface PathResult {
  readonly conversions: number;
  readonly grossMinor: string;
  /** All refunds of the orders until now. */
  readonly refundsMinor: string;
  readonly netMinor: string;
  /** From the first session to the conversion; null if none is known. */
  readonly averageDelayMs: number | null;
}

export interface AttributionPath extends PathResult {
  /** Oldest first, the converting session last. Empty if no session of the
   * visitor is known. "" stands for a session without a value. */
  readonly steps: readonly string[];
  /** There were more sessions before these. */
  readonly earlier: boolean;
}

/** Conversions that went from one session to the next one. */
export interface AttributionFlow {
  /** Sessions left until the conversion: 1 is the converting session. */
  readonly position: number;
  /** Null for the earlier sessions that paths do not name. */
  readonly source: string | null;
  /** Null for the conversion. */
  readonly target: string | null;
  readonly conversions: number;
  readonly grossMinor: string;
}

export interface PathBucket {
  readonly from: number;
  /** Exclusive; null if there is no upper bound. */
  readonly to: number | null;
  readonly conversions: number;
}

export interface AttributionPathGroup {
  /** Null for conversions without an amount. */
  readonly currency: string | null;
  readonly exponent: number | null;
  readonly conversions: number;
  /** Conversions with a known session. The buckets and flows count these. */
  readonly attributed: number;
  readonly sessions: readonly PathBucket[];
  readonly delays: readonly PathBucket[];
  /** Most conversions first. Holds the largest paths by conversions, by gross
   * and by net, and always the one without a known session. */
  readonly paths: readonly AttributionPath[];
  /** The paths that did not fit, added up. */
  readonly other: (PathResult & { readonly paths: number }) | null;
  /** From all paths, not only the listed ones. Null for dimensions other than
   * the channel, which can have too many values for a diagram. */
  readonly flows: readonly AttributionFlow[] | null;
}

export interface AttributionPathReport {
  /** Null for conversions without an amount. */
  readonly reporting: RevenueReporting | null;
  /** One per currency, most conversions first. */
  readonly groups: readonly AttributionPathGroup[];
}

interface Amounts {
  readonly currency: string | null;
  readonly conversions: number;
  readonly gross: bigint;
}

export interface PathTotals extends Amounts {
  /** Null for all paths that did not fit. */
  readonly steps: readonly string[] | null;
  readonly earlier: boolean;
  /** How many paths these are. */
  readonly paths: number;
  readonly refunds: bigint;
  /** Sum over the conversions. */
  readonly delayMs: number;
}

export interface FlowTotals extends Amounts {
  readonly position: number;
  readonly source: string | null;
  readonly target: string | null;
}

/** Conversions in the group with this index in the list of bounds. */
export interface BucketTotals {
  readonly currency: string | null;
  readonly kind: "sessions" | "delays";
  readonly index: number;
  readonly conversions: number;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const conversionsOf = (rows: readonly PathTotals[]) =>
  rows.reduce((total, { conversions }) => total + conversions, 0);

const resultOf = (path: PathTotals, known: boolean): PathResult => ({
  conversions: path.conversions,
  grossMinor: path.gross.toString(),
  refundsMinor: path.refunds.toString(),
  netMinor: (path.gross - path.refunds).toString(),
  averageDelayMs: known ? path.delayMs / path.conversions : null,
});

/** Leaves out groups from `limit` on, unless something is in them. */
const bucketsOf = (
  bounds: readonly number[],
  rows: readonly BucketTotals[],
  limit = Infinity,
): PathBucket[] =>
  bounds.flatMap((from, index) => {
    const conversions =
      rows.find((row) => row.index === index)?.conversions ?? 0;
    return from < limit || conversions
      ? [{ from, to: bounds[index + 1] ?? null, conversions }]
      : [];
  });

export function buildAttributionPathReport(
  paths: readonly PathTotals[],
  buckets: readonly BucketTotals[],
  flows: readonly FlowTotals[] | null,
  reporting: RevenueReporting | null,
  lookbackMs: number,
): AttributionPathReport {
  const currencies = [...new Set(paths.map(({ currency }) => currency))];
  const groups = currencies.map((currency): AttributionPathGroup => {
    const inGroup = (row: { readonly currency: string | null }) =>
      row.currency === currency;
    const own = paths.filter(inGroup);
    const ownBuckets = buckets.filter(inGroup);
    const other = own.find(({ steps }) => steps === null);
    return {
      currency,
      exponent: currency === null ? null : currencyExponent(currency),
      conversions: conversionsOf(own),
      attributed: conversionsOf(own.filter(({ steps }) => steps?.length !== 0)),
      sessions: bucketsOf(
        PATH_SESSION_BOUNDS,
        ownBuckets.filter(({ kind }) => kind === "sessions"),
      ),
      // Only a session that began before the lookback can take longer.
      delays: bucketsOf(
        PATH_DELAY_BOUNDS,
        ownBuckets.filter(({ kind }) => kind === "delays"),
        lookbackMs,
      ),
      paths: own
        .flatMap((path) =>
          path.steps
            ? [
                {
                  steps: path.steps,
                  earlier: path.earlier,
                  ...resultOf(path, path.steps.length > 0),
                },
              ]
            : [],
        )
        .sort(
          (a, b) =>
            b.conversions - a.conversions ||
            byText(JSON.stringify(a.steps), JSON.stringify(b.steps)),
        ),
      other: other ? { ...resultOf(other, true), paths: other.paths } : null,
      flows:
        flows &&
        flows
          .filter(inGroup)
          .map(({ position, source, target, conversions, gross }) => ({
            position,
            source,
            target,
            conversions,
            grossMinor: gross.toString(),
          }))
          .sort(
            (a, b) =>
              b.position - a.position ||
              b.conversions - a.conversions ||
              byText(a.source ?? "", b.source ?? "") ||
              byText(a.target ?? "", b.target ?? ""),
          ),
    };
  });
  return {
    reporting,
    groups: groups.sort(
      (a, b) =>
        b.conversions - a.conversions ||
        byText(a.currency ?? "", b.currency ?? ""),
    ),
  };
}
