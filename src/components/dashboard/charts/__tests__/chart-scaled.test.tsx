import { act } from "react";
import { createRoot } from "react-dom/client";
import { ChartContainer, ScaledCharts } from "@insightflare/ui/chart";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it("draws a chart under a scale at its layout size from the start", async () => {
  // Laid out at 400 by 200, and shown at 70% of that.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 280, 140),
  );
  const sizes: string[] = [];
  function Plot({ width = 0, height = 0 }) {
    sizes.push(`${width}x${height}`);
    return null;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <ScaledCharts>
        <ChartContainer>
          <Plot />
        </ChartContainer>
      </ScaledCharts>,
    ),
  );
  expect(new Set(sizes)).toEqual(new Set(["400x200"]));
  await act(async () => root.unmount());
});
