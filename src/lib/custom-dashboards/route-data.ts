import { createServerFn } from "@tanstack/react-start";

import { getDashboardRuntime } from "@/lib/dashboard/server";

const isDemoBuild = import.meta.env.VITE_DEMO_MODE === "1";

/**
 * Reads one dashboard config during SSR through the same handler, session
 * and authorization as GET /api/private/dashboards/:id. Card data is not
 * prefetched here; cards fetch after hydration. Returns the JSON body (the
 * config holds open records that the server-function serializer cannot
 * type). Any failure yields null and the client query fetches normally.
 */
export const loadCustomDashboardDetail = createServerFn({ method: "GET" })
  .validator((data: { dashboardId: string }) => {
    if (typeof data.dashboardId !== "string" || data.dashboardId.length > 64)
      throw new Error("invalid_dashboard_id");
    return data;
  })
  .handler(async ({ data }): Promise<string | null> => {
    // The demo store lives in the API route; the client reads it directly.
    if (isDemoBuild) return null;
    const runtime = await getDashboardRuntime();
    const [{ resolveDashboardSession }, { handleDashboards }] =
      await Promise.all([
        import("@/lib/edge/analytics/providers/d1/operations/team-dashboard"),
        import("@/lib/custom-dashboards/server/dashboards"),
      ]);
    const session = await resolveDashboardSession(runtime.request, runtime.env);
    if (!session) return null;
    const url = new URL(
      `/api/private/dashboards/${encodeURIComponent(data.dashboardId)}`,
      runtime.url,
    );
    const response = await handleDashboards(
      new Request(url, { method: "GET", headers: runtime.request.headers }),
      runtime.env,
      { session, dashboardId: data.dashboardId },
    );
    if (!response.ok) return null;
    return response.text();
  });
