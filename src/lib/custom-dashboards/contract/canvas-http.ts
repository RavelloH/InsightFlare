import type { AnalyticsTimeRangeInputDto } from "@/lib/api-v1/contract/dto/analytics";
import type { DashboardInterval } from "@/lib/dashboard/query-state";

import { type DashboardCardV2 } from "./config-v2";
import type { DashboardErrorCode } from "./resource";
import type { CanvasReferenceSelection } from "./resource-v2";

export const CANVAS_CARD_BATCH_LIMIT = 12;
export type CanvasCardBatchItem<T> =
  | { readonly cardId: string; readonly data: T }
  | {
      readonly cardId: string;
      readonly error: {
        readonly status: number;
        readonly code: DashboardErrorCode;
      };
    };

/** Opt-in, progressive representation of the same saved-card batch read:
 * one JSON line per item in completion order, then exactly one terminal line.
 * Plain JSON (`{ cards }`) stays the default for callers that don't ask. */
export const CANVAS_CARD_BATCH_STREAM_TYPE = "application/x-ndjson";

export type CanvasCardBatchStreamEnd = {
  readonly done: true;
  /** Present when the batch failed after the stream had started. */
  readonly error?: {
    readonly status: number;
    readonly code: DashboardErrorCode | "request_failed";
  };
};

export type CanvasCardBatchStreamLine<T> =
  CanvasCardBatchItem<T> | CanvasCardBatchStreamEnd;

export function acceptsCanvasCardBatchStream(accept: string | null): boolean {
  return (
    accept
      ?.split(",")
      .some(
        (part) =>
          part.split(";")[0]!.trim().toLowerCase() ===
          CANVAS_CARD_BATCH_STREAM_TYPE,
      ) ?? false
  );
}

export function encodeCanvasCardBatchStreamLine<T>(
  line: CanvasCardBatchStreamLine<T>,
): string {
  return JSON.stringify(line) + "\n";
}

function parseCanvasCardBatchStreamLine<T>(
  text: string,
): CanvasCardBatchStreamLine<T> {
  const line = JSON.parse(text) as Record<string, unknown> | null;
  if (
    typeof line !== "object" ||
    line === null ||
    Array.isArray(line) ||
    (line.done !== true && typeof line.cardId !== "string")
  )
    throw new SyntaxError("Invalid Canvas card batch stream line");
  return line as unknown as CanvasCardBatchStreamLine<T>;
}

/** Splits decoded text into complete lines; a chunk may end mid-line. */
export function createCanvasCardBatchStreamDecoder<T>() {
  let buffer = "";
  const parse = (lines: readonly string[]) =>
    lines
      .filter((line) => line.trim() !== "")
      .map((line) => parseCanvasCardBatchStreamLine<T>(line));
  return {
    push(chunk: string): CanvasCardBatchStreamLine<T>[] {
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop()!;
      return parse(lines);
    },
    end(): CanvasCardBatchStreamLine<T>[] {
      const rest = buffer;
      buffer = "";
      return parse([rest]);
    },
  };
}

export function parseCanvasCardBatchIds(
  params: URLSearchParams,
): string[] | null {
  const ids = params.getAll("cardId");
  return params.get("configVersion") === "2" &&
    params.getAll("configVersion").length === 1 &&
    params.get("view") === "data-batch" &&
    params.getAll("view").length === 1 &&
    ids.length > 0 &&
    ids.length <= CANVAS_CARD_BATCH_LIMIT &&
    new Set(ids).size === ids.length &&
    ids.every((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id))
    ? ids
    : null;
}

export interface CanvasCardSelection {
  readonly timeRange?: AnalyticsTimeRangeInputDto;
  readonly interval?: DashboardInterval;
  readonly filterDsl?: string;
  readonly scopePreference?: "auto" | "event" | "session" | "visitor";
  readonly comparison?: "off" | "previous";
  readonly reference?: CanvasReferenceSelection;
}

/** Calendar cells represent local dates, independently of the dashboard interval. */
export function calendarDateSources(visual: DashboardCardV2["visualization"]) {
  return visual.mode === "preset" && visual.presetId === "calendar-heatmap"
    ? visual.bindings.date?.map((ref) => ref.datasetId)
    : undefined;
}

/** Keep presentational edits instantaneous while invalidating changes to actual Card Data work. */
export function canvasCardReadIdentity(card: DashboardCardV2): string {
  const visual = card.visualization;
  return JSON.stringify([
    card.queries,
    card.transforms,
    visual.mode === "preset" && visual.presetId === "text",
    calendarDateSources(visual),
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

export function projectSavedCardRequest(
  siteId: string,
  analysisId: string,
  cardId: string,
  selection: CanvasCardSelection,
) {
  const { params } = canvasSavedCardRequest(analysisId, cardId, selection);
  return {
    path: "/api/private/custom-analyses/" + encodeURIComponent(analysisId),
    params: { ...params, siteId },
  };
}

export function canvasSavedCardBatchRequest(
  dashboardId: string,
  cardIds: readonly [string, ...string[]],
  selection: CanvasCardSelection,
) {
  const { path, params } = canvasSavedCardRequest(
    dashboardId,
    cardIds[0],
    selection,
  );
  const search = new URLSearchParams(params);
  search.set("view", "data-batch");
  for (const id of cardIds.slice(1)) search.append("cardId", id);
  return `${path}?${search}`;
}
