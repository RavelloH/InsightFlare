import {
  canEqualWeightAverageCanvasColumn,
  type CanvasRuntimeCumulativeMean,
  type CanvasRuntimeNormalizeVisitShare,
  type CanvasRuntimeVisitPeriod,
  type CanvasTransform,
} from "./canvas-transforms-schema";
import {
  applyCanvasNumeric,
  assertCanvasNumericColumn,
  type CanvasTransformMeter,
  canvasValue,
  deriveCanvasTable,
  failCanvasTransform,
  getCanvasColumn,
  makeCanvasRowOrder,
  numericCanvasResult,
  numericCanvasValue,
  requireCompleteCanvasTable,
  sortCanvasRows,
  uniqueCanvasColumns,
} from "./canvas-transforms-support";
import { partitionCanvasRows } from "./canvas-transforms-table";
import { type CanvasNumeric, compareCanvasNumeric } from "./canvas-units";
import {
  type DatasetColumn,
  type DatasetRow,
  type DatasetTable,
  type DatasetValue,
  datasetValue,
  MISSING_DATASET_VALUE,
  NULL_DATASET_VALUE,
  type RawObservedVisitHours,
  rawVisitObservationRow,
  type RawVisitPeriodPair,
} from "./dataset";

const number = (value: number): CanvasNumeric => ({ kind: "float", value });
const cell = (value: number): DatasetValue => ({ kind: "value", value });

function numericComparison(
  a: CanvasNumeric,
  b: CanvasNumeric,
  meter: CanvasTransformMeter,
) {
  meter.charge(1);
  const compared = compareCanvasNumeric(a, b);
  return compared.ok
    ? compared.value
    : failCanvasTransform(
        "precision",
        meter.path,
        "Numeric comparison loses precision",
      );
}
function append(
  rows: DatasetRow[],
  row: DatasetRow,
  fieldId: string,
  value: DatasetValue,
) {
  rows.push({ key: row.key, values: { ...row.values, [fieldId]: value } });
}

function planWindowColumns(
  node: Extract<CanvasTransform, { kind: "window" }>,
  input: Pick<DatasetTable, "columns">,
  meter: Pick<CanvasTransformMeter, "path">,
) {
  const p = node.params;
  const field = getCanvasColumn(input, p.fieldId, meter);
  const summing =
    p.operation === "rollingSum" || p.operation === "cumulativeSum";
  if (summing && field.additivity !== "additive") {
    failCanvasTransform(
      "unsupported_shape",
      meter.path,
      "Window sums require an additive metric",
    );
  }
  const averaging =
    p.operation === "rollingAvg" || p.operation === "cumulativeAvg";
  if (!["rank", "lag", "lead"].includes(p.operation))
    assertCanvasNumericColumn(field, meter);
  if (averaging && !canEqualWeightAverageCanvasColumn(field)) {
    failCanvasTransform(
      "unsupported_shape",
      meter.path,
      "Window averages require an additive metric or per-row count; compute weighted ratios with rollingSum or cumulativeSum and a formula step",
    );
  }
  const { equalWeightAverageable: _equalWeightAverageable, ...baseField } =
    field;
  const shifted = p.operation === "lag" || p.operation === "lead";
  const column: DatasetColumn = {
    ...baseField,
    id: p.as,
    role: "measure",
    nullable: true,
    aggregation: "result:" + p.operation,
    additivity: "non-additive",
    ...(shifted && canEqualWeightAverageCanvasColumn(field)
      ? ({ equalWeightAverageable: true } as const)
      : {}),
    ...(p.operation === "rank"
      ? ({ type: "integer", unit: "count", semanticType: "rank" } as const)
      : p.operation === "rateOfChange"
        ? ({
            type: field.type === "decimal" ? "decimal" : "number",
            unit: "ratio",
            semanticType: "ratio",
          } as const)
        : p.operation === "rollingAvg" || p.operation === "cumulativeAvg"
          ? ({ type: field.type === "decimal" ? "decimal" : "number" } as const)
          : {}),
  };
  const columns = [...input.columns, column];
  uniqueCanvasColumns(columns, meter);
  for (const id of p.partitionBy) getCanvasColumn(input, id, meter);
  for (const { fieldId } of p.order) getCanvasColumn(input, fieldId, meter);
  if (p.gap === "contiguous") {
    if (
      getCanvasColumn(input, p.order[0]!.fieldId, meter).type !== "instant" ||
      getCanvasColumn(input, p.bucketEndField!, meter).type !== "instant"
    ) {
      failCanvasTransform(
        "incompatible_keys",
        meter.path,
        "Contiguous windows require exact calendar bucket boundaries",
      );
    }
  }
  return { field, columns };
}

export function windowCanvasRows(
  node: Extract<CanvasTransform, { kind: "window" }>,
  input: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  requireCompleteCanvasTable(input, meter);
  const p = node.params;
  const { field, columns } = planWindowColumns(node, input, meter);
  meter.reserve(input.rows.length, columns.length);
  const partitions = partitionCanvasRows(input, p.partitionBy, meter);
  const compare = makeCanvasRowOrder(input, p.order, meter);
  const rows: DatasetRow[] = [];
  for (const partition of partitions.values()) {
    const ordered = sortCanvasRows(partition.rows, compare);
    const runs: number[] = [];
    let run = 0;
    let previousEnd: number | undefined;
    let running: CanvasNumeric | null = null;
    let runningCount = 0;
    let cumulativeAbsence: DatasetValue | undefined;
    let denseRank = 0;
    let rank = 0;
    function bounds(row: DatasetRow): readonly [number, number] {
      const start = canvasValue(row, p.order[0]!.fieldId);
      const end = canvasValue(row, p.bucketEndField!);
      if (
        !input.metadata.window ||
        start.kind !== "value" ||
        end.kind !== "value" ||
        typeof start.value !== "number" ||
        typeof end.value !== "number" ||
        !Number.isSafeInteger(start.value) ||
        !Number.isSafeInteger(end.value) ||
        end.value <= start.value ||
        start.value < input.metadata.window.fromMs ||
        end.value > input.metadata.window.toMs
      ) {
        return failCanvasTransform(
          "incompatible_keys",
          meter.path,
          "Contiguous windows require exact calendar bucket boundaries",
        );
      }
      return [start.value, end.value];
    }
    if (p.gap === "contiguous") {
      for (const row of ordered) {
        const [start, end] = bounds(row);
        if (previousEnd !== undefined && previousEnd > start) {
          failCanvasTransform(
            "non_unique_key",
            meter.path,
            "Overlapping or duplicate time buckets",
          );
        }
        if (previousEnd !== start) run++;
        previousEnd = end;
        runs.push(run);
      }
    }
    for (const [index, row] of ordered.entries()) {
      meter.charge(1);
      if (p.operation === "rank") {
        if (index === 0 || compare(ordered[index - 1]!, row) !== 0) {
          rank = index + 1;
          denseRank++;
        }
        append(
          rows,
          row,
          p.as,
          cell(
            p.ties === "ordinal"
              ? index + 1
              : p.ties === "dense"
                ? denseRank
                : rank,
          ),
        );
        continue;
      }
      if (index > 0 && compare(ordered[index - 1]!, row) === 0) {
        failCanvasTransform(
          "non_unique_key",
          meter.path,
          "Window order must uniquely identify rows within each partition",
        );
      }
      const sameRun = (i: number) =>
        i >= 0 &&
        i < ordered.length &&
        (p.gap === "availableOnly" || runs[i] === runs[index]);
      if (["lag", "lead", "difference", "rateOfChange"].includes(p.operation)) {
        const neighborIndex =
          index + (p.operation === "lead" ? 1 : -1) * (p.offset ?? 1);
        const neighbor = sameRun(neighborIndex) && ordered[neighborIndex];
        if (!neighbor) {
          append(rows, row, p.as, MISSING_DATASET_VALUE);
          continue;
        }
        const other = canvasValue(neighbor, field.id);
        if (p.operation === "lag" || p.operation === "lead") {
          append(rows, row, p.as, other);
          continue;
        }
        const current = canvasValue(row, field.id);
        if (current.kind !== "value" || other.kind !== "value") {
          append(
            rows,
            row,
            p.as,
            current.kind === "missing" || other.kind === "missing"
              ? MISSING_DATASET_VALUE
              : NULL_DATASET_VALUE,
          );
          continue;
        }
        const old = numericCanvasValue(other, meter)!;
        const diff = applyCanvasNumeric(
          "-",
          numericCanvasValue(current, meter)!,
          old,
          meter,
        )!;
        const result =
          p.operation === "rateOfChange"
            ? applyCanvasNumeric("/", diff, old, meter)
            : diff;
        append(
          rows,
          row,
          p.as,
          result ? numericCanvasResult(result) : NULL_DATASET_VALUE,
        );
        continue;
      }
      if (p.operation === "cumulativeSum" || p.operation === "cumulativeAvg") {
        // Contiguous-mode cumulative sums restart only at a declared bucket gap.
        // An explicit absent observation does not silently start a new total.
        if (!sameRun(index - 1)) {
          running = null;
          runningCount = 0;
          cumulativeAbsence = undefined;
        }
        const original = canvasValue(row, field.id);
        if (original.kind !== "value") {
          if (!cumulativeAbsence || original.kind === "missing")
            cumulativeAbsence = original;
        }
        if (cumulativeAbsence) {
          append(rows, row, p.as, cumulativeAbsence);
          continue;
        }
        const current = numericCanvasValue(original, meter)!;
        running = running
          ? applyCanvasNumeric("+", running, current, meter)
          : current;
        runningCount++;
        const total =
          running && p.operation === "cumulativeAvg"
            ? applyCanvasNumeric("/", running, number(runningCount), meter)
            : running;
        append(
          rows,
          row,
          p.as,
          total ? numericCanvasResult(total) : NULL_DATASET_VALUE,
        );
        continue;
      }
      const frame = p.frame!;
      let sum: CanvasNumeric | null = null;
      let seen = 0;
      let absent: DatasetValue | undefined;
      for (let i = index; i > index - frame && sameRun(i); i--) {
        const observed = canvasValue(ordered[i]!, field.id);
        meter.charge(1);
        if (observed.kind !== "value") {
          if (!absent || observed.kind === "missing") absent = observed;
          continue;
        }
        const value = numericCanvasValue(observed, meter)!;
        sum = sum ? applyCanvasNumeric("+", sum, value, meter) : value;
        seen++;
      }
      if (absent) append(rows, row, p.as, absent);
      else if (!sum || (seen < frame && p.warmup === "null"))
        append(rows, row, p.as, NULL_DATASET_VALUE);
      else {
        const result =
          p.operation === "rollingAvg"
            ? applyCanvasNumeric("/", sum, number(seen), meter)
            : sum;
        append(
          rows,
          row,
          p.as,
          result ? numericCanvasResult(result) : NULL_DATASET_VALUE,
        );
      }
    }
  }
  return deriveCanvasTable(node.id, input, columns, rows, {
    totals: input.totals,
  });
}

/** Dividing exact safe integers is exact in binary only if the reduced
 * denominator is a power of two. The original denominator must be positive. */
function hasExactIntegerQuotient(sum: number, count: number): boolean {
  while (count % 2 === 0) count /= 2;
  return sum % count === 0;
}

export function coveredVisitPrefixColumns(
  input: readonly DatasetColumn[],
  views: DatasetColumn,
): readonly DatasetColumn[] {
  return [
    ...input,
    {
      ...views,
      id: "prefixViews",
      label: "Stored views in prefix",
      aggregation: "prefix:sum",
      additivity: "non-additive",
    },
    {
      ...views,
      id: "prefixBuckets",
      label: "Actual hour buckets in prefix",
      aggregation: "prefix:count",
      additivity: "non-additive",
      semanticType: "time-bucket-count",
    },
    {
      ...views,
      id: "prefixMeanViews",
      label: "Mean stored views per actual hour bucket",
      type: "number",
      unit: "views-per-bucket",
      aggregation: "prefix:mean",
      additivity: "non-additive",
      semanticType: "visit.views-per-bucket",
    },
  ];
}

export function cumulativeObservedVisitMean(
  node: CanvasRuntimeCumulativeMean,
  input: DatasetTable,
  hours: NonNullable<ReturnType<RawObservedVisitHours["hoursFor"]>>,
  meter: CanvasTransformMeter,
): DatasetTable {
  const views = getCanvasColumn(input, "views", meter);
  const columns = coveredVisitPrefixColumns(input.columns, views);
  uniqueCanvasColumns(columns, meter);
  meter.reserve(hours.length, columns.length);
  let sum = 0;
  let roundedQuotients = 0;
  const rows = hours.map((hour, i) => {
    meter.charge(1);
    const add = hour.views ?? 0;
    if (add > Number.MAX_SAFE_INTEGER - sum)
      return failCanvasTransform(
        "precision",
        [...meter.path, "params", "frame"],
        "Stored prefix views exceed the exact integer bound",
      );
    sum += add;
    const count = i + 1;
    if (!hasExactIntegerQuotient(sum, count)) roundedQuotients++;
    const original = rawVisitObservationRow(hour);
    return {
      ...original,
      values: {
        ...original.values,
        prefixViews: datasetValue(sum),
        prefixBuckets: datasetValue(count),
        prefixMeanViews: datasetValue(sum / count),
      },
    };
  });
  const derived = deriveCanvasTable(node.id, input, columns, rows);
  return {
    ...derived,
    metadata: {
      ...derived.metadata,
      precision: roundedQuotients ? "approximate" : "exact",
      prefixMean: {
        kind: "stored-visit-hour-prefix",
        ...node.params,
        roundedQuotients,
      },
    },
  };
}

/** Uses the same arithmetic/meter as normalize, but the report total comes
 * only from this sealed exhaustive source and never enters reusable totals. */
export function normalizeCoveredVisitShare(
  node: CanvasRuntimeNormalizeVisitShare,
  input: DatasetTable,
  hours: NonNullable<ReturnType<RawObservedVisitHours["hoursFor"]>>,
  meter: CanvasTransformMeter,
): DatasetTable {
  const views = getCanvasColumn(input, "views", meter);
  const columns: readonly DatasetColumn[] = [
    ...input.columns,
    {
      ...views,
      id: "shareOfReportViews",
      label: "Share of report stored views",
      type: "number",
      unit: "ratio",
      aggregation: "report:share",
      additivity: "non-additive",
      semanticType: "ratio",
      nullable: true,
    },
  ];
  uniqueCanvasColumns(columns, meter);
  meter.reserve(hours.length, columns.length);
  let total = 0;
  for (const { views: observed } of hours) {
    meter.charge(1);
    const add = observed ?? 0;
    if (add > Number.MAX_SAFE_INTEGER - total)
      return failCanvasTransform(
        "precision",
        [...meter.path, "params", "basis"],
        "Stored report views exceed the exact integer bound",
      );
    total += add;
  }
  let roundedQuotients = 0;
  const rows = hours.map((hour) => {
    const original = rawVisitObservationRow(hour);
    const numerator = hour.views ?? 0;
    const ratio =
      total > 0
        ? applyCanvasNumeric("/", number(numerator), number(total), meter)
        : null;
    if (total > 0 && !hasExactIntegerQuotient(numerator, total))
      roundedQuotients++;
    return {
      ...original,
      values: {
        ...original.values,
        shareOfReportViews: ratio
          ? numericCanvasResult(ratio)
          : NULL_DATASET_VALUE,
      },
    };
  });
  const derived = deriveCanvasTable(node.id, input, columns, rows);
  return {
    ...derived,
    metadata: {
      ...derived.metadata,
      precision: roundedQuotients ? "approximate" : "exact",
      storedVisitShare: {
        kind: "stored-visit-hour-share",
        basis: node.params.basis,
        reportViews: total,
        denominator: total === 0 ? "zero" : "positive",
        roundedQuotients,
      },
    },
  };
}

export function coveredVisitPeriodColumns(
  input: readonly DatasetColumn[],
  field: DatasetColumn,
): readonly DatasetColumn[] {
  return [
    ...input,
    {
      ...field,
      id: "deltaViews",
      label: "Change in stored views",
      aggregation: "period:delta",
    },
    {
      ...field,
      id: "relativeChange",
      label: "Relative change",
      type: "number",
      unit: "ratio",
      nullable: true,
      semanticType: "ratio",
      aggregation: "period:relative",
    },
    {
      ...field,
      id: "baselineIndex",
      label: "Previous period = 100",
      type: "number",
      unit: "index",
      nullable: true,
      semanticType: "index",
      aggregation: "period:index",
    },
  ];
}

export function compareCoveredVisitPeriods(
  node: CanvasRuntimeVisitPeriod,
  input: DatasetTable,
  pair: NonNullable<ReturnType<RawVisitPeriodPair["valuesFor"]>>,
  meter: CanvasTransformMeter,
): DatasetTable {
  const field = getCanvasColumn(input, "currentViews", meter);
  const columns = coveredVisitPeriodColumns(input.columns, field);
  uniqueCanvasColumns(columns, meter);
  meter.reserve(1, columns.length);
  const { current, previous } = pair;
  const delta = current.views - previous.views; // both nonnegative safe integers.
  const baseline = previous.views;
  if (baseline > 0 && current.views > Math.floor(Number.MAX_SAFE_INTEGER / 100))
    return failCanvasTransform(
      "precision",
      [...meter.path, "params", "basis"],
      "Stored Visit index exceeds the safe calculation bound",
    );
  const scaled = baseline > 0 ? current.views * 100 : 0;
  const compare = (n: number) => {
    const quotient =
      baseline > 0
        ? applyCanvasNumeric("/", number(n), number(baseline), meter)
        : null;
    return quotient ? numericCanvasResult(quotient) : NULL_DATASET_VALUE;
  };
  const roundedQuotients =
    baseline > 0
      ? [delta, scaled].filter((n) => !hasExactIntegerQuotient(n, baseline))
          .length
      : 0;
  const output = deriveCanvasTable(node.id, input, columns, [
    {
      key: [],
      values: {
        ...input.rows[0]!.values,
        deltaViews: datasetValue(delta),
        relativeChange: compare(delta),
        baselineIndex: compare(scaled),
      },
    },
  ]);
  return {
    ...output,
    metadata: {
      ...output.metadata,
      precision: roundedQuotients ? "approximate" : "exact",
      visitPeriodComparison: {
        kind: "stored-visit-equal-elapsed",
        current: current.window,
        previous: previous.window,
        baseline: baseline > 0 ? "positive" : "zero",
        roundedQuotients,
      },
    },
  };
}

function planNormalizeColumns(
  node: Extract<CanvasTransform, { kind: "normalize" }>,
  input: Pick<DatasetTable, "columns">,
  meter: Pick<CanvasTransformMeter, "path">,
) {
  const p = node.params;
  const field = getCanvasColumn(input, p.fieldId, meter);
  assertCanvasNumericColumn(field, meter);
  if (p.method === "percentOfTotal" && field.additivity !== "additive") {
    failCanvasTransform(
      "unsupported_shape",
      meter.path,
      "Percent of total requires an additive field",
    );
  }
  const { equalWeightAverageable: _equalWeightAverageable, ...baseField } =
    field;
  const column: DatasetColumn = {
    ...baseField,
    id: p.as,
    type: field.type === "decimal" ? "decimal" : "number",
    unit: p.method === "indexBase100" ? null : "ratio",
    role: "measure",
    nullable: true,
    aggregation: "result:" + p.method,
    additivity: "non-additive",
    semanticType: p.method === "indexBase100" ? "index" : "ratio",
  };
  const columns = [...input.columns, column];
  uniqueCanvasColumns(columns, meter);
  for (const id of p.partitionBy) getCanvasColumn(input, id, meter);
  for (const { fieldId } of p.order ?? [])
    getCanvasColumn(input, fieldId, meter);
  return { field, columns };
}

export function normalizeCanvasRows(
  node: Extract<CanvasTransform, { kind: "normalize" }>,
  input: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  requireCompleteCanvasTable(input, meter);
  const p = node.params;
  const { field, columns } = planNormalizeColumns(node, input, meter);
  meter.reserve(input.rows.length, columns.length);
  const groups = partitionCanvasRows(input, p.partitionBy, meter);
  const rows: DatasetRow[] = [];
  for (const group of groups.values()) {
    let min: CanvasNumeric = number(0);
    let total: CanvasNumeric | null = null;
    if (p.method === "minMax") {
      const valid = group.rows
        .map((row) => numericCanvasValue(canvasValue(row, field.id), meter))
        .filter((value): value is CanvasNumeric => value !== null);
      if (valid.length) {
        let max = (min = valid[0]!);
        for (const value of valid.slice(1)) {
          if (numericComparison(value, max, meter) > 0) max = value;
          if (numericComparison(value, min, meter) < 0) min = value;
        }
        total = applyCanvasNumeric("-", max, min, meter);
      }
    } else if (p.method === "percentOfTotal") {
      const authoritative = input.totals?.[field.id];
      if (
        !input.metadata.totalBasis ||
        !authoritative ||
        authoritative.kind !== "value"
      ) {
        failCanvasTransform(
          "incomplete_data",
          meter.path,
          "An independently computed total is required",
        );
      }
      total = numericCanvasValue(authoritative!, meter);
      if (!total || numericComparison(total, number(0), meter) <= 0)
        total = null;
    } else {
      const compare = makeCanvasRowOrder(input, p.order!, meter);
      const ordered = sortCanvasRows(group.rows, compare);
      if (ordered.length > 1 && compare(ordered[0]!, ordered[1]!) === 0) {
        failCanvasTransform(
          "non_unique_key",
          meter.path,
          "Index baseline is ambiguous",
        );
      }
      const first = ordered[0];
      total = first
        ? numericCanvasValue(canvasValue(first, field.id), meter)
        : null;
    }
    for (const row of group.rows) {
      const original = canvasValue(row, field.id);
      const value = numericCanvasValue(original, meter);
      if (!value) {
        append(rows, row, p.as, original);
        continue;
      }
      if (
        p.method === "percentOfTotal" &&
        numericComparison(value, number(0), meter) < 0
      ) {
        failCanvasTransform(
          "unsupported_shape",
          meter.path,
          "Composition shares require nonnegative values",
        );
      }
      const numerator =
        p.method === "minMax"
          ? applyCanvasNumeric("-", value, min, meter)
          : value;
      let result =
        numerator && total
          ? applyCanvasNumeric("/", numerator, total, meter)
          : null;
      if (result && p.method === "indexBase100")
        result = applyCanvasNumeric("*", result, number(100), meter);
      append(
        rows,
        row,
        p.as,
        result ? numericCanvasResult(result) : NULL_DATASET_VALUE,
      );
    }
  }
  return deriveCanvasTable(node.id, input, columns, rows, {
    totals: input.totals,
  });
}

/** Declared columns and field constraints only. Actual order ties, bucket
 * continuity, denominator proof, and numeric precision belong to execution. */
export function inferCanvasWindowColumns(
  node: Extract<CanvasTransform, { kind: "window" | "normalize" }>,
  input: Pick<DatasetTable, "columns">,
  location: Pick<CanvasTransformMeter, "path">,
): readonly DatasetColumn[] {
  return node.kind === "window"
    ? planWindowColumns(node, input, location).columns
    : planNormalizeColumns(node, input, location).columns;
}
