import { describe, expect, it, vi } from "vitest";

import {
  CANVAS_CARD_BATCH_LIMIT,
  type CanvasCardBatchItem,
} from "@/lib/custom-dashboards/contract/canvas-http";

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
      [
        ids.slice(0, CANVAS_CARD_BATCH_LIMIT),
        {},
        expect.any(AbortSignal),
        expect.any(Function),
      ],
      [
        ids.slice(CANVAS_CARD_BATCH_LIMIT),
        {},
        expect.any(AbortSignal),
        expect.any(Function),
      ],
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

  it("settles a fast card from its own item before a slow sibling, without holding back a later wave", async () => {
    type Item = CanvasCardBatchItem<string>;
    const calls: {
      ids: readonly string[];
      signal: AbortSignal;
      onItem: (item: Item) => void;
      finish: (items: Item[]) => void;
    }[] = [];
    const read = createCanvasCardBatcher<string>(
      (ids, _selection, signal, onItem) =>
        new Promise((resolve) => {
          calls.push({ ids, signal, onItem, finish: resolve });
        }),
      0,
    );
    const signal = new AbortController().signal;
    const settled: string[] = [];
    const track = (promise: Promise<string>, label: string) =>
      promise.then(
        (value) => {
          settled.push(`${label}:${value}`);
          return value;
        },
        (error: { code?: string }) => {
          settled.push(`${label}:${error.code}`);
          throw error;
        },
      );
    const fast = track(read("fast", {}, signal), "fast");
    const slow = track(read("slow", {}, signal), "slow");
    const denied = track(read("denied", {}, signal), "denied").catch(
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    // A later wave (another selection) goes out while the first still runs.
    const later = read("later", { interval: "week" }, signal);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.ids).toEqual(["later"]);
    const wave = calls[0]!;
    expect(wave.ids).toEqual(["fast", "slow", "denied"]);
    wave.onItem({ cardId: "fast", data: "quick" });
    wave.onItem({ cardId: "unknown", data: "ignored" });
    wave.onItem({
      cardId: "denied",
      error: { status: 403, code: "dashboard_forbidden" },
    });
    await expect(fast).resolves.toBe("quick");
    await expect(denied).resolves.toMatchObject({
      status: 403,
      code: "dashboard_forbidden",
    });
    expect(settled).toEqual(["fast:quick", "denied:dashboard_forbidden"]);
    // The full list never settles an already-settled card twice.
    wave.finish([
      { cardId: "fast", data: "replayed" },
      { cardId: "slow", data: "late" },
      { cardId: "denied", data: "replayed" },
    ]);
    await expect(slow).resolves.toBe("late");
    expect(settled).toEqual([
      "fast:quick",
      "denied:dashboard_forbidden",
      "slow:late",
    ]);
    expect(wave.signal.aborted).toBe(false);
    calls[1]!.finish([{ cardId: "later", data: "next" }]);
    await expect(later).resolves.toBe("next");
  });

  it("keeps a progressing wave alive while any subscriber remains and rejects the rest on failure", async () => {
    let onItem!: (item: CanvasCardBatchItem<string>) => void;
    let fail!: (error: unknown) => void;
    let waveSignal!: AbortSignal;
    const read = createCanvasCardBatcher<string>(
      (_ids, _selection, signal, deliver) =>
        new Promise((_resolve, reject) => {
          onItem = deliver;
          fail = reject;
          waveSignal = signal;
        }),
      0,
    );
    const done = new AbortController();
    const leaving = new AbortController();
    const signal = new AbortController().signal;
    const a = read("a", {}, done.signal);
    const b = read("b", {}, leaving.signal);
    const c = read("c", {}, signal);
    await vi.waitFor(() => expect(onItem).toBeDefined());
    onItem({ cardId: "a", data: "early" });
    await expect(a).resolves.toBe("early");
    // Aborting after settling is a no-op for that card.
    done.abort();
    const left = expect(b).rejects.toHaveProperty("name", "AbortError");
    leaving.abort();
    await left;
    expect(waveSignal.aborted).toBe(false);
    const failure = new Error("stream broke");
    fail(failure);
    await expect(c).rejects.toBe(failure);
  });

  it("sends every collected wave at once and keeps their aborts and failures apart", async () => {
    const calls: {
      ids: readonly string[];
      signal: AbortSignal;
      finish: (items: CanvasCardBatchItem<string>[]) => void;
      fail: (error: unknown) => void;
    }[] = [];
    const read = createCanvasCardBatcher<string>(
      (ids, _selection, signal) =>
        new Promise((resolve, reject) => {
          calls.push({ ids, signal, finish: resolve, fail: reject });
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
      0,
    );
    const signal = new AbortController().signal;
    const ids = Array.from(
      { length: CANVAS_CARD_BATCH_LIMIT * 2 },
      (_, i) => "slot-" + i,
    );
    const reads = ids.map((id) => read(id, {}, signal));
    const leaving = new AbortController();
    const weekly = read("weekly", { interval: "week" }, leaving.signal).catch(
      (error: unknown) => error,
    );
    // Three waves are in flight together; none waits for another to finish.
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    expect(calls.map((call) => call.ids)).toEqual([
      ids.slice(0, CANVAS_CARD_BATCH_LIMIT),
      ids.slice(CANVAS_CARD_BATCH_LIMIT),
      ["weekly"],
    ]);
    leaving.abort();
    await expect(weekly).resolves.toHaveProperty("name", "AbortError");
    expect(calls[2]!.signal.aborted).toBe(true);
    expect(calls[0]!.signal.aborted).toBe(false);
    const failure = new Error("first wave broke");
    calls[0]!.fail(failure);
    calls[1]!.finish(
      ids
        .slice(CANVAS_CARD_BATCH_LIMIT)
        .map((cardId) => ({ cardId, data: `output-${cardId}` })),
    );
    const results = await Promise.allSettled(reads);
    expect(
      results.slice(0, CANVAS_CARD_BATCH_LIMIT).map((result) => result.status),
    ).toEqual(Array(CANVAS_CARD_BATCH_LIMIT).fill("rejected"));
    expect(
      results
        .slice(CANVAS_CARD_BATCH_LIMIT)
        .map((result) => result.status === "fulfilled" && result.value),
    ).toEqual(ids.slice(CANVAS_CARD_BATCH_LIMIT).map((id) => `output-${id}`));
    expect(calls[1]!.signal.aborted).toBe(false);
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
