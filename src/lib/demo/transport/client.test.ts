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

  it("drops a cancelled queued dashboard draft preview before Worker dispatch", async () => {
    const { fetchDemoBrowserJson } = await import("../transport/client");
    const preview =
      "/api/private/dashboards/example?configVersion=2&view=data&cardId=card";
    const previous = fetchDemoBrowserJson("/already-running");
    const controller = new AbortController();
    const draft = fetchDemoBrowserJson(preview, controller.signal, {
      method: "POST",
      body: { config: {} },
    });
    const rejection = expect(draft).rejects.toMatchObject({
      name: "AbortError",
    });
    controller.abort();
    await rejection;
    const instance = FakeWorker.instances[0]!;
    const following = fetchDemoBrowserJson("/following");
    expect(instance.messages.map((m) => m.url)).toEqual(["/already-running"]);
    instance.reply({
      id: instance.messages[0]!.id,
      result: { status: 200, payload: "previous" },
    });
    await expect(previous).resolves.toBe("previous");
    expect(instance.messages.map((m) => m.url)).toEqual([
      "/already-running",
      "/following",
    ]);
    instance.reply({
      id: instance.messages[1]!.id,
      result: { status: 200, payload: "following" },
    });
    await expect(following).resolves.toBe("following");
  });

  it("discards a cancelled running draft preview result without interrupting later reads", async () => {
    const { fetchDemoBrowserJson } = await import("../transport/client");
    const preview =
      "/api/private/dashboards/example?configVersion=2&view=data&cardId=card";
    const controller = new AbortController();
    const draft = fetchDemoBrowserJson(preview, controller.signal, {
      method: "POST",
      body: { config: {}, filterDsl: 'event.source eq "client"' },
    });
    const instance = FakeWorker.instances[0]!;
    expect(instance.messages[0]).toMatchObject({
      url: preview,
      method: "POST",
      body: { config: {}, filterDsl: 'event.source eq "client"' },
    });
    const later = fetchDemoBrowserJson("/next");
    const rejection = expect(draft).rejects.toMatchObject({
      name: "AbortError",
    });
    controller.abort();
    await rejection;
    expect(instance.messages).toHaveLength(1);
    instance.reply({
      id: instance.messages[0]!.id,
      result: { status: 200, payload: "cancelled draft data" },
    });
    expect(instance.messages.map((m) => m.url)).toEqual([preview, "/next"]);
    instance.reply({
      id: instance.messages[1]!.id,
      result: { status: 200, payload: "next" },
    });
    await expect(later).resolves.toBe("next");
    expect(instance.terminate).not.toHaveBeenCalled();
  });

  it.each([
    ["POST", "/api/private/dashboards?configVersion=2"],
    [
      "PATCH",
      "/api/private/dashboards/example?configVersion=2&view=data&cardId=card",
    ],
    [
      "POST",
      "https://demo.invalid/api/private/dashboards/example?configVersion=2&view=data&cardId=card",
    ],
    [
      "POST",
      "//demo.invalid/api/private/dashboards/example?configVersion=2&view=data&cardId=card",
    ],
    ["POST", "/api/private/dashboards/example?view=data&cardId=card"],
    [
      "POST",
      "/api/private/dashboards/example?configVersion=2&view=data&cardId=card&cardId=other",
    ],
    [
      "POST",
      "/api/private/dashboards/example?configVersion=2&view=data&cardId=card#fragment",
    ],
  ] as const)(
    "does not make a durable or noncanonical %s request cancellable (%s)",
    async (method, url) => {
      const { fetchDemoBrowserJson } = await import("../transport/client");
      await expect(
        fetchDemoBrowserJson(url, new AbortController().signal, {
          method,
          body: {},
        }),
      ).rejects.toThrow("Demo mutations cannot be canceled");
      expect(FakeWorker.instances).toHaveLength(0);
    },
  );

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

  it("delivers a request's progressive items in order before its final reply", async () => {
    const { fetchDemoBrowserJson } = await import("../transport/client");
    const seen: unknown[] = [];
    const batch = fetchDemoBrowserJson("/batch", undefined, undefined, (item) =>
      seen.push(item),
    );
    const plain = fetchDemoBrowserJson("/plain");
    const instance = FakeWorker.instances[0]!;
    expect(instance.messages).toEqual([
      { id: instance.messages[0]!.id, url: "/batch", partial: true },
    ]);
    const id = instance.messages[0]!.id;
    instance.reply({ id, partial: "first" });
    // A stray item for a request that isn't running is ignored.
    instance.reply({ id: id + 1, partial: "stray" });
    instance.reply({ id, partial: "second" });
    expect(seen).toEqual(["first", "second"]);
    // Items keep the Worker slot: the next request waits for the result.
    expect(instance.messages).toHaveLength(1);
    instance.reply({ id, result: { status: 200, payload: "all" } });
    await expect(batch).resolves.toBe("all");
    expect(instance.messages[1]).toEqual({ id: id + 1, url: "/plain" });
    // An item for a request that never asked for them is harmless.
    instance.reply({ id: id + 1, partial: "unrequested" });
    instance.reply({ id: id + 1, result: { status: 200, payload: "plain" } });
    await expect(plain).resolves.toBe("plain");
    expect(seen).toEqual(["first", "second"]);
  });

  it("stops delivering progressive items once the running request is cancelled", async () => {
    const { fetchDemoBrowserJson } = await import("../transport/client");
    const seen: unknown[] = [];
    const controller = new AbortController();
    const batch = fetchDemoBrowserJson(
      "/batch",
      controller.signal,
      undefined,
      (item) => seen.push(item),
    );
    const instance = FakeWorker.instances[0]!;
    const id = instance.messages[0]!.id;
    instance.reply({ id, partial: "kept" });
    const rejection = expect(batch).rejects.toMatchObject({
      name: "AbortError",
    });
    controller.abort();
    await rejection;
    instance.reply({ id, partial: "dropped" });
    expect(seen).toEqual(["kept"]);
    const next = fetchDemoBrowserJson("/next");
    expect(instance.messages).toHaveLength(1);
    instance.reply({ id, result: { status: 200, payload: "stale" } });
    instance.reply({
      id: instance.messages[1]!.id,
      result: { status: 200, payload: "next" },
    });
    await expect(next).resolves.toBe("next");
    expect(seen).toEqual(["kept"]);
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
