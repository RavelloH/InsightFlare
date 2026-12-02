import { describe, expect, it } from "vitest";

import { DurableSqlHarness } from "@/lib/edge/ingest/__tests__/v2-harness";
import {
  d1RetryAt,
  nextLogAlarmAt,
  reconcileLogAlarm,
} from "@/lib/edge/ingest/v2/scheduler";

describe("LogDO single alarm scheduler", () => {
  it("lets lifecycle wake ahead of D1 backoff and does not write the same alarm twice", async () => {
    const storage = new DurableSqlHarness();
    try {
      const d1At = d1RetryAt(1_000_000, 5, 12_000);
      expect(d1At).toBeGreaterThan(1_050_000);
      const deadlines = { lifecycleAt: 1_050_000, d1At };
      expect(nextLogAlarmAt(deadlines)).toBe(1_050_000);
      await reconcileLogAlarm(storage, deadlines);
      await reconcileLogAlarm(storage, deadlines);
      expect(await storage.getAlarm()).toBe(1_050_000);
      expect(storage.alarmWrites).toBe(1);
      await reconcileLogAlarm(storage, { d1At });
      expect(await storage.getAlarm()).toBe(d1At);
      expect(storage.alarmWrites).toBe(2);
    } finally {
      storage.close();
    }
  });

  it("does not poll an idle site and bounds exponential D1 retry", async () => {
    const storage = new DurableSqlHarness();
    try {
      expect(await reconcileLogAlarm(storage, {})).toBeNull();
      expect(storage.alarmWrites).toBe(0);
      await reconcileLogAlarm(storage, { dependencyAt: 200 });
      await reconcileLogAlarm(storage, {});
      expect(await storage.getAlarm()).toBeNull();
      expect(storage.alarmWrites).toBe(2);
      expect(d1RetryAt(1_000_000, 30, 30_000)).toBe(1_930_000);
    } finally {
      storage.close();
    }
  });
});

describe("LogDO invalid retry metadata", () => {
  it("rejects corrupt persisted deadlines and invalid jitter instead of silently scheduling", async () => {
    const { readD1RetryState } = await import("@/lib/edge/ingest/v2/scheduler");
    const storage = new DurableSqlHarness();
    try {
      storage.db.exec("CREATE TABLE meta(k INTEGER PRIMARY KEY,v TEXT)");
      expect(readD1RetryState(storage)).toBeNull();
      storage.db
        .prepare("INSERT INTO meta VALUES(2,?)")
        .run(JSON.stringify({ failures: 0, retryAt: 5 }));
      expect(() => readD1RetryState(storage)).toThrow(
        "Invalid LogDO persisted D1 retry",
      );
      expect(() => nextLogAlarmAt({ d1At: -1 })).toThrow(
        "Invalid LogDO deadline",
      );
      expect(() => d1RetryAt(1, 1, 30001)).toThrow(
        "Invalid LogDO D1 retry input",
      );
      expect(await storage.getAlarm()).toBeNull();
    } finally {
      storage.close();
    }
  });
});
