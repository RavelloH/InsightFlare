import { loadScheduleStates } from "@/lib/edge/scheduled-tasks/execution";
import { taskRunner } from "@/lib/edge/scheduled-tasks/task-runner";
import type { Env } from "@/lib/edge/types";

/**
 * Lets the task look for requested work now. The request is already stored, so
 * a task that is running, turned off or fails to start finds it later.
 */
export async function startInsightTask(env: Env): Promise<void> {
  try {
    const state = (await loadScheduleStates(env)).find(
      ({ taskKey }) => taskKey === "site_insights",
    );
    if (state?.enabled === 1)
      await taskRunner(env, "site_insights").start({
        taskKey: "site_insights",
        trigger: "manual",
      });
  } catch {
    // The next regular run is at most half an hour away.
  }
}
