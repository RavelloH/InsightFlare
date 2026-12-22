import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  blankCanvasCard,
  makeCanvasQuery,
  removeCanvasDataset,
} from "@/components/dashboard/custom-dashboards/canvas-editor-model";
import { scaffoldCanvasCard } from "@/components/dashboard/custom-dashboards/canvas-editor-scaffold";
import {
  useCanvasEditorActions,
  useCanvasEditorDraft,
  useCanvasEditorSchema,
} from "@/components/dashboard/custom-dashboards/canvas-editor-state";
import {
  EDITOR_HISTORY_MERGE_MS,
  useEditorHistory,
} from "@/components/dashboard/custom-dashboards/use-editor-history";

describe("removing data from a card", () => {
  it("takes the steps and field settings that read it along", () => {
    const card = scaffoldCanvasCard(blankCanvasCard(), "diverging-bar", {
      siteId: "site",
    })!;
    const query = card.queries[0]!.id;
    const step = card.transforms[0]!.id;
    const removed = removeCanvasDataset(card, query);
    expect(removed.card.queries).toEqual([]);
    expect(removed.card.transforms).toEqual([]);
    expect(removed.transforms).toBe(1);
    expect(removed.bindings).toBeGreaterThan(0);
    expect(
      removed.card.visualization.mode === "preset" &&
        removed.card.visualization.bindings,
    ).toEqual({});
    // Removing only the step keeps the query and its own mappings.
    const stepOnly = removeCanvasDataset(card, step);
    expect(stepOnly.card.queries).toHaveLength(1);
    expect(stepOnly.transforms).toBe(0);
    expect(
      stepOnly.card.visualization.mode === "preset" &&
        Object.values(stepOnly.card.visualization.bindings)
          .flat()
          .every((ref) => ref.datasetId === query),
    ).toBe(true);
  });
});

describe("editor history", () => {
  const roots: (() => void)[] = [];
  afterEach(() => {
    for (const unmount of roots.splice(0)) unmount();
    vi.useRealTimers();
  });

  function mount() {
    let api!: ReturnType<typeof useEditorHistory<string>>;
    function Probe() {
      api = useEditorHistory(() => "a");
      return null;
    }
    const node = document.createElement("div");
    const root = createRoot(node);
    act(() => root.render(<Probe />));
    roots.push(() => act(() => root.unmount()));
    return () => api;
  }

  it("keeps discrete Project checkpoints separate without changing coalesced typing", () => {
    vi.useFakeTimers();
    const api = mount();
    act(() => api().set("added step", { checkpoint: true }));
    act(() => api().set("bound field", { checkpoint: true }));
    act(() => api().set("typed one"));
    act(() => api().set("typed two"));
    act(() => api().undo());
    expect(api().value).toBe("bound field");
    act(() => api().undo());
    expect(api().value).toBe("added step");
    act(() => api().undo());
    expect(api().value).toBe("a");
    act(() => api().redo());
    expect(api().value).toBe("added step");
    act(() => api().redo());
    expect(api().value).toBe("bound field");
    act(() => api().redo());
    expect(api().value).toBe("typed two");
  });

  it("undoes and redoes, merging rapid edits into one step", () => {
    vi.useFakeTimers();
    const api = mount();
    act(() => api().set("ab"));
    act(() => api().set("abc"));
    expect(api().value).toBe("abc");
    vi.advanceTimersByTime(EDITOR_HISTORY_MERGE_MS + 1);
    act(() => api().set((value) => value + "d"));
    act(() => api().undo());
    expect(api().value).toBe("abc");
    act(() => api().undo());
    // "ab" and "abc" were typed together: one step back reaches the start.
    expect(api().value).toBe("a");
    expect(api().canUndo).toBe(false);
    act(() => api().redo());
    act(() => api().redo());
    expect(api().value).toBe("abcd");
    expect(api().canRedo).toBe(false);
  });
});

describe("switching charts within a family", () => {
  it("keeps the data, compatible fields and shared options", async () => {
    const { changeCanvasPreset } =
      await import("@/components/dashboard/custom-dashboards/canvas-editor-model");
    const { compileCanvasVisualization, getCanvasPreset } =
      await import("@/lib/custom-dashboards/contract/visualization-v2");
    const line = scaffoldCanvasCard(blankCanvasCard(), "line", {
      siteId: "site",
    })!;
    const visual = {
      ...line.visualization,
      options: { legend: "hide", interpolation: "monotone" },
    } as typeof line.visualization;
    const step = changeCanvasPreset(visual, "step");
    expect(step.presetId).toBe("step");
    expect(step.bindings).toEqual(
      line.visualization.mode === "preset" ? line.visualization.bindings : {},
    );
    // Legend is shared; the curve shape is what step replaces.
    expect(step.options).toEqual({ legend: "hide" });
    // Scatter to bubble keeps x and y and names the missing size.
    const scatter = scaffoldCanvasCard(blankCanvasCard(), "scatter", {
      siteId: "site",
    })!;
    const bubble = changeCanvasPreset(scatter.visualization, "bubble");
    expect(Object.keys(bubble.bindings).sort()).toEqual(
      expect.arrayContaining(["x", "y"]),
    );
    // The size it adds is named as required, not filled silently.
    expect(bubble.bindings.size).toBeUndefined();
    expect(
      compileCanvasVisualization(bubble, "fat").ok ||
        compileCanvasVisualization(bubble, "fat"),
    ).toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({
          path: ["bindings", "size"],
          code: "ROLE_REQUIRED",
        }),
      ]),
    });
    expect(getCanvasPreset("bubble")?.roles.size?.min).toBe(1);
  });
});

type EditorStart = Parameters<typeof useCanvasEditorDraft>[0];

function useEditingSession(start: EditorStart) {
  const draft = useCanvasEditorDraft(start);
  const { fields } = useCanvasEditorSchema({
    card: draft.card,
    setCard: draft.setCard,
    read: undefined,
    locale: "en",
  });
  const actions = useCanvasEditorActions({
    card: draft.card,
    setCard: draft.setCard,
    size: draft.size,
    setSize: draft.setSize,
    fields,
    site: start.site,
    funnelId: undefined,
    initialFact: start.initialFact,
    fromExample: !start.initialCard,
    copy: (key) =>
      key === "removedWith" ? "{steps} steps; {fields} fields" : key,
  });
  return { draft, actions };
}

describe("editing the data behind a chart", () => {
  const roots: ReturnType<typeof createRoot>[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount());
  });

  function mount(initialCard?: EditorStart["initialCard"]) {
    let session!: ReturnType<typeof useEditingSession>;
    function Probe() {
      session = useEditingSession({
        initialCard,
        initialSize: undefined,
        site: "site-a",
        initialFact: "visit",
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    roots.push(root);
    act(() => root.render(<Probe />));
    return () => session;
  }

  it("moves an example to the selected event source, but preserves an authored query when switching charts", () => {
    const api = mount();
    const original = api().draft.card.queries[0]!;
    act(() =>
      api().actions.changeQuery(
        original,
        makeCanvasQuery("site-b", "explore", original.id, "event"),
      ),
    );
    const event = api().draft.card.queries[0]!;
    expect(event).toMatchObject({
      source: { type: "site", siteId: "site-b" },
      kind: "explore",
      definition: { source: "event" },
    });
    expect(event.id).not.toBe(original.id);
    const authored = { ...event, label: "Paid orders" };
    act(() => api().actions.changeQuery(event, authored));
    const queries = api().draft.card.queries;
    act(() => api().actions.choosePreset("step"));
    expect(api().actions.currentPreset).toBe("step");
    expect(api().draft.card.queries).toEqual(queries);
    expect(api().draft.card.queries[0]).toEqual(authored);
    act(() => api().actions.applyExample());
    expect(api().draft.card.queries[0]).toMatchObject({
      source: { type: "site", siteId: "site-a" },
      definition: { source: "event" },
    });
    expect(api().draft.card.queries[0]!.id).not.toBe(authored.id);
  });

  it("removes a query with its dependent step and field settings, and restores them together on undo", () => {
    const original = scaffoldCanvasCard(blankCanvasCard(), "diverging-bar", {
      siteId: "site-a",
    })!;
    const api = mount(original);
    expect(api().draft.dirty).toBe(false);
    act(() => api().actions.removeData([original.queries[0]!.id]));
    const removed = api().draft.card;
    expect(removed.queries).toEqual([]);
    expect(removed.transforms).toEqual([]);
    expect(removed.visualization).toMatchObject({
      mode: "preset",
      bindings: {},
    });
    expect(api().actions.removal).toMatch(/^1 steps; [1-9]\d* fields$/);
    expect(api().draft.dirty).toBe(true);
    act(() => api().draft.history.undo());
    expect(api().draft.card).toEqual(original);
    expect(api().draft.dirty).toBe(false);
    act(() => api().draft.history.redo());
    expect(api().draft.card).toEqual(removed);
    act(() => api().actions.clearRemoval());
    expect(api().actions.removal).toBeNull();
  });
});
