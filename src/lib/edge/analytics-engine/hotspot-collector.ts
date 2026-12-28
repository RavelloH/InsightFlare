import type { InvocationLogger } from "@/lib/edge/observability/logger";

import type { SafeFilterShape } from "./filter-shape";
import {
  type TrustedQueryIdentity,
  UNKNOWN_QUERY_ID,
  verifiedQueryIdentity,
} from "./query-registry";

export type QueryObservation = {
  readonly identity?: TrustedQueryIdentity;
  /** A batch's shared D1 API wall is recorded globally, not on each SQL. */
  readonly apiWallMs?: number;
  readonly rowsRead?: number;
  readonly rowsWritten?: number;
  readonly sqlEngineMs?: number;
  readonly attempts?: number;
  readonly failed?: boolean;
  readonly batchSharedWall?: boolean;
  readonly filter?: SafeFilterShape;
};

export type QueryHotspotSummary = {
  id: string;
  variant: string;
  count: number;
  apiWallMs: number;
  sqlEngineMs: number;
  rowsRead: number;
  rowsWritten: number;
  attempts: number;
  failed: number;
  wallObserved: number;
  engineObserved: number;
  readObserved: number;
  writeObserved: number;
  attemptsObserved: number;
  readonly filter?: SafeFilterShape;
};
/** Fixed outcome keys only: no site IDs, filter values or SQL text. */
export const DIMENSION_BATCH_OUTCOMES = [
  "merged2",
  "merged3",
  "merged4",
  "budgetFallback",
  "queryFallback",
  "resultFallback",
  "singleton",
  "cancelled",
  "unfiltered",
  "eventScope",
  "unprepared",
  "pageLimit",
  "diagnostics",
  "audience",
  "dbMismatch",
] as const;
export type DimensionBatchOutcome = (typeof DIMENSION_BATCH_OUTCOMES)[number];
export type DimensionBatchSummary = Partial<
  Record<
    DimensionBatchOutcome,
    {
      events: number;
      items: number;
    }
  >
>;
/** How the goal and funnel reads of one private batch were executed. */
export const CONVERSION_BATCH_OUTCOMES = [
  "merged2",
  "merged3",
  "merged4",
  "budgetFallback",
  "sourceFallback",
  "queryFailure",
  "singleton",
  "cancelled",
  // Older records only: reads with a filter share a statement now too.
  "filtered",
  "stepLimit",
  "unshareable",
] as const;
export type ConversionBatchOutcome = (typeof CONVERSION_BATCH_OUTCOMES)[number];
export type ConversionBatchSummary = Partial<
  Record<ConversionBatchOutcome, { events: number; items: number }>
>;
/** Sizes of the funnels analysed by one invocation, batched or not. */
export type FunnelStepSummary = {
  funnels: number;
  steps: number;
  maxSteps: number;
};
/** Why a site's metadata was or was not available; never which site. */
export const SITE_META_OUTCOMES = [
  "fetched",
  "blocked",
  "notFound",
  "rateLimited",
  "badStatus",
  "serverError",
  "notHtml",
  "badRedirect",
  "emptyBody",
  "unreachable",
  "timeout",
] as const;
export type SiteMetaOutcome = (typeof SITE_META_OUTCOMES)[number];
export type SiteMetaSummary = { outcome: SiteMetaOutcome; cached: boolean };
/** The regions a D1 database can have its primary and its replicas in. */
export const D1_REGIONS = [
  "WNAM",
  "ENAM",
  "WEUR",
  "EEUR",
  "APAC",
  "OC",
  "other",
] as const;
export type D1Region = (typeof D1_REGIONS)[number];
/** Which database answered, and what of the wait for it was SQL. */
export type D1ServedSummary = {
  region: D1Region;
  replica: boolean;
  calls: number;
  statements: number;
  apiWallMs: number;
  sqlEngineMs: number;
};
export type InvocationHotspots = {
  readonly queries: readonly QueryHotspotSummary[];
  readonly queryCount: number;
  readonly unknownCount: number;
  readonly droppedQueries: number;
  readonly d1ApiWallSumMs: number;
  readonly d1ApiCallCount: number;
  readonly filter?: SafeFilterShape;
  readonly filterAmbiguous: boolean;
  readonly dimensionBatch?: DimensionBatchSummary;
  readonly conversionBatch?: ConversionBatchSummary;
  readonly funnelSteps?: FunnelStepSummary;
  readonly siteMeta?: SiteMetaSummary;
  readonly d1Served?: readonly D1ServedSummary[];
};

const collectors = new WeakMap<InvocationLogger, HotspotCollector>();
// Shape-aware IDs multiply the key domain. Keep memory bounded independent
// of user-controlled AST cardinality and suppress ranking on overflow.
const MAX_QUERIES = 256;

const finite = (value: number | undefined): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

/** AE-specific, request-owned and bounded. Never added to generic logs. */
export class HotspotCollector {
  private readonly queries = new Map<string, QueryHotspotSummary>();
  private count = 0;
  private unknown = 0;
  private dropped = 0;
  private apiWall = 0;
  private apiCalls = 0;
  private filter?: SafeFilterShape;
  private filterAmbiguous = false;
  private dimensionBatch?: DimensionBatchSummary;
  private conversionBatch?: ConversionBatchSummary;
  private funnelSteps?: FunnelStepSummary;
  private siteMeta?: SiteMetaSummary;
  private readonly d1Served = new Map<string, D1ServedSummary>();

  setFilter(shape: SafeFilterShape): void {
    if (this.filterAmbiguous) return;
    if (!this.filter) this.filter = shape;
    else if (JSON.stringify(this.filter) !== JSON.stringify(shape)) {
      this.filterAmbiguous = true;
      this.filter = undefined;
    }
  }

  record(sample: QueryObservation): void {
    const identity = verifiedQueryIdentity(sample.identity);
    // An identical ID/variant can execute very different Filter-SQL plans.
    // The signature contains only stable enums/coarse buckets from safeFilterShape.
    const shapeSignature = sample.filter
      ? JSON.stringify(sample.filter)
      : "no_shape";
    const key = JSON.stringify([identity.id, identity.variant, shapeSignature]);
    this.count++;
    if (identity.id === UNKNOWN_QUERY_ID) this.unknown++;

    if (sample.apiWallMs !== undefined) {
      this.apiWall += finite(sample.apiWallMs) ?? 0;
      this.apiCalls++;
    }
    const group = this.queries.get(key);
    if (!group && this.queries.size >= MAX_QUERIES) {
      this.dropped++;
      return;
    }
    const current: QueryHotspotSummary = group ?? {
      id: identity.id,
      variant: identity.variant,
      count: 0,
      apiWallMs: 0,
      sqlEngineMs: 0,
      rowsRead: 0,
      rowsWritten: 0,
      attempts: 0,
      failed: 0,
      wallObserved: 0,
      engineObserved: 0,
      readObserved: 0,
      writeObserved: 0,
      attemptsObserved: 0,
      ...(sample.filter ? { filter: sample.filter } : {}),
    };
    current.count++;
    if (sample.failed) current.failed++;
    if (!sample.batchSharedWall && finite(sample.apiWallMs) !== undefined) {
      current.apiWallMs += sample.apiWallMs!;
      current.wallObserved++;
    }
    if (finite(sample.sqlEngineMs) !== undefined) {
      current.sqlEngineMs += sample.sqlEngineMs!;
      current.engineObserved++;
    }
    if (finite(sample.rowsRead) !== undefined) {
      current.rowsRead += sample.rowsRead!;
      current.readObserved++;
    }
    if (finite(sample.rowsWritten) !== undefined) {
      current.rowsWritten += sample.rowsWritten!;
      current.writeObserved++;
    }
    if (finite(sample.attempts) !== undefined) {
      current.attempts += sample.attempts!;
      current.attemptsObserved++;
    }
    this.queries.set(key, current);
  }

  /** Count shared batch wait exactly once, with no per-SQL wall attribution. */
  recordBatchApiWall(ms: number): void {
    this.apiCalls++;
    this.apiWall += finite(ms) ?? 0;
  }

  /** One decision per group or skipped item; independent of D1 SQL metrics. */
  recordDimensionBatch(outcome: DimensionBatchOutcome, items = 1): void {
    if (
      !DIMENSION_BATCH_OUTCOMES.includes(outcome) ||
      !Number.isInteger(items) ||
      items < 1 ||
      items > 4
    )
      return;
    const summary = (this.dimensionBatch ??= {});
    const counter = (summary[outcome] ??= { events: 0, items: 0 });
    counter.events++;
    counter.items += items;
  }

  /** One decision per group or per read that could not join a group. */
  recordConversionBatch(outcome: ConversionBatchOutcome, items = 1): void {
    if (
      !CONVERSION_BATCH_OUTCOMES.includes(outcome) ||
      !Number.isInteger(items) ||
      items < 1 ||
      items > 4
    )
      return;
    const summary = (this.conversionBatch ??= {});
    const counter = (summary[outcome] ??= { events: 0, items: 0 });
    counter.events++;
    counter.items += items;
  }

  recordFunnelSteps(steps: number): void {
    if (!Number.isInteger(steps) || steps < 1) return;
    const summary = (this.funnelSteps ??= {
      funnels: 0,
      steps: 0,
      maxSteps: 0,
    });
    summary.funnels++;
    summary.steps += steps;
    summary.maxSteps = Math.max(summary.maxSteps, steps);
  }

  recordSiteMeta(outcome: SiteMetaOutcome, cached: boolean): void {
    if (!SITE_META_OUTCOMES.includes(outcome)) return;
    this.siteMeta = { outcome, cached };
  }

  /** One answered D1 call. A local D1 does not say where it runs. */
  recordServedBy(
    region: unknown,
    primary: unknown,
    call: Pick<D1ServedSummary, "statements" | "apiWallMs" | "sqlEngineMs">,
  ): void {
    if (typeof region !== "string" || typeof primary !== "boolean") return;
    const known = D1_REGIONS.find((item) => item === region) ?? "other";
    const key = `${known}:${primary}`;
    let served = this.d1Served.get(key);
    if (!served) {
      served = {
        region: known,
        replica: !primary,
        calls: 0,
        statements: 0,
        apiWallMs: 0,
        sqlEngineMs: 0,
      };
      this.d1Served.set(key, served);
    }
    served.calls++;
    served.statements += call.statements;
    served.apiWallMs += finite(call.apiWallMs) ?? 0;
    served.sqlEngineMs += finite(call.sqlEngineMs) ?? 0;
  }

  snapshot(): InvocationHotspots {
    return {
      queries: [...this.queries.values()].map((q) => ({
        ...q,
        ...(q.filter ? { filter: q.filter } : {}),
      })),
      queryCount: this.count,
      unknownCount: this.unknown,
      droppedQueries: this.dropped,
      filterAmbiguous: this.filterAmbiguous,
      ...(this.dimensionBatch
        ? { dimensionBatch: structuredClone(this.dimensionBatch) }
        : {}),
      ...(this.conversionBatch
        ? { conversionBatch: structuredClone(this.conversionBatch) }
        : {}),
      ...(this.funnelSteps ? { funnelSteps: { ...this.funnelSteps } } : {}),
      ...(this.siteMeta ? { siteMeta: { ...this.siteMeta } } : {}),
      ...(this.d1Served.size
        ? { d1Served: [...this.d1Served.values()].map((item) => ({ ...item })) }
        : {}),
      d1ApiWallSumMs: this.apiWall,
      d1ApiCallCount: this.apiCalls,
      ...(this.filter ? { filter: this.filter } : {}),
    };
  }
}

export function registerHotspotCollector(
  logger: InvocationLogger,
): HotspotCollector {
  let collector = collectors.get(logger);
  if (!collector) {
    collector = new HotspotCollector();
    collectors.set(logger, collector);
  }
  return collector;
}
export function currentHotspotCollector(
  logger: InvocationLogger | undefined,
): HotspotCollector | undefined {
  return logger ? collectors.get(logger) : undefined;
}
