// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import type { CanvasCardBatchItem } from "@/lib/custom-dashboards/contract/canvas-http";
import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { readCanvasCardBatch } from "@/lib/custom-dashboards/server/canvas-card-batch";
import {
  type CanvasCardRead,
  CanvasRequestWindowError,
} from "@/lib/custom-dashboards/server/card-data";

const config = {
  cards: ["fast", "slow", "shared", "window", "broken"].map((id) => ({ id })),
} as unknown as DashboardConfigV2;
const read = (cardId: string) => ({ cardId }) as unknown as CanvasCardRead;

describe("saved Canvas card batch progression", () => {
  it("reports a fast card before a slow sibling settles while facts stay shared", async () => {
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const fact = vi.fn(async () => "fact");
    const onExecute = vi.fn();
    const seen: CanvasCardBatchItem<CanvasCardRead>[] = [];
    const batch = readCanvasCardBatch(
      config,
      ["slow", "fast", "shared", "window", "missing"],
      async (card, scheduler) => {
        if (card.id === "window")
          throw new CanvasRequestWindowError("invalid_range");
        await scheduler.request(["site", "a"], ["views"], fact);
        if (card.id === "slow") await slowGate;
        return read(card.id);
      },
      { onExecute, onItem: (item) => seen.push(item) },
    );
    await vi.waitFor(() => expect(seen).toHaveLength(4));
    expect(seen.map(({ cardId }) => cardId)).not.toContain("slow");
    expect(seen).toEqual(
      expect.arrayContaining([
        { cardId: "fast", data: read("fast") },
        { cardId: "shared", data: read("shared") },
        { cardId: "window", error: { status: 400, code: "invalid_range" } },
        {
          cardId: "missing",
          error: { status: 404, code: "dashboard_not_found" },
        },
      ]),
    );
    releaseSlow();
    const cards = await batch;
    expect(seen.at(-1)).toEqual({ cardId: "slow", data: read("slow") });
    // The returned list keeps request order; completion order is only streamed.
    expect(cards.map(({ cardId }) => cardId)).toEqual([
      "slow",
      "fast",
      "shared",
      "window",
      "missing",
    ]);
    expect(fact).toHaveBeenCalledOnce();
    expect(onExecute).toHaveBeenCalledOnce();
  });

  it("settles cards one at a time in request order when sequential", async () => {
    const events: string[] = [];
    const fact = vi.fn(async () => "fact");
    const seen: string[] = [];
    const cards = await readCanvasCardBatch(
      config,
      ["slow", "fast", "shared"],
      async (card, scheduler) => {
        events.push(`start:${card.id}`);
        await scheduler.request(["site", "a"], ["views"], fact);
        await new Promise((resolve) => setTimeout(resolve, 0));
        events.push(`end:${card.id}`);
        return read(card.id);
      },
      { sequential: true, onItem: (item) => seen.push(item.cardId) },
    );
    // Depth-first: a card finishes (and is reported) before the next starts.
    expect(events).toEqual([
      "start:slow",
      "end:slow",
      "start:fast",
      "end:fast",
      "start:shared",
      "end:shared",
    ]);
    expect(seen).toEqual(["slow", "fast", "shared"]);
    expect(cards.map(({ cardId }) => cardId)).toEqual([
      "slow",
      "fast",
      "shared",
    ]);
    expect(fact).toHaveBeenCalledOnce();
  });

  it("keeps the plain call shape and still fails the batch on unexpected errors", async () => {
    await expect(
      readCanvasCardBatch(config, ["fast"], async (card) => read(card.id)),
    ).resolves.toEqual([{ cardId: "fast", data: read("fast") }]);
    const failure = new Error("provider down");
    const onItem = vi.fn();
    await expect(
      readCanvasCardBatch(
        config,
        ["fast", "broken"],
        async (card) => {
          if (card.id === "broken") throw failure;
          return read(card.id);
        },
        { onItem },
      ),
    ).rejects.toBe(failure);
    expect(onItem).toHaveBeenCalledExactlyOnceWith({
      cardId: "fast",
      data: read("fast"),
    });
  });
});
