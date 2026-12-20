import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChartRail } from "@/components/dashboard/custom-dashboards/canvas-chart-rail";
import { canvasCopy } from "@/components/dashboard/custom-dashboards/canvas-editor-copy";
import {
  CANVAS_GROUPS,
  canvasChartTree,
  getCanvasPreset,
  P3_PRESETS,
  type PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";

vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

describe("chart registry tree", () => {
  it("derives 8 categories, 30 families and 48 charts, each in one place", () => {
    const tree = canvasChartTree();
    expect(tree).toHaveLength(8);
    expect(tree.flatMap(({ groups }) => groups)).toHaveLength(30);
    const leaves = tree.flatMap(({ groups }) =>
      groups.flatMap(({ presets }) => presets),
    );
    expect(leaves).toHaveLength(48);
    expect(new Set(leaves).size).toBe(48);
    expect([...leaves].sort()).toEqual(P3_PRESETS.map(({ id }) => id).sort());
    for (const { category, groups } of tree)
      for (const group of groups) {
        expect(group.presets.length).toBeGreaterThan(0);
        for (const id of group.presets)
          expect(getCanvasPreset(id)?.category).toBe(category);
      }
    expect(CANVAS_GROUPS).toHaveLength(30);
  });

  it("restores step, streamgraph, violin and slope as charts drawn by their family", () => {
    const forms: Record<string, [PresetId, string]> = {
      step: ["line", "time-series"],
      streamgraph: ["area", "time-series"],
      violin: ["density", "density"],
      slope: ["dumbbell", "paired-comparison"],
    };
    for (const [id, [base, group]] of Object.entries(forms)) {
      const preset = getCanvasPreset(id)!;
      expect(preset.drawAs?.preset).toBe(base);
      expect(preset.group).toBe(group);
      expect(getCanvasPreset(base)?.group).toBe(group);
    }
  });
});

describe("chart rail", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });
  const copy = (key: Parameters<typeof canvasCopy>[1]) => canvasCopy("en", key);

  function mount(value: PresetId | undefined, onChange = vi.fn()) {
    const node = document.createElement("div");
    document.body.appendChild(node);
    const root = createRoot(node);
    act(() =>
      root.render(
        <ChartRail
          value={value}
          recommended={[]}
          fields={[]}
          locale="en"
          copy={copy}
          onChange={onChange}
        />,
      ),
    );
    cleanups.push(() => {
      act(() => root.unmount());
      node.remove();
    });
    // The wide-screen tree is the first rendering.
    const tree = node.querySelector(".xl\\:flex")!;
    return { tree, onChange };
  }
  const chart = (tree: Element, id: string) =>
    tree.querySelector<HTMLButtonElement>(`[data-chart="${id}"]`);
  const heading = (tree: Element, text: string) =>
    Array.from(tree.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) =>
        button.getAttribute("aria-expanded") !== null &&
        button.textContent?.startsWith(text),
    );

  it("starts with every family open and marks the chart in use", () => {
    const { tree } = mount("violin");
    expect(chart(tree, "violin")?.getAttribute("aria-checked")).toBe("true");
    expect(chart(tree, "density")).toBeTruthy();
    expect(chart(tree, "step")).toBeTruthy();
    // Single-chart families show the chart directly.
    expect(chart(tree, "histogram")).toBeTruthy();
  });

  it("folds a family on its heading and picks a chart only on a leaf", () => {
    const { tree, onChange } = mount("metric");
    const family = heading(tree, "Time series")!;
    expect(family.getAttribute("aria-expanded")).toBe("true");
    act(() => family.click());
    expect(onChange).not.toHaveBeenCalled();
    expect(family.getAttribute("aria-expanded")).toBe("false");
    expect(chart(tree, "streamgraph")).toBeNull();
    act(() => family.click());
    expect(family.getAttribute("aria-expanded")).toBe("true");
    for (const id of [
      "line",
      "area",
      "time-bar",
      "combo",
      "step",
      "streamgraph",
    ])
      expect(chart(tree, id), id).toBeTruthy();
    act(() => chart(tree, "streamgraph")!.click());
    expect(onChange).toHaveBeenCalledWith("streamgraph");
  });

  it("searches names, families, categories and IDs, then restores", () => {
    const { tree } = mount("metric");
    const search = tree.querySelector<HTMLInputElement>("input")!;
    const type = (text: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )!.set!.call(search, text);
        search.dispatchEvent(new Event("input", { bubbles: true }));
      });
    type("slope");
    expect(chart(tree, "slope")).toBeTruthy();
    expect(chart(tree, "metric")).toBeNull();
    type("paired");
    expect(chart(tree, "dumbbell")).toBeTruthy();
    expect(chart(tree, "slope")).toBeTruthy();
    type("zzz");
    expect(tree.textContent).toContain(copy("chartSearchEmpty"));
    type("");
    expect(chart(tree, "metric")).toBeTruthy();
    expect(chart(tree, "slope")).toBeTruthy();
  });
});
