import {
  DEFAULT_RETENTION_CONFIG,
  retentionDaysForNotification,
} from "@/lib/retention";
import { computeNextScheduleRunAt, normalizeSchedule } from "@/lib/schedule";
import type { ScheduledTaskRetentionConfig } from "@/lib/scheduled-tasks";
export type { ScheduleConfig as NotificationScheduleConfig } from "@/lib/schedule";
export const normalizeNotificationSchedule = normalizeSchedule;
const DAY_MS = 24 * 60 * 60 * 1000;

// Preserve the existing notification minimum lead time.
export function computeNextNotificationRunAt(
  scheduleInput: unknown,
  fromEpochSeconds: number,
): number {
  const from = Math.max(0, Math.trunc(fromEpochSeconds));
  return Math.max(from + 60, computeNextScheduleRunAt(scheduleInput, from));
}
export function notificationRuleExpiresAtSeconds(input: {
  type: string;
  severity: string;
  createdAtSeconds: number;
  retention?: ScheduledTaskRetentionConfig;
}): number {
  const days = retentionDaysForNotification(
    input,
    input.retention ?? DEFAULT_RETENTION_CONFIG,
  );
  return input.createdAtSeconds + Math.floor((days * DAY_MS) / 1000);
}
