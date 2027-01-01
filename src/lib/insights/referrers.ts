import { classifyReferrerSite } from "@/lib/analytics/traffic-channel-rules";

import type { InsightDay } from "./day-summary";

/** A site needs this many days before a source can be called new. */
export const MIN_REFERRER_DAYS = 14;
/** A new source has to arrive within these last days. */
const WINDOW_DAYS = 7;
/** Visitors of each day added up, and sessions that did more than arrive. */
const LEAST_VISITORS = 5;
const LEAST_ENGAGED = 2;
export const MAX_NEW_REFERRERS = 3;
/** Days for which the visitors of a new source are added up. */
export const REFERRER_FOLLOWED_DAYS = 28;

export interface NewReferrer {
  /** The site, without what only tells apart its domains. */
  readonly name: string;
  /** The host that most of its visitors came from. */
  readonly host: string;
  readonly hosts: readonly string[];
  readonly visitors: number;
  readonly firstDay: number;
  readonly lastDay: number;
}

export const largestFirst = (hosts: ReadonlyMap<string, number>): string[] =>
  [...hosts].sort(([, left], [, right]) => right - left).map(([host]) => host);

/** What some days had of each source site, without direct visits. */
function sumBySite(days: readonly InsightDay[]) {
  const sites = new Map<string, Omit<NewReferrer, "name" | "host" | "hosts">>();
  const hosts = new Map<string, Map<string, number>>();
  for (const { day, counts } of days)
    for (const [host, visitors] of Object.entries(counts.source)) {
      const name = classifyReferrerSite(host);
      if (!name) continue;
      const known = sites.get(name);
      sites.set(name, {
        visitors: (known?.visitors ?? 0) + visitors,
        firstDay: known?.firstDay ?? day,
        lastDay: day,
      });
      const ofSite = hosts.get(name) ?? new Map<string, number>();
      hosts.set(name, ofSite.set(host, (ofSite.get(host) ?? 0) + visitors));
    }
  return new Map(
    [...sites].map(([name, sum]) => {
      const ordered = largestFirst(hosts.get(name)!);
      return [
        name,
        { name, host: ordered[0]!, hosts: ordered, ...sum },
      ] as const;
    }),
  );
}

/** What a source has brought since a day. */
export const referrerSince = (
  days: readonly InsightDay[],
  name: string,
  since: number,
): NewReferrer | undefined =>
  sumBySite(days.filter(({ day }) => day >= since)).get(name);

/**
 * Sources that none of the earlier days had, the largest first. `days` has no
 * gaps and ends with the day that is looked at.
 */
export function findNewReferrers(days: readonly InsightDay[]): NewReferrer[] {
  if (days.length < MIN_REFERRER_DAYS) return [];
  const recent = days.slice(-WINDOW_DAYS);
  const engaged = new Map<string, number>();
  for (const day of recent)
    for (const [host, sessions] of Object.entries(day.engaged ?? {})) {
      const name = classifyReferrerSite(host);
      engaged.set(name, (engaged.get(name) ?? 0) + sessions);
    }
  const found = [...sumBySite(recent).values()].filter(
    ({ name, visitors }) =>
      visitors >= LEAST_VISITORS && (engaged.get(name) ?? 0) >= LEAST_ENGAGED,
  );
  if (found.length === 0) return [];
  const known = sumBySite(days.slice(0, -WINDOW_DAYS));
  return found
    .filter(({ name }) => !known.has(name))
    .sort(
      (left, right) =>
        right.visitors - left.visitors || (left.name < right.name ? -1 : 1),
    );
}
