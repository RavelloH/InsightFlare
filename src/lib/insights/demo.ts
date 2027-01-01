import { DEMO_SITE_PROFILES } from "@/lib/demo/data/site-profiles";
import { fnv1a, mulberry32 } from "@/lib/demo/generators/utils";

import {
  INSIGHT_CATEGORY_FAMILIES,
  type InsightDetail,
  type InsightFeed,
  type InsightFeedItem,
  type InsightFilters,
  type InsightItem,
  type InsightPage,
  type InsightSettings,
} from "./api";
import { dueInsightDay, insightDayAt, insightDayStartMs } from "./calendar";
import type { InsightCause } from "./cause";
import {
  DEMO_INSIGHT_GOALS,
  DEMO_INSIGHTS,
  type DemoInsight,
} from "./demo-insights";
import { type InsightMetric, weekdayOf } from "./detect";
import type { InsightHandling } from "./lifecycle";
import { isPerfMetric } from "./performance";

/** Shows what the page looks like when insights are turned off. */
const OFF_SITE = "demo-site-006";
/** Has something that goes on right now. */
const LIVE_SITE = "demo-site-003";
const LIVE_HOURS = 3;
const HOUR_MS = 3_600_000;
const settingsBySite = new Map<string, InsightSettings>();
/** Null once a decision that the demo starts with was taken back. */
const handlingById = new Map<
  string,
  { how: InsightHandling; by: string; at: number } | null
>();

function demoSettings(siteId: string): InsightSettings {
  const known = settingsBySite.get(siteId);
  if (known) return known;
  const timeZone = "UTC";
  const runSlot = 6;
  if (siteId === OFF_SITE)
    return {
      enabled: false,
      timeZone,
      runSlot,
      pending: null,
      lastDay: null,
      lastRunAt: null,
      failed: false,
      historyDays: null,
    };
  const lastDay = dueInsightDay(Date.now(), timeZone, runSlot);
  return {
    enabled: true,
    timeZone,
    runSlot,
    pending: null,
    lastDay,
    lastRunAt: insightDayStartMs(lastDay + 1, timeZone) + 3 * 3_600_000 + 9_000,
    failed: false,
    historyDays: 180,
  };
}

const isRate = (metric: InsightMetric) =>
  isPerfMetric(metric) ||
  metric === "goal" ||
  metric === "bounceRate" ||
  metric === "duration" ||
  metric === "unknownCountry" ||
  metric === "engagement";

function decisionOf(id: string, { handled, last }: DemoInsight, today: number) {
  const known = handlingById.get(id);
  if (known !== undefined) return known;
  return (
    handled && {
      how: handled[0],
      by: handled[1],
      // In the morning after the change was found.
      at: insightDayStartMs(today - last + 1, "UTC") + 9.4 * 3_600_000,
    }
  );
}

/** Visitors of the last 24 hours, of which the last ones are far too many. */
function demoLiveItem(siteId: string, timeZone: string, usual: number) {
  const now = Date.now();
  const endMs = now - (now % (HOUR_MS / 2));
  const from = endMs - 24 * HOUR_MS;
  const perHour = usual / 24;
  const random = mulberry32(fnv1a(siteId));
  const values = Array.from({ length: 24 }, (_, index) =>
    Math.round(
      perHour *
        (0.85 + 0.3 * random()) *
        (index < 24 - LIVE_HOURS ? 1 : 3 + index - 21),
    ),
  );
  const count = (all: readonly number[]) =>
    all.reduce((sum, value) => sum + value, 0);
  const day = insightDayAt(endMs - 1, timeZone);
  const id = `${siteId}-insight-live`;
  const handled = handlingById.get(id);
  const value = count(values.slice(-LIVE_HOURS));
  const signal = {
    metric: "visitors",
    name: "",
    window: "hours",
    hours: LIVE_HOURS,
    value,
    expected: Math.round(LIVE_HOURS * perHour),
    change: value / (LIVE_HOURS * perHour) - 1,
    strong: true,
  } as const;
  const source = {
    ...signal,
    metric: "source",
    name: "reddit.com",
    value: Math.round(value * 0.7),
    expected: Math.round(signal.expected * 0.03),
  } as const;
  const item: InsightItem = {
    id,
    family: "traffic",
    direction: "up",
    status: "open",
    important: true,
    automated: false,
    weekly: false,
    startDay: day,
    lastDay: day,
    timeZone,
    handling: handled?.how ?? null,
    handledAt: handled?.at ?? null,
    handledBy: handled?.by ?? null,
    createdAt: endMs - HOUR_MS,
    updatedAt: endMs,
    signals: [
      { ...signal, day },
      { ...source, day },
    ],
    live: {
      active: true,
      seenAt: endMs,
      toldAt: endMs - HOUR_MS,
      peak: value - signal.expected,
      signal,
    },
    hourly: { from, values },
  };
  return {
    item,
    steps: [{ kind: "live" as const, day, index: 0, share: 1 }],
  };
}

/** The sources and pages that at least half of a change of visitors came from. */
function demoCause([lead, ...others]: InsightItem["signals"]):
  InsightCause | undefined {
  if (lead?.metric !== "visitors") return undefined;
  if (lead.window !== "day" && lead.window !== "week") return undefined;
  const items = others.flatMap(({ metric, name, value, expected }) =>
    (metric === "source" || metric === "page") &&
    (value - expected) / (lead.value - lead.expected) >= 0.5
      ? [{ metric, name, value, expected }]
      : [],
  );
  const { metric, name, day, window } = lead;
  return items.length
    ? { metric, name, day, window, items: items.slice(0, 2) }
    : undefined;
}

function demoItems(siteId: string, lastDay: number, timeZone: string) {
  const profile = DEMO_SITE_PROFILES.find(({ id }) => id === siteId);
  const usual = (profile?.dailyPvRange[0] ?? 0) / 4;
  const live =
    siteId === LIVE_SITE ? [demoLiveItem(siteId, timeZone, usual)] : [];
  const daily = (DEMO_INSIGHTS[siteId] ?? []).map((insight, index) => {
    const lastSeen = lastDay - insight.last;
    const weekly = insight.signals.every(([, , , , window]) => window);
    const id = `${siteId}-insight-${index + 1}`;
    const handled = decisionOf(id, insight, lastDay);
    const item: Omit<InsightItem, "series"> = {
      id,
      family: insight.family,
      direction: insight.direction,
      status: insight.status,
      important: insight.important ?? false,
      automated: insight.automated ?? false,
      // A p75 or a share of 7 days is not a sum that hides how long it lasted.
      weekly:
        weekly &&
        insight.family !== "performance" &&
        insight.family !== "poorSource",
      startDay: lastDay - insight.start,
      lastDay: lastSeen,
      timeZone,
      handling: handled?.how ?? null,
      handledAt: handled?.at ?? null,
      handledBy: handled?.by ?? null,
      createdAt:
        insightDayStartMs(lastDay - insight.start + 1, timeZone) +
        3 * 3_600_000,
      updatedAt: insightDayStartMs(lastSeen + 1, timeZone) + 3 * 3_600_000,
      // A new source was not seen in any of the days before.
      ...(insight.family === "referrer" || insight.family === "poorSource"
        ? { referrer: { host: insight.signals[0]![1], days: 180 } }
        : {}),
      signals: insight.signals.map(
        ([metric, name, share, expectedShare, window], at) => {
          // Amounts of money are as shown as well.
          const count = (of: number) =>
            isRate(metric) || metric === "revenue"
              ? of
              : Math.round(usual * of);
          const value = count(share);
          const expected = count(expectedShare);
          return {
            metric,
            name,
            value,
            expected,
            window: window ?? "day",
            change: (value - expected) / Math.max(expected, 1),
            strong: true,
            day: lastSeen,
            ...(at === 0 && insight.segment
              ? { segment: insight.segment }
              : {}),
            ...(at === 0 && insight.orders
              ? {
                  orders: {
                    value: insight.orders[0],
                    expected: insight.orders[1],
                  },
                }
              : {}),
          };
        },
      ),
    };
    const steps = stepsOf(insight, lastDay);
    if (item.family === "referrer") return { item, steps };
    const cause = demoCause(item.signals);
    return {
      item: {
        ...item,
        ...(cause ? { cause } : {}),
        series: demoSeries(item, steps, lastDay),
      },
      steps,
    };
  });
  return [...live, ...daily].sort(
    (left, right) =>
      right.item.lastDay - left.item.lastDay ||
      (left.item.id < right.item.id ? 1 : -1),
  );
}

export function demoInsightPage(
  siteId: string,
  { category, status, important }: InsightFilters,
): InsightPage {
  const settings = demoSettings(siteId);
  const items =
    settings.lastDay === null
      ? []
      : demoItems(siteId, settings.lastDay, settings.timeZone)
          .map(({ item }) => item)
          .filter(
            (item) =>
              (category
                ? INSIGHT_CATEGORY_FAMILIES[category].includes(item.family)
                : item.family !== "referrer") &&
              (!status ||
                (status === "handled"
                  ? item.handling !== null
                  : item.status === status &&
                    (status !== "open" || item.handling === null))) &&
              (!important || item.important),
          );
  return {
    settings,
    items,
    goals: DEMO_INSIGHT_GOALS,
    next: null,
  };
}

/** All demo sites belong to teams that everyone may see. */
export function demoInsightFeed(
  teamIds: readonly string[],
  siteId: string | undefined,
  {
    current,
    limit,
    cursor,
    ...filters
  }: InsightFilters & {
    readonly current?: boolean;
    readonly limit: number;
    readonly cursor?: { readonly day: number; readonly id: string };
  },
): InsightFeed {
  const sites = DEMO_SITE_PROFILES.filter(({ teamId }) =>
    teamIds.includes(teamId),
  ).map(({ id }) => id);
  const today = insightDayAt(Date.now(), "UTC");
  const found = sites
    .filter((id) => !siteId || id === siteId)
    .flatMap((id) =>
      demoInsightPage(id, filters).items.map((item): InsightFeedItem => ({
        ...item,
        siteId: id,
      })),
    )
    .filter(
      (item) =>
        !current ||
        (item.handling === null &&
          (item.status === "open" || item.lastDay >= today - 7)),
    )
    .sort(
      (left, right) =>
        (current ? Number(right.important) - Number(left.important) : 0) ||
        right.lastDay - left.lastDay ||
        (left.id < right.id ? 1 : -1),
    )
    .filter(
      ({ lastDay, id }) =>
        !cursor ||
        lastDay < cursor.day ||
        (lastDay === cursor.day && id < cursor.id),
    );
  const items = found.slice(0, limit);
  const last = items.at(-1);
  return {
    sites: sites.map((id) => {
      const { enabled, timeZone, runSlot, lastDay } = demoSettings(id);
      return { id, enabled, timeZone, runSlot, lastDay };
    }),
    items,
    goals: DEMO_INSIGHT_GOALS,
    next:
      found.length > limit && last && !current
        ? `${last.lastDay}.${last.id}`
        : null,
  };
}

function stepsOf(insight: DemoInsight, lastDay: number) {
  const { status, start, last } = insight;
  const course: NonNullable<DemoInsight["course"]> =
    insight.course ??
    (status === "recovered"
      ? [
          ["new", start],
          ["recovered", last - 2],
        ]
      : [["new", start]]);
  return course.map(([kind, before, index = 0, share = 1]) => ({
    kind,
    day: lastDay - before,
    index,
    share,
  }));
}

function demoSeries(
  item: Omit<InsightItem, "series">,
  steps: ReturnType<typeof stepsOf>,
  today: number,
): InsightItem["series"] {
  const lead = item.signals[0]!;
  const isShare = isRate(lead.metric);
  const length = lead.window === "month" ? 28 : lead.window === "week" ? 7 : 1;
  const perDay = (value: number) => (isShare ? value : value / length);
  const random = mulberry32(fnv1a(item.id));
  const isTrend = item.family === "trend";
  const first = item.startDay - (isTrend ? 55 : 28);
  const last = Math.min(today, item.lastDay + 7);
  const start = item.startDay - length + 1;
  const end = item.status === "level" || isTrend ? last : item.lastDay;
  /** How much of the change was there on a day; none while it was over. */
  const shareOn = (day: number) => {
    if (day < start || day > end) return 0;
    // A long trend does not start from one day to the next.
    if (isTrend) return Math.min(1, 0.4 + (day - start) / length);
    // That it was over is told two days after the last unusual one.
    const step = steps
      .filter((other) => other.day - Number(other.kind === "recovered") <= day)
      .at(-1);
    return step?.kind === "recovered" ? 0 : (step?.share ?? 1);
  };
  return {
    first,
    values: Array.from({ length: last - first + 1 }, (_, index) => {
      const day = first + index;
      const weekend = [0, 6].includes(weekdayOf(day)) && !isShare ? 0.8 : 1.05;
      const noise = weekend * (0.93 + 0.14 * random());
      const level = perDay(
        lead.expected + (lead.value - lead.expected) * shareOn(day),
      );
      const value =
        day === item.lastDay && lead.window === "day" ? level : level * noise;
      return isShare ? Math.round(value * 100) / 100 : Math.round(value);
    }),
  };
}

export function demoInsightDetail(
  siteId: string,
  id: string,
): InsightDetail | null {
  const settings = demoSettings(siteId);
  const found =
    settings.lastDay === null
      ? undefined
      : demoItems(siteId, settings.lastDay, settings.timeZone).find(
          ({ item }) => item.id === id,
        );
  if (!found) return null;
  const { item, steps } = found;
  return {
    changes: steps.map(({ kind, day, index, share }) => {
      const signal = item.signals[index] ?? item.signals[0]!;
      const { value, expected } = signal;
      return {
        kind,
        day,
        lead:
          kind === "level" || kind === "recovered"
            ? null
            : {
                ...signal,
                value: isRate(signal.metric)
                  ? value
                  : Math.round(expected + (value - expected) * share),
              },
      };
    }),
  };
}

export function saveDemoInsightSettings(
  siteId: string,
  input: {
    readonly enabled: boolean;
    readonly timeZone: string;
    readonly runSlot?: number;
    readonly onlySwitch?: boolean;
  },
): InsightSettings {
  const before = demoSettings(siteId);
  const timeZone = input.onlySwitch ? before.timeZone : input.timeZone;
  const settings: InsightSettings = {
    enabled: input.enabled,
    timeZone,
    runSlot: (input.onlySwitch ? undefined : input.runSlot) ?? before.runSlot,
    pending: null,
    ...(input.enabled
      ? {
          lastDay: insightDayAt(Date.now(), timeZone) - 1,
          lastRunAt: before.lastRunAt ?? Date.now(),
          historyDays: 180,
        }
      : {
          lastDay: before.lastDay,
          lastRunAt: before.lastRunAt,
          historyDays: before.historyDays,
        }),
    failed: false,
  };
  settingsBySite.set(siteId, settings);
  return settings;
}

export function saveDemoInsightHandling(
  id: string,
  how: InsightHandling | null,
): "saved" {
  handlingById.set(id, how && { how, by: "Demo User", at: Date.now() });
  return "saved";
}

/** Null when insights are off. */
export function requestDemoInsightRun(siteId: string): InsightSettings | null {
  const settings = demoSettings(siteId);
  return settings.enabled ? saveDemoInsightSettings(siteId, settings) : null;
}
