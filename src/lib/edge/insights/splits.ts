import {
  INSIGHT_SPLIT_PAIRS,
  type InsightSplits,
  MAX_SPLIT_NAMES,
  MAX_SPLIT_PARTS,
} from "@/lib/insights/day-summary";

export interface SplitVisit {
  readonly visitor: string;
  readonly source: string;
  readonly page: string;
  readonly country: string;
  readonly campaign: string;
}

const most = <Value>(
  entries: Iterable<[string, Value]>,
  size: (value: Value) => number,
  limit: number,
) =>
  [...entries]
    .sort(
      ([leftName, left], [rightName, right]) =>
        size(right) - size(left) || (leftName < rightName ? -1 : 1),
    )
    .slice(0, limit);

function addTo<Key, Value>(
  map: Map<Key, Value>,
  key: Key,
  create: () => Value,
): Value {
  let value = map.get(key);
  if (value === undefined) map.set(key, (value = create()));
  return value;
}

/** Which visitors of the most visited names had which other names. */
export function splitVisits(
  visits: readonly SplitVisit[],
  ownHosts: ReadonlySet<string>,
): InsightSplits {
  const rows = visits.map((visit) =>
    visit.source && ownHosts.has(visit.source)
      ? { ...visit, source: "" }
      : visit,
  );
  const splits: Record<string, Record<string, Record<string, number>>> = {};
  for (const [of, by] of INSIGHT_SPLIT_PAIRS) {
    // A visit without a campaign belongs to none.
    const counted =
      of === "campaign" ? rows.filter((row) => row.campaign) : rows;
    const names = new Map<string, Set<string>>();
    for (const row of counted)
      addTo(names, row[of], () => new Set<string>()).add(row.visitor);
    const parts = new Map(
      most(names, (visitors) => visitors.size, MAX_SPLIT_NAMES).map(
        ([name]) => [name, new Map<string, Set<string>>()],
      ),
    );
    for (const row of counted) {
      const part = parts.get(row[of]);
      if (part) addTo(part, row[by], () => new Set<string>()).add(row.visitor);
    }
    splits[`${of}>${by}`] = Object.fromEntries(
      [...parts].map(([name, part]) => [
        name,
        Object.fromEntries(
          most(part, (visitors) => visitors.size, MAX_SPLIT_PARTS).map(
            ([other, visitors]) => [other, visitors.size],
          ),
        ),
      ]),
    );
  }
  // The counts of a day also take the later pages of a visit for direct ones.
  const sources = new Map<string, Set<string>>();
  for (const row of rows)
    addTo(sources, row.source, () => new Set<string>()).add(row.visitor);
  splits["visitors>source"] = {
    "": Object.fromEntries(
      most(sources, (visitors) => visitors.size, MAX_SPLIT_PARTS).map(
        ([source, visitors]) => [source, visitors.size],
      ),
    ),
  };
  return splits;
}
