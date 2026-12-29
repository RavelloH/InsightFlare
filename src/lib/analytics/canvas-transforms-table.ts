import {
  canCastCanvasColumn,
  canEqualWeightAverageCanvasColumn,
  type CanvasRuntimeCast,
  type CanvasRuntimeConditional,
  type CanvasRuntimeTop,
  type CanvasRuntimeUnion,
  type CanvasTransform,
  groupCompanionFields,
} from "./canvas-transforms-schema";
import {
  applyCanvasNumeric,
  assertCanvasNumericColumn,
  canvasKey,
  type CanvasTransformMeter,
  canvasValue,
  compareCanvasValues,
  deriveCanvasTable,
  failCanvasTransform,
  getCanvasColumn,
  makeCanvasRowOrder,
  numericCanvasResult,
  numericCanvasValue,
  preserveCanvasTotalProof,
  requireCompleteCanvasTable,
  sortCanvasRows,
  uniqueCanvasColumns,
} from "./canvas-transforms-support";
import { coarsenCanvasTime, coarserTimeColumn } from "./canvas-transforms-time";
import {
  type CanvasNumeric,
  canvasNumericValue,
  compareCanvasNumeric,
  formatCanonicalCanvasIntegerText,
  parseCanonicalCanvasIntegerText,
} from "./canvas-units";
import {
  createDatasetKey,
  type DatasetColumn,
  type DatasetRow,
  type DatasetTable,
  type DatasetValue,
  datasetValue,
  MISSING_DATASET_VALUE,
  NULL_DATASET_VALUE,
} from "./dataset";
import {
  formatCanonicalAnalyticsUtcMs,
  parseCanonicalAnalyticsUtcMs,
} from "./time-zone";

type Operation<K extends CanvasTransform["kind"]> = Extract<
  CanvasTransform,
  { kind: K }
>;
const number = (value: number): CanvasNumeric => ({ kind: "float", value });
const cell = (value: string | number | boolean): DatasetValue => ({
  kind: "value",
  value,
});

/** Pure known columns for the closed raw site score. The runtime still
 * requires the original provider table and verifies actual identity cells. */
export function nativeVisitCountColumns(columns: readonly DatasetColumn[]) {
  const site = columns.find(({ id }) => id === "site");
  const views = columns.find(({ id }) => id === "views");
  if (
    columns.length !== 2 ||
    site?.type !== "string" ||
    site.role !== "dimension" ||
    site.semanticType !== "site" ||
    views?.type !== "integer" ||
    views.role !== "measure" ||
    views.unit !== "count" ||
    views.aggregation !== "views"
  )
    return undefined;
  return { site, views };
}

function verifyNativeVisitRows(
  input: DatasetTable,
  fields: NonNullable<ReturnType<typeof nativeVisitCountColumns>>,
  meter: CanvasTransformMeter,
  keyPath: readonly (string | number)[],
  measurePath: readonly (string | number)[],
  observeViews?: (views: number) => void,
): void {
  const keys = new Set<string>();
  for (const row of input.rows) {
    meter.charge(1);
    const identity = canvasValue(row, fields.site.id);
    const value = canvasValue(row, fields.views.id);
    if (
      identity.kind !== "value" ||
      typeof identity.value !== "string" ||
      !/^[A-Za-z0-9_-]{1,120}$/.test(identity.value) ||
      row.key.length !== 1 ||
      row.key[0]?.kind !== "value" ||
      row.key[0].value !== identity.value ||
      keys.has(identity.value)
    )
      return failCanvasTransform(
        "non_unique_key",
        keyPath,
        "Input requires unique comparable canonical site keys",
      );
    if (
      value.kind !== "value" ||
      typeof value.value !== "number" ||
      !Number.isSafeInteger(value.value) ||
      value.value < 0
    )
      return failCanvasTransform(
        "precision",
        measurePath,
        "Input requires exact nonnegative view counts",
      );
    keys.add(identity.value);
    observeViews?.(value.value);
  }
}

/** Run only after complete existing native site aggregation. Limits must
 * never change who was counted, create an Other row, or retain total proof. */
export function topNativeVisitRows(
  node: CanvasRuntimeTop,
  input: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  requireCompleteCanvasTable(input, meter);
  if (
    input.metadata.precision !== "exact" ||
    input.metadata.provenance !== "raw" ||
    input.metadata.factSource !== "visit" ||
    input.metadata.grain !== "site"
  )
    return failCanvasTransform(
      "unsupported_shape",
      meter.path,
      "Top requires exact raw Visit site counts",
    );
  const fields = nativeVisitCountColumns(input.columns);
  if (!fields)
    return failCanvasTransform(
      "unsupported_shape",
      meter.path,
      "Top requires native Visit views and a stable site key",
    );
  verifyNativeVisitRows(
    input,
    fields,
    meter,
    [...meter.path, "params", "tie"],
    [...meter.path, "params", "order"],
  );
  meter.reserve(input.rows.length, input.columns.length);
  const rows = sortCanvasRows(
    input.rows,
    makeCanvasRowOrder(
      input,
      [
        { fieldId: fields.views.id, direction: "desc", absent: "last" },
        { fieldId: fields.site.id, direction: "asc", absent: "last" },
      ],
      meter,
    ),
  ).slice(0, node.params.limit);
  const output = deriveCanvasTable(node.id, input, input.columns, rows);
  const omitted = input.rows.length - rows.length;
  return {
    ...output,
    metadata: {
      ...output.metadata,
      ...(omitted ? { completeness: "partial", truncated: true } : {}),
      cursor: null,
      topSelection: Object.freeze({
        kind: "top-n",
        order: node.params.order,
        tie: node.params.tie,
        limit: node.params.limit,
        upstreamRows: input.rows.length,
        returnedRows: rows.length,
        omittedRows: omitted,
      }),
    },
  };
}

/** Evaluates one closed result predicate on final raw authorized site
 * counts. It never constructs an event/Page filter or a second provider read. */
export function conditionNativeVisitRows(
  node: CanvasRuntimeConditional,
  input: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  requireCompleteCanvasTable(input, meter);
  const fields = nativeVisitCountColumns(input.columns);
  const analysis = input.metadata.analysis;
  if (
    !fields ||
    !analysis ||
    analysis.grain !== "site" ||
    input.metadata.precision !== "exact" ||
    input.metadata.provenance !== "raw" ||
    input.metadata.factSource !== "visit"
  )
    return failCanvasTransform(
      "unsupported_shape",
      meter.path,
      "Condition requires complete finalized native Visit counts by site",
    );
  const minimum = node.params.predicate.value;
  let matched = 0;
  let sum = 0n;
  verifyNativeVisitRows(
    input,
    fields,
    meter,
    [...meter.path, "inputs"],
    [...meter.path, "params", "predicate", "fieldId"],
    (views) => {
      meter.charge(1);
      if (views < minimum) return;
      matched++;
      sum += BigInt(views);
    },
  );
  if (sum > BigInt(Number.MAX_SAFE_INTEGER))
    return failCanvasTransform(
      "precision",
      [...meter.path, "params", "predicate"],
      "Selected view total exceeds the exact integer range",
    );
  meter.reserve(1, 2);
  const measured = analysis.population !== "empty-scope";
  const columns: readonly DatasetColumn[] = [
    {
      id: "countIf",
      label: "Qualifying observed site rows",
      role: "measure",
      type: "integer",
      unit: "count",
      nullable: true,
      aggregation: "countIf",
      additivity: "non-additive",
      semanticType: "observed-site-count",
    },
    {
      ...fields.views,
      id: "sumIf",
      label: "Views of qualifying observed sites",
      aggregation: "sumIf",
      additivity: "non-additive",
      nullable: true,
    },
  ];
  const output = deriveCanvasTable(
    node.id,
    input,
    columns,
    [
      {
        key: [],
        values: {
          countIf: datasetValue(measured ? matched : null),
          sumIf: datasetValue(measured && matched ? Number(sum) : null),
        },
      },
    ],
    { metadataGrain: "scalar" },
  );
  return {
    ...output,
    metadata: {
      ...output.metadata,
      completeness: measured ? "complete" : "unknown",
      conditionalSummary: Object.freeze({
        kind: "observed-site-qualification",
        phase: "after-site-aggregation",
        minimumViews: minimum,
        coverage: measured ? "measured" : "empty-scope",
      }),
    },
  };
}

/** Column identity, unit and aggregation are declarations, not a proof of an
 * additive union. Labels are presentational (the left label is retained). */
export function canvasAppendColumns(
  left: CanvasColumns,
  right: CanvasColumns,
  location: CanvasColumnPath,
  node?: CanvasRuntimeUnion,
): readonly DatasetColumn[] {
  if (
    left.columns.length !== right.columns.length ||
    left.columns.some((a, i) => {
      const b = right.columns[i];
      return (
        !b ||
        a.id !== b.id ||
        a.role !== b.role ||
        a.type !== b.type ||
        a.unit !== b.unit ||
        a.nullable !== b.nullable ||
        a.dimensionIdentity !== b.dimensionIdentity ||
        a.semanticType !== b.semanticType ||
        a.measuredField !== b.measuredField ||
        a.timeInterval !== b.timeInterval ||
        a.aggregation !== b.aggregation ||
        a.additivity !== b.additivity ||
        a.equalWeightAverageable !== b.equalWeightAverageable
      );
    })
  )
    return failCanvasTransform(
      "incompatible_keys",
      [...location.path, "inputs"],
      "Append requires the same ordered fields, types, units and statistical meaning",
    );
  const source = node && canvasAppendSourceColumn(node);
  const columns = [
    ...(source ? [source] : []),
    ...left.columns.map((column) =>
      column.role === "measure"
        ? { ...column, additivity: "non-additive" as const }
        : column,
    ),
  ];
  uniqueCanvasColumns(columns, location);
  return columns;
}

/** Labelled inputs may be different kinds of rows; the label says which. */
function compatibleAppendWindow(
  left: DatasetTable,
  right: DatasetTable,
  labelled = false,
) {
  const lw = left.metadata.window,
    rw = right.metadata.window;
  return (
    !!lw &&
    !!rw &&
    Number.isSafeInteger(lw.fromMs) &&
    Number.isSafeInteger(lw.toMs) &&
    lw.fromMs < lw.toMs &&
    lw.fromMs === rw.fromMs &&
    lw.toMs === rw.toMs &&
    !!lw.timeZone &&
    lw.timeZone === rw.timeZone &&
    (labelled ||
      (left.metadata.precision === "exact" &&
        right.metadata.precision === "exact" &&
        left.metadata.factSource === right.metadata.factSource &&
        left.metadata.grain === right.metadata.grain))
  );
}

/** Which input an appended row came from. */
export function canvasAppendSourceColumn(
  node: CanvasRuntimeUnion,
): DatasetColumn | undefined {
  const { source } = node.params;
  return (
    source && {
      id: source.as,
      label: source.as,
      role: "dimension",
      type: "string",
      unit: null,
      nullable: false,
      aggregation: null,
      additivity: "unknown",
      semanticType: null,
    }
  );
}

/** The caller checks the request-local root object before this routine. */
export function appendCanvasRows(
  node: CanvasRuntimeUnion,
  left: DatasetTable,
  right: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  requireCompleteCanvasTable(left, meter);
  requireCompleteCanvasTable(right, meter);
  if (
    left.metadata.factSource === "realtime" ||
    !compatibleAppendWindow(left, right, node.params.source !== undefined)
  )
    return failCanvasTransform(
      "incompatible_keys",
      [...meter.path, "inputs"],
      "Append requires compatible exact inputs in the same reporting window and grain",
    );
  const columns = canvasAppendColumns(left, right, meter, node);
  meter.reserve(left.rows.length + right.rows.length, columns.length);
  for (const [index, table] of [left, right].entries()) {
    const seen = new Set<string>();
    for (const row of table.rows) {
      meter.charge(Math.max(1, row.key.length));
      const key = createDatasetKey(row.key);
      if (seen.has(key))
        return failCanvasTransform(
          "non_unique_key",
          [...meter.path, "inputs", index],
          "Row keys must identify occurrences within each append input",
        );
      seen.add(key);
    }
  }
  const output = materializeCanvasAppend(node, left, right, columns);
  // Provider summaries and resource labels describe the original leaf, not
  // this ordered multiset assembled from potentially overlapping selections.
  // Both inputs are complete, so no occurrence is absent; what stays unproven is
  // a population, which appendSelection and non-additive measures already state.
  const metadata = { ...output.metadata, completeness: "complete" as const };
  delete metadata.provider;
  delete metadata.fixedResourceLabel;
  return { ...output, metadata };
}

/** The runtime has already pinned both inputs to one authorized source. */
export function appendNativeVisitRows(
  node: CanvasRuntimeUnion,
  left: DatasetTable,
  right: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  requireCompleteCanvasTable(left, meter);
  requireCompleteCanvasTable(right, meter);
  const first = nativeVisitCountColumns(left.columns);
  const second = nativeVisitCountColumns(right.columns);
  if (
    !first ||
    !second ||
    left.metadata.factSource !== "visit" ||
    !compatibleAppendWindow(left, right)
  )
    return failCanvasTransform(
      "incompatible_keys",
      [...meter.path, "inputs"],
      "Append requires matching native Visit site fields, exactness and report window",
    );
  const columns = canvasAppendColumns(left, right, meter, node);
  // Reserve the entire materialized result before allocating any row copies.
  meter.reserve(left.rows.length + right.rows.length, columns.length);
  verifyNativeVisitRows(
    left,
    first,
    meter,
    [...meter.path, "inputs", 0],
    [...meter.path, "inputs", 0],
  );
  verifyNativeVisitRows(
    right,
    second,
    meter,
    [...meter.path, "inputs", 1],
    [...meter.path, "inputs", 1],
  );
  return materializeCanvasAppend(node, left, right, columns);
}

function materializeCanvasAppend(
  node: CanvasRuntimeUnion,
  left: DatasetTable,
  right: DatasetTable,
  columns: readonly DatasetColumn[],
): DatasetTable {
  const { source } = node.params;
  const rows = [left, right].flatMap((input, side) => {
    const ordinal = datasetValue(side);
    return input.rows.map(({ key, values }) => ({
      key: [ordinal, ...key],
      values: source
        ? { ...values, [source.as]: datasetValue(source.labels[side]!) }
        : values,
    }));
  });
  const output = deriveCanvasTable(node.id, left, columns, rows, {
    additionalInputs: [right],
  });
  return {
    ...output,
    metadata: {
      ...output.metadata,
      completeness: "unknown",
      cursor: null,
      appendSelection: Object.freeze({
        kind: "append",
        order: "left-right",
        leftRows: left.rows.length,
        rightRows: right.rows.length,
        siteKeyUniqueness: "not-proven",
        population: "unproven",
      }),
    },
  };
}

type CastMode = CanvasRuntimeCast["params"]["mode"];

/** Pure column validation is shared with execution; no cells or sample table
 * are needed to decide whether this representation is compatible. */
export function canonicalCastColumn(
  source: DatasetColumn,
  as: string,
  mode: CastMode,
): DatasetColumn | undefined {
  if (!canCastCanvasColumn(source, mode)) return;
  const type =
    mode === "text-to-integer"
      ? "integer"
      : mode === "utc-to-epoch-ms"
        ? "instant"
        : "string";
  const unit =
    mode === "epoch-ms-to-utc"
      ? "iso-utc-ms"
      : mode === "utc-to-epoch-ms"
        ? "epoch-ms"
        : source.unit;
  return {
    id: as,
    label: as,
    role: source.role,
    type,
    unit,
    nullable: source.nullable,
    semanticType: source.semanticType,
    aggregation: null,
    additivity: source.role === "measure" ? "non-additive" : "unknown",
  };
}

function castCanonicalValue(
  mode: CastMode,
  value: DatasetValue,
): DatasetValue | null {
  if (value.kind !== "value") return value;
  let result: string | number | null;
  switch (mode) {
    case "integer-to-text":
      result =
        typeof value.value === "number"
          ? formatCanonicalCanvasIntegerText(value.value)
          : null;
      break;
    case "text-to-integer":
      result =
        typeof value.value === "string"
          ? parseCanonicalCanvasIntegerText(value.value)
          : null;
      break;
    case "epoch-ms-to-utc":
      result =
        typeof value.value === "number"
          ? formatCanonicalAnalyticsUtcMs(value.value)
          : null;
      break;
    case "utc-to-epoch-ms":
      result =
        typeof value.value === "string"
          ? parseCanonicalAnalyticsUtcMs(value.value)
          : null;
      break;
  }
  return result === null ? null : datasetValue(result);
}

function exactCastColumns(
  node: CanvasRuntimeCast,
  input: Pick<DatasetTable, "columns">,
  meter: Pick<CanvasTransformMeter, "path">,
): readonly DatasetColumn[] {
  const { fieldId, as, mode } = node.params;
  const source = input.columns.find(({ id }) => id === fieldId);
  if (!source)
    return failCanvasTransform(
      "unknown_field",
      [...meter.path, "params", "fieldId"],
      "Unknown cast field",
    );
  const converted = canonicalCastColumn(source, as, mode);
  if (!converted)
    return failCanvasTransform(
      "incompatible_keys",
      [...meter.path, "params", "fieldId"],
      "Field type, role or unit does not support the requested exact cast",
    );
  if (input.columns.some(({ id }) => id === as))
    return failCanvasTransform(
      "duplicate_field",
      [...meter.path, "params", "as"],
      "A cast requires a fresh output field",
    );
  return [...input.columns, converted];
}

export function castCanonicalRows(
  node: CanvasRuntimeCast,
  input: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  const { fieldId, as, mode } = node.params;
  const columns = exactCastColumns(node, input, meter);
  meter.reserve(input.rows.length, columns.length);
  return deriveCanvasTable(
    node.id,
    input,
    columns,
    input.rows.map((row, index) => {
      const value = castCanonicalValue(mode, canvasValue(row, fieldId));
      if (value === null)
        return failCanvasTransform(
          "precision",
          [...meter.path, "rows", index, "values", fieldId],
          "Cell is not in the exact cast domain",
        );
      return { key: row.key, values: { ...row.values, [as]: value } };
    }),
  );
}

type CanvasColumns = Pick<DatasetTable, "columns">;
type CanvasColumnPath = Pick<CanvasTransformMeter, "path">;

function columnPath(
  location: CanvasColumnPath,
  precise: boolean,
  suffix: readonly (number | string)[],
): CanvasColumnPath {
  return precise ? { path: [...location.path, ...suffix] } : location;
}

/** Pure column contract, shared by the static compiler and the row evaluator. */
export function projectCanvasColumns(
  node: Operation<"project">,
  input: CanvasColumns,
  location: CanvasColumnPath,
  precise = false,
): DatasetColumn[] {
  const columns = node.params.fields.map((field, index) => {
    const source = getCanvasColumn(
      input,
      field.fieldId,
      columnPath(location, precise, ["params", "fields", index, "fieldId"]),
    );
    return {
      ...source,
      id: field.as ?? field.fieldId,
      label: field.label ?? source.label,
    };
  });
  uniqueCanvasColumns(
    columns,
    columnPath(location, precise, ["params", "fields"]),
  );
  return columns;
}

export function projectCanvasRows(
  node: Operation<"project">,
  input: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  const columns = projectCanvasColumns(node, input, meter);
  meter.reserve(input.rows.length, columns.length);
  const rows = input.rows.map((row) => ({
    key: row.key,
    values: Object.fromEntries(
      node.params.fields.map((field) => [
        field.as ?? field.fieldId,
        canvasValue(row, field.fieldId),
      ]),
    ),
  }));
  const totals =
    input.totals &&
    Object.fromEntries(
      node.params.fields
        .filter((field) => Object.hasOwn(input.totals!, field.fieldId))
        .map((field) => [
          field.as ?? field.fieldId,
          input.totals![field.fieldId]!,
        ]),
    );
  return deriveCanvasTable(node.id, input, columns, rows, {
    totals,
    totalProof: preserveCanvasTotalProof(input, node.params.fields),
  });
}

function filterColumn(
  predicate: Operation<"filter">["params"]["predicates"][number],
  input: CanvasColumns,
  meter: CanvasColumnPath,
) {
  const column = getCanvasColumn(input, predicate.fieldId, meter);
  if ("value" in predicate) {
    const type = typeof predicate.value;
    const expected = ["integer", "number", "instant"].includes(column.type)
      ? "number"
      : column.type === "decimal"
        ? "string"
        : column.type;
    if (type !== expected)
      failCanvasTransform(
        "incompatible_keys",
        meter.path,
        "Filter literal does not match the field type",
      );
  }
  return column;
}

function rowMatcher(
  conditions: Operation<"filter">["params"],
  input: CanvasColumns,
  meter: CanvasTransformMeter,
): (row: DatasetRow) => boolean {
  const predicates = conditions.predicates.map((predicate) => {
    const column = filterColumn(predicate, input, meter);
    return (row: DatasetRow) => {
      meter.charge(1);
      const value = canvasValue(row, predicate.fieldId);
      if (predicate.operator === "isNull") return value.kind === "null";
      if (predicate.operator === "isMissing") return value.kind === "missing";
      if (predicate.operator === "isPresent") return value.kind === "value";
      if (value.kind !== "value" || !("value" in predicate)) return false;
      const order = compareCanvasValues(
        value,
        cell(predicate.value),
        column,
        meter,
      );
      switch (predicate.operator) {
        case "eq":
          return order === 0;
        case "ne":
          return order !== 0;
        case "gt":
          return order > 0;
        case "ge":
          return order >= 0;
        case "lt":
          return order < 0;
        case "le":
          return order <= 0;
      }
    };
  });
  return (row) =>
    conditions.mode === "all"
      ? predicates.every((test) => test(row))
      : predicates.some((test) => test(row));
}

export function filterCanvasRows(
  node: Operation<"filter">,
  input: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  const rows = input.rows.filter(rowMatcher(node.params, input, meter));
  meter.reserve(rows.length, input.columns.length);
  return deriveCanvasTable(node.id, input, input.columns, rows);
}

/** A measure whose cells no longer stand for one group of facts each: they were
 * repeated over several rows, or merged into a key. It is still worth showing
 * and comparing, but its rows do not add up or form equal-weight observations. */
function repeatedCanvasColumn(column: DatasetColumn): DatasetColumn {
  if (column.role !== "measure") return column;
  const {
    measuredField: _measuredField,
    exclusivePart: _exclusivePart,
    equalWeightAverageable,
    ...rest
  } = column;
  const repeated: DatasetColumn =
    column.additivity === "additive"
      ? { ...rest, additivity: "non-additive" }
      : rest;
  return equalWeightAverageable === false ||
    canEqualWeightAverageCanvasColumn(repeated)
    ? { ...repeated, equalWeightAverageable: false }
    : repeated;
}

/** Statistics combine only when they summarize the same rows. Columns which a
 * step sets beside those of other rows are told apart from them here, so a
 * field name shared by two reads or two pivot values proves nothing. */
function canvasColumnOfOtherRows(
  column: DatasetColumn,
  rows: string,
): DatasetColumn {
  return column.measuredField === undefined
    ? column
    : { ...column, measuredField: `${rows}/${column.measuredField}` };
}

/** Projection only; key checks and actual scalar cardinality stay at runtime. */
export function alignCanvasColumns(
  node: Operation<"align">,
  left: CanvasColumns,
  right: CanvasColumns,
  location: CanvasColumnPath,
  precise = false,
) {
  const rightFields =
    node.params.rightFields ??
    right.columns.map((col) => ({ fieldId: col.id, as: col.id }));
  const { broadcast } = node.params;
  const columns = [
    ...(broadcast === "left"
      ? left.columns.map(repeatedCanvasColumn)
      : left.columns),
    ...rightFields.map((field, index) => {
      const column = {
        ...getCanvasColumn(
          right,
          field.fieldId,
          columnPath(location, precise, [
            "params",
            "rightFields",
            index,
            "fieldId",
          ]),
        ),
        id: field.as,
      };
      return broadcast === "right"
        ? repeatedCanvasColumn(column)
        : canvasColumnOfOtherRows(column, `align:${node.id}`);
    }),
  ];
  uniqueCanvasColumns(
    columns,
    columnPath(location, precise, ["params", "rightFields"]),
  );
  return { columns, rightFields };
}

function temporalAlignmentKey(
  pair: Operation<"align">["params"]["keys"][number],
  left: CanvasColumns,
  right: CanvasColumns,
  meter: CanvasColumnPath,
) {
  const a = getCanvasColumn(left, pair.left, meter);
  const b = getCanvasColumn(right, pair.right, meter);
  if (a.type !== b.type || a.unit !== b.unit) {
    failCanvasTransform(
      "incompatible_keys",
      meter.path,
      "Key types or units differ",
    );
  }
  return a.type === "instant";
}

export function alignCanvasTables(
  node: Operation<"align">,
  left: DatasetTable,
  right: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  const p = node.params;
  const { columns, rightFields } = alignCanvasColumns(node, left, right, meter);
  const keyIds = {
    left: p.keys.map((pair) => pair.left),
    right: p.keys.map((pair) => pair.right),
  };
  for (const pair of p.keys) {
    const timeKey = temporalAlignmentKey(pair, left, right, meter);
    if (timeKey) {
      const lw = left.metadata.window;
      const rw = right.metadata.window;
      if (
        !left.metadata.grain ||
        left.metadata.grain !== right.metadata.grain ||
        !lw ||
        !rw ||
        lw.fromMs !== rw.fromMs ||
        lw.toMs !== rw.toMs ||
        lw.timeZone !== rw.timeZone
      ) {
        failCanvasTransform(
          "incompatible_keys",
          meter.path,
          "Time keys require equal reporting windows, timezone and bucket grain",
        );
      }
    }
  }
  const materialize = (
    a: DatasetRow | undefined,
    b: DatasetRow | undefined,
    key: readonly DatasetValue[],
  ): DatasetRow => ({
    key,
    values: {
      ...Object.fromEntries(
        left.columns.map((field) => [
          field.id,
          a ? canvasValue(a, field.id) : MISSING_DATASET_VALUE,
        ]),
      ),
      ...Object.fromEntries(
        rightFields.map((field) => [
          field.as,
          b ? canvasValue(b, field.fieldId) : MISSING_DATASET_VALUE,
        ]),
      ),
    },
  });
  const pairs: {
    a?: DatasetRow;
    b?: DatasetRow;
    key: readonly DatasetValue[];
  }[] = [];
  if (p.broadcast !== "none") {
    const scalar = p.broadcast === "left" ? left : right;
    const many = p.broadcast === "left" ? right : left;
    if (scalar.rows.length !== 1 || scalar.rows[0]?.key.length !== 0) {
      failCanvasTransform(
        "non_unique_key",
        meter.path,
        "Scalar broadcast requires one keyless row",
      );
    }
    const single = scalar.rows[0]!;
    for (const row of many.rows) {
      pairs.push(
        p.broadcast === "left"
          ? { a: single, b: row, key: row.key }
          : { a: row, b: single, key: row.key },
      );
    }
  } else {
    const keysFor = (row: DatasetRow, side: "left" | "right") => {
      const key = canvasKey(row, keyIds[side]);
      meter.charge(key.length);
      if (
        p.matchAbsent === "never" &&
        key.some((value) => value.kind !== "value")
      )
        return undefined;
      return createDatasetKey(key);
    };
    const buildIndex = (table: DatasetTable, side: "left" | "right") => {
      const map = new Map<string, DatasetRow>();
      for (const row of table.rows) {
        const key = keysFor(row, side);
        if (key === undefined) continue;
        if (map.has(key))
          failCanvasTransform(
            "non_unique_key",
            meter.path,
            "Alignment keys are not unique on the " + side,
          );
        map.set(key, row);
      }
      return map;
    };
    buildIndex(left, "left");
    const rightIndex = buildIndex(right, "right");
    const matched = new Set<DatasetRow>();
    for (const a of left.rows) {
      const key = keysFor(a, "left");
      const b = key === undefined ? undefined : rightIndex.get(key);
      if (b) matched.add(b);
      if (b || p.mode !== "inner") {
        pairs.push({
          a,
          b,
          key:
            key === undefined
              ? [cell("left"), ...a.key]
              : [cell("aligned"), ...canvasKey(a, keyIds.left)],
        });
      }
    }
    if (p.mode === "full") {
      for (const b of right.rows) {
        if (matched.has(b)) continue;
        pairs.push({
          b,
          key:
            keysFor(b, "right") === undefined
              ? [cell("right"), ...b.key]
              : [cell("aligned"), ...canvasKey(b, keyIds.right)],
        });
      }
    }
  }
  meter.reserve(pairs.length, columns.length);
  const totals =
    left.totals || right.totals
      ? {
          ...left.totals,
          ...Object.fromEntries(
            rightFields
              .filter(
                (field) =>
                  right.totals && Object.hasOwn(right.totals, field.fieldId),
              )
              .map((field) => [field.as, right.totals![field.fieldId]!]),
          ),
        }
      : undefined;
  return deriveCanvasTable(
    node.id,
    p.broadcast === "left" ? right : left,
    columns,
    pairs.map((pair) => materialize(pair.a, pair.b, pair.key)),
    { totals, additionalInputs: [left, right] },
  );
}

function partition(
  input: DatasetTable,
  ids: readonly string[],
  meter: CanvasTransformMeter,
): Map<string, { key: DatasetValue[]; rows: DatasetRow[] }> {
  for (const id of ids) getCanvasColumn(input, id, meter);
  const groups = new Map<string, { key: DatasetValue[]; rows: DatasetRow[] }>();
  for (const row of input.rows) {
    meter.charge(Math.max(1, ids.length));
    const key = canvasKey(row, ids);
    const stable = createDatasetKey(key);
    let group = groups.get(stable);
    if (!group) groups.set(stable, (group = { key, rows: [] }));
    group.rows.push(row);
  }
  return groups;
}
export const partitionCanvasRows = partition;

function groupColumns(
  node: Operation<"group">,
  input: CanvasColumns,
  meter: CanvasColumnPath,
) {
  const p = node.params;
  // Two summaries of one field, a conditional one and one weighted by a second
  // field go by the name their author gave them, not by an inherited label.
  const inherited = (measure: (typeof p.measures)[number]) =>
    measure.fieldId ?? "";
  const ambiguous = (measure: (typeof p.measures)[number]) =>
    measure.where !== undefined ||
    groupCompanionFields(measure.operator).length > 0 ||
    p.measures.filter((other) => inherited(other) === inherited(measure))
      .length > 1;
  const measures = p.measures.map((measure) => {
    const source = measure.fieldId
      ? getCanvasColumn(input, measure.fieldId, meter)
      : undefined;
    const counted = ["countRows", "countPresent", "countDistinct"].includes(
      measure.operator,
    );
    if (!counted && source) assertCanvasNumericColumn(source, meter);
    if (measure.operator === "sum" && source?.additivity !== "additive") {
      failCanvasTransform(
        "unsupported_shape",
        meter.path,
        "Only explicitly additive results may be summed",
      );
    }
    if (
      measure.operator === "avg" &&
      (!source || !canEqualWeightAverageCanvasColumn(source))
    ) {
      failCanvasTransform(
        "unsupported_shape",
        meter.path,
        "Unweighted averages require an additive metric or per-row count; use weightedAvg or ratioOfSums for non-additive ratios and averages",
      );
    }
    for (const name of ["weightFieldId", "denominatorFieldId"] as const) {
      const id = measure[name];
      if (id === undefined) continue;
      const column = getCanvasColumn(input, id, meter);
      assertCanvasNumericColumn(column, meter);
      if (column.additivity !== "additive")
        failCanvasTransform(
          "unsupported_shape",
          meter.path,
          name === "weightFieldId"
            ? "Weights must be explicitly additive results"
            : "Both sides of a combined ratio must be explicitly additive",
        );
    }
    if (measure.operator === "ratioOfSums" && source?.additivity !== "additive")
      failCanvasTransform(
        "unsupported_shape",
        meter.path,
        "Both sides of a combined ratio must be explicitly additive",
      );
    if (measure.operator === "pooledVariance")
      assertPooledVarianceParts(measure, source!, input, meter);
    for (const predicate of measure.where?.predicates ?? [])
      filterColumn(predicate, input, meter);
    const column: DatasetColumn = {
      id: measure.as,
      label: ambiguous(measure) ? measure.as : (source?.label ?? "Rows"),
      role: "measure",
      type: counted
        ? "integer"
        : source?.type === "integer" || measure.operator === "pooledVariance"
          ? "number"
          : (source?.type ?? "number"),
      unit: counted
        ? "count"
        : measure.operator === "ratioOfSums"
          ? ratioUnit(
              source!,
              getCanvasColumn(input, measure.denominatorFieldId!, meter),
            )
          : (source?.unit ?? null),
      nullable: !counted,
      aggregation: "result:" + measure.operator,
      additivity: ["sum", "countRows", "countPresent"].includes(
        measure.operator,
      )
        ? "additive"
        : "non-additive",
      semanticType: counted ? "result-count" : (source?.semanticType ?? null),
    };
    return { measure, column };
  });
  const time = coarserTimeColumn(node, input, meter);
  const columns = [
    ...p.keys.map((key) =>
      time?.id === key
        ? time
        : repeatedCanvasColumn(getCanvasColumn(input, key, meter)),
    ),
    ...measures.map((m) => m.column),
  ];
  uniqueCanvasColumns(columns, meter);
  return { columns, measures };
}

type GroupMeasure = Operation<"group">["params"]["measures"][number];

/** A total time over a count of times is a time; two alike units cancel. */
function ratioUnit(numerator: DatasetColumn, denominator: DatasetColumn) {
  if (numerator.unit === denominator.unit) return "ratio";
  return denominator.unit === null || denominator.unit === "count"
    ? numerator.unit
    : null;
}

const POOLED_STATISTICS: readonly (string | null)[] = [
  "variance_population",
  "variance_sample",
  "stddev_population",
  "stddev_sample",
];

/** Spread, mean and count must describe the same values of the same rows. */
function assertPooledVarianceParts(
  measure: GroupMeasure,
  spread: DatasetColumn,
  input: CanvasColumns,
  meter: CanvasColumnPath,
) {
  const mean = getCanvasColumn(input, measure.meanFieldId!, meter);
  const count = getCanvasColumn(input, measure.weightFieldId!, meter);
  if (
    !POOLED_STATISTICS.includes(spread.aggregation) ||
    mean.aggregation !== "avg" ||
    count.aggregation !== "count_present" ||
    spread.measuredField === undefined ||
    mean.measuredField !== spread.measuredField ||
    count.measuredField !== spread.measuredField
  )
    failCanvasTransform(
      "unsupported_shape",
      meter.path,
      "A pooled spread needs the variance or standard deviation, the average and the count of known values of one field, all from one query",
    );
}

/** Combine group spreads from (count, mean, spread), in binary64 as the
 * database computes them. */
function pooledSpread(
  rows: readonly DatasetRow[],
  measure: GroupMeasure,
  statistic: string,
  meter: CanvasTransformMeter,
): DatasetValue {
  const read = (row: DatasetRow, id: string) => {
    const value = numericCanvasValue(canvasValue(row, id), meter);
    return value && Number(canvasNumericValue(value));
  };
  const deviation = statistic.startsWith("stddev");
  const correction = statistic.endsWith("_sample") ? 1 : 0;
  let count = 0;
  let mean = 0;
  let squares = 0;
  for (const row of rows) {
    meter.charge(1);
    const n = read(row, measure.weightFieldId!);
    if (!n) continue;
    const average = read(row, measure.meanFieldId!);
    const spread = read(row, measure.fieldId!);
    // One value has no sample spread, yet it contributes to the pooled one.
    if (average === null || (spread === null && n > 1))
      return NULL_DATASET_VALUE;
    const variance = deviation ? (spread ?? 0) ** 2 : (spread ?? 0);
    const total = count + n;
    const shift = average - mean;
    squares += variance * (n - correction) + shift ** 2 * ((count * n) / total);
    mean += (shift * n) / total;
    count = total;
  }
  if (count <= correction) return NULL_DATASET_VALUE;
  const variance = squares / (count - correction);
  const result = deviation ? Math.sqrt(variance) : variance;
  return Number.isFinite(result)
    ? cell(result)
    : failCanvasTransform(
        "precision",
        meter.path,
        "The pooled spread is outside the numeric range",
      );
}

/** sum(numerator) / sum(denominator) over rows that carry both cells. */
function ratioOfSums(
  rows: readonly DatasetRow[],
  numeratorId: string,
  denominatorId: string,
  meter: CanvasTransformMeter,
): DatasetValue {
  let above: CanvasNumeric | undefined;
  let below: CanvasNumeric | undefined;
  for (const row of rows) {
    meter.charge(1);
    const n = numericCanvasValue(canvasValue(row, numeratorId), meter);
    const d = numericCanvasValue(canvasValue(row, denominatorId), meter);
    if (!d) return NULL_DATASET_VALUE;
    if (!n) {
      // A sum over no known values is null and its count is zero. Any other
      // absent part would silently change the ratio.
      const zero = compareCanvasNumeric(d, number(0));
      if (zero.ok && zero.value === 0) continue;
      return NULL_DATASET_VALUE;
    }
    above = above ? applyCanvasNumeric("+", above, n, meter)! : n;
    below = below ? applyCanvasNumeric("+", below, d, meter)! : d;
  }
  if (!above || !below) return NULL_DATASET_VALUE;
  const zero = compareCanvasNumeric(below, number(0));
  if (zero.ok && zero.value === 0) return NULL_DATASET_VALUE;
  // Exact sums rarely have a finite decimal quotient; round only the quotient.
  const quotient =
    Number(canvasNumericValue(above)) / Number(canvasNumericValue(below));
  return Number.isFinite(quotient) ? cell(quotient) : NULL_DATASET_VALUE;
}

/** sum(value * weight) / sum(weight) over rows that carry both cells. */
function weightedMean(
  rows: readonly DatasetRow[],
  fieldId: string,
  weightFieldId: string,
  meter: CanvasTransformMeter,
): DatasetValue {
  let total: CanvasNumeric | undefined;
  let weights: CanvasNumeric | undefined;
  for (const row of rows) {
    meter.charge(1);
    const value = numericCanvasValue(canvasValue(row, fieldId), meter);
    const weight = numericCanvasValue(canvasValue(row, weightFieldId), meter);
    if (!value || !weight) continue;
    const sign = compareCanvasNumeric(weight, number(0));
    if (!sign.ok || sign.value < 0)
      return failCanvasTransform(
        sign.ok ? "unsupported_shape" : "precision",
        meter.path,
        "Weights must be zero or greater",
      );
    // A zero weight contributes to neither sum.
    if (sign.value === 0) continue;
    const product = applyCanvasNumeric("*", value, weight, meter)!;
    total = total ? applyCanvasNumeric("+", total, product, meter)! : product;
    weights = weights
      ? applyCanvasNumeric("+", weights, weight, meter)!
      : weight;
  }
  if (!total || !weights) return NULL_DATASET_VALUE;
  const mean = applyCanvasNumeric("/", total, weights, meter);
  return mean ? numericCanvasResult(mean) : NULL_DATASET_VALUE;
}

export function groupCanvasRows(
  node: Operation<"group">,
  input: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  requireCompleteCanvasTable(input, meter);
  const p = node.params;
  const groups = partition(
    coarsenCanvasTime(node, input, meter),
    p.keys,
    meter,
  );
  if (!p.keys.length && !groups.size)
    groups.set(createDatasetKey([]), { key: [], rows: [] });
  const { columns, measures } = groupColumns(node, input, meter);
  const spreads = p.measures.map((measure) =>
    measure.operator === "pooledVariance"
      ? getCanvasColumn(input, measure.fieldId!, meter).aggregation!
      : "",
  );
  const matchers = measures.map(({ measure }) =>
    measure.where ? rowMatcher(measure.where, input, meter) : undefined,
  );
  meter.reserve(groups.size, columns.length);
  const rows: DatasetRow[] = [];
  for (const group of groups.values()) {
    const calculated = measures.map(({ measure }, index) => {
      // Conditions narrow this summary only; the group and its other summaries
      // stay, so a group without a match counts zero and has no sum or average.
      const matcher = matchers[index];
      const members = matcher ? group.rows.filter(matcher) : group.rows;
      if (measure.operator === "countRows") return cell(members.length);
      if (measure.operator === "weightedAvg")
        return weightedMean(
          members,
          measure.fieldId!,
          measure.weightFieldId!,
          meter,
        );
      if (measure.operator === "ratioOfSums")
        return ratioOfSums(
          members,
          measure.fieldId!,
          measure.denominatorFieldId!,
          meter,
        );
      if (measure.operator === "pooledVariance")
        return pooledSpread(members, measure, spreads[index]!, meter);
      const values = members
        .map((row) => canvasValue(row, measure.fieldId!))
        .filter((value) => value.kind === "value");
      meter.charge(members.length);
      if (measure.operator === "countPresent") return cell(values.length);
      if (measure.operator === "countDistinct")
        return cell(
          new Set(values.map((value) => createDatasetKey([value]))).size,
        );
      const numeric = values.map((value) => numericCanvasValue(value, meter)!);
      if (!numeric.length) return NULL_DATASET_VALUE;
      let result = numeric[0]!;
      for (const next of numeric.slice(1)) {
        meter.charge(1);
        if (measure.operator === "min" || measure.operator === "max") {
          const compared = compareCanvasNumeric(next, result);
          if (!compared.ok)
            return failCanvasTransform(
              "precision",
              meter.path,
              "Group ordering cannot preserve precision",
            );
          if (
            measure.operator === "min" ? compared.value < 0 : compared.value > 0
          )
            result = next;
        } else result = applyCanvasNumeric("+", result, next, meter)!;
      }
      if (measure.operator === "avg") {
        const divided = applyCanvasNumeric(
          "/",
          result,
          number(numeric.length),
          meter,
        );
        return divided ? numericCanvasResult(divided) : NULL_DATASET_VALUE;
      }
      return numericCanvasResult(result);
    });
    rows.push({
      key: group.key,
      values: Object.fromEntries([
        ...p.keys.map((id, index) => [id, group.key[index]!] as const),
        ...p.measures.map(
          (measure, index) => [measure.as, calculated[index]!] as const,
        ),
      ]),
    });
  }
  return deriveCanvasTable(
    node.id,
    input,
    columns,
    rows,
    p.time && { metadataGrain: p.time.interval },
  );
}

function hashKey(key: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const ch of key)
    hash = BigInt.asUintN(
      64,
      (hash ^ BigInt(ch.codePointAt(0)!)) * 0x100000001b3n,
    );
  return hash.toString(16).padStart(16, "0");
}

/** Static demand defers only IDs that could be generated by pivot; actual
 * existence is checked against the read's columns, not guessed from a hash. */
export function isCanvasPivotGeneratedFieldId(id: string): boolean {
  return /^p-[0-9a-f]{16}$/.test(id);
}

function pivotInputColumns(
  node: Operation<"pivot">,
  input: CanvasColumns,
  meter: CanvasColumnPath,
) {
  const p = node.params;
  const columnKey = getCanvasColumn(input, p.columnField, meter);
  const rowColumns = p.rowFields.map((field) =>
    repeatedCanvasColumn(getCanvasColumn(input, field, meter)),
  );
  const measures = p.measures.map((field) =>
    getCanvasColumn(input, field, meter),
  );
  return { columnKey, measures, rowColumns };
}

export function pivotCanvasRows(
  node: Operation<"pivot">,
  input: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  requireCompleteCanvasTable(input, meter);
  const p = node.params;
  const { columnKey, measures, rowColumns } = pivotInputColumns(
    node,
    input,
    meter,
  );
  const groups = partition(input, p.rowFields, meter);
  const distinct = new Map<string, DatasetValue>();
  for (const row of input.rows) {
    const key = canvasValue(row, columnKey.id);
    distinct.set(createDatasetKey([key]), key);
  }
  meter.reserve(
    groups.size,
    p.rowFields.length + distinct.size * measures.length,
  );
  const variants = [...distinct]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([key, value]) =>
      measures.map((measure) => ({
        key,
        measure,
        column: {
          ...canvasColumnOfOtherRows(measure, `pivot:${hashKey(key)}`),
          exclusivePart: {
            whole: JSON.stringify([node.id, measure.id]),
            part: hashKey(key),
          },
          id: "p-" + hashKey(JSON.stringify([key, measure.id])),
          label:
            measure.label +
            " / " +
            (value.kind === "value" ? String(value.value) : value.kind),
        },
      })),
    );
  const columns = [...rowColumns, ...variants.map((v) => v.column)];
  uniqueCanvasColumns(columns, meter);
  const rows = [...groups.values()].map((group) => {
    const byKey = new Map<string, DatasetRow>();
    for (const row of group.rows) {
      meter.charge(1);
      const key = createDatasetKey([canvasValue(row, columnKey.id)]);
      if (byKey.has(key))
        failCanvasTransform(
          "non_unique_key",
          meter.path,
          "Duplicate pivot cell; group results explicitly first",
        );
      byKey.set(key, row);
    }
    return {
      key: group.key,
      values: Object.fromEntries([
        ...p.rowFields.map((id, index) => [id, group.key[index]!] as const),
        ...variants.map(({ key, measure, column }) => {
          const source = byKey.get(key);
          return [
            column.id,
            source ? canvasValue(source, measure.id) : MISSING_DATASET_VALUE,
          ] as const;
        }),
      ]),
    };
  });
  return deriveCanvasTable(node.id, input, columns, rows);
}

/** Whether the columns are different parts of one pivoted measure. Anything
 * else may overlap: one measure under two names, or a whole beside its part. */
function areExclusiveParts(columns: readonly DatasetColumn[]): boolean {
  const whole = columns[0]?.exclusivePart?.whole;
  return (
    whole !== undefined &&
    columns.every((column) => column.exclusivePart?.whole === whole) &&
    new Set(columns.map((column) => column.exclusivePart!.part)).size ===
      columns.length
  );
}

function unpivotColumns(
  node: Operation<"unpivot">,
  input: CanvasColumns,
  meter: CanvasColumnPath,
) {
  const p = node.params;
  const source = p.fields.map((id) => getCanvasColumn(input, id, meter));
  const sample = source[0]!;
  if (
    source.some(
      (c) =>
        c.type !== sample.type ||
        c.unit !== sample.unit ||
        c.aggregation !== sample.aggregation ||
        c.semanticType !== sample.semanticType ||
        c.additivity !== sample.additivity,
    )
  ) {
    failCanvasTransform(
      "incompatible_keys",
      meter.path,
      "Unpivot measures must share type, unit and aggregation semantics",
    );
  }
  // Several fields of one row become several rows, so its keys repeat. The
  // values add up only when the fields are known not to overlap.
  const spread = (column: DatasetColumn) =>
    source.length > 1 ? repeatedCanvasColumn(column) : column;
  const exclusive = areExclusiveParts(source);
  const deniedEqualWeightAverage = source.some(
    (c) => c.equalWeightAverageable === false,
  );
  const allExplicitlyAverageable = source.every(
    (c) => c.equalWeightAverageable === true,
  );
  const valueBase = spread(sample);
  const { equalWeightAverageable: _valueEqualWeightAverageable, ...valueRest } =
    valueBase;
  const valueColumn: DatasetColumn = {
    ...(exclusive ? valueRest : valueBase),
    id: p.valueField,
    ...(exclusive ? { additivity: sample.additivity } : {}),
    ...(deniedEqualWeightAverage
      ? { equalWeightAverageable: false as const }
      : exclusive && allExplicitlyAverageable
        ? { equalWeightAverageable: true as const }
        : {}),
  };
  const columns: DatasetColumn[] = [
    ...p.keyFields.map((id) => spread(getCanvasColumn(input, id, meter))),
    {
      id: p.nameField,
      label: "Field",
      role: "dimension",
      type: "string",
      unit: null,
      nullable: false,
      aggregation: null,
      additivity: "unknown",
      semanticType: "field-identity",
    },
    valueColumn,
  ];
  uniqueCanvasColumns(columns, meter);
  return { columns, source };
}

export function unpivotCanvasRows(
  node: Operation<"unpivot">,
  input: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  const p = node.params;
  const { columns, source } = unpivotColumns(node, input, meter);
  meter.reserve(input.rows.length * source.length, columns.length);
  const seen = new Set<string>();
  const rows = input.rows.flatMap((row) =>
    source.map((field) => {
      const key = [...canvasKey(row, p.keyFields), cell(field.id)];
      const encoded = createDatasetKey(key);
      if (seen.has(encoded))
        failCanvasTransform(
          "non_unique_key",
          meter.path,
          "Unpivot output keys must be unique",
        );
      seen.add(encoded);
      return {
        key,
        values: Object.fromEntries([
          ...p.keyFields.map((id) => [id, canvasValue(row, id)] as const),
          [p.nameField, cell(field.id)],
          [p.valueField, canvasValue(row, field.id)],
        ]),
      };
    }),
  );
  return deriveCanvasTable(node.id, input, columns, rows);
}

type SeriesParams = Operation<"seriesSplit">["params"];

export function checkCanvasSeriesWeight(
  weight: DatasetColumn,
  hasRanking: boolean,
  other: SeriesParams["other"],
  meter: CanvasColumnPath,
) {
  assertCanvasNumericColumn(weight, meter);
  if (weight.additivity !== "additive" && (!hasRanking || other === "verified"))
    failCanvasTransform(
      "unsupported_shape",
      meter.path,
      "Rank series from additive input or an independent whole-window query",
    );
}

/** Test every known side independently: a data-generated Pivot column may
 * leave the pairing unresolved without changing a known key or weight. */
export function checkCanvasSeriesRanking(
  series: DatasetColumn | undefined,
  weight: DatasetColumn | undefined,
  rankKey: DatasetColumn | undefined,
  rankWeight: DatasetColumn | undefined,
  meter: CanvasColumnPath,
  precise = false,
) {
  if (rankWeight)
    assertCanvasNumericColumn(
      rankWeight,
      columnPath(meter, precise, ["params", "ranking", "weightField"]),
    );
  if (
    (series && !series.dimensionIdentity) ||
    (rankKey && !rankKey.dimensionIdentity) ||
    (series &&
      rankKey &&
      (rankKey.type !== series.type ||
        rankKey.dimensionIdentity !== series.dimensionIdentity)) ||
    (weight && rankWeight && rankWeight.unit !== weight.unit)
  )
    failCanvasTransform(
      "incompatible_keys",
      meter.path,
      "Ranking needs matching whole-window time, fact source, key and unit",
    );
}

export function checkCanvasOtherSeriesKey(
  series: DatasetColumn,
  location: CanvasColumnPath,
) {
  if (!series.dimensionIdentity)
    failCanvasTransform(
      "incomplete_data",
      location.path,
      "Other requires a proven dimension partition and independent matching total",
    );
}

function seriesColumns(
  node: Operation<"seriesSplit">,
  input: CanvasColumns,
  ranking: CanvasColumns | undefined,
  meter: CanvasColumnPath,
) {
  const p = node.params;
  const series = getCanvasColumn(input, p.seriesField, meter);
  const weight = getCanvasColumn(input, p.weightField, meter);
  checkCanvasSeriesWeight(weight, !!ranking, p.other, meter);
  const keys = [...p.periodKeys, series.id];
  return { keys, series, weight };
}

function seriesRankColumns(
  spec: NonNullable<Operation<"seriesSplit">["params"]["ranking"]>,
  ranking: CanvasColumns,
  series: DatasetColumn,
  weight: DatasetColumn,
  meter: CanvasColumnPath,
) {
  const rankKey = getCanvasColumn(ranking, spec.seriesField, meter);
  const rankWeight = getCanvasColumn(ranking, spec.weightField, meter);
  checkCanvasSeriesRanking(series, weight, rankKey, rankWeight, meter);
  return { rankKey, rankWeight };
}

function seriesOtherColumns(
  input: CanvasColumns,
  keys: string[],
  weight: DatasetColumn,
  meter: CanvasColumnPath,
) {
  const marker = "canvas-other";
  const columns: DatasetColumn[] = [
    ...keys.map((key) => getCanvasColumn(input, key, meter)),
    weight,
    {
      id: marker,
      label: "Other",
      role: "dimension",
      type: "boolean",
      unit: null,
      nullable: false,
      aggregation: null,
      additivity: "unknown",
      semanticType: "display-derived",
    },
  ];
  uniqueCanvasColumns(columns, meter);
  return { marker, columns };
}

export function splitCanvasSeries(
  node: Operation<"seriesSplit">,
  input: DatasetTable,
  meter: CanvasTransformMeter,
  ranking?: DatasetTable,
): DatasetTable {
  requireCompleteCanvasTable(input, meter);
  const p = node.params;
  const { keys, series, weight } = seriesColumns(node, input, ranking, meter);
  const groups = partition(input, keys, meter);
  if ([...groups.values()].some((g) => g.rows.length !== 1))
    failCanvasTransform(
      "non_unique_key",
      meter.path,
      "Series keys must be unique within a period",
    );
  const weights = new Map<string, CanvasNumeric>();
  let total: CanvasNumeric = number(0);
  for (const row of input.rows) {
    const weightValue = numericCanvasValue(canvasValue(row, weight.id), meter);
    if (!weightValue) {
      if (p.other === "verified")
        failCanvasTransform(
          "incomplete_data",
          meter.path,
          "Other requires nonmissing weights",
        );
      continue;
    }
    const sign = compareCanvasNumeric(weightValue, number(0));
    if (p.other === "verified" && (!sign.ok || sign.value < 0))
      failCanvasTransform(
        "unsupported_shape",
        meter.path,
        "Other requires nonnegative groups",
      );
    const key = createDatasetKey([canvasValue(row, series.id)]);
    const prior = weights.get(key) ?? number(0);
    if (!ranking)
      weights.set(key, applyCanvasNumeric("+", prior, weightValue, meter)!);
    if (p.other === "verified")
      total = applyCanvasNumeric("+", total, weightValue, meter)!;
  }
  if (ranking && p.ranking) {
    requireCompleteCanvasTable(ranking, meter);
    const rw = ranking.metadata.window;
    const iw = input.metadata.window;
    const { rankKey, rankWeight } = seriesRankColumns(
      p.ranking,
      ranking,
      series,
      weight,
      meter,
    );
    if (
      !rw ||
      !iw ||
      rw.fromMs !== iw.fromMs ||
      rw.toMs !== iw.toMs ||
      rw.timeZone !== iw.timeZone ||
      ranking.metadata.factSource !== input.metadata.factSource ||
      ranking.metadata.precision !== "exact"
    ) {
      failCanvasTransform(
        "incompatible_keys",
        meter.path,
        "Ranking needs matching whole-window time, fact source, key and unit",
      );
    }
    const ranked = new Set<string>();
    for (const row of ranking.rows) {
      meter.charge(1);
      const key = createDatasetKey([canvasValue(row, rankKey.id)]);
      if (ranked.has(key))
        failCanvasTransform(
          "non_unique_key",
          meter.path,
          "Ranking requires one row per series",
        );
      ranked.add(key);
      const value = numericCanvasValue(canvasValue(row, rankWeight.id), meter);
      if (value) weights.set(key, value);
    }
    if (
      input.rows.some(
        (row) => !ranked.has(createDatasetKey([canvasValue(row, series.id)])),
      )
    ) {
      failCanvasTransform(
        "incomplete_data",
        meter.path,
        "Ranking must cover all visible series",
      );
    }
  }
  const selected = new Set(
    [...weights]
      .sort(([ka, a], [kb, b]) => {
        meter.charge(1);
        const compare = compareCanvasNumeric(b, a);
        if (!compare.ok)
          return failCanvasTransform(
            "precision",
            meter.path,
            "Cannot compare series without losing precision",
          );
        return compare.value || (ka < kb ? -1 : ka > kb ? 1 : 0);
      })
      .slice(0, p.limit)
      .map(([key]) => key),
  );
  const include = (row: DatasetRow) =>
    selected.has(createDatasetKey([canvasValue(row, series.id)]));
  const rows = input.rows.filter(include);
  if (p.other === "off") {
    meter.reserve(rows.length, input.columns.length);
    return deriveCanvasTable(node.id, input, input.columns, rows, {
      totals: input.totals,
    });
  }
  const verified = input.totals?.[weight.id];
  const full = verified && numericCanvasValue(verified, meter);
  const relation = full && compareCanvasNumeric(full, total);
  checkCanvasOtherSeriesKey(series, meter);
  // A complete table without rows has nothing left over to prove.
  if (
    input.rows.length &&
    (input.metadata.precision !== "exact" ||
      !input.metadata.totalBasis ||
      input.metadata.totalBasis === "scalar" ||
      !input.metadata.additivePartitionFields?.includes(weight.id) ||
      !relation ||
      !relation.ok ||
      relation.value !== 0)
  ) {
    failCanvasTransform(
      "incomplete_data",
      meter.path,
      "Other requires a proven dimension partition and independent matching total",
    );
  }
  const { marker, columns } = seriesOtherColumns(input, keys, weight, meter);
  const others = partition(
    { ...input, rows: input.rows.filter((r) => !include(r)) },
    p.periodKeys,
    meter,
  );
  meter.reserve(rows.length + others.size, columns.length);
  const picked = rows.map((row) => ({
    key: [cell(false), ...canvasKey(row, keys)],
    values: Object.fromEntries(
      [...keys, weight.id]
        .map((id) => [id, canvasValue(row, id)])
        .concat([[marker, cell(false)]]),
    ),
  }));
  const remainder = [...others.values()].map((group) => {
    let weightSum: CanvasNumeric = number(0);
    for (const row of group.rows)
      weightSum = applyCanvasNumeric(
        "+",
        weightSum,
        numericCanvasValue(canvasValue(row, weight.id), meter)!,
        meter,
      )!;
    return {
      key: [cell(true), ...group.key],
      values: Object.fromEntries([
        ...p.periodKeys.map((id, index) => [id, group.key[index]!] as const),
        [series.id, MISSING_DATASET_VALUE],
        [weight.id, numericCanvasResult(weightSum)],
        [marker, cell(true)],
      ]),
    };
  });
  return deriveCanvasTable(node.id, input, columns, [...picked, ...remainder], {
    // Verified Other still partitions the same exhaustive nonnegative weight.
    ...(verified && {
      totals: { [weight.id]: verified },
      totalProof: preserveCanvasTotalProof(input, [{ fieldId: weight.id }]),
    }),
  });
}

/** Public table operators: prove column semantics from declarations alone.
 * A pivot exposes only its row keys here. Data-dependent cardinality, windows,
 * complete partitions, and generated categories remain runtime obligations. */
export function inferCanvasTableColumns(
  node: Operation<
    | "cast"
    | "align"
    | "project"
    | "sort"
    | "filter"
    | "group"
    | "seriesSplit"
    | "pivot"
    | "unpivot"
  >,
  inputs: readonly (CanvasColumns & { readonly grain?: string })[],
  location: CanvasColumnPath,
): readonly DatasetColumn[] {
  const [input, next] = inputs;
  if (
    !input ||
    ((node.kind === "align" ||
      (node.kind === "seriesSplit" && node.params.ranking)) &&
      !next)
  ) {
    return failCanvasTransform(
      "unknown_dataset",
      location.path,
      "Missing input table",
    );
  }
  let columns: readonly DatasetColumn[];
  switch (node.kind) {
    case "cast":
      columns = exactCastColumns(node, input, location);
      break;
    case "project":
      columns = projectCanvasColumns(node, input, location);
      break;
    case "sort":
      for (const field of node.params.order)
        getCanvasColumn(input, field.fieldId, location);
      columns = input.columns;
      break;
    case "filter":
      for (const predicate of node.params.predicates)
        filterColumn(predicate, input, location);
      columns = input.columns;
      break;
    case "group":
      columns = groupColumns(node, input, location).columns;
      break;
    case "pivot":
      columns = pivotInputColumns(node, input, location).rowColumns;
      break;
    case "unpivot":
      columns = unpivotColumns(node, input, location).columns;
      break;
    case "align": {
      const right = next!;
      columns = alignCanvasColumns(node, input, right, location).columns;
      for (const pair of node.params.keys) {
        if (
          temporalAlignmentKey(pair, input, right, location) &&
          input.grain &&
          right.grain &&
          input.grain !== right.grain
        ) {
          failCanvasTransform(
            "incompatible_keys",
            location.path,
            "Time keys require equal reporting windows, timezone and bucket grain",
          );
        }
      }
      break;
    }
    case "seriesSplit": {
      const { keys, series, weight } = seriesColumns(
        node,
        input,
        next,
        location,
      );
      for (const key of node.params.periodKeys)
        getCanvasColumn(input, key, location);
      if (next && node.params.ranking)
        seriesRankColumns(node.params.ranking, next, series, weight, location);
      if (node.params.other === "verified")
        checkCanvasOtherSeriesKey(series, location);
      columns =
        node.params.other === "off"
          ? input.columns
          : seriesOtherColumns(input, keys, weight, location).columns;
      break;
    }
  }
  return columns;
}
