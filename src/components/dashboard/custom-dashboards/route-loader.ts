import { getBrowserQueryClient } from "@/components/query-client-provider";
import { canvasDashboardDetailQueryOptions } from "@/lib/custom-dashboards/client/api";
import { requestsPrivateScopedCanvas } from "@/lib/custom-dashboards/contract/canvas-http";
import type { DashboardTransportDetail } from "@/lib/custom-dashboards/contract/resource-v2";
import { loadCustomDashboardPage } from "@/lib/custom-dashboards/route-data";
import type { DeferredPrivateReads } from "@/lib/dashboard/client/request";

export interface DashboardRouteData {
  /** SSR snapshot of the config; null on client navigation. */
  readonly deferred: Promise<{
    dashboard: DashboardTransportDetail;
  } | null> | null;
  /** First-screen card reads streamed by SSR; null on client navigation. */
  readonly reads: DeferredPrivateReads | null;
}

function parseDetail(detail: string | null | undefined) {
  if (!detail) return null;
  try {
    return JSON.parse(detail) as { dashboard: DashboardTransportDetail };
  } catch {
    return null;
  }
}

/**
 * Shared loader for personal and team dashboard routes. On the server it
 * waits only for the config (and site authorization) and streams card reads;
 * on client navigation it starts the config request before the page mounts.
 */
export async function loadDashboardRoute(input: {
  readonly userId: string | undefined;
  readonly dashboardId: string;
  readonly search: string;
  readonly allowPrivateScoped?: boolean;
}): Promise<DashboardRouteData> {
  if (
    !input.userId ||
    (input.allowPrivateScoped && requestsPrivateScopedCanvas(input.search))
  )
    return { deferred: null, reads: null };
  if (typeof window === "undefined") {
    const page = await loadCustomDashboardPage({
      data: { dashboardId: input.dashboardId, search: input.search },
    }).catch(() => null);
    return {
      deferred: Promise.resolve(parseDetail(page?.detail)),
      reads: page?.reads ?? null,
    };
  }
  void getBrowserQueryClient().prefetchQuery(
    canvasDashboardDetailQueryOptions(input.userId, input.dashboardId),
  );
  return { deferred: null, reads: null };
}
