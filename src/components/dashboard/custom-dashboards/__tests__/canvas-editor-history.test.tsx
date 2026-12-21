import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  blankCanvasCard,
  removeCanvasDataset,
} from "@/components/dashboard/custom-dashboards/canvas-editor-model";
import { scaffoldCanvasCard } from "@/components/dashboard/custom-dashboards/canvas-editor-scaffold";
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
