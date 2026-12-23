import type { z } from "zod";

import { DashboardRequestError } from "@/lib/custom-dashboards/client/api";
import {
  type CanvasCardBatchItem,
  type CanvasCardSelection,
  canvasSavedCardBatchRequest,
  canvasSavedCardRequest,
  PRIVATE_CANVAS_CONVERSION_VIEW,
  PRIVATE_CANVAS_SOURCE_SAVE_VIEW,
} from "@/lib/custom-dashboards/contract/canvas-http";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import { PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION } from "@/lib/custom-dashboards/contract/config-v2";
import {
  type privateCanvasSourceSaveRequestSchema,
  privateCanvasSourceSaveResponseSchema,
  type PrivateScopedCanvasDashboardResponse,
  privateScopedCanvasDashboardResponseSchema,
} from "@/lib/custom-dashboards/contract/resource-v2";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";

/** Calls to the version 3 dashboard routes, which no page uses. */
const BASE = "/api/private/dashboards";
const privateScopedVersion =
  `${PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION}` as const;
type CanvasBatchItem = CanvasCardBatchItem<CanvasCardRead>;

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: "include",
    cache: "no-store",
    ...init,
    headers: init.body
      ? { "content-type": "application/json", ...init.headers }
      : init.headers,
  });
  if (response.ok) return (await response.json()) as T;
  const body = (await response.json()) as {
    error?: { code?: DashboardRequestError["code"]; currentRevision?: number };
  };
  throw new DashboardRequestError(
    response.status,
    body.error?.code ?? "request_failed",
    body.error?.currentRevision,
  );
}

export async function getPrivateScopedCanvasDashboard(
  id: string,
  signal?: AbortSignal,
): Promise<PrivateScopedCanvasDashboardResponse> {
  const response = await request<unknown>(
    `${BASE}/${encodeURIComponent(id)}?configVersion=${privateScopedVersion}`,
    { signal },
  );
  const parsed = privateScopedCanvasDashboardResponseSchema.safeParse(response);
  if (!parsed.success || parsed.data.dashboard.id !== id)
    throw new DashboardRequestError(502, "request_failed");
  return parsed.data;
}

export async function readPrivateScopedCanvasCard(
  dashboardId: string,
  cardId: string,
  selection: CanvasCardSelection,
  signal?: AbortSignal,
): Promise<CanvasCardRead> {
  const { path, params } = canvasSavedCardRequest(
    dashboardId,
    cardId,
    selection,
    privateScopedVersion,
  );
  const response = await request<{ data?: CanvasCardRead } | null>(
    `${path}?${new URLSearchParams(params)}`,
    { signal },
  );
  if (response?.data?.cardId !== cardId)
    throw new DashboardRequestError(502, "request_failed");
  return response.data;
}

export async function previewPrivateCanvasCardSource(
  dashboardId: string,
  cardId: string,
  source: DataSource,
  selection: CanvasCardSelection,
  signal?: AbortSignal,
): Promise<CanvasCardRead> {
  const { path, params } = canvasSavedCardRequest(
    dashboardId,
    cardId,
    {},
    privateScopedVersion,
  );
  params.view = "source-preview";
  const response = await request<{ data?: CanvasCardRead } | null>(
    `${path}?${new URLSearchParams(params)}`,
    { method: "POST", signal, body: JSON.stringify({ ...selection, source }) },
  );
  if (response?.data?.cardId !== cardId)
    throw new DashboardRequestError(502, "request_failed");
  return response.data;
}

export async function savePrivateCanvasCardSource(
  dashboardId: string,
  cardId: string,
  input: z.input<typeof privateCanvasSourceSaveRequestSchema>,
  action: "save" | "convert" = "save",
): Promise<{ revision: number }> {
  const { path, params } = canvasSavedCardRequest(
    dashboardId,
    cardId,
    {},
    privateScopedVersion,
  );
  params.view =
    action === "convert"
      ? PRIVATE_CANVAS_CONVERSION_VIEW
      : PRIVATE_CANVAS_SOURCE_SAVE_VIEW;
  const response = await request<unknown>(
    `${path}?${new URLSearchParams(params)}`,
    { method: "PATCH", body: JSON.stringify(input) },
  );
  const parsed = privateCanvasSourceSaveResponseSchema.safeParse(response);
  if (!parsed.success || parsed.data.revision !== input.expectedRevision + 1)
    throw new DashboardRequestError(502, "request_failed");
  return parsed.data;
}

export async function readPrivateScopedCanvasCardBatch(
  dashboardId: string,
  cardIds: readonly [string, ...string[]],
  selection: CanvasCardSelection,
  signal?: AbortSignal,
): Promise<readonly CanvasBatchItem[]> {
  const path = canvasSavedCardBatchRequest(
    dashboardId,
    cardIds,
    selection,
    privateScopedVersion,
  );
  const response = await request<{ cards?: CanvasBatchItem[] } | null>(path, {
    signal,
    headers: { accept: "application/json" },
  });
  const cards = response?.cards;
  if (
    !Array.isArray(cards) ||
    cards.length !== cardIds.length ||
    cards.some((item, index) => {
      const id = cardIds[index];
      return (
        item?.cardId !== id ||
        ("data" in item ? item.data?.cardId !== id : !item.error?.code)
      );
    })
  )
    throw new DashboardRequestError(502, "request_failed");
  return cards;
}
