import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { productUiLabels } from "../labels";
import {
  OverviewMetricsView,
  type OverviewMetricsViewProps,
} from "./overview-metrics-view";
import {
  overviewMetricsContract,
  overviewMetricsFixtures,
} from "./overview-metrics-view.contract";

// happy-dom cannot cancel native animations; motion falls back to JS animations without WAAPI.
vi.hoisted(() => {
  Reflect.deleteProperty(Element.prototype, "animate");
});

// Happy DOM lacks the upgraded NumberFlow custom element lifecycle.
// Verify the view's numeric props and reconciliation here; Chromium exercises
// the real animation implementation.
vi.mock("@insightflare/ui/animated-number", () => ({
  AnimatedNumber: ({
    value,
    locales,
    format,
    prefix,
    suffix,
  }: {
    value: number;
    locales?: string;
    format?: Intl.NumberFormatOptions;
    prefix?: string;
    suffix?: string;
  }) => (
    <span data-animated-number>
      {prefix}
      {new Intl.NumberFormat(locales, format).format(value)}
      {suffix}
    </span>
  ),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

async function render(props: OverviewMetricsViewProps) {
  await act(async () => {
    root.render(<OverviewMetricsView {...props} />);
    await Promise.resolve();
  });
}

const ready = overviewMetricsFixtures[0].props;
const loading = overviewMetricsFixtures[1].props;

describe("OverviewMetricsView", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders every metric label, value, and change rate", async () => {
    await render(ready);
    const text = container.textContent ?? "";
    for (const label of Object.values(ready.labels)) {
      expect(text).toContain(label);
    }
    expect(text).toContain("126,408");
    expect(
      container.querySelector('[data-change-rate="+12.4%"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-change-rate="-3.2%"]'),
    ).not.toBeNull();
  });

  it("keeps a multipart duration in one fixed-height value slot, separate from its delta", async () => {
    await render({
      ...ready,
      items: ready.items.map((item) =>
        item.key === "avgDuration"
          ? {
              ...item,
              realtimeNumberKey: "duration-generation",
              valueNode: (
                <>
                  <span>2</span>m <span>14</span>s
                </>
              ),
            }
          : item,
      ),
    });
    const metric = container.querySelector("#overview-metric-avgDuration");
    const slot = metric?.querySelector('[data-slot="overview-metric-value"]');
    expect(slot?.textContent).toBe("2m 14s");
    expect(slot?.className).toContain("h-6");
    expect(slot?.className).toContain("items-center");
    expect(slot?.className).toContain("gap-0");
    expect(slot?.parentElement?.children).toHaveLength(2);
    expect(slot?.nextElementSibling?.className).toContain("font-mono");
  });
  it("treats a falling lower-is-better metric as an improvement", async () => {
    await render(ready);
    const bounce = container.querySelector('[data-change-rate="-3.2%"]');
    const views = container.querySelector('[data-change-rate="+12.4%"]');
    expect(bounce?.className).toContain("text-metric-positive");
    expect(views?.className).toContain("text-metric-positive");
  });

  it("updates the animated comparison rate without replacing the metric line", async () => {
    const live = {
      ...ready,
      items: ready.items.map((item) => ({
        ...item,
        realtimeNumberKey: "generation-a",
      })),
    };
    await render(live);
    const metric = container.querySelector("#overview-metric-views");
    const rate = metric?.querySelector("[data-change-rate]");
    const flow = rate?.querySelector("[data-animated-number]");
    expect(rate?.getAttribute("data-change-rate")).toBe("+12.4%");
    expect(flow).not.toBeNull();
    await render({
      ...ready,
      items: live.items.map((item) =>
        item.key === "views" ? { ...item, delta: -0.04 } : item,
      ),
    });
    expect(metric?.querySelector("[data-change-rate]")).toBe(rate);
    expect(rate?.querySelector("[data-animated-number]")).toBe(flow);
    expect(rate?.getAttribute("data-change-rate")).toBe("-0.0%");
    expect(rate?.className).toContain("text-metric-negative");
    expect(flow?.textContent).toBe("-0.0%");
  });
  it("does not mount NumberFlow for ordinary query updates, even with numeric and duration props", async () => {
    const snapshot = {
      ...ready,
      items: ready.items.map((item) => ({
        ...item,
        number: 100,
        valueNode: <span data-animated-number>unused</span>,
      })),
    };
    await render(snapshot);
    expect(container.querySelectorAll("[data-animated-number]")).toHaveLength(
      0,
    );
    expect(
      container.querySelectorAll('[data-overview-number-mode="static"]'),
    ).toHaveLength(6);
    await render({
      ...snapshot,
      items: snapshot.items.map((item) => ({
        ...item,
        number: 200,
        value: "200",
        delta: 20,
      })),
    });
    expect(container.querySelectorAll("[data-animated-number]")).toHaveLength(
      0,
    );
    expect(
      container.querySelector(
        "#overview-metric-views [data-slot=overview-metric-value]",
      )?.textContent,
    ).toBe("200");
    expect(
      container.querySelector("#overview-metric-views [data-change-rate]")
        ?.textContent,
    ).toBe("+20.0%");
  });
  it("retains live NumberFlow only in the same epoch and remounts on a new baseline", async () => {
    const props = (key: string | undefined, value: number) => ({
      ...ready,
      items: ready.items.map((item) =>
        item.key === "views"
          ? {
              ...item,
              realtimeNumberKey: key,
              number: value,
              value: String(value),
            }
          : item,
      ),
    });
    const valueFlow = () =>
      container.querySelector(
        "#overview-metric-views [data-slot=overview-metric-value] [data-animated-number]",
      );
    await render(props(undefined, 10));
    const line = container.querySelector(
      "#overview-metric-views [data-overview-number-mode]",
    );
    const transition = line?.parentElement;
    expect(line?.getAttribute("data-overview-number-mode")).toBe("static");
    expect(valueFlow()).toBeNull();
    await render(props("generation-a", 10));
    expect(
      container.querySelector(
        "#overview-metric-views [data-overview-number-mode]",
      ),
    ).toBe(line);
    expect(line?.parentElement).toBe(transition);
    expect(line?.getAttribute("data-overview-number-mode")).toBe("realtime");
    const first = valueFlow();
    expect(first?.textContent).toBe("10");
    await render(props("generation-a", 11));
    expect(valueFlow()).toBe(first);
    expect(first?.textContent).toBe("11");
    expect(
      container.querySelectorAll('[data-overview-number-mode="realtime"]'),
    ).toHaveLength(1);
    await render(props("generation-b", 200));
    expect(
      container.querySelector(
        "#overview-metric-views [data-overview-number-mode]",
      ),
    ).toBe(line);
    expect(line?.parentElement).toBe(transition);
    expect(valueFlow()).not.toBe(first);
    expect(valueFlow()?.textContent).toBe("200");
    expect(first?.textContent).toBe("11");
    await render(props(undefined, 300));
    expect(
      container.querySelector(
        "#overview-metric-views [data-overview-number-mode]",
      ),
    ).toBe(line);
    expect(line?.parentElement).toBe(transition);
    expect(valueFlow()).toBeNull();
    expect(container.querySelectorAll("[data-animated-number]")).toHaveLength(
      0,
    );
    expect(
      container.querySelector(
        "#overview-metric-views [data-slot=overview-metric-value]",
      )?.textContent,
    ).toBe("300");
  });
  it("reserves six identical line boxes in loading and ready states without measuring height", async () => {
    await render(loading);
    const slots = () => [
      ...container.querySelectorAll('[data-slot="overview-metric-line"]'),
    ];
    const initial = slots();
    expect(initial).toHaveLength(6);
    expect(initial.every((slot) => slot.className.includes("h-6"))).toBe(true);
    expect(initial.every((slot) => slot.className.includes("shrink-0"))).toBe(
      true,
    );
    expect(container.querySelector('[data-slot="auto-resizer"]')).toBeNull();
    await render(ready);
    expect(slots()).toEqual(initial);
    expect(container.querySelector('[data-slot="auto-resizer"]')).toBeNull();
  });
  it("transitions through a shared loader even on a cache-only report change", async () => {
    await render({ ...ready, reportKey: "a" });
    await render({
      ...ready,
      reportKey: "b",
      items: ready.items.map((item) => ({ ...item, value: "new report" })),
    });
    expect(
      container.querySelectorAll('[data-slot="overview-metric-loading"]'),
    ).toHaveLength(6);
    // React flushes the shared timer update at the end of act; the exit
    // animation starts after that commit. Wait for both distinct phases.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 380));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(
      container.querySelectorAll('[data-slot="overview-metric-loading"]'),
    ).toHaveLength(0);
    expect(
      container.querySelectorAll('[data-overview-number-mode="static"]'),
    ).toHaveLength(6);
    expect(
      container.querySelector(
        "#overview-metric-views [data-slot=overview-metric-value]",
      )?.textContent,
    ).toBe("new report");
  });
  it("settles on the latest result after rapid loading and report changes", async () => {
    await render({ ...ready, reportKey: "a" });
    await render({ ...ready, reportKey: "b", loading: true });
    await render({ ...ready, reportKey: "b" });
    await render({ ...ready, reportKey: "c", loading: true });
    await render({ ...ready, reportKey: "a" });
    await render({
      ...ready,
      reportKey: "c",
      items: ready.items.map((item) => ({ ...item, value: "latest" })),
    });
    // React flushes the shared timer update at the end of act; the exit
    // animation starts after that commit. Wait for both distinct phases.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 380));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(
      container.querySelectorAll('[data-slot="overview-metric-loading"]'),
    ).toHaveLength(0);
    expect(
      container.querySelectorAll('[data-overview-number-mode="static"]'),
    ).toHaveLength(6);
    expect(
      container.querySelector(
        "#overview-metric-views [data-slot=overview-metric-value]",
      )?.textContent,
    ).toBe("latest");
  });
  it("hides values while loading", async () => {
    await render(loading);
    expect(container.textContent).not.toContain("126,408");
    expect(container.textContent).toContain(ready.labels.views);
  });

  it("omits the change rate when the delta is unavailable", async () => {
    await render({
      ...ready,
      items: ready.items.map((item) => ({ ...item, delta: null })),
    });
    expect(container.textContent).toContain("126,408");
    expect(container.textContent).not.toContain("%+");
    expect(container.textContent).not.toContain("+12.4%");
  });

  it("renders localized labels supplied by the generated dictionary", async () => {
    await render({ ...ready, labels: productUiLabels.zh.overviewMetrics });
    expect(container.textContent).toContain("浏览量");
    expect(container.textContent).not.toContain("Views");
  });

  it("renders each contract fixture", async () => {
    for (const fixture of overviewMetricsFixtures) {
      expect(overviewMetricsContract.renderFixture(fixture.id)).not.toBeNull();
    }
    expect(overviewMetricsContract.renderFixture("missing")).toBeNull();
  });
});
