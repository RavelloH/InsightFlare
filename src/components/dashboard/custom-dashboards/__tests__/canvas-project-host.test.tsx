import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

import { CanvasCard } from "@/components/dashboard/custom-dashboards/canvas-card";
import { CanvasEditorDialog } from "@/components/dashboard/custom-dashboards/canvas-editor-dialog";
import type { CanvasReadHost } from "@/components/dashboard/custom-dashboards/canvas-read-host";
import type { SourceCatalog } from "@/components/dashboard/custom-dashboards/source-catalog";
import { type DatasetTable, datasetValue } from "@/lib/analytics/dataset";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/contract/canvas-http";
import {
  buildPrivateCanvasEventRankingCard,
  dashboardConfigV2Schema,
  privateCanvasPreviewCardSchema,
} from "@/lib/custom-dashboards/contract/config-v2";
import { getMessages } from "@/lib/i18n/messages";

// Leave editor, typed data query, chart compile and Metric plot real. Strip
// dialog/transition geometry only because jsdom cannot measure it.
vi.mock("@insightflare/ui/responsive-dialog", () => ({
  ResponsiveDialog: ({
    open,
    children,
  }: {
    open: boolean;
    children: ReactNode;
  }) => (open ? <div role="dialog">{children}</div> : null),
  ResponsiveDialogContent: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  ResponsiveDialogHeader: ({ children }: { children: ReactNode }) => (
    <header>{children}</header>
  ),
  ResponsiveDialogTitle: ({ children }: { children: ReactNode }) => (
    <h2>{children}</h2>
  ),
  ResponsiveDialogDescription: ({ children }: { children: ReactNode }) => (
    <p>{children}</p>
  ),
  ResponsiveDialogBody: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  ResponsiveDialogFooter: ({ children }: { children: ReactNode }) => (
    <footer>{children}</footer>
  ),
}));
vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const live = vi.hoisted(() => ({
  state: { status: "connecting" } as Record<string, unknown>,
  listeners: new Set<() => void>(),
  release: vi.fn(),
  acquire: vi.fn(),
}));
vi.mock("@/lib/realtime/client", () => ({
  getRealtimeChannelSnapshot: () => live.state,
  subscribeRealtimeChannel: (_siteId: string, listener: () => void) => {
    live.listeners.add(listener);
    return () => live.listeners.delete(listener);
  },
  acquireRealtimeChannel: (siteId: string) => {
    live.acquire(siteId);
    return live.release;
  },
}));

const config = dashboardConfigV2Schema.parse({
  version: 2,
  defaults: {},
  layout: { baseColumns: 6, items: [{ cardId: "card", size: "cube" }] },
  cards: [
    {
      id: "card",
      title: "Injected project analysis",
      queries: [
        {
          id: "visits",
          kind: "fixed",
          shape: "scalar",
          definitionId: "traffic.views",
          source: { type: "site", siteId: "authorized-project" },
          context: { filterMode: "inherit" },
        },
      ],
      transforms: [],
      visualization: {
        mode: "preset",
        presetId: "metric",
        presetVersion: 1,
        bindings: { value: [{ datasetId: "visits", fieldId: "value" }] },
      },
    },
  ],
});
const card = config.cards[0]!;
const selection: CanvasCardSelection = {
  comparison: "off",
  scopePreference: "auto",
};
const messages = getMessages("en");
const catalog: SourceCatalog = {
  teams: [{ id: "team-a", name: "Team A" }],
  sites: [
    {
      id: "authorized-project",
      name: "Authorized",
      domain: "project.test",
      teamId: "team-a",
    },
  ],
  label: () => "Authorized",
  scopeTeamId: "team-a",
  loading: false,
};

function projectHost(resource: string, count: number) {
  return {
    cacheScope: ["injected-project", "viewer", resource, 1] as const,
    read: vi.fn<CanvasReadHost["read"]>(async (cardId) => {
      const value = datasetValue(count);
      const dataset: DatasetTable = {
        id: "visits",
        kind: "table",
        metadata: {
          factSource: "fixed",
          provenance: "fixed",
          precision: "exact",
          completeness: "complete",
        },
        columns: [
          {
            id: "value",
            label: "Views",
            type: "integer",
            role: "measure",
            unit: "count",
            semanticType: "count",
            additivity: "additive",
            aggregation: null,
            nullable: false,
          },
        ],
        rows: [{ key: [], values: { value } }],
        totals: { value },
      };
      return {
        cardId,
        status: "ok",
        queriesExecuted: 1,
        queryLimit: 8,
        queries: [{ status: "ok", queryId: "visits", current: dataset }],
        datasets: [dataset],
        referenceDatasets: [],
        transformIssues: [],
      };
    }),
  } satisfies CanvasReadHost;
}

it("renders a genuine scoped card through the real Canvas display and clears stale values on denied reads", async () => {
  await import("../canvas-plot-basic");
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  const client = new QueryClient();
  const base = projectHost("private-scope-team-a", 241);
  const scopedHost = { ...base, privateScoped: true };
  const scopedCard = privateCanvasPreviewCardSchema.parse({
    ...card,
    queries: [
      {
        kind: "explore",
        id: "visits",
        source: { type: "sites", siteIds: ["one", "two"] },
        context: { filterMode: "inherit" },
        definition: {
          source: "visit",
          measures: [{ id: "value", operation: "metric", metric: "views" }],
        },
      },
    ],
  });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <LayerManagerProvider>
            <CanvasCard
              card={scopedCard}
              host={scopedHost}
              size="cube"
              locale="en"
              messages={messages}
              selection={selection}
            />
          </LayerManagerProvider>
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(
      async () => {
        await act(async () => {
          await vi.dynamicImportSettled();
        });
        expect(
          node.querySelector("[data-canvas-scalar-display]")?.textContent,
        ).toBe("241");
      },
      { timeout: 12000 },
    );
    expect(base.read).toHaveBeenCalledWith(
      "card",
      selection,
      expect.objectContaining({ draft: undefined }),
    );
    base.read.mockRejectedValueOnce(new Error("dashboard_not_found"));
    await act(async () =>
      client.refetchQueries({ queryKey: ["custom-dashboard", "canvas-card"] }),
    );
    await vi.waitFor(() =>
      expect(node.querySelector("[data-canvas-scalar-display]")).toBeNull(),
    );
  } finally {
    await act(async () => root.unmount());
    client.clear();
    node.remove();
  }
});

it("tells an hourly Event card's reader which range to choose instead of only reporting denied access", async () => {
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  const client = new QueryClient();
  const hourlyCard = buildPrivateCanvasEventRankingCard(
    "card",
    "Hourly signups",
    { type: "sites", siteIds: ["one", "two"] },
    "custom:signup",
    "event.count_by_hour",
  )!;
  const base = projectHost("private-scope-team-a", 1);
  base.read.mockResolvedValue({
    cardId: "card",
    status: "unavailable",
    queries: [
      {
        queryId: "event-hours",
        status: "error",
        code: "private_hourly_window_not_supported",
      },
    ],
    datasets: [],
    referenceDatasets: [],
    transformIssues: [],
    queriesExecuted: 0,
    queryLimit: 8,
  });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <LayerManagerProvider>
            <TooltipProvider>
              <CanvasCard
                card={hourlyCard}
                host={{ ...base, privateScoped: true }}
                size="fat"
                locale="en"
                messages={messages}
                selection={selection}
              />
            </TooltipProvider>
          </LayerManagerProvider>
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(
      async () => {
        await act(async () => {
          await vi.dynamicImportSettled();
        });
        expect(
          node.querySelector(
            'button[aria-label="Choose a range of at most 100 complete hourly buckets."]',
          ),
        ).not.toBeNull();
      },
      { timeout: 4000 },
    );
  } finally {
    await act(async () => root.unmount());
    client.clear();
    node.remove();
  }
});

it("passes the project host's exact draft to the shared real editor and renders only its isolated Card Data", async () => {
  // Warm the real lazy renderer before opening the editor in jsdom.
  await import("../canvas-plot-basic");
  const rootNode = document.createElement("div");
  document.body.appendChild(rootNode);
  const root = createRoot(rootNode);
  const client = new QueryClient();
  const a = projectHost("project-a", 241);
  const b = projectHost("project-b", 732);
  const submit = vi.fn();
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <LayerManagerProvider>
            <CanvasEditorDialog
              open
              onOpenChange={() => undefined}
              initialCard={card}
              initialSize="cube"
              config={config}
              columns={6}
              catalog={catalog}
              locale="en"
              messages={messages}
              host={a}
              selection={selection}
              onSubmit={submit}
            />
          </LayerManagerProvider>
        </QueryClientProvider>,
      ),
    );
    // The preview reads on its own as soon as the editor opens.
    await vi.dynamicImportSettled();
    await vi.waitFor(
      async () => {
        await act(async () => {
          await vi.dynamicImportSettled();
        });
        expect(
          rootNode.querySelector(
            '[data-canvas-density] [data-canvas-scalar-display][aria-hidden="true"]',
          )?.textContent,
          JSON.stringify({
            reads: a.read.mock.calls.length,
            display: rootNode.textContent?.slice(-600),
            card: rootNode
              .querySelector('[data-slot="card"]')
              ?.outerHTML.slice(0, 2300),
          }),
        ).toBe("241");
      },
      { timeout: 12_000 },
    );
    expect(
      rootNode.querySelector("[data-canvas-scalar] .sr-only")?.textContent,
    ).toBe("241 count");
    // The exact value shows in the app tooltip on hover, not a native title.
    expect(
      rootNode.querySelector("[data-canvas-scalar]")?.getAttribute("title"),
    ).toBeNull();
    expect(a.read).toHaveBeenCalledOnce();
    expect(a.read).toHaveBeenCalledWith(
      "card",
      selection,
      expect.objectContaining({
        draft: expect.objectContaining({
          cards: [
            expect.objectContaining({
              queries: [
                expect.objectContaining({
                  source: { type: "site", siteId: "authorized-project" },
                }),
              ],
            }),
          ],
        }),
        signal: expect.any(AbortSignal),
      }),
    );
    expect(submit).not.toHaveBeenCalled();
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <LayerManagerProvider>
            <CanvasCard
              card={card}
              host={b}
              selection={selection}
              size="cube"
              locale="en"
              messages={messages}
              focus
            />
          </LayerManagerProvider>
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(
      async () => {
        await act(async () => {
          await vi.dynamicImportSettled();
        });
        expect(
          rootNode.querySelector(
            '[data-canvas-density] [data-canvas-scalar-display][aria-hidden="true"]',
          )?.textContent,
        ).toBe("732");
      },
      { timeout: 12_000 },
    );
    expect(
      rootNode.querySelector("[data-canvas-scalar] .sr-only")?.textContent,
    ).toBe("732 count");
    expect(b.read).toHaveBeenCalledWith(
      "card",
      selection,
      expect.objectContaining({ draft: undefined }),
    );
    expect(
      rootNode.querySelector(
        '[data-canvas-density] [data-canvas-scalar-display][aria-hidden="true"]',
      )?.textContent,
    ).not.toBe("241");
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <LayerManagerProvider>
            <CanvasCard
              card={card}
              host={a}
              selection={selection}
              size="cube"
              locale="en"
              messages={messages}
              focus
            />
          </LayerManagerProvider>
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(
      async () => {
        await act(async () => {
          await vi.dynamicImportSettled();
        });
        expect(
          rootNode.querySelector(
            '[data-canvas-density] [data-canvas-scalar-display][aria-hidden="true"]',
          )?.textContent,
          JSON.stringify({
            reads: a.read.mock.calls.length,
            display: rootNode.textContent?.slice(-600),
            card: rootNode
              .querySelector('[data-slot="card"]')
              ?.outerHTML.slice(0, 2300),
          }),
        ).toBe("241");
      },
      { timeout: 12_000 },
    );
    expect(a.read).toHaveBeenCalledTimes(2);
    expect(b.read).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    client.clear();
    rootNode.remove();
  }
}, 45_000);

it("shows a realtime card's channel count in place of the read, sharing one subscription per site", async () => {
  await import("../canvas-plot-basic");
  const realtimeCard = dashboardConfigV2Schema.parse({
    ...config,
    cards: [
      {
        ...card,
        queries: ["visits", "again"].map((id) => ({
          id,
          kind: "realtime",
          shape: "scalar",
          definitionId: "realtime.active-visitors",
          source: { type: "site", siteId: "authorized-project" },
          context: { filterMode: "inherit" },
        })),
      },
    ],
  }).cards[0]!;
  const base = projectHost("live", 7);
  const host = {
    ...base,
    read: vi.fn<CanvasReadHost["read"]>(async (...args) => {
      const result = await base.read(...args);
      return {
        ...result,
        // The second query shares the site, and reads with no previous period.
        queries: [
          {
            status: "partial",
            queryId: "visits",
            current: result.datasets[0]!,
          },
          {
            status: "partial",
            queryId: "again",
            current: { ...result.datasets[0]!, id: "again" },
          },
        ],
      };
    }),
  } satisfies CanvasReadHost;
  const rootNode = document.createElement("div");
  document.body.appendChild(rootNode);
  const root = createRoot(rootNode);
  const client = new QueryClient();
  const shows = (text: string) =>
    vi.waitFor(
      async () => {
        await act(async () => {
          await vi.dynamicImportSettled();
        });
        expect(
          rootNode.querySelector("[data-canvas-scalar] .sr-only")?.textContent,
        ).toBe(text);
      },
      { timeout: 12_000 },
    );
  const push = (state: Record<string, unknown>) =>
    act(async () => {
      live.state = state;
      for (const listener of live.listeners) listener();
    });
  const render = (shown: CanvasCardSelection) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <LayerManagerProvider>
            <CanvasCard
              card={realtimeCard}
              host={host}
              selection={shown}
              size="cube"
              locale="en"
              messages={messages}
              focus
            />
          </LayerManagerProvider>
        </QueryClientProvider>,
      ),
    );
  try {
    await render(selection);
    await shows("7 count");
    expect(live.acquire.mock.calls).toEqual([["authorized-project"]]);
    await push({ status: "connected", snapshotActiveNow: 3, activeNow: 3 });
    await shows("3 count");
    // A dropped channel hands the card back to its last read.
    await push({ status: "failed", snapshotActiveNow: 3, activeNow: 3 });
    await shows("7 count");
    // A filter cannot apply to live visitors: no figure, and no channel.
    await render({ ...selection, filterDsl: 'page.path eq "/pricing"' });
    await vi.waitFor(() =>
      expect(rootNode.textContent).toContain(
        messages.customDashboards.card.filterUnsupported,
      ),
    );
    expect(rootNode.querySelector("[data-canvas-scalar]")).toBeNull();
    expect(live.release).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    client.clear();
    rootNode.remove();
  }
  expect(live.release).toHaveBeenCalledOnce();
}, 45_000);
