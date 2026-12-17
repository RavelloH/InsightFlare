import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DemoWorkerReply, DemoWorkerRequest } from "./protocol";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  snapshot: vi.fn(),
  restore: vi.fn(),
  socket: vi.fn(),
}));
vi.mock("@/lib/demo/runtime/browser-query", () => ({
  executeDemoBrowserQuery: mocks.query,
}));
vi.mock("@/lib/demo/runtime/state", () => ({
  snapshotDemoState: mocks.snapshot,
  restoreDemoState: mocks.restore,
}));
vi.mock("@/lib/demo/realtime/socket-runtime", () => ({
  createLocalMockRealtimeSocket: mocks.socket,
}));

const checkpoint = {
  dashboards: [],
  goals: { items: [], counter: 1 },
  funnels: { items: [], counter: 1 },
  savedFilters: { entries: [], nextFilterId: 1 },
};
const post = vi.fn<(message: DemoWorkerReply) => void>();

function dispatch(data: DemoWorkerRequest) {
  const scope = globalThis as unknown as {
    onmessage: (event: MessageEvent<DemoWorkerRequest>) => void;
  };
  scope.onmessage({ data } as MessageEvent<DemoWorkerRequest>);
}

async function fence(id = 999) {
  dispatch({ id, url: "/fence" });
  await vi.waitFor(() =>
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ id })),
  );
}

describe("shared Demo worker message boundary", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.stubGlobal("onmessage", null);
    vi.stubGlobal("postMessage", post);
    mocks.query.mockResolvedValue({ status: 200, payload: { ok: true } });
    mocks.snapshot.mockReturnValue(checkpoint);
    await import("./demo.worker");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("serializes restoration, writes, failed writes, and subsequent reads", async () => {
    let release!: (value: unknown) => void;
    mocks.query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    mocks.query.mockResolvedValueOnce({
      status: 409,
      payload: { error: "conflict" },
    });
    dispatch({ restoreState: checkpoint });
    dispatch({ id: 1, url: "/goals", method: "POST", body: { name: "new" } });
    dispatch({
      id: 2,
      url: "/goals",
      method: "PATCH",
      body: { name: "stale" },
    });
    dispatch({ id: 3, url: "/goals" });
    await vi.waitFor(() => expect(mocks.query).toHaveBeenCalledTimes(1));
    expect(mocks.restore).toHaveBeenCalledWith(checkpoint);
    expect(mocks.restore.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.query.mock.invocationCallOrder[0]!,
    );
    release({ status: 201, payload: { ok: true } });
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(post.mock.calls.map(([message]) => message)).toEqual([
      {
        id: 1,
        result: { status: 201, payload: { ok: true } },
        state: checkpoint,
      },
      { id: 2, result: { status: 409, payload: { error: "conflict" } } },
      { id: 3, result: { status: 200, payload: { ok: true } } },
    ]);
    expect(mocks.snapshot).toHaveBeenCalledOnce();
  });

  it("publishes successful draft analytics without a checkpoint, while durable dashboard POST still checkpoints", async () => {
    const preview =
      "/api/private/dashboards/example?configVersion=2&view=data&cardId=card";
    const create = "/api/private/dashboards?configVersion=2";
    mocks.query.mockResolvedValueOnce({
      status: 200,
      payload: { data: "preview" },
    });
    mocks.query.mockResolvedValueOnce({
      status: 201,
      payload: { dashboard: "created" },
    });
    dispatch({ id: 1, url: preview, method: "POST", body: { config: {} } });
    dispatch({ id: 2, url: create, method: "POST", body: { config: {} } });
    await fence();
    expect(mocks.snapshot).toHaveBeenCalledOnce();
    expect(mocks.query).toHaveBeenNthCalledWith(1, preview, "POST", {
      config: {},
    });
    expect(post).toHaveBeenNthCalledWith(1, {
      id: 1,
      result: { status: 200, payload: { data: "preview" } },
    });
    expect(post).toHaveBeenNthCalledWith(2, {
      id: 2,
      result: { status: 201, payload: { dashboard: "created" } },
      state: checkpoint,
    });
  });

  it("posts progressive items inside the request's queue slot only when asked", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.query.mockImplementationOnce(
      async (
        _url: string,
        _method: unknown,
        _body: unknown,
        onPartial: (partial: unknown) => void,
      ) => {
        onPartial({ cardId: "fast" });
        await gate;
        onPartial({ cardId: "slow" });
        return { status: 200, payload: { cards: ["fast", "slow"] } };
      },
    );
    const batch =
      "/api/private/dashboards/example?configVersion=2&view=data-batch&cardId=fast&cardId=slow";
    dispatch({ id: 1, url: batch, partial: true });
    dispatch({ id: 2, url: "/plain" });
    await vi.waitFor(() =>
      expect(post).toHaveBeenCalledWith({ id: 1, partial: { cardId: "fast" } }),
    );
    // The serial queue holds later work until the batch's final reply.
    expect(mocks.query).toHaveBeenCalledOnce();
    release();
    await fence();
    expect(mocks.query).toHaveBeenNthCalledWith(
      1,
      batch,
      undefined,
      undefined,
      expect.any(Function),
    );
    expect(mocks.query).toHaveBeenNthCalledWith(
      2,
      "/plain",
      undefined,
      undefined,
    );
    expect(post.mock.calls.map(([message]) => message).slice(0, 4)).toEqual([
      { id: 1, partial: { cardId: "fast" } },
      { id: 1, partial: { cardId: "slow" } },
      {
        id: 1,
        result: { status: 200, payload: { cards: ["fast", "slow"] } },
      },
      { id: 2, result: { status: 200, payload: { ok: true } } },
    ]);
  });

  it("reports query failures without poisoning later work", async () => {
    mocks.query
      .mockRejectedValueOnce(new Error("query failed"))
      .mockRejectedValueOnce("non-error");
    dispatch({ id: 1, url: "/bad" });
    dispatch({ id: 2, url: "/bad" });
    await fence();
    expect(post).toHaveBeenCalledWith({ id: 1, error: "query failed" });
    expect(post).toHaveBeenCalledWith({ id: 2, error: "non-error" });
    expect(post).toHaveBeenCalledWith({
      id: 999,
      result: { status: 200, payload: { ok: true } },
    });
  });

  it("opens, forwards and closes a realtime socket independently of query replies", async () => {
    const socket = {
      onopen: null as (() => void) | null,
      onmessage: null as ((event: { data: string }) => void) | null,
      onerror: null as (() => void) | null,
      onclose: null as
        | ((event: { code: number; reason: string; wasClean: boolean }) => void)
        | null,
      send: vi.fn(),
      close: vi.fn(),
    };
    socket.close.mockImplementation((code = 1000, reason = "closed") =>
      socket.onclose?.({ code, reason, wasClean: true }),
    );
    mocks.socket.mockReturnValue(socket);
    dispatch({
      socketId: 10,
      action: "open",
      options: { siteId: "demo-site-001" },
    });
    await fence();
    expect(mocks.socket).toHaveBeenCalledWith({ siteId: "demo-site-001" });
    socket.onopen?.();
    socket.onmessage?.({ data: "snapshot" });
    socket.onerror?.();
    dispatch({ socketId: 10, action: "send", message: "refresh" });
    dispatch({ socketId: 10, action: "close", code: 1000, reason: "switch" });
    dispatch({ socketId: 10, action: "send", message: "ignored" });
    await fence(998);
    expect(socket.send).toHaveBeenCalledExactlyOnceWith("refresh");
    expect(socket.close).toHaveBeenCalledExactlyOnceWith(1000, "switch");
    expect(post).toHaveBeenCalledWith({ socketId: 10, event: "open" });
    expect(post).toHaveBeenCalledWith({
      socketId: 10,
      event: "message",
      data: "snapshot",
    });
    expect(post).toHaveBeenCalledWith({ socketId: 10, event: "error" });
    expect(post).toHaveBeenCalledWith({
      socketId: 10,
      event: "close",
      code: 1000,
      reason: "switch",
      wasClean: true,
    });
  });

  it("reports a realtime setup failure and continues accepting analytics", async () => {
    mocks.socket.mockImplementationOnce(() => {
      throw new Error("setup failed");
    });
    dispatch({
      socketId: 11,
      action: "open",
      options: { siteId: "demo-site-001" },
    });
    await fence();
    expect(post).toHaveBeenCalledWith({
      socketId: 11,
      event: "close",
      code: 1011,
      reason: "Demo realtime failed",
      wasClean: false,
    });
  });
});
