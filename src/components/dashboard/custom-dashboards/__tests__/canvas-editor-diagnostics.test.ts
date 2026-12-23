import { describe, expect, it } from "vitest";

import {
  diagnoseEditor,
  type DiagnosticInput,
  type DiagnosticRead,
} from "@/components/dashboard/custom-dashboards/canvas-editor-diagnostics";
import {
  type BindableField,
  blankCanvasCard,
  newVisual,
} from "@/components/dashboard/custom-dashboards/canvas-editor-model";
import { scaffoldCanvasCard } from "@/components/dashboard/custom-dashboards/canvas-editor-scaffold";
import {
  canvasReadStatus,
  queryFailureReason,
} from "@/components/dashboard/custom-dashboards/canvas-read-failure";
import type { DatasetTable } from "@/lib/analytics/dataset";
import { getCanvasPreset } from "@/lib/custom-dashboards/contract/visualization-v2";
import { getMessages } from "@/lib/i18n/messages";

const copy = getMessages("en").customDashboards.canvas.hints;
const labels = {
  chart: (id: string) => `chart:${id}`,
  size: (size: string) => `size:${size}`,
  role: (role: string) => `role:${role}`,
  query: (id: string) => `query:${id}`,
  useExample: "example",
};

function table(
  rows: number,
  metadata: Partial<DatasetTable["metadata"]> = {},
): DatasetTable {
  return {
    id: "q",
    kind: "table",
    metadata: {
      factSource: "visit",
      provenance: "raw",
      precision: "exact",
      completeness: "complete",
      ...metadata,
    },
    columns: [],
    rows: Array.from({ length: rows }, () => ({ key: [], values: {} })),
  };
}
const okRead = (datasets: DatasetTable[]): DiagnosticRead => ({
  status: "ok",
  queries: [{ status: "ok", queryId: "q" }],
  datasets,
});
const field = (
  id: string,
  type: BindableField["column"]["type"],
  role: BindableField["column"]["role"],
  extra: Partial<BindableField["column"]> = {},
): BindableField => ({
  datasetId: "q",
  column: { id, label: id, type, role, semanticType: null, ...extra },
});

const withData = blankCanvasCard();
const card = scaffoldCanvasCard(withData, "line", { siteId: "site" })!;
function input(patch: Partial<DiagnosticInput> = {}): DiagnosticInput {
  return {
    card,
    preset: getCanvasPreset("line"),
    read: okRead([table(3)]),
    readFailed: false,
    pending: false,
    stale: false,
    visual: [],
    fields: [
      field("time", "instant", "dimension"),
      field("views", "integer", "measure"),
    ],
    size: "fat",
    allowedSizes: ["fat", "bigCube"],
    recommended: [],
    hasExample: false,
    copy,
    labels,
    ...patch,
  };
}
const ids = (patch?: Partial<DiagnosticInput>) =>
  diagnoseEditor(input(patch)).map(({ id }) => id);

describe("editor diagnostics", () => {
  it("says nothing about a chart that is fine", () => {
    expect(ids()).toEqual([]);
  });

  it("explains an empty card and a text card", () => {
    expect(ids({ card: withData })).toEqual(["no-query"]);
    const text = {
      ...withData,
      visualization: newVisual("text"),
    };
    expect(
      ids({ card: text, preset: getCanvasPreset("text"), read: undefined }),
    ).toEqual(["text-empty"]);
    expect(
      ids({
        card: {
          ...text,
          visualization: { ...newVisual("text"), options: { text: "Hi" } },
        },
        preset: getCanvasPreset("text"),
      }),
    ).toEqual([]);
  });

  it("waits for a read of the data the form holds", () => {
    expect(ids({ read: undefined })).toEqual([]);
    expect(ids({ pending: true, read: okRead([table(0)]) })).toEqual([]);
    expect(ids({ stale: true, pending: true })).toEqual(["stale"]);
  });

  it("puts failures first and says why a query failed", () => {
    expect(ids({ readFailed: true })).toEqual(["read-failed"]);
    const hints = diagnoseEditor(
      input({
        read: {
          status: "partial",
          queries: [
            { status: "error", queryId: "q", code: "invalid_range" },
            { status: "partial", queryId: "r" },
          ],
          datasets: [table(2, { completeness: "partial" })],
        },
      }),
    );
    expect(hints.map(({ id }) => id)).toEqual(["query-q", "partial"]);
    expect(hints[0]).toMatchObject({
      tone: "error",
      title: "“query:q” could not be read",
      detail: copy.reasonRange,
    });
    expect(
      ids({
        read: { status: "unavailable", queries: [], datasets: [] },
      }),
    ).toEqual(["unavailable"]);
    // One failure is explained once, by its own reason.
    expect(
      diagnoseEditor(
        input({
          read: {
            status: "unavailable",
            queries: [
              { status: "error", queryId: "q", code: "query-cost-exceeded" },
            ],
            datasets: [],
          },
        }),
      ),
    ).toMatchObject([{ id: "query-q", detail: copy.reasonBudget }]);
  });

  it("calls only a missing or forbidden source unavailable", () => {
    const status = (...codes: string[]) =>
      canvasReadStatus({
        status: "unavailable",
        queries: codes.map((code) => ({
          status: "error",
          queryId: code,
          code,
        })),
      });
    expect(status()).toBe("unavailable");
    expect(status("query-cost-exceeded", "capability-denied")).toBe(
      "unavailable",
    );
    expect(status("query-cost-exceeded")).toBe("over-limit");
    expect(status("query_too_expensive")).toBe("over-limit");
    expect(status("internal")).toBe("error");
    expect(canvasReadStatus({ status: "partial", queries: [] })).toBe("ready");
  });

  it("maps the failure codes to plain reasons", () => {
    expect(queryFailureReason("invalid_reference_range", copy)).toBe(
      copy.reasonRange,
    );
    expect(queryFailureReason("invalid_filter", copy)).toBe(copy.reasonFilter);
    expect(queryFailureReason("scope_narrower_than_rows", copy)).toBe(
      copy.reasonScope,
    );
    expect(queryFailureReason("explore_not_available", copy)).toBe(
      copy.reasonExplore,
    );
    expect(queryFailureReason("dataset_byte_budget_exceeded", copy)).toBe(
      copy.reasonBudget,
    );
    expect(queryFailureReason("query_budget_exceeded", copy)).toBe(
      copy.reasonBudget,
    );
    // The codes D1 and the classic definitions report for the same limit.
    for (const code of ["query-cost-exceeded", "query_too_expensive"])
      expect(queryFailureReason(code, copy)).toBe(copy.reasonBudget);
    expect(queryFailureReason("capability-denied", copy)).toBe(
      copy.unavailableDetail,
    );
    expect(queryFailureReason("boom", copy)).toBe("Error code: boom.");
  });

  it("tells an empty result from a filtered one, and notes approximate data", () => {
    const empty = diagnoseEditor(input({ read: okRead([table(0)]) }));
    expect(empty.map(({ id }) => id)).toEqual(["empty"]);
    expect(empty[0]?.detail).toBe(copy.emptyDataDetail);
    const filtered = {
      ...card,
      queries: card.queries.map((query) => ({
        ...query,
        context: { ...query.context, filterDsl: 'path eq "/"' },
      })),
    };
    expect(
      diagnoseEditor(input({ card: filtered, read: okRead([table(0)]) }))[0]
        ?.detail,
    ).toBe(copy.emptyDataFiltered);
    expect(
      diagnoseEditor(
        input({ read: okRead([table(1, { precision: "approximate" })]) }),
      ).map(({ tone, id }) => `${tone}:${id}`),
    ).toEqual(["info:approximate"]);
  });

  it("names what the data lacks and offers the one change that helps", () => {
    const geo = getCanvasPreset("geo-map");
    const hints = diagnoseEditor(
      input({
        preset: geo,
        hasExample: true,
        fields: [field("views", "integer", "measure")],
      }),
    );
    expect(hints[0]).toMatchObject({
      id: "missing-fields",
      detail:
        "The chart also needs: role:location. Change the data on the left, or pick another chart.",
      action: { kind: "example" },
    });
    const switchTo = diagnoseEditor(
      input({
        preset: geo,
        recommended: ["geo-map", "table"],
        fields: [field("views", "integer", "measure")],
      }),
    )[0];
    expect(switchTo?.action).toMatchObject({ kind: "chart", preset: "table" });
    // Nothing to offer: the hint still explains.
    expect(
      diagnoseEditor(
        input({ preset: geo, fields: [field("views", "integer", "measure")] }),
      )[0]?.action,
    ).toBeUndefined();
  });

  it("explains a size the chart does not fit, and fixes it", () => {
    const hints = diagnoseEditor(
      input({
        visual: [
          { code: "SIZE_NOT_SUPPORTED", what: "no", detail: "English hint" },
        ],
        allowedSizes: ["fat", "bigCube"],
      }),
    );
    expect(hints[0]).toMatchObject({
      id: "size",
      tone: "error",
      detail: "Sizes this chart supports: size:fat, size:bigCube.",
      action: { kind: "size", size: "fat", label: "Use size:fat" },
    });
  });

  it("reports chart problems in words without the validator's English", () => {
    const hints = diagnoseEditor(
      input({
        visual: [
          {
            code: "FIELD_TYPE",
            where: "Bindings · Value",
            what: "The field type does not fit",
            detail: "English hint",
          },
          { code: "ROLE_REQUIRED", what: "needed" },
        ],
        fields: [
          field("time", "instant", "dimension"),
          field("views", "integer", "measure"),
        ],
      }),
    );
    expect(hints.map(({ title }) => title)).toContain(
      "Bindings · Value: The field type does not fit",
    );
    expect(hints.every(({ detail }) => detail !== "English hint")).toBe(true);
  });

  it("explains why a share chart's metric does not add up, by reason", () => {
    const donut = getCanvasPreset("donut")!;
    const visual = (fieldId: string) => ({
      ...newVisual("donut"),
      bindings: {
        category: [{ datasetId: "q", fieldId: "page" }],
        weight: [{ datasetId: "q", fieldId }],
      },
    });
    const hintsFor = (
      fieldId: string,
      extra: Partial<BindableField["column"]>,
    ) =>
      diagnoseEditor(
        input({
          preset: donut,
          card: { ...card, visualization: visual(fieldId) },
          fields: [
            field("page", "string", "dimension"),
            field(fieldId, "integer", "measure", {
              additivity: "non-additive",
              ...extra,
            }),
          ],
        }),
      );
    // People counted once each overlap between groups: a note, not a warning.
    const distinct = hintsFor("visitors", { aggregation: "visitors" });
    expect(distinct.map(({ id, tone }) => `${tone}:${id}`)).toEqual([
      "info:non-additive-distinct",
    ]);
    expect(distinct[0]?.detail).toContain("“visitors”");
    // Ratios and averages cannot be added at all.
    for (const aggregation of ["bounceRate", "avgDurationMs", "avg", "median"])
      expect(
        hintsFor("rate", { aggregation }).map(({ id }) => id),
        aggregation,
      ).toEqual(["non-additive-ratio"]);
    expect(hintsFor("rate", { aggregation: "bounceRate" })[0]?.tone).toBe(
      "warning",
    );
    // Amounts may mix currencies, which is not what a distinct count means.
    const money = hintsFor("revenue", {
      aggregation: "sum",
      unit: "minor-unit",
    });
    expect(money.map(({ id, tone }) => `${tone}:${id}`)).toEqual([
      "info:non-additive-money",
    ]);
    expect(money[0]?.detail).not.toContain("distinct");
    // Counts that add up say nothing.
    expect(hintsFor("views", { additivity: "additive" })).toEqual([]);
  });

  it("notes one-value charts on grouped data and charts that need funnels or cohorts", () => {
    const metric = (datasetId: string) => ({
      card: {
        ...card,
        visualization: {
          ...newVisual("metric"),
          bindings: { value: [{ datasetId, fieldId: "views" }] },
        },
      },
      preset: getCanvasPreset("metric"),
      read: okRead([table(4), { ...table(1), id: "total" }]),
    });
    expect(ids(metric("q"))).toEqual(["single-value"]);
    // A chart of the summary is not blamed for the grouped query behind it.
    expect(ids(metric("total"))).toEqual([]);
    expect(
      ids({
        preset: getCanvasPreset("funnel"),
        fields: [],
        visual: [{ code: "ROLE_REQUIRED", what: "needed" }],
      }),
    ).toEqual(["needs-funnel"]);
    expect(
      ids({
        preset: getCanvasPreset("retention"),
        fields: [],
        visual: [{ code: "ROLE_REQUIRED", what: "needed" }],
      }),
    ).toEqual(["needs-cohort"]);
  });

  it("warns that team sources ignore filters, and orders hints by weight", () => {
    const team = {
      ...card,
      queries: card.queries.map((query) => ({
        ...query,
        source: { type: "team", teamId: "t" },
        context: { ...query.context, filterMode: "independent" },
      })),
    } as typeof card;
    const hints = diagnoseEditor(
      input({
        card: team,
        read: okRead([table(1, { precision: "approximate" })]),
      }),
    );
    expect(hints.map(({ id, tone }) => `${tone}:${id}`)).toEqual([
      "warning:team-filter",
      "info:approximate",
    ]);
  });
});
