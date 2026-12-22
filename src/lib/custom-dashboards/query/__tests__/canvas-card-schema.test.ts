// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { showcaseCardCases } from "@/components/dashboard/custom-dashboards/__tests__/canvas-showcase-cases";
import * as canvasRuntime from "@/lib/analytics/canvas-transforms";
import type { DatasetColumn } from "@/lib/analytics/dataset";
import {
  applyPrivateCanvasVisitProject,
  buildPrivateCanvasVisitCard,
  privateCanvasIndependentVisitMetric,
  privateCanvasPreviewCardSchema,
  privateCanvasVisitProjectState,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  compileScopedVisitAlignment,
  inferCanvasCardSchema,
} from "@/lib/custom-dashboards/query/canvas-card-schema";
import { readDemoCanvasCardData } from "@/lib/demo/runtime/canvas-card-data";

const NOW = Date.parse("2026-12-16T16:00:00Z");

const shape = (column: DatasetColumn) => ({
  id: column.id,
  role: column.role,
  type: column.type,
  unit: column.unit,
  additivity: column.additivity,
  semanticType: column.semanticType,
  dimensionIdentity: column.dimensionIdentity ?? null,
});

const reportWindow = { fromMs: NOW - 3_600_000, toMs: NOW, timeZone: "UTC" };

function scopedAlignmentCard() {
  const team = buildPrivateCanvasVisitCard("scoped", "Separate totals", {
    type: "team",
    teamId: "tenant",
  });
  const subset = buildPrivateCanvasVisitCard("chosen", "", {
    type: "sites",
    siteIds: ["s1", "s2"],
  });
  if (!team || !subset) throw new Error("Expected two allowed Views shapes");
  return privateCanvasPreviewCardSchema.parse({
    ...team,
    queries: [team.queries[0], { ...subset.queries[0], id: "chosen-views" }],
    transforms: [
      {
        id: "named-team",
        kind: "project",
        inputs: ["visit-views"],
        params: {
          fields: [{ fieldId: "views", as: "team-views", label: "Team Views" }],
        },
      },
      {
        id: "aligned",
        kind: "align",
        inputs: ["named-team", "chosen-views"],
        params: {
          mode: "inner",
          broadcast: "right",
          keys: [],
          matchAbsent: "never",
          rightFields: [{ fieldId: "views", as: "chosen-views" }],
        },
      },
    ],
    visualization: {
      mode: "preset",
      presetId: "metric-list",
      presetVersion: 1,
      bindings: {
        values: [
          { datasetId: "aligned", fieldId: "team-views" },
          { datasetId: "aligned", fieldId: "chosen-views" },
        ],
      },
    },
  });
}

describe("static card schema", () => {
  it("compiles two scoped totals through Project and scalar Align without running the row evaluator", () => {
    const runtime = vi
      .spyOn(canvasRuntime, "executeCanvasTransforms")
      .mockImplementation(() => {
        throw new Error("The static compiler may not materialize sample rows");
      });
    try {
      const card = scopedAlignmentCard();
      const compiled = compileScopedVisitAlignment(card, reportWindow);
      if (!compiled.ok) throw new Error(JSON.stringify(compiled.issue));
      const { plan } = compiled;
      expect(plan.card).toEqual(card);
      expect(plan.window).toEqual(reportWindow);
      expect(plan.card.queries.map(({ source }) => source)).toEqual([
        { type: "team", teamId: "tenant" },
        { type: "sites", siteIds: ["s1", "s2"] },
      ]);
      expect(plan.roots).toEqual([
        { datasetId: "aligned", fieldId: "team-views" },
        { datasetId: "aligned", fieldId: "chosen-views" },
      ]);
      const originalColumn = plan.columns.get("visit-views")?.[0];
      expect(originalColumn).toMatchObject({
        id: "views",
        type: "integer",
        role: "measure",
        aggregation: "views",
        nullable: false,
      });
      expect(plan.columns.get("aligned")).toEqual([
        { ...originalColumn, id: "team-views", label: "Team Views" },
        { ...originalColumn, id: "chosen-views" },
      ]);
      expect(runtime).not.toHaveBeenCalled();
    } finally {
      runtime.mockRestore();
    }
  });

  it("infers the scoped signed difference field without querying or evaluating sample rows", () => {
    const runtime = vi
      .spyOn(canvasRuntime, "executeCanvasTransforms")
      .mockImplementation(() => {
        throw new Error("Static inference executed data");
      });
    try {
      const base = scopedAlignmentCard();
      const formula = {
        id: "difference",
        kind: "formula",
        inputs: ["aligned"],
        params: {
          dialect: "expr-v1",
          outputs: [
            {
              fieldId: "delta",
              label: "Difference in views",
              expression: "a - b",
              variables: [
                {
                  name: "a",
                  ref: { datasetId: "aligned", fieldId: "team-views" },
                },
                {
                  name: "b",
                  ref: { datasetId: "aligned", fieldId: "chosen-views" },
                },
              ],
            },
          ],
        },
      };
      const candidate = privateCanvasPreviewCardSchema.parse({
        ...base,
        transforms: [...base.transforms, formula],
        visualization: {
          mode: "preset",
          presetId: "metric",
          presetVersion: 1,
          bindings: { value: [{ datasetId: "difference", fieldId: "delta" }] },
        },
      });
      const result = compileScopedVisitAlignment(candidate, reportWindow);
      if (!result.ok) throw new Error(JSON.stringify(result));
      expect(result.plan.roots).toEqual([
        { datasetId: "difference", fieldId: "delta" },
      ]);
      expect(result.plan.columns.get("difference")?.at(-1)).toMatchObject({
        id: "delta",
        label: "Difference in views",
        type: "number",
        unit: null,
        aggregation: "formula",
        additivity: "non-additive",
      });
      expect(runtime).not.toHaveBeenCalled();
    } finally {
      runtime.mockRestore();
    }
  });

  it("locates missing fields and duplicate outputs before any row evaluation for scoped Align", () => {
    const runtime = vi
      .spyOn(canvasRuntime, "executeCanvasTransforms")
      .mockImplementation(() => {
        throw new Error("An invalid shape must not be executed");
      });
    try {
      const card = scopedAlignmentCard();
      const [project, align] = card.transforms;
      if (project?.kind !== "project" || align?.kind !== "align")
        throw new Error("Expected Project and Align");
      const cases = [
        {
          transforms: [
            { ...project, params: { fields: [{ fieldId: "absent" }] } },
            align,
          ],
          code: "unknown_field",
          path: ["transforms", 0, "params", "fields", 0, "fieldId"],
        },
        {
          transforms: [
            project,
            {
              ...align,
              params: {
                ...align.params,
                rightFields: [{ fieldId: "absent", as: "chosen-views" }],
              },
            },
          ],
          code: "unknown_field",
          path: ["transforms", 1, "params", "rightFields", 0, "fieldId"],
        },
        {
          transforms: [
            project,
            {
              ...align,
              params: {
                ...align.params,
                rightFields: [{ fieldId: "views", as: "team-views" }],
              },
            },
          ],
          code: "duplicate_field",
          path: ["transforms", 1, "params", "rightFields"],
        },
      ] as const;
      for (const item of cases) {
        const candidate = privateCanvasPreviewCardSchema.parse({
          ...card,
          transforms: item.transforms,
        });
        expect(
          compileScopedVisitAlignment(candidate, reportWindow),
        ).toMatchObject({
          ok: false,
          issue: { code: item.code, path: item.path },
        });
      }
      expect(runtime).not.toHaveBeenCalled();
    } finally {
      runtime.mockRestore();
    }
  });

  it("does not admit independent comparison, mixed windows or a single-root card into scoped Align", () => {
    const card = scopedAlignmentCard();
    const [team, chosen] = card.queries;
    const changed = privateCanvasPreviewCardSchema.parse({
      ...card,
      queries: [
        team,
        { ...chosen, context: { ...chosen?.context, comparison: "previous" } },
      ],
    });
    expect(compileScopedVisitAlignment(changed, reportWindow)).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape", path: ["queries", 1] },
    });
    const override = privateCanvasPreviewCardSchema.parse({
      ...card,
      queries: [
        team,
        { ...chosen, context: { ...chosen?.context, range: { preset: "7d" } } },
      ],
    });
    expect(compileScopedVisitAlignment(override, reportWindow)).toMatchObject({
      ok: false,
      issue: { code: "unsupported_shape", path: ["queries", 1] },
    });
    const tooManySites = privateCanvasPreviewCardSchema.parse({
      ...card,
      queries: [team, chosen].map((query, index) => ({
        ...query,
        source: {
          type: "sites",
          siteIds: Array.from({ length: 30 }, (_, site) => index + "-" + site),
        },
      })),
    });
    expect(
      compileScopedVisitAlignment(tooManySites, reportWindow),
    ).toMatchObject({
      ok: false,
      issue: { code: "budget", path: ["queries"] },
    });
    expect(
      compileScopedVisitAlignment(card, { ...reportWindow, fromMs: NOW }),
    ).toMatchObject({
      ok: false,
      issue: { path: ["timeRange"] },
    });
    const single = buildPrivateCanvasVisitCard("unchanged", "", {
      type: "team",
      teamId: "tenant",
    });
    if (!single) throw new Error("Expected the ordinary single-root card");
    expect(compileScopedVisitAlignment(single, reportWindow)).toMatchObject({
      ok: false,
      issue: { path: ["queries"] },
    });
    expect(inferCanvasCardSchema(single).get("visit-views")).toMatchObject({
      status: "known",
      kind: "table",
    });
  });

  it("diagnoses edited scoped-Views cards at the authored field without evaluating any rows", () => {
    const graph = scopedAlignmentCard();
    const [team, subset] = graph.queries;
    const [project, align] = graph.transforms;
    const visual = graph.visualization;
    if (
      !team ||
      !subset ||
      project?.kind !== "project" ||
      align?.kind !== "align" ||
      visual.mode !== "preset"
    )
      throw Error("Expected scoped alignment");
    const first = visual.bindings.values?.[0];
    const second = visual.bindings.values?.[1];
    if (!first || !second) throw Error("Expected two visible values");
    const cases = [
      {
        graph: {
          ...graph,
          queries: [team, { ...subset, source: team.source }],
        },
        code: "unsupported_shape",
        path: ["queries", 1, "source"],
      },
      {
        graph: {
          ...graph,
          queries: [
            team,
            { ...subset, source: { type: "site", siteId: "s1" } },
          ],
        },
        code: "unsupported_shape",
        path: ["queries", 1],
      },
      {
        graph: {
          ...graph,
          transforms: [project],
          visualization: {
            ...visual,
            bindings: {
              values: [
                { datasetId: project.id, fieldId: "team-views" },
                { datasetId: subset.id, fieldId: "views" },
              ],
            },
          },
        },
        code: "unsupported_shape",
        path: ["transforms"],
      },
      {
        graph: {
          ...graph,
          transforms: [project, { ...align, inputs: [team.id, subset.id] }],
        },
        code: "unsupported_shape",
        path: ["transforms", 0],
      },
      {
        graph: {
          ...graph,
          transforms: [project, { ...align, inputs: [project.id, team.id] }],
        },
        code: "unsupported_shape",
        path: ["transforms", 1, "params"],
      },
      {
        graph: {
          ...graph,
          visualization: { ...visual, bindings: { values: [first, first] } },
        },
        code: "unsupported_shape",
        path: ["visualization", "bindings"],
      },
      {
        graph: {
          ...graph,
          visualization: {
            ...visual,
            bindings: {
              values: [first, { ...second, fieldId: "not-returned" }],
            },
          },
        },
        code: "unknown_field",
        path: ["visualization", "bindings", "values", 1],
      },
    ];
    for (const row of cases) {
      const parsed = privateCanvasPreviewCardSchema.parse(row.graph);
      expect(compileScopedVisitAlignment(parsed, reportWindow)).toMatchObject({
        ok: false,
        issue: { code: row.code, path: row.path },
      });
    }
  });

  it("infers a transparent named scoped Views Project without widening the Visitors shape", () => {
    const source = { type: "sites", siteIds: ["a", "b"] } as const;
    const card = buildPrivateCanvasVisitCard("card", "", {
      ...source,
      siteIds: [...source.siteIds],
    });
    const visitors = buildPrivateCanvasVisitCard(
      "visitor",
      "",
      { ...source, siteIds: [...source.siteIds] },
      "visitors",
    );
    if (!card || !visitors) throw new Error("Expected authored base cards");
    const spec = {
      id: "projection",
      as: "projected-views",
      label: "Reviewed visits",
    };
    const projected = applyPrivateCanvasVisitProject(card, spec);
    if (!projected) throw new Error("Expected the closed authoring projection");
    const plan = inferCanvasCardSchema(projected);
    expect(plan.get(spec.id)).toMatchObject({
      status: "known",
      kind: "table",
      columns: [
        { id: spec.as, label: spec.label, type: "integer", role: "measure" },
      ],
    });
    expect(privateCanvasIndependentVisitMetric(projected)).toBe("views");
    expect(privateCanvasVisitProjectState(projected)).toEqual({
      queryId: "visit-views",
      project: spec,
    });
    expect(applyPrivateCanvasVisitProject(projected, null)).toEqual(card);
    expect(applyPrivateCanvasVisitProject(visitors, spec)).toBe(null);
    expect(privateCanvasIndependentVisitMetric(visitors)).toBe("visitors");
    expect(
      privateCanvasPreviewCardSchema.safeParse({
        ...visitors,
        transforms: [
          {
            id: spec.id,
            kind: "project",
            inputs: ["visit-visitors"],
            params: {
              fields: [
                {
                  fieldId: "visitors",
                  as: "projected-visitors",
                  label: "Named visitors",
                },
              ],
            },
          },
        ],
        visualization: {
          ...visitors.visualization,
          bindings: {
            value: [{ datasetId: spec.id, fieldId: "projected-visitors" }],
          },
        },
      }).success,
    ).toBe(false);
  });

  it("matches the columns every showcase card actually reads", async () => {
    const mismatches: Record<string, unknown> = {};
    let compared = 0;
    for (const item of showcaseCardCases()) {
      const schema = inferCanvasCardSchema(item.card);
      const read = await readDemoCanvasCardData({
        config: item.config,
        card: item.card,
        nowMs: NOW,
      });
      for (const dataset of read.datasets) {
        const inferred = schema.get(dataset.id);
        if (!inferred) {
          mismatches[`${item.id}/${dataset.id}`] = "not inferred";
          continue;
        }
        if (inferred.status === "error") {
          mismatches[`${item.id}/${dataset.id}`] =
            `inferred error ${inferred.code}: ${inferred.message}`;
          continue;
        }
        const actual = dataset.columns.map(shape);
        const expected = inferred.columns.map(shape);
        if (inferred.status === "dynamic") {
          // Every certain column is there; the rest come from the data.
          const missing = expected.filter(
            (column) =>
              !actual.some(
                (other) => JSON.stringify(other) === JSON.stringify(column),
              ),
          );
          if (missing.length)
            mismatches[`${item.id}/${dataset.id}`] = { missing };
          compared++;
          continue;
        }
        if (inferred.kind !== dataset.kind)
          mismatches[`${item.id}/${dataset.id}`] = {
            kind: [inferred.kind, dataset.kind],
          };
        else if (JSON.stringify(actual) !== JSON.stringify(expected))
          mismatches[`${item.id}/${dataset.id}`] = { expected, actual };
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(100);
    expect(mismatches).toEqual({});
  }, 300_000);
});
