import {
  createDatasetKey,
  type DatasetColumn,
  type DatasetRow,
  type DatasetTable,
  type DatasetValue,
  datasetValue,
  MISSING_DATASET_VALUE,
} from "@/lib/analytics/dataset";
import type { SiteExploreQueryDto } from "@/lib/api-v1/contract/dto/explore";
import type { QueryResultMeta, QueryTime } from "@/lib/edge/analytics/contract";
import type {
  ExploreColumn,
  ExploreResult,
  ExploreRow,
} from "@/lib/edge/analytics/contract/operations/explore";
import type { ExploreStatisticValue } from "@/lib/edge/analytics/contract/operations/explore-statistics";

import {
  CANVAS_STATISTIC_BIN_OUTPUTS,
  CANVAS_STATISTIC_DEFAULT_LABELS,
  CANVAS_STATISTIC_VALUE_OUTPUTS,
  type CanvasStatisticBinSuffix,
  type CanvasStatisticValueSuffix,
} from "./canvas-statistic-labels";

export class CanvasDatasetError extends Error {
  constructor(
    readonly code:
      | "mixed-statistic-grain"
      | "ambiguous-statistic-field"
      | "invalid-explore-result",
    readonly path: string,
  ) {
    super(code);
  }
}

function adaptColumn(
  column: ExploreColumn,
  input: Pick<SiteExploreQueryDto, "measures">,
): DatasetColumn {
  const declared = input.measures.find((measure) => measure.id === column.id);
  const metric = declared?.operation === "metric" ? declared.metric : null;
  const field = column.field;
  const time = column.unit === "epoch-ms";
  const geographic =
    column.role === "dimension" &&
    field?.kind === "visit" &&
    (field.field === "country" ||
      field.field === "region" ||
      field.field === "city")
      ? field.field
      : null;
  const additive =
    !column.statistic &&
    (metric === "views" ||
      metric === "totalDurationMs" ||
      metric === "durationViews" ||
      (declared?.operation === "count" && declared.entity === "event") ||
      (column.operation === "sum" && column.unit !== "minor-unit"));
  return {
    id: column.id,
    label: column.id,
    role: column.role,
    type: time ? "instant" : column.valueType,
    unit: column.unit,
    nullable: column.nullable,
    aggregation: column.statistic ?? metric ?? column.operation ?? null,
    additivity:
      column.role === "dimension"
        ? "unknown"
        : additive
          ? "additive"
          : "non-additive",
    semanticType: time
      ? "time-bucket"
      : (geographic ?? (column.unit === "ms" ? "duration" : column.unit)),
    ...(column.role === "dimension" && field
      ? {
          dimensionIdentity: JSON.stringify(
            field.kind === "property"
              ? [field.kind, field.path, field.valueType]
              : [field.kind, field.field],
          ),
        }
      : {}),
  };
}

function readColumn(row: ExploreRow, column: DatasetColumn): DatasetValue {
  const values = column.role === "dimension" ? row.dimensions : row.measures;
  if (!Object.hasOwn(values, column.id)) return MISSING_DATASET_VALUE;
  return column.role === "dimension"
    ? (row.dimensions[column.id] ?? MISSING_DATASET_VALUE)
    : datasetValue(row.measures[column.id]);
}

type Distribution = Exclude<
  ExploreStatisticValue,
  { operation: NonNullable<ExploreColumn["statistic"]> }
>;
function structured(operation: string): operation is Distribution["operation"] {
  return [
    "histogram",
    "histogram_2d",
    "density",
    "cdf",
    "box_summary",
  ].includes(operation);
}

type StatisticInput = Pick<SiteExploreQueryDto, "measures" | "statistics"> & {
  readonly eventTargets?: readonly unknown[];
};

/** The unit of a statistic's field, as scalar statistic columns carry it. */
function statisticUnit(
  input: StatisticInput,
  field: NonNullable<SiteExploreQueryDto["statistics"]>[number]["field"],
): string | null {
  // Duration is the only numeric field of a visit.
  if (field?.kind === "visit") return "ms";
  return field &&
    "path" in field &&
    field.path === "/amountMinor" &&
    input.eventTargets?.every(
      (target) =>
        typeof target === "object" &&
        target !== null &&
        "name" in target &&
        (target.name === "@purchase" || target.name === "@refund"),
    )
    ? "minor-unit"
    : null;
}

function distributionColumns(
  id: string,
  operation: Distribution["operation"],
  field: string | null,
  yField: string | null,
): DatasetColumn[] {
  // Human, locale-neutral labels; the display layer localizes them.
  const bin = (
    suffix: CanvasStatisticBinSuffix,
    unit = field,
  ): DatasetColumn => ({
    id: id + suffix,
    label:
      CANVAS_STATISTIC_DEFAULT_LABELS[CANVAS_STATISTIC_BIN_OUTPUTS[suffix]],
    role: "dimension",
    type: "interval",
    unit,
    semanticType: "distribution-bin",
    nullable: false,
    aggregation: null,
    additivity: "unknown",
    dimensionIdentity: JSON.stringify(["statistic", id, suffix]),
  });
  const value = (
    suffix: CanvasStatisticValueSuffix,
    type: DatasetColumn["type"],
    unit: string | null = null,
  ): DatasetColumn => ({
    id: id + suffix,
    label:
      CANVAS_STATISTIC_DEFAULT_LABELS[CANVAS_STATISTIC_VALUE_OUTPUTS[suffix]],
    role: "measure",
    type,
    unit,
    semanticType: unit === "ms" ? "duration" : unit,
    nullable: suffix !== "_frequency",
    aggregation: operation,
    additivity: suffix === "_frequency" ? "additive" : "non-additive",
  });
  const frequency = value("_frequency", "integer", "count");
  switch (operation) {
    case "box_summary":
      return (["_lower", "_q1", "_median", "_q3", "_upper"] as const).map(
        (suffix) => value(suffix, "decimal", field),
      );
    case "histogram_2d":
      return [
        bin("_bin_x"),
        bin("_bin_y", yField),
        frequency,
        value("_density", "number"),
      ];
    case "density":
      return [
        bin("_bin"),
        frequency,
        value("_value", "number", field),
        value("_density", "number"),
      ];
    case "cdf":
      return [
        bin("_bin"),
        frequency,
        value("_value", "number", field),
        value("_cumulative_ratio", "number", "ratio"),
      ];
    default:
      return [bin("_bin"), frequency];
  }
}

function distributionRows(
  id: string,
  base: DatasetRow,
  stat: Distribution,
): DatasetRow[] {
  const row = (
    extra: readonly DatasetValue[],
    values: Readonly<Record<string, DatasetValue>>,
  ) => ({
    key: [...base.key, ...extra],
    values: { ...base.values, ...values },
  });
  switch (stat.operation) {
    case "box_summary":
      return [
        row(
          [],
          Object.fromEntries(
            (["lower", "q1", "median", "q3", "upper"] as const).map((key) => [
              id + "_" + key,
              datasetValue(stat[key]),
            ]),
          ),
        ),
      ];
    case "histogram_2d":
      return stat.bins.map((bin) => {
        const x = datasetValue(bin.x);
        const y = datasetValue(bin.y);
        return row([x, y], {
          [id + "_bin_x"]: x,
          [id + "_bin_y"]: y,
          [id + "_frequency"]: datasetValue(bin.count),
          [id + "_density"]: datasetValue(bin.density),
        });
      });
    default:
      return stat.bins.map((bin) => {
        const key = datasetValue(bin.interval);
        return row([key], {
          [id + "_bin"]: key,
          [id + "_frequency"]: datasetValue(bin.count),
          ...(stat.operation === "density"
            ? {
                [id + "_value"]: datasetValue(
                  bin.interval.lower +
                    (bin.interval.upper - bin.interval.lower) / 2,
                ),
                [id + "_density"]: datasetValue(bin.value),
              }
            : {}),
          ...(stat.operation === "cdf"
            ? {
                [id + "_value"]: datasetValue(bin.interval.upper),
                [id + "_cumulative_ratio"]: datasetValue(bin.value),
              }
            : {}),
        });
      });
  }
}

/** Canvas has one row grain per query; use separate queries instead of
 * replicating each grouped scalar or ratio across all distribution bins. */
export function assertCanvasExploreGrain(
  input: Pick<SiteExploreQueryDto, "measures" | "statistics">,
) {
  const statistics = input.statistics ?? [];
  const distribution = statistics.find((stat) => structured(stat.operation));
  if (distribution && (statistics.length !== 1 || input.measures.length !== 0))
    throw new CanvasDatasetError(
      "mixed-statistic-grain",
      "definition.statistics",
    );
  return distribution;
}

function provenAdditiveTotals(
  columns: readonly DatasetColumn[],
  rows: readonly DatasetRow[],
): Readonly<Record<string, DatasetValue>> {
  const totals: Record<string, DatasetValue> = Object.create(null);
  for (const column of columns) {
    if (column.additivity !== "additive") continue;
    let total = 0n;
    let valid = true;
    for (const row of rows) {
      const cell = row.values[column.id];
      const value = cell?.kind === "value" ? cell.value : undefined;
      if (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= 0
      )
        total += BigInt(value);
      else if (typeof value === "string" && /^\d{1,64}$/.test(value))
        total += BigInt(value);
      else {
        valid = false;
        break;
      }
    }
    if (valid)
      totals[column.id] = datasetValue(
        total <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(total)
          : total.toString(),
      );
  }
  return totals;
}
/** Semantic fields from the declared Explore query, independent of returned rows. */
export function canvasExploreColumns(
  input: StatisticInput,
  declared: readonly ExploreColumn[],
): { readonly base: DatasetColumn[]; readonly all: DatasetColumn[] } {
  const distribution = assertCanvasExploreGrain(input);
  const base = declared.map((column) => adaptColumn(column, input));
  const all =
    distribution && structured(distribution.operation)
      ? [
          ...base,
          ...distributionColumns(
            distribution.id,
            distribution.operation,
            statisticUnit(input, distribution.field),
            "y" in distribution ? statisticUnit(input, distribution.y) : null,
          ),
        ]
      : base;
  if (new Set(all.map(({ id }) => id)).size !== all.length)
    throw new CanvasDatasetError(
      "ambiguous-statistic-field",
      "definition.dimensions",
    );
  return { base, all };
}

export function adaptExploreDatasets(
  id: string,
  input: SiteExploreQueryDto,
  result: ExploreResult,
  meta: QueryResultMeta,
): { current: DatasetTable; reference?: DatasetTable } {
  if (input.source !== result.source)
    throw new CanvasDatasetError("invalid-explore-result", "result.source");
  const distribution = assertCanvasExploreGrain(input);
  const { base: baseColumns, all: columns } = canvasExploreColumns(
    input,
    result.columns,
  );
  function table(
    rows: readonly ExploreRow[],
    time: QueryTime,
    reference: boolean,
  ): DatasetTable {
    const statistics = rows.flatMap((row) =>
      row.statistics ? [{ key: row.key, statistics: row.statistics }] : [],
    );
    const converted = rows.flatMap((row) => {
      const base = {
        key: baseColumns
          .filter(({ role }) => role === "dimension")
          .map((column) => readColumn(row, column)),
        values: Object.fromEntries(
          baseColumns.map((column) => [column.id, readColumn(row, column)]),
        ),
      };
      if (!distribution) return [base];
      const stat = row.statistics?.[distribution.id];
      if (
        stat?.operation === distribution.operation &&
        structured(stat.operation)
      )
        return distributionRows(distribution.id, base, stat as Distribution);
      throw new CanvasDatasetError(
        "invalid-explore-result",
        "result.statistics",
      );
    });
    if (
      new Set(converted.map(({ key }) => createDatasetKey(key))).size !==
      converted.length
    )
      throw new CanvasDatasetError("invalid-explore-result", "result.rows");
    const truncated =
      !reference && (result.pagination.hasMore || Boolean(input.page?.cursor));
    // The provider flag's scope is visitor estimates, not a blanket
    // approximation on every selected fact count or statistic.
    const readsVisitors = input.measures.some(
      (measure) =>
        (measure.operation === "metric" && measure.metric === "visitors") ||
        (measure.operation === "count" && measure.entity === "visitor"),
    );
    // A statistic is approximate only when it is estimated from histogram
    // bins; a mean or quantile computed in binary64 is the exact result in
    // floating point and is reported as such.
    const approximate =
      (meta.approximateVisitors && readsVisitors) ||
      statistics.some((row) =>
        Object.values(row.statistics).some(
          (stat) => stat.precision === "histogram-derived",
        ),
      );
    const scalarTotals =
      !distribution &&
      !input.dimensions?.length &&
      converted.length === 1 &&
      !truncated
        ? converted[0]?.values
        : undefined;
    // Complete group results have one bucket per accepted fact, including the
    // explicit null/missing keys. Only additive nonnegative exact integers
    // receive this proof, never distinct identities, rates or a page slice.
    const partitionTotals =
      !reference &&
      !distribution &&
      !truncated &&
      !scalarTotals &&
      converted.length
        ? provenAdditiveTotals(columns, converted)
        : undefined;
    const partitionFields = partitionTotals ? Object.keys(partitionTotals) : [];
    const totals =
      scalarTotals ?? (partitionFields.length ? partitionTotals : undefined);
    return {
      id,
      kind: "table",
      columns,
      rows: converted,
      ...(totals ? { totals } : {}),
      metadata: {
        factSource: input.source,
        precision: approximate ? "approximate" : "exact",
        completeness: reference
          ? "unknown"
          : truncated
            ? "partial"
            : "complete",
        provenance: meta.source,
        window: {
          fromMs: time.range.startMs,
          toMs: time.range.endExclusiveMs,
          timeZone: time.reportingTimeZone,
        },
        grain: input.interval ?? input.grain,
        truncated,
        cursor: reference ? null : result.pagination.nextCursor,
        provider: { query: meta, ...(statistics.length ? { statistics } : {}) },
        ...(scalarTotals
          ? { totalBasis: "scalar" }
          : partitionFields.length
            ? {
                totalBasis: "computed",
                additivePartitionFields: partitionFields,
              }
            : {}),
      },
    };
  }
  return {
    current: table(result.rows, meta.time, false),
    ...(result.comparison
      ? {
          reference: table(
            result.comparison.rows,
            result.comparison.referenceTime,
            true,
          ),
        }
      : {}),
  };
}
