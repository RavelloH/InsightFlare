import { getBrowserQueryClient } from "@/components/query-client-provider";
import { canvasDashboardDetailQueryOptions } from "@/lib/custom-dashboards/client/api";
import type { DashboardTransportDetail } from "@/lib/custom-dashboards/contract/resource-v2";
import { columnsForWidth } from "@/lib/custom-dashboards/layout/solver";
import {
  type CustomDashboardPageData,
  loadCustomDashboardPage,
} from "@/lib/custom-dashboards/route-data";
import type { DeferredPrivateReads } from "@/lib/dashboard/client/request";
import type { TimeWindow } from "@/lib/dashboard/query-state";

type DashboardSnapshot = { dashboard: DashboardTransportDetail } | null;

/** First-screen card reads that were started before the page. */
export interface DashboardOpeningReads {
  /** The saved version of the dashboard that they belong to. */
  readonly revision: number | string;
  /** The period that they were read for. */
  readonly window: TimeWindow;
  readonly reads: DeferredPrivateReads;
}

/** A dashboard whose config and first cards are read as one request. */
export interface DashboardOpening {
  /** When a navigation started it; unset for a page load. */
  readonly startedAt?: number;
  readonly deferred: Promise<DashboardSnapshot>;
  readonly reads: Promise<DashboardOpeningReads | null>;
}

function parseDetail(detail: string | null | undefined): DashboardSnapshot {
  if (!detail) return null;
  try {
    return JSON.parse(detail) as { dashboard: DashboardTransportDetail };
  } catch {
    return null;
  }
}

function openingReads(
  page: CustomDashboardPageData | null,
  snapshot: DashboardSnapshot,
): DashboardOpeningReads | null {
  return page?.window && snapshot
    ? {
        revision: snapshot.dashboard.revision,
        window: page.window,
        reads: page.reads,
      }
    : null;
}

/** The dashboard that the current navigation opens. Browser only. */
interface NavigationOpening extends DashboardOpening {
  readonly dashboardId: string;
  readonly abort: AbortController;
  pages: number;
}
let navigationOpening: NavigationOpening | null = null;
const shownDashboards = new Map<string, number>();

const DASHBOARD_ROUTES = new Set([
  "/$locale/app/dashboards/$dashboardId",
  "/$locale/app/$teamSlug/dashboards/$dashboardId",
]);
/** Below the freshness of a card read: its cached data is shown as it is. */
const RECENT_CARDS_MS = 60_000;
const OPENING_ANSWER_LIMIT_MS = 20_000;

function hasRecentCards(dashboardId: string): boolean {
  return getBrowserQueryClient()
    .getQueryCache()
    .findAll({ queryKey: ["custom-dashboard", "canvas-card", "dashboard"] })
    .some(
      ({ queryKey, state }) =>
        queryKey[4] === dashboardId &&
        Date.now() - state.dataUpdatedAt < RECENT_CARDS_MS,
    );
}

/** The grid will be as wide as the content of the page that is open now. */
function contentColumns() {
  const content = document.getElementById("main-content");
  if (!content) return undefined;
  const style = getComputedStyle(content);
  return columnsForWidth(
    content.clientWidth -
      parseFloat(style.paddingLeft) -
      parseFloat(style.paddingRight),
  );
}

/**
 * Starts to read a dashboard with the first request of a page load or a
 * navigation, together with the data of the shell. The route loader runs only
 * after that one, and the cards would wait for both.
 */
export function startDashboardOpening(input: {
  readonly matches: readonly {
    readonly routeId: string;
    readonly params: Record<string, unknown>;
  }[];
  readonly search: string;
  readonly preload: boolean;
}): void {
  const dashboardId = input.matches.find(({ routeId }) =>
    DASHBOARD_ROUTES.has(routeId),
  )?.params.dashboardId;
  // Hovering a link must not read analytics.
  if (input.preload || import.meta.env.VITE_DEMO_MODE === "1") return;
  if (typeof window === "undefined") {
    // The route loader joins this read on the same request.
    if (typeof dashboardId === "string")
      void loadCustomDashboardPage({
        data: { dashboardId, search: input.search },
      }).catch(() => null);
    return;
  }
  if (navigationOpening?.pages === 0) navigationOpening.abort.abort();
  navigationOpening = null;
  if (
    typeof dashboardId !== "string" ||
    // A change of the address on the same dashboard keeps its cards.
    shownDashboards.has(dashboardId) ||
    hasRecentCards(dashboardId)
  )
    return;
  const abort = new AbortController();
  const page = loadCustomDashboardPage({
    data: { dashboardId, search: input.search, columns: contentColumns() },
    signal: abort.signal,
  }).catch(() => null);
  // Without an answer the page asks for the dashboard and its cards itself.
  const unanswered = setTimeout(() => abort.abort(), OPENING_ANSWER_LIMIT_MS);
  void page.then(() => clearTimeout(unanswered));
  const deferred = page.then((data) => parseDetail(data?.detail));
  navigationOpening = {
    dashboardId,
    abort,
    pages: 0,
    startedAt: Date.now(),
    deferred,
    reads: Promise.all([page, deferred]).then(([data, snapshot]) =>
      openingReads(data, snapshot),
    ),
  };
}

/** The reads that the navigation to this dashboard has started, if any. */
export function currentDashboardOpening(
  dashboardId: string,
): DashboardOpening | null {
  return navigationOpening?.dashboardId === dashboardId
    ? navigationOpening
    : null;
}

/** Marks a dashboard as shown. The returned function ends that, and cancels
 * what its opening still reads. */
export function showDashboard(
  dashboardId: string,
  opening: DashboardOpening | null,
): () => void {
  const started =
    navigationOpening && navigationOpening === opening
      ? navigationOpening
      : null;
  if (started) started.pages++;
  shownDashboards.set(dashboardId, (shownDashboards.get(dashboardId) ?? 0) + 1);
  return () => {
    const left = (shownDashboards.get(dashboardId) ?? 1) - 1;
    if (left > 0) shownDashboards.set(dashboardId, left);
    else shownDashboards.delete(dashboardId);
    if (started && --started.pages === 0)
      // React may mount the same page again at once.
      setTimeout(() => {
        if (started.pages > 0) return;
        started.abort.abort();
        if (navigationOpening === started) navigationOpening = null;
      });
  };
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
}): Promise<{
  /** SSR snapshot; null on client navigation. */
  readonly opening: DashboardOpening | null;
}> {
  if (!input.userId) return { opening: null };
  if (typeof window === "undefined") {
    const page = await loadCustomDashboardPage({
      data: { dashboardId: input.dashboardId, search: input.search },
    }).catch(() => null);
    const snapshot = parseDetail(page?.detail);
    return {
      opening: {
        deferred: Promise.resolve(snapshot),
        reads: Promise.resolve(openingReads(page, snapshot)),
      },
    };
  }
  const opening = currentDashboardOpening(input.dashboardId);
  void getBrowserQueryClient().prefetchQuery(
    canvasDashboardDetailQueryOptions(
      input.userId,
      input.dashboardId,
      opening?.deferred,
      opening?.startedAt,
    ),
  );
  return { opening: null };
}
