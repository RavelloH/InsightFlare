export type NotificationRuleType =
  | "report"
  | "milestone"
  | "threshold"
  | "change"
  | "health"
  | "insight"
  | "test";

/** A saved rule may be of a type that only another version knows. */
export type StoredNotificationRuleType = NotificationRuleType | "unsupported";

export type NotificationMessageType =
  | "report"
  | "milestone"
  | "threshold"
  | "change"
  | "health"
  | "insight"
  | "system"
  | "test";

export type NotificationSeverity = "info" | "success" | "warning" | "critical";

export type NotificationDeliveryStatus =
  "created" | "sending" | "sent" | "partial" | "failed" | "skipped";

export type NotificationChannel = "inApp" | "email" | "webPush";

/** Messages that a sample email can be shown of. */
export const NOTIFICATION_EMAIL_PREVIEW_TYPES = [
  "test",
  "report",
  "insight",
  "milestone",
  "threshold",
  "change",
  "health",
] as const satisfies readonly NotificationMessageType[];
export type NotificationEmailPreviewType =
  (typeof NOTIFICATION_EMAIL_PREVIEW_TYPES)[number];

export const isNotificationEmailPreviewType = (
  value: unknown,
): value is NotificationEmailPreviewType =>
  NOTIFICATION_EMAIL_PREVIEW_TYPES.some((type) => type === value);

const RULE_TYPES = new Set<NotificationRuleType>([
  "report",
  "milestone",
  "threshold",
  "change",
  "health",
  "insight",
  "test",
]);

const MESSAGE_TYPES = new Set<NotificationMessageType>([
  "report",
  "milestone",
  "threshold",
  "change",
  "health",
  "insight",
  "system",
  "test",
]);

const SEVERITIES = new Set<NotificationSeverity>([
  "info",
  "success",
  "warning",
  "critical",
]);

const DELIVERY_STATUSES = new Set<NotificationDeliveryStatus>([
  "created",
  "sending",
  "sent",
  "partial",
  "failed",
  "skipped",
]);

export function normalizeNotificationRuleType(
  value: unknown,
): StoredNotificationRuleType {
  return RULE_TYPES.has(value as NotificationRuleType)
    ? (value as NotificationRuleType)
    : "unsupported";
}

export function normalizeNotificationMessageType(
  value: unknown,
): NotificationMessageType {
  return MESSAGE_TYPES.has(value as NotificationMessageType)
    ? (value as NotificationMessageType)
    : "system";
}

export function normalizeNotificationSeverity(
  value: unknown,
): NotificationSeverity {
  return SEVERITIES.has(value as NotificationSeverity)
    ? (value as NotificationSeverity)
    : "info";
}

export function normalizeNotificationDeliveryStatus(
  value: unknown,
): NotificationDeliveryStatus {
  return DELIVERY_STATUSES.has(value as NotificationDeliveryStatus)
    ? (value as NotificationDeliveryStatus)
    : "created";
}

export function defaultRequiresAttention(input: {
  type: NotificationMessageType;
  severity: NotificationSeverity;
}): boolean {
  if (input.severity === "warning" || input.severity === "critical") {
    return true;
  }
  return input.type === "threshold" || input.type === "health";
}
