import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MotionGlobalConfig } from "motion/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CountryHealthRow } from "@/components/dashboard/site-pages/performance/model";
import { getMessages } from "@/lib/i18n/messages";

import { PerformanceHealthMapCard } from "./health-map";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
MotionGlobalConfig.skipAnimations = true;

const MOCK_WORLD_GEOJSON = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: "840",
      properties: { iso_a2: "US", name: "United States" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [-120, 30],
            [-80, 30],
            [-80, 50],
            [-120, 50],
            [-120, 30],
          ],
        ],
      },
    },
    {
      type: "Feature",
      id: "276",
      properties: { iso_a2: "DE", name: "Germany" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [6, 47],
            [15, 47],
            [15, 55],
            [6, 55],
            [6, 47],
          ],
        ],
      },
    },
    {
      type: "Feature",
      id: "392",
      properties: { iso_a2: "JP", name: "Japan" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [130, 31],
            [145, 31],
            [145, 45],
            [130, 45],
            [130, 31],
          ],
        ],
      },
    },
  ],
};

function makeCountryRow(
  overrides: Partial<CountryHealthRow> & {
    country: string;
    label: string;
  },
): CountryHealthRow {
  return {
    key: overrides.country,
    iconName: null,
    views: overrides.samples ?? 100,
    samples: 100,
    score: 92,
    value: 92,
    status: "great",
    comparisonViews: 0,
    comparisonSamples: 0,
    comparisonValue: null,
    comparisonScore: null,
    comparisonStatus: "none",
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

async function render(element: ReactNode) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>{element}</QueryClientProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("PerformanceHealthMapCard", () => {
  const messages = getMessages("en");
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify(MOCK_WORLD_GEOJSON), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ) as typeof fetch;
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
    globalThis.fetch = originalFetch;
  });

  it("uses role=group with roving tabindex and arrow-key navigation instead of role=img", async () => {
    const countries = [
      makeCountryRow({
        country: "US",
        label: "United States",
        samples: 120,
        score: 92,
        status: "great",
      }),
      makeCountryRow({
        country: "DE",
        label: "Germany",
        samples: 64,
        score: 78,
        status: "needs-improvement",
      }),
    ];

    await render(
      <PerformanceHealthMapCard
        locale="en"
        messages={messages}
        activePanel="score"
        countries={countries}
      />,
    );

    const mapSvg = container.querySelector<SVGSVGElement>('svg[role="group"]');
    expect(mapSvg).not.toBeNull();
    expect(container.querySelector('svg[role="img"]')).toBeNull();

    const paths = Array.from(
      mapSvg!.querySelectorAll<SVGPathElement>('path[role="button"]'),
    );
    expect(paths).toHaveLength(3);

    const tabStops = paths.filter((p) => p.getAttribute("tabindex") === "0");
    expect(tabStops).toHaveLength(1);
    expect(tabStops[0]?.getAttribute("aria-label")).toBe("United States");

    // Focus US, then ArrowRight to DE (the next country with data)
    await act(async () => {
      tabStops[0]!.focus();
    });
    expect(document.activeElement).toBe(tabStops[0]);
    expect(
      container.querySelector("[data-performance-country-toolbar]")
        ?.textContent,
    ).toContain("United States");

    await act(async () => {
      tabStops[0]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
    });
    const germanyPath = paths.find(
      (p) => p.getAttribute("aria-label") === "Germany",
    );
    expect(document.activeElement).toBe(germanyPath);
    expect(
      container.querySelector("[data-performance-country-toolbar]")
        ?.textContent,
    ).toContain("Germany");
  });

  it("derives selected country metrics from the latest countryMap when filters or range refresh", async () => {
    const initialCountries = [
      makeCountryRow({
        country: "US",
        label: "United States",
        samples: 120,
        score: 92,
        status: "great",
      }),
      makeCountryRow({
        country: "DE",
        label: "Germany",
        samples: 64,
        score: 78,
        status: "needs-improvement",
      }),
    ];

    await render(
      <PerformanceHealthMapCard
        locale="en"
        messages={messages}
        activePanel="score"
        countries={initialCountries}
      />,
    );

    const usPath = container.querySelector<SVGPathElement>(
      'svg[role="group"] path[aria-label="United States"]',
    );
    expect(usPath).not.toBeNull();

    await act(async () => {
      usPath!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const toolbar = () =>
      container.querySelector<HTMLElement>(
        "[data-performance-country-toolbar]",
      );
    expect(usPath!.getAttribute("aria-pressed")).toBe("true");
    expect(toolbar()?.textContent).toContain("United States");
    expect(toolbar()?.textContent).toContain("120");
    expect(toolbar()?.textContent).toContain("92");

    // Simulate a range/filter refresh updating US metrics while US stays selected
    const updatedCountries = [
      makeCountryRow({
        country: "US",
        label: "United States",
        samples: 45,
        score: 61,
        status: "needs-improvement",
      }),
      makeCountryRow({
        country: "DE",
        label: "Germany",
        samples: 88,
        score: 95,
        status: "great",
      }),
    ];

    await render(
      <PerformanceHealthMapCard
        locale="en"
        messages={messages}
        activePanel="score"
        countries={updatedCountries}
      />,
    );

    expect(usPath!.getAttribute("aria-pressed")).toBe("true");
    expect(toolbar()?.textContent).toContain("United States");
    expect(toolbar()?.textContent).toContain("45");
    expect(toolbar()?.textContent).toContain("61");
    expect(toolbar()?.textContent).not.toContain("120");
    expect(toolbar()?.textContent).not.toContain("92");

    // Simulate a filter that removes US from countryMap
    await render(
      <PerformanceHealthMapCard
        locale="en"
        messages={messages}
        activePanel="score"
        countries={[updatedCountries[1]!]}
      />,
    );

    expect(toolbar()?.textContent).toContain("United States");
    expect(toolbar()?.textContent).toContain("0");
    expect(toolbar()?.textContent).toContain("-");
    expect(toolbar()?.textContent).not.toContain("45");
    expect(toolbar()?.textContent).not.toContain("61");
  });
});
