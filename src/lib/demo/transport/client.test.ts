import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DemoQueryMessage,
  DemoSocketRequest,
  DemoWorkerReply,
  DemoWorkerRequest,
} from "@/lib/demo/transport/protocol";

class FakeWorker {
  static instances: FakeWorker[] = [];
  messages: DemoQueryMessage[] = [];
  restores: unknown[] = [];
  dashboardRestores: (readonly unknown[])[] = [];
  sockets: DemoSocketRequest[] = [];
  onmessage: ((event: MessageEvent<DemoWorkerReply>) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminate = vi.fn();
  constructor() {
    FakeWorker.instances.push(this);
  }
  postMessage(message: DemoWorkerRequest) {
    if ("restoreState" in message) this.restores.push(message.restoreState);
    else if ("restoreDashboardSession" in message)
      this.dashboardRestores.push(message.restoreDashboardSession);
    else if ("socketId" in message) this.sockets.push(message);
    else this.messages.push(message);
  }
  reply(data: DemoWorkerReply) {
    this.onmessage?.({ data } as MessageEvent<DemoWorkerReply>);
  }
}

describe("Demo browser Worker transport", () => {
  beforeEach(() => {
    vi.resetModules();
    FakeWorker.instances = [];
    vi.stubGlobal("Worker", FakeWorker);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("shares one Worker and dispatches queued queries in order", async () => {
    const { fetchDemoBrowserJson } = await import("../transport/client");
    const first = fetchDemoBrowserJson("/one");
    const second = fetchDemoBrowserJson("/two");
    expect(FakeWorker.instances).toHaveLength(1);
    const instance = FakeWorker.instances[0]!;
    expect(instance.messages).toHaveLength(1);
    instance.reply({
      id: instance.messages[0]!.id,
      result: { status: 200, payload: "one" },
    });
    expect(instance.messages).toHaveLength(2);
    instance.reply({
      id: instance.messages[1]!.id,
      result: { status: 200, payload: "two" },
    });
    await expect(first).resolves.toBe("one");
    await expect(second).resolves.toBe("two");
  });

  it("drops an aborted request without terminating the shared Worker", async () => {
    const { fetchDemoBrowserJson } = await import("../transport/client");
    const controller = new AbortController();
    const first = fetchDemoBrowserJson("/one", controller.signal);
    const instance = FakeWorker.instances[0]!;
    const rejection = expect(first).rejects.toMatchObject({
      name: "AbortError",
    });
    controller.abort();
    await rejection;
    instance.reply({
      id: instance.messages[0]!.id,
      result: { status: 200, payload: "stale" },
    });
    const second = fetchDemoBrowserJson("/two");
    instance.reply({
      id: instance.messages[1]!.id,
      result: { status: 200, payload: "fresh" },
    });
    await expect(second).resolves.toBe("fresh");
    expect(instance.terminate).not.toHaveBeenCalled();
  });

  it("drops canceled queued reads without dispatching them and lets socket controls pass", async () => {
    const { fetchDemoBrowserJson, openDemoSocket } =
      await import("../transport/client");
    const first = fetchDemoBrowserJson("/slow");
    const controller = new AbortController();
    const stale = fetchDemoBrowserJson("/stale", controller.signal);
    const next = fetchDemoBrowserJson("/fresh");
    const instance = FakeWorker.instances[0]!;
    const channel = openDemoSocket({ siteId: "demo-site-001" }, vi.fn());
    channel.send("refresh");
    const rejection = expect(stale).rejects.toMatchObject({
      name: "AbortError",
    });
    controller.abort();
    await rejection;
    expect(instance.messages.map((x) => x.url)).toEqual(["/slow"]);
    expect(instance.sockets.map((x) => x.action)).toEqual(["open", "send"]);
    instance.reply({
      id: instance.messages[0]!.id,
      result: { status: 200, payload: "slow" },
    });
    await expect(first).resolves.toBe("slow");
    expect(instance.messages.map((x) => x.url)).toEqual(["/slow", "/fresh"]);
    instance.reply({
      id: instance.messages[1]!.id,
      result: { status: 200, payload: "fresh" },
    });
    await expect(next).resolves.toBe("fresh");
  });

  it("keeps a running canceled query's slot until its reply", async () => {
    const { fetchDemoBrowserJson } = await import("../transport/client");
    const controller = new AbortController();
    const stale = fetchDemoBrowserJson("/slow", controller.signal);
    const next = fetchDemoBrowserJson("/fresh");
    const instance = FakeWorker.instances[0]!;
    const rejection = expect(stale).rejects.toMatchObject({
      name: "AbortError",
    });
    controller.abort();
    await rejection;
    expect(instance.messages).toHaveLength(1);
    instance.reply({
      id: instance.messages[0]!.id,
      result: { status: 200, payload: "stale" },
    });
    expect(instance.messages).toHaveLength(2);
    instance.reply({
      id: instance.messages[1]!.id,
      result: { status: 200, payload: "fresh" },
    });
    await expect(next).resolves.toBe("fresh");
  });

  it("rejects HTTP-equivalent errors without restarting the Worker", async () => {
    const { fetchDemoBrowserJson } = await import("../transport/client");
    const promise = fetchDemoBrowserJson("/one");
    const instance = FakeWorker.instances[0]!;
    const rejection = expect(promise).rejects.toThrow("400");
    instance.reply({
      id: instance.messages[0]!.id,
      result: { status: 400, payload: { ok: false } },
    });
    await rejection;
    expect(instance.terminate).not.toHaveBeenCalled();
  });

  it("rejects outstanding requests on failure and recreates only on the next request", async () => {
    const { fetchDemoBrowserJson } = await import("../transport/client");
    const first = fetchDemoBrowserJson("/one");
    const second = fetchDemoBrowserJson("/two");
    const rejected = Promise.allSettled([first, second]);
    const instance = FakeWorker.instances[0]!;
    instance.onerror?.();
    expect((await rejected).map((result) => result.status)).toEqual([
      "rejected",
      "rejected",
    ]);
    expect(instance.terminate).toHaveBeenCalledOnce();
    const next = fetchDemoBrowserJson("/three");
    const replacement = FakeWorker.instances[1]!;
    replacement.reply({
      id: replacement.messages[0]!.id,
      result: { status: 200, payload: "ok" },
    });
    await expect(next).resolves.toBe("ok");
  });

  it("restores the last acknowledged mutation snapshot after failure without replaying writes", async () => {
    const { fetchDemoBrowserJson } = await import("../transport/client");
    const saved = {
      dashboards: [],
      goals: { items: [], counter: 1 },
      funnels: { items: [], counter: 0 },
      savedFilters: { entries: [], nextFilterId: 1 },
    };
    const write = fetchDemoBrowserJson("/api/private/goals", undefined, {
      method: "POST",
      body: { name: "Goal" },
    });
    const instance = FakeWorker.instances[0]!;
    expect(instance.messages[0]).toMatchObject({
      method: "POST",
      body: { name: "Goal" },
    });
    instance.reply({
      id: instance.messages[0]!.id,
      result: { status: 201, payload: "created" },
      state: saved,
    });
    await expect(write).resolves.toBe("created");
    instance.onerror?.();
    const read = fetchDemoBrowserJson("/api/private/goals");
    const replacement = FakeWorker.instances[1]!;
    expect(replacement.restores).toEqual([saved]);
    expect(replacement.messages).toHaveLength(1);
    expect(replacement.messages[0]?.method).toBeUndefined();
    replacement.reply({
      id: replacement.messages[0]!.id,
      result: { status: 200, payload: "restored" },
    });
    await expect(read).resolves.toBe("restored");
  });

  it("shares the query Worker with realtime and notifies sockets on worker loss", async () => {
    const { fetchDemoBrowserJson, openDemoSocket } =
      await import("../transport/client");
    const notify = vi.fn();
    const query = fetchDemoBrowserJson("/one");
    const channel = openDemoSocket({ siteId: "demo-site-001" }, notify);
    expect(FakeWorker.instances).toHaveLength(1);
    const instance = FakeWorker.instances[0]!;
    const id = instance.sockets[0]!.socketId;
    instance.reply({ socketId: id, event: "open" });
    expect(notify).toHaveBeenCalledWith({ socketId: id, event: "open" });
    channel.send("refresh");
    expect(instance.sockets[1]).toEqual({
      socketId: id,
      action: "send",
      message: "refresh",
    });
    instance.reply({
      id: instance.messages[0]!.id,
      result: { status: 200, payload: "ok" },
    });
    await expect(query).resolves.toBe("ok");
    instance.onerror?.();
    expect(notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ socketId: id, event: "close", code: 1011 }),
    );
    channel.close();
    expect(instance.sockets).toHaveLength(2);
  });

  it("bounds stalled requests by a timeout", async () => {
    vi.useFakeTimers();
    const { fetchDemoBrowserJson } = await import("../transport/client");
    const promise = fetchDemoBrowserJson("/one");
    const rejection = expect(promise).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(30_000);
    await rejection;
    expect(FakeWorker.instances[0]!.terminate).toHaveBeenCalledOnce();
  });
});
