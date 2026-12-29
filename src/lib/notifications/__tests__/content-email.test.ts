import { describe, expect, it } from "vitest";

import {
  buildNotificationContent,
  formatNotificationNumber,
  notificationMetricLabel,
  notificationSiteName,
  notificationWindowLabel,
} from "@/lib/notifications/content";
import { renderNotificationEmailText } from "@/lib/notifications/email-text";
import {
  insightMessageDraft,
  type InsightNotificationItem,
} from "@/lib/notifications/insight-message";
import { resolveNotificationLocale } from "@/lib/notifications/locale";
import type { NotificationMessage } from "@/lib/notifications/message";
import { notificationEmailPreviewMessage } from "@/lib/notifications/preview-data";

function message(input: Partial<NotificationMessage>): NotificationMessage {
  return {
    id: "msg-1",
    teamId: "team-1",
    siteId: "site-1",
    userId: "user-1",
    ruleId: null,
    runId: null,
    batchId: null,
    type: "system",
    severity: "info",
    requiresAttention: false,
    title: "Fallback",
    summary: "Summary",
    bodyText: "Body",
    bodyHtml: "",
    data: {},
    channels: {},
    deliveryStatus: "created",
    deliveryResults: {},
    errorMessage: "",
    readAt: null,
    dismissedAt: null,
    archivedAt: null,
    triggeredAt: null,
    createdAt: 1,
    updatedAt: 1,
    sentAt: null,
    failedAt: null,
    expiresAt: null,
    ...input,
  };
}

describe("a message about insights", () => {
  const RULE = { id: "rule", name: "Insights" };
  const item = (
    changeId: number,
    values: Partial<InsightNotificationItem> = {},
  ): InsightNotificationItem => ({
    changeId,
    siteId: "s1",
    site: "one.example",
    kind: "new",
    family: "traffic",
    direction: "up",
    important: false,
    automated: false,
    startDay: 20_000,
    lastDay: 20_000,
    signal: {
      metric: "visitors",
      name: "",
      window: "day",
      value: 300,
      expected: 100,
      change: 2,
      strong: true,
    },
    ...values,
  });

  it.each([
    [
      "en",
      "3 insights for example.com",
      "- Visitors: clearly up [First seen · Important]",
      "Main source: news.ycombinator.com",
    ],
    [
      "zh",
      "example.com 有 3 条洞察",
      "访客数",
      "主要来源：news.ycombinator.com",
    ],
    ["zh-tw", "example.com", "訪客", "：news.ycombinator.com"],
    ["ja", "example.com", "訪問者", "：news.ycombinator.com"],
  ] as const)("is written in %s", (locale, title, change, source) => {
    const sample = notificationEmailPreviewMessage("insight", locale);
    const content = buildNotificationContent({
      type: sample.type,
      severity: sample.severity,
      locale,
      data: sample.data,
    });
    expect(content.title).toContain(title);
    const text = renderNotificationEmailText({
      content,
      locale,
      message: sample,
    });
    for (const part of [title, change, source, "signup", "5,330"])
      expect(text).toContain(part);
  });

  it("starts with what is important and counts what it leaves out", () => {
    const items = Array.from({ length: 23 }, (_, index) =>
      item(index + 1, {
        ...(index === 1 ? { important: true, direction: "down" } : {}),
        ...(index > 20 ? { siteId: "s2", site: "two.example" } : {}),
      }),
    );
    const draft = insightMessageDraft(RULE, items, { upTo: 99 })!;
    expect(draft).toMatchObject({
      type: "insight",
      severity: "warning",
      requiresAttention: true,
      title: "23 insights from 2 sites",
      data: { more: 3, siteCount: 2, upTo: 99, ruleId: "rule" },
    });
    const told = draft.data!.insights as InsightNotificationItem[];
    expect(told.map(({ changeId }) => changeId)).toEqual([
      2,
      ...Array.from({ length: 19 }, (_, index) => 23 - index),
    ]);
    const text = renderNotificationEmailText({
      content: buildNotificationContent({
        type: "insight",
        severity: "warning",
        locale: "en",
        data: draft.data!,
      }),
      locale: "en",
      message: message({ type: "insight", data: draft.data! }),
    });
    expect(text).toContain("3 more are on the insights page.");
  });

  it("is good news when something bad is over", () => {
    const severity = (values: Partial<InsightNotificationItem>) =>
      insightMessageDraft(RULE, [item(1, values)], { upTo: 1 })!.severity;
    expect(severity({})).toBe("success");
    expect(severity({ kind: "recovered" })).toBe("info");
    expect(severity({ direction: "down" })).toBe("info");
    expect(severity({ direction: "down", important: true })).toBe("warning");
    expect(
      severity({ direction: "down", important: true, kind: "recovered" }),
    ).toBe("success");
    expect(insightMessageDraft(RULE, [], { upTo: 1 })).toBeNull();
  });

  it("falls back to its saved text when it has no insights", () => {
    const content = buildNotificationContent({
      type: "insight",
      severity: "info",
      locale: "en",
      data: { insights: [null, {}] },
      fallbackTitle: "Saved",
      fallbackSummary: "Text",
    });
    expect(content).toMatchObject({ title: "Saved", summary: "Text" });
  });

  it.each([
    ["en", "; ", "；"],
    ["zh", "；", "; "],
    ["zh-tw", "；", "; "],
    ["ja", "、", "；"],
  ] as const)(
    "joins multi-insight summaries with the %s list separator",
    (locale, expectedJoiner, forbiddenJoiner) => {
      const sample = notificationEmailPreviewMessage("insight", locale);
      const content = buildNotificationContent({
        type: sample.type,
        severity: sample.severity,
        locale,
        data: sample.data,
      });
      expect(content.summary).toContain(expectedJoiner);
      expect(content.summary).not.toContain(forbiddenJoiner);
    },
  );
});

describe("notification email content", () => {
  it("formats common labels and locale fallbacks", () => {
    expect(formatNotificationNumber(1234.9)).toBe("1,234");
    expect(formatNotificationNumber("bad")).toBe("0");
    expect(notificationSiteName({ domain: " example.test " })).toBe(
      "example.test",
    );
    expect(notificationSiteName({})).toBe("Site");
    expect(notificationMetricLabel("en", "bad")).toBe("views");
    expect(notificationWindowLabel("zh", "last_24h")).toBe("过去 24 小时");
    expect(resolveNotificationLocale("zh")).toBe("zh");
    expect(resolveNotificationLocale("")).toBe("en");
  });

  it("builds localized content for report, threshold, health, test, and fallback messages", () => {
    expect(
      buildNotificationContent({
        type: "test",
        severity: "info",
        locale: "en",
        data: {},
      }),
    ).toMatchObject({ subject: "InsightFlare notification test" });

    expect(
      buildNotificationContent({
        type: "report",
        severity: "info",
        locale: "en",
        data: {
          siteName: "Demo",
          range: { label: "2026-06-29" },
          metrics: { visitors: 12, views: 34 },
        },
      }),
    ).toMatchObject({
      subject: "Demo daily traffic report",
      summary: "2026-06-29: 12 visitors and 34 views.",
    });

    expect(
      buildNotificationContent({
        type: "threshold",
        severity: "warning",
        locale: "zh",
        data: {
          hostname: "demo.test",
          metric: "sessions",
          window: "yesterday",
          operator: ">",
          value: 20,
          target: 10,
        },
      }).summary,
    ).toContain("会话数");

    expect(
      buildNotificationContent({
        type: "health",
        severity: "critical",
        locale: "en",
        data: { siteDomain: "demo.test", hours: 12, lastSeenAt: null },
      }).summary,
    ).toContain("No historical traffic data");

    expect(
      buildNotificationContent({
        type: "change",
        severity: "info",
        locale: "en",
        data: {
          siteDomain: "demo.test",
          metric: "visitors",
          window: "last_24h",
          change: 52,
          mode: "percent",
        },
      }).summary,
    ).toContain("52%");

    expect(
      buildNotificationContent({
        type: "system",
        severity: "info",
        locale: "en",
        data: {},
        fallbackTitle: "Custom",
        fallbackSummary: "Custom summary",
        fallbackBodyText: "Custom body",
      }),
    ).toEqual({
      subject: "Custom",
      title: "Custom",
      summary: "Custom summary",
      bodyText: "Custom body",
    });
  });

  it("renders report, milestone, threshold, change, health, and fallback email text", () => {
    const reportContent = buildNotificationContent({
      type: "report",
      severity: "info",
      locale: "en",
      data: { siteName: "Demo", metrics: {} },
    });
    const reportText = renderNotificationEmailText({
      content: reportContent,
      locale: "en",
      message: message({
        type: "report",
        data: {
          range: { label: "2026-06-29" },
          metrics: { views: 100, visitors: 40, sessions: 50 },
          topPages: [{ path: "/docs", views: 20 }, null],
          topReferrers: [{ referrer: "", visits: 5 }],
        },
      }),
    });
    expect(reportText).toContain("1. /docs - 20 views");
    expect(reportText).toContain("1. No referrer - 5 visits");

    const emptyReportText = renderNotificationEmailText({
      content: reportContent,
      locale: "zh",
      message: message({
        type: "report",
        data: { range: {}, metrics: {}, topPages: [], topReferrers: [] },
      }),
    });
    expect(emptyReportText).toContain("暂无页面数据");
    expect(emptyReportText).toContain("暂无来源数据");

    const thresholdContent = buildNotificationContent({
      type: "threshold",
      severity: "warning",
      locale: "en",
      data: {},
    });
    expect(
      renderNotificationEmailText({
        content: thresholdContent,
        locale: "en",
        message: message({
          type: "threshold",
          data: { metric: "visitors", window: "last_1h", value: 9, target: 10 },
        }),
      }),
    ).toContain("Metric: visitors");

    const milestoneContent = buildNotificationContent({
      type: "milestone",
      severity: "success",
      locale: "zh",
      data: {
        siteDomain: "demo.test",
        metric: "visitors",
        bucket: 50000,
        value: 50240,
      },
    });
    const milestoneText = renderNotificationEmailText({
      content: milestoneContent,
      locale: "zh",
      message: message({
        type: "milestone",
        data: { metric: "visitors", bucket: 50000, value: 50240 },
      }),
    });
    expect(milestoneText).toContain("指标：访客数");
    expect(milestoneText).toContain("里程碑：50,000");
    expect(milestoneText).toContain("当前值：50,240");

    const changeContent = buildNotificationContent({
      type: "change",
      severity: "warning",
      locale: "en",
      data: {
        siteDomain: "demo.test",
        metric: "visitors",
        window: "last_24h",
        previous: 920,
        current: 1860,
        change: 102.1,
        mode: "percent",
      },
    });
    const thresholdMessage = {
      type: "threshold" as const,
      data: {
        ruleName: "Traffic peak",
        siteName: "Demo",
        metric: "views",
        window: "last_1h",
        operator: ">",
        value: 12,
        target: 10,
      },
    };
    const thresholdText = renderNotificationEmailText({
      message: message(thresholdMessage),
      content: buildNotificationContent({
        ...thresholdMessage,
        severity: "warning",
        locale: "en",
      }),
      locale: "en",
    });
    expect(thresholdText).toContain("views for Last 1 hour is 12");
    // Which of the rules of a site it was.
    expect(thresholdText).toContain("Rule: Traffic peak");

    const changeText = renderNotificationEmailText({
      content: changeContent,
      locale: "en",
      message: message({
        type: "change",
        data: {
          metric: "visitors",
          window: "last_24h",
          previous: 920,
          current: 1860,
          change: 102.1,
          mode: "percent",
        },
      }),
    });
    expect(changeText).toContain("Previous value: 920");
    expect(changeText).toContain("Current value: 1,860");
    expect(changeText).toContain("Change: 102%");

    const healthContent = buildNotificationContent({
      type: "health",
      severity: "critical",
      locale: "zh",
      data: { hours: 6, lastSeenAt: 1_800_000_000 },
    });
    expect(
      renderNotificationEmailText({
        content: healthContent,
        locale: "zh",
        message: message({
          type: "health",
          data: { lastSeenAt: 1_800_000_000 },
        }),
      }),
    ).toContain("最后收到数据：2027");

    expect(
      renderNotificationEmailText({
        content: { subject: "S", title: "T", summary: "S", bodyText: "B" },
        locale: "en",
        message: message({ type: "system", data: {} }),
      }),
    ).toBe("T\n\nB");
  });

  it("names newer metrics, windows and comparisons with their units", () => {
    const threshold = (data: Record<string, unknown>) =>
      buildNotificationContent({
        type: "threshold",
        severity: "warning",
        locale: "en",
        data: { siteDomain: "a.test", operator: ">", ...data },
      }).summary;
    expect(
      threshold({
        metric: "bounceRate",
        window: "last_6h",
        value: 72.46,
        target: 60,
      }),
    ).toBe("bounce rate for Last 6 hours is 72.5%, matching threshold > 60%.");
    expect(
      threshold({
        metric: "avgDuration",
        window: "previous_week",
        value: 95,
        target: 60,
        filtered: true,
      }),
    ).toBe(
      "average visit duration (filtered) for Last week is 1m 35s, matching threshold > 1m.",
    );
    expect(
      threshold({
        metric: "events",
        eventName: "signup",
        window: "last_72h",
        value: 1200,
        target: 1000,
      }),
    ).toBe(
      "signup events for Last 3 days is 1,200, matching threshold > 1,000.",
    );

    // The rule stands on a line of its own.
    expect(
      threshold({
        ruleName: "Traffic peak",
        metric: "views",
        window: "last_1h",
        value: 12,
        target: 10,
      }),
    ).toBe("views for Last 1 hour is 12, matching threshold > 10.");

    const change = (data: Record<string, unknown>) =>
      buildNotificationContent({
        type: "change",
        severity: "warning",
        locale: "en",
        data: { siteDomain: "a.test", window: "previous_month", ...data },
      }).summary;
    expect(
      change({ metric: "bounceRate", mode: "absolute", change: -5.25 }),
    ).toBe("bounce rate for Last month changed by -5.3 percentage points.");
    expect(
      change({ metric: "avgDuration", mode: "absolute", change: -95 }),
    ).toBe("average visit duration for Last month changed by -1m 35s.");
    expect(
      change({
        metric: "views",
        mode: "percent",
        change: 40,
        window: "last_1h",
        compare: "same_period_last_week",
      }),
    ).toBe(
      "views for Last 1 hour changed by 40% compared with the same time last week.",
    );
  });
});
