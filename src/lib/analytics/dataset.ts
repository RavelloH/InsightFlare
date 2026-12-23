import { z } from "zod";

export const columnRefSchema = z.strictObject({
  datasetId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  fieldId: z.string().min(1).max(64),
});

export type ColumnRef = z.infer<typeof columnRefSchema>;

/** Boundaries are numeric; the field's semantic type supplies its units. */
export interface DatasetInterval {
  readonly lower: number;
  readonly upper: number;
  readonly upperInclusive: boolean;
}

export type DatasetValue =
  | {
      readonly kind: "value";
      readonly value: string | number | boolean | DatasetInterval;
    }
  | { readonly kind: "null" }
  | { readonly kind: "missing" };

export const MISSING_DATASET_VALUE = { kind: "missing" } as const;
export const NULL_DATASET_VALUE = { kind: "null" } as const;

export type DatasetFieldType =
  | "string"
  | "boolean"
  | "number"
  | "integer"
  | "decimal"
  | "instant"
  | "interval";

export interface DatasetColumn {
  readonly id: string;
  readonly label: string;
  readonly role: "dimension" | "measure";
  readonly type: DatasetFieldType;
  readonly unit: string | null;
  readonly nullable: boolean;
  readonly aggregation: string | null;
  readonly additivity: "additive" | "non-additive" | "unknown";
  readonly semanticType: string | null;
  readonly dimensionIdentity?: string;
}

export interface DatasetRow {
  readonly key: readonly DatasetValue[];
  readonly values: Readonly<Record<string, DatasetValue>>;
}

export interface DatasetWindow {
  readonly fromMs: number;
  readonly toMs: number;
  readonly timeZone: string;
}

export const fixedDatasetResourceLabelSchema = z.object({
  kind: z.enum(["funnel", "goal"]),
  name: z.string().min(1).max(200),
});
export const realtimeOnlineTrendSchema = z.object({
  timeZone: z.string(),
  points: z
    .array(
      z.object({
        timestampMs: z.number().int(),
        value: z.number().int().nonnegative(),
      }),
    )
    .max(25),
});

export interface DatasetMetadata {
  /** Display label from this fixed query's already authorized resource; never an identifier. */
  readonly fixedResourceLabel?: z.output<
    typeof fixedDatasetResourceLabelSchema
  >;
  readonly factSource: "visit" | "event" | "fixed" | "realtime";
  readonly precision: "exact" | "approximate" | "unknown";
  readonly completeness: "complete" | "partial" | "unknown";
  readonly provenance:
    "raw" | "rollup" | "mixed" | "mock" | "fixed" | "derived";
  readonly window?: DatasetWindow;
  readonly grain?: string;
  readonly realtimeOnlineTrend?: z.output<typeof realtimeOnlineTrendSchema>;
  /** Set on the client while the figure follows its realtime channel. */
  readonly realtimeLive?: boolean;
  readonly truncated?: boolean;
  readonly cursor?: string | null;
  readonly provider?: unknown;
  readonly totalBasis?: "independent-query" | "scalar" | "computed";
  readonly additivePartitionFields?: readonly string[];
  /**
   * The whole a ranked breakdown is a share of: every view of the site
   * (`all-views`), every member site (`site-total`), or only the returned
   * rows (`returned-counts`), which is no evidence of a whole population.
   */
  readonly categoryShare?: {
    readonly basis: "returned-counts" | "all-views" | "site-total";
    readonly denominator: number;
  };
}

interface DatasetBase {
  readonly id: string;
  readonly columns: readonly DatasetColumn[];
  readonly rows: readonly DatasetRow[];
  readonly totals?: Readonly<Record<string, DatasetValue>>;
  readonly metadata: DatasetMetadata;
}

export interface DatasetTable extends DatasetBase {
  readonly kind: "table";
}

export interface FunnelDatasetStep {
  readonly stepId: string;
  /** The step name the funnel owner gave it, when there is one. */
  readonly label?: string;
  /**
   * The step's matching rule. Unnamed steps are labelled from it in the
   * viewer's language, the same way the funnel page labels them.
   */
  readonly filterDsl?: string;
  readonly index: number;
  readonly progression: {
    readonly count: number;
    readonly conversionRate: number;
    readonly stepConversionRate: number;
    readonly dropOffCount: number;
    readonly dropOffRate: number;
  };
}

export interface FunnelDataset extends DatasetBase {
  readonly kind: "funnel";
  readonly business: {
    readonly progressionScope: string;
    readonly steps: readonly FunnelDatasetStep[];
    readonly summary: {
      readonly totalProgressions: number;
      readonly convertedProgressions: number;
      readonly overallConversionRate: number;
      readonly largestDropOffStepIndex: number | null;
    };
  };
}

export interface CohortDatasetRow {
  readonly bucket: number;
  readonly size: number;
  readonly periods: readonly {
    readonly index: number;
    readonly visitors: number;
    readonly rate: number;
  }[];
}

export interface CohortDataset extends DatasetBase {
  readonly kind: "cohort";
  readonly business: {
    readonly granularity: string;
    readonly cohorts: readonly CohortDatasetRow[];
  };
}

export type TypedDataset = DatasetTable | FunnelDataset | CohortDataset;

export function datasetValue(
  value: string | number | boolean | DatasetInterval | null | undefined,
): DatasetValue {
  if (value === undefined) return MISSING_DATASET_VALUE;
  if (value === null) return NULL_DATASET_VALUE;
  if (
    typeof value === "number"
      ? !Number.isFinite(value)
      : typeof value === "object" &&
        (!Number.isFinite(value.lower) ||
          !Number.isFinite(value.upper) ||
          value.lower > value.upper)
  )
    throw new Error("invalid_dataset_value");
  return { kind: "value", value };
}

/** Canonical tagged tuple: explicit null, missing and primitive types never alias. */
export function createDatasetKey(key: readonly DatasetValue[]): string {
  return JSON.stringify(
    key.map((cell) => {
      if (cell.kind !== "value") return [cell.kind];
      const { value } = cell;
      if (typeof value === "object") {
        datasetValue(value);
        return ["interval", value.lower, value.upper, value.upperInclusive];
      }
      if (typeof value === "number") {
        datasetValue(value);
        return ["number", Object.is(value, -0) ? "-0" : value];
      }
      return [typeof value, value];
    }),
  );
}

/** Read only own keys so user-authored field IDs cannot read inherited values. */
export function readDatasetValue(
  row: DatasetRow,
  fieldId: string,
): DatasetValue {
  return Object.hasOwn(row.values, fieldId)
    ? (row.values[fieldId] ?? MISSING_DATASET_VALUE)
    : MISSING_DATASET_VALUE;
}
