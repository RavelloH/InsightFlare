import "@tanstack/react-start/server-only";

import { canvasSavedCardRequest } from "@/lib/custom-dashboards/contract/canvas-http";
import type {
  DashboardCardV2,
  DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import { BASE_LAYOUT_COLUMNS } from "@/lib/custom-dashboards/contract/sizes";
import {
  effectiveLayoutItems,
  solveLayout,
} from "@/lib/custom-dashboards/layout/solver";
import { createCanvasRequestScheduler } from "@/lib/custom-dashboards/query/canvas-query-scheduler";
import { parseBindingFilter } from "@/lib/custom-dashboards/query/effective-filters";
import {
  INITIAL_LAYOUT_ROWS,
  MAX_INITIAL_READS,
} from "@/lib/custom-dashboards/query/initial-reads";
import { dashboardInitialWindow } from "@/lib/custom-dashboards/query/initial-window";
import { isTrafficDefinition } from "@/lib/custom-dashboards/query/traffic";
import {
  type DeferredPrivateReads,
  privateReadIdentity,
} from "@/lib/dashboard/client/request";
import { getDashboardProfile } from "@/lib/dashboard/server";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";
import { formatFilterDsl } from "@/lib/filter-contract";

import { readPrivateCanvasCardData } from "./canvas-private";

const MAX_STREAMED_CARD_BYTES = 32 * 1024;

/** Only one lean site query can run per first-screen card. A comparison,
 * raw distribution, team/set read, realtime stream or transform belongs
 * to normal hydration: none can consume the bounded server warm-up slot. */
export function canvasInitialCards(
  config: DashboardConfigV2,
): DashboardCardV2[] {
  const cards = new Map(config.cards.map((card) => [card.id, card]));
  const layout = solveLayout(
    effectiveLayoutItems(config.layout, BASE_LAYOUT_COLUMNS),
    BASE_LAYOUT_COLUMNS,
  );
  const available: DashboardCardV2[] = [];
  for (const placement of [...layout.placements].sort(
    (a, b) => a.y - b.y || a.x - b.x,
  )) {
    if (
      placement.y >= INITIAL_LAYOUT_ROWS ||
      available.length >= MAX_INITIAL_READS
    )
      break;
    const card = cards.get(placement.cardId);
    if (
      !card ||
      card.queries.length !== 1 ||
      card.transforms.length > 0 ||
      (card.legacy?.type === "metric" &&
        card.visualization.mode === "preset" &&
        card.visualization.presetId === "metric" &&
        card.visualization.options.trend !== "off")
    )
      continue;
    const query = card.queries[0]!;
    if (
      query.source.type !== "site" ||
      query.context.range ||
      query.context.comparison === "previous" ||
      query.context.operandFilterDsl
    )
      continue;
    const scalar =
      query.kind === "fixed"
        ? query.shape === "scalar" && isTrafficDefinition(query.definitionId)
        : query.kind === "explore" &&
          query.definition.source === "visit" &&
          query.definition.dimensions.length === 0 &&
          !query.definition.statistics?.length;
    if (scalar) available.push(card);
  }
  return available;
}

/** Stream the same saved CardData envelope as the browser GET. The caller
 * first authorizes dashboard detail on this request; the real private
 * executor still checks every site under the authenticated session. */
export async function startCanvasDashboardReads(
  config: DashboardConfigV2,
  runtime: { readonly request: Request; readonly env: Env },
  input: {
    readonly dashboardId: string;
    readonly dashboardTeamId: string | null;
    readonly session: EdgeSessionClaims;
  },
): Promise<DeferredPrivateReads> {
  const cards = canvasInitialCards(config);
  if (
    cards.length === 0 ||
    import.meta.env.VITE_DEMO_MODE === "1" ||
    runtime.request.signal.aborted
  )
    return {};
  const doc = parseBindingFilter(config.defaults.filterDsl);
  if (!doc) return {};
  const profile = await getDashboardProfile();
  const nowMs = appNow();
  const window = dashboardInitialWindow(
    runtime.request.headers.get("cookie"),
    config.defaults.range.preset,
    nowMs,
    profile?.user.timeZone,
  );
  const filterDsl = formatFilterDsl(doc);
  const selection = {
    timeRange: {
      kind: "absolute" as const,
      from: new Date(window.from).toISOString(),
      to: new Date(window.to).toISOString(),
      timeZone: window.timeZone,
    },
    interval: window.interval,
    filterDsl,
    scopePreference: config.defaults.scopePreference,
    comparison: "off" as const,
  };
  const effectiveConfig: DashboardConfigV2 = {
    ...config,
    // The header Compare button, off on first paint, is the only global
    // comparison switch; a saved default does not turn it on.
    defaults: { ...config.defaults, filterDsl, comparison: { mode: "off" } },
  };
  const scheduler = createCanvasRequestScheduler({ retainSettled: true });
  const reads: DeferredPrivateReads = {};
  for (const card of cards) {
    const request = canvasSavedCardRequest(
      input.dashboardId,
      card.id,
      selection,
    );
    reads[privateReadIdentity(request.path, request.params)] =
      readPrivateCanvasCardData(runtime.request, runtime.env, {
        ...input,
        config: effectiveConfig,
        card,
        timeRange: selection.timeRange,
        interval: selection.interval,
        nowMs,
        scheduler,
      })
        .then((data) => {
          const json = JSON.stringify({ data });
          return new TextEncoder().encode(json).byteLength <=
            MAX_STREAMED_CARD_BYTES
            ? { json }
            : null;
        })
        .catch(() => null);
  }
  return reads;
}
