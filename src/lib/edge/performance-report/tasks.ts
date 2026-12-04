import { createDatabaseRuntime } from "@/lib/db";
import type { Env } from "@/lib/edge/types";

import { type CollectionStatus, reportWindow } from "./ae";

export async function collectScheduledTaskPerformance(env: Env, now: number) {
  const { from, to } = reportWindow(now);
  try {
    const rows = await createDatabaseRuntime(env.DB).all<{
      taskKey: string;
      status: string;
      runs: number;
      durationSum: number | null;
      durationMax: number | null;
    }>({
      sql: "SELECT task_key AS taskKey,status,COUNT(*) AS runs,SUM(duration_ms) AS durationSum,MAX(duration_ms) AS durationMax FROM scheduled_task_runs WHERE started_at_ms >= ? AND started_at_ms < ? AND task_key IN ('notification_tick','visit_hourly_rollup','database_maintenance') AND scope_type = 'system' AND status IN ('success','partial','failed','skipped') GROUP BY task_key,status",
      bindings: [from, to],
      tag: "scheduled_tasks.performance_report.summary",
    });
    const items = rows.results
      .filter(
        (row) =>
          [
            "notification_tick",
            "visit_hourly_rollup",
            "database_maintenance",
          ].includes(row.taskKey) &&
          ["success", "partial", "failed", "skipped"].includes(row.status) &&
          Number.isSafeInteger(row.runs) &&
          row.runs >= 0,
      )
      .map((row) => ({
        taskKey: row.taskKey,
        status: row.status,
        runs: row.runs,
        durationSum:
          typeof row.durationSum === "number" &&
          Number.isFinite(row.durationSum) &&
          row.durationSum >= 0
            ? row.durationSum
            : null,
        durationMax:
          typeof row.durationMax === "number" &&
          Number.isFinite(row.durationMax) &&
          row.durationMax >= 0
            ? row.durationMax
            : null,
      }));
    return {
      status: (items.length ? "ready" : "no_data") as CollectionStatus,
      items,
    };
  } catch {
    return { status: "failed" as CollectionStatus, items: [] };
  }
}
