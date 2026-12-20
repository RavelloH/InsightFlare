import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetchAdminSites: vi.fn() }));

vi.mock("@/lib/dashboard-api/client/edge", () => ({
  fetchAdminSites: mocks.fetchAdminSites,
}));

import { createCardReadScheduler } from "@/components/dashboard/custom-dashboards/card-data";
import { DashboardGrid } from "@/components/dashboard/custom-dashboards/dashboard-grid";
import {
  definitionLabel,
  formatDefinitionValue,
} from "@/components/dashboard/custom-dashboards/format";
import { useCardReadState } from "@/components/dashboard/custom-dashboards/read-transport";
import { useSourceCatalog } from "@/components/dashboard/custom-dashboards/source-catalog";

describe("card read scheduler", () => {
  it("bounds active requests and skips cancelled queued work", async () => {
    const schedule = createCardReadScheduler(2);
    const controller = new AbortController();
    const cancelled = new AbortController();
    const started: number[] = [];
    const releases = new Map<number, () => void>();
    const read = (id: number) => () =>
      new Promise<number>((resolve) => {
        started.push(id);
        releases.set(id, () => resolve(id));
      });
    const first = schedule(controller.signal, read(1));
    const second = schedule(controller.signal, read(2));
    const third = schedule(cancelled.signal, read(3));
    const fourth = schedule(controller.signal, read(4));
    const rejected = expect(third).rejects.toMatchObject({
      name: "AbortError",
    });
    cancelled.abort();
    await rejected;
    await Promise.resolve();
    expect(started).toEqual([1, 2]);
    releases.get(1)?.();
    expect(await first).toBe(1);
    await vi.waitFor(() => expect(started).toEqual([1, 2, 4]));
    releases.get(2)?.();
    releases.get(4)?.();
    expect(await Promise.all([second, fourth])).toEqual([2, 4]);
  });
});

const roots: Root[] = [];

function renderHook<T>(hook: () => T) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const result = { current: undefined as T };
  function Probe() {
    result.current = hook();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  act(() => {
    root.render(
      createElement(QueryClientProvider, { client }, createElement(Probe)),
    );
  });
  return result;
}

async function flush() {
  for (let index = 0; index < 5; index++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
});

describe("dashboard grid read visibility", () => {
  it("prioritizes the first rows, activates nearby cards and pauses background reads without remounting", () => {
    let notify: IntersectionObserverCallback | undefined;
    const observe = vi.fn();
    const disconnect = vi.fn();
    const oldHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          notify = callback;
        }
        observe = observe;
        unobserve = vi.fn();
        disconnect = disconnect;
      },
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = vi.fn();
        disconnect = vi.fn();
      },
    );
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: false,
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    let mounted = 0;
    function Card() {
      const { ready } = useCardReadState();
      // Keep a stable instance marker across visibility transitions.
      const [instance] = useState(() => ++mounted);
      return createElement("span", {
        "data-ready": String(ready),
        "data-instance": String(instance),
      });
    }
    try {
      act(() =>
        root.render(
          createElement(DashboardGrid, {
            layout: {
              baseColumns: 6,
              overrides: {},
              items: Array.from({ length: 13 }, (_, i) => ({
                cardId: "c" + i,
                size: "cube" as const,
              })),
            },
            renderCard: () => createElement(Card),
          }),
        ),
      );
      const tile = (i: number) =>
        host.querySelector('[data-card-id="c' + i + '"]')!;
      const ready = (i: number) =>
        tile(i).firstElementChild?.getAttribute("data-ready");
      expect(observe).toHaveBeenCalledTimes(13);
      expect(ready(0)).toBe("true");
      expect(ready(12)).toBe("false");
      const instance =
        tile(12).firstElementChild?.getAttribute("data-instance");
      const entry = (i: number, isIntersecting: boolean) =>
        ({ target: tile(i), isIntersecting }) as IntersectionObserverEntry;
      act(() =>
        notify?.(
          [entry(0, false), entry(12, true)],
          {} as IntersectionObserver,
        ),
      );
      expect(ready(0)).toBe("false");
      expect(ready(12)).toBe("true");
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: true,
      });
      act(() => document.dispatchEvent(new Event("visibilitychange")));
      expect(ready(12)).toBe("false");
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: false,
      });
      act(() => document.dispatchEvent(new Event("visibilitychange")));
      expect(ready(12)).toBe("true");
      expect(tile(12).firstElementChild?.getAttribute("data-instance")).toBe(
        instance,
      );
    } finally {
      act(() => root.unmount());
      if (oldHidden) Object.defineProperty(document, "hidden", oldHidden);
      else Reflect.deleteProperty(document, "hidden");
      vi.unstubAllGlobals();
    }
    expect(disconnect).toHaveBeenCalled();
  });
});

describe("supporting hooks and helpers", () => {
  it("labels sources from the readable sites of each team", async () => {
    mocks.fetchAdminSites.mockResolvedValue([
      { id: "s1", name: "", domain: "a.test" },
      { id: "s2", name: "Shop", domain: "b.test" },
    ]);
    const result = renderHook(() =>
      useSourceCatalog("u", [{ id: "t1", name: "Team" }]),
    );
    await flush();
    const catalog = result.current;
    expect(catalog.sites.map((item) => item.name)).toEqual(["a.test", "Shop"]);
    expect(catalog.label({ type: "site", siteId: "s2" })).toBe("Shop");
    expect(catalog.label({ type: "site", siteId: "gone" })).toBe("gone");
    expect(catalog.label({ type: "team", teamId: "t1" })).toBe("Team");
    expect(catalog.label({ type: "team", teamId: "x" })).toBe("x");
    expect(catalog.label({ type: "sites", siteIds: ["s1", "s2"] })).toBe(
      "a.test + Shop",
    );
  });

  it("formats values by unit and falls back to ids for labels", () => {
    const definition = (unit: string) => ({ unit }) as never;
    expect(formatDefinitionValue("en", definition("ratio"), 0.5)).toBe("50.0%");
    expect(formatDefinitionValue("en", definition("decimal"), 1.239)).toBe(
      "1.24",
    );
    expect(
      formatDefinitionValue("en", definition("duration-ms"), 5_000),
    ).toMatch(/5/);
    expect(formatDefinitionValue("en", definition("latency-ms"), 241.4)).toBe(
      "241 ms",
    );
    expect(formatDefinitionValue("en", definition("latency-ms"), 2_604)).toBe(
      "2.60 s",
    );
    expect(formatDefinitionValue("en", undefined, 1_234.6)).toBe("1,235");
    expect(definitionLabel({ a: "A" }, "a")).toBe("A");
    expect(definitionLabel({}, "b")).toBe("b");
  });
});
