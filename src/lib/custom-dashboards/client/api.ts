import { queryOptions } from "@tanstack/react-query";
import type { z } from "zod";

import {
  acceptsCanvasCardBatchStream,
  CANVAS_CARD_BATCH_STREAM_TYPE,
  type CanvasCardBatchItem,
  type CanvasCardSelection,
  canvasSavedCardBatchRequest,
  canvasSavedCardRequest,
  createCanvasCardBatchStreamDecoder,
  PRIVATE_CANVAS_ADD_VISIT_CARD_VIEW,
  PRIVATE_CANVAS_CONVERSION_VIEW,
  PRIVATE_CANVAS_OBSERVED_PREVIEW_VIEW,
  PRIVATE_CANVAS_SOURCE_SAVE_VIEW,
  PRIVATE_CANVAS_VISIT_PROJECT_PREVIEW_VIEW,
  PRIVATE_CANVAS_VISIT_PROJECT_SAVE_VIEW,
} from "@/lib/custom-dashboards/contract/canvas-http";
import type { DataSource } from "@/lib/custom-dashboards/contract/config";
import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import {
  isDashboardConfigV2,
  migrateDashboardConfigV1,
  PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION,
  type PrivateCanvasPreviewCard,
  type PrivateCanvasVisitProject,
  samePrivateCanvasSource,
} from "@/lib/custom-dashboards/contract/config-v2";
import type {
  CreateDashboardInput,
  DashboardErrorCode,
  DashboardListResponse,
  DashboardResponse,
  UpdateDashboardInput,
} from "@/lib/custom-dashboards/contract/resource";
import {
  type CanvasDashboardDetail,
  type createCanvasDashboardInputSchema,
  type DashboardTransportDetail,
  type privateCanvasAddVisitCardRequestSchema,
  privateCanvasAddVisitCardResponseSchema,
  type PrivateCanvasObservedPreviewRequest,
  privateCanvasObservedPreviewResponseSchema,
  type privateCanvasSourceSaveRequestSchema,
  privateCanvasSourceSaveResponseSchema,
  type PrivateScopedCanvasDashboardResponse,
  privateScopedCanvasDashboardResponseSchema,
  type updateCanvasDashboardInputSchema,
} from "@/lib/custom-dashboards/contract/resource-v2";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";
import { consumeManagementSnapshot } from "@/lib/dashboard/management-data";

const BASE = "/api/private/dashboards";

/** Typed failure so callers can react to revision conflicts or scope errors. */
export class DashboardRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: DashboardErrorCode | "request_failed",
    readonly currentRevision?: number,
  ) {
    super(code);
    this.name = "DashboardRequestError";
  }
}

async function responseError(
  response: Response,
): Promise<DashboardRequestError> {
  let code: DashboardRequestError["code"] = "request_failed";
  let currentRevision: number | undefined;
  try {
    const body = (await response.json()) as {
      error?: { code?: string; currentRevision?: number };
    };
    if (typeof body.error?.code === "string")
      code = body.error.code as DashboardErrorCode;
    if (typeof body.error?.currentRevision === "number")
      currentRevision = body.error.currentRevision;
  } catch {
    // Non-JSON failures keep the generic code.
  }
  return new DashboardRequestError(response.status, code, currentRevision);
}

/** The demo Worker cannot see the page's language, so reads carry it. */
function demoLocalized(path: string): string {
  if (path.includes("view=") || !/^\/zh(-tw)?(\/|$)/.test(location.pathname))
    return path;
  return path + (path.includes("?") ? "&" : "?") + "locale=zh";
}

async function request<T>(
  path: string,
  init: RequestInit & { signal?: AbortSignal } = {},
): Promise<T> {
  if (import.meta.env.VITE_DEMO_MODE === "1" && typeof window !== "undefined") {
    const { fetchDemoBrowserJson, DemoQueryError } =
      await import("@/lib/demo/transport/client");
    const method = init.method ?? "GET";
    try {
      if (method === "GET")
        return await fetchDemoBrowserJson<T>(demoLocalized(path), init.signal);
      if (method === "POST" || method === "PATCH" || method === "DELETE")
        return await fetchDemoBrowserJson<T>(path, init.signal, {
          method,
          body:
            typeof init.body === "string" ? JSON.parse(init.body) : undefined,
        });
      throw new DashboardRequestError(405, "request_failed");
    } catch (error) {
      if (!(error instanceof DemoQueryError)) throw error;
      const body = error.payload as {
        error?: { code?: string; currentRevision?: number };
      } | null;
      throw new DashboardRequestError(
        error.status,
        typeof body?.error?.code === "string"
          ? (body.error.code as DashboardErrorCode)
          : "request_failed",
        typeof body?.error?.currentRevision === "number"
          ? body.error.currentRevision
          : undefined,
      );
    }
  }
  const response = await fetch(path, {
    credentials: "include",
    cache: "no-store",
    ...init,
    headers: init.body
      ? { "content-type": "application/json", ...init.headers }
      : init.headers,
  });
  if (!response.ok) throw await responseError(response);
  return (await response.json()) as T;
}

export function listDashboards(
  teamId: string | null,
  signal?: AbortSignal,
): Promise<DashboardListResponse> {
  const query = teamId ? `?teamId=${encodeURIComponent(teamId)}` : "";
  return request(`${BASE}${query}`, { signal });
}

export function getDashboard(
  id: string,
  signal?: AbortSignal,
): Promise<DashboardResponse> {
  return request(`${BASE}/${encodeURIComponent(id)}`, { signal });
}

export function createDashboard(
  input: CreateDashboardInput,
): Promise<DashboardResponse> {
  return request(BASE, { method: "POST", body: JSON.stringify(input) });
}

export function updateDashboard(
  id: string,
  input: UpdateDashboardInput,
): Promise<DashboardResponse> {
  return request(`${BASE}/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

export function deleteDashboard(id: string): Promise<{ deletedId: string }> {
  return request(`${BASE}/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Query keys are scoped by user so a session switch never reuses data. */
export const dashboardKeys = {
  all: (userId: string) => ["custom-dashboards", userId] as const,
  list: (userId: string, teamId: string | null) =>
    [...dashboardKeys.all(userId), "list", teamId ?? "personal"] as const,
  canvasDetail: (userId: string, id: string) =>
    [...dashboardKeys.all(userId), "canvas-detail", id] as const,
  privateScopedCanvasDetail: (userId: string, teamId: string, id: string) =>
    [
      ...dashboardKeys.all(userId),
      "private-scoped-canvas-detail",
      teamId,
      id,
    ] as const,
  detail: (userId: string, id: string) =>
    [...dashboardKeys.all(userId), "detail", id] as const,
};

export function dashboardListQueryOptions(
  userId: string,
  teamId: string | null,
) {
  return queryOptions({
    queryKey: dashboardKeys.list(userId, teamId),
    queryFn: ({ signal }) => listDashboards(teamId, signal),
    staleTime: 30_000,
  });
}

/** deferred is the SSR snapshot; it seeds the first fetch only once. */
export function dashboardDetailQueryOptions(
  userId: string,
  id: string,
  deferred?: Promise<DashboardResponse | null> | null,
) {
  const queryKey = dashboardKeys.detail(userId, id);
  return queryOptions({
    queryKey,
    // Read the signal only when fetching: touching it earlier lets an
    // unmount cancel the query while it waits for the SSR snapshot, and the
    // remount would then refetch what SSR already sent.
    queryFn: async (context) =>
      (await consumeManagementSnapshot(context.client, queryKey, deferred)) ??
      getDashboard(id, context.signal),
    staleTime: 30_000,
    retry: (count, error) =>
      !(error instanceof DashboardRequestError && error.status < 500) &&
      count < 2,
  });
}

export interface CanvasDashboardResponse {
  readonly dashboard: CanvasDashboardDetail;
}

export type { CanvasCardSelection } from "@/lib/custom-dashboards/contract/canvas-http";

export function normalizeCanvasDetail(
  dashboard: DashboardTransportDetail,
): CanvasDashboardDetail {
  if (isDashboardConfigV2(dashboard.config))
    return {
      ...dashboard,
      config: dashboard.config,
      configVersion: 2,
      storedConfigVersion:
        "storedConfigVersion" in dashboard ? dashboard.storedConfigVersion : 2,
    };
  return {
    ...dashboard,
    config: migrateDashboardConfigV1(dashboard.config),
    configVersion: 2,
    storedConfigVersion: 1,
  };
}

const versionedPath = (id: string) =>
  `${BASE}/${encodeURIComponent(id)}?configVersion=2`;

export async function getCanvasDashboard(
  id: string,
  signal?: AbortSignal,
): Promise<CanvasDashboardResponse> {
  const { dashboard } = await request<{ dashboard: DashboardTransportDetail }>(
    versionedPath(id),
    { signal },
  );
  return { dashboard: normalizeCanvasDetail(dashboard) };
}

export async function createCanvasDashboard(
  input: z.input<typeof createCanvasDashboardInputSchema>,
): Promise<CanvasDashboardResponse> {
  const { dashboard } = await request<{ dashboard: DashboardTransportDetail }>(
    `${BASE}?configVersion=2`,
    { method: "POST", body: JSON.stringify(input) },
  );
  return { dashboard: normalizeCanvasDetail(dashboard) };
}

export async function updateCanvasDashboard(
  id: string,
  input: z.input<typeof updateCanvasDashboardInputSchema>,
): Promise<CanvasDashboardResponse> {
  const { dashboard } = await request<{ dashboard: DashboardTransportDetail }>(
    versionedPath(id),
    { method: "PATCH", body: JSON.stringify(input) },
  );
  return { dashboard: normalizeCanvasDetail(dashboard) };
}

export function canvasDashboardDetailQueryOptions(
  userId: string,
  id: string,
  deferred?: Promise<{ dashboard: DashboardTransportDetail } | null> | null,
) {
  const key = dashboardKeys.canvasDetail(userId, id);
  return queryOptions({
    queryKey: key,
    queryFn: async (context) => {
      const snapshot = await consumeManagementSnapshot(
        context.client,
        key,
        deferred,
      );
      return snapshot
        ? { dashboard: normalizeCanvasDetail(snapshot.dashboard) }
        : getCanvasDashboard(id, context.signal);
    },
    staleTime: 30_000,
    retry: (count, error) =>
      !(error instanceof DashboardRequestError && error.status < 500) &&
      count < 2,
  });
}

export async function readCanvasCard(
  dashboardId: string,
  cardId: string,
  selection: CanvasCardSelection,
  signal?: AbortSignal,
  config?: DashboardConfigV2,
  transport?: PrivateReadTransport,
  deferredFallback?: PrivateReadTransport,
): Promise<CanvasCardRead> {
  const { path, params } = canvasSavedCardRequest(
    dashboardId,
    cardId,
    config ? {} : selection,
  );
  if (transport && !config && import.meta.env.VITE_DEMO_MODE !== "1") {
    const result = await transport<{ data: CanvasCardRead }>(path, params, {
      signal,
      cache: "no-store",
      deferredFallback,
    });
    return result.data;
  }
  const { data } = await request<{ data: CanvasCardRead }>(
    `${path}?${new URLSearchParams(params).toString()}`,
    config
      ? {
          signal,
          method: "POST",
          body: JSON.stringify({ config, ...selection }),
        }
      : { signal },
  );
  return data;
}

type CanvasBatchItem = CanvasCardBatchItem<CanvasCardRead>;

const privateScopedVersion =
  `${PRIVATE_SCOPED_DASHBOARD_STORAGE_VERSION}` as const;

/** Opt-in private reads only. Deliberately bypass the V2 editor's normalizer,
 * persisted query keys and SSR/deferred transport. */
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

export function privateScopedCanvasDashboardDetailQueryOptions(
  userId: string,
  teamId: string,
  id: string,
) {
  return queryOptions({
    queryKey: dashboardKeys.privateScopedCanvasDetail(userId, teamId, id),
    queryFn: async ({ signal }) => {
      const snapshot = await getPrivateScopedCanvasDashboard(id, signal);
      if (
        snapshot.dashboard.teamId !== teamId ||
        snapshot.dashboard.ownerUserId !== userId
      )
        throw new DashboardRequestError(404, "dashboard_not_found");
      return snapshot;
    },
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: "always",
    retry: false,
  });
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

/** Run a private source substitution without sending a new dashboard config
 * or joining the persisted V2/V3 cache or save transports. */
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

/** No draft config or credentials are sent. Verify that the response is for
 * the authorized selection and exact effective report before rendering it. */
export async function previewPrivateCanvasObservedActivity(
  dashboardId: string,
  input: PrivateCanvasObservedPreviewRequest,
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({
    configVersion: privateScopedVersion,
    view: PRIVATE_CANVAS_OBSERVED_PREVIEW_VIEW,
  });
  const response = await request<unknown>(
    `${BASE}/${encodeURIComponent(dashboardId)}?${params}`,
    {
      method: "POST",
      signal,
      body: JSON.stringify(input),
    },
  );
  const parsed = privateCanvasObservedPreviewResponseSchema.safeParse(response);
  if (!parsed.success) throw new DashboardRequestError(502, "request_failed");
  const { source, result } = parsed.data.data;
  if (
    !samePrivateCanvasSource(input.source, source) ||
    result.subjectType !== input.source.type ||
    result.capability.id !== input.capability ||
    Date.parse(result.timeRange.from) !== Date.parse(input.timeRange.from) ||
    Date.parse(result.timeRange.to) !== Date.parse(input.timeRange.to) ||
    result.timeRange.timeZone !== input.timeRange.timeZone
  )
    throw new DashboardRequestError(502, "request_failed");
  return result;
}

/** An explicit owner-only source edit. On success the caller re-reads the
 * authoritative V3 detail instead of retaining a client-side draft. */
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

/** Add only the fixed scoped Visits metric through the private version gate. */
export async function addPrivateCanvasVisitCard(
  dashboardId: string,
  input: z.input<typeof privateCanvasAddVisitCardRequestSchema>,
): Promise<{ cardId: string; revision: number }> {
  const params = new URLSearchParams({
    configVersion: String(privateScopedVersion),
    view: PRIVATE_CANVAS_ADD_VISIT_CARD_VIEW,
  });
  const response = await request<unknown>(
    `${BASE}/${encodeURIComponent(dashboardId)}?${params}`,
    { method: "PATCH", body: JSON.stringify(input) },
  );
  const parsed = privateCanvasAddVisitCardResponseSchema.safeParse(response);
  if (!parsed.success || parsed.data.revision !== input.expectedRevision + 1)
    throw new DashboardRequestError(502, "request_failed");
  return parsed.data;
}

export async function previewPrivateCanvasVisitProject(
  dashboardId: string,
  cardId: string,
  expectedRevision: number,
  project: PrivateCanvasVisitProject | null,
  selection: CanvasCardSelection,
  signal?: AbortSignal,
): Promise<CanvasCardRead> {
  const { path, params } = canvasSavedCardRequest(
    dashboardId,
    cardId,
    {},
    privateScopedVersion,
  );
  params.view = PRIVATE_CANVAS_VISIT_PROJECT_PREVIEW_VIEW;
  const response = await request<{ data?: CanvasCardRead } | null>(
    `${path}?${new URLSearchParams(params)}`,
    {
      method: "POST",
      signal,
      body: JSON.stringify({ ...selection, expectedRevision, project }),
    },
  );
  if (response?.data?.cardId !== cardId)
    throw new DashboardRequestError(502, "request_failed");
  return response.data;
}

export async function savePrivateCanvasVisitProject(
  dashboardId: string,
  cardId: string,
  expectedRevision: number,
  project: PrivateCanvasVisitProject,
): Promise<{ revision: number }> {
  const { path, params } = canvasSavedCardRequest(
    dashboardId,
    cardId,
    {},
    privateScopedVersion,
  );
  params.view = PRIVATE_CANVAS_VISIT_PROJECT_SAVE_VIEW;
  const response = await request<unknown>(
    `${path}?${new URLSearchParams(params)}`,
    { method: "PATCH", body: JSON.stringify({ expectedRevision, project }) },
  );
  const parsed = privateCanvasSourceSaveResponseSchema.safeParse(response);
  if (!parsed.success || parsed.data.revision !== expectedRevision + 1)
    throw new DashboardRequestError(502, "request_failed");
  return parsed.data;
}

export async function previewPrivateCanvasDraft(
  dashboardId: string,
  expectedRevision: number,
  draftCard: PrivateCanvasPreviewCard,
  selection: CanvasCardSelection,
  signal: AbortSignal,
): Promise<CanvasCardRead> {
  const { path, params } = canvasSavedCardRequest(
    dashboardId,
    draftCard.id,
    {},
    privateScopedVersion,
  );
  const response = await request<{ data?: CanvasCardRead } | null>(
    `${path}?${new URLSearchParams(params)}`,
    {
      method: "POST",
      signal,
      body: JSON.stringify({ ...selection, expectedRevision, draftCard }),
    },
  );
  if (response?.data?.cardId !== draftCard.id)
    throw new DashboardRequestError(502, "request_failed");
  return response.data;
}

export async function savePrivateCanvasDraft(
  dashboardId: string,
  expectedRevision: number,
  draftCard: PrivateCanvasPreviewCard,
): Promise<{ revision: number }> {
  const { path, params } = canvasSavedCardRequest(
    dashboardId,
    draftCard.id,
    {},
    privateScopedVersion,
  );
  const response = await request<unknown>(
    `${path}?${new URLSearchParams(params)}`,
    { method: "PATCH", body: JSON.stringify({ expectedRevision, draftCard }) },
  );
  const parsed = privateCanvasSourceSaveResponseSchema.safeParse(response);
  if (!parsed.success || parsed.data.revision !== expectedRevision + 1)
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

/** Reads the NDJSON batch representation, reporting each item as it arrives.
 * A response without a terminal line, or with a malformed line, is a failed
 * request; a terminal error line keeps its status and code. */
async function readCanvasCardBatchStream(
  body: ReadableStream<Uint8Array>,
  onItem: (item: CanvasBatchItem) => void,
): Promise<CanvasBatchItem[]> {
  const reader = body.getReader();
  const text = new TextDecoder();
  const lines = createCanvasCardBatchStreamDecoder<CanvasCardRead>();
  const cards: CanvasBatchItem[] = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      const decoded = chunk.done
        ? [...lines.push(text.decode()), ...lines.end()]
        : lines.push(text.decode(chunk.value, { stream: true }));
      for (const line of decoded) {
        if ("done" in line) {
          if (line.error)
            throw new DashboardRequestError(line.error.status, line.error.code);
          return cards;
        }
        cards.push(line);
        onItem(line);
      }
      if (chunk.done) throw new DashboardRequestError(502, "request_failed");
    }
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new DashboardRequestError(502, "request_failed");
    throw error;
  } finally {
    // Releases the connection once the terminal line (or a failure) is seen.
    void reader.cancel().catch(() => undefined);
  }
}

/** Without `onItem` this is the plain JSON batch. With it, the real server
 * reports each card as soon as it settles, so the caller can render it early;
 * the promise still resolves with the whole wave. The Demo Worker always
 * answers the wave in one reply. */
export async function readCanvasCardBatch(
  dashboardId: string,
  cardIds: readonly [string, ...string[]],
  selection: CanvasCardSelection,
  signal: AbortSignal,
  onItem?: (item: CanvasBatchItem) => void,
): Promise<readonly CanvasBatchItem[]> {
  const path = canvasSavedCardBatchRequest(dashboardId, cardIds, selection);
  if (
    !onItem ||
    (import.meta.env.VITE_DEMO_MODE === "1" && typeof window !== "undefined")
  ) {
    const { cards } = await request<{ cards: CanvasBatchItem[] }>(path, {
      signal,
    });
    return cards;
  }
  const response = await fetch(path, {
    credentials: "include",
    cache: "no-store",
    signal,
    headers: {
      accept: `${CANVAS_CARD_BATCH_STREAM_TYPE}, application/json;q=0.9`,
    },
  });
  if (!response.ok) throw await responseError(response);
  // The media-type test is shared with the server's Accept negotiation.
  if (acceptsCanvasCardBatchStream(response.headers.get("content-type")))
    return readCanvasCardBatchStream(
      response.body ??
        new ReadableStream({ start: (controller) => controller.close() }),
      onItem,
    );
  // A server without the streaming representation answers with plain JSON.
  const { cards } = (await response.json()) as { cards: CanvasBatchItem[] };
  for (const item of cards) onItem(item);
  return cards;
}
