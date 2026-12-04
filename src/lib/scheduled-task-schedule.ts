import { computeNextScheduleRunAt, safeParseRecord } from "@/lib/schedule";
import type {
  DailyTaskTime,
  DefaultInternalSchedule,
  InternalSchedule,
} from "@/lib/scheduled-tasks";

const SLOT_SECONDS = 30 * 60;

export function isDailyTaskTime(value: unknown): value is DailyTaskTime {
  return typeof value === "string" && /^([01]\d|2[0-3]):(00|30)$/.test(value);
}

/** The first half-hour boundary strictly after initialization. UTC, stable across restarts. */
export function instanceDailyTime(anchor: number): DailyTaskTime {
  const slot = (Math.floor(anchor / SLOT_SECONDS) + 1) * SLOT_SECONDS;
  return new Date(slot * 1000).toISOString().slice(11, 16) as DailyTaskTime;
}

export function resolveDefaultTaskSchedule(
  definition: DefaultInternalSchedule,
  anchor: number,
): InternalSchedule {
  if (definition.kind === "interval") return definition;
  return {
    kind: "daily",
    timezone: "UTC",
    time:
      definition.time === "instance"
        ? instanceDailyTime(anchor)
        : definition.time,
  };
}

/** Stored overrides cannot change a task's cadence or timezone. */
export function resolveTaskSchedule(
  definition: DefaultInternalSchedule,
  stored: unknown,
  anchor: number,
): InternalSchedule {
  const fallback = resolveDefaultTaskSchedule(definition, anchor);
  const raw = safeParseRecord(stored);
  if (
    fallback.kind === "daily" &&
    raw.kind === "daily" &&
    raw.timezone === "UTC" &&
    isDailyTaskTime(raw.time)
  ) {
    return { kind: "daily", timezone: "UTC", time: raw.time };
  }
  return fallback;
}

export function nextTaskRunAt(
  schedule: InternalSchedule,
  nowSeconds: number,
): number {
  return computeNextScheduleRunAt(schedule, nowSeconds);
}
