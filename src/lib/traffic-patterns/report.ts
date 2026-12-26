/** Which clock places a visit: the reporting time zone, or the visitor's own. */
export type TrafficPatternsBasis = "report" | "visitor";

/**
 * `hour` counts local hours since 1970-01-01, so `hour / 24` is the local day
 * and `hour % 24` the local hour of day.
 */
export type TrafficPatternsCell = readonly [
  hour: number,
  views: number,
  sessions: number,
];

export interface TrafficPatternsReport {
  readonly basis: TrafficPatternsBasis;
  readonly cells: readonly TrafficPatternsCell[];
  /** Visits without a usable visitor time zone; always 0 for `report`. */
  readonly unplaced: { readonly views: number; readonly sessions: number };
}

export function readTrafficPatternsBasis(
  value: string | null | undefined,
): TrafficPatternsBasis | null {
  if (!value) return "report";
  return value === "report" || value === "visitor" ? value : null;
}
