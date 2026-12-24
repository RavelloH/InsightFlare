import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPathDiagram } from "@/components/dashboard/site-pages/paths/path-diagram";
import { createPathMetricItems } from "@/components/dashboard/site-pages/paths/path-metrics";
import { PathsClientPage } from "@/components/dashboard/site-pages/paths/paths-client-page";
import { TimeZoneProvider } from "@/components/time-zone-provider";
import { fetchSessionPaths } from "@/lib/dashboard/client/data/session-paths";
import {
  fetchEventTypesTab,
  fetchOverviewPageCardTab,
} from "@/lib/dashboard/client/data/tabs";
import { getMessages } from "@/lib/i18n/messages";
import { MORE_STEPS, type SessionPathReport } from "@/lib/session-paths/report";

vi.mock("@/lib/dashboard/client/data/session-paths", () => ({
  fetchSessionPaths: vi.fn(),
}));
vi.mock("@/lib/dashboard/client/data/tabs", async (original) => ({
  ...(await original<object>()),
  fetchEventTypesTab: vi.fn(),
  fetchOverviewPageCardTab: vi.fn(),
}));

const messages = getMessages("en");
const labels = messages.sessionPaths;

const REPORT: SessionPathReport = {
  total: 20,
  started: 20,
  sessions: 10,
  averageSteps: 2.5,
  single: 3,
  direct: 2,
  flows: [
    { step: 1, source: "page:/", target: "page:/pricing", sessions: 5 },
    { step: 1, source: "page:/", target: null, sessions: 3 },
    { step: 1, source: "page:/", target: "", sessions: 2 },
    {
      step: 2,
      source: "page:/pricing",
      target: "event:custom:signup",
      sessions: 5,
    },
    { step: 2, source: "", target: null, sessions: 2 },
  ],
  paths: [
    {
      steps: ["page:/", "page:/pricing", "event:custom:signup"],
      more: true,
      sessions: 5,
    },
    { steps: ["page:/"], more: false, sessions: 3 },
  ],
  other: { paths: 2, sessions: 2 },
};

let container: HTMLDivElement;
let root: Root;

async function render() {
  await act(async () => {
    root.render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <LayerManagerProvider>
          <TooltipProvider>
            <TimeZoneProvider>
              <PathsClientPage
                locale="en"
                messages={messages}
                siteId="site-1"
                pathname="/en/app/team/site/paths"
              />
            </TimeZoneProvider>
          </TooltipProvider>
        </LayerManagerProvider>
      </QueryClientProvider>,
    );
  });
}
const shows = (text: string) =>
  vi.waitFor(async () => {
    await act(async () => {});
    expect(document.body.textContent).toContain(text);
  });
const lastRequest = () => vi.mocked(fetchSessionPaths).mock.lastCall![3];

beforeEach(() => {
  window.history.replaceState(null, "", "/en/app/team/site/paths");
  vi.mocked(fetchSessionPaths).mockResolvedValue(REPORT);
  vi.mocked(fetchOverviewPageCardTab).mockResolvedValue({
    items: [
      { label: "/orders/12", views: 2, visitors: 2 },
      { label: "/orders/13", views: 1, visitors: 1 },
    ],
  } as never);
  vi.mocked(fetchEventTypesTab).mockResolvedValue({
    items: [
      { label: "signup", eventKey: "custom:signup", kind: "custom", views: 1 },
    ],
  } as never);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe("paths page", () => {
  it("shows the numbers, the diagram and the common paths", async () => {
    await render();
    await shows("50%");
    expect(lastRequest()).toEqual({
      nodes: "pages",
      direction: "forward",
      steps: 5,
      start: null,
      end: null,
      mergeIds: true,
    });
    await shows("2 other paths");
    const rows = Array.from(
      container.querySelectorAll("tbody tr"),
      (row) => row.querySelector("td")!.textContent,
    );
    expect(rows).toEqual(["//pricingsignup…", "/", "2 other paths"]);
    const chart = container.querySelector(
      `svg[aria-label="${labels.diagram}"]`,
    )!;
    expect(chart.textContent).toContain("Step 110 (100%)");
    // Two of the seven sessions leave after the second step.
    expect(chart.textContent).toContain("Step 35 (50%)");
    expect(chart.textContent).toContain(labels.otherNodes);
    expect(chart.textContent).toContain(labels.forward.end);
  });

  it("reads its options from the address and ignores unknown ones", async () => {
    window.history.replaceState(
      null,
      "",
      "?nodes=both&direction=backward&steps=9&end=page:/orders/12&start=nothing",
    );
    await render();
    await shows("End: /orders/:id");
    expect(lastRequest()).toEqual({
      nodes: "both",
      direction: "backward",
      steps: 5,
      start: null,
      end: "page:/orders/:id",
      mergeIds: true,
    });
    expect(document.body.textContent).toContain(labels.passiveEvents);
  });

  it("offers each merged page once and writes the choice to the address", async () => {
    await render();
    await shows("50%");
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          `[aria-label^="${labels.start.anchor}: "]`,
        )!
        .click(),
    );
    await shows("signup");
    await shows("/orders/:id");
    const options = Array.from(
      document.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
    );
    expect(options.map((option) => option.textContent)).toEqual([
      labels.start.session,
      "/orders/:id",
      "signup",
    ]);
    await act(async () => options[1]!.click());
    await vi.waitFor(() =>
      expect(lastRequest().start).toBe("page:/orders/:id"),
    );
    expect(new URLSearchParams(window.location.search).get("start")).toBe(
      "page:/orders/:id",
    );
  });

  it("drops a merged start when addresses are kept", async () => {
    window.history.replaceState(
      null,
      "",
      "?start=page:/orders/:id&end=page:/orders/12",
    );
    await render();
    await shows("50%");
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(`[aria-label^="${labels.ids}"]`)!
        .click(),
    );
    await shows(labels.keepIds);
    await act(async () =>
      Array.from(
        document.querySelectorAll<HTMLElement>("button, [role=option]"),
      )
        .filter((item) => item.textContent === labels.keepIds)
        .at(-1)!
        .click(),
    );
    await vi.waitFor(() =>
      expect(lastRequest()).toMatchObject({
        start: null,
        end: "page:/orders/12",
        mergeIds: false,
      }),
    );
  });

  it("keeps the last report as it was until the next one is there", async () => {
    await render();
    await shows("50%");
    vi.mocked(fetchSessionPaths).mockReturnValue(new Promise(() => {}));
    await act(async () => {
      window.history.replaceState(null, "", "?end=event:custom:signup");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await vi.waitFor(() =>
      expect(lastRequest().end).toBe("event:custom:signup"),
    );
    const chart = container.querySelector(
      `svg[aria-label="${labels.diagram}"]`,
    )!;
    expect(chart.textContent).toContain(labels.forward.end);
    expect(chart.textContent).not.toContain(labels.noOtherStep);
  });

  it("does not show an exit after a chosen end", async () => {
    window.history.replaceState(null, "", "?end=event:custom:signup");
    await render();
    await shows("50%");
    const chart = container.querySelector(
      `svg[aria-label="${labels.diagram}"]`,
    )!;
    expect(chart.textContent).not.toContain(labels.forward.end);
    expect(chart.textContent).toContain(labels.noOtherStep);
  });

  it("says that it could not load", async () => {
    vi.mocked(fetchSessionPaths).mockRejectedValue(new Error("down"));
    await render();
    await shows(labels.loadFailed);
  });
});

describe("path diagram", () => {
  const names = {
    more: "more",
    single: "single",
    target: "target",
    node: (node: string) => node,
    other: "others",
    end: "end",
    step: String,
  };
  it("puts the end of backward paths on the right", () => {
    const { nodes, links, columnLabels, columnSessions } = createPathDiagram(
      REPORT.flows,
      "backward",
      names,
      (value, of) => [{ label: "", value: `${value}/${of}` }],
    );
    expect(columnLabels).toEqual(["3", "2", "1"]);
    expect(columnSessions).toEqual([5, 7, 10]);
    expect(links.map(({ details }) => details![0]!.value)).toEqual([
      "5/10",
      "3/10",
      "2/10",
      "5/5",
      "2/2",
    ]);
    const column = (id: string) => nodes.find((node) => node.id === id)!.column;
    expect(column("1:node:page:/")).toBe(2);
    for (const { source, target } of links)
      expect(column(target) - column(source)).toBe(1);
  });

  it("orders a step by size and keeps the colours of pages", () => {
    const { nodes } = createPathDiagram(
      [
        { step: 1, source: "a", target: "b", sessions: 9 },
        { step: 1, source: "b", target: "a", sessions: 4 },
        { step: 1, source: "b", target: null, sessions: 20 },
        { step: 1, source: "b", target: "", sessions: 30 },
      ],
      "forward",
      names,
      () => [],
    );
    const step = (column: number) =>
      nodes.filter((node) => node.column === column);
    expect(step(0).map(({ label }) => label)).toEqual(["b", "a"]);
    expect(step(1).map(({ label }) => label)).toEqual([
      "b",
      "a",
      "others",
      "end",
    ]);
    expect(step(0)[0]!.color).toBe(step(1)[0]!.color);
    expect(step(0)[0]!.color).not.toBe(step(0)[1]!.color);
  });

  it("puts a chosen end only into the last column", () => {
    const flows = [
      { step: 1, source: "a", target: "b", sessions: 5 },
      { step: 1, source: "a", target: null, sessions: 4 },
      { step: 2, source: "b", target: MORE_STEPS, sessions: 2 },
      { step: 2, source: "b", target: null, sessions: 3 },
    ];
    const target = { node: "goal", single: 1 };
    const forward = createPathDiagram(
      flows,
      "forward",
      names,
      () => [],
      target,
    );
    expect(forward.columnLabels).toEqual(["1", "2", "", "target"]);
    expect(forward.columnSessions).toEqual([9, 5, null, 10]);
    const placed = (diagram: typeof forward) =>
      diagram.nodes.map(({ label, column }) => [label, column]);
    expect(placed(forward)).toEqual([
      ["a", 0],
      ["b", 1],
      ["single", 0],
      ["more", 2],
      ["goal", 3],
    ]);
    const reached = forward.links.filter(({ target }) => target === "target");
    expect(reached.reduce((sum, { value }) => sum + value, 0)).toBe(10);
    // Without longer paths, there is no column for them.
    expect(
      createPathDiagram(flows.slice(0, 2), "forward", names, () => [], target)
        .columnLabels,
    ).toEqual(["1", "target"]);
    const backward = createPathDiagram(
      flows,
      "backward",
      names,
      () => [],
      target,
    );
    expect(backward.columnLabels).toEqual(["target", "", "2", "1"]);
    expect(placed(backward).at(-1)).toEqual(["goal", 0]);
    expect(
      createPathDiagram([], "forward", names, () => [], {
        node: "goal",
        single: 0,
      }).nodes,
    ).toEqual([]);
  });

  it("is empty without paths", () => {
    expect(createPathDiagram([], "forward", names, () => [])).toEqual({
      nodes: [],
      links: [],
      columnLabels: [],
      columnSessions: [],
    });
  });
});

describe("path metrics", () => {
  it("compares with the other period", () => {
    const items = createPathMetricItems({
      locale: "en",
      messages,
      start: false,
      end: false,
      report: REPORT,
      previous: { ...REPORT, sessions: 5, averageSteps: null },
      comparisonLabel: "Before",
    });
    expect(items.map(({ value }) => value)).toEqual([
      "10",
      "50%",
      "2.5",
      "30%",
    ]);
    expect(items[0]).toMatchObject({
      detail: "Before: 5",
      change: { value: "+100.0%", tone: "positive" },
    });
    expect(items[2]).toMatchObject({ detail: "Before: —", change: undefined });
    expect(items[3]!.change!.tone).toBe("neutral");
    const between = createPathMetricItems({
      locale: "en",
      messages,
      start: true,
      end: true,
      report: { ...REPORT, started: 40 },
      previous: null,
      comparisonLabel: "",
    });
    expect(between.map(({ id, value }) => [id, value])).toEqual([
      ["sessions", "10"],
      ["reached", "25%"],
      ["averageSteps", "2.5"],
      ["direct", "20%"],
    ]);
  });
});
