import { z } from "zod";

import {
  type DatasetColumn,
  type DatasetMetadata,
  type DatasetRow,
  datasetValue,
  fixedDatasetResourceLabelSchema,
  realtimeOnlineTrendSchema,
  type TypedDataset,
} from "@/lib/analytics/dataset";
import { dataDefinition } from "@/lib/custom-dashboards/contract/definitions";
import type { CanvasDomainReport } from "@/lib/custom-dashboards/contract/domain-reports";

const scalar = z.number().finite().nullable();
const range = z.object({
  from: z.string(),
  to: z.string(),
  timeZone: z.string(),
});
const tableCounts = z.object({
  views: z.number().finite(),
  visitors: z.number().finite(),
  sessions: z.number().finite(),
});
const item = z.object({
  key: z.string(),
  label: z.string(),
  value: scalar,
  counts: tableCounts.optional(),
});
/** Counts every traffic breakdown row carries beside its value. */
const TRAFFIC_COUNT_FIELDS = ["views", "visitors", "sessions"] as const;

/** A breakdown of a traffic figure reads views, visitors and sessions per row. */
function readsTrafficCounts(definitionId: string, shape: string) {
  return shape === "category-series" && definitionId.startsWith("traffic.");
}
const trend = z.array(
  z.object({ timestampMs: z.number().finite(), value: scalar }),
);
const step = z.object({
  stepId: z.string(),
  label: z.string().optional(),
  filterDsl: z.string().optional(),
  index: z.number().int(),
  progression: z.object({
    count: z.number().finite(),
    conversionRate: z.number().finite(),
    stepConversionRate: z.number().finite(),
    dropOffCount: z.number().finite(),
    dropOffRate: z.number().finite(),
  }),
});
const funnel = z.object({
  progressionScope: z.string(),
  steps: z.array(step),
  summary: z.object({
    totalProgressions: z.number().finite(),
    convertedProgressions: z.number().finite(),
    overallConversionRate: z.number().finite(),
    largestDropOffStepIndex: z.number().int().nullable(),
  }),
});
const cohort = z.object({
  granularity: z.string(),
  cohorts: z.array(
    z.object({
      bucket: z.number().finite(),
      size: z.number().finite(),
      periods: z.array(
        z.object({
          index: z.number().finite(),
          visitors: z.number().finite(),
          rate: z.number().finite(),
        }),
      ),
    }),
  ),
});
const row = (
  key: DatasetRow["key"],
  values: DatasetRow["values"],
): DatasetRow => ({ key, values });

function dimension(
  id: string,
  type: DatasetColumn["type"],
  semanticType: string,
  identity = semanticType,
): DatasetColumn {
  return {
    id,
    label: id,
    role: "dimension",
    type,
    semanticType,
    unit: type === "instant" ? "epoch-ms" : null,
    aggregation: null,
    nullable: false,
    dimensionIdentity: identity,
    additivity: "unknown",
  };
}

function measure(
  id: string,
  definition: string,
  rawUnit: string | undefined,
): DatasetColumn {
  const unit =
    rawUnit === "duration-ms" || rawUnit === "latency-ms"
      ? "ms"
      : (rawUnit ?? null);
  const additive = ["traffic.views", "event.count"].includes(definition);
  return {
    id,
    label: id,
    role: "measure",
    type: unit === "count" ? "integer" : "number",
    unit,
    aggregation: definition,
    semanticType: unit === "ms" ? "duration" : unit,
    nullable: true,
    additivity: additive ? "additive" : "non-additive",
  };
}

/**
 * The columns a fixed query produces, from its definition and shape alone.
 * Reads and the editor's static schema share this, so both name, type and
 * describe the same fields. Only the read can upgrade a member-site breakdown
 * to an additive value (it needs the complete returned partition). A traffic
 * breakdown also carries each row's views, visitors and sessions.
 */
export function fixedDatasetColumns(
  definitionId: string,
  shape: string,
  options: {
    readonly dimension?: string;
    readonly sitePartition?: boolean;
    readonly domain?: CanvasDomainReport;
  } = {},
): DatasetColumn[] {
  const { domain } = options;
  const currency =
    domain && domain.kind !== "path"
      ? (domain.convertTo ?? domain.currency)
      : undefined;
  const unit = dataDefinition(definitionId)?.unit;
  const rawValue = measure(
    "value",
    definitionId,
    unit === "currency-minor" && currency ? "currency-minor:" + currency : unit,
  );
  const value =
    unit === "currency-minor"
      ? { ...rawValue, type: "integer" as const }
      : rawValue;
  const pathFields =
    definitionId === "path.edges"
      ? [
          dimension("step", "integer", "path-depth"),
          dimension("source", "string", "path-node"),
          { ...dimension("target", "string", "path-node"), nullable: true },
        ]
      : domain?.kind === "path"
        ? [{ ...dimension("more", "boolean", "path-has-more"), nullable: true }]
        : [];
  switch (shape) {
    case "scalar":
      return [value];
    case "time-series":
      return [dimension("time", "instant", "time-bucket"), value];
    case "category-series":
    case "geo-series": {
      const field = shape === "geo-series" ? "location" : "category";
      return [
        dimension(
          field,
          "string",
          field,
          shape === "geo-series"
            ? "geo.country"
            : domain?.kind === "path"
              ? definitionId + ":" + domain.direction
              : domain
                ? domain.kind + ":" + domain.dimension
                : (options.dimension ?? field),
        ),
        dimension("label", "string", "display-label"),
        options.sitePartition ? { ...value, additivity: "additive" } : value,
        ...pathFields,
        ...(readsTrafficCounts(definitionId, shape)
          ? TRAFFIC_COUNT_FIELDS.map((name) =>
              measure(name, "traffic." + name, "count"),
            )
          : []),
      ];
    }
    case "matrix":
      return [
        dimension("x", "integer", "day-of-week"),
        dimension("y", "integer", "hour-of-day"),
        value,
      ];
    case "ordered-steps":
      return [
        dimension("step", "string", "funnel-step"),
        measure("count", "funnel.step-count", "count"),
        measure("conversion", "funnel.step-conversion", "ratio"),
      ];
    case "cohort-matrix":
      return [
        dimension("cohort", "instant", "cohort-start"),
        dimension("age", "integer", "cohort-age"),
        measure("retention", "retention.cohort-rate", "ratio"),
      ];
    default:
      throw new Error("unsupported_fixed_dataset_shape");
  }
}

export interface FixedDatasetRead {
  readonly definitionId: string;
  readonly shape: string;
  readonly status: string;
  readonly [key: string]: unknown;
}

function providerInfo(value: unknown) {
  const object = z
    .object({
      source: z.enum(["raw", "rollup", "mixed", "mock"]).optional(),
      approximateVisitors: z.boolean().optional(),
      interval: z.string().optional(),
    })
    .safeParse(value);
  return object.success ? object.data : undefined;
}

export function adaptFixedDataset(
  id: string,
  input: FixedDatasetRead,
  reference = false,
  grain?: string,
): TypedDataset {
  const definition = dataDefinition(input.definitionId);
  const storedRange = range.safeParse(
    reference ? input.referenceRange : input.range,
  );
  const timeWindow = storedRange.success
    ? {
        fromMs: Date.parse(storedRange.data.from),
        toMs: Date.parse(storedRange.data.to),
        timeZone: storedRange.data.timeZone,
      }
    : undefined;
  const provider = reference ? input.referenceMeta : input.meta;
  const info = providerInfo(provider);
  const bucketGrain = grain ?? info?.interval;
  const label = !reference
    ? fixedDatasetResourceLabelSchema.safeParse(input.fixedResourceLabel)
    : undefined;
  const realtimeOnlineTrend =
    definition?.realtime && !reference
      ? realtimeOnlineTrendSchema.safeParse(input.realtimeOnlineTrend)
      : undefined;
  // As for Explore and the public API, the provider flag covers visitor
  // estimates only: a fixed read is approximate when it returns a visitor
  // count and exact otherwise. Only a provider that reports no flag at all
  // leaves the precision unknown.
  const readsVisitors =
    input.definitionId.endsWith("visitors") ||
    readsTrafficCounts(input.definitionId, input.shape);
  const facts = {
    id,
    metadata: {
      factSource: definition?.realtime ? "realtime" : "fixed",
      precision:
        info?.approximateVisitors === undefined
          ? "unknown"
          : info.approximateVisitors && readsVisitors
            ? "approximate"
            : "exact",
      completeness:
        input.status === "partial" && reference ? "partial" : "complete",
      provenance: info?.source ?? "fixed",
      ...(timeWindow &&
      Number.isFinite(timeWindow.fromMs) &&
      Number.isFinite(timeWindow.toMs)
        ? { window: timeWindow }
        : {}),
      ...(bucketGrain ? { grain: bucketGrain } : {}),
      ...(realtimeOnlineTrend?.success
        ? { realtimeOnlineTrend: realtimeOnlineTrend.data }
        : {}),
      provider,
      ...(label?.success ? { fixedResourceLabel: label.data } : {}),
    } satisfies DatasetMetadata,
  };
  switch (input.shape) {
    case "scalar": {
      const content = {
        value: datasetValue(
          scalar.parse(reference ? input.referenceValue : input.value),
        ),
      };
      return {
        ...facts,
        kind: "table",
        columns: fixedDatasetColumns(input.definitionId, input.shape),
        rows: [row([], content)],
        totals: content,
        metadata: { ...facts.metadata, totalBasis: "scalar" },
      };
    }
    case "time-series":
      return {
        ...facts,
        kind: "table",
        columns: fixedDatasetColumns(input.definitionId, input.shape),
        rows: trend
          .parse(reference ? input.referencePoints : input.points)
          .map((point) => {
            const time = datasetValue(point.timestampMs);
            return row([time], { time, value: datasetValue(point.value) });
          }),
      };
    case "category-series":
    case "geo-series": {
      const geo = input.shape === "geo-series";
      const data = geo
        ? {
            items: item.array().parse(input.countries),
            dimension: "geo.country",
            truncated: input.truncated === true,
          }
        : z
            .object({
              items: item.array(),
              dimension: z.string(),
              truncated: z.boolean(),
              totalViews: z.number().int().nonnegative().optional(),
            })
            .parse(reference ? input.referenceSeries : input.series);
      const field = geo ? "location" : "category";
      const counts = readsTrafficCounts(input.definitionId, input.shape);
      const shareBasis = reference
        ? input.referenceShareBasis
        : input.shareBasis;
      const sitePartition =
        data.dimension === "site" &&
        !data.truncated &&
        shareBasis === "site-total" &&
        data.items.every(
          (item) =>
            item.value !== null &&
            Number.isSafeInteger(item.value) &&
            item.value >= 0,
        );
      const total = sitePartition
        ? data.items.reduce((sum, item) => sum + BigInt(item.value!), 0n)
        : undefined;
      const totals =
        total === undefined
          ? undefined
          : {
              value: datasetValue(
                total <= BigInt(Number.MAX_SAFE_INTEGER)
                  ? Number(total)
                  : total.toString(),
              ),
            };
      const returned = data.items.reduce(
        (sum, item) => sum + (item.value ?? 0),
        0,
      );
      const denominator =
        ("totalViews" in data ? data.totalViews : undefined) ?? returned;
      const categoryShare: DatasetMetadata["categoryShare"] =
        !geo &&
        (shareBasis === "all-views" ||
          shareBasis === "site-total" ||
          shareBasis === "returned-counts") &&
        Number.isSafeInteger(denominator) &&
        denominator >= returned &&
        denominator > 0 &&
        data.items.every(
          (item) =>
            item.value !== null &&
            Number.isSafeInteger(item.value) &&
            item.value >= 0,
        )
          ? { basis: shareBasis, denominator }
          : undefined;
      return {
        ...facts,
        kind: "table",
        ...(totals ? { totals } : {}),
        metadata: {
          ...facts.metadata,
          completeness: data.truncated ? "partial" : "complete",
          truncated: data.truncated,
          ...(totals
            ? { totalBasis: "computed", additivePartitionFields: ["value"] }
            : {}),
          ...(categoryShare ? { categoryShare } : {}),
          provider: { data: provider, shareBasis },
        },
        columns: fixedDatasetColumns(input.definitionId, input.shape, {
          dimension: data.dimension,
          sitePartition,
        }),
        rows: data.items.map((entry) => {
          const key = datasetValue(entry.key);
          return row([key], {
            [field]: key,
            label: datasetValue(entry.label),
            value: datasetValue(entry.value),
            ...(counts
              ? Object.fromEntries(
                  TRAFFIC_COUNT_FIELDS.map((name) => [
                    name,
                    datasetValue(entry.counts?.[name] ?? null),
                  ]),
                )
              : {}),
          });
        }),
      };
    }
    case "matrix":
      return {
        ...facts,
        kind: "table",
        metadata: {
          ...facts.metadata,
          grain: "day-of-week/hour",
          provider: { data: provider, dayIndex: input.dayIndex },
        },
        columns: fixedDatasetColumns(input.definitionId, input.shape),
        rows: z
          .object({
            day: z.number().int(),
            hour: z.number().int(),
            value: scalar,
          })
          .array()
          .parse(input.cells)
          .map((cell) => {
            const x = datasetValue(cell.day);
            const y = datasetValue(cell.hour);
            return row([x, y], { x, y, value: datasetValue(cell.value) });
          }),
      };
    case "ordered-steps": {
      const business = funnel.parse(input);
      return {
        ...facts,
        kind: "funnel",
        business,
        columns: fixedDatasetColumns(input.definitionId, input.shape),
        rows: business.steps.map((next) => {
          const step = datasetValue(next.stepId);
          return row([step], {
            step,
            count: datasetValue(next.progression.count),
            conversion: datasetValue(next.progression.conversionRate),
          });
        }),
      };
    }
    case "cohort-matrix": {
      const business = cohort.parse(input);
      return {
        ...facts,
        kind: "cohort",
        business,
        metadata: { ...facts.metadata, grain: business.granularity },
        columns: fixedDatasetColumns(input.definitionId, input.shape),
        rows: business.cohorts.flatMap((group) =>
          group.periods.map((period) => {
            const cohort = datasetValue(group.bucket);
            const age = datasetValue(period.index);
            return row([cohort, age], {
              cohort,
              age,
              retention: datasetValue(period.rate),
            });
          }),
        ),
      };
    }
    default:
      throw new Error("unsupported_fixed_dataset_shape");
  }
}
