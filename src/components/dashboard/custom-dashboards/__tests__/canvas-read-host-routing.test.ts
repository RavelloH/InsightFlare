import { afterEach, describe, expect, it, vi } from "vitest";

import {
  dashboardCanvasReadHost,
  projectCanvasReadHost,
} from "@/components/dashboard/custom-dashboards/canvas-read-host";
import {
  createCardReadScheduler,
  siteGoalsQueryOptions,
} from "@/components/dashboard/custom-dashboards/card-data";
import type * as canvasApi from "@/lib/custom-dashboards/client/api";
import {
  readCanvasCard,
  readCanvasCardBatch,
} from "@/lib/custom-dashboards/client/api";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";

vi.mock("@/lib/custom-dashboards/client/api", async (importOriginal) => {
  const actual = await importOriginal<typeof canvasApi>();
  return {
    ...actual,
    readCanvasCard: vi.fn(),
    readCanvasCardBatch: vi.fn(async () => undefined),
  };
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("Canvas read host ownership and cancellation", () => {
  it("reads saved cards together and lets a transport own its delivery", async () => {
    const host = dashboardCanvasReadHost("viewer", "board", 1);
    const signal = new AbortController().signal;
    const failure = new Error("offline");
    vi.mocked(readCanvasCardBatch).mockRejectedValueOnce(failure);
    const reads = await Promise.allSettled([
      host.read("a", {}, { signal }),
      host.read("b", {}, { signal }),
    ]);
    // One request carried both cards, so both report its failure.
    expect(readCanvasCardBatch).toHaveBeenCalledOnce();
    expect(vi.mocked(readCanvasCardBatch).mock.calls[0]!.slice(0, 2)).toEqual([
      "board",
      ["a", "b"],
    ]);
    expect(reads).toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    const transport = vi.fn() as unknown as PrivateReadTransport;
    const answer = { id: "a" } as unknown as CanvasCardRead;
    vi.mocked(readCanvasCard).mockResolvedValueOnce(answer);
    await expect(host.read("a", {}, { signal, transport })).resolves.toBe(
      answer,
    );
    expect(vi.mocked(readCanvasCard).mock.calls[0]!.slice(0, 6)).toEqual([
      "board",
      "a",
      {},
      signal,
      undefined,
      transport,
    ]);
  });
  it("separates viewer, dashboard and revision and forwards the exact caller's scoped read", async () => {
    const host = dashboardCanvasReadHost("viewer-one", "board-one", 3);
    expect(host.cacheScope).toEqual([
      "dashboard",
      "viewer-one",
      "board-one",
      3,
    ]);
    expect(host.cacheScope).not.toEqual(
      dashboardCanvasReadHost("viewer-two", "board-one", 3).cacheScope,
    );
    expect(host.cacheScope).not.toEqual(
      dashboardCanvasReadHost("viewer-one", "board-two", 3).cacheScope,
    );
    expect(host.cacheScope).not.toEqual(
      dashboardCanvasReadHost("viewer-one", "board-one", 4).cacheScope,
    );
    const signal = new AbortController().signal;
    const draft = dashboardConfigV2Schema.parse({
      version: 2,
      defaults: {},
      cards: [],
      layout: { baseColumns: 6, items: [] },
    });
    const transport: PrivateReadTransport = async () => {
      throw new Error(
        "The authorized adapter is not contacted by this host unit test",
      );
    };
    const failure = new DOMException("Aborted", "AbortError");
    vi.mocked(readCanvasCard).mockRejectedValueOnce(failure);
    await expect(
      host.read("chosen-card", {}, { signal, draft, transport }),
    ).rejects.toBe(failure);
    expect(readCanvasCard).toHaveBeenCalledWith(
      "board-one",
      "chosen-card",
      {},
      signal,
      draft,
      transport,
    );
  });
});

describe("Project analysis read host", () => {
  const config = dashboardConfigV2Schema.parse({
    version: 2,
    defaults: {},
    cards: [],
    layout: { baseColumns: 6, items: [] },
  });
  const signal = new AbortController().signal;
  const stream = () =>
    vi.fn<typeof fetch>(
      async (input) =>
        new Response(
          new URL(String(input), "https://example.test").searchParams
            .getAll("cardId")
            .map((cardId) => JSON.stringify({ cardId, data: { cardId } }))
            .concat('{"done":true}', "")
            .join("\n"),
          { headers: { "content-type": "application/x-ndjson" } },
        ),
    );

  it("reads the cards of an official report together, never from the page's first response", async () => {
    const fetchMock = stream();
    vi.stubGlobal("fetch", fetchMock);
    const host = projectCanvasReadHost("viewer", "site", "links", "1:en", {
      locale: "en",
      config,
    });
    expect(host.cacheScope).toEqual([
      "official-analysis",
      "viewer",
      "site:links",
      "1:en",
    ]);
    const transport = vi.fn() as unknown as PrivateReadTransport;
    await expect(
      Promise.all([
        host.read("a", {}, { signal, transport }),
        host.read("b", {}, { signal }),
      ]),
    ).resolves.toEqual([{ cardId: "a" }, { cardId: "b" }]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/official/links?");
    expect(transport).not.toHaveBeenCalled();
  });

  it("takes a saved card from the page's first response and falls back to its own read", async () => {
    const fetchMock = stream();
    vi.stubGlobal("fetch", fetchMock);
    const host = projectCanvasReadHost("viewer", "site", "saved/1", "v2");
    const streamed = vi.fn(async () => ({ data: { cardId: "a" } }));
    await expect(
      host.read(
        "a",
        {},
        { signal, transport: streamed as unknown as PrivateReadTransport },
      ),
    ).resolves.toEqual({ cardId: "a" });
    expect(streamed.mock.calls[0]).toMatchObject([
      "/api/private/custom-analyses/saved%2F1",
      { siteId: "site", cardId: "a" },
      { signal },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
    const missing = (async (_path, _params, options) =>
      options!.deferredFallback!(_path, _params)) as PrivateReadTransport;
    await expect(
      host.read("a", {}, { signal, transport: missing }),
    ).resolves.toEqual({ cardId: "a" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe("queued card reads", () => {
  it("runs a bounded number at once and drops aborted waiters", async () => {
    const schedule = createCardReadScheduler(1);
    let release!: (value: string) => void;
    const signal = new AbortController().signal;
    const first = schedule(
      signal,
      () => new Promise<string>((resolve) => (release = resolve)),
    );
    const waiting = new AbortController();
    let started = false;
    const second = schedule(waiting.signal, async () => {
      started = true;
      return "second";
    });
    const third = schedule(signal, async () => "third");
    waiting.abort(new Error("left"));
    await expect(second).rejects.toThrow("left");
    await expect(schedule(waiting.signal, async () => "never")).rejects.toThrow(
      "left",
    );
    await Promise.resolve();
    release("first");
    await expect(first).resolves.toBe("first");
    await expect(third).resolves.toBe("third");
    expect(started).toBe(false);
  });

  it("reads a site's goals only when a site is picked", () => {
    expect(siteGoalsQueryOptions("", true).enabled).toBe(false);
    expect(siteGoalsQueryOptions("s", false).enabled).toBe(false);
    expect(siteGoalsQueryOptions("s", true)).toMatchObject({
      enabled: true,
      queryKey: ["custom-dashboard", "site-goals", "s"],
    });
  });
});

describe("Canvas saved card reads through the host", () => {
  it("batches saved cards and hands an adapter the batched read", async () => {
    const host = dashboardCanvasReadHost("viewer", "board", 1);
    const signal = new AbortController().signal;
    vi.mocked(readCanvasCardBatch).mockImplementation(
      async (_board, ids, _selection, _signal, onItem) => {
        for (const cardId of ids)
          onItem?.({ cardId, status: "ok", data: { cardId } } as never);
        return [];
      },
    );
    await host.read("one", {}, { signal }).catch(() => undefined);
    expect(readCanvasCardBatch).toHaveBeenCalledWith(
      "board",
      ["one"],
      {},
      expect.anything(),
      expect.any(Function),
    );

    const transport: PrivateReadTransport = async () => {
      throw new Error("unused");
    };
    vi.mocked(readCanvasCard).mockImplementationOnce(
      async (...args: unknown[]) => {
        const fallback = args[6] as () => Promise<unknown>;
        return (await fallback().catch(() => "fell back")) as never;
      },
    );
    await host.read("two", {}, { signal, transport });
    expect(readCanvasCardBatch).toHaveBeenCalledTimes(2);
  });
});
