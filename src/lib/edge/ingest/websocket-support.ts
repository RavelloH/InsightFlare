export const WEBSOCKET_ATTACHMENT_VERSION = 1;
export const REALTIME_LEASE_HEADER = "x-insightflare-realtime-lease-until";
export const REALTIME_LEASE_MAX_MS = 15 * 60_000;

export interface WebSocketAttachment {
  version: typeof WEBSOCKET_ATTACHMENT_VERSION;
  connectedAtMs: number;
  leaseUntilMs: number;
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
