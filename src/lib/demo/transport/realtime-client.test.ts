import { afterEach, describe, expect, it, vi } from "vitest";

import type { DemoSocketReply } from "./protocol";
import { createWorkerRealtimeSocket } from "./realtime-client";

const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("./client", () => ({ openDemoSocket: open }));

describe("Demo realtime socket proxy", () => {
  afterEach(() => vi.resetAllMocks());
  it("forwards only open string messages and mirrors remote lifecycle events", () => {
    const send = vi.fn(),
      close = vi.fn();
    let notify!: (event: DemoSocketReply) => void;
    open.mockImplementation((_options, callback) => {
      notify = callback;
      return { send, close };
    });
    const socket = createWorkerRealtimeSocket({ siteId: "demo-site-001" });
    const opened = vi.fn(),
      received = vi.fn(),
      failed = vi.fn(),
      closed = vi.fn();
    socket.onopen = opened;
    socket.onmessage = received;
    socket.onerror = failed;
    socket.onclose = closed;
    socket.send?.("before");
    expect(send).not.toHaveBeenCalled();
    notify({ socketId: 1, event: "open" });
    expect(socket.readyState).toBe(1);
    expect(opened).toHaveBeenCalledOnce();
    socket.send?.(new Uint8Array([1]));
    socket.send?.("refresh");
    expect(send).toHaveBeenCalledExactlyOnceWith("refresh");
    notify({ socketId: 1, event: "message", data: "snapshot" });
    expect(received.mock.calls[0]?.[0].data).toBe("snapshot");
    notify({ socketId: 1, event: "error" });
    expect(failed).toHaveBeenCalledOnce();
    notify({
      socketId: 1,
      event: "close",
      code: 1011,
      reason: "lost",
      wasClean: false,
    });
    expect(socket.readyState).toBe(3);
    expect(closed.mock.calls[0]?.[0]).toMatchObject({
      code: 1011,
      reason: "lost",
      wasClean: false,
    });
    notify({ socketId: 1, event: "open" });
    socket.close();
    expect(opened).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });
  it("closes a local channel once", () => {
    const close = vi.fn();
    open.mockReturnValue({ send: vi.fn(), close });
    const socket = createWorkerRealtimeSocket({ siteId: "demo-site-001" });
    const closed = vi.fn();
    socket.onclose = closed;
    socket.close();
    socket.close();
    expect(close).toHaveBeenCalledExactlyOnceWith(1000, "mock closed");
    expect(closed.mock.calls[0]?.[0]).toMatchObject({
      code: 1000,
      wasClean: true,
    });
  });
  it("reports worker creation failures asynchronously", async () => {
    open.mockImplementation(() => {
      throw Error("unavailable");
    });
    const socket = createWorkerRealtimeSocket({ siteId: "demo-site-001" });
    const failed = vi.fn(),
      closed = vi.fn();
    socket.onerror = failed;
    socket.onclose = closed;
    expect(socket.readyState).toBe(0);
    await Promise.resolve();
    expect(failed).toHaveBeenCalledOnce();
    expect(closed.mock.calls[0]?.[0]).toMatchObject({
      code: 1011,
      wasClean: false,
    });
    expect(socket.readyState).toBe(3);
  });
});
