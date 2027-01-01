import type { InsightSignal } from "./detect";
import type {
  InsightChangeKind,
  InsightEvidence,
  InsightRecord,
} from "./lifecycle";
import {
  findSlowdowns,
  isPerfGood,
  isPerfMetric,
  type PerfDay,
  perfNow,
  type PerfSlowdown,
} from "./performance";

/** Days without being found after which it is looked at whether it is over. */
const QUIET_DAYS = 7;
/** Slow for this long and it is how the site is. */
const LEVEL_DAYS = 28;
/** Slow again this soon is still the same matter. */
const RETURN_DAYS = 14;
export const MAX_NEW_SLOW_PAGES = 3;

const signalOf = ({
  name,
  metric,
  value,
  expected,
  segment,
}: PerfSlowdown): InsightSignal => ({
  metric,
  name,
  window: "week",
  value,
  expected,
  change: value / Math.max(expected, 0.001) - 1,
  strong: false,
  ...(segment ? { segment } : {}),
});

const largest = (signals: readonly InsightSignal[]) =>
  Math.max(...signals.map(({ change }) => change));

/**
 * Follows what got slower up to the last day of `days`, one card for the site
 * and one for each page. Returns how many pages are new.
 */
export function followSlowdowns(input: {
  readonly days: readonly (PerfDay & { readonly day: number })[];
  readonly insights: InsightRecord[];
  readonly newPages: number;
  readonly createId: () => string;
  readonly log: (
    record: InsightRecord,
    kind: InsightChangeKind,
    lead?: InsightSignal,
  ) => void;
}): number {
  const { days, insights, createId, log } = input;
  const today = days.at(-1)!.day;
  let newPages = input.newPages;
  const records = insights.filter(({ family }) => family === "performance");
  const nameOf = (record: InsightRecord) => record.signals[0]!.name;

  const found = findSlowdowns(days);
  // A page that is slow with the whole site is not a matter of its own.
  const siteMetrics = new Set<string>(
    [
      ...found.filter(({ name }) => !name),
      ...records
        .filter((record) => record.status === "open" && !nameOf(record))
        .flatMap(({ signals }) => signals),
    ].map(({ metric }) => metric),
  );
  const byName = new Map<string, InsightSignal[]>();
  for (const each of found) {
    if (each.name && siteMetrics.has(each.metric)) continue;
    const signals = byName.get(each.name);
    if (signals) signals.push(signalOf(each));
    else byName.set(each.name, [signalOf(each)]);
  }
  const groups = [...byName].sort(
    ([left, a], [right, b]) =>
      Number(left !== "") - Number(right !== "") || largest(b) - largest(a),
  );

  for (const [name, signals] of groups) {
    signals.sort((left, right) => right.change - left.change);
    const evidence = signals.map((signal) => ({ ...signal, day: today }));
    const same = records.filter((record) => nameOf(record) === name);
    const known =
      same.find(({ status }) => status === "open") ??
      same.find(
        ({ status, lastDay }) =>
          status === "recovered" && today - lastDay <= RETURN_DAYS,
      );
    if (!known) {
      // It stayed slow and that was told; the past has not caught up yet.
      if (
        same.some(
          ({ status, lastDay }) =>
            status === "level" && today - lastDay <= LEVEL_DAYS,
        )
      )
        continue;
      if (name) {
        if (newPages >= MAX_NEW_SLOW_PAGES) continue;
        newPages += 1;
      }
      const record: InsightRecord = {
        id: createId(),
        family: "performance",
        direction: "down",
        status: "open",
        important: false,
        startDay: today,
        lastDay: today,
        signals: evidence,
        peak: largest(signals),
        automated: false,
        weekly: false,
        rebased: false,
        handling: null,
        handledPeak: null,
      };
      insights.push(record);
      records.push(record);
      log(record, "new", signals[0]);
      continue;
    }
    const decided = known.handledPeak ?? known.peak;
    if (known.handling && largest(signals) >= 2 * decided) {
      known.handling = null;
      known.handledPeak = null;
      log(known, "bigger", signals[0]);
    } else if (known.status !== "open") log(known, "returned", signals[0]);
    // The first signal stays the same one, so that the card does not jump.
    const now = new Map<string, InsightEvidence>(
      evidence.map((signal) => [signal.metric, signal]),
    );
    known.signals = [
      ...known.signals.map((signal) => now.get(signal.metric) ?? signal),
      ...evidence.filter(
        ({ metric }) =>
          !known.signals.some((signal) => signal.metric === metric),
      ),
    ];
    known.status = "open";
    known.lastDay = Math.max(known.lastDay, today);
    known.peak = Math.max(known.peak, largest(signals));
  }

  for (const record of records) {
    if (record.status !== "open" || today - record.lastDay < QUIET_DAYS)
      continue;
    // Every metric is looked at: one without numbers must not hide the others.
    let isStillSlow = false;
    let isUnknown = false;
    for (const { metric, name, expected } of record.signals) {
      if (!isPerfMetric(metric)) continue;
      const value = perfNow(days, name, metric);
      // Too few visits tell nothing about whether it is still slow.
      if (value === null) isUnknown = true;
      else if (!isPerfGood(metric, value) && value > expected * 1.1)
        isStillSlow = true;
    }
    const isBack = !isStillSlow && !isUnknown;
    if (isBack) record.status = "recovered";
    else if (today - record.startDay >= LEVEL_DAYS) record.status = "level";
    else continue;
    // What can no longer be measured is closed without a word.
    if (isBack || isStillSlow) log(record, record.status);
  }
  return newPages;
}
