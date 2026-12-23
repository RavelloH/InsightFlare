import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { TooltipProvider } from "@insightflare/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";

import { CanvasEditorDialog } from "@/components/dashboard/custom-dashboards/canvas-editor-dialog";
import type { CanvasReadHost } from "@/components/dashboard/custom-dashboards/canvas-read-host";
import type { SourceCatalog } from "@/components/dashboard/custom-dashboards/source-catalog";
import type { CanvasCardSelection } from "@/lib/custom-dashboards/contract/canvas-http";
import {
  type DashboardCardV2,
  type DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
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
