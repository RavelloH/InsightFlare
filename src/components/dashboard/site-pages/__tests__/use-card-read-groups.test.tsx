import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  analysisReadKey,
  useCardReadGroups,
} from "@/components/dashboard/site-pages/common/use-card-read-groups";

const PREFIX = ["dashboard", "goal-summary", "site-1"] as const;
const IDS = Array.from({ length: 10 }, (_, index) => `card-${index}`);
interface GridProps {
  readonly ids?: readonly string[];
  readonly readKey?: string | null;
  readonly mergeable?: boolean;
}
let started: string[];
let finish: Map<string, () => void>;
let report: (positions: Record<string, number | null>) => void;
let client: QueryClient;
let container: HTMLDivElement;
let root: Root;
let now = 1_800_000_000_000;

function Card({
  id,
  readKey,
  active,
}: {
  readonly id: string;
  readonly readKey: string | null;
  readonly active: boolean;
}) {
  useQuery({
    queryKey: [...PREFIX, id, readKey ?? "a"],
    queryFn: () =>
      new Promise<string>((resolve) => {
        started.push(id);
        finish.set(id, () => resolve(id));
      }),
    enabled: active,
  });
  return createElement("div", { id });
}
function Grid({ ids = IDS, readKey = "a", mergeable = true }: GridProps) {
  const reads = useCardReadGroups({
    ids,
    readKey,
    queryKey: PREFIX,
    mergeable,
  });
  return createElement(
    "div",
    { ref: reads.gridRef },
    ids.map((id) =>
      createElement(Card, {
        key: id,
        id,
        readKey,
        active: reads.isActive(id),
      }),
    ),
  );
}
function render(props: GridProps = {}) {
  act(() =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(Grid, props),
      ),
    ),
  );
}
async function settle(ids: readonly string[], took = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(took);
    for (const id of ids) finish.get(id)!();
    await vi.advanceTimersByTimeAsync(1);
  });
}
async function pass(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
/** Reports cards with their distance below the screen, `null` once away. */
function scroll(positions: Record<string, number | null>) {
  act(() => report(positions));
}
const cards = (first: number, last: number) => IDS.slice(first, last + 1);

describe("card read groups", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Reads of an earlier test no longer count.
    now += 60_000;
    vi.setSystemTime(now);
    started = [];
    finish = new Map();
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          report = (positions) =>
            callback(
              Object.entries(positions).map(([id, distance]) => {
                const target = document.getElementById(id)!;
                const top = globalThis.innerHeight + (distance ?? 9_999);
                target.getBoundingClientRect = () =>
                  ({ top, bottom: top + 300 }) as DOMRect;
                return {
                  target,
                  isIntersecting: distance !== null,
                } as unknown as IntersectionObserverEntry;
              }),
              this as never,
            );
        }
        observe() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    client.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reads the whole group of a card that comes near, one group at a time", async () => {
    render();
    expect(started).toEqual([]);
    scroll({ "card-0": 0 });
    expect(started).toEqual(cards(0, 3));

    scroll({ "card-4": 10 });
    await pass(1_000);
    expect(started).toEqual(cards(0, 3));
    await settle(cards(0, 2));
    expect(started).toHaveLength(4);
    await settle(cards(3, 3));
    expect(started).toEqual(cards(0, 7));

    // The last group has only two cards, and nobody has come near them.
    await settle(cards(4, 7));
    await pass(20_000);
    expect(started).toHaveLength(8);
  });

  it("skips the cards that someone scrolls past", async () => {
    render();
    scroll({ "card-0": 0 });
    await settle(cards(0, 3));
    scroll({ "card-0": null, "card-4": 0 });
    await pass(100);
    scroll({ "card-4": null, "card-8": 0 });
    await pass(199);
    expect(started).toEqual(cards(0, 3));
    await pass(1);
    expect(started).toEqual([...cards(0, 3), ...cards(8, 9)]);
  });

  it("starts with the group closest to the screen", async () => {
    render();
    scroll({ "card-0": 390, "card-5": 0 });
    expect(started).toEqual(cards(4, 7));
    await settle(cards(4, 7));
    expect(started).toEqual([...cards(4, 7), ...cards(0, 3)]);
  });

  it("lets groups below the screen wait while the last seconds were busy", async () => {
    render();
    scroll({ "card-0": 0, "card-4": 10, "card-8": 20 });
    await settle(cards(0, 3), 2_500);
    await pass(9_500);
    expect(started).toEqual(cards(0, 3));
    await pass(500);
    expect(started).toEqual(cards(0, 7));
    // Short reads stay within the budget and follow each other at once.
    await settle(cards(4, 7), 500);
    expect(started).toEqual(IDS);
  });

  it("lets cards on the screen wait only briefly", async () => {
    render();
    scroll({ "card-0": 0, "card-4": 10 });
    await settle(cards(0, 3), 2_500);
    await pass(900);
    expect(started).toEqual(cards(0, 3));
    // The card gets visible without another report of the observer.
    document.getElementById("card-4")!.getBoundingClientRect = () =>
      ({ top: 0, bottom: 300 }) as DOMRect;
    await pass(500);
    expect(started).toEqual(cards(0, 7));
  });

  it("starts over for another period and stops behind a drawer", async () => {
    render();
    scroll({ "card-0": 0 });
    await settle(cards(0, 3));
    scroll({ "card-0": null, "card-4": 0 });
    render({ readKey: "b" });
    await pass(200);
    expect(started).toEqual(cards(0, 7));
    await settle(cards(4, 7));

    render({ readKey: null });
    scroll({ "card-8": 0 });
    await pass(1_000);
    expect(started).toHaveLength(8);
    render({ readKey: "b" });
    // The cards that are near again show their fresh results at once.
    expect(started).toEqual(IDS);
  });

  it("reads one row at a time when the server cannot merge", () => {
    render({ mergeable: false });
    scroll({ "card-3": 0 });
    expect(started).toEqual(cards(2, 3));
  });

  it("keeps reading after the list has changed", async () => {
    render();
    scroll({ "card-0": 0 });
    await settle(cards(0, 3));
    render({ ids: ["new", ...IDS] });
    scroll({ new: 0, "card-0": 10 });
    expect(started).toEqual([...cards(0, 3), "new"]);
  });

  it("reads every group in turn without an intersection observer", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    render();
    expect(started).toEqual(cards(0, 3));
    await settle(cards(0, 3));
    expect(started).toEqual(cards(0, 7));
    await settle(cards(4, 7));
    expect(started).toEqual(IDS);
  });

  it("identifies a read by its period, filters and comparison", () => {
    const window = {
      preset: "7d" as const,
      from: 1_000,
      to: 10_000,
      interval: "day" as const,
      timeZone: "UTC",
    };
    const comparison = {
      window: { ...window, from: 0, to: 1_000 },
      filters: { version: 1 as const, root: null },
    };
    const keys = [
      analysisReadKey(window, "empty", null),
      analysisReadKey({ ...window, to: 11_000 }, "empty", null),
      analysisReadKey(window, "other", null),
      analysisReadKey(window, "empty", comparison as never),
    ];
    expect(new Set(keys).size).toBe(4);
    expect(analysisReadKey({ ...window }, "empty", null)).toBe(keys[0]);
  });
});
