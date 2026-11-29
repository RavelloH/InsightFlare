import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { handleDashboards } from "@/lib/custom-dashboards/server/dashboards";
import { privateDashboardRoutes } from "@/lib/hono/routes/private/dashboards";
import type { AppEnv } from "@/lib/hono/types";

vi.mock("@/lib/custom-dashboards/server/dashboards", () => ({
  handleDashboards: vi.fn(),
}));

const env = { DB: {} };
const session = {
  userId: "user-1",
  username: "owner",
  displayName: "Owner",
  systemRole: "user" as const,
  exp: 9_999_999_999,
};
const ctx = {
  passThroughOnException: vi.fn(),
  waitUntil: vi.fn(),
} as unknown as ExecutionContext;

function createApp(withSession = true) {
  const app = new Hono<AppEnv>();
  app.use("/api/private/*", async (c, next) => {
    if (withSession) c.set("session", session);
    await next();
  });
  app.route("/api/private/dashboards", privateDashboardRoutes);
  return app;
}

describe("Hono private dashboard routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(handleDashboards).mockResolvedValue(new Response("ok"));
  });

  it("forwards collection and item requests with the session", async () => {
    const app = createApp();
    const list = await app.fetch(
      new Request("https://app.test/api/private/dashboards?teamId=t1"),
      env as never,
      ctx,
    );
    expect(list.status).toBe(200);
    expect(handleDashboards).toHaveBeenLastCalledWith(
      expect.any(Request),
      env,
      { session, dashboardId: undefined },
    );

    await app.fetch(
      new Request("https://app.test/api/private/dashboards/d1", {
        method: "DELETE",
      }),
      env as never,
      ctx,
    );
    expect(handleDashboards).toHaveBeenLastCalledWith(
      expect.any(Request),
      env,
      { session, dashboardId: "d1" },
    );
  });

  it("fails closed without a private session", async () => {
    const response = await createApp(false).fetch(
      new Request("https://app.test/api/private/dashboards"),
      env as never,
      ctx,
    );
    expect(response.status).toBe(500);
    expect(handleDashboards).not.toHaveBeenCalled();
  });
});
