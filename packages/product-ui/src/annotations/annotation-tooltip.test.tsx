import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTrafficPairChartData } from "../charts/traffic-pair-chart";
import { AnnotationTooltip } from "./annotation-tooltip";
import { ChartAnnotationLayer } from "./chart-annotation-layer";

const items = [
  {
    id: "a",
    title: "Release",
    description: "Published new analytics",
    occurredAt: 100,
  },
  {
    id: "b",
    title: "Incident",
    description: "Resolved later",
    occurredAt: 101,
  },
];
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
async function render(element: React.ReactNode) {
  await act(async () =>
    root.render(
      <LayerManagerProvider>
        <TooltipProvider>{element}</TooltipProvider>
      </LayerManagerProvider>,
    ),
  );
}
async function waitTooltip() {
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(
      document.querySelector("[data-annotation-tooltip]")?.textContent,
    ).toContain("Published new analytics");
  });
  return document.querySelector("[data-annotation-tooltip]")!;
}
describe("annotation UI tooltip", () => {
  it("opens the portal tooltip when hovering the SVG line and exposes grouped details", async () => {
    await render(
      <svg>
        <ChartAnnotationLayer
          annotations={items}
          range={{ from: 0, to: 200 }}
          offset={{ left: 0, top: 0, width: 200, height: 100 }}
          numeric
          xAxisMap={{ "0": { scale: (t: number) => t } }}
          formatTime={() => "2026-11-30 09:00 UTC+09:00"}
        />
      </svg>,
    );
    const trigger = host.querySelector("[data-annotation-trigger]")!;
    expect(trigger.getAttribute("data-slot")).toBe("tooltip-trigger");
    expect(trigger.querySelector("title")).toBeNull();
    const line = trigger.querySelector('[pointer-events="stroke"]')!;
    await act(async () => {
      line.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerType: "mouse",
          clientX: 100,
          clientY: 20,
        }),
      );
    });
    const tooltip = await waitTooltip();
    expect(tooltip.textContent).toContain("Incident");
    expect(tooltip.textContent).toContain("UTC+09:00");
    expect(tooltip.closest('[data-slot="tooltip-content"]')).not.toBeNull();
    expect(tooltip.closest("[data-layer-page-floating-host]")).not.toBeNull();
  });
  it("supports keyboard focus on the HTML cohort trigger", async () => {
    await render(
      <AnnotationTooltip items={items}>
        <button type="button" data-annotation-trigger="">
          +2
        </button>
      </AnnotationTooltip>,
    );
    const trigger = host.querySelector("button")!;
    await act(async () => {
      trigger.focus();
    });
    await waitTooltip();
    await act(async () => {
      trigger.blur();
    });
    expect(trigger.getAttribute("data-state")).toBe("closed");
  });
  it("opens a hidden colliding annotation tooltip on touch tap and dismisses on outside tap, second tap, or Escape", async () => {
    const narrowAnnotations = [
      {
        id: "promo",
        title: "Promo launch",
        description: "First campaign",
        occurredAt: 260,
      },
      {
        id: "pricing",
        title: "Pricing update",
        description: "Hidden label event",
        occurredAt: 295,
      },
    ];
    await render(
      <div>
        <button type="button" data-outside-target="">
          Outside
        </button>
        <svg>
          <ChartAnnotationLayer
            annotations={narrowAnnotations}
            range={{ from: 100, to: 400 }}
            offset={{ left: 20, top: 10, width: 280, height: 180 }}
            numeric
            xAxisMap={{ "0": { scale: (t: number) => t } }}
          />
        </svg>
      </div>,
    );
    const triggers = host.querySelectorAll("[data-annotation-trigger]");
    expect(triggers).toHaveLength(2);
    const hiddenLabelTrigger = triggers[1]!;
    // Confirm the colliding second annotation's visible SVG <text> label is hidden.
    expect(hiddenLabelTrigger.querySelector("text")).toBeNull();
    const hitLine = hiddenLabelTrigger.querySelector(
      '[pointer-events="stroke"]',
    )!;

    const tap = async (target: Element) => {
      await act(async () => {
        target.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            pointerType: "touch",
            clientX: 295,
            clientY: 40,
          }),
        );
        target.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            pointerType: "touch",
            clientX: 295,
            clientY: 40,
          }),
        );
        target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    };

    // First tap opens and pins the tooltip so touch users can read the hidden label.
    await tap(hitLine);
    await vi.waitFor(async () => {
      await act(async () => {});
      const tooltip = document.querySelector("[data-annotation-tooltip]");
      expect(tooltip?.textContent).toContain("Pricing update");
      expect(tooltip?.textContent).toContain("Hidden label event");
    });

    // Tapping inside the tooltip content keeps it open.
    const tooltipContent = document.querySelector("[data-annotation-tooltip]")!;
    await act(async () => {
      tooltipContent.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerType: "touch",
        }),
      );
    });
    expect(hiddenLabelTrigger.getAttribute("data-state")).not.toBe("closed");

    // Tapping outside dismisses the touch-pinned tooltip.
    const outside = host.querySelector("[data-outside-target]")!;
    await act(async () => {
      outside.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerType: "touch",
        }),
      );
    });
    expect(hiddenLabelTrigger.getAttribute("data-state")).toBe("closed");

    // Tapping the same trigger twice toggles open then closed.
    await tap(hitLine);
    expect(hiddenLabelTrigger.getAttribute("data-state")).not.toBe("closed");
    await tap(hitLine);
    expect(hiddenLabelTrigger.getAttribute("data-state")).toBe("closed");

    // Pressing Escape dismisses a touch-pinned tooltip.
    await tap(hitLine);
    expect(hiddenLabelTrigger.getAttribute("data-state")).not.toBe("closed");
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(hiddenLabelTrigger.getAttribute("data-state")).toBe("closed");
  });
  it("retains the true start of downsampled traffic buckets", () => {
    const points = [0, 1, 2, 3].map((i) => ({
      timestampMs: i * 3600000,
      views: 2,
      visitors: 1,
    }));
    const result = createTrafficPairChartData(
      points,
      "hour",
      "UTC",
      2,
      undefined,
      true,
    );
    expect(result.map((p) => [p.bucketStartMs, p.timestampMs])).toEqual([
      [0, 3600000],
      [7200000, 10800000],
    ]);
    expect(result.map((p) => p.views)).toEqual([4, 4]);
  });
});
