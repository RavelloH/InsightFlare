import type {
  MockRealtimeSocketOptions,
  RealtimeSocketLike,
} from "@/lib/demo/realtime/socket-runtime";

import { openDemoSocket } from "./client";

export function createWorkerRealtimeSocket(
  options: MockRealtimeSocketOptions,
): RealtimeSocketLike {
  let readyState: WebSocket["readyState"] = 0;
  const socket: RealtimeSocketLike = {
    get readyState() {
      return readyState;
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(message) {
      if (typeof message === "string" && socket.readyState === 1)
        channel?.send(message);
    },
    close(code = 1000, reason = "mock closed") {
      if (socket.readyState === 3) return;
      channel?.close(code, reason);
      finish(code, reason, code === 1000);
    },
  };
  function finish(code: number, reason: string, wasClean: boolean) {
    if (socket.readyState === 3) return;
    readyState = 3;
    socket.onclose?.call(
      socket as WebSocket,
      new CloseEvent("close", { code, reason, wasClean }),
    );
  }
  let channel: ReturnType<typeof openDemoSocket> | undefined;
  try {
    channel = openDemoSocket(options, (event) => {
      if (socket.readyState === 3) return;
      switch (event.event) {
        case "open":
          readyState = 1;
          socket.onopen?.call(socket as WebSocket, new Event("open"));
          break;
        case "message":
          socket.onmessage?.call(
            socket as WebSocket,
            new MessageEvent("message", { data: event.data }),
          );
          break;
        case "error":
          socket.onerror?.call(socket as WebSocket, new Event("error"));
          break;
        case "close":
          finish(event.code, event.reason, event.wasClean);
          break;
      }
    });
  } catch {
    // Match the asynchronous socket API even if Worker construction fails.
    queueMicrotask(() => {
      if (socket.readyState === 3) return;
      socket.onerror?.call(socket as WebSocket, new Event("error"));
      finish(1011, "Demo worker unavailable", false);
    });
  }
  return socket;
}
