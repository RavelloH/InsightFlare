import { CANVAS_TRANSFORM_LIMITS } from "./canvas-transforms-schema";
import {
  arithmeticCanvasNumeric,
  type CanvasNumeric,
  canvasNumericValue,
  compareCanvasNumeric,
  parseCanvasNumeric,
} from "./canvas-units";
import {
  createDatasetKey,
  type DatasetColumn,
  type DatasetMetadata,
  type DatasetRow,
  type DatasetTable,
  type DatasetTimeInterval,
  type DatasetValue,
  describeFinalizedPrivateVisitViews,
  MISSING_DATASET_VALUE,
  type TypedDataset,
} from "./dataset";

export type CanvasTransformIssueCode =
  | "invalid_transform"
  | "unknown_dataset"
  | "unknown_field"
  | "duplicate_field"
  | "unsupported_shape"
  | "incompatible_keys"
  | "non_unique_key"
  | "incomplete_data"
  | "invalid_formula"
  | "precision"
  | "budget"
  | "aborted";
export interface CanvasTransformIssue {
  readonly code: CanvasTransformIssueCode;
  readonly path: readonly (string | number)[];
  readonly message: string;
}
export class CanvasTransformFailure extends Error {
  constructor(readonly issue: CanvasTransformIssue) {
    super(issue.message);
  }
}
export function failCanvasTransform(
  code: CanvasTransformIssueCode,
  path: readonly (string | number)[],
  message: string,
): never {
  throw new CanvasTransformFailure({ code, path, message });
}

export interface CanvasTransformMeter {
  readonly path: readonly (string | number)[];
  charge(work: number): void;
  reserve(rowCount: number, columnCount: number): void;
}

export function makeCanvasTransformMeter(
  signal?: AbortSignal,
): (index: number) => CanvasTransformMeter {
  let work = 0;
  return (index: number) => {
    const path = ["transforms", index] as const;
    const charge = (amount: number) => {
      if (signal?.aborted)
        failCanvasTransform("aborted", path, "Transform cancelled");
      work += amount;
      if (!Number.isSafeInteger(work) || work > CANVAS_TRANSFORM_LIMITS.work) {
        failCanvasTransform("budget", path, "Transform work limit exceeded");
      }
    };
    return {
      path,
      charge,
      reserve(rows, columns) {
        if (
          rows > CANVAS_TRANSFORM_LIMITS.rows ||
          columns > CANVAS_TRANSFORM_LIMITS.columns ||
          rows * columns > CANVAS_TRANSFORM_LIMITS.cells
        ) {
          failCanvasTransform(
            "budget",
            path,
            "Materialized table exceeds row, column or cell limit",
          );
        }
        charge(rows * Math.max(1, columns));
      },
    };
  };
}

export function canvasTable(
  input: TypedDataset,
  meter: CanvasTransformMeter,
): DatasetTable {
  if (input.kind !== "table")
    return failCanvasTransform(
      "unsupported_shape",
      meter.path,
      "Use an explicit business-data adapter first",
    );
  return input;
}

export function getCanvasColumn(
  table: Pick<DatasetTable, "columns">,
  id: string,
  meter: Pick<CanvasTransformMeter, "path">,
): DatasetColumn {
  return (
    table.columns.find((c) => c.id === id) ??
    failCanvasTransform("unknown_field", meter.path, "Unknown field " + id)
  );
}

export function assertCanvasNumericColumn(
  column: DatasetColumn,
  meter: Pick<CanvasTransformMeter, "path">,
): void {
  if (
    column.type !== "number" &&
    column.type !== "integer" &&
    column.type !== "decimal"
  ) {
    failCanvasTransform(
      "unsupported_shape",
      meter.path,
      "Expected numeric field " + column.id,
    );
  }
}

export function uniqueCanvasColumns(
  columns: readonly DatasetColumn[],
  meter: Pick<CanvasTransformMeter, "path">,
): void {
  if (new Set(columns.map((c) => c.id)).size !== columns.length) {
    failCanvasTransform(
      "duplicate_field",
      meter.path,
      "Duplicate output field ID",
    );
  }
}
export function canvasValue(row: DatasetRow, id: string): DatasetValue {
  return Object.hasOwn(row.values, id)
    ? (row.values[id] ?? MISSING_DATASET_VALUE)
    : MISSING_DATASET_VALUE;
}
export function canvasKey(
  row: DatasetRow,
  ids: readonly string[],
): DatasetValue[] {
  return ids.map((id) => canvasValue(row, id));
}
export function isCompleteCanvasTable(table: DatasetTable) {
  return (
    table.metadata.completeness === "complete" &&
    !table.metadata.truncated &&
    !table.metadata.cursor
  );
}
export function requireCompleteCanvasTable(
  table: DatasetTable,
  meter: CanvasTransformMeter,
) {
  if (!isCompleteCanvasTable(table))
    failCanvasTransform(
      "incomplete_data",
      meter.path,
      "Operation requires a complete table",
    );
}
type CanvasTotalProof = Pick<
  DatasetMetadata,
  "totalBasis" | "additivePartitionFields"
>;

/** Only reuse an upstream total proof when the operation preserves its actual values. */
export function preserveCanvasTotalProof(
  input: DatasetTable,
  fields?: readonly { readonly fieldId: string; readonly as?: string }[],
): CanvasTotalProof | undefined {
  const basis = input.metadata.totalBasis;
  if (!basis || !input.totals) return undefined;
  const retained =
    fields ?? Object.keys(input.totals).map((fieldId) => ({ fieldId }));
  const totalFields = retained.filter(({ fieldId }) =>
    Object.hasOwn(input.totals!, fieldId),
  );
  if (totalFields.length === 0) return undefined;
  const partition = new Set(input.metadata.additivePartitionFields ?? []);
  const additivePartitionFields = totalFields
    .filter(({ fieldId }) => partition.has(fieldId))
    .map((field) => ("as" in field ? field.as : undefined) ?? field.fieldId);
  return {
    totalBasis: basis,
    ...(additivePartitionFields.length ? { additivePartitionFields } : {}),
  };
}

export function deriveCanvasTable(
  id: string,
  source: DatasetTable,
  columns: readonly DatasetColumn[],
  rows: readonly DatasetRow[],
  options?: Pick<DatasetTable, "totals"> & {
    readonly additionalInputs?: readonly DatasetTable[];
    readonly totalProof?: CanvasTotalProof;
    readonly metadataGrain?:
      | "scalar"
      | "fixed-session-band"
      | "fixed-visitor-band"
      | DatasetTimeInterval;
    readonly finalizePrivateVisitViewsAnalysis?: true;
  },
): DatasetTable {
  const inputs = [source, ...(options?.additionalInputs ?? [])];
  const incomplete = inputs.some(
    (t) =>
      t.metadata.completeness === "partial" ||
      t.metadata.truncated ||
      t.metadata.cursor,
  );
  const unknown = inputs.some((t) => t.metadata.completeness === "unknown");
  const approximate = inputs.some(
    (t) => t.metadata.precision === "approximate",
  );
  const precisionUnknown = inputs.some(
    (t) => t.metadata.precision === "unknown",
  );
  // Generic transforms do not inherit descriptive keys, total-population
  // coverage, or lineage proof merely because their input supplied metadata.
  const sourceMetadata = { ...source.metadata };
  delete sourceMetadata.analysis;
  delete sourceMetadata.observedPeriods;
  delete sourceMetadata.topSelection;
  delete sourceMetadata.appendSelection;
  delete sourceMetadata.conditionalSummary;
  delete sourceMetadata.zeroFill;
  delete sourceMetadata.timeResample;
  delete sourceMetadata.prefixMean;
  delete sourceMetadata.storedVisitShare;
  delete sourceMetadata.visitPeriodComparison;
  const window = source.metadata.window;
  const report = source.metadata.analysis?.report;
  const finalizedAnalysis =
    options?.finalizePrivateVisitViewsAnalysis &&
    options.metadataGrain === "scalar" &&
    inputs.length === 1 &&
    source.metadata.factSource === "visit" &&
    source.metadata.provenance === "raw" &&
    source.metadata.grain === "site" &&
    !incomplete &&
    !unknown &&
    !approximate &&
    !precisionUnknown &&
    report &&
    window &&
    report.fromMs === window.fromMs &&
    report.toMs === window.toMs &&
    report.timeZone === window.timeZone
      ? describeFinalizedPrivateVisitViews(source.metadata.analysis)
      : undefined;
  delete sourceMetadata.totalBasis;
  delete sourceMetadata.additivePartitionFields;
  // Legacy provider percentages/points describe the original rows, not this view.
  Reflect.deleteProperty(sourceMetadata, "categoryShare");
  return {
    id,
    kind: "table",
    metadata: {
      ...sourceMetadata,
      ...(finalizedAnalysis ? { analysis: finalizedAnalysis } : {}),
      ...(options?.metadataGrain ? { grain: options.metadataGrain } : {}),
      ...(options?.totals && options.totalProof ? options.totalProof : {}),
      provenance: "derived",
      completeness: incomplete ? "partial" : unknown ? "unknown" : "complete",
      precision: approximate
        ? "approximate"
        : precisionUnknown
          ? "unknown"
          : "exact",
    },
    columns,
    rows,
    ...(options?.totals ? { totals: options.totals } : {}),
  };
}

export function numericCanvasValue(
  value: DatasetValue,
  meter: CanvasTransformMeter,
): CanvasNumeric | null {
  if (value.kind !== "value") return null;
  if (typeof value.value !== "number" && typeof value.value !== "string") {
    return failCanvasTransform(
      "unsupported_shape",
      meter.path,
      "Expected a numeric cell",
    );
  }
  const parsed = parseCanvasNumeric(value.value);
  return parsed.ok
    ? parsed.value
    : failCanvasTransform(
        "precision",
        meter.path,
        "Numeric precision cannot be preserved",
      );
}

export function numericCanvasResult(value: CanvasNumeric): DatasetValue {
  return { kind: "value", value: canvasNumericValue(value) };
}

export function applyCanvasNumeric(
  operator: "+" | "-" | "*" | "/" | "%",
  left: CanvasNumeric,
  right: CanvasNumeric,
  meter: CanvasTransformMeter,
): CanvasNumeric | null {
  meter.charge(1);
  const result = arithmeticCanvasNumeric(operator, left, right);
  if (result.ok) return result.value;
  if (result.error === "domain") return null;
  return failCanvasTransform(
    "precision",
    meter.path,
    "Numeric precision cannot be preserved",
  );
}

export function compareCanvasValues(
  a: DatasetValue,
  b: DatasetValue,
  column: DatasetColumn,
  meter: CanvasTransformMeter,
): number {
  if (a.kind !== "value" || b.kind !== "value") {
    const order = { missing: 0, null: 1, value: 2 };
    return order[a.kind] - order[b.kind];
  }
  if (
    column.type === "number" ||
    column.type === "integer" ||
    column.type === "decimal"
  ) {
    const l = numericCanvasValue(a, meter)!;
    const r = numericCanvasValue(b, meter)!;
    const compared = compareCanvasNumeric(l, r);
    return compared.ok
      ? compared.value
      : failCanvasTransform(
          "precision",
          meter.path,
          "Numeric ordering cannot preserve precision",
        );
  }
  if (typeof a.value === "object" && typeof b.value === "object") {
    return (
      a.value.lower - b.value.lower ||
      a.value.upper - b.value.upper ||
      Number(a.value.upperInclusive) - Number(b.value.upperInclusive)
    );
  }
  if (typeof a.value === "string" && typeof b.value === "string") {
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  }
  if (typeof a.value === "number" && typeof b.value === "number")
    return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
  if (typeof a.value === "boolean" && typeof b.value === "boolean")
    return Number(a.value) - Number(b.value);
  return failCanvasTransform(
    "incompatible_keys",
    meter.path,
    "Mixed key types",
  );
}

export interface CanvasSortField {
  readonly fieldId: string;
  readonly direction: "asc" | "desc";
  readonly absent: "first" | "last";
}
export function makeCanvasRowOrder(
  table: DatasetTable,
  fields: readonly CanvasSortField[],
  meter: CanvasTransformMeter,
): (left: DatasetRow, right: DatasetRow) => number {
  const columns = fields.map((field) =>
    getCanvasColumn(table, field.fieldId, meter),
  );
  return (left, right) => {
    meter.charge(fields.length);
    for (const [index, field] of fields.entries()) {
      const a = canvasValue(left, field.fieldId);
      const b = canvasValue(right, field.fieldId);
      if ((a.kind === "value") !== (b.kind === "value")) {
        const leftAbsent = a.kind !== "value";
        return (field.absent === "first" ? leftAbsent : !leftAbsent) ? -1 : 1;
      }
      const order = compareCanvasValues(a, b, columns[index]!, meter);
      if (order) return field.direction === "asc" ? order : -order;
    }
    return 0;
  };
}

export function sortCanvasRows(
  rows: readonly DatasetRow[],
  compare: (left: DatasetRow, right: DatasetRow) => number,
): DatasetRow[] {
  return [...rows].sort((a, b) => {
    const order = compare(a, b);
    if (order) return order;
    const ka = createDatasetKey(a.key);
    const kb = createDatasetKey(b.key);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}
