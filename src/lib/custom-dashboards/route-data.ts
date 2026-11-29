import { createServerFn } from "@tanstack/react-start";

import type { DeferredPrivateReads } from "@/lib/dashboard/client/request";
import { getDashboardRuntime } from "@/lib/dashboard/server";

const isDemoBuild = import.meta.env.VITE_DEMO_MODE === "1";

export interface CustomDashboardPageData {
  /**
   * JSON body of GET /api/private/dashboards/:id (the config holds open
   * records the server-function serializer cannot type), or null.
   */
  readonly detail: string | null;
  /** First-screen card reads, streamed; empty when not planned. */
  readonly reads: DeferredPrivateReads;
}

/**
 * Reads one dashboard during SSR through the same handler, session and
 * authorization as the private API, then starts the first-screen card reads
 * for site sources the viewer can read. Only the config is awaited; card
 * reads stream. Any failure degrades to the browser's normal requests.
 */
export const loadCustomDashboardPage = createServerFn({ method: "GET" })
  .validator((data: { dashboardId: string; search: string }) => {
    if (
      typeof data.dashboardId !== "string" ||
      data.dashboardId.length > 64 ||
      typeof data.search !== "string" ||
      data.search.length > 8192
    )
      throw new Error("invalid_dashboard_page");
    return data;
  })
  .handler(async ({ data }): Promise<CustomDashboardPageData> => {
    const none: CustomDashboardPageData = { detail: null, reads: {} };
    // The demo store lives in the API route; the client reads it directly.
    if (isDemoBuild) return none;
    const runtime = await getDashboardRuntime();
    const [
      { resolveDashboardSession },
      { handleDashboards },
      { dashboardConfigSchema },
      { startDashboardReads },
    ] = await Promise.all([
      import("@/lib/edge/analytics/providers/d1/operations/team-dashboard"),
      import("@/lib/custom-dashboards/server/dashboards"),
      import("@/lib/custom-dashboards/contract/config"),
      import("@/lib/custom-dashboards/server/initial-reads"),
    ]);
    const session = await resolveDashboardSession(runtime.request, runtime.env);
    if (!session) return none;
    const url = new URL(
      `/api/private/dashboards/${encodeURIComponent(data.dashboardId)}`,
      runtime.url,
    );
    const response = await handleDashboards(
      new Request(url, { method: "GET", headers: runtime.request.headers }),
      runtime.env,
      { session, dashboardId: data.dashboardId },
    );
    if (!response.ok) return none;
    const detail = await response.text();
    // URL filters, scope or comparison change the browser's first requests;
    // only the plain view is planned so streamed reads always match.
    const search = new URLSearchParams(data.search);
    if ([...search.keys()].some((key) => key !== "edit"))
      return { detail, reads: {} };
    const dashboard = (
      JSON.parse(detail) as {
        dashboard?: { config?: unknown; teamId?: string | null };
      }
    ).dashboard;
    const parsed = dashboardConfigSchema.safeParse(dashboard?.config);
    if (!parsed.success) return { detail, reads: {} };
    return {
      detail,
      reads: await startDashboardReads(
        parsed.data,
        runtime,
        dashboard?.teamId ?? null,
      ),
    };
  });
