import "@tanstack/react-start/server-only";

import {
  canvasSavedCardRequest,
  projectSavedCardRequest,
} from "@/lib/custom-dashboards/contract/canvas-http";
import type {
  DashboardCardV2,
  DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  BASE_LAYOUT_COLUMNS,
  type LayoutColumnCount,
} from "@/lib/custom-dashboards/contract/sizes";
import {
  effectiveLayoutItems,
  solveLayout,
} from "@/lib/custom-dashboards/layout/solver";
import { createCanvasRequestScheduler } from "@/lib/custom-dashboards/query/canvas-query-scheduler";
import {
  canvasCardReads,
  canvasRealtimeFiltered,
} from "@/lib/custom-dashboards/query/card-reads";
import { openingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import { dashboardInitialWindow } from "@/lib/custom-dashboards/query/initial-window";
import {
  type DeferredPrivateReads,
  privateReadIdentity,
} from "@/lib/dashboard/client/request";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import {
  errorLogData,
  type InvocationLogger,
} from "@/lib/edge/observability/logger";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";

import type { CanvasProjectPolicy } from "./canvas-host";
import { readPrivateCanvasCardData } from "./canvas-private";
import { canvasSelectionReadInput } from "./dashboards";

/** Rows that every usual screen shows or reads ahead. The browser asks for
 * these cards at once in any case, so reading them here costs nothing more. */
const INITIAL_LAYOUT_ROWS = 5;
/** Bounds what one page request reads. Dense first screens hold a few cards
 * more than one batch, and the last ones would scan the same visits again. */
const INITIAL_CARD_LIMIT = 16;

/** The cards that the browser would ask for first: those on the first screen. */
export function canvasInitialCards(
  config: DashboardConfigV2,
  columns: LayoutColumnCount = BASE_LAYOUT_COLUMNS,
): DashboardCardV2[] {
  const cards = new Map(config.cards.map((card) => [card.id, card]));
  return solveLayout(effectiveLayoutItems(config.layout, columns), columns)
    .placements.filter(({ y }) => y < INITIAL_LAYOUT_ROWS)
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .flatMap(({ cardId }) => cards.get(cardId) ?? [])
    .filter(
      (card) =>
        canvasCardReads(card) &&
        !canvasRealtimeFiltered(card, config.defaults.filterDsl),
    )
    .slice(0, INITIAL_CARD_LIMIT);
}

export interface CanvasInitialReads {
  /** What the cards were read for; the page has to show the same period. */
  readonly window: TimeWindow;
  readonly reads: DeferredPrivateReads;
}

/** Start the first cards of a dashboard and stream each one as it is ready, in
 * the envelope of the browser's saved-card GET. The caller has authorized the
 * dashboard on this request; the reads then take the path of a normal batch,
 * which checks every site and team under the same session. */
export function startCanvasDashboardReads(
  config: DashboardConfigV2,
  runtime: { readonly request: Request; readonly env: Env },
  input: {
    readonly dashboardId: string;
    readonly dashboardTeamId: string | null;
    readonly project?: Extract<CanvasProjectPolicy, { kind: "site" }>;
    readonly session: EdgeSessionClaims;
    /** Zone of the account; without it the browser's cookie decides. */
    readonly timeZone?: string;
    readonly columns?: LayoutColumnCount;
    readonly logger?: InvocationLogger;
  },
): CanvasInitialReads | null {
  const { logger } = input;
  const { request, env } = runtime;
  const { defaults } = config;
  const filter = openingFilter(defaults);
  if (
    import.meta.env.VITE_DEMO_MODE === "1" ||
    request.signal.aborted ||
    !filter
  )
    return null;
  const window = dashboardInitialWindow(
    request.headers.get("cookie"),
    defaults.range.preset,
    appNow(),
    input.timeZone,
  );
  // The first request of the page: the saved filter with its scope, and no
  // comparison, which only the header button turns on.
  const selection = {
    timeRange: {
      kind: "absolute" as const,
      from: new Date(window.from).toISOString(),
      to: new Date(window.to).toISOString(),
      timeZone: window.timeZone,
    },
    interval: window.interval,
    ...filter,
    comparison: "off" as const,
  };
  const shared = canvasSelectionReadInput(
    input.session,
    input.dashboardTeamId,
    config,
    selection,
  );
  const cards = canvasInitialCards(config, input.columns);
  if (!shared || cards.length === 0) return null;

  // One scheduler, as in a batch: the cards share their scans and D1 slots.
  const scheduler = createCanvasRequestScheduler({ retainSettled: true });
  const reads: DeferredPrivateReads = {};
  for (const card of cards) {
    const { path, params } = input.project
      ? projectSavedCardRequest(
          input.project.siteId,
          input.dashboardId,
          card.id,
          selection,
        )
      : canvasSavedCardRequest(input.dashboardId, card.id, selection);
    // The browser asks again for a card that got no answer here, and for that
    // one alone.
    const read = readPrivateCanvasCardData(request, env, {
      ...shared,
      project: input.project,
      card,
      visibleOnly: true,
      scheduler,
    }).then(
      (data) => ({ json: JSON.stringify({ data }) }),
      (error: unknown) => {
        logger?.error("dashboards.initial_read_failed", errorLogData(error));
        return null;
      },
    );
    reads[privateReadIdentity(path, params)] = logger
      ? logger.track(read)
      : read;
  }
  return { window, reads };
}
