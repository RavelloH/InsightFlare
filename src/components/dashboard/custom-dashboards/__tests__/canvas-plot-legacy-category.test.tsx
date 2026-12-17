import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CanvasBasicPlot } from "@/components/dashboard/custom-dashboards/canvas-plot-basic";
import {
  legacyCanvasBarRows,
  legacyCanvasCategorySlices,
  legacyCanvasRadarRows,
  legacyCanvasRankingRows,
  legacyCanvasTableRows,
} from "@/components/dashboard/custom-dashboards/canvas-plot-legacy-category";
import { buildCanvasViewModel } from "@/components/dashboard/custom-dashboards/canvas-view-model";
import { datasetValue } from "@/lib/analytics/dataset";
import { presetVisualizationSchema } from "@/lib/custom-dashboards/contract/visualization-v2";
import { adaptFixedDataset } from "@/lib/custom-dashboards/query/canvas-fixed-dataset";
import { getMessages } from "@/lib/i18n/messages";

const messages = getMessages("en");

function breakdown(full: boolean, table = false) {
  return adaptFixedDataset("report", {
    definitionId: "traffic.views",
    shape: "category-series",
    status: "ok",
    shareBasis: full ? "all-views" : "returned-counts",
    series: {
      dimension: "page.path",
      truncated: true,
      ...(full ? { totalViews: 100 } : {}),
      ...(table ? { legacyTable: true } : {}),
      items: [
        {
          key: "__other",
          label: "/first",
          value: 30,
          legacyTableCounts: { views: 30, visitors: 19, sessions: 29 },
        },
        {
          key: "/second",
          label: "/second",
          value: 20,
          legacyTableCounts: { views: 20, visitors: 7, sessions: 12 },
        },
      ],
    },
  });
}
const ref = (fieldId: string) => ({ datasetId: "report", fieldId });
const ratio = presetVisualizationSchema.parse({
  mode: "preset",
  presetId: "ratio-bar",
  presetVersion: 1,
  bindings: { category: [ref("category")], weight: [ref("value")] },
});

describe("migrated Canvas category views", () => {
  it("uses real visit denominator for unseen remainder and a safe synthetic key", () => {
    const model = buildCanvasViewModel(
      ratio,
      [breakdown(true)],
      [],
      "cube",
      true,
    );
    expect(model.issues).toEqual([]);
    const slices = legacyCanvasCategorySlices(
      model.roles.category?.[0],
      model.roles.weight?.[0],
      1,
      "Other",
      "Unlisted",
    );
    expect(slices).toEqual([
      {
        key: "__other",
        label: "/first",
        value: 30,
        share: 0.3,
        synthetic: false,
      },
      {
        key: "__other_",
        label: "Unlisted",
        value: 70,
        share: 0.7,
        synthetic: true,
      },
    ]);
    const html = renderToStaticMarkup(
      <CanvasBasicPlot
        model={model}
        size="cube"
        locale="en"
        messages={messages}
      />,
    );
    expect(html).toContain('data-canvas-mark="legacy-ratio-segment"');
    expect(html).toContain("background:var(--muted-foreground)");
    expect(html).toContain(messages.customDashboards.fullCategoryOther);
  });

  it("keeps a returned top-N tail separate from population shares and never enables V2 composition", () => {
    const data = breakdown(false);
    const model = buildCanvasViewModel(ratio, [data], [], "cube", true);
    const series = legacyCanvasCategorySlices(
      model.roles.category?.[0],
      model.roles.weight?.[0],
      1,
      "Other",
      "Unlisted",
    );
    expect(
      series.map(({ value, label, share }) => [value, label, share]),
    ).toEqual([
      [30, "/first", 0.6],
      [20, "Other", 0.4],
    ]);
    expect(
      legacyCanvasCategorySlices(
        model.roles.category?.[0],
        model.roles.weight?.[0],
        2,
        "Other",
        "Unlisted",
      ).some(({ synthetic }) => synthetic),
    ).toBe(false);
    expect(buildCanvasViewModel(ratio, [data], [], "cube").issues).not.toEqual(
      [],
    );
  });

  it("keeps the old native table row label, precise three counts and missing-value protection", () => {
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "table",
      presetVersion: 1,
      bindings: {
        dimensions: [ref("category")],
        measures: ["views", "visitors", "sessions"].map(ref),
      },
    });
    const data = breakdown(true, true);
    const table = buildCanvasViewModel(visual, [data], [], "fat", true);
    expect(table.issues).toEqual([]);
    expect(legacyCanvasTableRows(table)?.rows).toEqual([
      {
        key: "__other",
        label: "/first",
        values: { views: 30, visitors: 19, sessions: 29 },
      },
      {
        key: "/second",
        label: "/second",
        values: { views: 20, visitors: 7, sessions: 12 },
      },
    ]);
    const html = renderToStaticMarkup(
      <CanvasBasicPlot
        model={table}
        size="fat"
        locale="en"
        messages={messages}
      />,
    );
    expect(html).toContain("/first");
    expect(html).toContain(
      messages.customDashboards.definitions["traffic.visitors"],
    );
    const bad = {
      ...data,
      rows: data.rows.map((row) => ({
        ...row,
        values: { ...row.values, sessions: datasetValue(undefined) },
      })),
    };
    expect(
      legacyCanvasTableRows(
        buildCanvasViewModel(visual, [bad], [], "fat", true),
      ),
    ).toBeNull();
  });
});

describe("migrated V1 ranking tables", () => {
  it("renders one-measure rankings and tables as the V1 table with its definition header", () => {
    const data = breakdown(true);
    const ranking = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "ranking",
      presetVersion: 1,
      bindings: { category: [ref("category")], value: [ref("value")] },
    });
    const model = buildCanvasViewModel(ranking, [data], [], "tall", true);
    expect(model.issues).toEqual([]);
    const rows = legacyCanvasRankingRows(model);
    expect(rows?.rows).toEqual([
      { key: "__other", label: "/first", values: { value: 30 } },
      { key: "/second", label: "/second", values: { value: 20 } },
    ]);
    expect(rows?.columns).toEqual([
      { key: "value", definition: "traffic.views" },
    ]);
    const html = renderToStaticMarkup(
      <CanvasBasicPlot
        model={model}
        size="tall"
        locale="en"
        messages={messages}
      />,
    );
    expect(html).toContain(
      messages.customDashboards.definitions["traffic.views"],
    );
    expect(html).toContain("/second");
    const table = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "table",
      presetVersion: 1,
      bindings: { dimensions: [ref("category")], measures: [ref("value")] },
    });
    expect(
      legacyCanvasRankingRows(
        buildCanvasViewModel(table, [data], [], "tall", true),
      )?.rows,
    ).toHaveLength(2);
    // Native canvas data, a missing count or extra fields keep the canvas table.
    expect(
      legacyCanvasRankingRows(
        buildCanvasViewModel(ranking, [data], [], "tall"),
      ),
    ).toBeNull();
    const missing = {
      ...data,
      rows: data.rows.map((row) => ({
        ...row,
        values: { ...row.values, value: datasetValue(undefined) },
      })),
    };
    expect(
      legacyCanvasRankingRows(
        buildCanvasViewModel(ranking, [missing], [], "tall", true),
      ),
    ).toBeNull();
    const wide = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "table",
      presetVersion: 1,
      bindings: {
        dimensions: [ref("category")],
        measures: [ref("value"), ref("value")],
      },
    });
    expect(
      legacyCanvasRankingRows(
        buildCanvasViewModel(wide, [data], [], "tall", true),
      ),
    ).toBeNull();
  });
});

describe("original legacy category geometry", () => {
  it("preserves the horizontal source order, first-seen labels, category cap and missing cells", () => {
    const first = breakdown(false);
    const second = {
      ...first,
      id: "secondary",
      rows: [
        ...first.rows.slice(1),
        {
          key: [datasetValue("/new")],
          values: {
            category: datasetValue("/new"),
            label: datasetValue("/third"),
            value: datasetValue(5),
          },
        },
      ],
    };
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "category-bar",
      presetVersion: 1,
      bindings: {
        category: [ref("category")],
        value: [ref("value"), { datasetId: "secondary", fieldId: "value" }],
      },
    });
    const model = buildCanvasViewModel(
      visual,
      [first, second],
      [],
      "tall",
      true,
    );
    expect(model.issues).toEqual([]);
    expect(legacyCanvasBarRows(model, "tall")?.rows).toEqual([
      { key: "__other", label: "/first", values: [30, null] },
      { key: "/second", label: "/second", values: [20, 20] },
      { key: "/new", label: "/third", values: [null, 5] },
    ]);
    expect(legacyCanvasBarRows(model, "cube")?.rows).toHaveLength(2);
    const markup = renderToStaticMarkup(
      <CanvasBasicPlot
        model={model}
        size="tall"
        locale="en"
        messages={messages}
        legacySourceLabels={{ report: "Main site", secondary: "Other site" }}
      />,
    );
    expect(markup).toContain('data-canvas-orientation="horizontal"');
    expect(markup).toContain('data-value-state="missing"');
    expect(markup.indexOf("Main site")).toBeLessThan(
      markup.indexOf("Other site"),
    );
    expect(
      legacyCanvasBarRows(
        buildCanvasViewModel(visual, [first, second], [], "tall"),
        "tall",
      ),
    ).toBeNull();
  });

  it("keeps the old radar's first six reported axes in ranked order", () => {
    const base = breakdown(false);
    const data = {
      ...base,
      rows: Array.from({ length: 8 }, (_, i) => ({
        key: [datasetValue("key-" + i)],
        values: {
          category: datasetValue("key-" + i),
          label: datasetValue("/" + i),
          value: datasetValue(19 - i),
        },
      })),
    };
    const visual = presetVisualizationSchema.parse({
      mode: "preset",
      presetId: "radar",
      presetVersion: 1,
      bindings: { dimension: [ref("category")], value: [ref("value")] },
    });
    const model = buildCanvasViewModel(visual, [data], [], "cube", true);
    expect(model.issues).toEqual([]);
    expect(legacyCanvasRadarRows(model)?.rows).toHaveLength(6);
    expect(legacyCanvasRadarRows(model)?.rows.at(-1)).toEqual({
      label: "/5",
      value: 14,
    });
    expect(
      legacyCanvasRadarRows(buildCanvasViewModel(visual, [data], [], "cube")),
    ).toBeNull();
  });
});
