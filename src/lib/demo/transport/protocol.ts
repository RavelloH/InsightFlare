import type { MockRealtimeSocketOptions } from "@/lib/demo/realtime/socket-runtime";
import type { DemoMutableState } from "@/lib/demo/runtime/state";
import {
  DASHBOARD_QUERY_PATHS,
  isPublicDashboardQueryPath,
} from "@/lib/edge/analytics/interfaces/dashboard/protocol/router";

export type DemoQueryMessage = {
  readonly id: number;
  readonly url: string;
  readonly method?: DemoMutationMethod;
  readonly body?: unknown;
};
export type DemoQueryReply =
  | {
      readonly id: number;
      readonly state?: DemoMutableState;
      readonly result: { status: number; payload: unknown };
    }
  | { readonly id: number; readonly error: string };

export type DemoMutationMethod = "POST" | "PUT" | "PATCH" | "DELETE";
export type DemoWorkerRequest =
  | DemoQueryMessage
  | { readonly restoreState: DemoMutableState }
  | { readonly restoreDashboardSession: readonly unknown[] }
  | DemoSocketRequest;

// Other management resources remain on the server state domain.
const localReadPaths = new Set<string>([
  ...DASHBOARD_QUERY_PATHS.filter((path) => path !== "team-dashboard"),
  "goals",
  "saved-filters",
  "referrer-summary",
  "page-hash",
  "overview-source-link",
]);

export function isDemoLocalReadPath(path: string): boolean {
  const endpoint = path.replace(/^\/api\/private\//, "");
  return (
    path === "/api/private/" + endpoint &&
    (localReadPaths.has(endpoint) || /^saved-filters\/[^/]+$/.test(endpoint))
  );
}

export function isDemoLocalRead(
  path: string,
  siteId?: string | number,
): boolean {
  return (
    typeof siteId === "string" &&
    siteId.startsWith("demo-site-") &&
    isDemoLocalReadPath(path)
  );
}

export function demoPublicQueryRoute(
  path: string,
): { slug: string; endpoint: string } | null {
  const match = /^\/api\/public\/share\/([^/]+)\/([^/]+)$/.exec(path);
  return match && isPublicDashboardQueryPath(match[2]!)
    ? { slug: match[1]!, endpoint: match[2]! }
    : null;
}

export function isDemoLocalMutationPath(
  path: string,
  method: DemoMutationMethod,
): boolean {
  if (path === "/api/private/explore") return method === "POST";
  if (path === "/api/private/goals" || path === "/api/private/funnels")
    return method === "POST" || method === "PATCH" || method === "DELETE";
  if (path === "/api/private/saved-filters") return method === "POST";
  return (
    /^\/api\/private\/saved-filters\/[^/]+$/.test(path) &&
    (method === "PUT" || method === "DELETE")
  );
}

export type DemoSocketRequest =
  | { socketId: number; action: "open"; options: MockRealtimeSocketOptions }
  | { socketId: number; action: "send"; message: string }
  | { socketId: number; action: "close"; code?: number; reason?: string };
export type DemoSocketReply =
  | { socketId: number; event: "open" | "error" }
  | { socketId: number; event: "message"; data: string }
  | {
      socketId: number;
      event: "close";
      code: number;
      reason: string;
      wasClean: boolean;
    };
export type DemoWorkerReply = DemoQueryReply | DemoSocketReply;
