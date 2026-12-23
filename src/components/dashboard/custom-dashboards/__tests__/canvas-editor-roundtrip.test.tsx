import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";

import { CanvasEditorDialog } from "@/components/dashboard/custom-dashboards/canvas-editor-dialog";
import type { CanvasReadHost } from "@/components/dashboard/custom-dashboards/canvas-read-host";
import type { SourceCatalog } from "@/components/dashboard/custom-dashboards/source-catalog";
import {
  datasetValue,
  observedFixedBandColumns,
} from "@/lib/analytics/dataset";
import { savePrivateCanvasDraft } from "@/lib/custom-dashboards/client/api";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/contract/canvas-http";
import {
  buildPrivateCanvasVisitCard,
  type DashboardCardV2,
  type DashboardConfigV2,
  privateCanvasObservedHistogram,
  type PrivateCanvasPreviewCard,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { compileScopedVisitAlignmentGraph } from "@/lib/custom-dashboards/query/canvas-card-schema";
import { readDemoCanvasCardData } from "@/lib/demo/runtime/canvas-card-data";
import { getMessages } from "@/lib/i18n/messages";

import { showcaseCardCases } from "./canvas-showcase-cases";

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

const NOW = Date.parse("2026-12-16T16:00:00Z");
const selection: CanvasCardSelection = {
  comparison: "off",
  scopePreference: "auto",
};
const messages = getMessages("en");
const catalog: SourceCatalog = {
  teams: [{ id: "demo-team-001", name: "Team" }],
  sites: [
    {
      id: "demo-site-002",
      name: "Store",
      domain: "store.test",
      teamId: "demo-team-001",
    },
  ],
  label: () => "Store",
  scopeTeamId: null,
  loading: false,
};

function demoHost(config: DashboardConfigV2): CanvasReadHost {
  return {
    cacheScope: ["roundtrip-test", "viewer", "dashboard", 1],
    read: (cardId, _selection, { signal, draft }) => {
      const source = draft ?? config;
      const card = source.cards.find((item) => item.id === cardId);
      if (!card) throw Error(`unknown card ${cardId}`);
      return readDemoCanvasCardData({
        config: source,
        card,
        signal,
        nowMs: NOW,
      });
    },
  };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

type Outcome =
  | { readonly kind: "unchanged" }
  | { readonly kind: "changed"; readonly paths: string[] }
  | { readonly kind: "blocked"; readonly notice: string };

function diffPaths(a: unknown, b: unknown, path = ""): string[] {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (
    a &&
    b &&
    typeof a === "object" &&
    typeof b === "object" &&
    Array.isArray(a) === Array.isArray(b)
  ) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((key) =>
      diffPaths(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
        `${path}.${key}`,
      ),
    );
  }
  return [path || "."];
}

async function openAndApply(
  config: DashboardConfigV2,
  card: DashboardCardV2,
  size: CardSize,
): Promise<Outcome> {
  await import("../canvas-plot-basic");
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  cleanups.push(async () => {
    await act(async () => root.unmount());
    node.remove();
  });
  const submitted: DashboardCardV2[] = [];
  const readHost = demoHost(config);
  const read = vi.spyOn(readHost, "read");
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <LayerManagerProvider>
          <TooltipProvider>
            <CanvasEditorDialog
              open
              onOpenChange={() => undefined}
              initialCard={card}
              initialSize={size}
              config={config}
              columns={6}
              catalog={catalog}
              locale="en"
              messages={messages}
              host={readHost}
              selection={selection}
              onSubmit={(next) => submitted.push(next)}
            />
          </TooltipProvider>
        </LayerManagerProvider>
      </QueryClientProvider>,
    ),
  );
  // Let the opening read settle so read-driven reconciliation has run.
  // Cards without queries (text) never read.
  if (card.queries.length > 0)
    await vi.waitFor(
      async () => {
        await act(async () => {
          await vi.dynamicImportSettled();
        });
        expect(read).toHaveBeenCalled();
        await read.mock.results.at(-1)?.value;
      },
      { timeout: 15_000 },
    );
  await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
  const apply = Array.from(node.querySelectorAll("footer button")).at(-1) as
    HTMLButtonElement | undefined;
  if (!apply) throw Error("no apply button");
  await act(async () => apply.click());
  const result = submitted.at(-1);
  if (!result)
    return {
      kind: "blocked",
      notice: (apply.disabled ? "disabled; " : "") + (node.textContent ?? ""),
    };
  const paths = diffPaths(card, result);
  return paths.length ? { kind: "changed", paths } : { kind: "unchanged" };
}

/**
 * Cards the editor rewrites when applied without edits. Empty since the
 * editor binds fields only after the user's own data edits (E2); it must
 * stay empty.
 */
const KNOWN_ROUNDTRIP_GAPS: Record<string, string[]> = {};

it("authors a reversible second scoped source and saves only the exact accepted preview", async () => {
  const initial = buildPrivateCanvasVisitCard("scoped", "Visits", {
    type: "team",
    teamId: "demo-team-001",
  })!;
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  cleanups.push(async () => {
    await act(async () => root.unmount());
    node.remove();
    vi.unstubAllGlobals();
  });
  const requests: {
    url: URL;
    method: string;
    body: { expectedRevision: number; draftCard?: PrivateCanvasPreviewCard };
  }[] = [];
  let release: () => void = () => undefined;
  const waiting = new Promise<void>((done) => {
    release = done;
  });
  const fetch = vi.fn(async (raw: string, init: RequestInit) => {
    const url = new URL(raw, "https://app.test");
    const body = JSON.parse(
      String(init.body),
    ) as (typeof requests)[number]["body"];
    const method = init.method ?? "GET";
    requests.push({ url, method, body });
    if (method === "PATCH") return Response.json({ revision: 4 });
    const card = body.draftCard;
    if (!card)
      return Response.json({
        data: {
          cardId: initial.id,
          status: "ok",
          queries: [],
          datasets: [],
          referenceDatasets: [],
          transformIssues: [],
        },
      });
    await waiting;
    const compiled = compileScopedVisitAlignmentGraph(card);
    if (!compiled.ok) throw Error("Expected exact compiled authored draft");
    const [ref] = compiled.plan.roots;
    return Response.json({
      data: {
        cardId: card.id,
        status: "ok",
        queries: [],
        referenceDatasets: [],
        transformIssues: [],
        datasets: [
          {
            id: ref.datasetId,
            kind: "table",
            columns: compiled.plan.columns.get(ref.datasetId),
            rows: [{ key: [], values: { [ref.fieldId]: datasetValue(4) } }],
            metadata: {
              factSource: "visit",
              provenance: "derived",
              precision: "exact",
              completeness: "complete",
            },
          },
        ],
      },
    });
  });
  vi.stubGlobal("fetch", fetch);
  const submissions: Promise<{ revision: number }>[] = [];
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <LayerManagerProvider>
          <TooltipProvider>
            <CanvasEditorDialog
              mode="scoped-project"
              open
              onOpenChange={() => undefined}
              initialCard={initial}
              size="cube"
              viewer="owner"
              teamId="demo-team-001"
              dashboardId="board"
              revision={3}
              catalog={catalog}
              locale="en"
              messages={messages}
              selection={{ ...selection, reference: { mode: "previous" } }}
              saving={false}
              renderSecondSource={(existing, apply, permits) => {
                expect(permits(existing)).toBe(false);
                const selected = {
                  type: "sites" as const,
                  siteIds: ["a", "b"],
                };
                return (
                  <button
                    type="button"
                    disabled={!permits(selected)}
                    onClick={() => apply(selected)}
                  >
                    Use this source
                  </button>
                );
              }}
              onSubmit={(edit) => {
                if (edit.kind !== "draft")
                  throw Error("unexpected old Project API");
                submissions.push(savePrivateCanvasDraft("board", 3, edit.card));
              }}
            />
          </TooltipProvider>
        </LayerManagerProvider>
      </QueryClientProvider>,
    ),
  );
  const button = (name: string) => {
    const found = Array.from(node.querySelectorAll("button")).find(
      (b) =>
        b.getAttribute("aria-label") === name || b.textContent?.trim() === name,
    );
    if (!found) throw Error("Expected button " + name);
    return found;
  };
  const click = async (name: string) => act(async () => button(name).click());
  const sync = async () =>
    act(async () => {
      await vi.dynamicImportSettled();
    });
  await vi.waitFor(async () => {
    await sync();
    expect(
      requests.find(
        (r) => r.url.searchParams.get("view") === "visit-project-preview",
      ),
    ).toBeDefined();
  });
  await click("Add a second source");
  await click("Use this source");
  await vi.waitFor(async () => {
    await sync();
    expect(requests.some((r) => r.body.draftCard)).toBe(true);
  });
  expect(button("Done").disabled).toBe(true);
  expect(requests.every((r) => r.method !== "PATCH")).toBe(true);
  await act(async () => release());
  await vi.waitFor(async () => {
    await sync();
    expect(button("Done").disabled).toBe(false);
  });
  await click("Undo");
  expect(button("Done").disabled).toBe(true);
  expect(button("Add a second source")).toBeDefined();
  expect(requests.every((r) => r.method !== "PATCH")).toBe(true);
  await click("Redo");
  await vi.waitFor(async () => {
    await sync();
    expect(button("Done").disabled).toBe(false);
  });
  await click("Done");
  expect(await Promise.all(submissions)).toEqual([{ revision: 4 }]);
  const preview = requests
    .filter((r) => r.method === "POST" && r.body.draftCard)
    .at(-1)!;
  const [saved] = requests.filter((r) => r.method === "PATCH");
  expect(requests.filter((r) => r.method === "PATCH")).toHaveLength(1);
  expect(saved?.url.href).toBe(preview.url.href);
  expect(saved?.url.searchParams.get("view")).toBe("data");
  expect(saved?.url.searchParams.get("configVersion")).toBe("3");
  expect(saved?.body).toEqual({
    expectedRevision: 3,
    draftCard: preview.body.draftCard,
  });
  expect(preview.body).not.toHaveProperty("reference");
  expect(preview.body.draftCard?.queries[1]?.source).toEqual({
    type: "sites",
    siteIds: ["a", "b"],
  });
}, 10000);

it("opening a showcase card and saving it unchanged keeps its config", async () => {
  const outcomes: Record<string, string[]> = {};
  for (const item of showcaseCardCases()) {
    const outcome = await openAndApply(item.config, item.card, item.size);
    await act(async () => {
      for (const cleanup of cleanups.splice(0)) await cleanup();
    });
    if (outcome.kind === "changed") outcomes[item.id] = outcome.paths;
    if (outcome.kind === "blocked")
      outcomes[item.id] = ["<blocked>", outcome.notice.slice(0, 160)];
  }
  expect(outcomes).toEqual(KNOWN_ROUNDTRIP_GAPS);
}, 900_000);

it("edits observed Session and Visitor reports as a normal scoped card without losing identity or request scope", async () => {
  const initial = {
    ...buildPrivateCanvasVisitCard("existing", "Conversions", {
      type: "team",
      teamId: "demo-team-001",
    })!,
    description: "My existing card",
  };
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  cleanups.push(async () => {
    await act(async () => root.unmount());
    node.remove();
    vi.unstubAllGlobals();
  });
  const persisted: PrivateCanvasPreviewCard[] = [];
  const requests: {
    method: string;
    view: string | null;
    body: Record<string, unknown>;
  }[] = [];
  const render = (
    card: PrivateCanvasPreviewCard,
    revision: number,
    filterDsl?: string,
  ) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <LayerManagerProvider>
            <TooltipProvider>
              <CanvasEditorDialog
                key={revision + ":" + (filterDsl ?? "")}
                mode="scoped-project"
                open
                onOpenChange={() => {}}
                initialCard={card}
                size="cube"
                viewer="owner"
                teamId="demo-team-001"
                dashboardId="board"
                revision={revision}
                catalog={catalog}
                locale="en"
                messages={messages}
                selection={{ ...selection, filterDsl }}
                saving={false}
                onSubmit={(edit) => {
                  if (edit.kind !== "draft")
                    throw Error("expected full scoped card");
                  void savePrivateCanvasDraft("board", revision, edit.card);
                }}
              />
            </TooltipProvider>
          </LayerManagerProvider>
        </QueryClientProvider>,
      ),
    );
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (raw: string, init: RequestInit) => {
      const url = new URL(raw, "https://app.test");
      const body = JSON.parse(String(init.body)) as Record<string, unknown> & {
        draftCard?: PrivateCanvasPreviewCard;
        expectedRevision: number;
      };
      const method = init.method ?? "GET",
        view = url.searchParams.get("view");
      requests.push({ method, view, body });
      if (method === "PATCH" && body.draftCard) {
        persisted.push(body.draftCard);
        return Response.json({ revision: body.expectedRevision + 1 });
      }
      const card = body.draftCard;
      const query = card && privateCanvasObservedHistogram(card);
      if (!card || !query)
        return Response.json({
          data: {
            cardId: initial.id,
            status: "ok",
            queries: [],
            datasets: [],
            referenceDatasets: [],
            transformIssues: [],
          },
        });
      const grain = query.definition.source;
      const metric =
        grain === "session" ? "observedSessions" : "observedVisitors";
      // The source response may be genuinely empty: do not synthesize zero bands.
      const ds = {
        id: query.id,
        kind: "table",
        columns: observedFixedBandColumns(grain, metric),
        rows: [],
        metadata: {
          completeness: "complete",
          precision: "exact",
          factSource: "visit",
          provenance: "raw",
          provider: {
            status: "empty",
            reason:
              grain === "session" ? "empty_subject" : "no_observed_visitors",
          },
        },
      };
      return Response.json({
        data: {
          cardId: initial.id,
          status: body.filterDsl ? "unavailable" : "ok",
          queries: body.filterDsl
            ? []
            : [{ queryId: query.id, status: "ok", current: ds }],
          datasets: body.filterDsl ? [] : [ds],
          referenceDatasets: [],
          transformIssues: [],
        },
      });
    }),
  );
  const button = (name: string) => {
    const b = Array.from(node.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === name,
    );
    if (!b) throw Error("missing " + name);
    return b;
  };
  const copy = messages.customDashboards.canvas.editor;
  const click = async (name: string) => act(async () => button(name).click());
  const idle = async () =>
    act(async () => {
      await vi.dynamicImportSettled();
    });
  await render(initial, 3, "country=DE");
  await click(copy.observedSessionDistribution);
  await vi.waitFor(async () => {
    await idle();
    expect(
      requests.some(
        (r) =>
          r.view === "data" &&
          r.body.draftCard &&
          r.body.filterDsl === "country=DE",
      ),
    ).toBe(true);
  });
  expect(button("Done").disabled).toBe(true);
  expect(persisted).toHaveLength(0);
  await render(initial, 3);
  await click(copy.observedSessionDistribution);
  await vi.waitFor(async () => {
    await idle();
    expect(button("Done").disabled).toBe(false);
  });
  expect(node.textContent).toContain(copy.observedEmptyScope);
  expect(node.textContent).not.toContain(copy.observedEmptySessions);
  await click("Done");
  await vi.waitFor(() => expect(persisted).toHaveLength(1));
  const session = persisted[0]!;
  expect(session).toMatchObject({
    id: initial.id,
    title: initial.title,
    description: initial.description,
    transforms: [],
    queries: [
      {
        id: initial.queries[0]!.id,
        source: initial.queries[0]!.source,
        definition: {
          source: "session",
          capability: "session.observed_views_histogram",
        },
      },
    ],
    visualization: { presetId: "table" },
  });
  // A fresh editor instance and QueryClient rehydrate the saved card, not the prior draft.
  await render(session, 4);
  expect(
    button(copy.observedSessionDistribution).getAttribute("aria-pressed"),
  ).toBe("true");
  await click(copy.observedVisitorDistribution);
  await vi.waitFor(async () => {
    await idle();
    expect(button("Done").disabled).toBe(false);
  });
  expect(node.textContent).toContain(copy.observedEmptyVisitors);
  await click("Done");
  await vi.waitFor(() => expect(persisted).toHaveLength(2));
  expect(persisted[1]).toMatchObject({
    ...session,
    queries: [
      {
        id: initial.queries[0]!.id,
        source: initial.queries[0]!.source,
        definition: {
          source: "visitor",
          capability: "visitor.observed_sessions_histogram",
        },
      },
    ],
    visualization: {
      presetId: "table",
      bindings: {
        dimensions: [{ datasetId: initial.queries[0]!.id, fieldId: "band" }],
        measures: [
          { datasetId: initial.queries[0]!.id, fieldId: "observedVisitors" },
        ],
      },
    },
  });
  expect(
    requests
      .filter((r) => r.method === "PATCH")
      .map((r) => [r.view, r.body.expectedRevision]),
  ).toEqual([
    ["data", 3],
    ["data", 4],
  ]);
});
