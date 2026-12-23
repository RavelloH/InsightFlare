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
  canvasDatasetLabeler,
  useCanvasEditorActions,
  useCanvasEditorDraft,
  useCanvasEditorSchema,
} from "@/components/dashboard/custom-dashboards/canvas-editor-state";
import {
  EDITOR_HISTORY_MERGE_MS,
  useEditorHistory,
} from "@/components/dashboard/custom-dashboards/use-editor-history";
import type { DashboardCardV2 } from "@/lib/custom-dashboards/contract/config-v2";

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

describe("editor state", () => {
  const roots: (() => void)[] = [];
  afterEach(() => {
    for (const unmount of roots.splice(0)) unmount();
  });
  const copy = (key: string) =>
    ({ queryLabel: "Query {index}", stepLabel: "Step {index}" })[key] ??
    "{steps} steps, {fields} fields";

  function mount(
    options: {
      initialCard?: DashboardCardV2;
      site?: string;
    } = {},
  ) {
    const { initialCard, site = "site" } = options;
    let api!: ReturnType<typeof useAll>;
    function useAll() {
      const draft = useCanvasEditorDraft({
        initialCard,
        initialSize: undefined,
        site,
        initialFact: "visit",
      });
      const schema = useCanvasEditorSchema({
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
        fields: schema.fields,
        site,
        funnelId: undefined,
        initialFact: "visit",
        fromExample: !initialCard,
        copy: copy as never,
      });
      return { draft, schema, actions };
    }
    function Probe() {
      api = useAll();
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    roots.push(() => act(() => root.unmount()));
    return () => api;
  }
  const preset = (card: DashboardCardV2) =>
    card.visualization.mode === "preset" ? card.visualization.presetId : null;

  it("starts a new card with an example that follows the picked chart", () => {
    const api = mount();
    expect(preset(api().draft.card)).toBe("line");
    expect(api().draft.dirty).toBe(false);
    expect(api().schema.fields.length).toBeGreaterThan(0);
    expect(api().actions.currentFact).toBe("visit");

    act(() => api().actions.choosePreset("donut"));
    expect(preset(api().draft.card)).toBe("donut");
    expect(api().draft.dirty).toBe(true);
    act(() => api().actions.choosePreset("geo-map"));
    expect(preset(api().draft.card)).toBe("geo-map");

    // Reading events instead brings the chart's event example.
    act(() => api().actions.choosePreset("donut"));
    const query = api().draft.card.queries[0]!;
    act(() =>
      api().actions.changeQuery(
        query,
        makeCanvasQuery("site", "explore", query.id, "event"),
      ),
    );
    expect(api().actions.currentFact).toBe("event");
    act(() => api().actions.applyExample());
    expect(api().draft.card.queries.length).toBeGreaterThan(0);

    // A changed query is the user's own: it is replaced in place.
    const own = api().draft.card.queries[0]!;
    act(() => api().actions.changeQuery(own, { ...own, label: "Mine" }));
    expect(api().draft.card.queries[0]!.label).toBe("Mine");
    const label = canvasDatasetLabeler(api().draft.card, copy as never);
    expect(label(own.id)).toBe("Mine");
    expect(label("unknown")).toBe("unknown");
  });

  it("adds, edits and removes data together with what reads it", () => {
    const card = scaffoldCanvasCard(blankCanvasCard(), "diverging-bar", {
      siteId: "site",
    })!;
    const api = mount({ initialCard: card });
    const step = card.transforms[0]!;
    const label = canvasDatasetLabeler(card, copy as never);
    expect(label(card.queries[0]!.id)).toBe("Query 1");
    expect(label(step.id)).toBe("Step 1");

    act(() => api().actions.addQuery());
    expect(api().draft.card.queries).toHaveLength(2);
    act(() => api().actions.changeTransforms([...card.transforms]));
    expect(api().actions.removal).toBeNull();
    act(() => api().actions.changeTransforms([]));
    expect(api().draft.card.transforms).toEqual([]);
    expect(api().actions.removal).toContain("0 steps");
    act(() => api().actions.clearRemoval());
    expect(api().actions.removal).toBeNull();
    act(() =>
      api().actions.removeData(api().draft.card.queries.map(({ id }) => id)),
    );
    expect(api().draft.card.queries).toEqual([]);
    act(() => api().actions.changeVisual(card.visualization));
    expect(api().draft.card.visualization).toEqual(card.visualization);
  });

  it("has no example to add without a site", () => {
    const api = mount({ site: "" });
    expect(api().draft.card.queries).toEqual([]);
    act(() => api().actions.addQuery());
    act(() => api().actions.applyExample());
    act(() => api().actions.choosePreset("metric"));
    expect(api().draft.card.queries).toEqual([]);
  });
});

describe("removing data from a spec card", () => {
  it("drops the layers, facet and follow-on steps that read it", () => {
    const at = (datasetId: string) => ({ datasetId, fieldId: "value" });
    const card = {
      ...blankCanvasCard(),
      transforms: [
        {
          id: "sum",
          kind: "formula",
          inputs: [],
          params: { outputs: [{ variables: [{ ref: at("gone") }] }] },
        },
      ],
      visualization: {
        mode: "spec",
        layers: [{ channels: { x: at("kept"), y: at("sum"), z: undefined } }],
        overrides: [{ ref: at("gone"), style: {} }],
        specialized: { datasetId: "gone" },
        composition: { kind: "facet", by: at("sum") },
      },
    } as unknown as DashboardCardV2;
    const removed = removeCanvasDataset(card, "gone");
    expect(removed.transforms).toBe(1);
    expect(removed.bindings).toBe(2);
    expect(removed.card.visualization).toMatchObject({
      specialized: undefined,
      composition: { kind: "single" },
      overrides: [],
    });
  });
});
