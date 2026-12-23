import { describe, expect, it, vi } from "vitest";

import { dashboardCanvasReadHost } from "@/components/dashboard/custom-dashboards/canvas-read-host";
import {
  createCardReadScheduler,
  siteGoalsQueryOptions,
} from "@/components/dashboard/custom-dashboards/card-data";
import {
  readCanvasCard,
  readCanvasCardBatch,
} from "@/lib/custom-dashboards/client/api";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import type { PrivateReadTransport } from "@/lib/dashboard/client/data/types";

vi.mock("@/lib/custom-dashboards/client/api", () => ({
  readCanvasCard: vi.fn(),
  readCanvasCardBatch: vi.fn(async () => undefined),
}));

describe("Canvas read host ownership and cancellation", () => {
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
