import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CANVAS_CARD_BATCH_STREAM_TYPE,
  canvasSavedCardBatchRequest,
} from "@/lib/custom-dashboards/contract/canvas-http";

import {
  canvasDashboardDetailQueryOptions,
  createCanvasDashboard,
  createDashboard,
  dashboardDetailQueryOptions,
  DashboardRequestError,
  deleteDashboard,
  getCanvasDashboard,
  getDashboard,
  listDashboards,
  normalizeCanvasDetail,
  readCanvasCard,
  readCanvasCardBatch,
  updateCanvasDashboard,
  updateDashboard,
} from "./api";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ids = ["fast", "slow"] as const;
const path = canvasSavedCardBatchRequest("board", ids, {});
const fast = { cardId: "fast", data: { label: "\u5feb" } };
const slow = { cardId: "slow", data: { label: "slow" } };
const ndjson = {
  "content-type": `${CANVAS_CARD_BATCH_STREAM_TYPE}; charset=utf-8`,
};

function controlledStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  return { body, controller };
}

function stubResponse(response: Response) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const lines = (...values: unknown[]) =>
  new TextEncoder().encode(
    values.map((value) => JSON.stringify(value) + "\n").join(""),
  );

describe("saved-card batch client streaming", () => {
  it("keeps the plain JSON request when no item observer is given", async () => {
    const fetchMock = stubResponse(
      new Response(JSON.stringify({ cards: [fast, slow] }), { status: 200 }),
    );
    const signal = new AbortController().signal;
    await expect(
      readCanvasCardBatch("board", ids, {}, signal),
    ).resolves.toEqual([fast, slow]);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(path, {
      credentials: "include",
      cache: "no-store",
      signal,
      headers: undefined,
    });
  });

  it("reports each streamed item as it arrives, across split lines and characters", async () => {
    const { body, controller } = controlledStream();
    const fetchMock = stubResponse(
      new Response(body, { status: 200, headers: ndjson }),
    );
    const seen: unknown[] = [];
    const signal = new AbortController().signal;
    const result = readCanvasCardBatch("board", ids, {}, signal, (item) =>
      seen.push(item),
    );
    const first = lines(fast);
    // Split inside the multi-byte character and before the newline.
    const cut = first.indexOf(0xe5) + 1;
    controller.enqueue(first.slice(0, cut));
    controller.enqueue(first.slice(cut, -1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen).toEqual([]);
    controller.enqueue(first.slice(-1));
    await vi.waitFor(() => expect(seen).toEqual([fast]));
    controller.enqueue(lines(slow, { done: true }, { cardId: "after" }));
    await expect(result).resolves.toEqual([fast, slow]);
    expect(seen).toEqual([fast, slow]);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(fetchMock.mock.calls[0]![0]).toBe(path);
    expect(init).toMatchObject({
      credentials: "include",
      cache: "no-store",
      signal,
      headers: { accept: "application/x-ndjson, application/json;q=0.9" },
    });
  });

  it("accepts a terminal line that arrives without a trailing newline", async () => {
    const { body, controller } = controlledStream();
    stubResponse(new Response(body, { status: 200, headers: ndjson }));
    const result = readCanvasCardBatch(
      "board",
      ids,
      {},
      new AbortController().signal,
      () => undefined,
    );
    controller.enqueue(lines(fast));
    controller.enqueue(new TextEncoder().encode('{"done":true}'));
    controller.close();
    await expect(result).resolves.toEqual([fast]);
  });

  it("keeps items already delivered when the batch fails after streaming started", async () => {
    const { body, controller } = controlledStream();
    stubResponse(new Response(body, { status: 200, headers: ndjson }));
    const seen: unknown[] = [];
    const result = readCanvasCardBatch(
      "board",
      ids,
      {},
      new AbortController().signal,
      (item) => seen.push(item),
    );
    controller.enqueue(
      lines(fast, {
        done: true,
        error: { status: 500, code: "request_failed" },
      }),
    );
    const error = await result.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DashboardRequestError);
    expect(error).toMatchObject({ status: 500, code: "request_failed" });
    expect(seen).toEqual([fast]);
  });

  it.each([
    ["ends without a terminal line", lines(fast)],
    ["has a malformed line", new TextEncoder().encode("{oops}\n")],
  ])("fails a stream that %s as a bad gateway", async (_label, bytes) => {
    stubResponse(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        { status: 200, headers: ndjson },
      ),
    );
    await expect(
      readCanvasCardBatch(
        "board",
        ids,
        {},
        new AbortController().signal,
        () => undefined,
      ),
    ).rejects.toMatchObject({ status: 502, code: "request_failed" });
  });

  it("fails an empty streaming response as a bad gateway", async () => {
    stubResponse(new Response(null, { status: 200, headers: ndjson }));
    await expect(
      readCanvasCardBatch(
        "board",
        ids,
        {},
        new AbortController().signal,
        () => undefined,
      ),
    ).rejects.toMatchObject({ status: 502, code: "request_failed" });
  });

  it("passes a cancellation through unchanged", async () => {
    const aborted = new DOMException("Aborted", "AbortError");
    stubResponse(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(lines(fast));
            controller.error(aborted);
          },
        }),
        { status: 200, headers: ndjson },
      ),
    );
    await expect(
      readCanvasCardBatch(
        "board",
        ids,
        {},
        new AbortController().signal,
        () => undefined,
      ),
    ).rejects.toBe(aborted);
  });

  it("falls back to an older server's JSON batch and reports every card", async () => {
    stubResponse(
      new Response(JSON.stringify({ cards: [slow, fast] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const seen: unknown[] = [];
    await expect(
      readCanvasCardBatch(
        "board",
        ids,
        {},
        new AbortController().signal,
        (item) => seen.push(item),
      ),
    ).resolves.toEqual([slow, fast]);
    expect(seen).toEqual([slow, fast]);
  });

  it("maps HTTP failures exactly like other dashboard requests", async () => {
    stubResponse(
      new Response(JSON.stringify({ error: { code: "dashboard_not_found" } }), {
        status: 404,
      }),
    );
    await expect(
      readCanvasCardBatch(
        "board",
        ids,
        {},
        new AbortController().signal,
        () => undefined,
      ),
    ).rejects.toMatchObject({ status: 404, code: "dashboard_not_found" });
  });

  it("reads a Demo wave from the Demo Worker in one reply", async () => {
    vi.stubEnv("VITE_DEMO_MODE", "1");
    const fetchMock = stubResponse(new Response("{}", { status: 500 }));
    const transport = await import("@/lib/demo/transport/client");
    const local = vi
      .spyOn(transport, "fetchDemoBrowserJson")
      .mockResolvedValue({ cards: [fast, slow] });
    const seen: unknown[] = [];
    const signal = new AbortController().signal;
    await expect(
      readCanvasCardBatch("board", ids, {}, signal, (item) => seen.push(item)),
    ).resolves.toEqual([fast, slow]);
    expect(seen).toEqual([]);
    expect(local).toHaveBeenCalledExactlyOnceWith(path, signal);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Canvas dashboard client", () => {
  const layout = { baseColumns: 6, items: [], overrides: {} };
  const stored = {
    id: "d",
    config: { version: 2, defaults: {}, cards: [], layout },
  };
  const classic = { id: "d", config: { defaults: {}, cards: [], layout } };
  const respond = (body: unknown) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body)));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };
  const run = (options: { queryFn?: unknown }) =>
    (options.queryFn as (context: unknown) => Promise<unknown>)({
      client: new QueryClient(),
      signal: new AbortController().signal,
    });

  it("normalizes stored and classic configurations to Canvas", () => {
    expect(normalizeCanvasDetail(stored as never)).toMatchObject({
      configVersion: 2,
      storedConfigVersion: 2,
    });
    expect(
      normalizeCanvasDetail({ ...stored, storedConfigVersion: 1 } as never),
    ).toMatchObject({ storedConfigVersion: 1 });
    expect(normalizeCanvasDetail(classic as never)).toMatchObject({
      config: { version: 2 },
      storedConfigVersion: 1,
    });
  });

  it("reads and writes the versioned resource", async () => {
    const fetchMock = respond({ dashboard: stored });
    await expect(getCanvasDashboard("a b")).resolves.toMatchObject({
      dashboard: { id: "d", configVersion: 2 },
    });
    await createCanvasDashboard({ name: "n" } as never);
    await updateCanvasDashboard("d", { revision: 1 } as never);
    expect(
      fetchMock.mock.calls.map((call) => {
        const [url, init] = call as unknown as [string, RequestInit];
        return [init.method ?? "GET", url];
      }),
    ).toEqual([
      ["GET", "/api/private/dashboards/a%20b?configVersion=2"],
      ["POST", "/api/private/dashboards?configVersion=2"],
      ["PATCH", "/api/private/dashboards/d?configVersion=2"],
    ]);
  });

  it("prefers the deferred snapshot and retries only server failures", async () => {
    const fetchMock = respond({ dashboard: stored });
    await expect(
      run(
        canvasDashboardDetailQueryOptions(
          "u",
          "d",
          Promise.resolve({ dashboard: classic } as never),
        ),
      ),
    ).resolves.toMatchObject({ dashboard: { storedConfigVersion: 1 } });
    expect(fetchMock).not.toHaveBeenCalled();
    for (const options of [
      canvasDashboardDetailQueryOptions("u", "d"),
      dashboardDetailQueryOptions("u", "d"),
    ]) {
      await expect(run(options)).resolves.toMatchObject({
        dashboard: { id: "d" },
      });
      const retry = options.retry as (count: number, error: Error) => boolean;
      expect(retry(0, new Error("offline"))).toBe(true);
      expect(retry(0, new DashboardRequestError(503, "request_failed"))).toBe(
        true,
      );
      expect(retry(0, new DashboardRequestError(404, "request_failed"))).toBe(
        false,
      );
      expect(retry(2, new Error("offline"))).toBe(false);
    }
  });

  it("reads a saved card, a draft card and a transported card", async () => {
    const fetchMock = respond({ data: { cardId: "c" } });
    await expect(readCanvasCard("d", "c", {})).resolves.toEqual({
      cardId: "c",
    });
    await readCanvasCard("d", "c", {}, undefined, stored.config as never);
    const draft = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(draft[1].method).toBe("POST");
    expect(JSON.parse(String(draft[1].body))).toHaveProperty("config");
    const transport = vi.fn(async () => ({ data: { cardId: "t" } }));
    await expect(
      readCanvasCard("d", "c", {}, undefined, undefined, transport as never),
    ).resolves.toEqual({ cardId: "t" });
  });

  it("maps Demo transport failures to dashboard errors", async () => {
    vi.stubEnv("VITE_DEMO_MODE", "1");
    vi.stubGlobal("window", globalThis);
    class DemoQueryError extends Error {
      constructor(
        readonly status: number,
        readonly payload: unknown,
      ) {
        super("demo");
      }
    }
    const fetchDemoBrowserJson = vi.fn(async (): Promise<unknown> => ({}));
    vi.doMock("@/lib/demo/transport/client", () => ({
      DemoQueryError,
      fetchDemoBrowserJson,
    }));
    await deleteDashboard("d");
    await createDashboard({ name: "n" } as never);
    await listDashboards("team 1");
    expect(fetchDemoBrowserJson.mock.calls).toHaveLength(3);
    fetchDemoBrowserJson.mockRejectedValueOnce(
      new DemoQueryError(409, {
        error: { code: "revision_conflict", currentRevision: 4 },
      }),
    );
    await expect(updateDashboard("d", {} as never)).rejects.toMatchObject({
      status: 409,
      code: "revision_conflict",
      currentRevision: 4,
    });
    fetchDemoBrowserJson.mockRejectedValueOnce(new DemoQueryError(500, null));
    await expect(getDashboard("d")).rejects.toMatchObject({
      status: 500,
      code: "request_failed",
    });
    fetchDemoBrowserJson.mockRejectedValueOnce(new TypeError("boom"));
    await expect(getDashboard("d")).rejects.toThrow("boom");
    vi.doUnmock("@/lib/demo/transport/client");
  });
});
