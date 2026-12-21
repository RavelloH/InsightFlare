import type { AnalyticsTimeRangeInputDto } from "@/lib/api-v1/contract/dto/analytics";
import type { DashboardInterval } from "@/lib/dashboard/query-state";

import {
  PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
  type PrivateCanvasPreviewCard,
} from "./config-v2";
import type { DashboardErrorCode, DashboardSummary } from "./resource";
import type { CanvasReferenceSelection } from "./resource-v2";

const scopedVersion = String(PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION);

/** Only the explicitly versioned team route may opt into the private reader. */
export function requestsPrivateScopedCanvas(search: string | URLSearchParams) {
  const params =
    typeof search === "string" ? new URLSearchParams(search) : search;
  return (
    params.getAll("configVersion").length === 1 &&
    params.get("configVersion") === scopedVersion
  );
}

export function canvasDashboardNavigationHref(
  href: string,
  dashboard: Pick<DashboardSummary, "privateScopedConfigVersion">,
): string {
  if (
    dashboard.privateScopedConfigVersion !==
    PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION
  )
    return href;
  const base = "https://dashboard.invalid";
  const path = new URL(href, base);
  if (path.origin !== base) return href;
  path.searchParams.set("configVersion", scopedVersion);
  return path.pathname + path.search + path.hash;
}

export const PRIVATE_CANVAS_SOURCE_SAVE_VIEW = "source";
export const PRIVATE_CANVAS_ADD_VISIT_CARD_VIEW = "add-visit-card";
export const PRIVATE_CANVAS_VISIT_PROJECT_PREVIEW_VIEW =
  "visit-project-preview";
export const PRIVATE_CANVAS_VISIT_PROJECT_SAVE_VIEW = "visit-project";
export const PRIVATE_CANVAS_CONVERSION_VIEW = "convert-source";

export const CANVAS_CARD_BATCH_LIMIT = 12;
type CanvasReadVersion =
  "2" | `${typeof PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION}`;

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
  expectedVersion: CanvasReadVersion = "2",
): string[] | null {
  const ids = params.getAll("cardId");
  return params.get("configVersion") === expectedVersion &&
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

export const PRIVATE_CANVAS_OBSERVED_PREVIEW_VIEW =
  "entity-observation-preview";

export interface CanvasCardSelection {
  readonly timeRange?: AnalyticsTimeRangeInputDto;
  readonly interval?: DashboardInterval;
  readonly filterDsl?: string;
  readonly scopePreference?: "auto" | "event" | "session" | "visitor";
  readonly comparison?: "off" | "previous";
  readonly reference?: CanvasReferenceSelection;
}

/** Keep presentational edits instantaneous while invalidating changes to actual Card Data work. */
export function canvasCardReadIdentity(card: PrivateCanvasPreviewCard): string {
  const visual = card.visualization;
  const preset = visual.mode === "preset" ? visual.presetId : undefined;
  return JSON.stringify([card.queries, card.transforms, preset === "text"]);
}

export function canvasSavedCardRequest(
  dashboardId: string,
  cardId: string,
  selection: CanvasCardSelection,
  configVersion: CanvasReadVersion = "2",
) {
  const params: Record<string, string> = {
    configVersion,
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

export function canvasSavedCardBatchRequest(
  dashboardId: string,
  cardIds: readonly [string, ...string[]],
  selection: CanvasCardSelection,
  configVersion: CanvasReadVersion = "2",
) {
  const { path, params } = canvasSavedCardRequest(
    dashboardId,
    cardIds[0],
    selection,
    configVersion,
  );
  const search = new URLSearchParams(params);
  search.set("view", "data-batch");
  for (const id of cardIds.slice(1)) search.append("cardId", id);
  return `${path}?${search}`;
}
