import type { DemoMutableState } from "@/lib/demo/runtime/state";

import {
  loadDemoDashboardSession,
  rememberDemoDashboardSession,
} from "./dashboard-session";
import {
  type DemoMutationMethod,
  type DemoQueryMessage,
  type DemoSocketReply,
  type DemoSocketRequest,
  type DemoWorkerReply,
  isDemoDashboardPreviewPost,
} from "./protocol";

/** Preserve status and payload for resource clients with typed error contracts. */
export class DemoQueryError extends Error {
  constructor(
    readonly status: number,
    readonly payload: unknown,
  ) {
    super(`Request failed (${status}): ${JSON.stringify(payload)}`);
    this.name = "DemoQueryError";
  }
}

type Pending = {
  resolve: (payload: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
  message: DemoQueryMessage;
  aborted: boolean;
  onPartial?: (partial: unknown) => void;
};
const pending = new Map<number, Pending>();
const sockets = new Map<number, (event: DemoSocketReply) => void>();
const timeoutMs = 30_000;
let worker: Worker | undefined;
let nextId = 0;
let activeId: number | undefined;
let activeTimer: ReturnType<typeof setTimeout> | undefined;
let confirmedState: DemoMutableState | undefined;

function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function finish(id: number): Pending | undefined {
  const request = pending.get(id);
  if (request) {
    pending.delete(id);
    request.cleanup();
  }
  return request;
}

function clearActive(): void {
  if (activeTimer !== undefined) clearTimeout(activeTimer);
  activeTimer = undefined;
  activeId = undefined;
}

// Keep queued reads in the caller, not in the Worker message queue. A
// canceled read can be removed before dispatch, and socket controls do
// not have to wait behind an entire burst of historical queries.
function dispatchNext(instance: Worker): void {
  if (worker !== instance || activeId !== undefined) return;
  const entry = pending.entries().next();
  if (entry.done) return;
  const [id, request] = entry.value;
  activeId = id;
  activeTimer = setTimeout(
    () => reset(instance, new Error("Demo analytics worker timed out")),
    timeoutMs,
  );
  try {
    instance.postMessage(request.message);
  } catch (error) {
    clearActive();
    finish(id)?.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
    dispatchNext(instance);
  }
}

function reset(instance: Worker, error: Error): void {
  if (worker !== instance) return;
  worker = undefined;
  clearActive();
  instance.terminate();
  for (const id of pending.keys()) finish(id)?.reject(error);
  const openSockets = [...sockets.entries()];
  sockets.clear();
  for (const [socketId, notify] of openSockets) {
    notify({
      socketId,
      event: "close",
      code: 1011,
      reason: error.message,
      wasClean: false,
    });
  }
}

function getWorker(): Worker {
  if (worker) return worker;
  if (typeof Worker === "undefined") {
    throw new Error("Demo analytics requires Web Worker support");
  }
  const instance = new Worker(new URL("./demo.worker.ts", import.meta.url), {
    type: "module",
  });
  worker = instance;
  instance.onmessage = ({ data }: MessageEvent<DemoWorkerReply>) => {
    if (worker !== instance) return;
    if ("socketId" in data) {
      const notify = sockets.get(data.socketId);
      if (data.event === "close") sockets.delete(data.socketId);
      notify?.(data);
      return;
    }
    if (data.id !== activeId) return;
    if ("partial" in data) {
      // Progress only: the slot and watchdog stay until the final reply.
      // The active request stays pending (even if aborted) until that reply.
      const request = pending.get(data.id)!;
      if (!request.aborted) request.onPartial?.(data.partial);
      return;
    }
    if ("state" in data && data.state) confirmedState = data.state;
    clearActive();
    const request = finish(data.id);
    if (request && "result" in data)
      rememberDemoDashboardSession(request.message, data.result, data.state);
    if (request && !request.aborted) {
      if ("error" in data) request.reject(new Error(data.error));
      else {
        const { status, payload } = data.result;
        if (status >= 400) request.reject(new DemoQueryError(status, payload));
        else request.resolve(payload);
      }
    }
    dispatchNext(instance);
  };
  instance.onerror = () =>
    reset(instance, new Error("Demo analytics worker failed"));
  instance.onmessageerror = () =>
    reset(
      instance,
      new Error("Demo analytics worker message could not be read"),
    );
  if (confirmedState) instance.postMessage({ restoreState: confirmedState });
  else {
    const overlay = loadDemoDashboardSession();
    if (overlay.length)
      instance.postMessage({ restoreDashboardSession: overlay });
  }
  return instance;
}

/** Reuses one dedicated Worker per tab. Cancellation discards the result;
 * queued reads are dropped before dispatch; a running synchronous calculation
 * cannot be interrupted without losing the shared realtime runtime.
 * `onPartial` receives this request's progressive Worker items, if any, in
 * order and before the promise settles; never after cancellation. */
export async function fetchDemoBrowserJson<T>(
  url: string,
  signal?: AbortSignal,
  mutation?: { method: DemoMutationMethod; body?: unknown },
  onPartial?: (partial: unknown) => void,
): Promise<T> {
  if (signal?.aborted) throw abortError();
  if (mutation && signal && !isDemoDashboardPreviewPost(url, mutation.method))
    throw new Error("Demo mutations cannot be canceled");
  const instance = getWorker();
  const id = ++nextId;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const request = pending.get(id);
      if (!request) return;
      if (activeId === id) {
        // Keep the in-flight slot and watchdog until the worker replies.
        // Otherwise a stale reply could dispatch two calculations at once.
        request.aborted = true;
        request.cleanup();
        request.reject(abortError());
      } else {
        finish(id)?.reject(abortError());
      }
    };
    pending.set(id, {
      resolve: (payload) => resolve(payload as T),
      reject,
      message: {
        id,
        url,
        ...mutation,
        ...(onPartial && { partial: true as const }),
      },
      aborted: false,
      onPartial,
      cleanup: () => signal?.removeEventListener("abort", onAbort),
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    dispatchNext(instance);
  });
}

export function openDemoSocket(
  options: Extract<DemoSocketRequest, { action: "open" }>["options"],
  notify: (event: DemoSocketReply) => void,
) {
  const instance = getWorker();
  const socketId = ++nextId;
  sockets.set(socketId, notify);
  try {
    instance.postMessage({
      socketId,
      action: "open",
      options,
    } satisfies DemoSocketRequest);
  } catch (error) {
    sockets.delete(socketId);
    throw error;
  }
  return {
    send(message: string) {
      if (worker === instance && sockets.has(socketId))
        instance.postMessage({
          socketId,
          action: "send",
          message,
        } satisfies DemoSocketRequest);
    },
    close(code?: number, reason?: string) {
      if (!sockets.delete(socketId) || worker !== instance) return;
      instance.postMessage({
        socketId,
        action: "close",
        code,
        reason,
      } satisfies DemoSocketRequest);
    },
  };
}
