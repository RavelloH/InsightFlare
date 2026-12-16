import type { AnalyticsTimeRangeInputDto } from "@/lib/api-v1/contract/dto/analytics";
import type { DashboardInterval } from "@/lib/dashboard/query-state";

import type { DashboardCardV2 } from "./config-v2";
import type { CanvasReferenceSelection } from "./resource-v2";

export interface CanvasCardSelection {
  readonly timeRange?: AnalyticsTimeRangeInputDto;
  readonly interval?: DashboardInterval;
  readonly filterDsl?: string;
  readonly scopePreference?: "auto" | "event" | "session" | "visitor";
  readonly comparison?: "off" | "previous";
  readonly reference?: CanvasReferenceSelection;
}

/** Keep presentational edits instantaneous while invalidating changes to actual Card Data work. */
export function canvasCardReadIdentity(card: DashboardCardV2): string {
  const visual = card.visualization;
  const preset = visual.mode === "preset" ? visual.presetId : undefined;
  const supplementalHistory =
    preset === "metric" &&
    visual.mode === "preset" &&
    card.legacy?.type === "metric" &&
    visual.options.trend !== "off";
  return JSON.stringify([
    card.queries,
    card.transforms,
    preset === "text",
    supplementalHistory,
    card.legacy?.type === "table",
  ]);
}

export function canvasSavedCardRequest(
  dashboardId: string,
  cardId: string,
  selection: CanvasCardSelection,
) {
  const params: Record<string, string> = {
    configVersion: "2",
    view: "data",
    cardId,
  };
  if (selection.timeRange)
    params.timeRange = JSON.stringify(selection.timeRange);
  if (selection.interval !== undefined) params.interval = selection.interval;
  if (selection.filterDsl !== undefined) params.filterDsl = selection.filterDsl;
  if (selection.scopePreference !== undefined)
    params.scopePreference = selection.scopePreference;
  if (selection.comparison !== undefined)
    params.comparison = selection.comparison;
  if (selection.reference)
    params.reference = JSON.stringify(selection.reference);
  return {
    path: `/api/private/dashboards/${encodeURIComponent(dashboardId)}`,
    params,
  };
}
