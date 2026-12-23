import type { DashboardTransportDetail } from "@/lib/custom-dashboards/contract/resource-v2";
import type { DemoMutableState } from "@/lib/demo/runtime/state";

import type { DemoQueryMessage } from "./protocol";

export const DEMO_DASHBOARD_SESSION_KEY =
  "insightflare.demo.dashboard-resume.v1";
const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_DEMO_SESSION_DASHBOARDS = 16;
const version = 1;
const dashboardId = /^[A-Za-z0-9_-]{1,64}$/;
const dashboardPath =
  /^\/api\/private\/dashboards(?:\/([A-Za-z0-9_-]{1,64}))?$/;

type DashboardResumeDetail = Pick<
  DashboardTransportDetail,
  | "teamId"
  | "name"
  | "description"
  | "icon"
  | "visibility"
  | "config"
  | "revision"
  | "createdAt"
  | "updatedAt"
>;

type Entry =
  | { kind: "deleted"; id: string }
  | {
      kind: "saved";
      id: string;
      created: boolean;
      detail: DashboardResumeDetail;
    };

export function sessionRecord(input: unknown): Record<string, unknown> | null {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;
}

export function sessionDashboardId(input: unknown): input is string {
  return typeof input === "string" && dashboardId.test(input);
}

function storageValue(storage: Storage): unknown[] {
  const raw = storage.getItem(DEMO_DASHBOARD_SESSION_KEY);
  if (
    !raw ||
    raw.length > MAX_BYTES ||
    new TextEncoder().encode(raw).length > MAX_BYTES
  )
    return [];
  const envelope = sessionRecord(JSON.parse(raw));
  const entries = envelope?.version === version ? envelope.entries : null;
  return Array.isArray(entries) && entries.length <= MAX_DEMO_SESSION_DASHBOARDS
    ? entries
    : [];
}

/** Only a new document needs this. Same-document Worker failure restores the
 * existing full in-memory checkpoint, never a narrower session overlay. */
export function loadDemoDashboardSession(): unknown[] {
  try {
    return typeof window === "undefined"
      ? []
      : storageValue(window.sessionStorage);
  } catch {
    return [];
  }
}

export function rememberDemoDashboardSession(
  request: DemoQueryMessage,
  response: { status: number; payload: unknown },
  state?: DemoMutableState,
): void {
  if (!request.method || typeof window === "undefined") return;
  let storage: Storage | undefined;
  try {
    const url = new URL(request.url, "https://demo.invalid");
    const path = dashboardPath.exec(url.pathname);
    if (
      !path ||
      url.origin !== "https://demo.invalid" ||
      url.searchParams.has("view")
    )
      return;
    const result = sessionRecord(response.payload);
    const found = sessionRecord(result?.dashboard);
    let next: Entry;
    if (
      request.method === "DELETE" &&
      response.status === 200 &&
      path[1] &&
      result?.deletedId === path[1]
    ) {
      next = { kind: "deleted", id: path[1] };
    } else {
      const created =
        request.method === "POST" && response.status === 201 && !path[1];
      const saved =
        request.method === "PATCH" &&
        response.status === 200 &&
        path[1] &&
        found?.id === path[1];
      const savedId = found?.id;
      if ((!created && !saved) || !sessionDashboardId(savedId)) return;
      const authoritative = state?.dashboards.find(({ id }) => id === savedId);
      if (!authoritative) return;
      const {
        id,
        teamId,
        name,
        description,
        icon,
        visibility,
        config,
        revision,
        createdAt,
        updatedAt,
      } = authoritative;
      next = {
        kind: "saved",
        id,
        created,
        detail: {
          teamId,
          name,
          description,
          icon,
          visibility,
          config,
          revision,
          createdAt,
          updatedAt,
        },
      };
    }
    storage = window.sessionStorage;
    const existing = loadDemoDashboardSession().map(sessionRecord);
    if (
      next.kind === "saved" &&
      existing.some(
        (entry) =>
          entry?.id === next.id &&
          entry.kind === "saved" &&
          entry.created === true,
      )
    ) {
      next.created = true;
    }
    const entries = existing.filter(
      (entry) => sessionDashboardId(entry?.id) && entry?.id !== next.id,
    );
    const raw = JSON.stringify({ version, entries: [...entries, next] });
    if (
      entries.length + 1 > MAX_DEMO_SESSION_DASHBOARDS ||
      raw.length > MAX_BYTES ||
      new TextEncoder().encode(raw).length > MAX_BYTES
    ) {
      // Do not leave an earlier version of a confirmed edit/delete to replay.
      storage.removeItem(DEMO_DASHBOARD_SESSION_KEY);
      return;
    }
    storage.setItem(DEMO_DASHBOARD_SESSION_KEY, raw);
  } catch {
    // Private storage restrictions/quota do not roll back an in-memory save.
    // Clear a stale overlay if storage still allows removal.
    try {
      storage?.removeItem(DEMO_DASHBOARD_SESSION_KEY);
    } catch {
      /* optional storage */
    }
  }
}
