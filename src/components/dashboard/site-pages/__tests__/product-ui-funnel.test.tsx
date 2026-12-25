import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  FunnelVisualization,
  funnelVisualizationContract,
  funnelVisualizationFixtures,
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

  it("renders >=85% step labels inside the bar and <85% labels outside-right", async () => {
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
              metrics: { conversionRate: 0.85, dropOffRate: 0.15 },
            },
            {
              id: "step-3",
              label: "Purchase",
              metrics: { conversionRate: 0.42, dropOffRate: 0.506 },
            },
          ]}
        />,
      );
      await Promise.resolve();
    });

    const barLabels = Array.from(container.querySelectorAll("span")).filter(
      (el) => el.className.includes("text-[11px]"),
    );
    const hundredLabel = barLabels.find((el) => el.textContent === "100%");
    const eightyFiveLabel = barLabels.find((el) => el.textContent === "85%");
    const fortyTwoLabel = barLabels.find((el) => el.textContent === "42%");

    expect(hundredLabel?.className).toContain("text-primary-foreground");
    expect(hundredLabel?.style.right).toBe("0%");
    expect(eightyFiveLabel?.className).toContain("text-primary-foreground");
    expect(eightyFiveLabel?.style.right).toBe("15%");
    expect(fortyTwoLabel?.className).toContain("text-muted-foreground");
    expect(fortyTwoLabel?.style.left).toBe("42%");
  });
});
