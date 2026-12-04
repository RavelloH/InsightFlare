import { describe, expect, it } from "vitest";

import { computeNextNotificationRunAt } from "@/lib/notifications/schedule";
import {
  instanceDailyTime,
  isDailyTaskTime,
  nextTaskRunAt,
  resolveDefaultTaskSchedule,
  resolveTaskSchedule,
} from "@/lib/scheduled-task-schedule";

const seconds = (value: string) => Date.parse(value) / 1000;
const instance = { kind: "daily", timezone: "UTC", time: "instance" } as const;
const anchor = seconds("2026-12-02T14:12:00Z");

describe("system task schedules", () => {
  it.each([
    ["2026-12-02T14:12:00Z", "14:30"],
    ["2026-12-02T23:59:59Z", "00:00"],
    ["2026-12-02T14:30:00Z", "15:00"],
  ])(
    "aligns initialization to the strictly next half-hour (%s)",
    (date, time) => {
      expect(instanceDailyTime(seconds(date))).toBe(time);
    },
  );
  it("preserves the instance phase after late ticks, future dates and overrides", () => {
    expect(resolveDefaultTaskSchedule(instance, anchor)).toEqual({
      kind: "daily",
      timezone: "UTC",
      time: "14:30",
    });
    const original = resolveTaskSchedule(instance, "{}", anchor);
    expect(nextTaskRunAt(original, seconds("2026-12-05T14:30:00Z"))).toBe(
      seconds("2026-12-06T14:30:00Z"),
    );
    expect(nextTaskRunAt(original, seconds("2026-12-05T18:30:00Z"))).toBe(
      seconds("2026-12-06T14:30:00Z"),
    );
    const override = resolveTaskSchedule(
      instance,
      { kind: "daily", timezone: "UTC", time: "18:00" },
      anchor,
    );
    expect(nextTaskRunAt(override, seconds("2026-12-05T14:30:00Z"))).toBe(
      seconds("2026-12-05T18:00:00Z"),
    );
    expect(resolveTaskSchedule(instance, null, anchor)).toEqual(original);
  });
  it("keeps invalid stored values and cadence changes from altering defaults", () => {
    for (const stored of [
      "broken",
      { kind: "interval", everyMinutes: 30 },
      { kind: "daily", timezone: "Asia/Tokyo", time: "14:30" },
      { kind: "daily", timezone: "UTC", time: "08:15" },
    ]) {
      expect(resolveTaskSchedule(instance, stored, anchor)).toEqual(
        resolveDefaultTaskSchedule(instance, anchor),
      );
    }
    expect(
      resolveTaskSchedule(
        { kind: "interval", everyMinutes: 60 },
        { kind: "daily", timezone: "UTC", time: "14:30" },
        anchor,
      ),
    ).toEqual({ kind: "interval", everyMinutes: 60 });
    expect(
      resolveDefaultTaskSchedule(
        { kind: "daily", timezone: "UTC", time: "00:00" },
        anchor,
      ),
    ).toEqual({ kind: "daily", timezone: "UTC", time: "00:00" });
  });
  it("uses the next exact boundary for system tasks, retaining notification lead time", () => {
    const daily = resolveDefaultTaskSchedule(instance, anchor);
    const from = seconds("2026-12-02T14:29:59Z");
    expect(nextTaskRunAt(daily, from)).toBe(from + 1);
    expect(computeNextNotificationRunAt(daily, from)).toBe(from + 60);
    expect(nextTaskRunAt({ kind: "interval", everyMinutes: 30 }, from)).toBe(
      from + 1,
    );
  });
  it("validates half-hour UTC input strictly", () => {
    for (const time of ["00:00", "23:30", "14:30"])
      expect(isDailyTaskTime(time)).toBe(true);
    for (const time of [null, 9, "9:00", "23:59", "24:00", "14:30Z"])
      expect(isDailyTaskTime(time)).toBe(false);
  });
});
