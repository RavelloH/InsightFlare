import { z } from "zod";

import { OBSERVED_FIXED_BAND_RECIPES } from "@/lib/analytics/calculation";
import { canvasFormulaDeclarationIssue } from "@/lib/analytics/canvas-formula";
import {
  canvasDeclaredSources,
  inferCanvasFormulaColumns,
  planNamedCanvasFormulaOutput,
} from "@/lib/analytics/canvas-transforms";
import {
  canAppendCanvasInputs,
  CANVAS_TRANSFORM_LIMITS,
  type CanvasDemandTransform,
  type CanvasTransform,
  canvasTransformSchema,
  isCanvasDemandTransform,
} from "@/lib/analytics/canvas-transforms-schema";
import {
  CanvasTransformFailure,
  type CanvasTransformIssue,
  failCanvasTransform,
  uniqueCanvasColumns,
} from "@/lib/analytics/canvas-transforms-support";
import {
  alignCanvasColumns,
  canvasAppendColumns,
  checkCanvasOtherSeriesKey,
  checkCanvasSeriesRanking,
  checkCanvasSeriesWeight,
  inferCanvasTableColumns,
  isCanvasPivotGeneratedFieldId,
  projectCanvasColumns,
} from "@/lib/analytics/canvas-transforms-table";
import { gapFillColumns } from "@/lib/analytics/canvas-transforms-time";
import {
  coveredVisitPeriodColumns,
  coveredVisitPrefixColumns,
  inferCanvasWindowColumns,
} from "@/lib/analytics/canvas-transforms-window";
import {
  type ColumnRef,
  columnRefSchema,
  type DatasetColumn,
  type DatasetMetadata,
  type DatasetTable,
  type DatasetWindow,
  observedFixedBandColumns,
  pageEventConversionColumns,
  rawVisitHourColumns,
  rawVisitPairColumns,
} from "@/lib/analytics/dataset";
import { parseFormula } from "@/lib/custom-dashboards/calc/formula";
import { DASHBOARD_LIMITS } from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardCardV2,
  dashboardCardV2Schema,
  type DashboardQueryV2,
  isPrivateCanvasConversionQuery,
  isPrivateCanvasObservedQuery,
  isPrivateEventRankQuery,
  isPrivateStoredHourQuery,
  isPrivateStoredPeriodQuery,
  type PrivateCanvasPreviewCard,
  privateCanvasPreviewCardSchema,
  type PrivateCanvasQuery,
  samePrivateCanvasSource,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { ResolvedVisualField } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  entityExploreColumns,
  eventExploreColumns,
  visitExploreColumns,
} from "@/lib/edge/analytics/contract/event-explore-presentation";
import { isReportingTimeZone } from "@/lib/edge/analytics/contract/helpers";
import {
  EVENT_SITE_RANKING_COLUMN,
  isEntityExplore,
  normalizeExploreEventTarget,
} from "@/lib/edge/analytics/contract/operations/explore";

import { canvasExploreColumns } from "./canvas-explore-dataset";
import { fixedDatasetColumns } from "./canvas-fixed-dataset";

/**
 * A card's datasets as they will look when read, known without reading:
 * which fields each query and transform produces and what they mean.
 *
 * Fixed and Explore columns come from the same builders the reads use, and
 * operators share their pure column contracts with the row executor. A pivot's columns are named after data values
 * and are only known after a read. A member-site breakdown is assumed to be
 * the complete additive partition it normally is; a read that comes back
 * truncated downgrades it, and the renderer reports that.
 */
export type CanvasDatasetSchema =
  | {
      readonly status: "known";
      readonly id: string;
      readonly kind: "table" | "funnel" | "cohort";
      readonly columns: readonly DatasetColumn[];
      readonly grain?: string;
    }
  | {
      /** Columns depend on returned data; listed columns are certain. */
      readonly status: "dynamic";
      readonly id: string;
      readonly kind: "table";
      readonly columns: readonly DatasetColumn[];
      readonly reason: "pivot";
      readonly deferred: DeferredFields;
      readonly grain?: string;
    }
  | {
      readonly status: "error";
      readonly id: string;
      readonly code: string;
      readonly path: readonly (string | number)[];
      readonly message: string;
    };

const STATIC_METADATA: DatasetMetadata = {
  factSource: "fixed",
  precision: "exact",
  completeness: "complete",
  provenance: "derived",
};

function queryColumns(query: PrivateCanvasQuery): {
  readonly kind: "table" | "funnel" | "cohort";
  readonly columns: DatasetColumn[];
  readonly grain?: string;
} {
  if (isPrivateCanvasConversionQuery(query))
    return {
      kind: "table",
      columns: pageEventConversionColumns(),
      grain: "report",
    };
  if (isPrivateCanvasObservedQuery(query)) {
    const grain = query.definition.source;
    return {
      kind: "table",
      columns: [
        ...observedFixedBandColumns(
          grain,
          OBSERVED_FIXED_BAND_RECIPES[grain].fieldId,
        ),
      ],
      grain: `fixed-${grain}-band`,
    };
  }
  if (query.kind === "explore") {
    const definition = query.definition;
    const declared = isEntityExplore(definition)
      ? entityExploreColumns(definition)
      : definition.source === "visit"
        ? visitExploreColumns(definition)
        : eventExploreColumns({
            ...definition,
            eventTargets: definition.eventTargets?.flatMap((value) => {
              const target = normalizeExploreEventTarget(value);
              return target === null ? [] : [target];
            }),
          });
    return {
      kind: "table",
      columns: canvasExploreColumns(
        definition,
        isPrivateEventRankQuery(query)
          ? [EVENT_SITE_RANKING_COLUMN, ...declared]
          : declared,
        query.source.type !== "site",
      ).all,
      grain: isPrivateEventRankQuery(query)
        ? "site"
        : (definition.interval ?? definition.grain),
    };
  }
  const dimension =
    typeof query.semanticParams.dimension === "string"
      ? query.semanticParams.dimension
      : undefined;
  const columns = fixedDatasetColumns(query.definitionId, query.shape, {
    dimension,
    sitePartition: dimension === "site",
  });
  return {
    kind:
      query.shape === "ordered-steps"
        ? "funnel"
        : query.shape === "cohort-matrix"
          ? "cohort"
          : "table",
    columns,
    ...(query.shape === "matrix" ? { grain: "day-of-week/hour" } : {}),
  };
}

type ScopedVisitAlignmentPlan = {
  readonly card: PrivateCanvasPreviewCard;
  readonly window: DatasetWindow;
  readonly columns: ReadonlyMap<string, readonly DatasetColumn[]>;
  readonly roots: readonly [ColumnRef, ColumnRef] | readonly [ColumnRef];
};

/** Closed, shape-only plan for two scoped Visits totals. No authority, facts,
 * read budget or proof of runtime cardinality is obtained from this result.
 * Both leaves inherit the one already-resolved report window. */
export function compileScopedVisitAlignment(
  candidate: PrivateCanvasPreviewCard,
  window: DatasetWindow,
):
  | { ok: true; plan: ScopedVisitAlignmentPlan }
  | { ok: false; issue: CanvasTransformIssue } {
  if (
    !Number.isSafeInteger(window.fromMs) ||
    !Number.isSafeInteger(window.toMs) ||
    new Date(window.fromMs).getTime() !== window.fromMs ||
    new Date(window.toMs).getTime() !== window.toMs ||
    window.fromMs >= window.toMs ||
    !isReportingTimeZone(window.timeZone)
  )
    return {
      ok: false,
      issue: {
        code: "unsupported_shape",
        path: ["timeRange"],
        message: "Expected one valid report window",
      },
    };
  const shape = compileScopedVisitAlignmentGraph(candidate);
  return shape.ok
    ? { ok: true, plan: { ...shape.plan, window: { ...window } } }
    : shape;
}

/** Structural admission only: no time resolution, authorization or fact reads. */
export function compileScopedVisitAlignmentGraph(
  candidate: PrivateCanvasPreviewCard,
):
  | { ok: true; plan: Omit<ScopedVisitAlignmentPlan, "window"> }
  | { ok: false; issue: CanvasTransformIssue } {
  try {
    const parsed = privateCanvasPreviewCardSchema.safeParse(candidate);
    if (!parsed.success)
      failCanvasTransform(
        "invalid_transform",
        parsed.error.issues[0]?.path.map(String) ?? [],
        "Invalid stored card graph",
      );
    const card = parsed.data;
    const [firstQuery, secondQuery] = card.queries;
    if (card.queries.length !== 2 || !firstQuery || !secondQuery)
      failCanvasTransform(
        "unsupported_shape",
        ["queries"],
        "Expected exactly two scoped Visits queries",
      );
    if (
      samePrivateCanvasSource(firstQuery.source, secondQuery.source) ||
      (firstQuery.source.type === "team" && secondQuery.source.type === "team")
    )
      failCanvasTransform(
        "unsupported_shape",
        ["queries", 1, "source"],
        "Use two different selections within one team",
      );
    const knownSites = new Set(
      card.queries.flatMap(({ source }) =>
        source.type === "sites" ? source.siteIds : [],
      ),
    );
    if (knownSites.size > DASHBOARD_LIMITS.sitesPerSource)
      failCanvasTransform(
        "budget",
        ["queries"],
        "Explicit sources exceed the combined site limit",
      );
    const columns = new Map<string, readonly DatasetColumn[]>();
    const lineage = new Map<string, string>();
    const projectedLeaves = new Set<string>();
    let firstMetric: DatasetColumn | undefined;
    for (const [index, query] of card.queries.entries()) {
      if (
        query.kind !== "explore" ||
        query.source.type === "site" ||
        query.definition.source !== "visit"
      )
        failCanvasTransform(
          "unsupported_shape",
          ["queries", index],
          "Expected scoped Visit.views",
        );
      const { definition, context } = query;
      const [measure] = definition.measures;
      if (
        definition.measures.length !== 1 ||
        measure?.operation !== "metric" ||
        measure.metric !== "views" ||
        definition.dimensions.length !== 0 ||
        definition.statistics?.length ||
        definition.interval ||
        definition.sort ||
        context.filterMode !== "independent" ||
        context.filterDsl ||
        context.operandFilterDsl ||
        context.scopePreference !== "auto" ||
        context.range ||
        context.comparison !== "never"
      )
        failCanvasTransform(
          "unsupported_shape",
          ["queries", index],
          "Expected one unfiltered current Views scalar using the dashboard window",
        );
      const { columns: fields } = queryColumns(query);
      const [field] = fields;
      if (
        fields.length !== 1 ||
        !field ||
        field.role !== "measure" ||
        field.type !== "integer" ||
        field.aggregation !== "views" ||
        field.nullable ||
        (firstMetric && firstMetric.unit !== field.unit)
      )
        failCanvasTransform(
          "unsupported_shape",
          ["queries", index, "definition", "measures"],
          "Incompatible Views columns",
        );
      firstMetric ??= field;
      columns.set(query.id, fields);
      lineage.set(query.id, query.id);
    }

    const terminal = card.transforms.at(-1);
    const formula = terminal?.kind === "formula" ? terminal : undefined;
    const alignIndex = card.transforms.length - (formula ? 2 : 1);
    const align = card.transforms[alignIndex];
    if (!align || align.kind !== "align" || alignIndex > 2)
      failCanvasTransform(
        "unsupported_shape",
        ["transforms"],
        "Expected optional Projects followed by one scalar Align",
      );
    for (const [index, node] of card.transforms
      .slice(0, alignIndex)
      .entries()) {
      const [input] = node.inputs;
      const path = ["transforms", index] as const;
      const fields = input ? columns.get(input) : undefined;
      if (
        node.kind !== "project" ||
        !input ||
        !fields ||
        lineage.get(input) !== input ||
        projectedLeaves.has(input) ||
        node.params.fields.length !== 1 ||
        !align.inputs.includes(node.id)
      )
        failCanvasTransform(
          "unsupported_shape",
          path,
          "Expected one named field from each original query",
        );
      columns.set(
        node.id,
        projectCanvasColumns(node, { columns: fields }, { path }, true),
      );
      lineage.set(node.id, input);
      projectedLeaves.add(input);
    }
    const [left, right] = align.inputs;
    const leftColumns = left ? columns.get(left) : undefined;
    const rightColumns = right ? columns.get(right) : undefined;
    const alignPath = ["transforms", alignIndex] as const;
    if (
      !left ||
      !right ||
      !leftColumns ||
      !rightColumns ||
      lineage.get(left) === lineage.get(right) ||
      align.params.broadcast !== "right" ||
      align.params.mode !== "inner" ||
      align.params.matchAbsent !== "never" ||
      align.params.keys.length ||
      align.params.rightFields?.length !== 1
    )
      failCanvasTransform(
        "unsupported_shape",
        [...alignPath, "params"],
        "Use one explicit right scalar field and two different inputs",
      );
    const output = alignCanvasColumns(
      align,
      { columns: leftColumns },
      { columns: rightColumns },
      { path: alignPath },
      true,
    ).columns;
    columns.set(align.id, output);
    const visual = card.visualization;
    if (formula) {
      const path = ["transforms", alignIndex + 1] as const;
      const [result] = formula.params.outputs;
      if (
        formula.inputs.length !== 1 ||
        formula.inputs[0] !== align.id ||
        formula.params.dialect !== "expr-v1" ||
        formula.params.outputs.length !== 1 ||
        !result ||
        result.expression !== "a - b" ||
        result.variables.length !== 2 ||
        output.length !== 2 ||
        output.some((field) => field.type !== "integer" || field.unit != null)
      )
        failCanvasTransform(
          "unsupported_shape",
          path,
          "Expected a difference of the two aligned Views fields",
        );
      const operandFields = new Set<string>();
      for (const [index, variable] of result.variables.entries()) {
        if (
          (variable.name !== "a" && variable.name !== "b") ||
          variable.ref.datasetId !== align.id ||
          !output.some((field) => field.id === variable.ref.fieldId) ||
          operandFields.has(variable.ref.fieldId)
        )
          failCanvasTransform(
            "unknown_field",
            [...path, "params", "outputs", 0, "variables", index, "ref"],
            "Expected two distinct aligned Views operands",
          );
        operandFields.add(variable.ref.fieldId);
      }
      const planned = planNamedCanvasFormulaOutput(output, result, 0, path);
      const field = planned.column(false);
      const value =
        visual.mode === "preset" ? visual.bindings.value : undefined;
      const root = value?.[0];
      if (
        visual.mode !== "preset" ||
        visual.presetId !== "metric" ||
        visual.overrides.length ||
        Object.keys(visual.bindings).length !== 1 ||
        value?.length !== 1 ||
        !root ||
        root.datasetId !== formula.id ||
        root.fieldId !== field.id
      )
        failCanvasTransform(
          "unsupported_shape",
          ["visualization", "bindings"],
          "Display the signed difference in Views",
        );
      columns.set(formula.id, [...output, field]);
      return {
        ok: true,
        plan: { card, columns, roots: [root] },
      };
    }
    const roots = visual.mode === "preset" ? visual.bindings.values : undefined;
    const [first, second] = roots ?? [];
    if (
      visual.mode !== "preset" ||
      visual.presetId !== "metric-list" ||
      visual.overrides.length ||
      Object.keys(visual.bindings).length !== 1 ||
      roots?.length !== 2 ||
      !first ||
      !second ||
      first.fieldId === second.fieldId
    )
      failCanvasTransform(
        "unsupported_shape",
        ["visualization", "bindings"],
        "Display both aligned Views values separately",
      );
    for (const [index, ref] of [first, second].entries()) {
      if (
        ref.datasetId !== align.id ||
        !output.some(({ id }) => id === ref.fieldId)
      )
        failCanvasTransform(
          "unknown_field",
          ["visualization", "bindings", "values", index],
          "Unknown aligned Views field",
        );
    }
    return {
      ok: true,
      plan: { card, columns, roots: [first, second] },
    };
  } catch (error) {
    if (error instanceof CanvasTransformFailure)
      return { ok: false, issue: error.issue };
    throw error;
  }
}

function collectDatasetRefs(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectDatasetRefs(item, into);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value))
    if (key === "datasetId" && typeof child === "string") into.add(child);
    else collectDatasetRefs(child, into);
}

/** The datasets a visualization names itself. */
export function visualizationDatasets(
  visualization: unknown,
): ReadonlySet<string> {
  const named = new Set<string>();
  collectDatasetRefs(visualization, named);
  return named;
}

/** The queries and steps a card's visualization is made from. Undefined when
 * the visualization names no field, because it then picks from every result. */
export function visibleCanvasDatasets(card: {
  readonly transforms: readonly Pick<CanvasTransform, "id" | "inputs">[];
  readonly visualization: unknown;
}): ReadonlySet<string> | undefined {
  const live = new Set<string>();
  collectDatasetRefs(card.visualization, live);
  if (!live.size) return undefined;
  for (let index = card.transforms.length - 1; index >= 0; index--) {
    const step = card.transforms[index]!;
    if (live.has(step.id)) for (const input of step.inputs) live.add(input);
  }
  return live;
}

export interface CanvasDemandPlan {
  /** Full validated stored graph for scope/policy checks, never the live subset. */
  readonly card: DashboardCardV2;
  readonly queryIds: ReadonlySet<string>;
  /** This graph uses only canonical site-scoped Visit scalar leaves. */
  readonly nativeScalar: boolean;
  readonly transforms: readonly {
    readonly index: number;
    readonly node: CanvasDemandTransform;
  }[];
  readonly roots: readonly {
    readonly ref: ColumnRef;
    readonly availability: "known" | "deferred";
  }[];
}

type DemandTable = {
  readonly fields: ReadonlyMap<string, "known" | "deferred">;
  readonly generatedPivotFields?: true;
  readonly scalarVisitViews?: true;
};

export function isNativeDemandVisitViews(query: DashboardQueryV2): boolean {
  if (query.kind !== "explore" || query.source.type !== "site") return false;
  const { definition, context } = query;
  if (definition.source !== "visit") return false;
  const [measure] = definition.measures;
  return (
    definition.measures.length === 1 &&
    measure?.operation === "metric" &&
    measure.metric === "views" &&
    definition.dimensions.length === 0 &&
    !definition.statistics?.length &&
    !definition.interval &&
    !definition.sort &&
    !context.filterDsl &&
    !context.operandFilterDsl &&
    context.scopePreference === "auto" &&
    context.comparison !== "previous"
  );
}

const demandRootsSchema = z
  .array(columnRefSchema)
  .min(1)
  .max(CANVAS_TRANSFORM_LIMITS.columns);

function demandField(table: DemandTable, id: string) {
  return (
    table.fields.get(id) ??
    (table.generatedPivotFields && isCanvasPivotGeneratedFieldId(id)
      ? "deferred"
      : undefined)
  );
}

/** Internal demand proof, not an alternative stored graph or endpoint. Only
 * enforce semantic field checks for reachable nodes; the whole original graph
 * still passes the persisted graph contract, including visual references. */
export function compileInternalCanvasDemand(
  candidate: DashboardCardV2,
  requested: readonly ColumnRef[],
):
  | { readonly ok: true; readonly plan: CanvasDemandPlan }
  | { readonly ok: false; readonly issue: CanvasTransformIssue } {
  const reject = (
    code: CanvasTransformIssue["code"],
    path: readonly (string | number)[],
    message: string,
  ) => ({ ok: false as const, issue: { code, path, message } });
  const parsed = dashboardCardV2Schema.safeParse(candidate);
  if (!parsed.success)
    return reject(
      "invalid_transform",
      parsed.error.issues[0]?.path.map(String) ?? [],
      "Invalid stored card graph",
    );
  const roots = demandRootsSchema.safeParse(requested);
  if (!roots.success)
    return reject("invalid_transform", ["roots"], "Invalid demand roots");

  const card = parsed.data;
  const live = new Set(roots.data.map(({ datasetId }) => datasetId));
  const transforms: CanvasDemandPlan["transforms"][number][] = [];
  let nativeScalar = false;
  for (let index = card.transforms.length - 1; index >= 0; index--) {
    const node = card.transforms[index]!;
    if (!live.has(node.id)) continue;
    if (!isCanvasDemandTransform(node))
      return reject(
        "invalid_transform",
        ["transforms", index, "kind"],
        "Transform is outside the internal demand contract",
      );
    transforms.push({ index, node });
    nativeScalar ||= node.kind === "align";
    for (const input of node.inputs) live.add(input);
  }
  transforms.reverse();

  const queryIds = new Set<string>();
  const tables = new Map<string, DemandTable>();
  for (const [index, query] of card.queries.entries()) {
    if (!live.has(query.id)) continue;
    try {
      const scalar = isNativeDemandVisitViews(query);
      if (nativeScalar && !scalar)
        return reject(
          "unsupported_shape",
          ["queries", index],
          "Demanded Align requires a native unfiltered Visit.views scalar",
        );
      const schema = queryColumns(query);
      if (schema.kind !== "table")
        return reject(
          "unsupported_shape",
          ["queries", index],
          "Demand execution requires a table query",
        );
      queryIds.add(query.id);
      tables.set(query.id, {
        fields: new Map(schema.columns.map(({ id }) => [id, "known"])),
        ...(scalar ? { scalarVisitViews: true } : {}),
      });
    } catch {
      return reject(
        "invalid_transform",
        ["queries", index],
        "Query has no usable static table contract",
      );
    }
  }
  for (const { index, node } of transforms) {
    const table = tables.get(node.inputs[0]!);
    if (!table)
      return reject(
        "unknown_dataset",
        ["transforms", index, "inputs", 0],
        "Missing demand input table",
      );
    const fields = new Map<string, "known" | "deferred">();
    const kind = node.kind;
    if (kind === "project") {
      for (const [ix, field] of node.params.fields.entries()) {
        const availability = demandField(table, field.fieldId);
        const path = ["transforms", index, "params", "fields", ix] as const;
        if (!availability)
          return reject("unknown_field", [...path, "fieldId"], "Unknown field");
        const id = field.as ?? field.fieldId;
        if (fields.has(id))
          return reject("duplicate_field", [...path, "as"], "Duplicate output");
        fields.set(id, availability);
      }
    } else if (kind === "align") {
      const right = tables.get(node.inputs[1]!);
      const params = node.params;
      if (
        !table.scalarVisitViews ||
        !right?.scalarVisitViews ||
        params.broadcast !== "right" ||
        params.keys.length !== 0 ||
        params.matchAbsent !== "never" ||
        params.mode !== "inner" ||
        !params.rightFields?.length
      )
        return reject(
          "unsupported_shape",
          ["transforms", index, "params"],
          "Use explicit right broadcast of two native keyless Visit scalar tables",
        );
      for (const [id, state] of table.fields) fields.set(id, state);
      for (const [ix, field] of params.rightFields.entries()) {
        const availability = demandField(right, field.fieldId);
        const path = [
          "transforms",
          index,
          "params",
          "rightFields",
          ix,
        ] as const;
        if (!availability)
          return reject("unknown_field", [...path, "fieldId"], "Unknown field");
        if (fields.has(field.as))
          return reject("duplicate_field", [...path, "as"], "Duplicate output");
        fields.set(field.as, availability);
      }
      if (fields.size > CANVAS_TRANSFORM_LIMITS.columns)
        return reject(
          "budget",
          ["transforms", index],
          "Too many scalar columns",
        );
    } else {
      if (nativeScalar)
        return reject(
          "unsupported_shape",
          ["transforms", index],
          "Dynamic pivots are outside the scalar scheduling contract",
        );
      for (const [ix, id] of node.params.rowFields.entries()) {
        const availability = demandField(table, id);
        if (!availability)
          return reject(
            "unknown_field",
            ["transforms", index, "params", "rowFields", ix],
            "Unknown pivot row field",
          );
        fields.set(id, availability);
      }
      if (!demandField(table, node.params.columnField))
        return reject(
          "unknown_field",
          ["transforms", index, "params", "columnField"],
          "Unknown pivot category field",
        );
      const unknown = node.params.measures.findIndex(
        (field) => !demandField(table, field),
      );
      if (unknown !== -1)
        return reject(
          "unknown_field",
          ["transforms", index, "params", "measures", unknown],
          "Unknown pivot measure",
        );
    }
    tables.set(node.id, {
      fields,
      ...(kind === "pivot" ? { generatedPivotFields: true } : {}),
      ...(kind !== "pivot" && table.scalarVisitViews
        ? { scalarVisitViews: true }
        : {}),
    });
  }
  const compiledRoots: CanvasDemandPlan["roots"][number][] = [];
  for (const [index, ref] of roots.data.entries()) {
    const table = tables.get(ref.datasetId);
    if (!table)
      return reject(
        "unknown_dataset",
        ["roots", index, "datasetId"],
        "Unknown demand dataset",
      );
    const availability = demandField(table, ref.fieldId);
    if (!availability)
      return reject(
        "unknown_field",
        ["roots", index, "fieldId"],
        "Unknown demand field",
      );
    compiledRoots.push({ ref, availability });
  }
  return {
    ok: true,
    plan: { card, queryIds, nativeScalar, transforms, roots: compiledRoots },
  };
}

function emptyTable(
  id: string,
  columns: readonly DatasetColumn[],
  grain?: string,
): DatasetTable {
  return {
    id,
    kind: "table",
    columns: [...columns],
    rows: [],
    metadata: { ...STATIC_METADATA, ...(grain ? { grain } : {}) },
  };
}

const errorOf = (
  id: string,
  error: unknown,
  path: readonly (string | number)[],
): CanvasDatasetSchema => ({
  status: "error",
  id,
  code:
    error && typeof error === "object" && "code" in error
      ? String((error as { code: unknown }).code)
      : "invalid_query",
  path,
  message: error instanceof Error ? error.message : String(error),
});

type DeferredFields = {
  readonly generated: boolean;
  readonly ids: readonly string[];
};

interface StaticTable {
  /** First instant dimension when a Pivot's declared row prefix proves its
   * identity before any value-dependent columns. Never public read metadata. */
  readonly firstTimeDimension?: DatasetColumn;
  readonly id: string;
  readonly columns: readonly DatasetColumn[];
  readonly grain?: string;
  /** Which reporting range its rows cover; equal numbers share one. */
  readonly range?: number;
  readonly deferred?: DeferredFields;
}

function declaredColumns(
  node: CanvasTransform,
  inputs: readonly StaticTable[],
  path: CanvasTransformIssue["path"],
): readonly DatasetColumn[] {
  switch (node.kind) {
    case "fillTimeGaps":
    case "resampleTime":
      return rawVisitHourColumns;
    case "compareStoredPeriods":
      return coveredVisitPeriodColumns(
        rawVisitPairColumns,
        rawVisitPairColumns[0]!,
      );
    case "runningHourlyMean":
      return coveredVisitPrefixColumns(
        rawVisitHourColumns,
        rawVisitHourColumns.find((c) => c.id === "views")!,
      );
    case "gapFill":
      return gapFillColumns(node, inputs[0]!, { path });
    case "union":
      return canvasAppendColumns(inputs[0]!, inputs[1]!, { path }, node);
    case "formula":
      return inferCanvasFormulaColumns(node, inputs, { path });
    case "normalize":
    case "window":
      return inferCanvasWindowColumns(node, inputs[0]!, { path });
    default:
      return inferCanvasTableColumns(node, inputs, { path });
  }
}

/** Only pivot can introduce variable field names. Its descendants may rename one
 * to a fixed alias. A spelling outside these sets is a static error, not an
 * excuse to defer the entire node or all of its visualization bindings. */
function inferDynamicCanvasColumns(
  node: CanvasTransform,
  inputs: readonly StaticTable[],
  path: CanvasTransformIssue["path"],
  infer: () => readonly DatasetColumn[],
): { columns: readonly DatasetColumn[]; deferred?: DeferredFields } {
  const finish = (
    columns: readonly DatasetColumn[],
    generated = false,
    ids: readonly string[] = [],
  ) => {
    const names = [...columns.map((c) => c.id), ...ids];
    if (new Set(names).size !== names.length)
      failCanvasTransform("duplicate_field", path, "Duplicate output field");
    if (names.length > CANVAS_TRANSFORM_LIMITS.columns)
      failCanvasTransform("budget", path, "Too many output columns");
    return {
      columns,
      ...(generated || ids.length ? { deferred: { generated, ids } } : {}),
    };
  };
  if (!inputs.some((t) => t.deferred))
    return finish(infer(), node.kind === "pivot");
  const first = inputs[0]!;
  const possible = (table: StaticTable, id: string) =>
    !!table.deferred &&
    (table.deferred.ids.includes(id) ||
      (table.deferred.generated && isCanvasPivotGeneratedFieldId(id)));
  const read = (
    table: StaticTable,
    id: string,
    at: readonly (string | number)[],
  ) => {
    const column = table.columns.find((c) => c.id === id);
    if (!column && !possible(table, id))
      failCanvasTransform(
        "unknown_field",
        [...path, "params", ...at],
        "Unknown field " + id,
      );
    return column;
  };
  const locate = { path };
  const columns: DatasetColumn[] = [];
  const ids: string[] = [];
  const append = (id: string, col?: DatasetColumn) => {
    if (col) columns.push(col.id === id ? col : { ...col, id });
    else ids.push(id);
  };
  const pass = () => {
    columns.push(...first.columns);
    ids.push(...(first.deferred?.ids ?? []));
  };
  const wildcard = first.deferred?.generated ?? false;
  switch (node.kind) {
    case "gapFill":
    case "fillTimeGaps":
    case "compareStoredPeriods":
    case "runningHourlyMean":
    case "resampleTime":
      return failCanvasTransform(
        "unsupported_shape",
        [...path, "inputs"],
        "Cannot recover time coverage from dynamic fields",
      );
    case "union":
      return failCanvasTransform(
        "unsupported_shape",
        [...path, "inputs"],
        "Append requires declared rows from a single query",
      );
    case "cast": {
      const { fieldId, as } = node.params;
      const source = read(first, fieldId, ["fieldId"]);
      if (first.deferred?.ids.includes(as))
        failCanvasTransform(
          "duplicate_field",
          [...path, "params", "as"],
          "A cast requires a fresh output field",
        );
      if (source) return finish(infer(), wildcard, first.deferred?.ids);
      if (first.columns.some((column) => column.id === as))
        failCanvasTransform(
          "duplicate_field",
          [...path, "params", "as"],
          "A cast requires a fresh output field",
        );
      return finish(first.columns, wildcard, [
        ...(first.deferred?.ids ?? []),
        as,
      ]);
    }
    case "project":
      for (const [i, field] of node.params.fields.entries()) {
        const col = read(first, field.fieldId, ["fields", i, "fieldId"]);
        append(
          field.as ?? field.fieldId,
          col &&
            (field.label !== undefined ? { ...col, label: field.label } : col),
        );
      }
      return finish(columns, false, ids);
    case "sort":
      node.params.order.forEach((order, i) =>
        read(first, order.fieldId, ["order", i, "fieldId"]),
      );
      return finish(first.columns, wildcard, first.deferred?.ids);
    case "filter": {
      const predicates = node.params.predicates.filter((predicate, i) =>
        read(first, predicate.fieldId, ["predicates", i, "fieldId"]),
      );
      // Keep the real literal/type checks for all statically resolved predicates.
      inferCanvasTableColumns(
        { ...node, params: { ...node.params, predicates } },
        inputs,
        locate,
      );
      return finish(first.columns, wildcard, first.deferred?.ids);
    }
    case "pivot":
      node.params.rowFields.forEach((id, i) =>
        append(id, read(first, id, ["rowFields", i])),
      );
      read(first, node.params.columnField, ["columnField"]);
      node.params.measures.forEach((id, i) => read(first, id, ["measures", i]));
      return finish(columns, true, ids);
    case "group": {
      const keys = node.params.keys.filter((id, i) => {
        if (read(first, id, ["keys", i])) return true;
        ids.push(id);
        return false;
      });
      const measures = node.params.measures.flatMap((m, i) => {
        const resolved = (
          [
            "fieldId",
            "weightFieldId",
            "denominatorFieldId",
            "meanFieldId",
          ] as const
        ).map(
          (name) =>
            m[name] === undefined ||
            read(first, m[name], ["measures", i, name]) !== undefined,
        );
        const where = m.where && {
          ...m.where,
          predicates: m.where.predicates.filter((predicate, j) =>
            read(first, predicate.fieldId, [
              "measures",
              i,
              "where",
              "predicates",
              j,
              "fieldId",
            ]),
          ),
        };
        if (!resolved.every(Boolean)) {
          ids.push(m.as);
          return [];
        }
        return [where ? { ...m, where } : m];
      });
      return finish(
        inferCanvasTableColumns(
          { ...node, params: { ...node.params, keys, measures } },
          inputs,
          locate,
        ),
        false,
        ids,
      );
    }
    case "align": {
      const right = inputs[1]!;
      const keys = node.params.keys.filter((key, i) => {
        const leftKey = read(first, key.left, ["keys", i, "left"]);
        const rightKey = read(right, key.right, ["keys", i, "right"]);
        return !!leftKey && !!rightKey;
      });
      ids.push(...(first.deferred?.ids ?? []));
      const explicit = node.params.rightFields;
      const rightFields = explicit?.filter((f, i) => {
        if (read(right, f.fieldId, ["rightFields", i, "fieldId"])) return true;
        ids.push(f.as);
        return false;
      });
      if (!explicit) ids.push(...(right.deferred?.ids ?? []));
      return finish(
        inferCanvasTableColumns(
          { ...node, params: { ...node.params, keys, rightFields } },
          inputs,
          locate,
        ),
        wildcard || (!explicit && !!right.deferred?.generated),
        ids,
      );
    }
    case "unpivot": {
      const keys = node.params.keyFields.filter((id, i) => {
        if (read(first, id, ["keyFields", i])) return true;
        ids.push(id);
        return false;
      });
      const known = node.params.fields.filter((id, i) =>
        read(first, id, ["fields", i]),
      );
      if (!known.length) {
        // No sample has declared metadata; neither copy a guessed type nor
        // widen the result to arbitrary names.
        return finish(
          keys.map((id) => first.columns.find((c) => c.id === id)!),
          false,
          [...ids, node.params.nameField, node.params.valueField],
        );
      }
      const result = inferCanvasTableColumns(
        { ...node, params: { ...node.params, keyFields: keys, fields: known } },
        inputs,
        locate,
      );
      // Runtime takes the first column's label and complete metadata, not that
      // of an arbitrary later known operand.
      const sampleKnown = known[0] === node.params.fields[0];
      return finish(
        sampleKnown
          ? result
          : result.filter((c) => c.id !== node.params.valueField),
        false,
        sampleKnown ? ids : [...ids, node.params.valueField],
      );
    }
    case "formula": {
      if (node.params.dialect === "legacy-af") {
        const output = node.params.outputs[0]!;
        const parsed = parseFormula(output.expression);
        if (!parsed.ok)
          return failCanvasTransform(
            "invalid_formula",
            [...path, "params", "outputs", 0, "expression"],
            "Invalid legacy formula",
          );
        let axisSource: StaticTable | undefined;
        let unresolved = false;
        for (const operand of parsed.operands) {
          const ix = output.variables.findIndex((v) => v.name === operand);
          const ref = output.variables[ix]?.ref;
          const source = ref && inputs.find((t) => t.id === ref.datasetId);
          if (!source || !ref)
            return failCanvasTransform(
              "unknown_dataset",
              path,
              "Missing legacy operand " + operand,
            );
          axisSource ??= source;
          const field = read(source, ref.fieldId, [
            "outputs",
            0,
            "variables",
            ix,
            "ref",
            "fieldId",
          ]);
          unresolved ||= !field || !!source.deferred;
        }
        if (!unresolved || !axisSource) return finish(infer());
        // Legacy keeps only its first operand's first instant dimension and
        // the formula. It never passes arbitrary non-time fields through.
        const axis = axisSource.columns.filter(
          (c) => c.type === "instant" && c.role === "dimension",
        );
        if (axisSource.firstTimeDimension)
          return finish([axisSource.firstTimeDimension], false, [
            output.fieldId,
          ]);
        if (!axisSource.deferred)
          return finish(axis.slice(0, 1), false, [output.fieldId]);
        return finish([], axisSource.deferred.generated, [
          ...new Set([
            ...axis.map((c) => c.id),
            ...axisSource.deferred.ids,
            output.fieldId,
          ]),
        ]);
      }
      pass();
      for (const [i, output] of node.params.outputs.entries()) {
        let complete = true;
        for (const [v, variable] of output.variables.entries()) {
          const source =
            variable.ref.datasetId === node.id
              ? { id: node.id, columns, deferred: { generated: false, ids } }
              : first;
          const col = read(source, variable.ref.fieldId, [
            "outputs",
            i,
            "variables",
            v,
            "ref",
            "fieldId",
          ]);
          if (!col) complete = false;
        }
        if (!complete) {
          const issue = canvasFormulaDeclarationIssue(
            output.expression,
            output.variables.map((v) => v.name),
          );
          if (issue)
            failCanvasTransform(
              "invalid_formula",
              [...path, "params", "outputs", i, "expression"],
              issue.code + " at character " + issue.offset,
            );
        }
        append(
          output.fieldId,
          complete
            ? planNamedCanvasFormulaOutput(columns, output, i, path).column(
                false,
              )
            : undefined,
        );
      }
      return finish(columns, wildcard, ids);
    }
    case "window":
    case "normalize": {
      const p = node.params;
      const field = read(first, p.fieldId, ["fieldId"]);
      p.partitionBy.forEach((id, i) => read(first, id, ["partitionBy", i]));
      const order = (p.order ?? []).filter((o, i) =>
        read(first, o.fieldId, ["order", i, "fieldId"]),
      );
      const end =
        node.kind === "window" ? node.params.bucketEndField : undefined;
      const endColumn = end ? read(first, end, ["bucketEndField"]) : undefined;
      // The assumptions of a contiguous window apply to a known endpoint even
      // if the other endpoint is dynamic.
      if (node.kind === "window" && node.params.gap === "contiguous") {
        const firstOrder = p.order?.[0];
        const start =
          firstOrder && first.columns.find((c) => c.id === firstOrder.fieldId);
        if (
          (endColumn && endColumn.type !== "instant") ||
          (start && start.type !== "instant")
        )
          failCanvasTransform(
            "incompatible_keys",
            path,
            "Contiguous windows require exact calendar bucket boundaries",
          );
      }
      if (!field)
        return finish(first.columns, wildcard, [
          ...(first.deferred?.ids ?? []),
          p.as,
        ]);
      const projected =
        node.kind === "window"
          ? {
              ...node,
              params: {
                ...node.params,
                partitionBy: [],
                order,
                // Bucket continuity is a runtime obligation when boundary columns are unknown.
                gap: "availableOnly" as const,
              },
            }
          : { ...node, params: { ...node.params, partitionBy: [], order } };
      return finish(
        inferCanvasWindowColumns(projected, first, locate),
        wildcard,
        first.deferred?.ids,
      );
    }
    case "seriesSplit": {
      const p = node.params;
      const spec = p.ranking;
      const series = read(first, p.seriesField, ["seriesField"]);
      const weight = read(first, p.weightField, ["weightField"]);
      const periods = p.periodKeys.map((id, i) =>
        read(first, id, ["periodKeys", i]),
      );
      let rankKey: DatasetColumn | undefined;
      let rankWeight: DatasetColumn | undefined;
      if (spec) {
        rankKey = read(inputs[1]!, spec.seriesField, [
          "ranking",
          "seriesField",
        ]);
        rankWeight = read(inputs[1]!, spec.weightField, [
          "ranking",
          "weightField",
        ]);
      }
      if (
        series &&
        weight &&
        periods.every(Boolean) &&
        (!spec || (rankKey && rankWeight))
      )
        return finish(
          infer(),
          p.other === "off" && wildcard,
          p.other === "off" ? first.deferred?.ids : [],
        );
      if (weight)
        checkCanvasSeriesWeight(weight, !!spec, p.other, {
          path: [...path, "params", "weightField"],
        });
      if (spec)
        checkCanvasSeriesRanking(
          series,
          weight,
          rankKey,
          rankWeight,
          locate,
          true,
        );
      if (p.other === "verified" && series)
        checkCanvasOtherSeriesKey(series, {
          path: [...path, "params", "seriesField"],
        });
      if (p.other === "off")
        return finish(first.columns, wildcard, first.deferred?.ids);
      for (const [i, id] of p.periodKeys.entries()) append(id, periods[i]);
      append(p.seriesField, series);
      append(p.weightField, weight);
      // Restrict the optional marker to its declared name even pending the read.
      ids.push("canvas-other");
      return finish(columns, false, ids);
    }
  }
}

/** Pure declarations only: no sample rows, execution budget, or synthetic
 * completeness, report window or totals. Runtime must still prove cardinality,
 * partition coverage, actual values and temporal coincidence. */
export function inferCanvasCardSchema(
  card: Pick<PrivateCanvasPreviewCard, "queries" | "transforms">,
): Map<string, CanvasDatasetSchema> {
  const schemas = new Map<string, CanvasDatasetSchema>();
  const tables = new Map<string, StaticTable>();
  const depths = new Map<string, number>();
  const ranges: string[] = [];
  for (const [index, query] of card.queries.entries()) {
    const range = JSON.stringify(query.context?.range ?? null);
    if (!ranges.includes(range)) ranges.push(range);
    try {
      const storedRaw =
        isPrivateStoredHourQuery(query) &&
        card.transforms.some(
          (t) =>
            (t.kind === "fillTimeGaps" ||
              t.kind === "resampleTime" ||
              t.kind === "runningHourlyMean") &&
            t.inputs[0] === query.id,
        );
      const { kind, columns, grain } = storedRaw
        ? {
            kind: "table" as const,
            columns: rawVisitHourColumns,
            grain: "visit-observation-hour",
          }
        : queryColumns(query);
      const table = {
        id: query.id,
        columns,
        ...(grain ? { grain } : {}),
        range: ranges.indexOf(range),
      };
      schemas.set(query.id, {
        id: query.id,
        columns,
        ...(grain ? { grain } : {}),
        status: "known",
        kind,
      });
      if (kind === "table") tables.set(query.id, table);
      depths.set(query.id, 0);
    } catch (error) {
      schemas.set(query.id, errorOf(query.id, error, ["queries", index]));
    }
  }
  for (const [index, raw] of card.transforms.entries()) {
    const path = ["transforms", index] as const;
    try {
      const parsed = canvasTransformSchema.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        failCanvasTransform(
          "invalid_transform",
          [...path, ...(issue?.path.map(String) ?? [])],
          issue?.message ?? "Invalid transform",
        );
      }
      const node = parsed.data;
      if (schemas.has(node.id))
        failCanvasTransform(
          "invalid_transform",
          [...path, "id"],
          "Duplicate dataset ID",
        );
      if (
        node.kind === "compareStoredPeriods" &&
        !isPrivateStoredPeriodQuery(
          card.queries.find((q) => q.id === node.inputs[0]),
        )
      )
        failCanvasTransform(
          "unsupported_shape",
          [...path, "inputs"],
          "Select the original unfiltered scoped Visit Views scalar.",
        );
      if (
        (node.kind === "fillTimeGaps" ||
          node.kind === "resampleTime" ||
          node.kind === "runningHourlyMean") &&
        !isPrivateStoredHourQuery(
          card.queries.find((q) => q.id === node.inputs[0]),
        )
      )
        failCanvasTransform(
          "unsupported_shape",
          [...path, "inputs"],
          "Select the original unfiltered hourly Visit Views query.",
        );
      const { ids, grainSource } = canvasDeclaredSources(node, { path });
      const blocked = ids.find((id) => !tables.has(id));
      if (blocked !== undefined) {
        const known = schemas.has(blocked);
        schemas.set(node.id, {
          status: "error",
          id: node.id,
          code: known ? "input_unavailable" : "unknown_dataset",
          path: [...path, "inputs"],
          message: known
            ? `Input ${blocked} has no usable schema`
            : `Unknown input ${blocked}`,
        });
        continue;
      }
      const inputs = ids.map((id) => tables.get(id)!);
      if (node.kind === "union") {
        const roots = card.queries.map((q) => q.id);
        const prior = card.transforms.slice(0, index);
        if (!canAppendCanvasInputs(node, roots, prior))
          failCanvasTransform(
            "unsupported_shape",
            [...path, "inputs"],
            "Append requires two row-preserving branches of a single query",
          );
      }
      const depth = 1 + Math.max(0, ...ids.map((id) => depths.get(id) ?? 0));
      if (
        depth > CANVAS_TRANSFORM_LIMITS.depth ||
        index >= CANVAS_TRANSFORM_LIMITS.nodes
      )
        failCanvasTransform(
          "budget",
          path,
          "Transform graph exceeds the depth or node limit",
        );
      for (const input of inputs) {
        if (input.columns.length > CANVAS_TRANSFORM_LIMITS.columns)
          failCanvasTransform(
            "budget",
            path,
            "Input table exceeds transform limits",
          );
        uniqueCanvasColumns(input.columns, { path });
      }
      const { columns, deferred } = inferDynamicCanvasColumns(
        node,
        inputs,
        path,
        () => declaredColumns(node, inputs, path),
      );
      if (
        node.kind === "align" &&
        inputs[0]!.range !== inputs[1]!.range &&
        node.params.keys.some(
          ({ left }) =>
            inputs[0]!.columns.find(({ id }) => id === left)?.type ===
            "instant",
        )
      )
        failCanvasTransform(
          "incompatible_keys",
          path,
          "Time keys require equal reporting windows, timezone and bucket grain",
        );
      const grain =
        node.kind === "compareStoredPeriods"
          ? "paired-visit-period"
          : node.kind === "resampleTime"
            ? "visit-observation-day"
            : node.kind === "fillTimeGaps" || node.kind === "runningHourlyMean"
              ? "visit-observation-hour"
              : node.kind === "group" && node.params.time
                ? node.params.time.interval
                : grainSource
                  ? tables.get(grainSource)?.grain
                  : undefined;
      const table = { id: node.id, columns, ...(grain ? { grain } : {}) };
      let firstTimeDimension: DatasetColumn | undefined;
      if (node.kind === "pivot") {
        // Pivot prepends declared row fields in order, then appends generated
        // fields. Stop at an undeclared type; it might be the first time axis.
        for (const id of node.params.rowFields) {
          const field = columns.find((c) => c.id === id);
          if (!field) break;
          if (field.role === "dimension" && field.type === "instant") {
            firstTimeDimension = field;
            break;
          }
        }
      }
      tables.set(node.id, {
        ...table,
        range: inputs[0]?.range,
        deferred,
        firstTimeDimension,
      });
      depths.set(node.id, depth);
      schemas.set(
        node.id,
        deferred
          ? {
              ...table,
              status: "dynamic",
              kind: "table",
              reason: "pivot",
              deferred,
            }
          : { ...table, status: "known", kind: "table" },
      );
    } catch (error) {
      if (!(error instanceof CanvasTransformFailure)) throw error;
      tables.delete(raw.id);
      depths.delete(raw.id);
      schemas.set(raw.id, { status: "error", id: raw.id, ...error.issue });
    }
  }
  return schemas;
}

/**
 * Field and dataset-kind resolvers for the visualization compiler, from a
 * static schema. Fields of datasets whose schema is not fully known (a pivot,
 * or a transform that cannot be checked before reading) resolve as unknown,
 * which the compiler accepts; a field missing from a known dataset is
 * reported as unknown to the user.
 */
export function canvasSchemaResolvers(
  schemas: ReadonlyMap<string, CanvasDatasetSchema>,
): {
  readonly field: (ref: ColumnRef) => ResolvedVisualField | undefined;
  readonly kind: (datasetId: string) => string | undefined;
} {
  return {
    field: ({ datasetId, fieldId }) => {
      const schema = schemas.get(datasetId);
      if (!schema) return undefined;
      if (schema.status === "error") return { type: "unknown" };
      const column = schema.columns.find((item) => item.id === fieldId);
      if (!column)
        return schema.status === "dynamic" &&
          (schema.deferred.ids.includes(fieldId) ||
            (schema.deferred.generated &&
              isCanvasPivotGeneratedFieldId(fieldId)))
          ? { type: "unknown" }
          : undefined;
      return {
        ...column,
        ...(schema.status === "known" && schema.grain
          ? { grain: schema.grain }
          : {}),
      };
    },
    kind: (datasetId) => {
      const schema = schemas.get(datasetId);
      return schema && schema.status !== "error" ? schema.kind : undefined;
    },
  };
}

/**
 * Empty tables carrying each dataset's schema, for code that lists fields.
 * Datasets whose schema is only known after a read (a pivot, a transform
 * that could not be checked) take the read's columns when there is one.
 */
export function canvasSchemaTables(
  schemas: ReadonlyMap<string, CanvasDatasetSchema>,
  read: readonly {
    readonly id: string;
    readonly columns: readonly DatasetColumn[];
  }[] = [],
): DatasetTable[] {
  return [...schemas.values()].flatMap((schema) => {
    const fromRead = read.find((dataset) => dataset.id === schema.id);
    const columns =
      schema.status === "known"
        ? schema.columns
        : (fromRead?.columns ??
          (schema.status === "dynamic" ? schema.columns : null));
    if (!columns) return [];
    return [
      emptyTable(
        schema.id,
        columns,
        schema.status === "known" ? schema.grain : undefined,
      ),
    ];
  });
}

/** Identity of the schema's certain columns, to notice when an edit changes them. */
export function canvasSchemaKey(
  schemas: ReadonlyMap<string, CanvasDatasetSchema>,
): string {
  return JSON.stringify(
    [...schemas.values()].map((schema) =>
      schema.status === "error"
        ? [schema.id, "error"]
        : [
            schema.id,
            schema.status,
            schema.columns.map((column) => column.id),
            ...(schema.status === "dynamic" ? [schema.deferred] : []),
          ],
    ),
  );
}
