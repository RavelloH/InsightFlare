import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  readAutomaticIssueFeedbackConfig,
  writeAutomaticIssueFeedbackConfig,
} from "@/lib/edge/performance-report/config";
import { collectScheduledTaskPerformance } from "@/lib/edge/performance-report/tasks";
import type { Env } from "@/lib/edge/types";
afterEach(() => vi.restoreAllMocks());
const now = Date.UTC(2026, 11, 3, 10);
describe("report configuration and task collector", () => {
  it("writes and reads the independent permission, honors environment overrides and fails closed", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "CREATE TABLE configs(config_key TEXT PRIMARY KEY,value_json TEXT NOT NULL,created_at INTEGER,updated_at INTEGER)",
      );
      const env = {
        DB: createSqliteD1Database(db),
      } as unknown as Env;
      expect(await readAutomaticIssueFeedbackConfig(env)).toMatchObject({
        effective: true,
        enabled: true,
      });
      expect(await writeAutomaticIssueFeedbackConfig(env, false)).toMatchObject(
        {
          effective: false,
          enabled: false,
          reason: "disabled",
        },
      );
      expect(await writeAutomaticIssueFeedbackConfig(env, true)).toMatchObject({
        effective: true,
        enabled: true,
      });
      expect(
        await readAutomaticIssueFeedbackConfig({ ...env, DEMO_MODE: "1" }),
      ).toMatchObject({ reason: "demo", effective: false });
      expect(
        await readAutomaticIssueFeedbackConfig({
          ...env,
          DISABLE_PERFORMANCE_REPORTING: "1",
        }),
      ).toMatchObject({ reason: "environment_disabled", effective: false });
      expect(
        await readAutomaticIssueFeedbackConfig({
          ...env,
          INSIGHTFLARE_E2E: "1",
        }),
      ).toMatchObject({ reason: "environment_disabled" });
      db.exec("UPDATE configs SET value_json='[]'");
      expect(await readAutomaticIssueFeedbackConfig(env)).toMatchObject({
        reason: "invalid_config",
        enabled: false,
      });
      db.exec("DROP TABLE configs");
      expect(await readAutomaticIssueFeedbackConfig(env)).toMatchObject({
        reason: "config_read_failed",
        enabled: false,
      });
    } finally {
      db.close();
    }
  });
  it("rejects invalid aggregate rows and non-finite or negative durations", async () => {
    const rows = [
      {
        taskKey: "other",
        status: "success",
        runs: 1,
        durationSum: 1,
        durationMax: 1,
      },
      {
        taskKey: "notification_tick",
        status: "unknown",
        runs: 1,
        durationSum: 1,
        durationMax: 1,
      },
      {
        taskKey: "notification_tick",
        status: "success",
        runs: -1,
        durationSum: 1,
        durationMax: 1,
      },
      {
        taskKey: "notification_tick",
        status: "success",
        runs: 1.5,
        durationSum: 1,
        durationMax: 1,
      },
      {
        taskKey: "notification_tick",
        status: "success",
        runs: 1,
        durationSum: -1,
        durationMax: Infinity,
      },
    ];
    const env = {
      DB: {
        prepare: () => ({
          bind: () => ({ all: async () => ({ results: rows }) }),
        }),
      },
    } as unknown as Env;
    expect(await collectScheduledTaskPerformance(env, now)).toEqual({
      status: "ready",
      items: [
        {
          taskKey: "notification_tick",
          status: "success",
          runs: 1,
          durationSum: null,
          durationMax: null,
        },
      ],
    });
  });
  it("aggregates only prior-day system task rows and preserves missing durations", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "CREATE TABLE scheduled_task_runs(task_key TEXT,status TEXT,started_at_ms INTEGER,duration_ms INTEGER,scope_type TEXT)",
      );
      const env = { DB: createSqliteD1Database(db) } as unknown as Env;
      expect(await collectScheduledTaskPerformance(env, now)).toEqual({
        status: "no_data",
        items: [],
      });
      const insert = db.prepare(
        "INSERT INTO scheduled_task_runs VALUES (?,?,?,?,?)",
      );
      const day = Date.UTC(2026, 11, 2, 12);
      for (const row of [
        ["database_maintenance", "success", day, 5, "system"],
        ["database_maintenance", "success", day, 7, "system"],
        ["notification_tick", "failed", day, null, "system"],
        ["notification_tick", "skipped", day, 0, "system"],
        ["visit_hourly_rollup", "partial", day, 4, "system"],
        ["performance_report", "success", day, 999, "system"],
        ["database_maintenance", "success", now, 999, "system"],
        ["database_maintenance", "success", day, 999, "site"],
        ["notification_tick", "running", day, 999, "system"],
      ] as const)
        insert.run(...row);
      const result = await collectScheduledTaskPerformance(env, now);
      expect(result.status).toBe("ready");
      expect(result.items).toHaveLength(4);
      expect(result.items).toEqual(
        expect.arrayContaining([
          {
            taskKey: "database_maintenance",
            status: "success",
            runs: 2,
            durationSum: 12,
            durationMax: 7,
          },
          {
            taskKey: "notification_tick",
            status: "failed",
            runs: 1,
            durationSum: null,
            durationMax: null,
          },
          {
            taskKey: "notification_tick",
            status: "skipped",
            runs: 1,
            durationSum: 0,
            durationMax: 0,
          },
          {
            taskKey: "visit_hourly_rollup",
            status: "partial",
            runs: 1,
            durationSum: 4,
            durationMax: 4,
          },
        ]),
      );
      db.exec("DROP TABLE scheduled_task_runs");
      expect(await collectScheduledTaskPerformance(env, now)).toEqual({
        status: "failed",
        items: [],
      });
    } finally {
      db.close();
    }
  });
});
