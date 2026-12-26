import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";

import {
  CANVAS_PREVIEW_DELAY_MS,
  CanvasEditorDialog,
} from "@/components/dashboard/custom-dashboards/canvas-editor-dialog";
import type { CanvasReadHost } from "@/components/dashboard/custom-dashboards/canvas-read-host";
import type { SourceCatalog } from "@/components/dashboard/custom-dashboards/source-catalog";
import { type DatasetTable, datasetValue } from "@/lib/analytics/dataset";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/contract/canvas-http";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import { getMessages } from "@/lib/i18n/messages";

// jsdom cannot measure dialog or transition geometry; everything else is real.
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

const config = dashboardConfigV2Schema.parse({
  version: 2,
  defaults: {},
  layout: { baseColumns: 6, items: [{ cardId: "card", size: "cube" }] },
  cards: [
    {
      id: "card",
      title: "Views",
      queries: [
        {
          id: "visits",
          kind: "fixed",
          shape: "scalar",
          definitionId: "traffic.views",
          source: { type: "site", siteId: "site" },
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
const editor = messages.customDashboards.editor;
const canvas = messages.customDashboards.canvas.editor;
const catalog: SourceCatalog = {
  teams: [{ id: "team", name: "Team" }],
  sites: [{ id: "site", name: "Site", domain: "site.test", teamId: "team" }],
  label: () => "Site",
  scopeTeamId: "team",
  loading: false,
};

function host(demoSampled = false): CanvasReadHost {
  return {
    cacheScope: ["frame-test", "viewer", "dashboard", 1],
    read: vi.fn<CanvasReadHost["read"]>(async (cardId) => {
      const value = datasetValue(512);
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
        demoSampled,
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

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function open(readHost: CanvasReadHost, initial = true) {
  await import("../canvas-plot-basic");
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  cleanups.push(async () => {
    await act(async () => root.unmount());
    node.remove();
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <LayerManagerProvider>
          <TooltipProvider>
            <CanvasEditorDialog
              open
              onOpenChange={() => undefined}
              initialCard={initial ? card : undefined}
              initialSize="cube"
              config={config}
              columns={6}
              catalog={catalog}
              locale="en"
              messages={messages}
              host={readHost}
              selection={selection}
              onSubmit={() => undefined}
            />
          </TooltipProvider>
        </LayerManagerProvider>
      </QueryClientProvider>,
    ),
  );
  return node;
}

function typeInto(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("marks sampled Demo results in the live preview", async () => {
  const node = await open(host(true));
  await vi.waitFor(
    async () => {
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      expect(
        node.querySelector("[data-card-editor-preview]")?.textContent,
      ).toContain(messages.customDashboards.canvas.render.demoSample);
    },
    { timeout: 12000 },
  );
}, 30000);

it("uses the shared card editor frame with one form beside a live preview", async () => {
  const readHost = host();
  const node = await open(readHost);
  expect(node.querySelector("h2")?.textContent).toBe(editor.editTitle);
  expect(node.textContent).toContain(canvas.dialogDescription);
  expect(node.textContent).toContain(canvas.descriptionLabel);
  expect(node.textContent).not.toContain(editor.description);
  // One form for every card: no mode switch and no JSON fields.
  expect(node.querySelector('[aria-pressed][class*="h-7 px-3"]')).toBeNull();
  expect(node.querySelector("textarea")).toBeNull();
  // Further queries, calculation steps, field display and layers sit in
  // the collapsed advanced options.
  for (const section of [
    canvas.sources,
    canvas.mapping,
    canvas.advancedOptions,
  ])
    expect(node.textContent).toContain(section);
  expect(node.querySelector(`[aria-label="${canvas.chartType}"]`)).toBeTruthy();
  const footerLabels = Array.from(
    node.querySelectorAll("footer button:not([aria-label])"),
  ).map((button) => button.textContent);
  expect(footerLabels).toEqual([editor.cancel, editor.apply]);
  // Undo and redo sit apart, at the start of the footer.
  expect(
    node.querySelector(`footer [aria-label="${canvas.undo}"]`),
  ).toBeTruthy();

  // No button press: the preview reads as soon as the editor opens.
  await vi.waitFor(
    async () => {
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      expect(
        node.querySelector(
          '[data-card-editor-preview] [data-canvas-scalar-display][aria-hidden="true"]',
        )?.textContent,
      ).toBe("512");
    },
    { timeout: 12_000 },
  );
  expect(readHost.read).toHaveBeenCalledOnce();

  // A title edit shows in the preview without reading the data again.
  const titleInput = Array.from(node.querySelectorAll("label"))
    .find((label) => label.textContent?.startsWith(editor.titleLabel))
    ?.querySelector("input");
  expect(titleInput).toBeTruthy();
  await act(async () => typeInto(titleInput!, "Renamed views"));
  await act(
    () =>
      new Promise((resolve) =>
        setTimeout(resolve, CANVAS_PREVIEW_DELAY_MS + 50),
      ),
  );
  expect(
    node.querySelector("[data-card-editor-preview]")?.textContent,
  ).toContain("Renamed views");
  expect(readHost.read).toHaveBeenCalledOnce();
}, 30_000);

it("starts a new card from a working example on the dashboard's site", async () => {
  const readHost = host();
  const node = await open(readHost, false);
  expect(node.querySelector("h2")?.textContent).toBe(editor.addTitle);
  const footerLabels = Array.from(
    node.querySelectorAll("footer button:not([aria-label])"),
  ).map((button) => button.textContent);
  expect(footerLabels).toEqual([editor.cancel, editor.add]);
  // The example query reads at once, so the preview is never blank.
  await vi.waitFor(() => expect(readHost.read).toHaveBeenCalled(), {
    timeout: 12_000,
  });
  const draft = vi.mocked(readHost.read).mock.calls[0]?.[2].draft;
  expect(JSON.stringify(draft?.cards.at(-1)?.queries)).toContain(
    '"siteId":"site"',
  );
  // Adding more data is part of the advanced options, opened on demand.
  const advanced = Array.from(node.querySelectorAll("button")).find((button) =>
    button.textContent?.startsWith(canvas.advancedOptions),
  );
  expect(advanced).toBeTruthy();
  await act(async () => advanced!.click());
  expect(node.textContent).toContain(canvas.addQuery);
}, 30_000);
