import { z } from "zod";

import {
  accumulateObservedFixedBands,
  accumulateObservedSessionPageMoments,
  accumulateVisitDurationSamples,
  accumulateVisitSiteMetric,
  finalizeObservedFixedBands,
  finalizeObservedSessionPageMoment,
  finalizeVisitDurationStatistic,
  finalizeVisitSiteMetric,
  isObservedSessionPageMomentField,
  isVisitDurationStatisticField,
  mergeObservedFixedBands,
  mergeObservedSessionPageMoments,
  mergeVisitDurationSamples,
  mergeVisitSiteMetricStates,
  OBSERVED_FIXED_BAND_RECIPES,
  OBSERVED_PAGE_ENTITY_MAX_CANDIDATES,
  OBSERVED_SESSION_PAGE_MOMENT_FIELDS,
  type ObservedFixedBandGrain,
  type ObservedFixedBandState,
  type ObservedSessionPageMoments,
  type ObservedSessionPageMomentState,
  RAW_VISIT_SITE_METRIC_RECIPES,
  type RawVisitPartitionMetric,
  VISIT_DURATION_STATISTIC_FIELDS,
  type VisitDurationSampleAtoms,
  type VisitDurationSampleState,
  type VisitDurationStatisticField,
  type VisitSiteMetricState,
} from "./calculation";
import { normalizeTimeZone } from "./time-zone";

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

export type DatasetTimeInterval = "minute" | "hour" | "day" | "week" | "month";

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
  /** The fact field a measure was calculated from. Two statistics can only be
   * combined when both describe the same one. */
  readonly measuredField?: string;
  /** This measure covers one of the separate parts a pivot split another into.
   * Different parts of one whole never count the same fact. */
  readonly exclusivePart?: { readonly whole: string; readonly part: string };
  /** Each value starts one calendar period of this length. */
  readonly timeInterval?: DatasetTimeInterval;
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
const datasetAnalysisWindowSchema = z
  .strictObject({
    fromMs: z.number().int().refine(Number.isSafeInteger),
    toMs: z.number().int().refine(Number.isSafeInteger),
    timeZone: z
      .string()
      .min(1)
      .max(64)
      .refine((tz) => normalizeTimeZone(tz) === tz),
  })
  .refine(({ fromMs, toMs }) => fromMs < toMs)
  .readonly();

const privateVisitViewsAnalysisBase = z.strictObject({
  version: z.literal(1),
  metric: z.literal("visit.views"),
  unit: z.literal("count"),
  representation: z.literal("integer"),
  side: z.literal("current"),
  report: datasetAnalysisWindowSchema,
  evidence: z
    .strictObject({
      kind: z.literal("report-only"),
      window: datasetAnalysisWindowSchema,
    })
    .readonly(),
  coverage: z.literal("complete"),
  precision: z.literal("exact"),
  population: z.enum(["empty-scope", "no-observations", "observed"]),
  subject: z
    .strictObject({
      kind: z.literal("authorized-site-domain"),
      siteCount: z.number().int().min(0).max(1_000),
    })
    .readonly(),
  reaggregation: z.literal("unavailable"),
});

/** Descriptive only. A decoded value is never a grant, an opaque state
 * handle, or evidence authorizing another reaggregation. */
export const privateVisitViewsAnalysisSchema = z
  .discriminatedUnion("grain", [
    privateVisitViewsAnalysisBase.extend({
      grain: z.literal("site"),
      keys: z
        .strictObject({ field: z.literal("site"), unique: z.literal(true) })
        .readonly(),
      lineage: z.literal("private-raw-query"),
    }),
    privateVisitViewsAnalysisBase.extend({
      grain: z.literal("scalar"),
      keys: z.null(),
      lineage: z.literal("private-state-finalization"),
    }),
  ])
  .refine(
    (value) =>
      value.evidence.window.fromMs === value.report.fromMs &&
      value.evidence.window.toMs === value.report.toMs &&
      value.evidence.window.timeZone === value.report.timeZone &&
      (value.subject.siteCount === 0) === (value.population === "empty-scope"),
  )
  .readonly();

export type PrivateVisitViewsAnalysis = z.output<
  typeof privateVisitViewsAnalysisSchema
>;

function describePrivateRawVisitViews(
  window: DatasetWindow,
  siteCount: number,
  observed: boolean,
): PrivateVisitViewsAnalysis | undefined {
  const parsed = privateVisitViewsAnalysisSchema.safeParse({
    version: 1,
    metric: "visit.views",
    unit: "count",
    representation: "integer",
    side: "current",
    report: window,
    evidence: { kind: "report-only", window },
    coverage: "complete",
    precision: "exact",
    population:
      siteCount === 0
        ? "empty-scope"
        : observed
          ? "observed"
          : "no-observations",
    subject: { kind: "authorized-site-domain", siteCount },
    reaggregation: "unavailable",
    grain: "site",
    keys: { field: "site", unique: true },
    lineage: "private-raw-query",
  });
  return parsed.success ? parsed.data : undefined;
}

export function describeFinalizedPrivateVisitViews(
  source: PrivateVisitViewsAnalysis | undefined,
): PrivateVisitViewsAnalysis | undefined {
  if (source?.grain !== "site") return undefined;
  const parsed = privateVisitViewsAnalysisSchema.safeParse({
    ...source,
    grain: "scalar",
    keys: null,
    lineage: "private-state-finalization",
  });
  return parsed.success ? parsed.data : undefined;
}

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
  /** The rows are every period with facts up to this time, as one query read
   * them. Any derived table loses this, because it may have dropped some. */
  readonly observedPeriods?: { readonly untilMs: number };
  /** Internal result selection, not a complete population or a merge proof. */
  readonly topSelection?: {
    readonly kind: "top-n";
    readonly order: "views-desc";
    readonly tie: "site-id-asc";
    readonly limit: number;
    readonly upstreamRows: number;
    readonly returnedRows: number;
    readonly omittedRows: number;
  };
  /** Counts input row occurrences, never distinct site or population coverage. */
  readonly appendSelection?: {
    readonly kind: "append";
    readonly order: "left-right";
    readonly leftRows: number;
    readonly rightRows: number;
    readonly siteKeyUniqueness: "not-proven";
    readonly population: "unproven";
  };
  /** Conditional statistics over final authorized site rows, not fact filters. */
  readonly conditionalSummary?: {
    readonly kind: "observed-site-qualification";
    readonly phase: "after-site-aggregation";
    readonly minimumViews: number;
    readonly coverage: "measured" | "empty-scope";
  };
  /** Covered D1 observations at read time, not collection or historical completeness. */
  readonly zeroFill?: {
    readonly kind: "stored-visit-absence";
    readonly observedBuckets: number;
    readonly filledBuckets: number;
  };
  /** Closed hour-to-local-day result; never a reusable coverage seal. */
  readonly timeResample?: {
    readonly kind: "stored-visit-hour-to-local-day";
    readonly sourceBuckets: number;
    readonly targetBuckets: number;
  };
  /** Counts the actual UTC bucket occurrences, not elapsed hours. The
   * displayed quotient can round while its integer components stay exact. */
  readonly prefixMean?: {
    readonly kind: "stored-visit-hour-prefix";
    readonly order: "utc-ascending";
    readonly frame: "prefix";
    readonly partition: "authorized-subject";
    readonly basis: "actual-hour-buckets";
    readonly missing: "confirmed-stored-absence";
    readonly roundedQuotients: number;
  };
  /** Describes only the current covered D1 raw report, not a reusable total. */
  readonly storedVisitShare?: {
    readonly kind: "stored-visit-hour-share";
    readonly basis: "whole-covered-report";
    readonly reportViews: number;
    readonly denominator: "positive" | "zero";
    readonly roundedQuotients: number;
  };
  /** Two explicit half-open covered Visit periods; no timestamp/key alignment
   * or reusable authority. The reference denominator is the observed count. */
  readonly visitPeriodComparison?: {
    readonly kind: "stored-visit-equal-elapsed";
    readonly current: DatasetWindow;
    readonly previous: DatasetWindow;
    readonly baseline: "positive" | "zero";
    readonly roundedQuotients: number;
  };
  /** Unpublished private description; never contains runtime proof or raw state. */
  readonly analysis?: PrivateVisitViewsAnalysis;
  /** Display label from this fixed query's already authorized resource; never an identifier. */
  readonly fixedResourceLabel?: z.output<
    typeof fixedDatasetResourceLabelSchema
  >;
  readonly factSource:
    "visit" | "event" | "session" | "visitor" | "fixed" | "realtime";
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

export interface RawVisitObservationInterval {
  readonly startMs: number;
  readonly endExclusiveMs: number;
  readonly utcOffsetSeconds: number;
}
type RawVisitHour = RawVisitObservationInterval & {
  readonly views: number | null;
};

type RawVisitLocalDay = RawVisitObservationInterval & {
  readonly hourEnd: number;
};

/** Each proposed local day must tile its children exactly. No split hour,
 * dropped child, or offset chosen independently of the first child. */
function sealVisitLocalDays(
  hours: readonly RawVisitHour[],
  days: readonly RawVisitObservationInterval[] | undefined,
): readonly RawVisitLocalDay[] | null {
  if (!days?.length || days.length > hours.length) return null;
  let cursor = 0;
  const partitions: RawVisitLocalDay[] = [];
  for (const { startMs, endExclusiveMs, utcOffsetSeconds } of days) {
    const first = hours[cursor];
    if (
      !first ||
      first.startMs !== startMs ||
      first.utcOffsetSeconds !== utcOffsetSeconds ||
      !Number.isSafeInteger(endExclusiveMs) ||
      endExclusiveMs <= startMs
    )
      return null;
    while (hours[cursor] && hours[cursor]!.endExclusiveMs <= endExclusiveMs)
      cursor++;
    if (hours[cursor - 1]?.endExclusiveMs !== endExclusiveMs) return null;
    partitions.push(
      Object.freeze({
        startMs,
        endExclusiveMs,
        utcOffsetSeconds,
        hourEnd: cursor,
      }),
    );
  }
  return cursor === hours.length ? Object.freeze(partitions) : null;
}

export const rawVisitHourColumns = Object.freeze(
  (
    [
      {
        id: "bucketStart",
        label: "Bucket start",
        role: "dimension",
        type: "instant",
        unit: "epoch-ms",
        nullable: false,
        aggregation: null,
        additivity: "unknown",
        semanticType: "time-bucket-start",
      },
      {
        id: "bucketEndExclusive",
        label: "Bucket end (exclusive)",
        role: "dimension",
        type: "instant",
        unit: "epoch-ms",
        nullable: false,
        aggregation: null,
        additivity: "unknown",
        semanticType: "time-bucket-end",
      },
      {
        id: "utcOffsetSeconds",
        label: "UTC offset",
        role: "dimension",
        type: "integer",
        unit: "seconds",
        nullable: false,
        aggregation: null,
        additivity: "unknown",
        semanticType: "utc-offset",
      },
      {
        id: "views",
        label: "Stored views",
        role: "measure",
        type: "integer",
        unit: "count",
        nullable: false,
        aggregation: "count",
        additivity: "non-additive",
        semanticType: "visit.views",
      },
      {
        id: "observation",
        label: "Stored observation status",
        role: "dimension",
        type: "string",
        unit: null,
        nullable: false,
        aggregation: null,
        additivity: "unknown",
        semanticType: null,
      },
    ] satisfies DatasetColumn[]
  ).map((field) => Object.freeze(field)),
);

export function rawVisitObservationRow(hour: RawVisitHour): DatasetRow {
  const cell = (x: number | string) => Object.freeze(datasetValue(x));
  const start = cell(hour.startMs);
  return Object.freeze({
    key: Object.freeze([start]),
    values: Object.freeze({
      bucketStart: start,
      bucketEndExclusive: cell(hour.endExclusiveMs),
      utcOffsetSeconds: cell(hour.utcOffsetSeconds),
      views: cell(hour.views ?? 0),
      observation: cell(hour.views === null ? "confirmed-absent" : "stored"),
    }),
  });
}

/** Request-local proof minted by a completed current, single-snapshot D1 raw
 * reader. Neither serializing a Dataset nor deserializing dates recreates it. */
export class RawObservedVisitHours {
  readonly #hours: readonly RawVisitHour[];
  readonly #localDays: readonly RawVisitLocalDay[] | null;

  private constructor(
    readonly table: DatasetTable,
    hours: readonly RawVisitHour[],
    localDays: readonly RawVisitObservationInterval[] | undefined,
  ) {
    this.#hours = hours;
    this.#localDays = sealVisitLocalDays(hours, localDays);
    Object.freeze(this);
  }

  static fromCoveredCurrentRaw(
    datasetId: string,
    report: DatasetWindow,
    grid: readonly RawVisitObservationInterval[],
    observed: readonly (RawVisitObservationInterval & {
      readonly views: number;
    })[],
    completeLocalDays?: readonly RawVisitObservationInterval[],
  ): RawObservedVisitHours | null {
    const frozenReport = datasetAnalysisWindowSchema.safeParse(report);
    if (
      !/^[A-Za-z0-9_-]{1,64}$/.test(datasetId) ||
      !frozenReport.success ||
      !grid.length ||
      grid.length > 100 ||
      observed.length > grid.length ||
      grid[0]?.startMs !== report.fromMs ||
      grid.at(-1)?.endExclusiveMs !== report.toMs
    )
      return null;
    let next = report.fromMs;
    const byStart = new Map<number, RawVisitObservationInterval>();
    for (const hour of grid) {
      if (
        hour.startMs !== next ||
        !Number.isSafeInteger(hour.endExclusiveMs) ||
        hour.endExclusiveMs <= hour.startMs ||
        !Number.isSafeInteger(hour.utcOffsetSeconds) ||
        Math.abs(hour.utcOffsetSeconds) >= 86_400
      )
        return null;
      byStart.set(hour.startMs, hour);
      next = hour.endExclusiveMs;
    }
    const counts = new Map<number, number>();
    for (const hour of observed) {
      const interval = byStart.get(hour.startMs);
      if (
        !interval ||
        hour.endExclusiveMs !== interval.endExclusiveMs ||
        hour.utcOffsetSeconds !== interval.utcOffsetSeconds ||
        !Number.isSafeInteger(hour.views) ||
        hour.views < 1 ||
        counts.has(hour.startMs)
      )
        return null;
      counts.set(hour.startMs, hour.views);
    }
    const hours = Object.freeze(
      grid.map(({ startMs, endExclusiveMs, utcOffsetSeconds }) =>
        Object.freeze({
          startMs,
          endExclusiveMs,
          utcOffsetSeconds,
          views: counts.get(startMs) ?? null,
        }),
      ),
    );
    const table: DatasetTable = Object.freeze({
      id: datasetId,
      kind: "table",
      columns: rawVisitHourColumns,
      rows: Object.freeze(
        hours.filter(({ views }) => views !== null).map(rawVisitObservationRow),
      ),
      metadata: Object.freeze({
        factSource: "visit",
        provenance: "raw",
        precision: "exact",
        completeness: "complete",
        window: frozenReport.data,
        grain: "visit-observation-hour",
      }),
    });
    return new RawObservedVisitHours(table, hours, completeLocalDays);
  }

  /** Native proof is tied to the original immutable table, not its fields. */
  hoursFor(table: DatasetTable): readonly RawVisitHour[] | null {
    return table === this.table ? this.#hours : null;
  }

  localDaysFor(table: DatasetTable): {
    readonly hours: readonly RawVisitHour[];
    readonly days: readonly RawVisitLocalDay[];
  } | null {
    return table === this.table && this.#localDays
      ? { hours: this.#hours, days: this.#localDays }
      : null;
  }
}

type RawVisitScalarPeriod = {
  readonly window: DatasetWindow;
  readonly views: number;
};

/** Both sides must be minted from the same successful authenticated paired
 * operation. Dataset metadata, once detached, can never recreate this proof. */
export const rawVisitPairColumns = Object.freeze(
  (
    [
      {
        id: "currentViews",
        label: "Current stored views",
        role: "measure",
        type: "integer",
        unit: "count",
        nullable: false,
        aggregation: "count",
        additivity: "non-additive",
        semanticType: "visit.views",
      },
      {
        id: "previousViews",
        label: "Previous stored views",
        role: "measure",
        type: "integer",
        unit: "count",
        nullable: false,
        aggregation: "count",
        additivity: "non-additive",
        semanticType: "visit.views",
      },
    ] satisfies DatasetColumn[]
  ).map((field) => Object.freeze(field)),
);

export class RawVisitPeriodPair {
  readonly #current: Readonly<RawVisitScalarPeriod>;
  readonly #previous: Readonly<RawVisitScalarPeriod>;

  private constructor(
    readonly table: DatasetTable,
    current: Readonly<RawVisitScalarPeriod>,
    previous: Readonly<RawVisitScalarPeriod>,
  ) {
    this.#current = current;
    this.#previous = previous;
    Object.freeze(this);
  }

  static fromAuthorizedRawPair(
    current: RawVisitScalarPeriod,
    previous: RawVisitScalarPeriod,
  ): RawVisitPeriodPair | null {
    if (
      ![current.views, previous.views].every(
        (v) => Number.isSafeInteger(v) && v >= 0,
      )
    )
      return null;
    const cw = datasetAnalysisWindowSchema.safeParse(current.window);
    const pw = datasetAnalysisWindowSchema.safeParse(previous.window);
    if (!cw.success || !pw.success) return null;
    const span = cw.data.toMs - cw.data.fromMs;
    if (
      !Number.isSafeInteger(span) ||
      cw.data.timeZone !== pw.data.timeZone ||
      pw.data.fromMs < 0 ||
      pw.data.toMs > cw.data.fromMs ||
      span !== pw.data.toMs - pw.data.fromMs
    )
      return null;
    const fields = rawVisitPairColumns;
    const cells = Object.freeze({
      currentViews: Object.freeze(datasetValue(current.views)),
      previousViews: Object.freeze(datasetValue(previous.views)),
    });
    const source: DatasetTable = Object.freeze({
      id: "pairedRawVisitViews",
      kind: "table",
      columns: fields,
      rows: Object.freeze([
        Object.freeze({ key: Object.freeze([]), values: cells }),
      ]),
      metadata: Object.freeze({
        factSource: "visit",
        precision: "exact",
        completeness: "complete",
        provenance: "raw",
        grain: "paired-visit-period",
      }),
    });
    return new RawVisitPeriodPair(
      source,
      Object.freeze({ window: cw.data, views: current.views }),
      Object.freeze({ window: pw.data, views: previous.views }),
    );
  }

  valuesFor(input: DatasetTable) {
    return this.table === input
      ? { current: this.#current, previous: this.#previous }
      : null;
  }
}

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

/** Closed, request-local raw Visit metric proof. Only the exact original raw table
 * has this capability; arbitrary tables, transforms, decoded cells and
 * reported ratios cannot acquire it. Partition and atom state is not wire data. */
export class RawVisitSiteMetricPartitions {
  readonly #metric: RawVisitPartitionMetric;
  readonly #table: DatasetTable;
  readonly #hasAuthorizedSites: boolean;
  readonly #states: readonly (
    VisitSiteMetricState | VisitDurationSampleState
  )[];

  private constructor(
    metric: RawVisitPartitionMetric,
    table: DatasetTable,
    states: readonly (VisitSiteMetricState | VisitDurationSampleState)[],
    hasAuthorizedSites: boolean,
  ) {
    this.#metric = metric;
    this.#table = table;
    this.#states = states;
    this.#hasAuthorizedSites = hasAuthorizedSites;
  }

  get table(): DatasetTable {
    return this.#table;
  }

  /**
   * Trusted provider boundary: the authorized list was completely scanned by
   * one exact raw query (possibly physically sharded), for this current
   * report window. An absent result row from that scan is not a missing
   * partition; no undetected pagination, fallback or partial input is admitted.
   */
  static fromCompleteCurrentRaw(
    metric: RawVisitPartitionMetric,
    id: string,
    window: DatasetWindow,
    authorizedSiteIds: readonly string[],
    partitions: readonly (
      | { readonly siteId: string; readonly count: number }
      | {
          readonly siteId: string;
          readonly durations: VisitDurationSampleAtoms;
        }
      | {
          readonly siteId: string;
          readonly numerator: number;
          readonly denominator: number;
        }
    )[],
  ): RawVisitSiteMetricPartitions | null {
    const authorized = new Set(authorizedSiteIds);
    if (
      (metric !== "durationSampleStatistics" &&
        !Object.hasOwn(RAW_VISIT_SITE_METRIC_RECIPES, metric)) ||
      authorized.size !== authorizedSiteIds.length ||
      authorized.has("") ||
      !Number.isSafeInteger(window.fromMs) ||
      !Number.isSafeInteger(window.toMs) ||
      window.fromMs >= window.toMs ||
      !window.timeZone
    )
      return null;

    const consumed = new Set<string>();
    const states: (VisitSiteMetricState | VisitDurationSampleState)[] = [];
    const rows: DatasetRow[] = [];
    for (const atom of partitions) {
      const { siteId } = atom;
      if (!authorized.has(siteId) || consumed.has(siteId)) return null;
      let state: VisitSiteMetricState | VisitDurationSampleState | null;
      if ("durations" in atom)
        state = accumulateVisitDurationSamples(atom.durations);
      else if (metric === "durationSampleStatistics") return null;
      else if ("count" in atom)
        state = accumulateVisitSiteMetric(metric, atom.count);
      else
        state = accumulateVisitSiteMetric(
          metric,
          atom.numerator,
          atom.denominator,
        );
      if (state?.metric !== metric) return null;
      const ready = state;
      consumed.add(siteId);
      states.push(state);
      const key = Object.freeze(datasetValue(siteId));
      rows.push(
        Object.freeze({
          key: Object.freeze([key]),
          values: Object.freeze({
            site: key,
            ...(ready.metric === "durationSampleStatistics"
              ? Object.fromEntries(
                  VISIT_DURATION_STATISTIC_FIELDS.map((id) => [
                    id,
                    Object.freeze(
                      datasetValue(finalizeVisitDurationStatistic(ready, id)),
                    ),
                  ]),
                )
              : {
                  [metric]: Object.freeze(
                    datasetValue(finalizeVisitSiteMetric(ready)),
                  ),
                }),
          }),
        }),
      );
    }

    const columns: DatasetColumn[] = [
      {
        id: "site",
        label: "Site",
        role: "dimension",
        type: "string",
        unit: null,
        nullable: false,
        aggregation: null,
        additivity: "unknown",
        semanticType: "site",
      },
      ...(metric === "durationSampleStatistics"
        ? VISIT_DURATION_STATISTIC_FIELDS.map((id): DatasetColumn => ({
            id,
            label:
              id === "durationSampleSumMs"
                ? "Total valid Visit duration"
                : id === "durationSampleMinMs"
                  ? "Minimum valid Visit duration"
                  : "Maximum valid Visit duration",
            role: "measure",
            type: "integer",
            unit: "ms",
            nullable: true,
            aggregation: id,
            additivity: "non-additive",
            semanticType: "duration",
          }))
        : [
            {
              id: metric,
              label: RAW_VISIT_SITE_METRIC_RECIPES[metric].label,
              role: "measure" as const,
              type:
                metric === "views" ? ("integer" as const) : ("number" as const),
              unit: RAW_VISIT_SITE_METRIC_RECIPES[metric].unit,
              nullable: true,
              aggregation: metric,
              additivity: "non-additive" as const,
              semanticType: RAW_VISIT_SITE_METRIC_RECIPES[metric].semanticType,
            },
          ]),
    ];
    const analysis =
      metric === "views"
        ? describePrivateRawVisitViews(
            window,
            authorized.size,
            states.some((state) => state.metric === "views" && state.count > 0),
          )
        : undefined;
    return new RawVisitSiteMetricPartitions(
      metric,
      Object.freeze({
        id,
        kind: "table",
        columns: Object.freeze(columns.map((column) => Object.freeze(column))),
        rows: Object.freeze(rows),
        metadata: Object.freeze({
          factSource: "visit",
          precision: "exact",
          completeness: "complete",
          provenance: "raw",
          grain: "site",
          window: Object.freeze({ ...window }),
          ...(analysis ? { analysis } : {}),
        }),
      }),
      Object.freeze(states),
      authorized.size > 0,
    );
  }

  reaggregate(
    source: DatasetTable,
    fieldId: string,
    charge: () => void,
  ):
    | {
        readonly kind: "exact";
        readonly shape: "scalar";
        readonly value: number | null;
      }
    | { readonly kind: "unsupported" | "unsafe-integer" } {
    // Object identity is stronger than checking a serialized metadata claim.
    // Even a byte-identical replacement table is not the authorized source.
    if (source !== this.#table) return { kind: "unsupported" };
    if (this.#metric === "durationSampleStatistics")
      return isVisitDurationStatisticField(fieldId)
        ? this.#reaggregateDuration(fieldId, charge)
        : { kind: "unsupported" };
    if (fieldId !== this.#metric) return { kind: "unsupported" };
    // An empty grant has no measured count. A fully admitted, nonempty site
    // domain with no Pages is an exact zero, including uninitialized sites.
    if (!this.#hasAuthorizedSites)
      return { kind: "exact", shape: "scalar", value: null };
    let state = accumulateVisitSiteMetric(
      this.#metric,
      0,
      this.#metric === "views" ? undefined : 0,
    )!;
    for (const next of this.#states) {
      charge();
      if (next.metric === "durationSampleStatistics")
        return { kind: "unsupported" };
      const merged = mergeVisitSiteMetricStates(state, next);
      if (!merged) return { kind: "unsafe-integer" };
      state = merged;
    }
    return {
      kind: "exact",
      shape: "scalar",
      value: finalizeVisitSiteMetric(state),
    };
  }

  #reaggregateDuration(
    field: VisitDurationStatisticField,
    charge: () => void,
  ):
    | {
        readonly kind: "exact";
        readonly shape: "scalar";
        readonly value: number | null;
      }
    | { readonly kind: "unsupported" | "unsafe-integer" } {
    let state = accumulateVisitDurationSamples({
      sumMs: 0,
      validCount: 0,
      minMs: null,
      maxMs: null,
    })!;
    for (const next of this.#states) {
      charge();
      if (next.metric !== "durationSampleStatistics")
        return { kind: "unsupported" };
      const merged = mergeVisitDurationSamples(state, next);
      if (!merged) return { kind: "unsafe-integer" };
      state = merged;
    }
    return {
      kind: "exact",
      shape: "scalar",
      value: finalizeVisitDurationStatistic(state, field),
    };
  }
}

export function observedFixedBandRows(
  grain: ObservedFixedBandGrain,
  buckets: Readonly<Record<string, number>> | null,
  countField: string,
): readonly DatasetRow[] {
  if (!buckets) return [];
  return Object.entries(OBSERVED_FIXED_BAND_RECIPES[grain].bands).map(
    ([band, { min, max }]) => {
      const key = datasetValue(band);
      return {
        key: [key],
        values: {
          band: key,
          minimum: datasetValue(min),
          maximumInclusive: datasetValue(max),
          [countField]: datasetValue(buckets[band]),
        },
      };
    },
  );
}

export const PAGE_EVENT_CONVERSION_FIELDS = [
  "eventCount",
  "observedPageVisitors",
  "convertedPageVisitors",
  "conversionRate",
] as const;

/** Fixed report-only values, not additive inputs for another cohort. */
export function pageEventConversionColumns(): DatasetColumn[] {
  const labels = {
    eventCount: "Selected event occurrences",
    observedPageVisitors: "Observed page visitors",
    convertedPageVisitors: "Page visitors with the event",
    conversionRate: "Share of page visitors with the event",
  };
  return PAGE_EVENT_CONVERSION_FIELDS.map((id) => ({
    id,
    label: labels[id],
    role: "measure",
    type: id === "conversionRate" ? "number" : "integer",
    unit: id === "conversionRate" ? "ratio" : "count",
    nullable: id === "conversionRate",
    aggregation: null,
    additivity: "non-additive",
    semanticType: "page-event-visitor-intersection:" + id,
  }));
}

export function observedFixedBandColumns(
  grain: ObservedFixedBandGrain,
  countField: string,
): readonly DatasetColumn[] {
  const recipe = OBSERVED_FIXED_BAND_RECIPES[grain];
  return [
    {
      id: "band",
      label: "Band",
      role: "dimension",
      type: "string",
      unit: null,
      nullable: false,
      aggregation: null,
      additivity: "unknown",
      semanticType: grain + "-observed-fixed-band",
    },
    ...(["minimum", "maximumInclusive"] as const).map((id): DatasetColumn => ({
      id,
      label: id,
      role: "dimension",
      type: "integer",
      unit: "count",
      nullable: id === "maximumInclusive",
      aggregation: null,
      additivity: "unknown",
      semanticType: grain + "-observed-fixed-band-bound",
    })),
    {
      id: countField,
      label: recipe.valueLabel,
      role: "measure",
      type: "integer",
      unit: "count",
      nullable: false,
      aggregation: "state:" + grain + "-observed-fixed-bands",
      // A finalized count is not proof of disjoint site-local populations.
      additivity: "non-additive",
      semanticType: recipe.semanticType,
    },
  ];
}

/** Request-local proof minted only from successful, fully sealed raw D1
 * shards of one unfiltered report-only entity observation. The source table
 * has synthetic partition ordinals and finished bands, never site/entity IDs. */
export class RawObservedHistogramPartitions {
  readonly #grain: ObservedFixedBandGrain;
  readonly #table: DatasetTable;
  readonly #states: readonly ObservedFixedBandState[];

  private constructor(
    table: DatasetTable,
    states: readonly ObservedFixedBandState[],
    grain: ObservedFixedBandGrain,
  ) {
    this.#grain = grain;
    this.#table = table;
    this.#states = states;
  }

  get table(): DatasetTable {
    return this.#table;
  }

  static fromSealedReport(
    grain: ObservedFixedBandGrain,
    id: string,
    window: DatasetWindow,
    authorizedSiteIds: readonly string[],
    partitions: readonly {
      readonly siteIds: readonly string[];
      readonly scannedPages: number;
      readonly counts: Readonly<Record<string, number>>;
    }[],
  ): RawObservedHistogramPartitions | null {
    const expected = new Set(authorizedSiteIds);
    const consumed = new Set<string>();
    const states: ObservedFixedBandState[] = [];
    const rows: DatasetRow[] = [];
    if (
      !Object.hasOwn(OBSERVED_FIXED_BAND_RECIPES, grain) ||
      expected.size !== authorizedSiteIds.length ||
      expected.has("") ||
      !Number.isSafeInteger(window.fromMs) ||
      !Number.isSafeInteger(window.toMs) ||
      window.fromMs >= window.toMs ||
      !window.timeZone
    )
      return null;

    const field = OBSERVED_FIXED_BAND_RECIPES[grain].fieldId;
    for (const [
      index,
      { siteIds, counts, scannedPages },
    ] of partitions.entries()) {
      if (!siteIds.length) return null;
      for (const siteId of siteIds) {
        if (!expected.has(siteId) || consumed.has(siteId)) return null;
        consumed.add(siteId);
      }
      const state = accumulateObservedFixedBands(grain, counts);
      if (
        !state ||
        !Number.isSafeInteger(scannedPages) ||
        state.population > scannedPages
      )
        return null;
      states.push(state);
      const partition = Object.freeze(datasetValue(index + 1));
      for (const row of observedFixedBandRows(
        grain,
        finalizeObservedFixedBands(state).buckets,
        field,
      )) {
        rows.push(
          Object.freeze({
            key: Object.freeze([
              partition,
              ...row.key.map((key) => Object.freeze(key)),
            ]),
            values: Object.freeze({
              partition,
              ...Object.fromEntries(
                Object.entries(row.values).map(([key, value]) => [
                  key,
                  Object.freeze(value),
                ]),
              ),
            }),
          }),
        );
      }
    }
    if (consumed.size !== expected.size) return null;

    const columns: DatasetColumn[] = [
      {
        id: "partition",
        label: "Partition",
        role: "dimension",
        type: "integer",
        unit: null,
        nullable: false,
        aggregation: null,
        additivity: "unknown",
        semanticType: null,
      },
      ...observedFixedBandColumns(grain, field),
    ];
    return new RawObservedHistogramPartitions(
      Object.freeze({
        id,
        kind: "table",
        columns: Object.freeze(columns.map((column) => Object.freeze(column))),
        rows: Object.freeze(rows),
        metadata: Object.freeze({
          factSource: "visit",
          precision: "exact",
          completeness: "complete",
          provenance: "raw",
          grain: grain + "-site-partitioned-bands",
          window: Object.freeze({ ...window }),
        }),
      }),
      Object.freeze(states),
      grain,
    );
  }

  reaggregate(
    source: DatasetTable,
    fieldId: string,
    charge: () => void,
  ):
    | {
        readonly kind: "exact";
        readonly shape: "observed-fixed-bands";
        readonly grain: ObservedFixedBandGrain;
        readonly buckets: Readonly<Record<string, number>> | null;
      }
    | { readonly kind: "unsupported" | "unsafe-integer" } {
    if (
      source !== this.#table ||
      fieldId !== OBSERVED_FIXED_BAND_RECIPES[this.#grain].fieldId
    )
      return { kind: "unsupported" };
    let state = accumulateObservedFixedBands(
      this.#grain,
      Object.fromEntries(
        Object.keys(OBSERVED_FIXED_BAND_RECIPES[this.#grain].bands).map(
          (id) => [id, 0],
        ),
      ),
    )!;
    for (const next of this.#states) {
      charge();
      const merged = mergeObservedFixedBands(state, next);
      if (!merged) return { kind: "unsafe-integer" };
      state = merged;
    }
    return {
      kind: "exact",
      shape: "observed-fixed-bands",
      grain: this.#grain,
      buckets: finalizeObservedFixedBands(state).buckets,
    };
  }
}

/** One exact same-report observed Session cohort split into completely
 * covered site shards. Only final statistics enter its table, never states,
 * samples, entity keys, or site identities. */
export class RawObservedSessionPageMomentPartitions {
  readonly #table: DatasetTable;
  readonly #states: readonly ObservedSessionPageMomentState[];

  private constructor(
    table: DatasetTable,
    states: readonly ObservedSessionPageMomentState[],
  ) {
    this.#table = table;
    this.#states = states;
  }

  get table(): DatasetTable {
    return this.#table;
  }

  static fromSealedReport(
    id: string,
    window: DatasetWindow,
    authorizedSiteIds: readonly string[],
    partitions: readonly {
      readonly siteIds: readonly string[];
      readonly scannedPages: number;
      readonly moments: ObservedSessionPageMoments;
    }[],
  ): RawObservedSessionPageMomentPartitions | null {
    const expected = new Set(authorizedSiteIds);
    if (
      expected.size !== authorizedSiteIds.length ||
      expected.has("") ||
      !Number.isSafeInteger(window.fromMs) ||
      !Number.isSafeInteger(window.toMs) ||
      window.fromMs >= window.toMs ||
      !window.timeZone
    )
      return null;
    const consumed = new Set<string>();
    const states: ObservedSessionPageMomentState[] = [];
    const rows: DatasetRow[] = [];
    let scanned = 0;
    for (const [index, shard] of partitions.entries()) {
      if (!shard.siteIds.length) return null;
      for (const siteId of shard.siteIds) {
        if (!expected.has(siteId) || consumed.has(siteId)) return null;
        consumed.add(siteId);
      }
      const state = accumulateObservedSessionPageMoments(shard.moments);
      if (
        !state ||
        !Number.isSafeInteger(shard.scannedPages) ||
        state.pages > shard.scannedPages ||
        (scanned += shard.scannedPages) > OBSERVED_PAGE_ENTITY_MAX_CANDIDATES
      )
        return null;
      states.push(state);
      if (!state.sessions) continue;
      const partition = Object.freeze(datasetValue(index + 1));
      rows.push(
        Object.freeze({
          key: Object.freeze([partition]),
          values: Object.freeze({
            partition,
            ...Object.fromEntries(
              OBSERVED_SESSION_PAGE_MOMENT_FIELDS.map((field) => [
                field,
                Object.freeze(
                  datasetValue(finalizeObservedSessionPageMoment(state, field)),
                ),
              ]),
            ),
          }),
        }),
      );
    }
    if (consumed.size !== expected.size) return null;
    const columns: DatasetColumn[] = [
      {
        id: "partition",
        label: "Partition",
        role: "dimension",
        type: "integer",
        unit: null,
        nullable: false,
        aggregation: null,
        additivity: "unknown",
        semanticType: null,
      },
      ...OBSERVED_SESSION_PAGE_MOMENT_FIELDS.map((field): DatasetColumn => ({
        id: field,
        label:
          field === "sessionPageWeightedMean"
            ? "Page-weighted observed Session views"
            : field === "sessionPagePopulationVariance"
              ? "Population variance of observed Session views"
              : "Sample variance of observed Session views",
        type: "number",
        role: "measure",
        unit: field === "sessionPageWeightedMean" ? "views" : "views²",
        nullable: true,
        aggregation: field,
        additivity: "non-additive",
        semanticType: field,
      })),
    ];
    return new RawObservedSessionPageMomentPartitions(
      Object.freeze({
        id,
        kind: "table",
        columns: Object.freeze(columns.map((column) => Object.freeze(column))),
        rows: Object.freeze(rows),
        metadata: Object.freeze({
          factSource: "visit",
          provenance: "raw",
          precision: "exact",
          completeness: "complete",
          grain: "observed-session-site-partitioned-moments",
          window: Object.freeze({ ...window }),
        }),
      }),
      Object.freeze(states),
    );
  }

  reaggregate(
    source: DatasetTable,
    fieldId: string,
    charge: () => void,
  ):
    | {
        readonly kind: "exact";
        readonly shape: "scalar";
        readonly value: number | null;
      }
    | { readonly kind: "unsupported" | "unsafe-integer" } {
    if (source !== this.#table || !isObservedSessionPageMomentField(fieldId))
      return { kind: "unsupported" };
    let state = accumulateObservedSessionPageMoments({
      sessions: 0,
      pages: 0,
      squaredPages: 0,
    })!;
    for (const next of this.#states) {
      charge();
      const merged = mergeObservedSessionPageMoments(state, next);
      if (!merged) return { kind: "unsafe-integer" };
      state = merged;
    }
    return {
      kind: "exact",
      shape: "scalar",
      value: finalizeObservedSessionPageMoment(state, fieldId),
    };
  }
}
