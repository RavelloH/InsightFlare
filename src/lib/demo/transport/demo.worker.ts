import {
  createLocalMockRealtimeSocket,
  type RealtimeSocketLike,
} from "@/lib/demo/realtime/socket-runtime";
import { executeDemoBrowserQuery } from "@/lib/demo/runtime/browser-query";
import { restoreDemoState, snapshotDemoState } from "@/lib/demo/runtime/state";

import {
  type DemoSocketRequest,
  type DemoWorkerReply,
  type DemoWorkerRequest,
  isDemoDashboardPreviewPost,
} from "./protocol";

const workerScope = globalThis as unknown as {
  onmessage: (event: MessageEvent<DemoWorkerRequest>) => void;
  postMessage: (message: DemoWorkerReply) => void;
};

const sockets = new Map<number, RealtimeSocketLike>();
function handleSocket(data: DemoSocketRequest) {
  const { socketId } = data;
  if (data.action === "open") {
    const socket = createLocalMockRealtimeSocket(data.options);
    sockets.set(socketId, socket);
    socket.onopen = () => workerScope.postMessage({ socketId, event: "open" });
    socket.onmessage = (event) =>
      workerScope.postMessage({
        socketId,
        event: "message",
        data: String(event.data),
      });
    socket.onerror = () =>
      workerScope.postMessage({ socketId, event: "error" });
    socket.onclose = (event) => {
      sockets.delete(socketId);
      workerScope.postMessage({
        socketId,
        event: "close",
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
      });
    };
  } else if (data.action === "send") {
    sockets.get(socketId)?.send?.(data.message);
  } else {
    sockets.get(socketId)?.close(data.code, data.reason);
    sockets.delete(socketId);
  }
}

let queue = Promise.resolve();
workerScope.onmessage = ({ data }) => {
  // Preserve the order of reads and writes, including state restoration.
  queue = queue.then(async () => {
    if ("socketId" in data) {
      try {
        handleSocket(data);
      } catch {
        sockets.get(data.socketId)?.close();
        sockets.delete(data.socketId);
        workerScope.postMessage({
          socketId: data.socketId,
          event: "close",
          code: 1011,
          reason: "Demo realtime failed",
          wasClean: false,
        });
      }
      return;
    }
    if ("restoreState" in data) {
      restoreDemoState(data.restoreState);
      return;
    }
    if ("restoreDashboardSession" in data) {
      try {
        const { restoreDemoDashboardSession } =
          await import("@/lib/custom-dashboards/demo/store");
        restoreDemoDashboardSession(data.restoreDashboardSession);
      } catch {
        // An optional tab resume must never stall subsequent Demo reads.
      }
      return;
    }
    try {
      const { id } = data;
      // Progressive items stay inside this queue slot, ahead of the result.
      const result = data.partial
        ? await executeDemoBrowserQuery(
            data.url,
            data.method,
            data.body,
            (partial) => workerScope.postMessage({ id, partial }),
          )
        : await executeDemoBrowserQuery(data.url, data.method, data.body);
      workerScope.postMessage({
        id: data.id,
        result,
        ...(data.method &&
        !isDemoDashboardPreviewPost(data.url, data.method) &&
        result.status < 400
          ? { state: snapshotDemoState() }
          : {}),
      });
    } catch (error) {
      workerScope.postMessage({
        id: data.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
};
