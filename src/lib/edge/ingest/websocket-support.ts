import {
  REALTIME_AUTHORIZATION_REVOKED,
  REALTIME_AUTHORIZATION_REVOKED_CLOSE_CODE,
  REALTIME_REFRESH_SNAPSHOT_INTERVAL_MS,
} from "@/lib/realtime/types";

export const WEBSOCKET_ATTACHMENT_VERSION = 2;
export const REALTIME_USER_HEADER = "x-insightflare-realtime-user";
export const REALTIME_LEASE_HEADER = "x-insightflare-realtime-lease-until";
export const REALTIME_LEASE_MAX_MS = 15 * 60_000;

export interface WebSocketAttachment {
  version: typeof WEBSOCKET_ATTACHMENT_VERSION;
  connectedAtMs: number;
  leaseUntilMs: number;
  userId: string;
  /** Present only on compact-protocol connections. */
  lastSnapshotAtMs?: number;
}

// No SQL, alarm or periodic read. Hibernation reconstructs from the serialized
// attachment. Cache only scalar expiry keyed by a weak socket reference.
const socketLeases = new WeakMap<WebSocket, number>();
export function rememberWebSocketLease(socket: WebSocket, until: number): void {
  socketLeases.set(socket, until);
}
export function readWebSocketLease(socket: WebSocket): number {
  const cached = socketLeases.get(socket);
  if (cached !== undefined) return cached;
  let until = 0;
  try {
    const value =
      socket.deserializeAttachment() as Partial<WebSocketAttachment> | null;
    if (
      value?.version === WEBSOCKET_ATTACHMENT_VERSION &&
      isRealtimeUserId(value.userId) &&
      typeof value.leaseUntilMs === "number" &&
      Number.isSafeInteger(value.leaseUntilMs)
    ) {
      until = value.leaseUntilMs;
    }
  } catch {
    /* Missing or unreadable authorization fails closed. */
  }
  rememberWebSocketLease(socket, until);
  return until;
}
/** Hibernatable sockets and the existing lease are the only demand signal.
 * Do not count closing, revoked, expired or malformed connections. */
export function hasAuthorizedRealtimeViewer(
  sockets: Iterable<WebSocket>,
  now: number,
): boolean {
  for (const socket of sockets) {
    if (socket.readyState === 1 && readWebSocketLease(socket) > now)
      return true;
  }
  return false;
}

/** Reserve an explicit refresh before reading SQL; persisted on the existing
 * attachment so hibernation cannot reset the cooldown. Missing fields from
 * old connections fail closed. This is never called by ingestion. */
export function reserveRealtimeSnapshotRefresh(
  socket: WebSocket,
  now: number,
): boolean {
  if (readWebSocketLease(socket) <= now) return false;
  try {
    const attachment =
      socket.deserializeAttachment() as Partial<WebSocketAttachment> | null;
    if (
      attachment?.version !== WEBSOCKET_ATTACHMENT_VERSION ||
      !isRealtimeUserId(attachment.userId) ||
      typeof attachment.lastSnapshotAtMs !== "number" ||
      !Number.isSafeInteger(attachment.lastSnapshotAtMs) ||
      now - attachment.lastSnapshotAtMs < REALTIME_REFRESH_SNAPSHOT_INTERVAL_MS
    )
      return false;
    socket.serializeAttachment({ ...attachment, lastSnapshotAtMs: now });
    return true;
  } catch {
    return false;
  }
}
export function isRealtimeUserId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 120 &&
    value.trim() === value
  );
}

/** Only invoked on a permission write. Persist the invalid lease in the
 * existing attachment before attempting close, so failed closes cannot
 * keep sending on this incarnation or after hibernation. */
export function revokeRealtimeUserSockets(
  state: DurableObjectState,
  userId: string,
): { revoked: number; failed: number } {
  let revoked = 0,
    failed = 0;
  for (const socket of getDurableObjectWebSockets(state)) {
    let attachment: Partial<WebSocketAttachment> | null;
    try {
      attachment =
        socket.deserializeAttachment() as Partial<WebSocketAttachment> | null;
    } catch {
      failed++;
      continue;
    }
    if (
      attachment?.version !== WEBSOCKET_ATTACHMENT_VERSION ||
      attachment.userId !== userId
    )
      continue;
    rememberWebSocketLease(socket, 0);
    try {
      socket.serializeAttachment({ ...attachment, leaseUntilMs: 0 });
    } catch {
      failed++;
    }
    try {
      socket.send(JSON.stringify({ type: REALTIME_AUTHORIZATION_REVOKED }));
    } catch {
      failed++;
    }
    try {
      socket.close(
        REALTIME_AUTHORIZATION_REVOKED_CLOSE_CODE,
        "Authorization changed",
      );
      revoked++;
    } catch {
      failed++;
    }
  }
  return { revoked, failed };
}
export function websocketCloseCode(code: number): number {
  if (
    code === 1000 ||
    (code >= 1001 && code <= 1003) ||
    (code >= 1007 && code <= 1011) ||
    (code >= 3000 && code <= 4999)
  ) {
    return code;
  }
  return 1000;
}

export function getDurableObjectWebSockets(
  state: DurableObjectState,
): WebSocket[] {
  return typeof state.getWebSockets === "function" ? state.getWebSockets() : [];
}
