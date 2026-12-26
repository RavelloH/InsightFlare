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
import { type InsightMetric, weekdayOf } from "./detect";
import type { InsightChangeKind, InsightHandling } from "./lifecycle";

/** Shows what the page looks like when insights are turned off. */
const OFF_SITE = "demo-site-006";
const settingsBySite = new Map<string, InsightSettings>();
const handlingById = new Map<string, { how: InsightHandling; at: number }>();

type Signal = readonly [
  metric: InsightMetric,
  name: string,
  value: number,
  expected: number,
  window?: "day" | "week" | "month",
];
interface DemoInsight extends Pick<
  InsightItem,
  "family" | "direction" | "status"
> {
  readonly important?: boolean;
  readonly automated?: boolean;
  /** Days before the last analyzed one. */
  readonly start: number;
  readonly last: number;
  readonly signals: readonly Signal[];
  readonly course?: readonly (readonly [InsightChangeKind, number])[];
}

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

/** Made up, but with the names that the other pages of the site show. */
function demoInsights(siteId: string): DemoInsight[] {
  const profile = DEMO_SITE_PROFILES.find(({ id }) => id === siteId);
  if (!profile) return [];
  const usual = Math.round(profile.dailyPvRange[0] / 4);
  const part = (share: number) => Math.round(usual * share);
  const page = (index: number) =>
    profile.paths[index % profile.paths.length] ?? "/";
  const event = profile.eventNames[1] ?? profile.eventNames[0] ?? "signup";
  const country = profile.topCountries[0]?.code ?? "US";
  return [
    {
      family: "traffic",
      direction: "up",
      status: "open",
      important: true,
      start: 1,
      last: 0,
      signals: [
        ["visitors", "", part(2.6), part(1.02)],
        ["source", "reddit.com", part(1.42), part(0.03)],
        ["page", page(7), part(1.5), part(0.06)],
        ["country", country, part(1.1), part(0.34)],
        ["bounceRate", "", 64, 47],
      ],
      course: [
        ["new", 1],
        ["bigger", 0],
      ],
    },
    ...(siteId === "demo-site-001"
      ? [
          {
            family: "goal",
            direction: "down",
            status: "open",
            important: true,
            start: 3,
            last: 0,
            signals: [["goal", "demo-goal-signup", 1.3, 3.2, "week"]],
          } satisfies DemoInsight,
        ]
      : []),
    {
      family: "event",
      direction: "up",
      status: "recovered",
      start: 7,
      last: 6,
      signals: [["event", event, part(0.09), part(0.03)]],
    },
    {
      family: "traffic",
      direction: "up",
      status: "level",
      start: 26,
      last: 12,
      signals: [
        ["page", page(3), part(0.42), part(0.14)],
        ["source", "google.com", part(0.5), part(0.3)],
      ],
      course: [
        ["new", 26],
        ["level", 12],
      ],
    },
    {
      family: "traffic",
      direction: "up",
      status: "recovered",
      automated: true,
      start: 15,
      last: 15,
      signals: [
        ["visitors", "", part(1.7), part(0.98)],
        ["source", "", part(0.95), part(0.25)],
        ["bounceRate", "", 78, 46],
      ],
    },
    {
      family: "trend",
      direction: "up",
      status: "trend",
      start: 19,
      last: 19,
      signals: [["visitors", "", usual * 31, usual * 24, "month"]],
    },
    {
      family: "stopped",
      direction: "down",
      status: "recovered",
      important: true,
      start: 24,
      last: 24,
      signals: [["stopped", "", 0, part(1.01)]],
    },
  ];
}

function demoItems(siteId: string, lastDay: number, timeZone: string) {
  return demoInsights(siteId)
    .map((insight, index) => {
      const lastSeen = lastDay - insight.last;
      const weekly = insight.signals.every(([, , , , window]) => window);
      const id = `${siteId}-insight-${index + 1}`;
      const handled = handlingById.get(id);
      const item: InsightItem = {
        id,
        family: insight.family,
        direction: insight.direction,
        status: insight.status,
        important: insight.important ?? false,
        automated: insight.automated ?? false,
        weekly,
        startDay: lastDay - insight.start,
        lastDay: lastSeen,
        timeZone,
        handling: handled?.how ?? null,
        handledAt: handled?.at ?? null,
        handledBy: handled ? "Demo" : null,
        createdAt:
          insightDayStartMs(lastDay - insight.start + 1, timeZone) +
          3 * 3_600_000,
        updatedAt: insightDayStartMs(lastSeen + 1, timeZone) + 3 * 3_600_000,
        signals: insight.signals.map(
          ([metric, name, value, expected, window]) => ({
            metric,
            name,
            value,
            expected,
            window: window ?? "day",
            change: (value - expected) / Math.max(expected, 1),
            strong: true,
            day: lastSeen,
          }),
        ),
      };
      return { item, course: insight.course };
    })
    .sort(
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
              (!category ||
                INSIGHT_CATEGORY_FAMILIES[category].includes(item.family)) &&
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
    goals: { "demo-goal-signup": "Signup completed" },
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
      const { enabled, timeZone, lastDay } = demoSettings(id);
      return { id, enabled, timeZone, lastDay };
    }),
    items,
    goals: { "demo-goal-signup": "Signup completed" },
    next:
      found.length > limit && last && !current
        ? `${last.lastDay}.${last.id}`
        : null,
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
  const { item, course } = found;
  const lead = item.signals[0]!;
  const days = lead.window === "month" ? 28 : lead.window === "week" ? 7 : 1;
  const isRate = lead.metric === "goal" || lead.metric === "bounceRate";
  const perDay = (value: number) => (isRate ? value : value / days);
  const random = mulberry32(fnv1a(id));
  const first = item.startDay - (item.family === "trend" ? 56 : 28);
  const last = Math.min(settings.lastDay!, item.lastDay + 14);
  const end = item.status === "level" ? last : item.lastDay;
  const start = item.family === "trend" ? item.startDay - 27 : item.startDay;
  const kinds: (readonly [InsightChangeKind, number])[] =
    course?.map(([kind, before]) => [kind, settings.lastDay! - before]) ??
    (item.status === "recovered"
      ? [
          ["new", item.startDay],
          ["recovered", item.lastDay + 2],
        ]
      : [["new", item.startDay]]);
  return {
    changes: kinds.map(([kind, day]) => ({
      kind,
      day,
      lead: kind === "level" || kind === "recovered" ? null : lead,
    })),
    series: Array.from({ length: last - first + 1 }, (_, index) => {
      const day = first + index;
      const weekend = [0, 6].includes(weekdayOf(day)) && !isRate ? 0.8 : 1.05;
      const noise = weekend * (0.93 + 0.14 * random());
      const level = perDay(
        day >= start && day <= end ? lead.value : lead.expected,
      );
      const value = day === item.lastDay ? level : level * noise;
      return { day, value: isRate ? value : Math.round(value) };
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
  if (how) handlingById.set(id, { how, at: Date.now() });
  else handlingById.delete(id);
  return "saved";
}

/** Null when insights are off. */
export function requestDemoInsightRun(siteId: string): InsightSettings | null {
  const settings = demoSettings(siteId);
  return settings.enabled ? saveDemoInsightSettings(siteId, settings) : null;
}
