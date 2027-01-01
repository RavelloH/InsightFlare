import { describe, expect, it } from "vitest";

import { insightDataTarget } from "@/components/dashboard/site-pages/insights/insight-data-target";
import { getMessages } from "@/lib/i18n/messages";
import type { InsightMetric } from "@/lib/insights/detect";
import type { InsightEvidence } from "@/lib/insights/lifecycle";
import {
  insightChange,
  insightDayLabel,
  insightGoalText,
  insightMainSource,
  insightNumbers,
  insightOrdersText,
  insightSlotLabel,
  insightSubject,
  insightTitle,
  insightValue,
  isNewInsight,
} from "@/lib/insights/text";

const context = {
  locale: "en" as const,
  messages: getMessages("en"),
  goals: { g1: "Signup" },
};
const signal = (
  metric: InsightMetric,
  name = "",
  values: Partial<InsightEvidence> = {},
): InsightEvidence => ({
  metric,
  name,
  window: "day",
  value: 30,
  expected: 10,
  change: 2,
  strong: true,
  day: 100,
  ...values,
});

describe("insight texts", () => {
  it.each([
    ["visitors", "", "Visitors"],
    ["source", "reddit.com", "Visitors from reddit.com"],
    ["source", "", "Visitors without a referrer"],
    ["page", "/caf%C3%A9", "Visitors to /café"],
    ["country", "DE", "Visitors from Germany"],
    ["country", "XX", "Visitors from Unknown"],
    ["campaign", "spring", "Visitors from campaign spring"],
    ["event", "signup", "Count of event signup"],
    ["goal", "g1", "Conversion rate of goal Signup"],
    ["goal", "gone", "Conversion rate of goal Deleted goal"],
    ["stopped", "", "Visitors"],
  ] as const)("names %s %s", (metric, name, text) => {
    expect(insightSubject(signal(metric, name), context)).toBe(text);
  });

  it("tells more from less, not good from bad", () => {
    const title = (
      lead: InsightEvidence,
      family: "quality" | "trend" | "stopped" = "quality",
    ) => insightTitle({ family, signals: [lead] }, context);
    // Fewer bounces are an improvement, and still fewer.
    expect(title(signal("bounceRate", "", { value: 20, expected: 50 }))).toBe(
      "Bounce rate: clearly down",
    );
    expect(title(signal("visitors"), "trend")).toBe(
      "Visitors: rising over the past 4 weeks",
    );
    expect(title(signal("visitors", "", { value: 1 }), "trend")).toBe(
      "Visitors: falling over the past 4 weeks",
    );
    expect(title(signal("stopped", "", { value: 0 }), "stopped")).toBe(
      "Almost no data received",
    );
  });

  it("writes numbers in their unit and time", () => {
    expect(insightValue(signal("goal"), 3.25, "en")).toBe("3.3%");
    expect(insightValue(signal("duration"), 90, "en")).toMatch(/1.*30/u);
    expect(insightValue(signal("visitors"), 1234.4, "en")).toBe("1,234");
    expect(insightNumbers(signal("visitors"), context)).toBe(
      "30, usually about 10",
    );
    expect(
      insightNumbers(signal("visitors", "", { window: "week" }), context),
    ).toBe("30 daily visitors in 7 days, usually about 10");
  });

  it("writes amounts in their currency and what changed them", () => {
    const usd = signal("revenue", "USD");
    expect(insightValue(usd, 123_456, "en")).toBe("$1,234.56");
    expect(insightValue(signal("revenue", "JPY"), 900, "en")).toBe("¥900");

    const text = (value: number, count: number) =>
      insightOrdersText(
        signal("revenue", "USD", {
          value,
          expected: 10_000,
          orders: { value: count, expected: 10, usual: 10 },
        }),
        context,
      )?.name;
    expect(text(40_000, 40)).toBe("Number of orders: 40, usually about 10");
    expect(text(40_000, 10)).toBe(
      "Order value: $40.00 on average, usually about $10.00",
    );
    // Older insights did not count the usual orders.
    expect(
      insightOrdersText(
        signal("revenue", "USD", {
          value: 40_000,
          expected: 10_000,
          orders: { value: 40, expected: 10 },
        }),
        context,
      ),
    ).toBeUndefined();
    expect(insightOrdersText(signal("visitors"), context)).toBeUndefined();
  });

  it("tells how many visitors a goal rate is made of", () => {
    const goalCounts = {
      visitors: 12_500,
      converted: 40,
      baselineVisitors: 28_000,
      baselineConverted: 14,
      baselineDays: 28,
    };
    expect(insightGoalText(signal("goal", "a", { goalCounts }), context)).toBe(
      "40 of 12,500 visitors converted, usually about <1 of 1,000",
    );
    expect(
      insightGoalText(
        signal("goal", "a", { goalCounts, window: "week" }),
        context,
      ),
    ).toBe(
      "40 of 12,500 daily visitors converted (counted once a day), usually about 4 of 7,000",
    );
    expect(insightGoalText(signal("goal", "a"), context)).toBeUndefined();
  });

  it("gives no percentage of next to nothing", () => {
    const change = (metric: InsightMetric, value: number, expected: number) =>
      insightChange(signal(metric, "", { value, expected }), context);
    expect(change("visitors", 30, 10)).toBe("+200%");
    expect(change("visitors", 5, 10)).toBe("-50%");
    expect(change("source", 30, 0.2)).toBe("New");
    expect(change("goal", 0.6, 0.3)).toBe("+100%");
    expect(change("goal", 2, 0)).toBe("New");
  });

  it("names the source behind most of a change in the same direction", () => {
    const visitors = signal("visitors", "", { value: 100, expected: 20 });
    const source = (name: string, value: number, expected: number) =>
      signal("source", name, { value, expected });
    const main = (...signals: InsightEvidence[]) =>
      insightMainSource({ signals })?.name;
    expect(main(visitors, source("a", 60, 10))).toBe("a");
    expect(main(visitors, source("a", 40, 10))).toBeUndefined();
    expect(main(visitors, source("a", 0, 60))).toBeUndefined();
    expect(main(source("a", 60, 10))).toBeUndefined();
  });

  it("labels days and times", () => {
    expect(insightDayLabel("en", 0)).toBe("Jan 1");
    expect([0, 1, 47].map(insightSlotLabel)).toEqual([
      "00:00",
      "00:30",
      "23:30",
    ]);
  });

  it("calls only recent finds of recent days new", () => {
    const now = 10 * 86_400_000;
    const isNew = (createdAt: number, startDay: number) =>
      isNewInsight({ createdAt, startDay }, { lastDay: 9 }, now);
    expect(isNew(now - 1000, 9)).toBe(true);
    // Found while the past was looked at.
    expect(isNew(now - 1000, 2)).toBe(false);
    expect(isNew(now - 86_400_000, 9)).toBe(false);
    expect(isNewInsight({ createdAt: now, startDay: 9 }, null, now)).toBe(
      false,
    );
  });
});

describe("the data behind a signal", () => {
  const target = (metric: InsightMetric, name = "", values = {}) =>
    insightDataTarget(signal(metric, name, values), "UTC");
  const DAY = 86_400_000;

  it.each([
    ["visitors", "", ""],
    ["source", "reddit.com", "?filter[referrer.domain]=reddit.com"],
    ["source", "", "?filter[referrer.domain]=__direct__"],
    [
      "engagement",
      "junk.example",
      "?scope=session&filter[referrer.domain]=junk.example",
    ],
    ["page", "/docs", "?filter[page.path]=/docs"],
    ["country", "DE", "?filter[geo.country]=de"],
    ["campaign", "spring", "?filter[utm.campaign]=spring"],
    ["event", "signup", "/events?detail=signup"],
    ["event", "#outbound_click", "/events?detail=system:%23outbound_click"],
    ["event", "#mine", "/events?detail=%23mine"],
    ["goal", "g1", "/goals?detail=g1"],
    ["unknownCountry", "", "/geo"],
  ] as const)("of %s %s is at %s", (metric, name, path) => {
    expect(target(metric, name).path).toBe(path);
  });

  it("covers exactly the days that were counted", () => {
    expect(target("visitors").range).toEqual({
      from: 100 * DAY,
      to: 101 * DAY,
    });
    expect(target("visitors", "", { window: "week" }).range).toEqual({
      from: 94 * DAY,
      to: 101 * DAY,
    });
    expect(target("visitors", "", { window: "month" }).range.from).toBe(
      73 * DAY,
    );
  });

  it("covers the half hours that a spike was counted in", () => {
    const at = 100 * DAY + 3_600_000 + 420_000;
    const values = { window: "hours", hours: 3, at };
    expect(target("visitors", "", values).range).toEqual({
      from: 100 * DAY - 2 * 3_600_000,
      to: 100 * DAY + 3_600_000,
    });
  });

  it("covers a silence up to when it was seen", () => {
    const at = 100 * DAY + 420_000;
    const values = { window: "hours", hours: 3, at };
    expect(target("stopped", "", values).range).toEqual({
      from: at - 3 * 3_600_000,
      to: at,
    });
  });

  it("asks for a cause together with its change", () => {
    const page = { metric: "page", name: "/docs" };
    const both = target("source", "a.com", { also: page });
    const path = decodeURIComponent(both.path);
    expect(path).toContain("a.com");
    expect(path).toContain("/docs");
    expect(path).toContain("scope=session");

    const alone = decodeURIComponent(
      target("visitors", "", { also: page }).path,
    );
    expect(alone).toContain("page.path");
    expect(alone).not.toContain("scope=");

    const events = target("event", "signup", { also: page }).path;
    expect(events.startsWith("/events?")).toBe(true);
    expect(decodeURIComponent(events)).toContain("/docs");
  });

  it("asks for all hosts of a source site", () => {
    const hosts = ["example.com", "www.example.com"];
    const { path } = target("referrer", "example.com", { hosts });
    expect(decodeURIComponent(path)).toContain("www.example.com");
    expect(path).toContain("referrer.domain");
  });
});
