import { z } from "zod";

import {
  CANVAS_FORMULA_LIMITS,
  isCanvasFormulaVariable,
} from "./canvas-formula";
import {
  columnRefSchema,
  type DatasetColumn,
  type DatasetTimeInterval,
} from "./dataset";

export const CANVAS_SORT_MAX_ROWS = 50;

export const CANVAS_TRANSFORM_LIMITS = {
  nodes: 16,
  depth: 8,
  rows: 1_000,
  columns: 32,
  cells: 32_000,
  work: 250_000,
  issues: 40,
} as const;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const output = id;
const fields = z
  .array(id)
  .max(16)
  .refine((values) => new Set(values).size === values.length);
const orderedFields = z
  .array(
    z.strictObject({
      fieldId: id,
      direction: z.enum(["asc", "desc"]),
      absent: z.enum(["first", "last"]),
    }),
  )
  .min(1)
  .max(8);
const scalar = z.union([
  z.string().max(1_000),
  z.number().finite(),
  z.boolean(),
]);

function transform<const K extends string, P extends z.ZodType>(
  kind: K,
  arity: number | { min: number; max: number },
  params: P,
) {
  return z.strictObject({
    id,
    kind: z.literal(kind),
    inputs: z
      .array(id)
      .min(typeof arity === "number" ? arity : arity.min)
      .max(typeof arity === "number" ? arity : arity.max)
      .refine((values) => new Set(values).size === values.length),
    params,
  });
}

const keyPairs = z.array(z.strictObject({ left: id, right: id })).max(8);
const variable = z.strictObject({
  name: z.string().refine(isCanvasFormulaVariable),
  ref: columnRefSchema,
});
const formulaOutput = z.strictObject({
  fieldId: output,
  label: z.string().max(80).optional(),
  expression: z.string().min(1).max(CANVAS_FORMULA_LIMITS.length),
  variables: z
    .array(variable)
    .max(CANVAS_FORMULA_LIMITS.variables)
    .refine(
      (values) =>
        new Set(values.map((value) => value.name)).size === values.length,
    ),
});

/** Row conditions share one grammar between filter and conditional summaries. */
const rowConditions = z.strictObject({
  mode: z.enum(["all", "any"]),
  predicates: z
    .array(
      z.discriminatedUnion("operator", [
        z.strictObject({
          fieldId: id,
          operator: z.enum(["eq", "ne", "gt", "ge", "lt", "le"]),
          value: scalar,
        }),
        z.strictObject({
          fieldId: id,
          operator: z.enum(["isNull", "isMissing", "isPresent"]),
        }),
      ]),
    )
    .min(1)
    .max(12),
});

const aggregation = z.enum([
  "countRows",
  "countPresent",
  "countDistinct",
  "sum",
  "avg",
  "weightedAvg",
  "ratioOfSums",
  "pooledVariance",
  "min",
  "max",
]);
/** What a summary reads besides its own field. A mean, rate or variance of
 * groups is only recoverable from the parts it was calculated from. */
export const GROUP_COMPANION_FIELDS = {
  weightedAvg: ["weightFieldId"],
  ratioOfSums: ["denominatorFieldId"],
  pooledVariance: ["meanFieldId", "weightFieldId"],
} as const;
const GROUP_COMPANIONS = [
  "weightFieldId",
  "denominatorFieldId",
  "meanFieldId",
] as const;
export function groupCompanionFields(
  operator: string,
): readonly (typeof GROUP_COMPANIONS)[number][] {
  return Object.hasOwn(GROUP_COMPANION_FIELDS, operator)
    ? GROUP_COMPANION_FIELDS[operator as keyof typeof GROUP_COMPANION_FIELDS]
    : [];
}
const groupMeasure = z
  .strictObject({
    fieldId: id.optional(),
    as: output,
    operator: aggregation,
    weightFieldId: id.optional(),
    denominatorFieldId: id.optional(),
    meanFieldId: id.optional(),
    where: rowConditions.optional(),
  })
  .refine((m) =>
    m.operator === "countRows"
      ? m.fieldId === undefined
      : m.fieldId !== undefined,
  )
  .superRefine((m, ctx) => {
    const companions = groupCompanionFields(m.operator);
    for (const name of GROUP_COMPANIONS)
      if (companions.includes(name) !== (m[name] !== undefined))
        ctx.addIssue({
          code: "custom",
          path: [name],
          message: companions.includes(name)
            ? "This summary needs another field"
            : "Unexpected field for this summary",
        });
  });

/** Internal trusted provider path; deliberately absent from the saved/wire union. */
export const canvasRuntimeReaggregateSchema = transform(
  "reaggregate",
  1,
  z.strictObject({ fieldId: id, as: output }),
);

export type CanvasRuntimeReaggregate = z.infer<
  typeof canvasRuntimeReaggregateSchema
>;

/** First closed ranking admission; not part of saved or wire operators. */
export const canvasRuntimeTopSchema = transform(
  "top",
  1,
  z.strictObject({
    limit: z.number().int().min(1).max(50),
    order: z.literal("views-desc"),
    tie: z.literal("site-id-asc"),
  }),
);

export type CanvasRuntimeTop = z.output<typeof canvasRuntimeTopSchema>;

/** Append row occurrences, never distinct populations. No proof or authority
 * on the wire. A source field names which input each row came from; with it the
 * inputs can be separate queries or results. */
export const canvasRuntimeUnionSchema = transform(
  "union",
  2,
  z.strictObject({
    mode: z.literal("append"),
    source: z
      .strictObject({
        as: output,
        labels: z
          .tuple([
            z.string().trim().min(1).max(80),
            z.string().trim().min(1).max(80),
          ])
          .refine(([first, second]) => first !== second),
      })
      .optional(),
  }),
);

export type CanvasRuntimeUnion = z.output<typeof canvasRuntimeUnionSchema>;

/** These operators retain the input's row identity (possibly selecting or reordering rows). */
export function preservesCanvasAppendRows(kind: string) {
  return kind === "project" || kind === "filter" || kind === "sort";
}

/** Schema/editor lineage only; this string never substitutes for runtime authority. */
export function canvasAppendOrigin(
  id: string,
  queryIds: readonly string[],
  steps: readonly CanvasTransform[],
): string | undefined {
  const origins = new Map(queryIds.map((root) => [root, root]));
  const seen = new Set(queryIds);
  for (const step of steps) {
    if (seen.has(step.id)) return undefined;
    seen.add(step.id);
    if (!preservesCanvasAppendRows(step.kind) || step.inputs.length !== 1)
      continue;
    const origin = origins.get(step.inputs[0]!);
    if (origin !== undefined) origins.set(step.id, origin);
  }
  return origins.get(id);
}

/** Unlabelled rows of two different queries could not be told apart, so only
 * two row-preserving branches of one query can be appended without a label. */
export function canAppendCanvasInputs(
  node: CanvasRuntimeUnion,
  queryIds: readonly string[],
  prior: readonly CanvasTransform[],
): boolean {
  if (node.params.source) return true;
  const [left, right] = node.inputs;
  const origin = canvasAppendOrigin(left!, queryIds, prior);
  return (
    origin !== undefined &&
    canvasAppendOrigin(right!, queryIds, prior) === origin
  );
}

/** The saved and executed operator share one exact cast contract. */
export const canvasRuntimeCastSchema = transform(
  "cast",
  1,
  z.strictObject({
    fieldId: id,
    as: output,
    mode: z.enum([
      "integer-to-text",
      "text-to-integer",
      "epoch-ms-to-utc",
      "utc-to-epoch-ms",
    ]),
  }),
);

export type CanvasRuntimeCast = z.output<typeof canvasRuntimeCastSchema>;

/** Only proven physical column representations are offered for authoring.
 * Values (including canonical text and UTC precision) are checked on execution. */
export function canCastCanvasColumn(
  source: Pick<DatasetColumn, "type" | "role"> &
    Partial<Pick<DatasetColumn, "unit">>,
  mode: CanvasRuntimeCast["params"]["mode"],
): boolean {
  const { type, role, unit } = source;
  if (unit === undefined) return false;
  switch (mode) {
    case "integer-to-text":
    case "text-to-integer":
      return (
        type === (mode === "integer-to-text" ? "integer" : "string") &&
        unit !== "epoch-ms" &&
        unit !== "iso-utc-ms"
      );
    case "epoch-ms-to-utc":
      return type === "instant" && role === "dimension" && unit === "epoch-ms";
    case "utc-to-epoch-ms":
      return (
        type === "string" &&
        role === "dimension" &&
        (unit === null || unit === "iso-utc-ms")
      );
  }
}

const NUMERIC_FIELD_TYPES: readonly DatasetColumn["type"][] = [
  "integer",
  "number",
  "decimal",
];

/** Non-additive per-row/per-bucket count observations (such as daily distinct
 * visitors or sessions) cannot be summed across buckets, but taking an
 * equal-weight arithmetic mean of the observed row counts (e.g. a 7-day moving
 * average of daily visitors) is mathematically valid and distinct from
 * reaggregating pre-aggregated ratios, averages, or other statistics. */
const NON_ADDITIVE_COUNT_AGGREGATIONS = new Set<string>([
  "traffic.visitors",
  "traffic.sessions",
  "traffic.bounces",
  "event.types",
  "event.sessions",
  "event.visitors",
  "goal.converted",
  "goal.total",
  "funnel.step-count",
  "realtime.active-visitors",
  "visitors",
  "sessions",
  "bounces",
  "count",
  "count_distinct",
  "result:countDistinct",
]);

/** Whether an equal-weight arithmetic average across rows/window periods is
 * valid for this column. Additive numeric measures and per-row/per-bucket
 * distinct count observations are eligible; pre-aggregated ratios, averages,
 * rates, percentiles, spreads, ranks, formulas, and prior averages are not. */
export function canEqualWeightAverageCanvasColumn(
  column: Pick<DatasetColumn, "role" | "type" | "semanticType"> &
    Partial<
      Pick<
        DatasetColumn,
        "unit" | "additivity" | "aggregation" | "equalWeightAverageable"
      >
    >,
): boolean {
  if (!NUMERIC_FIELD_TYPES.includes(column.type)) return false;
  if (column.equalWeightAverageable === false) return false;
  if (column.additivity === "additive") return true;
  if (column.equalWeightAverageable === true) {
    return (
      column.role === "measure" &&
      column.semanticType !== "rank" &&
      column.semanticType !== "ratio" &&
      column.semanticType !== "index"
    );
  }
  return (
    column.role === "measure" &&
    (column.unit === "count" || column.unit === null) &&
    column.semanticType !== "rank" &&
    typeof column.aggregation === "string" &&
    NON_ADDITIVE_COUNT_AGGREGATIONS.has(column.aggregation)
  );
}

/** The condition applies to already finalized native site-result rows. */
export const canvasRuntimeConditionalSchema = transform(
  "conditional",
  1,
  z.strictObject({
    predicate: z.strictObject({
      fieldId: z.literal("views"),
      operator: z.literal("ge"),
      value: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    }),
  }),
);

export type CanvasRuntimeConditional = z.output<
  typeof canvasRuntimeConditionalSchema
>;

/** Zero only after a complete same-snapshot retained raw Visit scan. */
export const canvasRuntimeZeroFillSchema = transform(
  "zeroFill",
  1,
  z.strictObject({ mode: z.literal("confirmed-stored-absence") }),
);
export type CanvasRuntimeZeroFill = z.output<
  typeof canvasRuntimeZeroFillSchema
>;

/** Closed same-calendar coarsening of sealed stored Visit.view count buckets. */
export const canvasRuntimeResampleSchema = transform(
  "resample",
  1,
  z.strictObject({
    from: z.literal("hour"),
    to: z.literal("local-day"),
    mode: z.literal("sum-stored-views"),
  }),
);
export type CanvasRuntimeResample = z.output<
  typeof canvasRuntimeResampleSchema
>;

/** No elapsed-time weighting or caller-defined partition/frame. */
export const canvasRuntimeCumulativeMeanSchema = transform(
  "cumulativeMean",
  1,
  z.strictObject({
    order: z.literal("utc-ascending"),
    partition: z.literal("authorized-subject"),
    frame: z.literal("prefix"),
    basis: z.literal("actual-hour-buckets"),
    missing: z.literal("confirmed-stored-absence"),
  }),
);
export type CanvasRuntimeCumulativeMean = z.output<
  typeof canvasRuntimeCumulativeMeanSchema
>;

/** Only the complete retained raw report can supply the whole denominator. */
export const canvasRuntimeNormalizeVisitShareSchema = transform(
  "normalizeVisitShare",
  1,
  z.strictObject({
    unit: z.literal("ratio"),
    basis: z.literal("whole-covered-report"),
  }),
);
export type CanvasRuntimeNormalizeVisitShare = z.output<
  typeof canvasRuntimeNormalizeVisitShareSchema
>;

/** One existing paired Visit count; only comparable elapsed exposure. */
export const canvasRuntimeVisitPeriodSchema = transform(
  "compareVisitPeriod",
  1,
  z.strictObject({ basis: z.literal("equal-elapsed") }),
);
export type CanvasRuntimeVisitPeriod = z.output<
  typeof canvasRuntimeVisitPeriodSchema
>;

/** Shared operator parameter entry for the existing persisted union and the
 * bounded internal demand lane. Runtime still uses the same evaluator. */
const demandOperatorSchemas = {
  align: transform(
    "align",
    2,
    z.strictObject({
      mode: z.enum(["inner", "left", "full"]),
      keys: keyPairs,
      matchAbsent: z.enum(["never", "tagged"]),
      broadcast: z.enum(["none", "left", "right"]),
      rightFields: z
        .array(z.strictObject({ fieldId: id, as: output }))
        .max(16)
        .optional(),
    }),
  ),
  project: transform(
    "project",
    1,
    z.strictObject({
      fields: z
        .array(
          z.strictObject({
            fieldId: id,
            as: output.optional(),
            label: z.string().max(80).optional(),
          }),
        )
        .min(1)
        .max(32),
    }),
  ),
  pivot: transform(
    "pivot",
    1,
    z.strictObject({
      rowFields: fields,
      columnField: id,
      measures: fields.refine((values) => values.length > 0),
    }),
  ),
} as const;

export type CanvasDemandTransform = z.output<
  (typeof demandOperatorSchemas)[keyof typeof demandOperatorSchemas]
>;

export function isCanvasDemandTransform(
  node: CanvasTransform,
): node is CanvasDemandTransform {
  return Object.hasOwn(demandOperatorSchemas, node.kind);
}

/** Longer periods that always contain whole shorter ones. Weeks do not fit
 * into months. */
export function coarserTimeIntervals(
  interval: DatasetTimeInterval,
): readonly CoarserTimeInterval[] {
  switch (interval) {
    case "minute":
      return ["hour", "day", "week", "month"];
    case "hour":
      return ["day", "week", "month"];
    case "day":
      return ["week", "month"];
    default:
      return [];
  }
}

const coarserInterval = z.enum(["hour", "day", "week", "month"]);
export type CoarserTimeInterval = z.infer<typeof coarserInterval>;

export const canvasTransformSchema = z
  .discriminatedUnion("kind", [
    transform(
      "gapFill",
      1,
      z.strictObject({
        timeField: id,
        missing: z.enum(["empty", "previous", "next", "linear"]),
      }),
    ),
    demandOperatorSchemas.align,
    demandOperatorSchemas.project,
    canvasRuntimeCastSchema,
    canvasRuntimeUnionSchema,
    transform(
      "sort",
      1,
      z.strictObject({
        order: orderedFields,
        limit: z.number().int().min(1).max(CANVAS_SORT_MAX_ROWS).optional(),
      }),
    ),
    transform("filter", 1, rowConditions),
    transform(
      "group",
      1,
      z.strictObject({
        keys: fields,
        /** Combine the periods of this key into longer ones. */
        time: z
          .strictObject({ fieldId: id, interval: coarserInterval })
          .optional(),
        measures: z.array(groupMeasure).min(1).max(12),
      }),
    ),
    transform(
      "seriesSplit",
      { min: 1, max: 2 },
      z.strictObject({
        seriesField: id,
        periodKeys: fields,
        weightField: id,
        limit: z.number().int().min(1).max(20),
        other: z.enum(["off", "verified"]),
        ranking: z
          .strictObject({ seriesField: id, weightField: id })
          .optional(),
      }),
    ),
    demandOperatorSchemas.pivot,
    transform(
      "unpivot",
      1,
      z.strictObject({
        keyFields: fields,
        fields: fields.refine((values) => values.length > 0),
        nameField: output,
        valueField: output,
      }),
    ),
    transform(
      "formula",
      { min: 1, max: 6 },
      z.strictObject({
        dialect: z.enum(["legacy-af", "expr-v1"]),
        outputs: z
          .array(formulaOutput)
          .min(1)
          .max(CANVAS_FORMULA_LIMITS.outputs),
      }),
    ),
    transform(
      "window",
      1,
      z.strictObject({
        operation: z.enum([
          "cumulativeSum",
          "cumulativeAvg",
          "rollingSum",
          "rollingAvg",
          "difference",
          "rateOfChange",
          "lag",
          "lead",
          "rank",
        ]),
        fieldId: id,
        as: output,
        partitionBy: fields,
        order: orderedFields,
        offset: z.number().int().min(1).max(100).optional(),
        frame: z.number().int().min(1).max(100).optional(),
        warmup: z.enum(["null", "partial"]).default("null"),
        gap: z.enum(["availableOnly", "contiguous"]).default("availableOnly"),
        bucketEndField: id.optional(),
        ties: z
          .enum(["competition", "dense", "ordinal"])
          .default("competition"),
      }),
    ),
    transform(
      "normalize",
      1,
      z.strictObject({
        method: z.enum(["minMax", "percentOfTotal", "indexBase100"]),
        fieldId: id,
        as: output,
        partitionBy: fields,
        order: orderedFields.optional(),
      }),
    ),
  ])
  .superRefine((node, ctx) => {
    const issue = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", message, path });
    if (node.inputs.includes(node.id))
      issue("self reference is not allowed", ["inputs"]);
    if (
      node.kind === "seriesSplit" &&
      Boolean(node.params.ranking) !== (node.inputs.length === 2)
    ) {
      issue("independent ranking must be the second input", [
        "params",
        "ranking",
      ]);
    }
    if (
      node.kind === "group" &&
      node.params.time &&
      !node.params.keys.includes(node.params.time.fieldId)
    )
      issue("the combined time field must be a group key", [
        "params",
        "time",
        "fieldId",
      ]);
    if (node.kind === "align") {
      if (
        (node.params.broadcast === "none") ===
        (node.params.keys.length === 0)
      ) {
        issue("keyed alignment requires keys; scalar broadcast forbids keys", [
          "params",
          "keys",
        ]);
      }
      if (node.params.broadcast !== "none" && node.params.mode !== "inner") {
        issue("scalar broadcast requires inner mode", ["params", "mode"]);
      }
    }
    if (node.kind === "formula") {
      const legacy = node.params.dialect === "legacy-af";
      if (!legacy && node.inputs.length !== 1)
        issue("explicitly align formulas before evaluation", ["inputs"]);
      if (legacy && node.params.outputs.length !== 1)
        issue("legacy formula has one output", ["params", "outputs"]);
      const prior = new Set<string>();
      for (const [index, entry] of node.params.outputs.entries()) {
        if (prior.has(entry.fieldId))
          issue("duplicate output ID", ["params", "outputs", index, "fieldId"]);
        if (
          legacy &&
          (entry.expression.length > 200 || entry.variables.length > 6)
        ) {
          issue("legacy expression limit", ["params", "outputs", index]);
        }
        for (const [v, binding] of entry.variables.entries()) {
          const allowed =
            node.inputs.includes(binding.ref.datasetId) ||
            (!legacy &&
              binding.ref.datasetId === node.id &&
              prior.has(binding.ref.fieldId));
          if (!allowed || (legacy && !/^[A-F]$/.test(binding.name))) {
            issue("invalid operand or forward output reference", [
              "params",
              "outputs",
              index,
              "variables",
              v,
            ]);
          }
        }
        prior.add(entry.fieldId);
      }
    }
    if (node.kind === "window") {
      const p = node.params;
      const rolling =
        p.operation === "rollingAvg" || p.operation === "rollingSum";
      const offsetBased = [
        "difference",
        "rateOfChange",
        "lag",
        "lead",
      ].includes(p.operation);
      if (rolling !== (p.frame !== undefined))
        issue("frame is required only for rolling operations", [
          "params",
          "frame",
        ]);
      if (!offsetBased && p.offset !== undefined)
        issue("unexpected offset", ["params", "offset"]);
      if ((p.gap === "contiguous") !== (p.bucketEndField !== undefined)) {
        issue("contiguous mode needs exact bucket boundaries", [
          "params",
          "bucketEndField",
        ]);
      }
      if (
        p.gap === "contiguous" &&
        (p.order.length !== 1 ||
          p.order[0]?.direction !== "asc" ||
          p.operation === "rank")
      ) {
        issue("contiguous windows require ascending time order", [
          "params",
          "order",
        ]);
      }
    }
    if (node.kind === "normalize") {
      if (
        (node.params.method === "indexBase100") !==
        (node.params.order !== undefined)
      ) {
        issue("base 100 needs an explicit baseline sort", ["params", "order"]);
      }
      if (
        node.params.method === "percentOfTotal" &&
        node.params.partitionBy.length
      ) {
        issue("percent of total needs a trusted unpartitioned total", [
          "params",
          "partitionBy",
        ]);
      }
    }
  });

export type CanvasTransform = z.infer<typeof canvasTransformSchema>;
