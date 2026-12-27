import { zonedIntervalBuckets } from "./calendar-buckets";
import {
  CANVAS_TRANSFORM_LIMITS,
  type CanvasTransform,
  coarserTimeIntervals,
} from "./canvas-transforms-schema";
import {
  type CanvasTransformMeter,
  canvasValue,
  deriveCanvasTable,
  failCanvasTransform,
  getCanvasColumn,
  preserveCanvasTotalProof,
  requireCompleteCanvasTable,
} from "./canvas-transforms-support";
import {
  createDatasetKey,
  type DatasetColumn,
  type DatasetRow,
  type DatasetTable,
  type DatasetTimeInterval,
  type DatasetValue,
  datasetValue,
  NULL_DATASET_VALUE,
} from "./dataset";

type Operation<K extends CanvasTransform["kind"]> = Extract<
  CanvasTransform,
  { kind: K }
>;
type Location = Pick<CanvasTransformMeter, "path">;
type Columns = Pick<DatasetTable, "columns">;

function timeColumn(input: Columns, fieldId: string, location: Location) {
  const column = getCanvasColumn(input, fieldId, location);
  const { timeInterval } = column;
  if (column.type !== "instant" || !timeInterval)
    return failCanvasTransform(
      "incompatible_keys",
      location.path,
      "Expected the time field of a query with an interval",
    );
  return { ...column, timeInterval };
}

function calendar(
  input: DatasetTable,
  interval: DatasetTimeInterval,
  meter: CanvasTransformMeter,
) {
  const { window } = input.metadata;
  if (!window)
    return failCanvasTransform(
      "incompatible_keys",
      meter.path,
      "Calendar periods need a report window",
    );
  const { buckets, truncated } = zonedIntervalBuckets({
    ...window,
    interval,
    maxBuckets: CANVAS_TRANSFORM_LIMITS.rows,
  });
  if (truncated)
    return failCanvasTransform(
      "budget",
      meter.path,
      "The report window has too many periods",
    );
  meter.charge(buckets.length);
  return buckets;
}

/** The time key of a group that rounds it to a longer calendar period. */
export function coarserTimeColumn(
  node: Operation<"group">,
  input: Columns,
  location: Location,
): DatasetColumn | undefined {
  const { time } = node.params;
  if (!time) return undefined;
  const column = timeColumn(input, time.fieldId, location);
  if (!coarserTimeIntervals(column.timeInterval).includes(time.interval))
    return failCanvasTransform(
      "incompatible_keys",
      location.path,
      "Results can only be combined into longer periods that contain them",
    );
  return { ...column, timeInterval: time.interval };
}

/** Moves every row to the start of its longer period. Calendar periods nest,
 * so a row is never shared between two of them. */
export function coarsenCanvasTime(
  node: Operation<"group">,
  input: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  const { time } = node.params;
  if (!time) return input;
  coarserTimeColumn(node, input, meter);
  const buckets = calendar(input, time.interval, meter);
  const startOf = (value: DatasetValue): DatasetValue => {
    if (value.kind !== "value") return value;
    let low = 0;
    let high = buckets.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (buckets[middle]!.startMs <= Number(value.value)) low = middle + 1;
      else high = middle;
    }
    const bucket = buckets[low - 1];
    return bucket && Number(value.value) < bucket.endExclusiveMs
      ? datasetValue(bucket.startMs)
      : failCanvasTransform(
          "incompatible_keys",
          meter.path,
          "A time lies outside the report window",
        );
  };
  meter.charge(input.rows.length);
  return {
    ...input,
    rows: input.rows.map((row) => ({
      ...row,
      values: {
        ...row.values,
        [time.fieldId]: startOf(canvasValue(row, time.fieldId)),
      },
    })),
  };
}

export function gapFillColumns(
  node: Operation<"gapFill">,
  input: Columns,
  location: Location,
): readonly DatasetColumn[] {
  const { timeField, missing } = node.params;
  timeColumn(input, timeField, location);
  if (missing === "empty") return input.columns;
  // An estimate is no observation: it cannot be added up or recombined.
  return input.columns.map((column) => {
    if (column.role === "dimension") return column;
    const {
      measuredField: _measuredField,
      equalWeightAverageable: _equalWeightAverageable,
      ...rest
    } = column;
    return {
      ...rest,
      type:
        missing === "linear" && column.type === "integer"
          ? "number"
          : column.type,
      nullable: true,
      additivity: "non-additive",
    };
  });
}

const numberOf = (row: DatasetRow, id: string) => {
  const value = canvasValue(row, id);
  return value.kind === "value" ? Number(value.value) : undefined;
};

/** Adds a row for each period without one, for every series in the result.
 * The query must have read its whole window, so an absent period had no rows
 * at all: counts and sums are zero there, and averages have no value. The
 * other choices estimate from neighbours and are marked as approximate. */
export function gapFillCanvasRows(
  node: Operation<"gapFill">,
  input: DatasetTable,
  meter: CanvasTransformMeter,
): DatasetTable {
  requireCompleteCanvasTable(input, meter);
  const { timeField, missing } = node.params;
  const columns = gapFillColumns(node, input, meter);
  const { timeInterval } = timeColumn(input, timeField, meter);
  const proof = input.metadata.observedPeriods;
  if (!proof)
    return failCanvasTransform(
      "unsupported_shape",
      [...meter.path, "inputs"],
      "Periods can only be filled in directly after their query",
    );
  const buckets = calendar(input, timeInterval, meter);
  const position = new Map(buckets.map(({ startMs }, i) => [startMs, i]));
  const dimensions = input.columns.filter(({ role }) => role === "dimension");
  const measures = input.columns.filter(({ role }) => role === "measure");
  const others = dimensions.filter(({ id }) => id !== timeField);
  const series = new Map<
    string,
    { first?: DatasetRow; rows: (DatasetRow | undefined)[] }
  >();
  if (!others.length)
    series.set(createDatasetKey([]), { rows: Array(buckets.length) });
  for (const row of input.rows) {
    const time = canvasValue(row, timeField);
    const index =
      time.kind === "value" ? position.get(Number(time.value)) : undefined;
    if (index === undefined)
      return failCanvasTransform(
        "incompatible_keys",
        meter.path,
        "A time is not the start of a period in the report window",
      );
    const key = createDatasetKey(others.map(({ id }) => canvasValue(row, id)));
    let own = series.get(key);
    if (!own) series.set(key, (own = { rows: Array(buckets.length) }));
    if (own.rows[index])
      return failCanvasTransform(
        "non_unique_key",
        meter.path,
        "Two rows have the same period and series",
      );
    own.first ??= row;
    own.rows[index] = row;
  }
  meter.reserve(series.size * buckets.length, columns.length);

  const estimate = (
    column: DatasetColumn,
    before: readonly [number, DatasetRow] | undefined,
    after: readonly [number, DatasetRow] | undefined,
    index: number,
  ): DatasetValue => {
    if (missing === "empty")
      return column.additivity === "additive" || !column.nullable
        ? datasetValue(0)
        : NULL_DATASET_VALUE;
    if (missing === "previous")
      return before ? canvasValue(before[1], column.id) : NULL_DATASET_VALUE;
    if (missing === "next")
      return after ? canvasValue(after[1], column.id) : NULL_DATASET_VALUE;
    const from = before && numberOf(before[1], column.id);
    const to = after && numberOf(after[1], column.id);
    return from === undefined || to === undefined
      ? NULL_DATASET_VALUE
      : datasetValue(
          from +
            ((to - from) * (index - before![0])) / (after![0] - before![0]),
        );
  };
  const rows: DatasetRow[] = [];
  for (const own of series.values()) {
    // The nearest later observation of each period.
    const later: (readonly [number, DatasetRow] | undefined)[] = [];
    for (let i = buckets.length - 1; i >= 0; i--) {
      const row = own.rows[i];
      later[i] = row ? [i, row] : later[i + 1];
    }
    let before: readonly [number, DatasetRow] | undefined;
    for (const [index, bucket] of buckets.entries()) {
      const present = own.rows[index];
      if (present) {
        before = [index, present];
        rows.push(present);
        continue;
      }
      // A period that had not begun when the query ran has no answer yet.
      if (bucket.startMs >= proof.untilMs) continue;
      const values = Object.fromEntries([
        ...dimensions.map(
          ({ id }) =>
            [
              id,
              id === timeField
                ? datasetValue(bucket.startMs)
                : canvasValue(own.first!, id),
            ] as const,
        ),
        ...measures.map(
          (column) =>
            [column.id, estimate(column, before, later[index], index)] as const,
        ),
      ]);
      rows.push({ key: dimensions.map(({ id }) => values[id]!), values });
    }
  }
  if (missing === "empty")
    return deriveCanvasTable(node.id, input, columns, rows, {
      totals: input.totals,
      totalProof: preserveCanvasTotalProof(input),
    });
  const table = deriveCanvasTable(node.id, input, columns, rows);
  return rows.length === input.rows.length
    ? table
    : { ...table, metadata: { ...table.metadata, precision: "approximate" } };
}
