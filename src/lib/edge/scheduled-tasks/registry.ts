import type { ScheduledTaskDefinitionInfo } from "@/lib/scheduled-tasks";

export const SCHEDULED_TASKS = [
  {
    key: "background_upgrade",
    name: "Background upgrades",
    description:
      "Completes pending database upgrades and safely removes obsolete schema.",
    schedule: "Every 30 minutes",
    trigger: "cron",
    enabled: true,
    internalSchedule: { kind: "interval", everyMinutes: 30 },
    manualRun: true,
  },
  {
    key: "visit_hourly_rollup",
    name: "Hourly visit aggregation",
    description:
      "Aggregates closed visit rows into hourly rollups for dashboard counters and trends.",
    schedule: "Every hour",
    trigger: "cron",
    enabled: true,
    internalSchedule: { kind: "interval", everyMinutes: 60 },
    manualRun: true,
    retryable: true,
    stoppable: true,
  },
  {
    key: "event_hourly_rollup",
    name: "Hourly event aggregation",
    description:
      "Aggregates closed hours of custom and system events into hourly rollups and the field catalog.",
    schedule: "Every 30 minutes",
    trigger: "cron",
    enabled: true,
    internalSchedule: { kind: "interval", everyMinutes: 30 },
    manualRun: true,
  },
  {
    key: "notification_tick",
    name: "Notification dispatch",
    description: "Evaluates notification rules and dispatches messages.",
    schedule: "Every 30 minutes",
    trigger: "cron",
    enabled: true,
    internalSchedule: { kind: "interval", everyMinutes: 30 },
    // Not retryable: a repeat could send messages twice.
    manualRun: true,
  },
  {
    key: "site_insights",
    name: "Automatic insights",
    description:
      "Looks for sudden rises and missing data every half hour, and analyzes each site once a day at its own time.",
    schedule: "Every 30 minutes",
    trigger: "cron",
    enabled: true,
    internalSchedule: { kind: "interval", everyMinutes: 30 },
    manualRun: true,
    retryable: true,
    stoppable: true,
  },
  {
    key: "ai_requests_sync",
    name: "Cloudflare AI request sync",
    description:
      "Refreshes crawler request snapshots for authorized Cloudflare hostnames.",
    schedule: "Every 30 minutes",
    trigger: "cron",
    enabled: true,
    internalSchedule: { kind: "interval", everyMinutes: 30 },
    manualRun: true,
    retryable: true,
    stoppable: true,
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
    manualRun: true,
    retryable: true,
    stoppable: true,
  },
  {
    key: "performance_report",
    name: "Automatic issue feedback",
    description:
      "Automatically shares anonymized instance performance and error diagnostics when enabled.",
    schedule: "Every day",
    trigger: "cron",
    enabled: true,
    internalSchedule: { kind: "daily", timezone: "UTC", time: "instance" },
    // Needs the diagnostics of its Cron invocation and sends data outside.
  },
] as const satisfies readonly ScheduledTaskDefinitionInfo[];

export type ScheduledTaskKey = (typeof SCHEDULED_TASKS)[number]["key"];

export function getScheduledTaskDefinition(
  key: string,
): ScheduledTaskDefinitionInfo | null {
  return SCHEDULED_TASKS.find((task) => task.key === key) ?? null;
}
