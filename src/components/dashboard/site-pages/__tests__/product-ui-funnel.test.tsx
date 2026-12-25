import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  FunnelVisualization,
  funnelVisualizationContract,
  funnelVisualizationFixtures,
  shouldPlaceFunnelLabelInside,
} from "@insightflare/product-ui/funnel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// happy-dom cannot cancel native animations; motion falls back to JS animations without WAAPI.
vi.hoisted(() => {
  Reflect.deleteProperty(Element.prototype, "animate");
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

describe("FunnelVisualization fixtures", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders the showcase funnel with steps and summary", async () => {
    const showcase = funnelVisualizationFixtures.find(
      (fixture) => fixture.id === "funnel.showcase",
    );
    expect(showcase).toBeDefined();
    if (!showcase) return;
    await act(async () => {
      root.render(<FunnelVisualization {...showcase.props} />);
      await Promise.resolve();
    });
    const text = container.textContent ?? "";
    expect(text).toContain("Visited the docs");
    expect(text).toContain("Viewed the setup checklist");
    expect(text).toContain("Overall conversion");
    expect(text).toContain("converted sessions");
  });

  it("renders every contract fixture", () => {
    for (const fixture of funnelVisualizationFixtures) {
      expect(
        funnelVisualizationContract.renderFixture(fixture.id),
      ).not.toBeNull();
    }
  });

  it("decides inside vs outside label placement from available track width and label width", () => {
    // At 320px viewport, card track width is <=246px; 84.9% leaves ~37px right of bar
    // while "84.9%" + offset/padding needs ~49px, so it must render inside.
    expect(shouldPlaceFunnelLabelInside(0.849, "84.9%", 246, 35)).toBe(true);
    expect(shouldPlaceFunnelLabelInside(1, "100%", 246, 28)).toBe(true);
    expect(shouldPlaceFunnelLabelInside(0.42, "42%", 246, 21)).toBe(false);
    expect(shouldPlaceFunnelLabelInside(0, "0%", 246, 14)).toBe(false);

    // On a wider desktop track (600px), 84.9% leaves ~90px right of bar so it fits outside,
    // while 100% still renders inside.
    expect(shouldPlaceFunnelLabelInside(0.849, "84.9%", 600, 35)).toBe(false);
    expect(shouldPlaceFunnelLabelInside(1, "100%", 600, 28)).toBe(true);
  });

  it("places 84.9% inside on narrow tracks (246px) and outside on wide tracks (600px)", async () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    let mockTrackWidth = 246;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.className.includes("h-4 overflow-hidden bg-muted")) {
          return new DOMRect(0, 0, mockTrackWidth, 16);
        }
        if (this.hasAttribute("data-funnel-label-placement")) {
          const text = this.textContent ?? "";
          return new DOMRect(0, 0, Math.ceil(text.length * 7) + 4, 16);
        }
        return originalRect.call(this);
      });

    try {
      const renderFunnel = async () => {
        await act(async () => {
          root.render(
            <FunnelVisualization
              state="ready"
              locale="en-US"
              labels={{
                overallConversion: "Overall conversion",
                converted: "converted sessions",
              }}
              summary={{
                overallConversionRate: 0.42,
                convertedProgressions: 42,
                totalProgressions: 100,
              }}
              steps={[
                {
                  id: "step-1",
                  label: "Landing",
                  metrics: { conversionRate: 1, dropOffRate: 0 },
                },
                {
                  id: "step-2",
                  label: "Checkout",
                  metrics: { conversionRate: 0.849, dropOffRate: 0.151 },
                },
                {
                  id: "step-3",
                  label: "Purchase",
                  metrics: { conversionRate: 0.42, dropOffRate: 0.505 },
                },
              ]}
            />,
          );
          await Promise.resolve();
        });
      };

      await renderFunnel();
      const narrowLabels = Array.from(
        container.querySelectorAll<HTMLSpanElement>(
          "[data-funnel-label-placement]",
        ),
      );
      const narrowHundred = narrowLabels.find(
        (el) => el.textContent === "100%",
      );
      const narrow849 = narrowLabels.find((el) => el.textContent === "84.9%");
      const narrow42 = narrowLabels.find((el) => el.textContent === "42%");

      expect(narrowHundred?.dataset.funnelLabelPlacement).toBe("inside");
      expect(narrowHundred?.className).toContain("text-primary-foreground");
      expect(narrowHundred?.style.right).toBe("0%");

      expect(narrow849?.dataset.funnelLabelPlacement).toBe("inside");
      expect(narrow849?.className).toContain("text-primary-foreground");
      expect(narrow849?.style.right).toBe("15.100000000000009%");

      expect(narrow42?.dataset.funnelLabelPlacement).toBe("outside");
      expect(narrow42?.className).toContain("text-muted-foreground");
      expect(narrow42?.style.left).toBe("42%");

      // Re-mount at desktop width (600px): 84.9% now fits outside-right.
      await act(async () => root.unmount());
      root = createRoot(container);
      mockTrackWidth = 600;
      await renderFunnel();

      const wideLabels = Array.from(
        container.querySelectorAll<HTMLSpanElement>(
          "[data-funnel-label-placement]",
        ),
      );
      const wideHundred = wideLabels.find((el) => el.textContent === "100%");
      const wide849 = wideLabels.find((el) => el.textContent === "84.9%");
      expect(wideHundred?.dataset.funnelLabelPlacement).toBe("inside");
      expect(wide849?.dataset.funnelLabelPlacement).toBe("outside");
      expect(wide849?.className).toContain("text-muted-foreground");
    } finally {
      rectSpy.mockRestore();
    }
  });
});
