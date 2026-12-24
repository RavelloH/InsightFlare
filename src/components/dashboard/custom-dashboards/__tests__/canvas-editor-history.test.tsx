import { act, StrictMode } from "react";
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
import {
  type DashboardCardV2,
  dashboardCardV2Schema,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  compileCanvasVisualization,
  type PresetId,
} from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  canvasSchemaResolvers,
  inferCanvasCardSchema,
} from "@/lib/custom-dashboards/query/canvas-card-schema";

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

  it("takes a preset's card back together with its size", () => {
    let draft!: ReturnType<typeof useCanvasEditorDraft>;
    const start = scaffoldCanvasCard(blankCanvasCard(), "metric", {
      siteId: "site",
    })!;
    const preset = scaffoldCanvasCard(blankCanvasCard(), "table", {
      siteId: "site",
    })!;
    function Probe() {
      draft = useCanvasEditorDraft({
        initialCard: start,
        initialSize: "cube",
        site: "site",
        initialFact: "visit",
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<Probe />));
    roots.push(() => act(() => root.unmount()));
    // An edit just before does not merge with the replacement.
    act(() => draft.setCard((card) => ({ ...card, title: "Mine" })));
    act(() => draft.replaceCard(preset, "tall"));
    expect(draft.size).toBe("tall");
    expect(draft.card).toEqual({ ...preset, id: start.id });
    act(() => draft.history.undo());
    expect(draft.size).toBe("cube");
    expect(draft.card).toEqual({ ...start, title: "Mine" });
    act(() => draft.history.redo());
    expect([draft.size, draft.card.queries]).toEqual(["tall", preset.queries]);
  });

  it("keeps edits apart when React replays an update", () => {
    vi.useFakeTimers();
    let api!: ReturnType<typeof useEditorHistory<string>>;
    function Probe() {
      api = useEditorHistory(() => "a");
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() =>
      root.render(
        <StrictMode>
          <Probe />
        </StrictMode>,
      ),
    );
    roots.push(() => act(() => root.unmount()));
    act(() => {
      api.set("first");
      vi.advanceTimersByTime(EDITOR_HISTORY_MERGE_MS + 1);
      api.set("second");
    });
    act(() => api.undo());
    expect(api.value).toBe("first");
    act(() => api.undo());
    expect(api.value).toBe("a");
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
    vi.useRealTimers();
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

  it("undoes an added exact cast and restores the same saved field on redo", () => {
    const initial = dashboardCardV2Schema.parse({
      id: "cast-card",
      queries: [
        {
          id: "q",
          kind: "fixed",
          shape: "scalar",
          definitionId: "traffic.views",
          source: { type: "site", siteId: "site-a" },
          context: { filterMode: "inherit" },
        },
      ],
      transforms: [],
      visualization: {
        mode: "preset",
        presetId: "metric",
        presetVersion: 1,
        bindings: { value: [{ datasetId: "q", fieldId: "value" }] },
      },
    });
    const api = mount(initial);
    const step = {
      id: "converted_views",
      kind: "cast" as const,
      inputs: ["q"],
      params: {
        fieldId: "value",
        as: "views_text",
        mode: "integer-to-text" as const,
      },
    };
    act(() => api().actions.changeTransforms([step]));
    expect(api().draft.card.transforms).toEqual([step]);
    act(() => api().draft.history.undo());
    expect(api().draft.card).toEqual(initial);
    act(() => api().draft.history.redo());
    const restored = dashboardCardV2Schema.parse(
      JSON.parse(JSON.stringify(api().draft.card)),
    );
    expect(restored).toEqual({ ...initial, transforms: [step] });
  });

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

  it("keeps the kind of data and the source picked on an example", () => {
    const pick = (preset: PresetId) => {
      const api = mount();
      act(() => api().actions.choosePreset(preset));
      const original = api().draft.card.queries[0]!;
      expect(original.kind).toBe("fixed");
      const source = { type: "team" as const, teamId: "team" };
      act(() => api().actions.changeQuery(original, { ...original, source }));
      const visits = {
        ...makeCanvasQuery("site-a", "explore", original.id, "visit"),
        source,
      };
      act(() => api().actions.changeQuery({ ...original, source }, visits));
      return { source, visits, card: api().draft.card };
    };
    // The line chart still has its days to draw.
    const line = pick("line");
    expect(line.card.queries).toMatchObject([
      {
        source: line.source,
        definition: {
          source: "visit",
          interval: "day",
          dimensions: [{ field: { field: "visitedAt" } }],
        },
      },
    ]);
    expect(
      compileCanvasVisualization(line.card.visualization, "fat"),
    ).toMatchObject({ ok: true });
    // A chart without a visit example takes the query as picked.
    const gauge = pick("gauge");
    expect(gauge.card.queries).toEqual([gauge.visits]);
  });

  it("fits the chosen recipe, then keeps a second source and its pipeline independently editable", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const api = mount();
    // A Metric card can use one cell; the paired comparison cannot.
    act(() => api().actions.choosePreset("metric"));
    expect(api().actions.currentPreset).toBe("metric");
    act(() => api().draft.setSize("cube"));
    act(() => api().actions.choosePreset("dumbbell"));
    expect(api().draft.size).toBe("tall");
    const recipe = api().draft.card;
    expect(recipe.visualization).toMatchObject({
      mode: "preset",
      presetId: "dumbbell",
    });
    expect(recipe.queries.length).toBeGreaterThan(0);
    expect(recipe.queries[0]!.source).toEqual({
      type: "site",
      siteId: "site-a",
    });
    act(() => api().actions.addQuery());
    const extended = api().draft.card.queries;
    expect(extended.slice(0, -1)).toEqual(recipe.queries);
    const added = extended.at(-1)!;
    expect(added.id).not.toBe(recipe.queries[0]!.id);
    expect(added).toMatchObject({
      kind: "explore",
      source: { type: "site", siteId: "site-a" },
    });
    const step = {
      id: "second-views",
      kind: "project" as const,
      inputs: [added.id],
      params: { fields: [{ fieldId: "views" }] },
    };
    act(() => api().actions.changeTransforms([...recipe.transforms, step]));
    expect(api().draft.card.transforms.at(-1)).toEqual(step);
    // This is a separate edit after the normal typing coalescing interval.
    vi.setSystemTime(Date.now() + EDITOR_HISTORY_MERGE_MS + 1);
    // Removing the calculated data through the pipeline is not deleting its source.
    act(() => api().actions.changeTransforms(recipe.transforms));
    expect(api().draft.card.transforms).toEqual(recipe.transforms);
    expect(api().draft.card.queries).toEqual(extended);
    expect(api().draft.card.visualization).toEqual(recipe.visualization);
    act(() => api().draft.history.undo());
    expect(api().draft.card.transforms.at(-1)).toEqual(step);
    expect(api().draft.card.queries).toEqual(extended);
  });

  it("removes a source and its derived layer bindings without rebinding the independent layer", () => {
    const line = scaffoldCanvasCard(blankCanvasCard(), "line", {
      siteId: "site-a",
    })!;
    if (line.visualization.mode !== "preset")
      throw new Error("Expected the line recipe");
    const time = line.visualization.bindings.time![0]!.fieldId;
    const value = line.visualization.bindings.value![0]!.fieldId;
    const ref = (datasetId: string, fieldId: string) => ({
      datasetId,
      fieldId,
    });
    const project = (id: string, input: string) => ({
      id,
      kind: "project",
      inputs: [input],
      params: { fields: [{ fieldId: time }, { fieldId: value }] },
    });
    const layer = (id: string, mark: string, datasetId: string) => ({
      id,
      mark,
      channels: { x: ref(datasetId, time), y: ref(datasetId, value) },
    });
    const a = line.queries[0]!;
    const b = {
      ...a,
      id: "second-source",
      source: { type: "site", siteId: "site-b" },
    };
    const card = dashboardCardV2Schema.parse({
      ...line,
      title: "Site traffic overlay",
      queries: [a, b],
      transforms: [
        project("first-pass", a.id),
        project("first-plotted", "first-pass"),
        project("second-plotted", b.id),
      ],
      visualization: {
        mode: "spec",
        specVersion: 1,
        coordinate: "cartesian",
        layers: [
          layer("first", "line", "first-plotted"),
          layer("second", "area", "second-plotted"),
          {
            id: "goal",
            mark: "rule",
            channels: {},
            reference: { value: 10, label: "Daily goal" },
          },
        ],
        scales: [{ axis: "x", type: "time" }],
        overrides: [
          { ref: ref("first-plotted", value), style: { label: "Primary" } },
          { ref: ref("second-plotted", value), style: { label: "Comparison" } },
        ],
      },
    });
    if (card.visualization.mode !== "spec")
      throw new Error("Expected a layered spec");
    const resolve = canvasSchemaResolvers(inferCanvasCardSchema(card));
    expect(
      compileCanvasVisualization(
        card.visualization,
        "fat",
        resolve.field,
        resolve.kind,
      ).ok,
    ).toBe(true);
    const api = mount(card);
    act(() => api().actions.removeData([a.id]));
    const after = api().draft.card;
    expect(after.queries).toEqual([card.queries[1]]);
    expect(after.transforms).toEqual([card.transforms[2]]);
    const [first, ...independentLayers] = card.visualization.layers;
    expect(after.visualization).toEqual({
      ...card.visualization,
      layers: [{ ...first, channels: {} }, ...independentLayers],
      overrides: [card.visualization.overrides[1]],
    });
    expect(api().actions.removal).toBe("2 steps; 3 fields");
    // It is an unfinished edit, not a secretly rebound first site.
    expect(compileCanvasVisualization(after.visualization, "fat").ok).toBe(
      false,
    );
    act(() => api().draft.history.undo());
    expect(api().draft.card).toEqual(card);
    expect(api().draft.dirty).toBe(false);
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
