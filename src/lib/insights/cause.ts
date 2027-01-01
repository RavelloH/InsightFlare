import {
  type InsightDay,
  type InsightSplits,
  MAX_SPLIT_PARTS,
  UNKNOWN_COUNTRY,
} from "./day-summary";
import { countOf, type InsightSignal } from "./detect";
import { median } from "./statistics";

export type InsightCauseDimension = "source" | "page" | "country";

export interface InsightCauseItem {
  readonly metric: InsightCauseDimension;
  readonly name: string;
  /** Visitors with it and what was usual, summed over the days of the change. */
  readonly value: number;
  readonly expected: number;
}

/** What of a cause can be looked at. */
export type InsightCauseView = Pick<InsightCauseItem, "metric" | "name">;

/** What most of one change of a day or a week came from. */
export interface InsightCause {
  /** The signal that it explains. */
  readonly metric: InsightSignal["metric"];
  readonly name: string;
  readonly day: number;
  readonly window: "day" | "week";
  readonly items: readonly InsightCauseItem[];
  /** For events: where most of them happened, which is not what changed. */
  readonly page?: {
    readonly name: string;
    readonly value: number;
    readonly total: number;
  };
}

type CausedMetric = "visitors" | "source" | "page" | "country" | "campaign";

const CAUSE_DIMENSIONS: Record<CausedMetric, readonly InsightCauseDimension[]> =
  {
    visitors: ["source", "page"],
    source: ["page", "country"],
    page: ["source", "country"],
    country: ["source", "page"],
    campaign: ["source", "page"],
  };

const WEEKS_BEFORE = [1, 2, 3, 4];
/** The longest change and the weeks before it that it is compared with. */
export const CAUSE_DAYS_READ = 35;
/** Fewer comparison days than this say nothing about what is usual. */
const LEAST_BEFORE = 3;
const MAX_ITEMS = 2;
const LEAST_CHANGE = 10;
const LEAST_SHARE = 0.5;
/**
 * A name that is as large a part of the change as it is of any day explains
 * nothing; it only repeats what the site is made of.
 */
const LEAST_LIFT = 0.15;

export type CausedSignal = Pick<InsightSignal, "metric" | "name" | "window"> & {
  readonly day: number;
};

const isCaused = (
  signal: CausedSignal,
): signal is CausedSignal & {
  readonly metric: CausedMetric;
  readonly window: "day" | "week";
} =>
  Object.hasOwn(CAUSE_DIMENSIONS, signal.metric) &&
  (signal.window === "day" || signal.window === "week");

/** The days of a change, each with the same weekdays before the change. */
function comparedDays(
  byDay: ReadonlyMap<number, InsightDay>,
  { day, window }: { readonly day: number; readonly window: "day" | "week" },
): { day: InsightDay; before: InsightDay[] }[] | null {
  const length = window === "week" ? 7 : 1;
  const compared = [];
  for (let at = day - length + 1; at <= day; at += 1) {
    const current = byDay.get(at);
    const before = WEEKS_BEFORE.flatMap((weeks) => {
      const other = at - weeks * 7;
      const found = other <= day - length ? byDay.get(other) : undefined;
      return found ? [found] : [];
    });
    if (!current || before.length < LEAST_BEFORE) return null;
    compared.push({ day: current, before });
  }
  return compared;
}

/** The days whose splits are needed to explain a signal. */
export function causeSplitDays(
  days: readonly InsightDay[],
  signal: CausedSignal,
): number[] {
  if (!isCaused(signal)) return [];
  const compared = comparedDays(
    new Map(days.map((day) => [day.day, day])),
    signal,
  );
  return (
    compared?.flatMap(({ day, before }) => [
      day.day,
      ...before.map((other) => other.day),
    ]) ?? []
  );
}

/**
 * What at least half of a change came from, beyond its usual part. Null when
 * nothing stands out or there is not enough to tell.
 */
export function findInsightCause(
  days: readonly InsightDay[],
  splits: ReadonlyMap<number, InsightSplits>,
  signal: CausedSignal,
  isLeftOut: (name: string) => boolean = () => false,
): InsightCause | null {
  if (!isCaused(signal)) return null;
  const { metric, name, window } = signal;
  const compared = comparedDays(
    new Map(days.map((day) => [day.day, day])),
    signal,
  );
  if (!compared) return null;
  const hasSplits = compared.every(({ day, before }) =>
    [day, ...before].every((each) => splits.has(each.day)),
  );

  /** Sums of the days of the change and of what was usual for them. */
  const sum = (value: (day: InsightDay, isUpper: boolean) => number) => {
    let now = 0;
    let usual = 0;
    return (isUp: boolean | null) => {
      now = 0;
      usual = 0;
      for (const { day, before } of compared) {
        now += value(day, isUp === false);
        usual += median(before.map((other) => value(other, isUp !== false)));
      }
      return { now, usual, change: now - usual };
    };
  };
  const total = sum((day) => countOf(day, metric, name))(null);
  if (total.change === 0) return null;
  const isUp = total.change > 0;

  const items: (InsightCauseItem & { readonly share: number })[] = [];
  for (const dimension of CAUSE_DIMENSIONS[metric]) {
    // Only the splits know what brought a visit.
    const isSplit = metric !== "visitors" || dimension === "source";
    if (isSplit && !hasSplits) continue;
    const pair = `${metric}>${dimension}`;
    const partsOf = (day: InsightDay) => splits.get(day.day)?.[pair]?.[name];
    const names = new Set<string>();
    for (const { day, before } of compared)
      for (const each of isUp ? [day] : before)
        for (const other of Object.keys(
          (isSplit ? partsOf(each) : each.counts[dimension]) ?? {},
        ))
          names.add(other);
    let best: (typeof items)[number] | undefined;
    for (const other of names) {
      if (dimension === "country" && other === UNKNOWN_COUNTRY) continue;
      if (dimension === "source" && other && isLeftOut(other)) continue;
      // A name that was not kept lies between none and the least that was, and
      // it is counted the way that makes the change smaller.
      const value = !isSplit
        ? (day: InsightDay) => countOf(day, dimension, other)
        : (day: InsightDay, isUpper: boolean) => {
            const parts = partsOf(day);
            if (parts) {
              if (Object.hasOwn(parts, other)) return parts[other]!;
              const kept = Object.values(parts);
              return isUpper && kept.length >= MAX_SPLIT_PARTS
                ? Math.min(...kept)
                : 0;
            }
            return isUpper
              ? Math.min(
                  countOf(day, metric, name),
                  countOf(day, dimension, other),
                )
              : 0;
          };
      const found = sum(value)(isUp);
      const share = found.change / total.change;
      const usualShare = total.usual > 0 ? found.usual / total.usual : 0;
      if (
        share < LEAST_SHARE ||
        Math.abs(found.change) < LEAST_CHANGE ||
        Math.min(share, 1) - usualShare < LEAST_LIFT ||
        share <= (best?.share ?? 0)
      )
        continue;
      best = {
        metric: dimension,
        name: other,
        value: found.now,
        expected: found.usual,
        share,
      };
    }
    if (best) items.push(best);
  }
  if (items.length === 0) return null;
  return {
    metric,
    name,
    day: signal.day,
    window,
    items: items
      .sort((left, right) => right.share - left.share)
      .slice(0, MAX_ITEMS)
      .map(({ share: _share, ...item }) => item),
  };
}

/** The stored cause of a record if it still explains its leading signal. */
export function causeOfSignal(
  cause: InsightCause | undefined,
  signal: Pick<InsightSignal, "metric" | "name" | "window">,
): InsightCause | undefined {
  return cause &&
    cause.metric === signal.metric &&
    cause.name === signal.name &&
    cause.window === signal.window
    ? cause
    : undefined;
}
