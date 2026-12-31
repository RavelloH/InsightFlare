import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startInsightTask } from "@/lib/edge/insights/start";
import { FakeD1Database } from "@/lib/edge/scheduled-tasks/__tests__/task-harness";
import type { Env } from "@/lib/edge/types";

describe("startInsightTask", () => {
  let d1: FakeD1Database;
  let start: ReturnType<typeof vi.fn>;
  let env: Env;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 7, 31, 10, 0));
    d1 = new FakeD1Database();
    start = vi.fn().mockResolvedValue(true);
    env = {
      DB: d1,
      TASK_RUNNER_DO: {
        idFromName: (name: string) => name,
        get: () => ({ start }),
      },
    } as unknown as Env;
  });

  afterEach(() => {
    d1.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("registers an unseeded site_insights row and starts the task", async () => {
    await startInsightTask(env);

    expect(d1.state("site_insights")).toMatchObject({
      task_key: "site_insights",
      enabled: 1,
    });
    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith({
      taskKey: "site_insights",
      trigger: "manual",
    });
  });

  it("does not start the task when site_insights is disabled", async () => {
    d1.seed("site_insights", 0, 0);

    await startInsightTask(env);

    expect(start).not.toHaveBeenCalled();
    expect(d1.state("site_insights")).toMatchObject({
      task_key: "site_insights",
      enabled: 0,
    });
  });

  it("starts the task directly when site_insights is already enabled", async () => {
    d1.seed("site_insights", 0, 1);

    await startInsightTask(env);

    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith({
      taskKey: "site_insights",
      trigger: "manual",
    });
    expect(d1.calls.some((call) => call.sql.includes("INSERT OR IGNORE"))).toBe(
      false,
    );
  });
});
