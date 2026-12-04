import type { ScheduledTaskDefinitionInfo } from "@/lib/scheduled-tasks";

export const SCHEDULED_TASKS = [
  {
    key: "visit_hourly_rollup",
    name: "Hourly visit aggregation",
    description:
      "Aggregates closed visit rows into hourly rollups for dashboard counters and trends.",
    schedule: "Every hour",
    trigger: "cron",
    enabled: true,
    internalSchedule: { kind: "interval", everyMinutes: 60 },
  },
  {
    key: "notification_tick",
    name: "Notification dispatch",
    description: "Evaluates notification rules and dispatches messages.",
    schedule: "Every 30 minutes",
    trigger: "cron",
    enabled: true,
    internalSchedule: { kind: "interval", everyMinutes: 30 },
  },
  {
    key: "database_maintenance",
    name: "Database maintenance",
    description:
      "Removes expired operational records, marks stale runs, and optimizes D1 query statistics.",
    schedule: "Every day",
    trigger: "cron",
    enabled: true,
    internalSchedule: { kind: "daily", timezone: "UTC", time: "00:00" },
  },
  {
    key: "performance_report",
    name: "Performance reporting",
    description:
      "Shares a pseudonymous, audited performance report when permitted by system settings.",
    schedule: "Every day",
    trigger: "cron",
    enabled: true,
    internalSchedule: { kind: "daily", timezone: "UTC", time: "instance" },
  },
] as const satisfies readonly ScheduledTaskDefinitionInfo[];

export type ScheduledTaskKey = (typeof SCHEDULED_TASKS)[number]["key"];

export function getScheduledTaskDefinition(
  key: string,
): ScheduledTaskDefinitionInfo | null {
  return SCHEDULED_TASKS.find((task) => task.key === key) ?? null;
}
