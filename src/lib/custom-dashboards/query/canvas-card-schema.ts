import { z } from "zod";

import {
  executeCanvasTransforms,
  planNamedCanvasFormulaOutput,
} from "@/lib/analytics/canvas-transforms";
import {
  CANVAS_TRANSFORM_LIMITS,
  type CanvasDemandTransform,
  isCanvasDemandTransform,
} from "@/lib/analytics/canvas-transforms-schema";
import {
  CanvasTransformFailure,
  type CanvasTransformIssue,
  failCanvasTransform,
} from "@/lib/analytics/canvas-transforms-support";
import {
  alignCanvasColumns,
  isCanvasPivotGeneratedFieldId,
  projectCanvasColumns,
} from "@/lib/analytics/canvas-transforms-table";
import {
  type ColumnRef,
  columnRefSchema,
  type DatasetColumn,
  type DatasetMetadata,
  type DatasetTable,
  type DatasetWindow,
} from "@/lib/analytics/dataset";
import { DASHBOARD_LIMITS } from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardCardV2,
  dashboardCardV2Schema,
  type DashboardQueryV2,
  type PrivateCanvasPreviewCard,
  privateCanvasPreviewCardSchema,
  type PrivateCanvasQuery,
  samePrivateCanvasSource,
} from "@/lib/custom-dashboards/contract/config-v2";
import type { ResolvedVisualField } from "@/lib/custom-dashboards/contract/visualization-v2";
import {
  eventExploreColumns,
  visitExploreColumns,
} from "@/lib/edge/analytics/contract/event-explore-presentation";
import { isReportingTimeZone } from "@/lib/edge/analytics/contract/helpers";
import { normalizeExploreEventTarget } from "@/lib/edge/analytics/contract/operations/explore";

import { canvasExploreColumns } from "./canvas-explore-dataset";
import { fixedDatasetColumns } from "./canvas-fixed-dataset";

/**
 * A card's datasets as they will look when read, known without reading:
 * which fields each query and transform produces and what they mean.
 *
 * Fixed and Explore columns come from the same builders the reads use, and
 * transforms run through the real executor on empty tables, so the schema
 * cannot drift from execution. A pivot's columns are named after data values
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
  if (query.kind === "explore") {
    const definition = query.definition;
    const declared =
      definition.source === "visit"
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
      columns: canvasExploreColumns(definition, declared).all,
      grain: definition.interval ?? definition.grain,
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

/** Schemas of every query and transform output, in card order. */
export function inferCanvasCardSchema(
  card: Pick<PrivateCanvasPreviewCard, "queries" | "transforms">,
): Map<string, CanvasDatasetSchema> {
  const schemas = new Map<string, CanvasDatasetSchema>();
  const tables = new Map<string, DatasetTable>();
  for (const [index, query] of card.queries.entries()) {
    try {
      const { kind, columns, grain } = queryColumns(query);
      schemas.set(query.id, {
        status: "known",
        id: query.id,
        kind,
        columns,
        ...(grain ? { grain } : {}),
      });
      // Funnel and cohort results are business datasets: transforms cannot
      // take them as tables, exactly as at read time.
      if (kind === "table")
        tables.set(query.id, emptyTable(query.id, columns, grain));
    } catch (error) {
      schemas.set(query.id, errorOf(query.id, error, ["queries", index]));
    }
  }
  for (const [index, transform] of card.transforms.entries()) {
    const inputs = transform.inputs.flatMap((id) => {
      const table = tables.get(id);
      return table ? [table] : [];
    });
    const blocked = transform.inputs.find((id) => !tables.has(id));
    if (blocked !== undefined) {
      const upstream = schemas.get(blocked);
      schemas.set(transform.id, {
        status: "error",
        id: transform.id,
        code: upstream ? "input_unavailable" : "unknown_dataset",
        path: ["transforms", index, "inputs"],
        message: upstream
          ? `Input ${blocked} has no usable schema`
          : `Unknown input ${blocked}`,
      });
      continue;
    }
    const result = executeCanvasTransforms(inputs, [transform]);
    if (!result.ok) {
      schemas.set(transform.id, {
        status: "error",
        id: transform.id,
        code: result.issue.code,
        path: ["transforms", index, ...result.issue.path.slice(2)],
        message: result.issue.message,
      });
      continue;
    }
    const output = result.datasets.get(transform.id);
    if (!output || output.kind !== "table") {
      schemas.set(transform.id, {
        status: "error",
        id: transform.id,
        code: "unsupported_shape",
        path: ["transforms", index],
        message: "Transform produced no table",
      });
      continue;
    }
    const grain = output.metadata.grain;
    tables.set(transform.id, emptyTable(transform.id, output.columns, grain));
    schemas.set(
      transform.id,
      transform.kind === "pivot"
        ? {
            status: "dynamic",
            id: transform.id,
            kind: "table",
            columns: output.columns,
            reason: "pivot",
          }
        : {
            status: "known",
            id: transform.id,
            kind: "table",
            columns: output.columns,
            ...(grain ? { grain } : {}),
          },
    );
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
        return schema.status === "dynamic" ? { type: "unknown" } : undefined;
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
        : [schema.id, schema.columns.map((column) => column.id)],
    ),
  );
}
