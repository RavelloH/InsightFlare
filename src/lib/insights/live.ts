import { insightDayAt, insightDayStartMs } from "./calendar";
import type { InsightWindows } from "./day-summary";
import { type InsightSignal, perDay, weekdayOf } from "./detect";
import {
  type InsightChange,
  type InsightHours,
  type InsightRecord,
  isLiveOnly,
} from "./lifecycle";
import { countTailScore, fitBaseline, median } from "./statistics";

export const HALF_HOUR_MS = 1_800_000;
export const HOUR_MS = 2 * HALF_HOUR_MS;
const WINDOW_HOURS = [1, 3] as const;
/** Visits from this long before a day have a part in its first windows. */
export const WINDOW_LOOKBACK_MS = 3 * HOUR_MS;
/** Half hours of a usual day. */
const DAY_SLOTS = 48;
/** Half hours after midnight in which clocks may change. */
const NIGHT_SLOTS = 6;

const HISTORY_DAYS = 28;
/** Yesterday may not have been counted yet. */
export const LIVE_DAYS_READ = HISTORY_DAYS + 2;

const SPIKE_SCORE = 1e-4;
const SPIKE_RATIO = 3;
/** Fewer visitors than this cannot be a spike, whatever is usual. */
export const LEAST_SPIKE = 20;
/** A spike that was not seen for this long is over. */
const SPIKE_PAUSE_MS = 3 * HOUR_MS;

export const LEAST_SILENCE_MS = 2 * HOUR_MS;
/** Compared with the longest silence of the past weeks. */
const SILENCE_RATIO = 1.5;
const LEAST_MISSED = 5;

/** A spike that keeps growing is told once a day at most. */
const TELL_AGAIN_MS = 24 * HOUR_MS;
/** What comes back this many days after its end is still the same matter. */
const SAME_DAYS = 3;

/** When the last full half hour of a site's day ended. */
export function halfHourEnd(at: number, timeZone: string): number {
  const today = insightDayStartMs(insightDayAt(at, timeZone), timeZone);
  return today + Math.floor((at - today) / HALF_HOUR_MS) * HALF_HOUR_MS;
}

/** Counts the windows of one day; visits have to come in order. */
export class WindowCounter {
  private readonly differences: number[][];
  private readonly slots: number;
  private readonly before = new Map<string, number>();
  private first: number | null = null;
  private last: number | null = null;
  private gap = 0;

  constructor(
    private readonly startMs: number,
    endMs: number,
  ) {
    this.slots = Math.ceil((endMs - startMs) / HALF_HOUR_MS);
    this.differences = WINDOW_HOURS.map(() =>
      Array.from({ length: this.slots + 1 }, () => 0),
    );
  }

  add(at: number, visitor: string) {
    const slot = Math.floor((at - this.startMs) / HALF_HOUR_MS);
    const before = this.before.get(visitor) ?? -Infinity;
    if (slot !== before) {
      this.before.set(visitor, slot);
      WINDOW_HOURS.forEach((hours, index) => {
        // Windows that already have the visitor do not count them again.
        const from = Math.max(slot, before + 2 * hours, 0);
        const to = Math.min(slot + 2 * hours, this.slots);
        if (from >= to) return;
        this.differences[index]![from]! += 1;
        this.differences[index]![to]! -= 1;
      });
    }
    if (at < this.startMs) return;
    this.first ??= at;
    if (this.last !== null) this.gap = Math.max(this.gap, at - this.last);
    this.last = at;
  }

  windows(): InsightWindows {
    const [one, three] = this.differences.map((differences) => {
      let count = 0;
      return differences
        .slice(0, this.slots)
        .map((difference) => (count += difference));
    });
    const { first, last, gap } = this;
    return { one: one!, three: three!, first, last, gap };
  }
}

export interface LiveDay {
  readonly day: number;
  readonly windows: InsightWindows;
}
/** The half hour that has just ended. */
export interface LiveMoment {
  readonly day: number;
  /** Half hours of the day before it. */
  readonly slot: number;
  /** All half hours of the day; clocks may change on it. */
  readonly slots: number;
}

/**
 * The same time on another day. Clocks change in the night, so what comes later
 * is counted from the end of the day.
 */
const slotOn = ({ windows }: LiveDay, { slot, slots }: LiveMoment): number =>
  slot < NIGHT_SLOTS ? slot : slot + windows.one.length - slots;

/** The last four weeks, or null while there is less than that. */
function historyOf(days: readonly LiveDay[], { day }: LiveMoment) {
  const history = days
    .filter((other) => other.day < day)
    .sort((left, right) => left.day - right.day)
    .slice(-HISTORY_DAYS);
  return history.length === HISTORY_DAYS ? history : null;
}

/** Far more visitors in the last 1 or 3 hours than usual at that time. */
export function detectSpike(
  counts: { readonly one: number; readonly three: number },
  moment: LiveMoment,
  days: readonly LiveDay[],
): InsightSignal | null {
  const history = historyOf(days, moment);
  if (!history) return null;
  const weekdays = history.map(({ day }) => weekdayOf(day));
  const found = (["one", "three"] as const).flatMap(
    (window, index): InsightSignal[] => {
      const value = counts[window];
      if (value < LEAST_SPIKE) return [];
      const { level, weekday, dispersion } = fitBaseline(
        history.map((day) => day.windows[window][slotOn(day, moment)] ?? 0),
        weekdays,
      );
      const expected = level * weekday[weekdayOf(moment.day)]!;
      return value - expected >= LEAST_SPIKE &&
        value >= SPIKE_RATIO * Math.max(expected, 1) &&
        countTailScore(value, Math.max(expected, 0.3), dispersion) < SPIKE_SCORE
        ? [
            {
              metric: "visitors",
              name: "",
              window: "hours",
              hours: WINDOW_HOURS[index]!,
              value,
              expected,
              change: (value - expected) / Math.max(expected, 1),
              strong: true,
            },
          ]
        : [];
    },
  );
  return found.sort((left, right) => perDay(right) - perDay(left))[0] ?? null;
}

/** The longest time without a visit, also over midnight. */
function longestSilence(days: readonly LiveDay[]): number {
  let longest = 0;
  let last: number | null = null;
  let before: number | null = null;
  for (const { day, windows } of days) {
    // What happened on a day that is missing is not known.
    if (before !== null && day !== before + 1) last = null;
    before = day;
    if (windows.first === null) continue;
    if (last !== null) longest = Math.max(longest, windows.first - last);
    longest = Math.max(longest, windows.gap);
    last = windows.last;
  }
  return longest;
}

/** No visits for much longer than there ever were none in four weeks. */
export function detectSilence(
  silentMs: number,
  moment: LiveMoment,
  days: readonly LiveDay[],
): InsightSignal | null {
  if (silentMs < LEAST_SILENCE_MS) return null;
  const history = historyOf(days, moment);
  if (!history) return null;
  const longest = longestSilence(history);
  if (longest === 0 || silentMs < SILENCE_RATIO * longest) return null;

  const silent = Math.floor(silentMs / HALF_HOUR_MS);
  const slots = Math.min(DAY_SLOTS, silent);
  const byDay = new Map(days.map((day) => [day.day, day.windows]));
  const usual = median(
    history.flatMap((day) => {
      const end = slotOn(day, moment);
      let visitors = 0;
      for (let slot = end; slot > end - slots; slot -= 1) {
        const windows = slot < 0 ? byDay.get(day.day - 1) : day.windows;
        if (!windows) return [];
        // Every half hour is a part of two hours.
        visitors += (windows.one.at(slot) ?? 0) / 2;
      }
      return [visitors];
    }),
  );
  // A site with a visitor now and then is often without any for some days, so
  // no more than one day counts here.
  return usual >= LEAST_MISSED
    ? {
        metric: "stopped",
        name: "",
        window: "hours",
        hours: Math.floor(silentMs / HOUR_MS),
        value: 0,
        expected: (usual * silent) / slots,
        change: -1,
        strong: true,
      }
    : null;
}

export interface LiveFinding {
  readonly signal: InsightSignal;
  /** The source that brought most of the visitors. */
  readonly source?: InsightSignal;
  readonly hourly?: InsightHours;
}

/** Whether people should hear again about what they have heard of before. */
function isWorthTelling(
  record: InsightRecord,
  size: number,
  now: number,
): boolean {
  // Visits were back in between, so this is another silence.
  if (record.family === "stopped") return record.status !== "open";
  const toldAt = record.live?.toldAt ?? null;
  if (toldAt !== null && now - toldAt < TELL_AGAIN_MS) return false;
  const told = toldAt === null ? 0 : record.live!.peak;
  if (record.handling)
    return size >= 2 * Math.max(record.handledPeak ?? 0, told);
  return size >= (toldAt === null ? record.peak : 2 * told);
}

/**
 * Adds what is happening right now to the insights of a site. The analysis of
 * the day goes on with the same insight afterwards.
 */
export function followLiveInsights(input: {
  readonly now: number;
  /** The present day of the site. */
  readonly day: number;
  readonly insights: readonly InsightRecord[];
  readonly spike: LiveFinding | null;
  readonly silence: LiveFinding | null;
  /** There was a visit just now. */
  readonly hasVisits: boolean;
  readonly createId: () => string;
}): { readonly insights: InsightRecord[]; readonly changes: InsightChange[] } {
  const { now, day, spike, silence, hasVisits } = input;
  const touched: InsightRecord[] = [];
  const changes: InsightChange[] = [];
  const log = (
    { id, handling }: InsightRecord,
    kind: "live" | "ended",
    lead: InsightSignal,
  ) =>
    changes.push({
      insightId: id,
      kind,
      day,
      lead,
      handled: handling !== null,
      live: true,
    });

  for (const [family, direction, finding] of [
    ["traffic", "up", spike],
    ["stopped", "down", silence],
  ] as const) {
    const alike = input.insights.filter(
      (insight) => insight.family === family && insight.direction === direction,
    );
    if (!finding) {
      for (const record of alike) {
        const { live } = record;
        if (!live?.active) continue;
        const isOver =
          family === "stopped"
            ? hasVisits
            : now - live.seenAt >= SPIKE_PAUSE_MS;
        if (!isOver) continue;
        // What a whole day has found is over when a whole day says so.
        const isEnd = isLiveOnly(record);
        const ended: InsightRecord = {
          ...record,
          status: isEnd ? "recovered" : record.status,
          live: {
            ...live,
            active: false,
            isEndTold: isEnd || live.isEndTold,
          },
        };
        if (isEnd && !live.isEndTold) log(ended, "ended", live.signal);
        touched.push(ended);
      }
      continue;
    }

    const { signal, source, hourly } = finding;
    const seen = {
      active: true,
      seenAt: now,
      signal,
      ...(source ? { source: source.name } : {}),
      ...(hourly ? { hourly } : {}),
    };
    const size = perDay(signal);
    const evidence = [signal, ...(source ? [source] : [])].map((item) => ({
      ...item,
      day,
      at: now,
    }));
    const known =
      alike.find(({ status }) => status === "open") ??
      alike
        .filter(
          ({ rebased, lastDay }) => !rebased && day - lastDay <= SAME_DAYS,
        )
        .sort((left, right) => right.lastDay - left.lastDay)[0];
    if (!known) {
      const record: InsightRecord = {
        id: input.createId(),
        family,
        direction,
        status: "open",
        important: true,
        startDay: day,
        lastDay: day,
        signals: evidence,
        peak: size,
        automated: false,
        weekly: false,
        rebased: false,
        handling: null,
        handledPeak: null,
        live: { ...seen, toldAt: now, peak: size },
        ...(hourly ? { hourly } : {}),
      };
      touched.push(record);
      log(record, "live", signal);
      continue;
    }

    const isTold = isWorthTelling(known, size, now);
    const before = known.live;
    // Seeing what is not worth a message does not count as telling it.
    const toldAt = before?.toldAt ?? null;
    const isRecent = toldAt !== null && now - toldAt < TELL_AGAIN_MS;
    const record: InsightRecord = {
      ...known,
      status: "open",
      lastDay: Math.max(known.lastDay, day),
      live: {
        ...seen,
        toldAt: isTold ? now : toldAt,
        peak:
          isTold || !before || toldAt === null
            ? size
            : isRecent
              ? Math.max(before.peak, size)
              : before.peak,
        isEndTold: isTold ? false : before?.isEndTold,
      },
    };
    // A silence is as long as it is now, a spike as high as it ever was.
    if (isLiveOnly(known) && (family === "stopped" || size >= known.peak)) {
      record.signals = evidence;
      record.peak = size;
      if (hourly) record.hourly = hourly;
    }
    if (isTold) {
      record.handling = null;
      record.handledPeak = null;
      record.important = true;
      log(record, "live", signal);
    }
    touched.push(record);
  }
  return { insights: touched, changes };
}
