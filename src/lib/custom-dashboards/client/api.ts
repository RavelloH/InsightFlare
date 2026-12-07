import { queryOptions } from "@tanstack/react-query";

import type {
  CreateDashboardInput,
  DashboardErrorCode,
  DashboardListResponse,
  DashboardResponse,
  UpdateDashboardInput,
} from "@/lib/custom-dashboards/contract/resource";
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
        return await fetchDemoBrowserJson<T>(path, init.signal);
      if (method === "POST" || method === "PATCH" || method === "DELETE")
        return await fetchDemoBrowserJson<T>(path, undefined, {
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
  if (!response.ok) {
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
    throw new DashboardRequestError(response.status, code, currentRevision);
  }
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
