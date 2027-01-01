/** Until when a socket may be used, set by the Worker that checked the session. */
export const AGENT_SOCKET_LEASE_HEADER = "x-insightflare-agent-lease-until";
export const AGENT_SOCKET_LEASE_MS = 15 * 60_000;
