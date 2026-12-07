import { createWorkerRealtimeSocket } from "@/lib/demo/transport/realtime-client";

import {
  createLocalMockRealtimeSocket,
  type MockRealtimeSocketOptions,
  type RealtimeSocketLike,
} from "./socket-runtime";

export type { RealtimeSocketLike } from "./socket-runtime";

export function createMockRealtimeSocket(
  options: MockRealtimeSocketOptions,
): RealtimeSocketLike {
  if (typeof window !== "undefined" && typeof Worker !== "undefined")
    return createWorkerRealtimeSocket(options);
  return createLocalMockRealtimeSocket(options);
}
