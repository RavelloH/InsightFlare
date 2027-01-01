import { classifyReferrerSite } from "@/lib/analytics/traffic-channel-rules";

import type { InsightDay } from "./day-summary";
import type { InsightSignal } from "./detect";
import type { InsightChangeKind, InsightRecord } from "./lifecycle";
import { largestFirst } from "./referrers";

const WINDOW_DAYS = 7;
/** Fewer sessions, of a source or of the others, tell nothing. */
const LEAST_SESSIONS = 30;
/** Fewer than this in a hundred did more than arrive. */
const POOR_SHARE = 20;
/** Days without being found after which it is over. */
const QUIET_DAYS = 7;
/** Poor again this soon is still the same matter. */
const RETURN_DAYS = 14;
export const MAX_NEW_POOR_SOURCES = 3;

export interface PoorSource {
  /** The site, without what only tells apart its domains. */
  readonly name: string;
  /** The host that most of its sessions came from. */
  readonly host: string;
  readonly hosts: readonly string[];
  /** Percent of its sessions that did more than arrive. */
  readonly value: number;
  /** The same of all other sources of elsewhere together. */
  readonly expected: number;
}

interface SourceSum {
  sessions: number;
  engaged: number;
  readonly hosts: Map<string, number>;
}

function sumSources(days: readonly InsightDay[]) {
  const sources = new Map<string, SourceSum>();
  for (const { landed } of days)
    for (const [host, [sessions, engaged]] of Object.entries(landed ?? {})) {
      const name = classifyReferrerSite(host);
      if (!name) continue;
      const sum = sources.get(name) ?? {
        sessions: 0,
        engaged: 0,
        hosts: new Map<string, number>(),
      };
      sum.sessions += sessions;
      sum.engaged += engaged;
      sum.hosts.set(host, (sum.hosts.get(host) ?? 0) + sessions);
      sources.set(name, sum);
    }
  return sources;
}

/** Percent of one day; null when the source sent nobody. */
export function engagementOfDay(day: InsightDay, name: string): number | null {
  const sum = sumSources([day]).get(name);
  return sum ? (100 * sum.engaged) / sum.sessions : null;
}

/**
 * Sources of the last week that nearly everyone left at once, unlike those who
 * came from the other sources. The most sessions come first.
 */
export function findPoorSources(days: readonly InsightDay[]): PoorSource[] {
  const sources = [...sumSources(days.slice(-WINDOW_DAYS))];
  let allSessions = 0;
  let allEngaged = 0;
  for (const [, { sessions, engaged }] of sources) {
    allSessions += sessions;
    allEngaged += engaged;
  }
  return sources
    .sort(([, left], [, right]) => right.sessions - left.sessions)
    .flatMap(([name, { sessions, engaged, hosts }]) => {
      const others = allSessions - sessions;
      if (sessions < LEAST_SESSIONS || others < LEAST_SESSIONS) return [];
      const value = (100 * engaged) / sessions;
      const expected = (100 * (allEngaged - engaged)) / others;
      if (value >= POOR_SHARE || value >= expected / 2) return [];
      const ordered = largestFirst(hosts);
      return [{ name, host: ordered[0]!, hosts: ordered, value, expected }];
    });
}

const signalOf = ({ name, value, expected }: PoorSource): InsightSignal => ({
  metric: "engagement",
  name,
  window: "week",
  value,
  expected,
  change: value / expected - 1,
  strong: false,
});

/**
 * Follows the poor sources up to the last day of `days`, one card for each.
 * Returns how many are new.
 */
export function followPoorSources(input: {
  readonly days: readonly InsightDay[];
  readonly insights: InsightRecord[];
  readonly newSources: number;
  readonly createId: () => string;
  readonly log: (
    record: InsightRecord,
    kind: InsightChangeKind,
    lead?: InsightSignal,
  ) => void;
}): number {
  const { days, insights, createId, log } = input;
  const today = days.at(-1)!.day;
  let newSources = input.newSources;
  const records = insights.filter(({ family }) => family === "poorSource");

  for (const found of findPoorSources(days)) {
    const signal = signalOf(found);
    const same = records.filter(
      ({ signals }) => signals[0]!.name === found.name,
    );
    const known =
      same.find(({ status }) => status === "open") ??
      same.find(
        ({ status, lastDay }) =>
          status === "recovered" && today - lastDay <= RETURN_DAYS,
      );
    if (!known) {
      if (newSources >= MAX_NEW_POOR_SOURCES) continue;
      newSources += 1;
      const record: InsightRecord = {
        id: createId(),
        family: "poorSource",
        direction: "down",
        status: "open",
        important: false,
        startDay: today,
        lastDay: today,
        signals: [{ ...signal, day: today }],
        peak: -signal.change,
        automated: false,
        weekly: false,
        rebased: false,
        handling: null,
        handledPeak: null,
        referrer: {
          host: found.host,
          hosts: found.hosts,
          days: days.length,
        },
      };
      insights.push(record);
      records.push(record);
      log(record, "new", signal);
      continue;
    }
    if (known.status !== "open") log(known, "returned", signal);
    known.referrer = {
      days: days.length,
      ...known.referrer,
      host: found.host,
      hosts: found.hosts,
    };
    known.signals = [{ ...signal, day: today }];
    known.status = "open";
    known.lastDay = Math.max(known.lastDay, today);
    known.peak = Math.max(known.peak, -signal.change);
  }

  const sources = sumSources(days.slice(-WINDOW_DAYS));
  for (const record of records) {
    if (record.status !== "open" || today - record.lastDay < QUIET_DAYS)
      continue;
    const now = sources.get(record.signals[0]!.name);
    const enough = now !== undefined && now.sessions >= LEAST_SESSIONS;
    // Still poor, even if the others no longer show it.
    if (enough && (100 * now.engaged) / now.sessions < POOR_SHARE) continue;
    record.status = "recovered";
    // A source that hardly sends anyone is closed without a word.
    if (enough) log(record, "recovered");
  }
  return newSources;
}
