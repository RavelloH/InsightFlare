import type { InsightCounts, InsightDay } from "@/lib/insights/day-summary";

const WEEKDAY_VISITORS = [60, 62, 58, 61, 59, 40, 38];
export const VISITOR = JSON.stringify([
  "Chrome",
  "Windows",
  "DE",
  "Europe/Berlin",
]);

export type DayChange = Partial<Omit<InsightDay, "counts" | "day">> & {
  counts?: Partial<Record<keyof InsightDay["counts"], InsightCounts>>;
};

/** An ordinary day; the counts vary a little, but never by chance. */
export function ordinaryDay(day: number, change: DayChange = {}): InsightDay {
  const visitors =
    change.visitors ?? WEEKDAY_VISITORS[day % 7]! + ((day * 5) % 7) - 3;
  const google = Math.round(visitors * 0.6);
  const { counts, ...rest } = change;
  return {
    day,
    visitors,
    visits: visitors * 2,
    sessions: visitors,
    bounces: Math.round(visitors * 0.5),
    durationMs: visitors * 60_000,
    clients: { [VISITOR]: visitors },
    goals: {},
    ...rest,
    counts: {
      source: { "google.com": google, "": visitors - google },
      page: { "/": visitors, "/docs": Math.round(visitors / 3) },
      country: { DE: visitors },
      campaign: {},
      event: { signup: 14 + (day % 3) },
      ...counts,
    },
  };
}

export const FIRST_DAY = 20_454;
export function site(
  length: number,
  changes: (fromEnd: number) => DayChange | undefined = () => undefined,
): InsightDay[] {
  return Array.from({ length }, (_, index) =>
    ordinaryDay(FIRST_DAY + index, changes(length - 1 - index)),
  );
}
