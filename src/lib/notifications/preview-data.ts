import type { Locale } from "@/lib/i18n/config";
import {
  insightMessageDraft,
  type InsightNotificationItem,
} from "@/lib/notifications/insight-message";
import type { NotificationPlaces } from "@/lib/notifications/links";
import type { NotificationMessage } from "@/lib/notifications/message";
import type { NotificationEmailPreviewType } from "@/lib/notifications/message-types";
import {
  sampleComparison,
  sampleInsightSeries,
  sampleReport,
  sampleSilence,
  sampleTotal,
  sampleWindows,
} from "@/lib/notifications/sample-charts";

/** 2026-06-30 08:00 UTC. */
const PREVIEW_TIME = Date.parse("2026-06-30T08:00:00Z") / 1000;
export const NOTIFICATION_PREVIEW_PLACES: NotificationPlaces = {
  teams: { "team-preview": "example" },
  sites: { "site-preview": { teamId: "team-preview", slug: "example-com" } },
};

function baseMessage(
  input: Partial<NotificationMessage> & Pick<NotificationMessage, "type">,
): NotificationMessage {
  return {
    id: `preview-${input.type}`,
    teamId: "team-preview",
    siteId: "site-preview",
    userId: "user-preview",
    ruleId: "rule-preview",
    runId: null,
    batchId: "batch-preview",
    type: input.type,
    severity: input.severity ?? "info",
    requiresAttention: input.requiresAttention ?? false,
    title: input.title ?? "InsightFlare notification",
    summary: input.summary ?? "Preview notification",
    bodyText: input.bodyText ?? "Preview notification body.",
    bodyHtml: "",
    data: { locale: "en", ...(input.data ?? {}) },
    channels: { inApp: true },
    deliveryStatus: "created",
    deliveryResults: {},
    errorMessage: "",
    readAt: null,
    dismissedAt: null,
    archivedAt: null,
    triggeredAt: PREVIEW_TIME,
    createdAt: PREVIEW_TIME,
    updatedAt: PREVIEW_TIME,
    sentAt: null,
    failedAt: null,
    expiresAt: null,
  };
}

const PREVIEW_DAY = Date.parse("2026-06-29") / 86_400_000;
const previewInsights: InsightNotificationItem[] = [
  {
    changeId: 3,
    siteId: "site-preview",
    site: "example.com",
    kind: "live",
    family: "traffic",
    direction: "up",
    important: true,
    automated: false,
    startDay: PREVIEW_DAY + 1,
    lastDay: PREVIEW_DAY + 1,
    signal: {
      metric: "visitors",
      name: "",
      window: "hours",
      hours: 3,
      value: 912,
      expected: 214,
      change: 3.26,
      strong: true,
    },
    source: "reddit.com",
    hourly: {
      from: (PREVIEW_DAY + 1) * 86_400_000 - 12 * 3_600_000,
      timeZone: "UTC",
      values: [
        81, 92, 104, 99, 88, 80, 74, 69, 61, 48, 33, 21, 14, 11, 12, 18, 29, 46,
        63, 71, 77, 190, 341, 402,
      ],
    },
  },
  {
    changeId: 2,
    siteId: "site-preview",
    site: "example.com",
    kind: "new",
    family: "traffic",
    direction: "up",
    important: true,
    automated: false,
    startDay: PREVIEW_DAY,
    lastDay: PREVIEW_DAY,
    signal: {
      metric: "visitors",
      name: "",
      window: "day",
      value: 5330,
      expected: 2050,
      change: 1.6,
      strong: true,
    },
    source: "news.ycombinator.com",
    series: sampleInsightSeries({
      startDay: PREVIEW_DAY,
      lastDay: PREVIEW_DAY,
      value: 5330,
      expected: 2050,
    }),
  },
  {
    changeId: 1,
    siteId: "site-preview",
    site: "example.com",
    kind: "recovered",
    family: "event",
    direction: "down",
    important: false,
    automated: false,
    startDay: PREVIEW_DAY - 5,
    lastDay: PREVIEW_DAY - 2,
    signal: {
      metric: "event",
      name: "signup",
      window: "day",
      value: 12,
      expected: 48,
      change: -0.75,
      strong: true,
    },
    series: sampleInsightSeries({
      startDay: PREVIEW_DAY - 5,
      lastDay: PREVIEW_DAY - 2,
      value: 12,
      expected: 48,
    }),
  },
];

export const notificationEmailPreviewMessages = {
  test: baseMessage({
    type: "test",
    title: "InsightFlare notification test",
    summary: "This is a test notification from InsightFlare.",
    bodyText:
      "This is a test notification from InsightFlare. If email is configured and enabled, this message also verifies Resend delivery.",
    data: { source: "preview", locale: "en" },
  }),
  report: baseMessage({
    type: "report",
    title: "example.com daily traffic report",
    data: {
      siteDomain: "example.com",
      ruleName: "Daily traffic report",
      ...sampleReport("daily", PREVIEW_TIME, 1240),
      metrics: { views: 3820, visitors: 1240, sessions: 1510 },
      previous: { views: 3410, visitors: 1066, sessions: 1534 },
      topPages: [
        { path: "/", views: 1200 },
        { path: "/pricing", views: 420 },
      ],
      topReferrers: [
        { referrer: "Google", visits: 520 },
        { referrer: "Direct", visits: 160 },
      ],
      locale: "en",
    },
  }),
  insight: baseMessage(
    insightMessageDraft(
      { id: "rule-preview", name: "Insights" },
      previewInsights,
      { upTo: 3 },
    )!,
  ),
  threshold: baseMessage({
    type: "threshold",
    severity: "warning",
    requiresAttention: true,
    data: {
      siteDomain: "example.com",
      metric: "visitors",
      window: "last_1h",
      value: 1240,
      operator: ">=",
      target: 1000,
      ruleName: "Traffic peak",
      chart: sampleWindows({
        metric: "visitors",
        now: PREVIEW_TIME,
        hours: 1,
        usual: 610,
        current: 1240,
        level: 1000,
      }),
      locale: "en",
    },
  }),
  milestone: baseMessage({
    type: "milestone",
    severity: "success",
    data: {
      siteDomain: "example.com",
      metric: "visitors",
      value: 50240,
      step: 10000,
      bucket: 50000,
      ruleName: "Every 10,000 visitors",
      chart: sampleTotal({
        metric: "visitors",
        now: PREVIEW_TIME,
        value: 50240,
        bucket: 50000,
      }),
      locale: "en",
    },
  }),
  change: baseMessage({
    type: "change",
    severity: "warning",
    requiresAttention: true,
    data: {
      siteDomain: "example.com",
      metric: "visitors",
      window: "last_24h",
      current: 1860,
      previous: 920,
      change: 102.1,
      mode: "percent",
      ruleName: "Large changes",
      chart: sampleComparison({
        metric: "visitors",
        now: PREVIEW_TIME,
        current: 1860,
        previous: 920,
      }),
      locale: "en",
    },
  }),
  health: baseMessage({
    type: "health",
    severity: "critical",
    requiresAttention: true,
    data: {
      siteDomain: "example.com",
      hours: 12,
      lastSeenAt: PREVIEW_TIME - 13 * 3600,
      ruleName: "Tracking check",
      chart: sampleSilence(PREVIEW_TIME, PREVIEW_TIME - 13 * 3600),
      locale: "en",
    },
  }),
};

export function notificationEmailPreviewMessage(
  type: NotificationEmailPreviewType,
  locale: Locale,
): NotificationMessage {
  const message = notificationEmailPreviewMessages[type];
  return {
    ...message,
    data: {
      ...message.data,
      locale,
    },
  };
}
