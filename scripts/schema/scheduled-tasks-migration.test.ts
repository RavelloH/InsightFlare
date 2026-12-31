import { describe, expect, it } from "vitest";

import { SCHEDULED_TASKS } from "@/lib/edge/scheduled-tasks/registry";

import {
  createFreshSchemaDatabase,
  createMigratedDatabase,
  loadMigrations,
} from "./database";

describe("scheduled_task_schedule_state migrations", () => {
  it("seeds every task in SCHEDULED_TASKS when replaying migrations", () => {
    const db = createMigratedDatabase();
    try {
      const rows = db
        .prepare(
          "SELECT task_key AS taskKey, enabled FROM scheduled_task_schedule_state ORDER BY task_key",
        )
        .all() as Array<{ taskKey: string; enabled: number }>;
      const byKey = new Map(rows.map((row) => [row.taskKey, row]));

      for (const task of SCHEDULED_TASKS) {
        expect(byKey.get(task.key)).toEqual({
          taskKey: task.key,
          enabled: task.enabled ? 1 : 0,
        });
      }
    } finally {
      db.close();
    }
  });

  it("seeds every task in SCHEDULED_TASKS in docs/schema.sql", () => {
    const db = createFreshSchemaDatabase();
    try {
      const rows = db
        .prepare(
          "SELECT task_key AS taskKey, enabled FROM scheduled_task_schedule_state ORDER BY task_key",
        )
        .all() as Array<{ taskKey: string; enabled: number }>;
      const byKey = new Map(rows.map((row) => [row.taskKey, row]));

      for (const task of SCHEDULED_TASKS) {
        expect(byKey.get(task.key)).toEqual({
          taskKey: task.key,
          enabled: task.enabled ? 1 : 0,
        });
      }
    } finally {
      db.close();
    }
  });

  it("preserves an existing disabled site_insights row when 0071 runs", () => {
    const db = createMigratedDatabase();
    try {
      db.prepare(
        "UPDATE scheduled_task_schedule_state SET enabled = 0, next_run_at = 123456 WHERE task_key = 'site_insights'",
      ).run();

      const migration0071 = loadMigrations().find(
        (item) => item.file === "0071_seed_site_insights_schedule_state.sql",
      );
      expect(migration0071).toBeDefined();
      db.exec(migration0071!.sql);

      const row = db
        .prepare(
          "SELECT task_key AS taskKey, enabled, next_run_at AS nextRunAt FROM scheduled_task_schedule_state WHERE task_key = 'site_insights'",
        )
        .get() as
        { taskKey: string; enabled: number; nextRunAt: number } | undefined;
      expect(row).toEqual({
        taskKey: "site_insights",
        enabled: 0,
        nextRunAt: 123456,
      });
    } finally {
      db.close();
    }
  });
});
