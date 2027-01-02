import { describe, expect, it } from "vitest";

import {
  buildChannelContent,
  channelContentBlocks,
  fitNotificationText,
} from "@/lib/notifications/channel-content";

const signal = (name: string) => ({
  metric: name ? "page" : "visitors",
  name,
  window: "day",
  value: 300,
  expected: 100,
  change: 2,
  strong: true,
});

const insight = (changeId: number, name: string) => ({
  changeId,
  siteId: "site-1",
  site: "one.example",
  kind: "new",
  family: "traffic",
  direction: "up",
  important: false,
  automated: false,
  startDay: 20_000,
  lastDay: 20_000,
  signal: signal(name),
});

const content = (
  disclosure: "alert" | "summary" | "full",
  type: "threshold" | "report" | "insight",
  data: Record<string, unknown>,
) =>
  buildChannelContent({
    disclosure,
    type,
    severity: "warning",
    data: { siteDomain: "one.example", ...data },
    locale: "en",
  });

const EVENT = {
  metric: "events",
  eventName: "secret_signup",
  window: "yesterday",
  operator: ">=",
  value: 12,
  target: 10,
};
const REPORT = {
  reportType: "daily",
  metrics: { views: 30, visitors: 20, sessions: 25 },
  topPages: [{ path: "/private?token=1", views: 9 }],
};

describe("what a channel may be told", () => {
  it("says only that something happened", () => {
    const told = content("alert", "threshold", EVENT);
    expect(JSON.stringify(told)).not.toMatch(/one\.example|secret|12|Event/);
  });

  it("keeps names out of a summary", () => {
    const threshold = content("summary", "threshold", EVENT);
    expect(threshold.title).toContain("one.example");
    expect(threshold.text).toContain("12");
    expect(threshold.text).not.toContain("secret_signup");

    const report = content("summary", "report", REPORT);
    expect(report).not.toHaveProperty("details");
    expect(JSON.stringify(report)).not.toContain("private");
  });

  it("counts the insights that name something", () => {
    const told = content("summary", "insight", {
      insights: [insight(2, "/private"), insight(1, "")],
      siteCount: 1,
    });
    expect(told.title).toBe("one.example: insight updates");
    expect(told.text).toContain("Insights: 2.");
    expect(told.text).toContain("Visitors: clearly up");
    expect(told.text).not.toContain("private");
  });

  it("counts direct visitors as a source", () => {
    const direct = insight(1, "");
    const told = content("summary", "insight", {
      insights: [{ ...direct, signal: { ...direct.signal, metric: "source" } }],
      siteCount: 1,
    });
    expect(told.text).toContain("Insights: 1.");
    expect(told.text).not.toContain("referrer");
  });

  it("only announces what cannot be put into words", () => {
    const told = content("full", "insight", {
      insights: [{ ...insight(1, ""), startDay: undefined }],
    });
    expect(told.title).toBe("InsightFlare alert");
  });

  it("has everything a message shows when it may see all", () => {
    const told = content("full", "report", REPORT);
    expect(told.details!.rankings[0]!.items[0]!.name).toBe("/private?token=1");
    const text = channelContentBlocks(told).join("\n\n");
    expect(text).toContain("1. /private?token=1: 9 (30%)");
    expect(text).toContain("Visitors: 20");
    expect(
      content("full", "threshold", EVENT).details!.figures[0]!.label,
    ).toMatch(/secret_signup/i);
  });
});

describe("a text with a limit", () => {
  it("drops whole blocks", () => {
    expect(fitNotificationText(["a", "b"], 100)).toBe("a\n\nb");
    expect(fitNotificationText(["aaaa", "bbbbbbbb", "c"], 10)).toBe(
      "aaaa\n\n…",
    );
  });

  it("cuts a single one between characters", () => {
    expect(fitNotificationText(["😀😀😀"], 4)).toBe("😀…");
  });
});
