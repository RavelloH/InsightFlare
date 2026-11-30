import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useHeaderComparison } from "@/components/dashboard/custom-dashboards/header-comparison";
import {
  DISTRIBUTION_COLORS,
  distributionColor,
  OTHER_COLOR,
  SINGLE_SERIES_COLOR,
  sourceColors,
} from "@/components/dashboard/custom-dashboards/palette";
import { useFitCount } from "@/components/dashboard/custom-dashboards/use-fit-count";
import {
  headerIcon,
  VISUALIZATION_ICONS,
} from "@/components/dashboard/custom-dashboards/visualization-icons";
import { VISUALIZATION_TYPES } from "@/lib/custom-dashboards/contract/config";
import { replaceUrlWithoutNavigation } from "@/lib/dashboard/client/history";
import type { AppMessages } from "@/lib/i18n/messages";

describe("header comparison", () => {
  it("tracks comparison state and labels on URL changes without remounting", () => {
    const previous = window.location.href;
    const host = document.createElement("div");
    const root = createRoot(host);
    const messages = {
      dashboardHeader: {
        previousPeriod: "Previous period",
        compareButton: "Compare",
      },
    } as AppMessages;
    function Probe() {
      const state = useHeaderComparison(messages);
      return createElement(
        "span",
        { "data-active": String(state.active) },
        state.label,
      );
    }
    const set = (search: string) =>
      act(() => replaceUrlWithoutNavigation("/" + search));
    const expectState = (active: boolean, label: string) => {
      expect(host.firstElementChild?.getAttribute("data-active")).toBe(
        String(active),
      );
      expect(host.textContent).toBe(label);
    };
    try {
      set("");
      act(() => root.render(createElement(Probe)));
      expectState(false, "Compare");
      set("?compare=previous");
      expectState(true, "Previous period");
      set("?compare=previous&compareFilter[page.path]=/docs");
      expectState(true, "Compare");
      set("?compare=same&compareFilter[page.path]=/docs");
      expectState(true, "Compare");
      set("?compare=same");
      expectState(false, "Compare");
    } finally {
      act(() => root.unmount());
      replaceUrlWithoutNavigation(previous);
    }
  });
});

describe("visualization icons", () => {
  it("has an icon for every visualization", () => {
    for (const type of VISUALIZATION_TYPES)
      expect(VISUALIZATION_ICONS[type]).toBeTruthy();
  });

  it("leaves KPI tiles and text without a header icon", () => {
    expect(headerIcon("metric")).toBeNull();
    expect(headerIcon("metric-list")).toBeNull();
    expect(headerIcon("text")).toBeNull();
    expect(headerIcon("ranking")).toBe(VISUALIZATION_ICONS.ranking);
  });
});

describe("useFitCount", () => {
  let container: HTMLDivElement;
  let root: Root;
  let observed: ((entries: { contentRect: { height: number } }[]) => void)[];
  let height = 0;
  const original = globalThis.ResizeObserver;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    observed = [];
    height = 0;
    globalThis.ResizeObserver = class {
      constructor(
        callback: (entries: { contentRect: { height: number } }[]) => void,
      ) {
        observed.push(callback);
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => ({ height }) as DOMRect,
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    globalThis.ResizeObserver = original;
    vi.restoreAllMocks();
  });

  function Probe({ max }: { max?: number }) {
    const [ref, count] = useFitCount<HTMLDivElement>(32, 4, max);
    return createElement("div", { ref, "data-count": count });
  }
  const count = () =>
    Number(container.querySelector("div")?.getAttribute("data-count"));

  it("starts from the fallback until measured", () => {
    act(() => root.render(createElement(Probe)));
    expect(count()).toBe(4);
  });

  it("fits whole rows, at least one and at most the cap", () => {
    height = 200;
    act(() => root.render(createElement(Probe, { max: 5 })));
    expect(count()).toBe(5);
    act(() => observed[0]?.([{ contentRect: { height: 100 } }]));
    expect(count()).toBe(3);
    act(() => observed[0]?.([{ contentRect: { height: 10 } }]));
    expect(count()).toBe(1);
    // An unlaid-out element keeps the last count.
    act(() => observed[0]?.([{ contentRect: { height: 0 } }]));
    expect(count()).toBe(1);
  });

  it("measures once when ResizeObserver is unavailable", () => {
    globalThis.ResizeObserver = undefined as unknown as typeof ResizeObserver;
    height = 96;
    act(() => root.render(createElement(Probe)));
    expect(count()).toBe(3);
  });
});

describe("palette", () => {
  it("shades shares with the green scale and greys out the remainder", () => {
    expect(distributionColor(0, false)).toBe(DISTRIBUTION_COLORS[0]);
    expect(distributionColor(DISTRIBUTION_COLORS.length, false)).toBe(
      DISTRIBUTION_COLORS[0],
    );
    expect(distributionColor(2, true)).toBe(OTHER_COLOR);
  });

  it("keeps sources on distinct greens, then falls back to the gradient", () => {
    expect(sourceColors(0)).toEqual([SINGLE_SERIES_COLOR]);
    expect(sourceColors(1)).toEqual([SINGLE_SERIES_COLOR]);
    const two = sourceColors(2);
    expect(two).toEqual(["var(--color-chart-4)", "var(--color-chart-1)"]);
    expect(two.every((color) => color.includes("--color-chart-"))).toBe(true);
    const many = sourceColors(7);
    expect(many).toHaveLength(7);
    expect(new Set(many).size).toBe(7);
  });
});
