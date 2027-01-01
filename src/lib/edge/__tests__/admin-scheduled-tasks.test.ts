import { describe, expect, it, vi } from "vitest";

import { FakeD1Database } from "@/lib/edge/scheduled-tasks/__tests__/task-harness";
import {
  loadScheduleStates,
  registerMissingTasks,
} from "@/lib/edge/scheduled-tasks/execution";
import type { Env } from "@/lib/edge/types";
vi.mock("@/lib/scheduled-tasks", () => ({
  SCHEDULED_TASK_LOG_RETENTION_DAYS: 30,
}));
vi.mock("@/lib/edge/admin/response", () => ({
  bad: vi.fn(
    (msg: string, _code?: string, _req?: Request) =>
      new Response(JSON.stringify({ ok: false, error: msg }), { status: 400 }),
  ),
  conflict: vi.fn(
    (msg: string) =>
      new Response(JSON.stringify({ ok: false, error: msg }), { status: 409 }),
  ),
  forb: vi.fn(
    (msg: string, _code?: string, _req?: Request) =>
      new Response(JSON.stringify({ ok: false, error: msg }), { status: 403 }),
  ),
  jsonResponseFor: vi.fn(
    (_req: Request, data: unknown, status = 200) =>
      new Response(JSON.stringify(data), { status }),
  ),
  na: vi.fn(
    (_req: Request) =>
      new Response(JSON.stringify({ ok: false, error: "not allowed" }), {
        status: 405,
      }),
  ),
  parseJson: vi.fn(async (req: Request) => {
    try {
      return (await req.json()) as Record<string, unknown>;
    } catch {
      return {};
    }
  }),
  bool: vi.fn(
    (value: unknown) => value === true || value === "true" || value === 1,
  ),
}));
vi.mock("@/lib/edge/scheduled-tasks/registry", () => {
  const SCHEDULED_TASKS = [
    {
      key: "hourly-rollup",
      name: "Hourly Rollup",
      description: "Aggregates data",
      schedule: "0 * * * *",
      trigger: "cron",
      enabled: true,
      manualRun: true,
      stoppable: true,
    },
    {
      key: "cleanup",
      name: "Cleanup",
      description: "Cleans up",
      schedule: "0 0 * * *",
      trigger: "cron",
      enabled: false,
      manualRun: true,
      internalSchedule: { kind: "daily", timezone: "UTC", time: "instance" },
    },
    {
      key: "report",
      name: "Report",
      description: "Needs the Cron invocation",
      schedule: "0 0 * * *",
      trigger: "cron",
      enabled: true,
    },
  ];
  return {
    SCHEDULED_TASKS,
    getScheduledTaskDefinition: (key: string) =>
      SCHEDULED_TASKS.find((task) => task.key === key),
  };
});
import { handleScheduledTasksAdmin } from "@/lib/edge/admin/scheduled-tasks/handler";
interface MockStatement {
  bind: ReturnType<typeof vi.fn>;
  first: ReturnType<typeof vi.fn>;
  all: ReturnType<typeof vi.fn>;
  run: ReturnType<typeof vi.fn>;
}
function statement(
  input: {
    first?: unknown;
    all?: Record<string, unknown>[];
    run?: unknown;
  } = {},
): MockStatement {
  const stmt = {
    bind: vi.fn(function (this: MockStatement) {
      return this;
    }),
    first: vi.fn(),
    all: vi.fn(),
    run: vi.fn(),
  } satisfies MockStatement;

  stmt.first.mockResolvedValue("first" in input ? input.first : null);
  stmt.all.mockResolvedValue({ results: "all" in input ? input.all : [] });
  stmt.run.mockResolvedValue("run" in input ? input.run : undefined);
  return stmt;
}
function createEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    DB: {
      prepare: vi.fn(() => statement()),
      ...overrides,
    },
    DAILY_SALT_SECRET: "test-pagination-secret",
  } as unknown as Env;
}
function makeUrl(path: string, params?: Record<string, string>): URL {
  const url = new URL(`https://app.test${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  }
  return url;
}
const adminActor = { isAdmin: true };
const nonAdminActor = { isAdmin: false };
async function resolveAdmin() {
  return adminActor;
}
async function resolveNonAdmin() {
  return nonAdminActor;
}
async function resolveAsResponse() {
  return new Response("unauthorized", { status: 401 });
}
describe("handleScheduledTasksAdmin", () => {
  it("uses cursor pagination instead of removed page-number parameters", async () => {
    const req = new Request(
      "https://app.test/api/private/admin/scheduled-tasks?limit=100",
    );
    const env = createEnv();
    const url = new URL(req.url);

    const response = await handleScheduledTasksAdmin(
      req,
      env,
      url,
      resolveAdmin,
    );

    expect(response.status).toBe(200);
    expect(env.DB.prepare).toHaveBeenCalled();
  });

  it("returns forbidden for non-admin actor", async () => {
    const req = new Request(
      "https://app.test/api/private/admin/scheduled-tasks",
    );
    const env = createEnv();
    const url = makeUrl("/api/private/admin/scheduled-tasks");

    const response = await handleScheduledTasksAdmin(
      req,
      env,
      url,
      resolveNonAdmin,
    );
    expect(response.status).toBe(403);
  });

  it("returns actor response when resolver returns a Response", async () => {
    const req = new Request(
      "https://app.test/api/private/admin/scheduled-tasks",
    );
    const env = createEnv();
    const url = makeUrl("/api/private/admin/scheduled-tasks");

    const response = await handleScheduledTasksAdmin(
      req,
      env,
      url,
      resolveAsResponse,
    );
    expect(response.status).toBe(401);
  });

  it("returns method not allowed for non-GET methods", async () => {
    const req = new Request(
      "https://app.test/api/private/admin/scheduled-tasks",
      { method: "POST" },
    );
    const env = createEnv();
    const url = makeUrl("/api/private/admin/scheduled-tasks");

    const response = await handleScheduledTasksAdmin(
      req,
      env,
      url,
      resolveAdmin,
    );
    expect(response.status).toBe(405);
  });

  it("returns scheduled tasks data for admin GET request", async () => {
    const healthRow = {
      totalRuns24h: 10,
      failedRuns24h: 1,
      partialRuns24h: 0,
      runningRuns: 2,
      staleRunningRuns: 0,
      successRuns24h: 7,
      lastRunAt: 1000,
    };
    const statsRows = [
      {
        taskKey: "hourly-rollup",
        runs30d: 100,
        success30d: 90,
        partial30d: 5,
        failed30d: 3,
        skipped30d: 2,
        running: 0,
        avgDurationMs: 500,
      },
    ];
    const latestRows = [
      {
        id: "run-1",
        invocationId: "inv-1",
        taskKey: "hourly-rollup",
        taskName: "Hourly Rollup",
        triggerType: "cron",
        status: "success",
        scheduledAt: 900,
        startedAt: 1000,
        finishedAt: 1500,
        durationMs: 500,
        scopeType: "system",
        scopeId: null,
        summaryJson: "{}",
        errorName: null,
        errorMessage: null,
        workerVersion: null,
        createdAt: 1000,
        expiresAt: 2000,
      },
    ];

    const healthStmt = statement({ first: healthRow });
    const statsStmt = statement({ all: statsRows });
    const latestStmt = statement({ all: latestRows });
    const runsStmt = statement({ all: [] });
    const scheduleStatesStmt = statement({
      all: [
        {
          taskKey: "cleanup",
          enabled: 1,
          nextRunAt: 2000,
          scheduleJson: "{}",
          scheduleAnchorAt: Date.UTC(2026, 7, 31, 14, 12) / 1000,
        },
      ],
    });

    const env = { DB: { prepare: vi.fn(() => healthStmt) } } as unknown as Env;
    let prepareCallCount = 0;
    (env.DB.prepare as ReturnType<typeof vi.fn>).mockImplementation(() => {
      const stmts = [
        healthStmt,
        statsStmt,
        latestStmt,
        runsStmt,
        scheduleStatesStmt,
      ];
      return stmts[prepareCallCount++] ?? statement();
    });

    const req = new Request(
      "https://app.test/api/private/admin/scheduled-tasks",
    );
    const url = makeUrl("/api/private/admin/scheduled-tasks");

    const response = await handleScheduledTasksAdmin(
      req,
      env,
      url,
      resolveAdmin,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.tasks).toHaveLength(3);
    expect(body.tasks[0].key).toBe("hourly-rollup");
    expect(body.tasks[0].runs30d).toBe(100);
    expect(body.health.totalRuns24h).toBe(10);
    expect(body.tasks[1]).toMatchObject({
      key: "cleanup",
      enabled: true,
      nextRunAt: 2_000_000,
    });
  });

  it("does not overwrite the retention when it cannot be read", async () => {
    const run = vi.fn();
    const offline = vi.fn().mockRejectedValue(new Error("offline"));
    const query = { first: offline, all: offline, raw: offline, run };
    const env = {
      DB: {
        prepare: vi.fn(() => ({ ...query, bind: vi.fn(() => query) })),
      },
      DAILY_SALT_SECRET: "test-pagination-secret",
    } as unknown as Env;
    const req = new Request(
      "https://app.test/api/private/admin/scheduled-tasks",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ retention: { scheduledTaskLogsDays: 10 } }),
      },
    );
    await expect(
      handleScheduledTasksAdmin(req, env, new URL(req.url), resolveAdmin),
    ).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });

  it("updates a known interval task through the admin PATCH path", async () => {
    const updateStmt = statement();
    const healthStmt = statement({ first: {} });
    const statsStmt = statement({ all: [] });
    const latestStmt = statement({ all: [] });
    const runsStmt = statement({ all: [] });
    const scheduleStatesStmt = statement({ all: [] });
    const retentionStmt = statement({ first: null });
    let prepareCallCount = 0;
    const env = {
      DB: {
        prepare: vi.fn(() => {
          const stmts = [
            updateStmt,
            healthStmt,
            statsStmt,
            latestStmt,
            runsStmt,
            scheduleStatesStmt,
            retentionStmt,
          ];
          return stmts[prepareCallCount++] ?? statement();
        }),
      },
      DAILY_SALT_SECRET: "test-pagination-secret",
    } as unknown as Env;

    const req = new Request(
      "https://app.test/api/private/admin/scheduled-tasks",
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ taskKey: "hourly-rollup", enabled: true }),
      },
    );
    const response = await handleScheduledTasksAdmin(
      req,
      env,
      new URL(req.url),
      resolveAdmin,
    );

    expect(response.status).toBe(200);
    expect(updateStmt.run).toHaveBeenCalledOnce();
    expect(updateStmt.bind).toHaveBeenCalledWith(1, "hourly-rollup");
  });

  it.each([
    {
      dailyTime: "09:30",
      expected: "09:30",
      stored: JSON.stringify({ kind: "daily", timezone: "UTC", time: "09:30" }),
      enabled: undefined,
    },
    { dailyTime: null, expected: "14:30", stored: "{}", enabled: undefined },
    { dailyTime: undefined, expected: "14:30", stored: "{}", enabled: true },
  ])(
    "updates daily schedule or enables it using a stable anchor ($dailyTime)",
    async ({ dailyTime, expected, stored, enabled }) => {
      const anchor = Date.UTC(2026, 7, 31, 14, 12) / 1000;
      const now = Date.UTC(2026, 8, 1, 8, 0) / 1000;
      const state = {
        taskKey: "cleanup",
        enabled: 0,
        nextRunAt: 0,
        scheduleJson: "{}",
        scheduleAnchorAt: anchor,
      };
      const readStmt = statement({ first: state });
      const updateStmt = statement({ run: { meta: { changes: 1 } } });
      const env = createEnv({
        prepare: vi.fn((sql: string) =>
          sql.includes("WHERE task_key = ?") && sql.includes("SELECT")
            ? readStmt
            : sql.includes("SET schedule_json")
              ? updateStmt
              : statement(),
        ),
      });
      const spy = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
      try {
        const req = new Request(
          "https://app.test/api/private/admin/scheduled-tasks",
          {
            method: "PATCH",
            body: JSON.stringify({ taskKey: "cleanup", dailyTime, enabled }),
          },
        );
        const response = await handleScheduledTasksAdmin(
          req,
          env,
          new URL(req.url),
          resolveAdmin,
        );
        expect(response.status).toBe(200);
        expect(updateStmt.bind).toHaveBeenCalledWith(
          stored,
          Date.parse(`2026-09-01T${expected}:00Z`) / 1000,
          enabled ? 1 : 0,
          "cleanup",
          0,
          "{}",
          0,
          now,
        );
        expect(updateStmt.run).toHaveBeenCalledOnce();
        expect(
          vi
            .mocked(env.DB.prepare)
            .mock.calls.map((call) => call[0])
            .find((sql) => sql.includes("SET schedule_json")),
        ).toContain("claim_token = NULL");
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each([
    { taskKey: "hourly-rollup", dailyTime: "12:00" },
    { taskKey: "cleanup", dailyTime: "12:15" },
    { taskKey: "cleanup", dailyTime: "24:00" },
  ])(
    "rejects unsupported daily schedule changes before touching the database",
    async (body) => {
      const env = createEnv();
      const req = new Request(
        "https://app.test/api/private/admin/scheduled-tasks",
        { method: "PATCH", body: JSON.stringify(body) },
      );
      expect(
        (
          await handleScheduledTasksAdmin(
            req,
            env,
            new URL(req.url),
            resolveAdmin,
          )
        ).status,
      ).toBe(400);
      expect(env.DB.prepare).not.toHaveBeenCalled();
    },
  );

  it("rejects a daily update when the claim guard or snapshot comparison fails", async () => {
    const readStmt = statement({
      first: {
        taskKey: "cleanup",
        enabled: 1,
        nextRunAt: 0,
        scheduleJson: "{}",
        scheduleAnchorAt: Date.UTC(2026, 7, 31, 14, 12) / 1000,
      },
    });
    const updateStmt = statement({ run: { meta: { changes: 0 } } });
    const env = createEnv({
      prepare: vi.fn((sql: string) =>
        sql.includes("SELECT") ? readStmt : updateStmt,
      ),
    });
    const req = new Request(
      "https://app.test/api/private/admin/scheduled-tasks",
      {
        method: "PATCH",
        body: JSON.stringify({ taskKey: "cleanup", dailyTime: "15:30" }),
      },
    );
    expect(
      (
        await handleScheduledTasksAdmin(
          req,
          env,
          new URL(req.url),
          resolveAdmin,
        )
      ).status,
    ).toBe(400);
    expect(updateStmt.run).toHaveBeenCalledOnce();
  });

  it("handles pagination with hasMoreRuns", async () => {
    const runRows = Array.from({ length: 51 }, (_, i) => ({
      id: `run-${i}`,
      invocationId: `inv-${i}`,
      taskKey: "hourly-rollup",
      taskName: "Hourly Rollup",
      triggerType: "cron",
      status: "success",
      scheduledAt: null,
      startedAt: 1000 + i,
      finishedAt: 1500 + i,
      durationMs: 500,
      scopeType: "system",
      scopeId: null,
      summaryJson: "{}",
      errorName: null,
      errorMessage: null,
      workerVersion: null,
      createdAt: 1000,
      expiresAt: 2000,
    }));

    const healthStmt = statement({ first: {} });
    const statsStmt = statement({ all: [] });
    const latestStmt = statement({ all: [] });
    const runsStmt = statement({ all: runRows });

    let prepareCallCount = 0;
    const env = {
      DB: {
        prepare: vi.fn(() => {
          const stmts = [healthStmt, statsStmt, latestStmt, runsStmt];
          return stmts[prepareCallCount++] ?? statement();
        }),
      },
      DAILY_SALT_SECRET: "test-pagination-secret",
    } as unknown as Env;

    const req = new Request(
      "https://app.test/api/private/admin/scheduled-tasks",
    );
    const url = makeUrl("/api/private/admin/scheduled-tasks", {
      limit: "50",
    });

    const response = await handleScheduledTasksAdmin(
      req,
      env,
      url,
      resolveAdmin,
    );
    const body = (await response.json()) as any;
    expect(body.runs.items).toHaveLength(50);
    expect(body.runs.pagination.hasMore).toBe(true);
    expect(body.runs.pagination.nextCursor).toEqual(expect.any(String));
    const runHistorySql = (env.DB.prepare as ReturnType<typeof vi.fn>).mock
      .calls[3]?.[0] as string;
    expect(runHistorySql).toContain("GROUP BY");
    expect(runHistorySql).not.toContain("GROUP BY id");
  });

  it("paginates selected run logs with the complete cursor key", async () => {
    const selectedRun = {
      id: "run-1",
      invocationId: "inv-1",
      taskKey: "hourly-rollup",
      taskName: "Hourly Rollup",
      triggerType: "cron",
      status: "success",
      scheduledAt: null,
      startedAt: 1000,
      finishedAt: 1500,
      durationMs: 500,
      scopeType: "system",
      scopeId: null,
      summaryJson: "{}",
      errorName: null,
      errorMessage: null,
      workerVersion: null,
      createdAt: 1000,
      expiresAt: 2000,
    };
    const selectedGroup = {
      id: "inv-1",
      triggerType: "cron",
      status: "success",
      scheduledAt: null,
      startedAt: 1000,
      finishedAt: 1500,
      taskCount: 1,
      successCount: 1,
      partialCount: 0,
      failedCount: 0,
      skippedCount: 0,
      runningCount: 0,
      logsCount: 2,
    };
    const logRows = [
      {
        id: "log-1",
        runId: "run-1",
        taskKey: "hourly-rollup",
        sequence: 1,
        level: "info",
        event: "started",
        message: "started",
        dataJson: "{}",
        createdAt: 1001,
        runStartedAt: 1000,
      },
      {
        id: "log-2",
        runId: "run-1",
        taskKey: "hourly-rollup",
        sequence: 2,
        level: "info",
        event: "finished",
        message: "finished",
        dataJson: "{}",
        createdAt: 1002,
        runStartedAt: 1000,
      },
    ];

    function createLogEnv(afterCursor = false) {
      const statements = [
        statement({ first: {} }),
        statement({ all: [] }),
        statement({ all: [] }),
        statement({ all: [] }),
        statement({ first: selectedGroup }),
        statement({ all: [selectedRun] }),
        statement({ first: { count: 2 } }),
        statement({ all: afterCursor ? [logRows[1]!] : logRows }),
        statement({ all: [] }),
        statement({ first: null }),
      ];
      let index = 0;
      return {
        DB: {
          prepare: vi.fn(() => statements[index++] ?? statement()),
        },
        DAILY_SALT_SECRET: "test-pagination-secret",
      } as unknown as Env;
    }

    const firstRequest = new Request(
      "https://app.test/api/private/admin/scheduled-tasks?runId=run-1&logLimit=1",
    );
    const firstResponse = await handleScheduledTasksAdmin(
      firstRequest,
      createLogEnv(),
      new URL(firstRequest.url),
      resolveAdmin,
    );
    const firstBody = (await firstResponse.json()) as any;
    expect(firstBody.logs.items).toHaveLength(1);
    expect(firstBody.logs.pagination).toMatchObject({
      hasMore: true,
      nextCursor: expect.any(String),
    });

    const secondUrl = new URL(firstRequest.url);
    secondUrl.searchParams.set(
      "logCursor",
      firstBody.logs.pagination.nextCursor,
    );
    const secondResponse = await handleScheduledTasksAdmin(
      new Request(secondUrl),
      createLogEnv(true),
      secondUrl,
      resolveAdmin,
    );
    const secondBody = (await secondResponse.json()) as any;
    expect(secondResponse.status).toBe(200);
    expect(secondBody.logs.items).toMatchObject([{ id: "log-2", sequence: 2 }]);
    expect(secondBody.logs.pagination).toMatchObject({
      hasMore: false,
      nextCursor: null,
    });
  });

  it("filters by runId when provided", async () => {
    const selectedRun = {
      id: "specific-run",
      invocationId: "inv-1",
      taskKey: "hourly-rollup",
      taskName: "Hourly Rollup",
      triggerType: "cron",
      status: "success",
      scheduledAt: null,
      startedAt: 1000,
      finishedAt: 1500,
      durationMs: 500,
      scopeType: "system",
      scopeId: null,
      summaryJson: "{}",
      errorName: null,
      errorMessage: null,
      workerVersion: null,
      createdAt: 1000,
      expiresAt: 2000,
    };

    const healthStmt = statement({ first: {} });
    const statsStmt = statement({ all: [] });
    const latestStmt = statement({ all: [] });
    const runsStmt = statement({ all: [] });
    const selectedStmt = statement({ first: selectedRun });
    const logsStmt = statement({ all: [] });

    let prepareCallCount = 0;
    const env = {
      DB: {
        prepare: vi.fn(() => {
          const stmts = [
            healthStmt,
            statsStmt,
            latestStmt,
            runsStmt,
            selectedStmt,
            logsStmt,
          ];
          return stmts[prepareCallCount++] ?? statement();
        }),
      },
    } as unknown as Env;

    const req = new Request(
      "https://app.test/api/private/admin/scheduled-tasks",
    );
    const url = makeUrl("/api/private/admin/scheduled-tasks", {
      runId: "specific-run",
    });

    const response = await handleScheduledTasksAdmin(
      req,
      env,
      url,
      resolveAdmin,
    );
    const body = (await response.json()) as any;
    expect(body.selectedRun.id).toBe("specific-run");
  });

  it("returns null selectedRun when no runs exist", async () => {
    const healthStmt = statement({ first: {} });
    const statsStmt = statement({ all: [] });
    const latestStmt = statement({ all: [] });
    const runsStmt = statement({ all: [] });

    let prepareCallCount = 0;
    const env = {
      DB: {
        prepare: vi.fn(() => {
          const stmts = [healthStmt, statsStmt, latestStmt, runsStmt];
          return stmts[prepareCallCount++] ?? statement();
        }),
      },
    } as unknown as Env;

    const req = new Request(
      "https://app.test/api/private/admin/scheduled-tasks",
    );
    const url = makeUrl("/api/private/admin/scheduled-tasks");

    const response = await handleScheduledTasksAdmin(
      req,
      env,
      url,
      resolveAdmin,
    );
    const body = (await response.json()) as any;
    expect(body.selectedRun).toBeNull();
  });

  it("filters by taskKey and status", async () => {
    const healthStmt = statement({ first: {} });
    const statsStmt = statement({ all: [] });
    const latestStmt = statement({ all: [] });
    const runsStmt = statement({ all: [] });

    let prepareCallCount = 0;
    const env = {
      DB: {
        prepare: vi.fn(() => {
          const stmts = [healthStmt, statsStmt, latestStmt, runsStmt];
          return stmts[prepareCallCount++] ?? statement();
        }),
      },
    } as unknown as Env;

    const req = new Request(
      "https://app.test/api/private/admin/scheduled-tasks",
    );
    const url = makeUrl("/api/private/admin/scheduled-tasks", {
      taskKey: "cleanup",
      status: "failed",
    });

    const response = await handleScheduledTasksAdmin(
      req,
      env,
      url,
      resolveAdmin,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.ok).toBe(true);
  });

  describe("task control", () => {
    const start = vi.fn();
    const stop = vi.fn();
    const patch = (body: Record<string, unknown>, env = createEnv()) => {
      Object.assign(env, {
        TASK_RUNNER_DO: {
          idFromName: (name: string) => name,
          get: () => ({ start, stop }),
        },
      });
      const req = new Request(
        "https://app.test/api/private/admin/scheduled-tasks",
        { method: "PATCH", body: JSON.stringify(body) },
      );
      return handleScheduledTasksAdmin(
        req,
        env,
        new URL(req.url),
        async () => ({
          isAdmin: true,
          user: { id: "admin-1" },
        }),
      );
    };

    it("starts a task for the administrator and shows it as active", async () => {
      start.mockReset().mockResolvedValue(true);
      const response = await patch({ taskKey: "hourly-rollup", action: "run" });
      expect(response.status).toBe(200);
      expect(start).toHaveBeenCalledWith({
        taskKey: "hourly-rollup",
        trigger: "manual",
        requestedBy: "admin-1",
      });
      const { tasks } = (await response.json()) as any;
      expect(
        tasks.map(({ key, active, manualRun, stoppable }: any) => ({
          key,
          active,
          manualRun,
          stoppable,
        })),
      ).toEqual([
        {
          key: "hourly-rollup",
          active: true,
          manualRun: true,
          stoppable: true,
        },
        { key: "cleanup", active: false, manualRun: true, stoppable: false },
        { key: "report", active: false, manualRun: false, stoppable: false },
      ]);
    });

    it("asks a running task to stop", async () => {
      stop.mockReset().mockResolvedValue(true);
      expect(
        (await patch({ taskKey: "hourly-rollup", action: "stop" })).status,
      ).toBe(200);
      expect(stop).toHaveBeenCalledOnce();
    });

    it("reports a conflict when the task is already in that state", async () => {
      start.mockReset().mockResolvedValue(false);
      stop.mockReset().mockResolvedValue(false);
      for (const action of ["run", "stop"])
        expect((await patch({ taskKey: "hourly-rollup", action })).status).toBe(
          409,
        );
    });

    it.each([
      { taskKey: "report", action: "run" },
      { taskKey: "cleanup", action: "stop" },
      { taskKey: "missing", action: "run" },
      { taskKey: "hourly-rollup", action: "pause" },
      { taskKey: "hourly-rollup", action: "run", dailyTime: "invalid" },
    ])("rejects $action for $taskKey", async (body) => {
      start.mockReset();
      stop.mockReset();
      expect((await patch(body)).status).toBe(400);
      expect(start).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
    });

    it("shows a task as active only while its claim is valid", async () => {
      const now = Math.floor(Date.now() / 1000);
      const env = createEnv({
        prepare: vi.fn((sql: string) =>
          statement(
            sql.includes("claimExpiresAt")
              ? {
                  all: [
                    { taskKey: "hourly-rollup", claimExpiresAt: now + 60 },
                    { taskKey: "cleanup", claimExpiresAt: now - 60 },
                  ].map((row) => ({
                    enabled: 1,
                    nextRunAt: now,
                    scheduleJson: "{}",
                    scheduleAnchorAt: 0,
                    ...row,
                  })),
                }
              : {},
          ),
        ),
      });
      const { tasks } = (await (await patch({}, env)).json()) as any;
      expect(tasks.map((task: any) => task.active)).toEqual([
        true,
        false,
        false,
      ]);
    });

    it("marks manualRun and stoppable false on GET and returns 503 on PATCH actions when TASK_RUNNER_DO is missing", async () => {
      const env = createEnv();
      const getReq = new Request(
        "https://app.test/api/private/admin/scheduled-tasks",
      );
      const getRes = await handleScheduledTasksAdmin(
        getReq,
        env,
        new URL(getReq.url),
        resolveAdmin,
      );
      expect(getRes.status).toBe(200);
      const { tasks } = (await getRes.json()) as {
        tasks: Array<{ key: string; manualRun: boolean; stoppable: boolean }>;
      };
      expect(
        tasks.map(({ key, manualRun, stoppable }) => ({
          key,
          manualRun,
          stoppable,
        })),
      ).toEqual([
        { key: "hourly-rollup", manualRun: false, stoppable: false },
        { key: "cleanup", manualRun: false, stoppable: false },
        { key: "report", manualRun: false, stoppable: false },
      ]);

      for (const action of ["run", "stop"] as const) {
        const patchReq = new Request(
          "https://app.test/api/private/admin/scheduled-tasks",
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ taskKey: "hourly-rollup", action }),
          },
        );
        const patchRes = await handleScheduledTasksAdmin(
          patchReq,
          env,
          new URL(patchReq.url),
          async () => ({ isAdmin: true, user: { id: "admin-1" } }),
        );
        expect(patchRes.status).toBe(503);
        const payload = (await patchRes.json()) as {
          ok: boolean;
          error: { code: string; message: string };
        };
        expect(payload).toEqual({
          ok: false,
          error: {
            code: "task_runner_binding_missing",
            message: expect.stringContaining("TASK_RUNNER_DO"),
          },
        });
      }
    });

    it("persists disable on an unseeded task and keeps it disabled after a follow-up Cron registration", async () => {
      const d1 = new FakeD1Database();
      const basePrepare = d1.prepare.bind(d1);
      const env = {
        DB: {
          prepare: (sql: string) =>
            sql.includes("scheduled_task_schedule_state")
              ? basePrepare(sql)
              : statement(),
        },
        DAILY_SALT_SECRET: "test-pagination-secret",
      } as unknown as Env;

      try {
        const response = await patch(
          { taskKey: "hourly-rollup", enabled: false },
          env,
        );
        expect(response.status).toBe(200);
        expect(d1.state("hourly-rollup")).toMatchObject({
          task_key: "hourly-rollup",
          enabled: 0,
        });

        const states = await loadScheduleStates(env);
        await registerMissingTasks(env, states, Math.floor(Date.now() / 1000));
        expect(d1.state("hourly-rollup")).toMatchObject({
          task_key: "hourly-rollup",
          enabled: 0,
        });
      } finally {
        d1.close();
      }
    });

    it("registers an unseeded daily task before updating its daily schedule", async () => {
      // The default time follows the registration, here away from 09:30.
      const clock = vi
        .spyOn(Date, "now")
        .mockReturnValue(Date.UTC(2026, 0, 1, 12));
      const d1 = new FakeD1Database();
      const basePrepare = d1.prepare.bind(d1);
      const env = {
        DB: {
          prepare: (sql: string) =>
            sql.includes("scheduled_task_schedule_state")
              ? basePrepare(sql)
              : statement(),
        },
        DAILY_SALT_SECRET: "test-pagination-secret",
      } as unknown as Env;

      try {
        const response = await patch(
          { taskKey: "cleanup", dailyTime: "09:30" },
          env,
        );
        expect(response.status).toBe(200);
        expect(d1.state("cleanup")).toMatchObject({
          task_key: "cleanup",
          schedule_json: JSON.stringify({
            kind: "daily",
            timezone: "UTC",
            time: "09:30",
          }),
        });
      } finally {
        d1.close();
        clock.mockRestore();
      }
    });

    it("registers an unseeded task before starting a manual run", async () => {
      start.mockReset().mockResolvedValue(true);
      const d1 = new FakeD1Database();
      const basePrepare = d1.prepare.bind(d1);
      const env = {
        DB: {
          prepare: (sql: string) =>
            sql.includes("scheduled_task_schedule_state")
              ? basePrepare(sql)
              : statement(),
        },
        DAILY_SALT_SECRET: "test-pagination-secret",
      } as unknown as Env;

      try {
        const response = await patch(
          { taskKey: "hourly-rollup", action: "run" },
          env,
        );
        expect(response.status).toBe(200);
        expect(d1.state("hourly-rollup")).toMatchObject({
          task_key: "hourly-rollup",
          enabled: 1,
        });
        expect(start).toHaveBeenCalledWith({
          taskKey: "hourly-rollup",
          trigger: "manual",
          requestedBy: "admin-1",
        });
      } finally {
        d1.close();
      }
    });
  });
});
