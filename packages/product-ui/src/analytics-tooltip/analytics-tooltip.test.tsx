import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AnalyticsTooltipProvider,
  AnalyticsTooltipTarget,
} from "./analytics-tooltip";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

async function render(element: ReactNode) {
  await act(async () => {
    root.render(element);
    await Promise.resolve();
  });
}

describe("AnalyticsTooltipTarget", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  it("keeps focus semantics on interactive children without adding redundant wrapper tab stops", async () => {
    await render(
      <LayerManagerProvider>
        <AnalyticsTooltipProvider retentionMode="target">
          <AnalyticsTooltipTarget
            contentKey="available"
            content={<span>Available cell details</span>}
          >
            <button type="button" aria-label="Cohort May 4: 80%">
              80%
            </button>
          </AnalyticsTooltipTarget>
          <AnalyticsTooltipTarget
            contentKey="unavailable"
            content={<span>Unavailable cell</span>}
          >
            <div aria-label="This cohort has not reached this period yet." />
          </AnalyticsTooltipTarget>
        </AnalyticsTooltipProvider>
      </LayerManagerProvider>,
    );

    const wrappers = Array.from(
      container.querySelectorAll<HTMLElement>("[data-analytics-tooltip-group]"),
    );
    expect(wrappers).toHaveLength(2);
    expect(wrappers[0]?.hasAttribute("tabindex")).toBe(false);
    expect(wrappers[1]?.hasAttribute("tabindex")).toBe(false);

    const cellButton = container.querySelector<HTMLButtonElement>("button");
    expect(cellButton).not.toBeNull();

    const rectSpy = vi
      .spyOn(wrappers[0]!, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(10, 20, 80, 32));

    try {
      await act(async () => {
        cellButton!.focus();
      });

      expect(document.activeElement).toBe(cellButton);
      expect(
        document.querySelector("[data-analytics-tooltip-content]")?.textContent,
      ).toContain("Available cell details");

      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
      });

      expect(
        document
          .querySelector("[data-analytics-tooltip-content]")
          ?.getAttribute("data-state"),
      ).not.toBe("delayed-open");

      // Pointer click on the child button toggles the tooltip open and closed
      await act(async () => {
        cellButton!.click();
      });
      expect(
        document.querySelector("[data-analytics-tooltip-content]")?.textContent,
      ).toContain("Available cell details");

      await act(async () => {
        cellButton!.click();
      });
      expect(
        document
          .querySelector("[data-analytics-tooltip-content]")
          ?.getAttribute("data-state"),
      ).not.toBe("instant-open");
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("supports explicit tabIndex={0} for otherwise non-focusable targets", async () => {
    await render(
      <LayerManagerProvider>
        <AnalyticsTooltipProvider retentionMode="target">
          <AnalyticsTooltipTarget
            tabIndex={0}
            contentKey="plain"
            content={<span>Plain timestamp detail</span>}
          >
            14:32:08.221
          </AnalyticsTooltipTarget>
        </AnalyticsTooltipProvider>
      </LayerManagerProvider>,
    );

    const wrapper = container.querySelector<HTMLElement>(
      "[data-analytics-tooltip-group]",
    );
    expect(wrapper?.getAttribute("tabindex")).toBe("0");

    const rectSpy = vi
      .spyOn(wrapper!, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(10, 20, 100, 24));

    try {
      await act(async () => {
        wrapper!.focus();
      });
      expect(document.activeElement).toBe(wrapper);
      expect(
        document.querySelector("[data-analytics-tooltip-content]")?.textContent,
      ).toContain("Plain timestamp detail");
    } finally {
      rectSpy.mockRestore();
    }
  });
});
