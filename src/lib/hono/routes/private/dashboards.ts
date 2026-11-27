import { type Context, Hono } from "hono";

import type { AppEnv } from "@/lib/hono/types";

const isDemoBuild = import.meta.env.VITE_DEMO_MODE === "1";

export const privateDashboardRoutes = new Hono<AppEnv>();

async function dashboardsRoute(c: Context<AppEnv>) {
  const session = c.get("session");
  if (!session) throw new Error("private session context missing");
  const dashboardId = c.req.param("dashboardId") || undefined;
  if (isDemoBuild) {
    const { handleDemoDashboards } =
      await import("@/lib/custom-dashboards/demo/store");
    let body: unknown;
    if (c.req.method === "POST" || c.req.method === "PATCH") {
      try {
        body = await c.req.json();
      } catch {
        body = undefined;
      }
    }
    const result = handleDemoDashboards({
      method: c.req.method,
      dashboardId,
      teamId: c.req.query("teamId") || null,
      body,
    });
    return c.json(result.body as object, result.status as 200, {
      "cache-control": "private, no-store",
    });
  }
  const { handleDashboards } =
    await import("@/lib/custom-dashboards/server/dashboards");
  return handleDashboards(c.req.raw, c.env, { session, dashboardId });
}

privateDashboardRoutes.all("/", dashboardsRoute);
privateDashboardRoutes.all("/:dashboardId", dashboardsRoute);
