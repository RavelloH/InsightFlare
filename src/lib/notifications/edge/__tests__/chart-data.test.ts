import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TimeBucket } from "@/lib/edge/analytics/providers/d1/internal/core-time";
import { notificationChartOf } from "@/lib/notifications/chart";
import { loadNotificationChart } from "@/lib/notifications/edge/chart-data";
import type { NotificationRule } from "@/lib/notifications/edge/rule-store";
import type { NotificationMessageType } from "@/lib/notifications/message-types";

const queryHours = vi.hoisted(() => vi.fn());
const queryCalendar = vi.hoisted(() => vi.fn());
vi.mock(
  "@/lib/edge/analytics/providers/d1/internal/hourly-rollup-queries",
  async (original) => ({
    ...(await original<object>()),
    queryTrendForSitesFromHourlyRollupsPartial: queryHours,
  }),
);
vi.mock(
  "@/lib/edge/analytics/providers/d1/internal/overview",
  async (original) => ({
    ...(await original<object>()),
    queryTrendAggregate: queryCalendar,
  }),
);

const HOUR = 3600;
const DAY = 24 * HOUR;
/** A Tuesday, half past twelve. */
const NOW = Date.UTC(2026, 5, 30, 12, 30) / 1000;
const FULL_HOUR = NOW - HOUR / 2;

const row = (bucket: number, count: number) => ({
  bucket,
  timestampMs: 0,
  views: count,
  visitors: count,
  sessions: count,
  bounces: count / 2,
  totalDuration: count * 4000,
  durationViews: count,
});
const countHours = (count: (index: number) => number) =>
  queryHours.mockImplementation(
    async (_env, [siteId]: string[], _window, buckets: TimeBucket[]) =>
      new Map([[siteId, buckets.map(({ index }) => row(index, count(index)))]]),
  );

const item = {
  metric: "visitors",
  window: { kind: "rolling", hours: 1 },
  compare: "value",
  operator: "<",
  value: 120,
};
const rule = (
  conditions: object[] = [],
  values: Partial<NotificationRule> = {},
) =>
  ({
    siteId: "site-1",
    schedule: { kind: "interval", everyMinutes: 60 },
    condition: {
      version: 2,
      timezone: "UTC",
      combinator: "any",
      conditions,
    },
    ...values,
  }) as NotificationRule;
const load = (
  type: NotificationMessageType,
  data: Record<string, unknown> | undefined,
  from: NotificationRule = rule(),
) =>
  loadNotificationChart(
    {} as never,
    from,
    { type, ...(data ? { data } : {}) } as never,
    NOW,
  );

beforeEach(() => {
  vi.resetAllMocks();
  countHours((index) => 100 + index);
  queryCalendar.mockResolvedValue({ value: [row(0, 7)] });
});

describe("the chart of a threshold", () => {
  it("has the windows up to now and marks those beyond it", async () => {
    const chart = await load("threshold", { value: 84 }, rule([item]));
    expect(chart).toMatchObject({
      kind: "bars",
      metric: "visitors",
      interval: "hour",
      timeZone: "UTC",
      level: 120,
    });
    expect(chart!.times).toHaveLength(24);
    expect(chart!.times[0]).toBe(FULL_HOUR - DAY);
    expect(chart!.times.at(-1)).toBe(FULL_HOUR - HOUR);
    // The last one is what the rule found, not what was counted since.
    expect(chart!.values.slice(-3)).toEqual([121, 122, 84]);
    expect(chart!.marks).toEqual([...Array(20).keys(), 23]);
  });

  it("names longer windows after the time at which they were over", async () => {
    const window = { kind: "rolling", hours: 24 };
    const chart = await load(
      "threshold",
      { value: 90 },
      rule([{ ...item, window }]),
    );
    expect(chart).toMatchObject({ interval: "day" });
    expect(chart!.values).toHaveLength(14);
    expect(chart!.times.at(-1)).toBe(FULL_HOUR - 1);
  });

  it("reads days and weeks of the calendar", async () => {
    const window = { kind: "previous", unit: "day" };
    const chart = await load(
      "threshold",
      { value: 90 },
      rule([{ ...item, window }]),
    );
    expect(queryCalendar).toHaveBeenCalledWith(
      expect.anything(),
      "site-1",
      expect.objectContaining({
        startMs: Date.UTC(2026, 5, 16),
        endExclusiveMs: Date.UTC(2026, 5, 30),
      }),
      "day",
      expect.anything(),
    );
    expect(chart!.times[0]).toBe(Date.UTC(2026, 5, 16) / 1000);
    expect(chart!.values).toEqual([7, ...Array(12).fill(0), 90]);
    expect(
      await load(
        "threshold",
        { value: 90 },
        rule([{ ...item, window: { kind: "previous", unit: "week" } }]),
      ),
    ).toMatchObject({ interval: "week", values: { length: 8 } });
  });

  it("is about the condition that was met", async () => {
    const chart = await load(
      "threshold",
      { value: 700, conditions: [{ triggered: false }, { triggered: true }] },
      rule([item, { ...item, metric: "views", operator: ">", value: 500 }]),
    );
    expect(chart).toMatchObject({ metric: "views", level: 500, marks: [23] });
  });

  it("knows nothing about a share of no sessions", async () => {
    countHours((index) => (index === 0 ? 0 : 10));
    const share = (metric: string) =>
      load(
        "threshold",
        { value: 40 },
        rule([{ ...item, metric, operator: ">", value: 45 }]),
      );
    expect((await share("bounceRate"))!.values.slice(0, 2)).toEqual([null, 50]);
    expect((await share("avgDuration"))!.values.slice(0, 2)).toEqual([null, 4]);
  });

  it("is left out where it would need single visits or be too short", async () => {
    const filter = {
      version: 1,
      root: {
        kind: "condition",
        target: { kind: "field", field: "page.path" },
        operator: "eq",
        value: "/",
      },
    };
    for (const change of [
      { filter },
      { metric: "events" },
      { window: { kind: "previous", unit: "month" } },
      { window: { kind: "rolling", hours: 720 } },
    ])
      expect(
        await load("threshold", { value: 90 }, rule([{ ...item, ...change }])),
      ).toBeUndefined();
    expect(queryHours).not.toHaveBeenCalled();
    expect(queryCalendar).not.toHaveBeenCalled();
    expect(
      await load("threshold", { value: 1 }, rule([], { condition: {} })),
    ).toBeUndefined();
    // Not every site has its hours counted yet.
    queryHours.mockResolvedValue(null);
    expect(
      await load("threshold", { value: 90 }, rule([item])),
    ).toBeUndefined();
    // Non-finite current values are rejected so times/values stay valid.
    countHours((index) => 100 + index);
    expect(await load("threshold", {}, rule([item]))).toBeUndefined();
    expect(
      await load("threshold", { value: Number.NaN }, rule([item])),
    ).toBeUndefined();
    expect(
      await load(
        "threshold",
        { value: Number.POSITIVE_INFINITY },
        rule([item]),
      ),
    ).toBeUndefined();
  });
});

describe("the chart of a change", () => {
  const change = { ...item, compare: "previous_period", mode: "percent" };

  it("puts both periods on top of each other", async () => {
    const window = { kind: "rolling", hours: 24 };
    const chart = await load("change", {}, rule([{ ...change, window }]));
    expect(chart).toMatchObject({ kind: "lines", interval: "hour" });
    expect(chart!.values).toHaveLength(24);
    expect(chart!.previous).toHaveLength(24);
    expect(chart!.times[0]).toBe(FULL_HOUR - DAY);
    expect(
      queryHours.mock.calls.map(([, , { endExclusiveMs }]) => endExclusiveMs),
    ).toEqual([FULL_HOUR * 1000, (FULL_HOUR - DAY) * 1000]);
    expect(chart!.level).toBeUndefined();
  });

  it("counts days in longer and in calendar periods", async () => {
    const days = await load(
      "change",
      {},
      rule([{ ...change, window: { kind: "rolling", hours: 168 } }]),
    );
    expect(days).toMatchObject({ interval: "day", values: { length: 7 } });
    const week = await load(
      "change",
      {},
      rule([{ ...change, window: { kind: "previous", unit: "week" } }]),
    );
    expect(week).toMatchObject({
      interval: "day",
      values: [7, 0, 0, 0, 0, 0, 0],
      previous: [7, 0, 0, 0, 0, 0, 0],
    });
    const day = await load(
      "change",
      {},
      rule([{ ...change, window: { kind: "previous", unit: "day" } }]),
    );
    expect(day).toMatchObject({ interval: "hour", values: { length: 24 } });
  });

  it("begins with a part of a day where the window does", async () => {
    const window = { kind: "rolling", hours: 95 };
    await load("change", {}, rule([{ ...change, window }]));
    for (const [, , { startMs, endExclusiveMs }, buckets] of queryHours.mock
      .calls) {
      expect(endExclusiveMs - startMs).toBe(95 * HOUR * 1000);
      expect(buckets).toHaveLength(4);
      expect(buckets[0].startMs).toBe(startMs);
      expect(buckets[0].endExclusiveMs - startMs).toBe(23 * HOUR * 1000);
      expect(buckets[3].endExclusiveMs).toBe(endExclusiveMs);
    }
  });

  it("shows short windows one after the other instead", async () => {
    const chart = await load("change", { value: 300 }, rule([change]));
    expect(chart).toMatchObject({ kind: "bars", marks: [23] });
    expect(chart!.values.at(-1)).toBe(300);
    expect(chart!.level).toBeUndefined();
  });

  it("needs both periods", async () => {
    const window = { kind: "rolling", hours: 24 };
    queryHours.mockResolvedValueOnce(null);
    expect(
      await load("change", {}, rule([{ ...change, window }])),
    ).toBeUndefined();
  });
});

describe("the chart of a milestone", () => {
  const data = { metric: "visitors", value: 50_240, bucket: 50_000 };

  it("starts when a site did and marks where it was reached", async () => {
    countHours((index) => (index < 10 ? 0 : 2000 * index));
    const chart = await load("milestone", data);
    expect(chart).toMatchObject({
      kind: "lines",
      interval: "day",
      level: 50_000,
      total: true,
    });
    expect(chart!.values).toHaveLength(21);
    expect(chart!.values.slice(0, 2)).toEqual([0, 20_000]);
    expect(chart!.values.at(-1)).toBe(50_240);
    expect(chart!.values[chart!.marks![0]!]).toBe(50_000);
    // What came before is one more period, so that nobody counts twice.
    const [, , window, buckets, , isTotal] = queryHours.mock.calls[0]!;
    expect(window.startMs).toBe(0);
    expect(buckets[0]).toMatchObject({ index: -1, startMs: 0 });
    expect(isTotal).toBe(true);
  });

  it("is left out without counted hours", async () => {
    queryHours.mockResolvedValue(new Map());
    expect(await load("milestone", data)).toBeUndefined();
  });

  it("omits marks when no value reaches the milestone bucket", async () => {
    countHours((index) => (index < 25 ? 0 : 100 * (index - 24)));
    const chart = await load("milestone", {
      metric: "visitors",
      value: 950,
      bucket: 1000,
    });
    expect(chart).toBeDefined();
    expect(chart!.marks).toBeUndefined();
    expect(notificationChartOf(chart)).toBe(chart);
  });

  it("returns undefined when milestone value or bucket is missing or non-finite", async () => {
    for (const invalid of [
      { metric: "visitors", bucket: 1000 },
      { metric: "visitors", value: Number.NaN, bucket: 1000 },
      { metric: "visitors", value: null, bucket: 1000 },
      { metric: "visitors", value: 1050 },
      { metric: "visitors", value: 1050, bucket: Number.POSITIVE_INFINITY },
    ]) {
      expect(await load("milestone", invalid)).toBeUndefined();
    }
    expect(queryHours).not.toHaveBeenCalled();
  });
});

describe("the chart of a silence", () => {
  const lastSeenAt = NOW - 8 * HOUR;

  it("marks the hours without any data", async () => {
    countHours((index) => (index < 40 ? 5 : 0));
    const chart = await load("health", { hours: 6, lastSeenAt });
    expect(chart).toMatchObject({
      kind: "bars",
      metric: "views",
      interval: "hour",
      range: [40, 47],
    });
    // Without a zone of its own, it is read in that of the reader.
    expect(chart).not.toHaveProperty("timeZone");
  });

  it("shows days for longer times, and nothing beyond them", async () => {
    const chart = await load("health", { hours: 72, lastSeenAt });
    expect(chart).toMatchObject({ interval: "day", values: { length: 14 } });
    expect(chart).not.toHaveProperty("range");
    expect(await load("health", { hours: 400, lastSeenAt })).toBeUndefined();
    expect(await load("health", { hours: 6, lastSeenAt: null })).toBe(
      undefined,
    );
    queryHours.mockResolvedValue(null);
    expect(await load("health", { hours: 6, lastSeenAt })).toBeUndefined();
  });
});

it("leaves other messages as they are", async () => {
  expect(await load("report", undefined)).toBeUndefined();
  expect(
    await load("milestone", {}, rule([], { siteId: null })),
  ).toBeUndefined();
  expect(queryHours).not.toHaveBeenCalled();
});
