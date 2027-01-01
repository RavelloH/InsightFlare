/** Which figures are worth a card, without filling a page for its own sake. */
import { MAX_SUGGESTED_CARDS } from "@/lib/custom-dashboards/presets/metric-groups";
import type { Metric } from "@/lib/custom-dashboards/presets/metrics";

import type { Candidate } from "./candidates";
import { byCodePoint } from "./profile";

export const CARD_BUDGET = MAX_SUGGESTED_CARDS;
/** What says less than this is left out even where there is room. */
const LEAST_WORTH = 40;
/** What all cards together may ask, each of them once more for the period
 * before. */
export const READ_BUDGET = 24;
/** More single numbers than these are a list and no summary. */
const FIGURES = 5;
/** A field that has this many cards already is known well enough. */
const WELL_KNOWN = 3;

export interface Choosable {
  readonly candidate: Candidate;
  readonly metric: Metric;
  /** The queries its card runs. */
  readonly reads: number;
}

export type Omission = {
  readonly key: string;
  /** The same figure as another one, no room for it, or hardly worth it. */
  readonly reason: "same" | "budget" | "minor";
};

/** One text for figures that are worked out alike, however they came about. */
export const sameFigure = (metric: Metric) =>
  JSON.stringify(
    {
      ...metric,
      conditions: [...metric.conditions]
        .map((entry) => ({
          ...entry,
          values: [...entry.values].sort(byCodePoint),
        }))
        .sort((a, b) => byCodePoint(JSON.stringify(a), JSON.stringify(b))),
    },
    (_, value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).sort(([a], [b]) => byCodePoint(a, b)),
          )
        : value,
  );

export function chooseFigures<T extends Choosable>(
  figures: readonly T[],
  {
    core = [],
    budget = CARD_BUDGET,
  }: { readonly core?: readonly string[]; readonly budget?: number } = {},
): { readonly chosen: readonly T[]; readonly omitted: readonly Omission[] } {
  const isCore = ({ candidate }: T) => core.includes(candidate.key);
  const left = [...figures].sort(
    (a, b) =>
      Number(isCore(b)) - Number(isCore(a)) ||
      b.candidate.worth - a.candidate.worth ||
      byCodePoint(a.candidate.key, b.candidate.key),
  );
  const chosen: T[] = [];
  const omitted: Omission[] = [];
  const seen = new Set<string>();
  const omit = ({ candidate }: T, reason: Omission["reason"]) =>
    omitted.push({ key: candidate.key, reason });
  const worth = (entry: T) => {
    const { subject, part, worth } = entry.candidate;
    const alike = chosen.filter(
      ({ candidate }) => candidate.subject === subject,
    );
    const figures =
      part === "figure"
        ? chosen.filter(({ candidate }) => candidate.part === part).length
        : 0;
    // The same split once more tells less than a new one.
    const splits = JSON.stringify(entry.metric.groups);
    const split =
      part === "breakdown" &&
      entry.metric.groups.length > 0 &&
      chosen.some(
        ({ candidate, metric }) =>
          candidate.part === part && JSON.stringify(metric.groups) === splits,
      );
    return (
      worth -
      Math.max(0, alike.length - WELL_KNOWN + 1) * 12 -
      (split ? 8 : 0) -
      Math.max(0, figures - FIGURES + 1) * 10 -
      (entry.reads - 1) * 2
    );
  };
  let asked = 0;
  while (left.length) {
    let best = 0;
    for (const [index, entry] of left.entries())
      if (
        !isCore(left[best]!) &&
        (isCore(entry) || worth(entry) > worth(left[best]!))
      )
        best = index;
    const [entry] = left.splice(best, 1) as [T];
    const figure = sameFigure(entry.metric);
    if (seen.has(figure)) omit(entry, "same");
    else if (
      chosen.length >= budget ||
      (!isCore(entry) && asked + entry.reads > READ_BUDGET)
    )
      omit(entry, "budget");
    else if (!isCore(entry) && worth(entry) < LEAST_WORTH) omit(entry, "minor");
    else {
      seen.add(figure);
      asked += entry.reads;
      chosen.push(entry);
    }
  }
  return { chosen, omitted };
}
