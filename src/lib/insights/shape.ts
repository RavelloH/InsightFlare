import { type InsightSignal, weekdayOf } from "./detect";
import type { InsightRecord } from "./lifecycle";
import { median } from "./statistics";

export type InsightShape = "brief" | "step" | "gradual";

export type ShapedInsight = Pick<
  InsightRecord,
  "family" | "startDay" | "lastDay" | "series"
> & { readonly signals: readonly InsightSignal[] };

const WEEK = 7;
const BASELINE_DAYS = 28;
/** A day with this much of the change still shows it. */
const HELD = 0.5;
/** Days since its start before a change can be said to have stayed. */
const STEP_DAYS = 6;
/** A change that is over within this many days was brief. */
const BRIEF_DAYS = 3;
/** A smaller change a day is lost in the usual ups and downs. */
const LEAST_CHANGE = 5;
/** Days of a new level that may fall short of it. */
const STEP_SHARE = 0.7;
/** Each of the weeks before has to add this much of the change. */
const GRADUAL_RISE = 0.15;

/**
 * How a change came and went, by the daily numbers kept with it. Says nothing
 * unless the numbers are clear.
 */
export function insightShape({
  family,
  signals,
  startDay,
  series,
}: ShapedInsight): InsightShape | undefined {
  if (family !== "traffic" && family !== "event") return undefined;
  const lead = signals[0]!;
  if (!series || lead.window === "hours" || lead.window === "month")
    return undefined;
  // A week was judged, so the change began up to a week before it was found.
  const start = lead.window === "week" ? startDay - WEEK + 1 : startDay;
  const sign = lead.value > lead.expected ? 1 : -1;
  const days = series.values.flatMap((value, index) =>
    value === null ? [] : [{ day: series.first + index, value }],
  );
  const before = days.filter(
    ({ day }) => day < start && day >= start - BASELINE_DAYS,
  );
  if (before.length < 2 * WEEK) return undefined;
  const usualOf = new Map(
    Array.from({ length: WEEK }, (_, weekday) => {
      const same = before.filter(({ day }) => weekdayOf(day) === weekday);
      return [
        weekday,
        median((same.length ? same : before).map((d) => d.value)),
      ];
    }),
  );
  const changeOn = ({ day, value }: (typeof days)[number]) =>
    sign * (value - usualOf.get(weekdayOf(day))!);
  const size =
    Math.abs(lead.value - lead.expected) / (lead.window === "week" ? WEEK : 1);
  if (size < LEAST_CHANGE) return undefined;

  // Weeks that climbed towards it, the oldest first.
  const weeks = [3, 2, 1].map((back) =>
    before.filter(
      ({ day }) =>
        day >= start - back * WEEK && day < start - (back - 1) * WEEK,
    ),
  );
  if (weeks.every((week) => week.length >= 5)) {
    const level = weeks.map(
      (week) => week.reduce((sum, day) => sum + changeOn(day), 0) / week.length,
    );
    if (
      level[1]! - level[0]! >= GRADUAL_RISE * size &&
      level[2]! - level[1]! >= GRADUAL_RISE * size
    )
      return "gradual";
  }

  const since = days.filter(({ day }) => day >= start);
  const held = since.map((day) => changeOn(day) >= HELD * size);
  const early = before.filter(({ day }) => day >= start - WEEK);
  const wasQuiet =
    early.filter((day) => changeOn(day) >= HELD * size).length <= 1;
  if (!wasQuiet) return undefined;
  const first = held.indexOf(true);
  if (first < 0) return undefined;
  const last = held.lastIndexOf(true);
  // A few days, and then as usual again.
  if (held.filter(Boolean).length <= BRIEF_DAYS && last - first < BRIEF_DAYS)
    return held.length - 1 - last >= 3 ? "brief" : undefined;
  const after = held.slice(first);
  return after.length >= STEP_DAYS &&
    after.filter(Boolean).length >= STEP_SHARE * after.length &&
    after.slice(-2).every(Boolean)
    ? "step"
    : undefined;
}
