import { describe, expect, it, vi } from "vitest";

import { CANVAS_CARD_BATCH_LIMIT } from "@/lib/custom-dashboards/contract/canvas-http";

import { createCanvasCardBatcher } from "./canvas-card-batcher";

describe("saved card subscriber batches", () => {
  it("coalesces different cards and preserves selection/range and each local result", async () => {
    const execute = vi.fn(async (ids: readonly string[]) =>
      ids.map((cardId) => ({ cardId, data: `output-${cardId}` })),
    );
    const read = createCanvasCardBatcher(execute, 0);
    const signal = new AbortController().signal;
    const chosen = { interval: "day", filterDsl: "same" } as const;
    const changed = { ...chosen, interval: "week" } as const;
    await expect(
      Promise.all([
        read("a", chosen, signal),
        read("b", { filterDsl: "same", interval: "day" }, signal),
        read("c", changed, signal),
      ]),
    ).resolves.toEqual(["output-a", "output-b", "output-c"]);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls.map(([ids]) => ids)).toEqual([["a", "b"], ["c"]]);
    // A new refresh wave isn't fulfilled by a previous authorization or result.
    await expect(read("a", chosen, signal)).resolves.toBe("output-a");
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it("drops pending subscribers and bounds distinct card IDs per request", async () => {
    const execute = vi.fn(async (ids: readonly string[]) =>
      ids.map((cardId) => ({ cardId, data: "done" })),
    );
    const read = createCanvasCardBatcher(execute, 0);
    const controller = new AbortController();
    const dropped = expect(
      read("drop", {}, controller.signal),
    ).rejects.toHaveProperty("name", "AbortError");
    controller.abort();
    await dropped;
    await expect(read("early", {}, controller.signal)).rejects.toHaveProperty(
      "name",
      "AbortError",
    );
    const signal = new AbortController().signal;
    const ids = Array.from(
      { length: CANVAS_CARD_BATCH_LIMIT + 1 },
      (_, i) => "slot-" + i,
    );
    await Promise.all(ids.map((id) => read(id, {}, signal)));
    expect(execute.mock.calls).toEqual([
      [ids.slice(0, CANVAS_CARD_BATCH_LIMIT), {}, expect.any(AbortSignal)],
      [ids.slice(CANVAS_CARD_BATCH_LIMIT), {}, expect.any(AbortSignal)],
    ]);
  });

  it("cancels a live subscriber without aborting its sibling, and aborts the final subscriber", async () => {
    let didStart!: (signal: AbortSignal) => void;
    let finish!: (items: { cardId: string; data: string }[]) => void;
    const read = createCanvasCardBatcher<string>(
      async (_ids, _selection, signal) => {
        didStart(signal);
        return new Promise((resolve, reject) => {
          finish = resolve;
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      },
      0,
    );
    const first = new AbortController();
    const second = new AbortController();
    const started = new Promise<AbortSignal>((resolve) => {
      didStart = resolve;
    });
    const a = expect(read("a", {}, first.signal)).rejects.toHaveProperty(
      "name",
      "AbortError",
    );
    const b = read("b", {}, second.signal);
    const signal = await started;
    first.abort();
    await a;
    expect(signal.aborted).toBe(false);
    finish([{ cardId: "b", data: "done" }]);
    await expect(b).resolves.toBe("done");

    const last = new AbortController();
    const next = new Promise<AbortSignal>((resolve) => {
      didStart = resolve;
    });
    const c = expect(read("c", {}, last.signal)).rejects.toHaveProperty(
      "name",
      "AbortError",
    );
    const lastSignal = await next;
    last.abort();
    await c;
    expect(lastSignal.aborted).toBe(true);
  });

  it("returns card-specific failures without hiding successes", async () => {
    const read = createCanvasCardBatcher(
      async () => [
        { cardId: "kept", data: "done" },
        {
          cardId: "denied",
          error: { status: 404, code: "dashboard_not_found" },
        },
      ],
      0,
    );
    const signal = new AbortController().signal;
    await Promise.all([
      expect(read("kept", {}, signal)).resolves.toBe("done"),
      expect(read("denied", {}, signal)).rejects.toMatchObject({
        status: 404,
        code: "dashboard_not_found",
      }),
      expect(read("bad-reply", {}, signal)).rejects.toMatchObject({
        status: 502,
        code: "request_failed",
      }),
    ]);
  });
});
