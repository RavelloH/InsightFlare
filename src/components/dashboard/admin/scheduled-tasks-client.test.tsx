import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { localizedTaskInfo } from "@/components/dashboard/admin/scheduled-tasks/runs";
import { ScheduledTasksClient } from "@/components/dashboard/admin/scheduled-tasks-client";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import { generateDemoScheduledTasks } from "@/lib/demo/admin/scheduled-tasks";
import { getMessages } from "@/lib/i18n/messages";

vi.mock("@/components/dashboard/shell/dashboard-query-provider", () => ({
  useDashboardTimeZone: () => "UTC",
}));
vi.mock("@/lib/dashboard-api/client/admin-service", () => ({
  requestAdminService: vi.fn(),
}));
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
}));

const messages = getMessages("en");
const t = messages.managementPages.scheduledTasks;
const mockRequest = vi.mocked(requestAdminService);
const TASK = "visit_hourly_rollup";
const TASK_NAME = localizedTaskInfo(t, { key: TASK } as never).name;

describe("ScheduledTasksClient", () => {
  let root: Root;
  let client: QueryClient;
  let active: boolean;
  let activeSince: number;

  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(Date.UTC(2026, 11, 15, 3, 13));
    active = false;
    mockRequest.mockReset().mockImplementation(async (_path, options) => {
      const body = options?.body as { action?: string } | undefined;
      if (body?.action === "run") {
        active = true;
        activeSince = Date.now();
      }
      const data = generateDemoScheduledTasks({ limit: 1 });
      return {
        ...data,
        tasks: data.tasks.map((task) =>
          task.key === TASK && active
            ? {
                ...task,
                active,
                lastRun: {
                  ...task.lastRun!,
                  status: "running",
                  startedAt: activeSince,
                },
              }
            : { ...task, active: false },
        ),
      } as never;
    });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <LayerManagerProvider>
            <TooltipProvider>
              <ScheduledTasksClient
                locale="en"
                messages={messages}
                userId="admin-1"
              />
            </TooltipProvider>
          </LayerManagerProvider>
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(() => expect(button(t.runNow)).not.toBeNull());
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    document.body.replaceChildren();
    vi.useRealTimers();
  });

  const button = (action: string) =>
    document.querySelector<HTMLElement>(
      `[aria-label="${action}: ${TASK_NAME}"]`,
    );
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const reads = () =>
    mockRequest.mock.calls.filter(([, options]) => !options?.method).length;

  it("follows a started run until it ends and then refreshes the history", async () => {
    expect(button(t.stopRun)).toBeNull();
    await advance(10_000);
    expect(reads()).toBe(1);

    await act(async () => button(t.runNow)!.click());
    expect(mockRequest).toHaveBeenLastCalledWith(
      "scheduled-tasks",
      expect.objectContaining({
        method: "PATCH",
        body: { taskKey: TASK, action: "run" },
      }),
    );
    expect(button(t.runNow)).toBeNull();
    expect(button(t.stopRun)).not.toBeNull();

    await advance(3_100);
    expect(reads()).toBe(2);
    active = false;
    await advance(3_100);
    await advance(100);
    // One more poll, and one read of the run history.
    expect(reads()).toBe(4);
    expect(button(t.runNow)).not.toBeNull();
    expect(button(t.stopRun)).toBeNull();
    await advance(30_000);
    expect(reads()).toBe(4);
  });

  it("checks a long run less often", async () => {
    await act(async () => button(t.runNow)!.click());
    await advance(40_000);
    const before = reads();
    await advance(60_000);
    expect(reads() - before).toBeLessThanOrEqual(4);
    expect(reads()).toBeGreaterThan(before);
  });

  it("explains the consequences before a task is disabled", async () => {
    const toggle = () =>
      document.querySelector<HTMLElement>(
        `[aria-label="${TASK_NAME}: ${t.enabledYes}"]`,
      )!;
    await act(async () => toggle().click());
    expect(document.body.textContent).toContain(t.disableWarnings[TASK]);
    expect(mockRequest.mock.calls.some(([, options]) => options?.method)).toBe(
      false,
    );
    const confirm = Array.from(document.querySelectorAll("button")).find(
      (element) => element.textContent === t.disable,
    )!;
    await act(async () => confirm.click());
    expect(mockRequest).toHaveBeenCalledWith("scheduled-tasks", {
      method: "PATCH",
      body: { taskKey: TASK, enabled: false },
    });
  });
});
