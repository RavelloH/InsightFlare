import type { Locale } from "@/lib/i18n/config";
import {
  insightMessageDraft,
  type InsightNotificationItem,
} from "@/lib/notifications/insight-message";
import type { NotificationMessage } from "@/lib/notifications/message";
import type { NotificationEmailPreviewType } from "@/lib/notifications/message-types";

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
    triggeredAt: 1782691200,
    createdAt: 1782691200,
    updatedAt: 1782691200,
    sentAt: null,
    failedAt: null,
    expiresAt: null,
  };
}

const PREVIEW_DAY = Date.parse("2026-06-29") / 86_400_000;
const previewInsights: InsightNotificationItem[] = [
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
      range: { label: "2026-06-29" },
      metrics: { views: 3820, visitors: 1240, sessions: 1510 },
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
      2,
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
      lastSeenAt: 1782793800,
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
