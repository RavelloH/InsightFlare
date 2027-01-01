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
import { createFunnel } from "@/lib/dashboard/client/data/funnels";
import { fetchSessions } from "@/lib/dashboard/client/data/index";
import { fetchSessionPaths } from "@/lib/dashboard/client/data/session-paths";
import {
  fetchEventTypesTab,
  fetchOverviewPageCardTab,
} from "@/lib/dashboard/client/data/tabs";
import { analyticsFilterRegistry, parseFilterDsl } from "@/lib/filter-contract";
import { getMessages } from "@/lib/i18n/messages";
import {
  funnelStepAnchor,
  pathNodeFilterDsl,
  pathsAfterFunnelStep,
} from "@/lib/session-paths/funnel";
import { MORE_STEPS, type SessionPathReport } from "@/lib/session-paths/report";

vi.mock("@/lib/dashboard/client/data/session-paths", () => ({
  fetchSessionPaths: vi.fn(),
}));
vi.mock("@/lib/dashboard/client/data/funnels", () => ({
  createFunnel: vi.fn(),
}));
vi.mock("@/lib/dashboard/client/data/index", async (original) => ({
  ...(await original<object>()),
  fetchSessions: vi.fn(() => new Promise(() => {})),
}));
vi.mock("@/lib/router", async (original) => ({
  ...(await original<object>()),
  useRouter: () => ({ push: vi.fn() }),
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

async function render(canManage = false) {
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
                canManage={canManage}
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
      missed: false,
      mergeIds: true,
      directories: 0,
      exclude: [],
      through: [],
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
      missed: false,
      mergeIds: true,
      directories: 0,
      exclude: [],
      through: [],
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

  const choose = async (select: string, option: string) => {
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(`[aria-label^="${select}"]`)!
        .click(),
    );
    await shows(option);
    await act(async () =>
      Array.from(
        document.querySelectorAll<HTMLElement>("button, [role=option]"),
      )
        .filter((item) => item.textContent === option)
        .at(-1)!
        .click(),
    );
  };

  it("merges directories, and drops what is only in others", async () => {
    window.history.replaceState(
      null,
      "",
      `?start=page:/blog/*&end=page:/docs/a/b&directories=1&missed=1&exclude=${encodeURIComponent('["page:/docs/*"]')}`,
    );
    await render();
    await shows("End: /docs/*");
    expect(lastRequest()).toMatchObject({
      start: "page:/blog/*",
      missed: true,
      directories: 1,
      // It makes no difference for the end.
      exclude: [],
    });
    await shows(labels.directoriesNotice);
    await choose(labels.directories, "Merge by directory, level 2");
    await vi.waitFor(() =>
      expect(lastRequest()).toMatchObject({
        start: null,
        end: "page:/docs/a/*",
        missed: true,
        directories: 2,
        exclude: [],
      }),
    );
  });

  it("switches to the sessions that miss the end", async () => {
    await render();
    await shows("50%");
    expect(
      container.querySelector(`[aria-label^="${labels.outcome}"]`),
    ).toBeNull();
    await act(async () => {
      window.history.replaceState(
        null,
        "",
        "?start=page:/&end=page:/signup&through=[[2,null]]",
      );
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(
        container.querySelector(`[aria-label^="${labels.outcome}"]`),
      ).not.toBeNull();
    });
    await choose(labels.outcome, labels.missedEnd);
    await vi.waitFor(() =>
      expect(lastRequest()).toMatchObject({ missed: true, through: [] }),
    );
    await shows(labels.missedNotice);
    await shows(labels.missedRate);
    // Without an end, there is nothing to miss.
    await choose(`${labels.end.anchor}: `, labels.end.session);
    await vi.waitFor(() =>
      expect(lastRequest()).toMatchObject({ end: null, missed: false }),
    );
    expect(window.location.search).not.toContain("missed");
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

  const node = (name: string) =>
    container.querySelector<SVGElement>(
      `g[role=button][aria-label^="${name}"]`,
    );
  const menuItem = (text: string) =>
    Array.from(document.querySelectorAll<HTMLElement>("[role=menuitem]")).find(
      (item) => item.textContent?.includes(text),
    );
  const open = (name: string) =>
    act(async () => {
      node(name)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

  it("lists the sessions of a step", async () => {
    await render();
    await shows("50%");
    // Several pages in one cannot be chosen.
    expect(node(labels.otherNodes)).toBeNull();
    await open("/pricing");
    await shows("Step 2 · 5 sessions");
    expect(menuItem(labels.setAsStart)).toBeDefined();
    await act(async () => menuItem(labels.viewSessions)!.click());
    await vi.waitFor(() => expect(fetchSessions).toHaveBeenCalled());
    expect(vi.mocked(fetchSessions).mock.lastCall![3]).toMatchObject({
      analysisContext: {
        type: "path",
        options: lastRequest(),
        selection: { step: 2, node: "page:/pricing" },
      },
    });
  });

  it("starts with a step, and offers no start where paths are over", async () => {
    await render();
    await shows("50%");
    await open(labels.forward.end);
    await shows("Step 2 · 3 sessions");
    expect(menuItem(labels.viewSessions)).toBeDefined();
    expect(menuItem(labels.setAsStart)).toBeUndefined();
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    await act(async () => {
      node("/pricing")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    await shows("Step 2 · 5 sessions");
    await act(async () => menuItem(labels.setAsStart)!.click());
    await vi.waitFor(() => expect(lastRequest().start).toBe("page:/pricing"));
  });

  const button = (name: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);

  const settled = (conditions: number) =>
    vi.waitFor(async () => {
      await act(async () => {});
      expect(
        container.querySelectorAll('[aria-label^="Remove condition"]'),
      ).toHaveLength(conditions);
    });

  it("limits the page to the sessions of several steps", async () => {
    await render();
    await shows("50%");
    await open("/pricing");
    await shows("Step 2 · 5 sessions");
    await act(async () => menuItem(labels.showOnly)!.click());
    await vi.waitFor(() =>
      expect(lastRequest().through).toEqual([
        { step: 2, node: "page:/pricing" },
      ]),
    );
    await shows(labels.sessionsThrough);
    await open("signup");
    await shows("Step 3 · 5 sessions");
    await act(async () => menuItem(labels.showOnly)!.click());
    await vi.waitFor(() => expect(lastRequest().through).toHaveLength(2));
    expect(new URLSearchParams(window.location.search).get("through")).toBe(
      '[[2,"page:/pricing"],[3,"event:custom:signup"]]',
    );
    // The conditions of before fade out first.
    await settled(2);
    await act(async () =>
      button("Remove condition: Step 2: /pricing")!.click(),
    );
    await vi.waitFor(() =>
      expect(lastRequest().through).toEqual([
        { step: 3, node: "event:custom:signup" },
      ]),
    );
    // The same menu shows all sessions again.
    await open("signup");
    await shows(labels.showAll);
    await act(async () => menuItem(labels.showAll)!.click());
    await vi.waitFor(() => expect(lastRequest().through).toEqual([]));
  });

  it("leaves out a step, after which the others have new numbers", async () => {
    window.history.replaceState(null, "", '?through=[[2,"page:/pricing"]]');
    await render();
    await shows("50%");
    await open("/pricing");
    await shows("Step 2 · 5 sessions");
    await act(async () => menuItem(labels.excludeNode)!.click());
    await vi.waitFor(() =>
      expect(lastRequest()).toMatchObject({
        exclude: ["page:/pricing"],
        through: [],
      }),
    );
    await shows(labels.excludedNotice);
    // It is not offered twice.
    await act(async () =>
      button(`${labels.exclude}: ${labels.exclude}`)!.click(),
    );
    await shows("/orders/:id");
    await act(async () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
      )
        .find((item) => item.textContent === "/orders/:id")!
        .click(),
    );
    await vi.waitFor(() =>
      expect(lastRequest().exclude).toEqual([
        "page:/pricing",
        "page:/orders/:id",
      ]),
    );
    await settled(2);
    await shows(labels.clearConditions);
    await act(async () =>
      Array.from(container.querySelectorAll("button"))
        .find((item) => item.textContent === labels.clearConditions)!
        .click(),
    );
    await vi.waitFor(() => expect(lastRequest().exclude).toEqual([]));
  });

  it("keeps what is excluded for other kinds of steps", async () => {
    window.history.replaceState(
      null,
      "",
      '?start=page:/a&exclude=["event:custom:signup","page:/a","page:/b"]',
    );
    await render();
    await shows("50%");
    expect(lastRequest().exclude).toEqual(["page:/b"]);
    await act(async () => button("Remove condition: /b")!.click());
    await vi.waitFor(() => expect(lastRequest().exclude).toEqual([]));
    expect(new URLSearchParams(window.location.search).get("exclude")).toBe(
      '["event:custom:signup","page:/a"]',
    );
  });

  it("compares the common paths with the other period", async () => {
    window.history.replaceState(null, "", "?compare=previous");
    const previousReport: SessionPathReport = {
      ...REPORT,
      paths: [
        { steps: ["page:/"], more: false, sessions: 6 },
        { steps: ["page:/old"], more: false, sessions: 4 },
      ],
      other: null,
    };
    let currentTo: number | null = null;
    vi.mocked(fetchSessionPaths).mockImplementation(async (_siteId, window) => {
      if (currentTo === null || window.to >= currentTo) {
        currentTo = window.to;
        return REPORT;
      }
      return previousReport;
    });
    await render();
    await shows("/old");
    const rows = Array.from(container.querySelectorAll("tbody tr"), (row) =>
      Array.from(row.querySelectorAll("td"), (cell) => cell.textContent),
    );
    expect(rows).toEqual([
      ["//pricingsignup…", "0", "5", messages.common.new],
      ["/", "6", "3", "-50.0%"],
      [labels.restPaths, "0", "2", "—"],
      // It may be one of the rest now.
      ["/old", "4", "—", "—"],
    ]);
  });

  it("lists the sessions of a path", async () => {
    await render(true);
    await shows("2 other paths");
    const rows = container.querySelectorAll<HTMLElement>("tbody tr");
    // The sum of the rest is no path.
    await act(async () => rows[2]!.click());
    expect(fetchSessions).not.toHaveBeenCalled();
    await act(async () => rows[0]!.click());
    await vi.waitFor(() => expect(fetchSessions).toHaveBeenCalled());
    expect(vi.mocked(fetchSessions).mock.lastCall![3]).toMatchObject({
      analysisContext: {
        type: "path",
        options: lastRequest(),
        selection: {
          steps: ["page:/", "page:/pricing", "event:custom:signup"],
          more: true,
        },
      },
    });
    expect(document.body.textContent).toContain("5 sessions · 50%");
  });

  it("saves a path as a funnel", async () => {
    vi.mocked(createFunnel).mockResolvedValue({
      ok: true,
      data: { funnel: { id: "f1" } },
    } as never);
    await render(true);
    await shows("2 other paths");
    const save = container.querySelectorAll<HTMLButtonElement>(
      `[aria-label^="${labels.saveAsFunnel}"]`,
    );
    // A single page and the sum of the rest are no funnels.
    expect(save).toHaveLength(1);
    await act(async () => save[0]!.click());
    await shows(labels.funnelNotice);
    // It is no click on the row.
    expect(fetchSessions).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(labels.funnelMergedNotice);
    await act(async () =>
      document
        .querySelector("#funnel-name")!
        .closest("form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        ),
    );
    expect(createFunnel).toHaveBeenCalledWith("site-1", {
      name: "/ > /pricing > signup",
      progressionScope: "session",
      conversionWindowMs: null,
      steps: [
        { name: "/", filterDsl: 'page.path eq "/"' },
        { name: "/pricing", filterDsl: 'page.path eq "/pricing"' },
        { name: "signup", filterDsl: 'event.key eq "custom:signup"' },
      ].map((step) => ({ ...step, id: expect.any(String) })),
    });
  });

  it("only offers funnels to those who can create them", async () => {
    await render();
    await shows("2 other paths");
    expect(
      container.querySelector(`[aria-label^="${labels.saveAsFunnel}"]`),
    ).toBeNull();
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
      choices: new Map(),
      nodes: [],
      links: [],
      columnLabels: [],
      columnSessions: [],
    });
  });
});

describe("funnel steps", () => {
  const parse = (filterDsl: string) =>
    parseFilterDsl(filterDsl, analyticsFilterRegistry);

  it("turns pages and events into conditions and back", () => {
    for (const step of [
      "page:/",
      'page:/a "b"',
      "event:custom:signup",
      "event:system:@purchase",
    ])
      expect(funnelStepAnchor(pathNodeFilterDsl(step))).toBe(step);
    const merged = (path: string) => {
      const filterDsl = pathNodeFilterDsl(`page:${path}`);
      expect(parse(filterDsl).root).not.toBeNull();
      expect(funnelStepAnchor(filterDsl)).toBeNull();
      return filterDsl;
    };
    expect(merged("/orders/:id")).toBe('page.path startsWith "/orders/"');
    expect(merged("/blog/*")).toBe(
      'page.path startsWith "/blog/" and page.path neq "/blog/"',
    );
    expect(merged("/orders/:id/*")).toBe('page.path startsWith "/orders/"');
    expect(merged("/:id/b/*")).toBe(
      'page.path startsWith "/" and page.path contains "/b/"',
    );
    expect(merged("/a/:id/b/:id/edit")).toBe(
      'page.path startsWith "/a/" and page.path endsWith "/edit"',
    );
  });

  it("starts paths with a step, unless it is more than one thing", () => {
    expect(funnelStepAnchor('event.name eq "signup"')).toBe(
      "event:custom:signup",
    );
    expect(funnelStepAnchor('event.name eq "@purchase"')).toBe(
      "event:system:@purchase",
    );
    for (const filterDsl of [
      "not a condition",
      'page.path startsWith "/a"',
      'geo.country eq "DE"',
      'page.path eq "/a" and geo.country eq "DE"',
    ])
      expect(funnelStepAnchor(filterDsl)).toBeNull();
    const page = 'page.path eq "/orders/12"';
    expect(pathsAfterFunnelStep(page, [page])).toEqual({
      start: "page:/orders/12",
      ids: "keep",
    });
    expect(
      pathsAfterFunnelStep('page.path eq "/a"', ['event.name eq "signup"']),
    ).toEqual({ start: "page:/a", nodes: "both" });
    expect(pathsAfterFunnelStep('geo.country eq "DE"', [])).toBeNull();
    // Only the sessions that do not get to the next step.
    expect(pathsAfterFunnelStep('page.path eq "/a"', [], page)).toEqual({
      start: "page:/a",
      end: "page:/orders/12",
      missed: "1",
      ids: "keep",
    });
    expect(pathsAfterFunnelStep(page, [], 'geo.country eq "DE"')).toBeNull();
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
    // Others may reach the end as well.
    expect(
      createPathMetricItems({
        locale: "en",
        messages,
        start: true,
        end: true,
        through: true,
        report: REPORT,
        previous: null,
        comparisonLabel: "",
      })[1],
    ).toMatchObject({ id: "share", value: "50%" });
    const missed = createPathMetricItems({
      locale: "en",
      messages,
      start: true,
      end: true,
      missed: true,
      report: { ...REPORT, started: 40 },
      previous: { ...REPORT, sessions: 5 },
      comparisonLabel: "",
    });
    expect(missed.map(({ id }) => id)).toEqual([
      "sessions",
      "reached",
      "averageSteps",
      "single",
    ]);
    expect(missed[1]).toMatchObject({ label: labels.missedRate, value: "25%" });
    // More sessions here are nothing good.
    expect(missed[0]!.change!.tone).toBe("neutral");
    expect(between.map(({ id, value }) => [id, value])).toEqual([
      ["sessions", "10"],
      ["reached", "25%"],
      ["averageSteps", "2.5"],
      ["direct", "20%"],
    ]);
  });
});
