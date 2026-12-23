import {
  evaluateFormula,
  type OperandKey,
  parseFormula,
} from "@/lib/custom-dashboards/calc/formula";

import { compileCanvasFormula } from "./canvas-formula";
import {
  CANVAS_TRANSFORM_LIMITS,
  type CanvasDemandTransform,
  type CanvasRuntimeConditional,
  canvasRuntimeConditionalSchema,
  type CanvasRuntimeCumulativeMean,
  canvasRuntimeCumulativeMeanSchema,
  type CanvasRuntimeNormalizeVisitShare,
  canvasRuntimeNormalizeVisitShareSchema,
  type CanvasRuntimeReaggregate,
  canvasRuntimeReaggregateSchema,
  type CanvasRuntimeResample,
  canvasRuntimeResampleSchema,
  type CanvasRuntimeTop,
  canvasRuntimeTopSchema,
  type CanvasRuntimeUnion,
  type CanvasRuntimeVisitPeriod,
  canvasRuntimeVisitPeriodSchema,
  type CanvasRuntimeZeroFill,
  canvasRuntimeZeroFillSchema,
  type CanvasTransform,
  canvasTransformSchema,
  preservesCanvasAppendRows,
} from "./canvas-transforms-schema";
import {
  canvasTable,
  CanvasTransformFailure,
  type CanvasTransformIssue,
  type CanvasTransformMeter,
  canvasValue,
  deriveCanvasTable,
  failCanvasTransform,
  getCanvasColumn,
  makeCanvasRowOrder,
  makeCanvasTransformMeter,
  preserveCanvasTotalProof,
  requireCompleteCanvasTable,
  sortCanvasRows,
  uniqueCanvasColumns,
} from "./canvas-transforms-support";
import {
  alignCanvasTables,
  appendCanvasRows,
  appendNativeVisitRows,
  castCanonicalRows,
  conditionNativeVisitRows,
  filterCanvasRows,
  groupCanvasRows,
  nativeVisitCountColumns,
  pivotCanvasRows,
  projectCanvasRows,
  splitCanvasSeries,
  topNativeVisitRows,
  unpivotCanvasRows,
} from "./canvas-transforms-table";
import { gapFillCanvasRows } from "./canvas-transforms-time";
import {
  compareCoveredVisitPeriods,
  cumulativeObservedVisitMean,
  normalizeCanvasRows,
  normalizeCoveredVisitShare,
  windowCanvasRows,
} from "./canvas-transforms-window";
import {
  createDatasetKey,
  type DatasetColumn,
  type DatasetRow,
  type DatasetTable,
  type DatasetValue,
  datasetValue,
  MISSING_DATASET_VALUE,
  NULL_DATASET_VALUE,
  observedFixedBandColumns,
  observedFixedBandRows,
  type RawObservedHistogramPartitions,
  type RawObservedSessionPageMomentPartitions,
  RawObservedVisitHours,
  rawVisitObservationRow,
  RawVisitPeriodPair,
  RawVisitSiteMetricPartitions,
  type TypedDataset,
} from "./dataset";

export { CANVAS_TRANSFORM_LIMITS, canvasTransformSchema };
export type { CanvasTransform, CanvasTransformIssue };

export type CanvasTransformExecution =
  | {
      readonly ok: true;
      readonly datasets: ReadonlyMap<string, TypedDataset>;
      readonly issues: readonly CanvasTransformIssue[];
    }
  | { readonly ok: false; readonly issue: CanvasTransformIssue };

type FormulaNode = Extract<CanvasTransform, { kind: "formula" }>;
type CanvasRuntimeNode =
  | CanvasTransform
  | CanvasRuntimeReaggregate
  | CanvasRuntimeTop
  | CanvasRuntimeUnion
  | CanvasRuntimeConditional
  | CanvasRuntimeZeroFill
  | CanvasRuntimeResample
  | CanvasRuntimeCumulativeMean
  | CanvasRuntimeNormalizeVisitShare
  | CanvasRuntimeVisitPeriod;
type InternalMetricProof =
  | RawVisitSiteMetricPartitions
  | RawObservedHistogramPartitions
  | RawObservedSessionPageMomentPartitions
  | RawObservedVisitHours
  | RawVisitPeriodPair;

function formulaIssue(
  issues: CanvasTransformIssue[],
  meter: CanvasTransformMeter,
  outputIndex: number,
  code: string,
  offset: number,
) {
  if (issues.length >= CANVAS_TRANSFORM_LIMITS.issues) return;
  const issue = {
    code: code === "precision" ? "precision" : "invalid_formula",
    message: code + " at character " + offset,
    path: [...meter.path, "params", "outputs", outputIndex, "expression"],
  } as const;
  if (
    !issues.some(
      (previous) =>
        previous.message === issue.message &&
        previous.path.join(".") === issue.path.join("."),
    )
  )
    issues.push(issue);
}

/** Resolve a named expression and its field without executing a sample row.
 * Decimal representation can still depend on the actual runtime values. */
export function planNamedCanvasFormulaOutput(
  columns: readonly DatasetColumn[],
  output: FormulaNode["params"]["outputs"][number],
  index: number,
  path: CanvasTransformIssue["path"],
) {
  if (columns.some((column) => column.id === output.fieldId)) {
    failCanvasTransform(
      "duplicate_field",
      [...path, "params", "outputs", index, "fieldId"],
      "Formula output would overwrite an existing field",
    );
  }
  const available = new Map(columns.map((column) => [column.id, column]));
  const definition = Object.fromEntries(
    output.variables.map(({ name, ref }) => {
      const column = available.get(ref.fieldId);
      if (!column)
        return failCanvasTransform(
          "unknown_field",
          [...path, "params", "outputs", index],
          "Unknown formula operand field",
        );
      return [name, column];
    }),
  );
  const compiled = compileCanvasFormula(output.expression, definition);
  if (!compiled.ok) {
    return failCanvasTransform(
      "invalid_formula",
      [...path, "params", "outputs", index, "expression"],
      compiled.issue.code + " at character " + compiled.issue.offset,
    );
  }
  const { program } = compiled;
  const used = output.variables.filter(({ name }) =>
    program.variables.includes(name),
  );
  const column = (hasExact: boolean): DatasetColumn => ({
    id: output.fieldId,
    label: output.label ?? output.fieldId,
    role: "measure",
    type:
      program.type.kind === "number"
        ? program.type.unit.dimension === "instant"
          ? "instant"
          : hasExact
            ? "decimal"
            : "number"
        : program.type.kind === "absent"
          ? "number"
          : program.type.kind,
    unit:
      program.type.kind === "number" && program.type.unit.id !== "unitless"
        ? program.type.unit.id
        : null,
    nullable: true,
    aggregation: "formula",
    additivity: "non-additive",
    semanticType:
      program.type.kind === "number" ? program.type.unit.dimension : null,
  });
  return { program, used, column };
}

/** Prior outputs belong to this node. Their flat row slots do not make
 * them fields of the original input dataset. Self references are already
 * restricted to earlier output declarations by the persisted graph grammar. */
function assertNamedFormulaInputRefs(
  input: Pick<DatasetTable, "id" | "columns">,
  output: FormulaNode["params"]["outputs"][number],
  index: number,
  path: CanvasTransformIssue["path"],
) {
  for (const [i, variable] of output.variables.entries()) {
    const { ref } = variable;
    if (
      ref.datasetId === input.id &&
      !input.columns.some((c) => c.id === ref.fieldId)
    )
      failCanvasTransform(
        "unknown_field",
        [...path, "params", "outputs", index, "variables", i, "ref", "fieldId"],
        "Unknown formula input field " + ref.fieldId,
      );
  }
}

function namedFormula(
  node: FormulaNode,
  input: DatasetTable,
  meter: CanvasTransformMeter,
  issues: CanvasTransformIssue[],
): DatasetTable {
  const columns = [...input.columns];
  // Copy only after accounting for the full output width. V2 output IDs are stable.
  meter.reserve(input.rows.length, columns.length + node.params.outputs.length);
  const rows = input.rows.map((row) => ({
    key: row.key,
    values: { ...row.values },
  }));
  const totals = input.totals ? { ...input.totals } : undefined;
  let precisionDiagnostic = false;
  for (const [index, output] of node.params.outputs.entries()) {
    assertNamedFormulaInputRefs(input, output, index, meter.path);
    const { program, used, column } = planNamedCanvasFormulaOutput(
      columns,
      output,
      index,
      meter.path,
    );
    let hasExact = false;
    function evaluate(values: Readonly<Record<string, DatasetValue>>) {
      // Upper bound each row by the parser's cap; actual evaluation short-circuits.
      meter.charge(program.work);
      const scope = Object.fromEntries(
        used.map(({ name, ref }) => [
          name,
          Object.hasOwn(values, ref.fieldId)
            ? (values[ref.fieldId] ?? MISSING_DATASET_VALUE)
            : MISSING_DATASET_VALUE,
        ]),
      );
      const result = program.evaluate(scope);
      if (result.issue) {
        precisionDiagnostic ||= result.issue.code === "precision";
        formulaIssue(
          issues,
          meter,
          index,
          result.issue.code,
          result.issue.offset,
        );
      }
      if (
        program.type.kind === "number" &&
        result.value.kind === "value" &&
        typeof result.value.value === "string"
      ) {
        hasExact = true;
      }
      return result.value;
    }
    for (const row of rows)
      Object.defineProperty(row.values, output.fieldId, {
        value: evaluate(row.values),
        enumerable: true,
      });
    if (
      totals &&
      used.length &&
      used.every(({ ref }) => Object.hasOwn(totals, ref.fieldId))
    ) {
      Object.defineProperty(totals, output.fieldId, {
        value: evaluate(totals),
        enumerable: true,
      });
    }
    columns.push(column(hasExact));
  }
  const table = deriveCanvasTable(node.id, input, columns, rows, { totals });
  return precisionDiagnostic
    ? {
        ...table,
        metadata: {
          ...table.metadata,
          precision: "unknown",
          completeness: "partial",
        },
      }
    : table;
}

type FormulaSchemaInput = Pick<DatasetTable, "id" | "columns">;

function planLegacyCanvasFormula<T extends FormulaSchemaInput>(
  node: FormulaNode,
  inputs: readonly T[],
  meter: Pick<CanvasTransformMeter, "path">,
) {
  // Continue to use the exact pre-V2 parser and evaluator for migrated A–F.
  const output = node.params.outputs[0]!;
  const parsed = parseFormula(output.expression);
  if (!parsed.ok)
    return failCanvasTransform(
      "invalid_formula",
      [...meter.path, "params", "outputs", 0, "expression"],
      "Invalid legacy expression at character " + parsed.offset,
    );
  const tables = new Map(inputs.map((table) => [table.id, table]));
  const used = parsed.operands.map((key) => {
    const variable = output.variables.find(({ name }) => name === key);
    const table = variable && tables.get(variable.ref.datasetId);
    if (!variable || !table)
      return failCanvasTransform(
        "unknown_dataset",
        meter.path,
        "Missing legacy operand " + key,
      );
    getCanvasColumn(table, variable.ref.fieldId, meter);
    return { key, fieldId: variable.ref.fieldId, table };
  });
  const first = used[0]!.table;
  const time = first.columns.find(
    (column) => column.type === "instant" && column.role === "dimension",
  );
  const columns: DatasetColumn[] = [
    ...(time ? [time] : []),
    {
      id: output.fieldId,
      label: output.label ?? output.fieldId,
      role: "measure",
      type: "number",
      unit: null,
      nullable: true,
      aggregation: "formula",
      additivity: "non-additive",
      semanticType: null,
    },
  ];
  uniqueCanvasColumns(columns, meter);
  const timeField = (table: FormulaSchemaInput) =>
    table.columns.find(
      (column) => column.type === "instant" && column.role === "dimension",
    );
  if (
    used.some(
      ({ table }) => (time !== undefined) !== (timeField(table) !== undefined),
    )
  ) {
    failCanvasTransform(
      "incompatible_keys",
      meter.path,
      "Legacy time series and scalar formulas cannot be mixed",
    );
  }
  return { parsed, used, first, time, output, columns, timeField };
}

/** Describe derived fields without looking at table rows or totals. Named
 * formula numeric representations can be refined to decimal by execution. */
export function inferCanvasFormulaColumns(
  node: FormulaNode,
  inputs: readonly FormulaSchemaInput[],
  location: Pick<CanvasTransformMeter, "path">,
): readonly DatasetColumn[] {
  if (node.params.dialect === "legacy-af")
    return planLegacyCanvasFormula(node, inputs, location).columns;
  const columns = [...inputs[0]!.columns];
  for (const [index, output] of node.params.outputs.entries()) {
    assertNamedFormulaInputRefs(inputs[0]!, output, index, location.path);
    const planned = planNamedCanvasFormulaOutput(
      columns,
      output,
      index,
      location.path,
    );
    columns.push(planned.column(false));
  }
  return columns;
}

function legacyFormula(
  node: FormulaNode,
  inputs: readonly DatasetTable[],
  meter: CanvasTransformMeter,
): DatasetTable {
  const { parsed, used, first, time, output, columns, timeField } =
    planLegacyCanvasFormula(node, inputs, meter);
  const ticks = new Map<
    string,
    {
      key: DatasetRow["key"];
      period: DatasetValue;
      values: Partial<Record<OperandKey, number | null>>;
    }
  >();
  for (const { key, fieldId, table } of used) {
    const seen = new Set<string>();
    for (const row of table.rows) {
      meter.charge(1);
      const axis = timeField(table);
      const period = axis ? canvasValue(row, axis.id) : MISSING_DATASET_VALUE;
      const identity = axis ? [period] : [];
      if (
        axis &&
        (period.kind !== "value" || typeof period.value !== "number")
      ) {
        failCanvasTransform(
          "incompatible_keys",
          meter.path,
          "Legacy timeline requires epoch milliseconds",
        );
      }
      const keyId = createDatasetKey(identity);
      if (seen.has(keyId))
        failCanvasTransform(
          "non_unique_key",
          meter.path,
          "Duplicate legacy operand time bucket",
        );
      seen.add(keyId);
      let tick = ticks.get(keyId);
      if (!tick) {
        tick = { key: identity, period, values: {} };
        ticks.set(keyId, tick);
      }
      const value = canvasValue(row, fieldId);
      tick.values[key] =
        value.kind === "value" && typeof value.value === "number"
          ? value.value
          : null;
    }
  }
  meter.reserve(ticks.size, columns.length);
  const rows = [...ticks.values()]
    .sort((a, b) =>
      a.period.kind === "value" &&
      b.period.kind === "value" &&
      typeof a.period.value === "number" &&
      typeof b.period.value === "number"
        ? a.period.value - b.period.value
        : 0,
    )
    .map((tick) => {
      meter.charge(32);
      const raw = evaluateFormula(parsed.node, tick.values);
      const value: DatasetValue =
        raw === null ? NULL_DATASET_VALUE : { kind: "value", value: raw };
      return {
        key: tick.key,
        values: {
          ...(time ? { [time.id]: tick.period } : {}),
          [output.fieldId]: value,
        },
      };
    });
  let totals: DatasetTable["totals"];
  if (
    used.every(
      ({ table, fieldId }) =>
        table.totals && Object.hasOwn(table.totals, fieldId),
    )
  ) {
    const operands = Object.fromEntries(
      used.map(({ key, table, fieldId }) => {
        const value = table.totals?.[fieldId];
        return [
          key,
          value?.kind === "value" && typeof value.value === "number"
            ? value.value
            : null,
        ];
      }),
    );
    const raw = evaluateFormula(parsed.node, operands);
    totals = {
      [output.fieldId]:
        raw === null ? NULL_DATASET_VALUE : { kind: "value", value: raw },
    };
  }
  return deriveCanvasTable(node.id, first, columns, rows, {
    totals,
    additionalInputs: inputs,
  });
}

function reaggregateScopedMetric(
  node: CanvasRuntimeReaggregate,
  input: DatasetTable,
  proof: InternalMetricProof | undefined,
  meter: CanvasTransformMeter,
): DatasetTable {
  const { fieldId, as } = node.params;
  const result =
    proof instanceof RawObservedVisitHours ||
    proof instanceof RawVisitPeriodPair
      ? undefined
      : proof?.reaggregate(input, fieldId, () => meter.charge(1));
  if (result?.kind !== "exact")
    return failCanvasTransform(
      result?.kind === "unsafe-integer" ? "precision" : "unsupported_shape",
      [...meter.path, "params", "fieldId"],
      result?.kind === "unsafe-integer"
        ? "The merged metric exceeds the exact integer bound"
        : "The input has no trusted, complete site-partition state for this metric",
    );
  const field = getCanvasColumn(input, fieldId, meter);
  if (result.shape === "observed-fixed-bands") {
    const columns = observedFixedBandColumns(result.grain, as);
    uniqueCanvasColumns(columns, meter);
    const rows = observedFixedBandRows(result.grain, result.buckets, as);
    meter.reserve(rows.length, columns.length);
    return deriveCanvasTable(node.id, input, columns, rows, {
      metadataGrain:
        result.grain === "session"
          ? "fixed-session-band"
          : "fixed-visitor-band",
    });
  }
  meter.reserve(1, 1);
  return deriveCanvasTable(
    node.id,
    input,
    [{ ...field, id: as, aggregation: "state:" + field.id }],
    [{ key: [], values: { [as]: datasetValue(result.value) } }],
    // The output is a finalized scalar; it never inherits the state proof.
    {
      metadataGrain: "scalar",
      ...(fieldId === "views" && input.metadata.analysis
        ? { finalizePrivateVisitViewsAnalysis: true as const }
        : {}),
    },
  );
}

export function canvasDeclaredSources(
  node: CanvasRuntimeNode,
  meter: Pick<CanvasTransformMeter, "path">,
): { ids: readonly string[]; grainSource: string | undefined } {
  if (node.kind === "formula" && node.params.dialect === "legacy-af") {
    const output = node.params.outputs[0]!;
    const parsed = parseFormula(output.expression);
    if (!parsed.ok)
      return failCanvasTransform(
        "invalid_formula",
        meter.path,
        "Invalid legacy formula",
      );
    const used = new Set(
      output.variables
        .filter(({ name }) => parsed.operands.includes(name as OperandKey))
        .map(({ ref }) => ref.datasetId),
    );
    return {
      ids: node.inputs.filter((id) => used.has(id)),
      grainSource: output.variables.find((v) => v.name === parsed.operands[0])
        ?.ref.datasetId,
    };
  }
  return {
    ids: node.inputs,
    grainSource:
      node.inputs[
        node.kind === "align" && node.params.broadcast === "left" ? 1 : 0
      ],
  };
}

function resolveNodeInputs(
  node: CanvasRuntimeNode,
  available: ReadonlyMap<string, TypedDataset>,
  meter: CanvasTransformMeter,
): DatasetTable[] {
  const { ids } = canvasDeclaredSources(node, meter);
  return ids.map((id) => {
    const dataset = available.get(id);
    if (!dataset)
      return failCanvasTransform(
        "unknown_dataset",
        [...meter.path, "inputs"],
        "Input must refer to an existing earlier dataset",
      );
    return canvasTable(dataset, meter);
  });
}

function verifyCanvasInputs(
  source: readonly DatasetTable[],
  verified: Set<TypedDataset>,
  meter: CanvasTransformMeter,
): void {
  for (const table of source) {
    if (verified.has(table)) continue;
    if (
      table.rows.length > CANVAS_TRANSFORM_LIMITS.rows ||
      table.columns.length > CANVAS_TRANSFORM_LIMITS.columns ||
      table.rows.length * table.columns.length > CANVAS_TRANSFORM_LIMITS.cells
    ) {
      failCanvasTransform(
        "budget",
        meter.path,
        "Input table exceeds transform limits",
      );
    }
    uniqueCanvasColumns(table.columns, meter);
    verified.add(table);
  }
}

function isOriginalNativeVisitRows(
  proof: InternalMetricProof | undefined,
  table: DatasetTable,
) {
  return (
    proof instanceof RawVisitSiteMetricPartitions &&
    proof.table === table &&
    table.metadata.analysis?.grain === "site" &&
    table.metadata.analysis.metric === "visit.views"
  );
}

function evaluateCanvasNode(
  node: CanvasRuntimeNode,
  source: readonly DatasetTable[],
  meter: CanvasTransformMeter,
  issues: CanvasTransformIssue[],
  proof?: InternalMetricProof,
  sameNativeSource?: ReadonlySet<DatasetTable>,
  appendOrigins?: ReadonlyMap<DatasetTable, DatasetTable>,
): DatasetTable {
  const first = source[0];
  if (!first)
    return failCanvasTransform(
      "unknown_dataset",
      meter.path,
      "At least one input dataset is required",
    );
  let table: DatasetTable;
  switch (node.kind) {
    case "reaggregate":
      table = reaggregateScopedMetric(node, first, proof, meter);
      break;
    case "top":
      if (!isOriginalNativeVisitRows(proof, first))
        return failCanvasTransform(
          "unsupported_shape",
          meter.path,
          "Top requires the original complete authorized raw Visit site result",
        );
      table = topNativeVisitRows(node, first, meter);
      break;
    case "conditional":
      if (!isOriginalNativeVisitRows(proof, first))
        return failCanvasTransform(
          "unsupported_shape",
          [...meter.path, "inputs"],
          "Condition requires the original authorized finalized native site result",
        );
      table = conditionNativeVisitRows(node, first, meter);
      break;
    case "fillTimeGaps":
    case "runningHourlyMean":
    case "compareStoredPeriods":
    case "resampleTime":
      // An intent in a stored graph is never evidence. No arbitrary typed
      // table or detached DTO can opt in to filling holes or adding counts.
      return failCanvasTransform(
        "unsupported_shape",
        [...meter.path, "inputs"],
        "Time-grid transforms require original covered Visit-hour input.",
      );
    case "zeroFill": {
      const hours =
        proof instanceof RawObservedVisitHours ? proof.hoursFor(first) : null;
      if (!hours)
        return failCanvasTransform(
          "unsupported_shape",
          [...meter.path, "inputs"],
          "Zero fill requires the original covered stored Visit hourly observations",
        );
      meter.reserve(hours.length, first.columns.length);
      const derived = deriveCanvasTable(
        node.id,
        first,
        first.columns,
        hours.map(rawVisitObservationRow),
      );
      table = {
        ...derived,
        metadata: {
          ...derived.metadata,
          zeroFill: {
            kind: "stored-visit-absence",
            observedBuckets: first.rows.length,
            filledBuckets: hours.length - first.rows.length,
          },
        },
      };
      break;
    }
    case "compareVisitPeriod": {
      const pair =
        proof instanceof RawVisitPeriodPair ? proof.valuesFor(first) : null;
      if (!pair)
        return failCanvasTransform(
          "unsupported_shape",
          [...meter.path, "inputs"],
          "Period comparison requires the original authorized raw Visit pair",
        );
      table = compareCoveredVisitPeriods(node, first, pair, meter);
      break;
    }
    case "normalizeVisitShare": {
      const hours =
        proof instanceof RawObservedVisitHours ? proof.hoursFor(first) : null;
      if (!hours)
        return failCanvasTransform(
          "unsupported_shape",
          [...meter.path, "inputs"],
          "Stored Visit share needs the original whole covered report",
        );
      table = normalizeCoveredVisitShare(node, first, hours, meter);
      break;
    }
    case "cumulativeMean": {
      const hours =
        proof instanceof RawObservedVisitHours ? proof.hoursFor(first) : null;
      if (!hours)
        return failCanvasTransform(
          "unsupported_shape",
          [...meter.path, "inputs"],
          "Prefix mean requires the original covered authorized stored Visit hours",
        );
      table = cumulativeObservedVisitMean(node, first, hours, meter);
      break;
    }
    case "resample": {
      const plan =
        proof instanceof RawObservedVisitHours
          ? proof.localDaysFor(first)
          : null;
      if (!plan)
        return failCanvasTransform(
          "unsupported_shape",
          [...meter.path, "inputs"],
          "Resample requires whole local days tiled by original covered stored Visit hours",
        );
      meter.charge(plan.hours.length);
      meter.reserve(plan.days.length, first.columns.length);
      let idx = 0;
      const rows = plan.days.map(
        ({ startMs, endExclusiveMs, utcOffsetSeconds, hourEnd }) => {
          let views: number | null = null;
          for (; idx < hourEnd; idx++) {
            const add = plan.hours[idx]!.views;
            if (add === null) continue;
            const total: number = views ?? 0;
            if (add > Number.MAX_SAFE_INTEGER - total)
              return failCanvasTransform(
                "precision",
                [...meter.path, "params", "mode"],
                "Stored day view count exceeds the exact integer bound",
              );
            views = total + add;
          }
          return rawVisitObservationRow({
            startMs,
            endExclusiveMs,
            utcOffsetSeconds,
            views,
          });
        },
      );
      const derived = deriveCanvasTable(node.id, first, first.columns, rows);
      table = {
        ...derived,
        metadata: {
          ...derived.metadata,
          grain: "visit-observation-day",
          timeResample: {
            kind: "stored-visit-hour-to-local-day",
            sourceBuckets: plan.hours.length,
            targetBuckets: rows.length,
          },
        },
      };
      break;
    }
    case "union": {
      const second = source[1]!;
      if (proof) {
        if (!sameNativeSource?.has(first) || !sameNativeSource.has(second))
          return failCanvasTransform(
            "unsupported_shape",
            [...meter.path, "inputs"],
            "Append requires two branches of one authorized native Visit read",
          );
        table = appendNativeVisitRows(node, first, second, meter);
      } else {
        const root = appendOrigins?.get(first);
        if (
          !node.params.source &&
          (!root || root !== appendOrigins?.get(second))
        )
          return failCanvasTransform(
            "unsupported_shape",
            [...meter.path, "inputs"],
            "Append requires two row-preserving branches of a single query",
          );
        table = appendCanvasRows(node, first, second, meter);
      }
      break;
    }
    case "cast":
      table = castCanonicalRows(node, first, meter);
      break;
    case "align":
      table = alignCanvasTables(node, first, source[1]!, meter);
      break;
    case "project":
      table = projectCanvasRows(node, first, meter);
      break;
    case "sort": {
      const { limit } = node.params;
      meter.reserve(first.rows.length, first.columns.length);
      if (limit !== undefined) {
        requireCompleteCanvasTable(first, meter);
        // A tie resolved only by insertion order could select a different row after reload.
        const keys = new Set<string>();
        for (const row of first.rows) {
          meter.charge(Math.max(1, row.key.length));
          const key = createDatasetKey(row.key);
          if (keys.has(key))
            return failCanvasTransform(
              "non_unique_key",
              [...meter.path, "inputs", 0],
              "Bounded sort requires unique row keys to resolve ties",
            );
          keys.add(key);
        }
      }
      const rows = sortCanvasRows(
        first.rows,
        makeCanvasRowOrder(first, node.params.order, meter),
      );
      if (limit !== undefined && rows.length > limit) {
        const subset = deriveCanvasTable(
          node.id,
          first,
          first.columns,
          rows.slice(0, limit),
        );
        const metadata = { ...subset.metadata };
        // Provider statistics can describe omitted rows or the complete query.
        delete metadata.provider;
        table = {
          ...subset,
          metadata: {
            ...metadata,
            completeness: "partial",
            truncated: true,
            cursor: null,
          },
        };
        break;
      }
      table = deriveCanvasTable(node.id, first, first.columns, rows, {
        totals: first.totals,
        totalProof: preserveCanvasTotalProof(first),
      });
      break;
    }
    case "filter":
      table = filterCanvasRows(node, first, meter);
      break;
    case "gapFill":
      table = gapFillCanvasRows(node, first, meter);
      break;
    case "group":
      table = groupCanvasRows(node, first, meter);
      break;
    case "seriesSplit":
      table = splitCanvasSeries(node, first, meter, source[1]);
      break;
    case "pivot":
      table = pivotCanvasRows(node, first, meter);
      break;
    case "unpivot":
      table = unpivotCanvasRows(node, first, meter);
      break;
    case "window":
      table = windowCanvasRows(node, first, meter);
      break;
    case "normalize":
      table = normalizeCanvasRows(node, first, meter);
      break;
    case "formula":
      table =
        node.params.dialect === "legacy-af"
          ? legacyFormula(node, source, meter)
          : namedFormula(node, first, meter, issues);
      break;
  }
  return table;
}

/** Two steps with one kind, input and settings have one result. A formula
 * that reads its own earlier outputs names itself, so it is never shared. */
function sharedStepKey(node: CanvasRuntimeNode): string | undefined {
  const key = JSON.stringify([node.kind, node.inputs, node.params]);
  return key.includes(JSON.stringify(node.id)) ? undefined : key;
}

function run(
  inputs: readonly TypedDataset[],
  transforms: readonly CanvasRuntimeNode[],
  makeMeter: ReturnType<typeof makeCanvasTransformMeter>,
  proof?: InternalMetricProof,
  isolateNodeFailures = false,
  live?: ReadonlySet<string>,
): Extract<CanvasTransformExecution, { ok: true }> {
  if (transforms.length > CANVAS_TRANSFORM_LIMITS.nodes)
    failCanvasTransform("budget", ["transforms"], "Too many transforms");
  const available = new Map(inputs.map((dataset) => [dataset.id, dataset]));
  if (available.size !== inputs.length)
    failCanvasTransform(
      "invalid_transform",
      ["queries"],
      "Duplicate input dataset ID",
    );
  const depths = new Map(inputs.map((input) => [input.id, 0]));
  const issues: CanvasTransformIssue[] = [];
  const shared = new Map<string, DatasetTable>();
  const verifiedInputs = new Set<TypedDataset>();
  // Identity refers to a concrete already-admitted read in this invocation:
  // equal metadata, identical query parameters, or another period are not authority.
  const appendOrigins =
    !proof && transforms.some((t) => t.kind === "union")
      ? new Map<DatasetTable, DatasetTable>(
          inputs.flatMap((input) =>
            input.kind === "table" ? [[input, input] as const] : [],
          ),
        )
      : undefined;
  const sameNativeSource = new Set<DatasetTable>();
  if (proof && isOriginalNativeVisitRows(proof, proof.table))
    sameNativeSource.add(proof.table);
  // A stored graph rejects duplicate IDs at admission. Fail a malformed
  // whole graph rather than letting a later sibling reuse an ambiguous name.
  if (isolateNodeFailures) {
    const ids = new Set(available.keys());
    for (const [index, raw] of transforms.entries()) {
      if (ids.has(raw.id))
        failCanvasTransform(
          "invalid_transform",
          ["transforms", index, "id"],
          "Duplicate dataset ID",
        );
      ids.add(raw.id);
    }
  }
  function evaluateStep(index: number, raw: CanvasRuntimeNode) {
    const meter = makeMeter(index);
    meter.charge(0);
    const parsed =
      proof && raw?.kind === "reaggregate"
        ? canvasRuntimeReaggregateSchema.safeParse(raw)
        : proof && raw?.kind === "top"
          ? canvasRuntimeTopSchema.safeParse(raw)
          : proof && raw?.kind === "conditional"
            ? canvasRuntimeConditionalSchema.safeParse(raw)
            : proof instanceof RawObservedVisitHours && raw?.kind === "zeroFill"
              ? canvasRuntimeZeroFillSchema.safeParse(raw)
              : proof instanceof RawObservedVisitHours &&
                  raw?.kind === "resample"
                ? canvasRuntimeResampleSchema.safeParse(raw)
                : proof instanceof RawObservedVisitHours &&
                    raw?.kind === "cumulativeMean"
                  ? canvasRuntimeCumulativeMeanSchema.safeParse(raw)
                  : proof instanceof RawObservedVisitHours &&
                      raw?.kind === "normalizeVisitShare"
                    ? canvasRuntimeNormalizeVisitShareSchema.safeParse(raw)
                    : proof instanceof RawVisitPeriodPair &&
                        raw?.kind === "compareVisitPeriod"
                      ? canvasRuntimeVisitPeriodSchema.safeParse(raw)
                      : canvasTransformSchema.safeParse(raw);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return failCanvasTransform(
        "invalid_transform",
        [...meter.path, ...(first?.path.map(String) ?? [])],
        first?.message ?? "Invalid transform",
      );
    }
    const node = parsed.data;
    if (available.has(node.id))
      failCanvasTransform(
        "invalid_transform",
        [...meter.path, "id"],
        "Duplicate dataset ID",
      );
    const source = resolveNodeInputs(node, available, meter);
    verifyCanvasInputs(source, verifiedInputs, meter);
    const depth =
      Math.max(0, ...source.map((dataset) => depths.get(dataset.id) ?? 0)) + 1;
    if (depth > CANVAS_TRANSFORM_LIMITS.depth)
      failCanvasTransform(
        "budget",
        meter.path,
        "Transform dependency depth exceeded",
      );
    const key = proof ? undefined : sharedStepKey(node);
    const same = key === undefined ? undefined : shared.get(key);
    const table = same
      ? { ...same, id: node.id }
      : evaluateCanvasNode(
          node,
          source,
          meter,
          issues,
          proof,
          sameNativeSource,
          appendOrigins,
        );
    if (key !== undefined && !same) shared.set(key, table);
    if (
      appendOrigins &&
      preservesCanvasAppendRows(node.kind) &&
      source.length === 1
    ) {
      const origin = appendOrigins.get(source[0]!);
      if (origin) appendOrigins.set(table, origin);
    }
    // Only these existing operations preserve row occurrences of that same
    // native input. This request-local permission does not travel as metadata.
    if (
      preservesCanvasAppendRows(node.kind) &&
      source.length === 1 &&
      sameNativeSource.has(source[0]!) &&
      nativeVisitCountColumns(table.columns)
    )
      sameNativeSource.add(table);
    available.set(node.id, table);
    depths.set(node.id, depth);
  }
  for (const [index, raw] of transforms.entries()) {
    if (live && !live.has(raw.id)) continue;
    try {
      evaluateStep(index, raw);
    } catch (error) {
      if (!isolateNodeFailures || !(error instanceof CanvasTransformFailure))
        throw error;
      if (error.issue.code === "aborted") throw error;
      if (issues.length < CANVAS_TRANSFORM_LIMITS.issues)
        issues.push(error.issue);
      // No placeholder: a consumer of this missing output is itself blocked;
      // other outputs still evaluate against the SAME verifier and work meter.
    }
  }
  return { ok: true, datasets: available, issues };
}

export type InternalCanvasNodeOutcome =
  | {
      readonly status: "success" | "partial";
      readonly dataset: TypedDataset;
    }
  | {
      readonly status: "failed";
      readonly code: string;
      readonly issue?: CanvasTransformIssue;
    }
  | { readonly status: "blocked"; readonly dependencyId: string }
  | { readonly status: "skipped" };

/** A3 provenance stays descriptive. Demand admits a scalar only after the
 * compiled authorized source and the actual returned shape agree. */
function verifyDemandScalarAlign(
  source: readonly DatasetTable[],
  meter: CanvasTransformMeter,
) {
  const first = source[0]?.metadata.window;
  if (
    !first ||
    source.length !== 2 ||
    source.some((table) => {
      const { window, factSource, completeness, precision, grain } =
        table.metadata;
      return (
        !window ||
        window.fromMs !== first.fromMs ||
        window.toMs !== first.toMs ||
        window.timeZone !== first.timeZone ||
        grain !== "visit" ||
        factSource !== "visit" ||
        completeness !== "complete" ||
        precision !== "exact" ||
        table.rows.length !== 1 ||
        table.rows[0]?.key.length !== 0
      );
    })
  )
    failCanvasTransform(
      "incompatible_keys",
      meter.path,
      "Align requires complete exact Visit scalar values in the same reporting window",
    );
}

export interface CanvasDemandStep {
  readonly index: number;
  readonly node: CanvasDemandTransform;
}

function makeDemandTransformEvaluation(signal?: AbortSignal) {
  const makeMeter = makeCanvasTransformMeter(signal);
  const verified = new Set<TypedDataset>();
  const issues: CanvasTransformIssue[] = [];
  return (
    { index, node }: CanvasDemandStep,
    outcomes: ReadonlyMap<string, InternalCanvasNodeOutcome>,
  ): InternalCanvasNodeOutcome => {
    const source: DatasetTable[] = [];
    const meter = makeMeter(index);
    let partial = false;
    try {
      for (const dependencyId of node.inputs) {
        const dependency = outcomes.get(dependencyId);
        if (
          !dependency ||
          (dependency.status !== "success" && dependency.status !== "partial")
        )
          return { status: "blocked", dependencyId };
        source.push(canvasTable(dependency.dataset, meter));
        partial ||= dependency.status === "partial";
      }
      meter.charge(0);
      verifyCanvasInputs(source, verified, meter);
      if (node.kind === "align") verifyDemandScalarAlign(source, meter);
      const dataset = evaluateCanvasNode(node, source, meter, issues);
      return {
        status:
          partial || dataset.metadata.completeness === "partial"
            ? "partial"
            : "success",
        dataset,
      };
    } catch (error) {
      if (!(error instanceof CanvasTransformFailure)) throw error;
      return { status: "failed", code: error.issue.code, issue: error.issue };
    }
  };
}

/** One meter and verifier remain shared over the whole card, including
 * failed branches. A dependency failure is not treated as empty input. */
export function executeInternalDemandedTransforms(
  inputs: ReadonlyMap<string, InternalCanvasNodeOutcome>,
  live: readonly CanvasDemandStep[],
  signal?: AbortSignal,
): ReadonlyMap<string, InternalCanvasNodeOutcome> {
  const outcomes = new Map(inputs);
  const evaluate = makeDemandTransformEvaluation(signal);
  for (const step of live) outcomes.set(step.node.id, evaluate(step, outcomes));
  return outcomes;
}

/** Request-local ready graph for the closed native scalar lane. The compiler
 * proves one row and bounded width for successful nodes, so independent
 * completion order cannot change which transforms exhaust the shared meter. */
export function createInternalReadyCanvasDemand(
  live: readonly CanvasDemandStep[],
  signal?: AbortSignal,
) {
  const outcomes = new Map<string, InternalCanvasNodeOutcome>();
  const evaluate = makeDemandTransformEvaluation(signal);
  const downstream = new Map<string, CanvasDemandStep[]>();
  const remaining = new Map<string, number>();
  for (const step of live) {
    const inputs = new Set(step.node.inputs);
    remaining.set(step.node.id, inputs.size);
    for (const id of inputs) {
      const waiting = downstream.get(id) ?? [];
      waiting.push(step);
      downstream.set(id, waiting);
    }
  }
  return {
    outcomes: outcomes as ReadonlyMap<string, InternalCanvasNodeOutcome>,
    accept(id: string, outcome: InternalCanvasNodeOutcome) {
      if (outcomes.has(id)) return;
      outcomes.set(id, outcome);
      const completed = [id];
      for (let i = 0; i < completed.length; i++) {
        for (const step of downstream.get(completed[i]!) ?? []) {
          const id = step.node.id;
          const pending = remaining.get(id)! - 1;
          remaining.set(id, pending);
          if (pending !== 0) continue;
          outcomes.set(id, evaluate(step, outcomes));
          completed.push(id);
        }
      }
    },
  };
}

export function executeCanvasTransforms(
  inputs: readonly TypedDataset[],
  transforms: readonly CanvasTransform[],
  signal?: AbortSignal,
): CanvasTransformExecution {
  try {
    if (signal?.aborted)
      return failCanvasTransform(
        "aborted",
        ["transforms"],
        "Transform cancelled",
      );
    return run(inputs, transforms, makeCanvasTransformMeter(signal));
  } catch (error) {
    if (error instanceof CanvasTransformFailure)
      return { ok: false, issue: error.issue };
    throw error;
  }
}

/** The card envelope exposes independent successful branches on each side.
 * Their physical evaluation still spends a single shared comparison budget. */
export function executeCanvasCardTransforms(
  current: readonly TypedDataset[],
  reference: readonly TypedDataset[],
  transforms: readonly CanvasTransform[],
  signal?: AbortSignal,
  /** Steps outside this set are not needed by the caller and do not run. */
  live?: ReadonlySet<string>,
) {
  const meter = makeCanvasTransformMeter(signal);
  const steps = live
    ? transforms.filter(({ id }) => live.has(id)).length
    : transforms.length;
  function evaluate(tables: readonly TypedDataset[]) {
    try {
      if (signal?.aborted)
        failCanvasTransform("aborted", ["transforms"], "Transform cancelled");
      const result = run(tables, transforms, meter, undefined, true, live);
      return {
        datasets: [...result.datasets.values()],
        issues: result.issues,
        complete: result.datasets.size === tables.length + steps,
      };
    } catch (error) {
      if (!(error instanceof CanvasTransformFailure)) throw error;
      return { datasets: tables, issues: [error.issue], complete: false };
    }
  }
  return {
    current: evaluate(current),
    reference: reference.length ? evaluate(reference) : undefined,
  };
}

/** Run through the existing Canvas DAG, with only one trusted current query
 * input. This is not a saved operator or an alternate graph executor. */
export function executeInternalScopedMetricDag(
  proof: InternalMetricProof,
  transforms: readonly CanvasRuntimeNode[],
  signal?: AbortSignal,
): CanvasTransformExecution {
  try {
    const meter = makeCanvasTransformMeter(signal);
    meter(0).charge(0);
    return run([proof.table], transforms, meter, proof);
  } catch (error) {
    if (error instanceof CanvasTransformFailure)
      return { ok: false, issue: error.issue };
    throw error;
  }
}

/** Formula/normalization totals and baselines are never derived from the other side. */
export function executeCanvasComparisonTransforms(
  current: readonly TypedDataset[],
  reference: readonly TypedDataset[],
  transforms: readonly CanvasTransform[],
  signal?: AbortSignal,
): {
  readonly current: CanvasTransformExecution;
  readonly reference: CanvasTransformExecution;
} {
  const meter = makeCanvasTransformMeter(signal);
  const execute = (
    tables: readonly TypedDataset[],
  ): CanvasTransformExecution => {
    try {
      return run(tables, transforms, meter);
    } catch (error) {
      if (error instanceof CanvasTransformFailure)
        return { ok: false, issue: error.issue };
      throw error;
    }
  };
  return { current: execute(current), reference: execute(reference) };
}
