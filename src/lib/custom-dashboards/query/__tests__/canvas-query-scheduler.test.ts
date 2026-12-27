// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import {
  type CanvasReadMerge,
  createCanvasRequestScheduler,
} from "@/lib/custom-dashboards/query/canvas-query-scheduler";

const scope = ["viewer"];
/** Records how many reads each merged run got. */
function merge(key: string, sizes: number[]): CanvasReadMerge {
  return {
    key,
    run: (reads) => {
      sizes.push(reads.length);
      return Promise.all(reads.map((read) => read()));
    },
  };
}

describe("merged canvas reads", () => {
  it("runs reads with the same key together, each with its own outcome", async () => {
    const scheduler = createCanvasRequestScheduler({ retainSettled: true });
    const goals: number[] = [];
    const events: number[] = [];
    const failure = new Error("one failed");
    const read = (id: string, key: string, sizes: number[], value: unknown) =>
      scheduler.request(
        scope,
        [id],
        async () => {
          if (value instanceof Error) throw value;
          return value;
        },
        undefined,
        merge(key, sizes),
      );
    const settled = await Promise.allSettled([
      read("a", "goal", goals, "a"),
      read("b", "goal", goals, failure),
      read("c", "event", events, "c"),
      // A read that another card already asked for joins it.
      read("a", "goal", goals, "never used"),
    ]);
    expect(settled).toEqual([
      { status: "fulfilled", value: "a" },
      { status: "rejected", reason: failure },
      { status: "fulfilled", value: "c" },
      { status: "fulfilled", value: "a" },
    ]);
    expect(goals).toEqual([2]);
    expect(events).toEqual([1]);
    await expect(read("d", "goal", goals, "d")).resolves.toBe("d");
    expect(goals).toEqual([2, 1]);
  });

  it("delivers each read of a run as soon as it settles", async () => {
    const scheduler = createCanvasRequestScheduler();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sizes: number[] = [];
    const slow = scheduler.request(
      scope,
      ["slow"],
      () => gate,
      undefined,
      merge("k", sizes),
    );
    const done = vi.fn();
    void slow.then(done);
    await scheduler.request(
      scope,
      ["fast"],
      async () => "fast",
      undefined,
      merge("k", sizes),
    );
    expect(done).not.toHaveBeenCalled();
    release();
    await slow;
    expect(sizes).toEqual([2]);
  });

  it("collects reads while all slots are busy, and leaves out cancelled ones", async () => {
    const scheduler = createCanvasRequestScheduler();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const busy = [0, 1, 2, 3].map((id) =>
      scheduler.request(scope, ["busy", id], () => gate),
    );
    const sizes: number[] = [];
    const cancelled = vi.fn(async () => "cancelled");
    const controller = new AbortController();
    const first = scheduler.request(
      scope,
      ["first"],
      cancelled,
      controller.signal,
      merge("k", sizes),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const others = ["second", "third"].map((id) =>
      scheduler.request(
        scope,
        [id],
        async () => id,
        undefined,
        merge("k", sizes),
      ),
    );
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(sizes).toEqual([]);
    release();
    await Promise.all(busy);
    await expect(Promise.all(others)).resolves.toEqual(["second", "third"]);
    expect(sizes).toEqual([2]);
    expect(cancelled).not.toHaveBeenCalled();
  });
});
