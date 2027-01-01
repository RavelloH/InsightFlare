import { z } from "zod";

import {
  type CanvasTransformIssue,
  createInternalReadyCanvasDemand,
  executeCanvasCardTransforms,
  executeInternalDemandedTransforms,
  type InternalCanvasNodeOutcome,
} from "@/lib/analytics/canvas-transforms";
import {
  type ColumnRef,
  fixedDatasetResourceLabelSchema,
  realtimeOnlineTrendSchema,
  type TypedDataset,
} from "@/lib/analytics/dataset";
import { pinExploreStatisticEdges } from "@/lib/analytics/explore-statistic-values";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import { AnalyticsTimeRangeInputDtoSchema } from "@/lib/api-v1/contract/dto/analytics";
import {
  type CanvasExploreQueryDto,
  CanvasExploreQueryDtoSchema,
} from "@/lib/api-v1/contract/dto/explore";
import {
  calculatedParamsSchema,
  evaluateFormula,
  type OperandKey,
  parseFormula,
} from "@/lib/custom-dashboards/calc/formula";
import { calendarDateSources } from "@/lib/custom-dashboards/contract/canvas-http";
import type {
  Binding,
  DashboardCard,
  DashboardConfig,
  SlotType,
} from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardCardV2,
  dashboardCardV2Schema,
  type DashboardConfigV2,
  type DashboardQueryV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import { dataDefinition } from "@/lib/custom-dashboards/contract/definitions";
import {
  type CanvasDemandPlan,
  compileInternalCanvasDemand,
  isNativeDemandVisitViews,
  visibleCanvasDatasets,
} from "@/lib/custom-dashboards/query/canvas-card-schema";
import {
  adaptExploreDatasets,
  assertCanvasExploreGrain,
  CanvasDatasetError,
} from "@/lib/custom-dashboards/query/canvas-explore-dataset";
import {
  pushedCanvasFilter,
  pushedPageSeriesLimit,
} from "@/lib/custom-dashboards/query/canvas-filter-pushdown";
import { adaptFixedDataset } from "@/lib/custom-dashboards/query/canvas-fixed-dataset";
import {
  canonicalCanvasQueryKey,
  type CanvasReadMerge,
  type CanvasRequestScheduler,
  createCanvasRequestScheduler,
} from "@/lib/custom-dashboards/query/canvas-query-scheduler";
import {
  categoryMeasure,
  categoryShareBasis,
  isCategoryDimension,
  projectCategory,
  supportsFullViewDistribution,
} from "@/lib/custom-dashboards/query/category";
import {
  goalBasis,
  hourlyMatrix,
  isEventDefinition,
  isGoalDefinition,
  mergeOverviews,
  performanceMetric,
  performanceStatistic,
  previousWindow,
} from "@/lib/custom-dashboards/query/domains";
import {
  effectiveBindingFilters,
  parseBindingFilter,
} from "@/lib/custom-dashboards/query/effective-filters";
import { bindingWindow } from "@/lib/custom-dashboards/query/initial-window";
import { trafficMetricValue } from "@/lib/custom-dashboards/query/traffic";
import {
  CARD_DATA_LIMITS,
  cardDataDimensions,
  privateCanvasDataDimensions,
  supportsCanvasFixedCardData,
  supportsCardData,
} from "@/lib/custom-dashboards/server/card-data-capabilities";
import { previousComparisonWindow } from "@/lib/dashboard/comparison-query";
import type {
  DashboardInterval,
  TimeWindow,
} from "@/lib/dashboard/query-state";
import { resolveTimeWindow } from "@/lib/dashboard/query-state";
import { isD1Overload } from "@/lib/db/d1-overload-error";
import { EVENT_EXPLORE_DEADLINE_MS } from "@/lib/edge/analytics/application/event-explore-policy";
import type {
  AnalyticsDomainError,
  AnalyticsResult,
} from "@/lib/edge/analytics/contract";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import { isReportingTimeZone } from "@/lib/edge/analytics/contract/helpers";
import {
  type ExploreResult,
  isEntityExplore,
  isEntityTimeField,
} from "@/lib/edge/analytics/contract/operations/explore";
import type { ExploreFactBrush } from "@/lib/edge/analytics/contract/operations/explore-fact-brush";
import type { FilterDocument } from "@/lib/filter-contract";
import {
  filterScopePreferenceFromDocument,
  formatFilterDsl,
} from "@/lib/filter-contract";

import { type CanvasDomainRead, canvasDomainRequest } from "./canvas-domain";
import type {
  CanvasExplorePage,
  CanvasScopedExploreSource,
  ResolvedCanvasScopedExplore,
} from "./canvas-host";

export type DashboardQueryInput = {
  subject: { type: "site" | "team"; id: string };
  type:
    | "overview"
    | "timeseries"
    | "goal_summary"
    | "goal_timeseries"
    | "funnel"
    | "events"
    | "event_trend"
    | "realtime"
    | "performance"
    | "retention"
    | "revenue_report"
    | "revenue_currency_breakdown"
    | "attribution_report"
    | "session_paths"
    | "breakdown"
    | "event_types"
    | "team_sites";
  timeRange: { kind: "absolute"; from: string; to: string; timeZone: string };
  filter?: { type: "dsl"; expression: string };
  scope?: "auto" | "event" | "session" | "visitor";
  params?: Record<string, unknown>;
};
export type DashboardQuery = (input: DashboardQueryInput) => Promise<unknown>;
/** The code of a read that failed. Codes a reader can act on are kept. */
function fixedReadFailure(error: unknown): string {
  const code = error instanceof Error ? error.message : undefined;
  return code === "query_too_expensive" || code === "query-cost-exceeded"
    ? "query_budget_exceeded"
    : code === "capability-denied" ||
        code === "temporarily_unavailable" ||
        code === "revenue_rates_unavailable" ||
        code === "range-not-supported"
      ? code
      : isD1Overload(error)
        ? "temporarily_unavailable"
        : "data_unavailable";
}
type RawFixedViewsSetInput = Pick<DashboardQueryInput, "timeRange"> & {
  readonly siteIds: readonly string[];
  readonly scopePreference: "auto" | "event";
};
type ReadRawFixedViewsSet = (
  input: RawFixedViewsSetInput,
) => Promise<AnalyticsResult<number> | null>;

const metricsSchema = z.object({
  views: z.number().finite(),
  visitors: z.number().finite(),
  sessions: z.number().finite(),
  bounces: z.number().finite(),
  totalDurationMs: z.number().finite(),
});
type Metrics = z.infer<typeof metricsSchema>;
const overviewSchema = z.object({
  data: z.object({ current: metricsSchema }),
  meta: z.unknown().optional(),
});
const trendSchema = z.object({
  data: z.object({
    points: z.array(metricsSchema.extend({ timestampMs: z.number().finite() })),
  }),
  meta: z.unknown().optional(),
});
function trafficValue(id: string, m: Metrics) {
  return trafficMetricValue(id, {
    ...m,
    avgDurationMs: m.sessions ? Math.round(m.totalDurationMs / m.sessions) : 0,
  });
}
const goalMetric = z.object({
  total: z.number().finite(),
  converted: z.number().finite(),
  conversionRate: z.number().finite(),
});
const goalMetrics = z.object({ sessions: goalMetric, visitors: goalMetric });
function labelResource(kind: "goal" | "funnel", resource: unknown) {
  const candidate = fixedDatasetResourceLabelSchema.safeParse({
    kind,
    name:
      resource && typeof resource === "object" && "name" in resource
        ? resource.name
        : undefined,
  });
  return candidate.success ? { fixedResourceLabel: candidate.data } : {};
}
const MAX_STEP_FILTER_DSL_LENGTH = 4096;
const funnelDefinitionSteps = z.object({
  steps: z
    .array(
      z.object({
        id: z.string(),
        name: z.string().optional(),
        filterDsl: z.string().optional(),
      }),
    )
    .max(10),
});
/**
 * Canvas funnel steps carry what the card needs to name each step: the
 * owner's step name when there is one, and the step's matching rule so an
 * unnamed step can be described in the viewer's language, as on the funnel
 * page. Without either, the card can only show the step's position.
 */
function canvasFunnelSteps<Step extends { readonly stepId: string }>(
  steps: readonly Step[],
  funnel: unknown,
) {
  const definition = funnelDefinitionSteps.safeParse(funnel);
  return steps.map((step) => {
    const configured = definition.success
      ? definition.data.steps.find(({ id }) => id === step.stepId)
      : undefined;
    const label = configured?.name?.trim();
    const filterDsl = configured?.filterDsl?.trim();
    return {
      ...step,
      ...(label ? { label } : {}),
      ...(filterDsl && filterDsl.length <= MAX_STEP_FILTER_DSL_LENGTH
        ? { filterDsl }
        : {}),
    };
  });
}
const goalSummary = z.object({
  data: z.object({ summary: goalMetrics, goal: z.unknown().optional() }),
  meta: z.unknown().optional(),
});
const goalTrend = z.object({
  data: z.object({
    goal: z.unknown().optional(),
    timeseries: z.array(
      goalMetrics.extend({ timestampMs: z.number().finite() }),
    ),
  }),
  meta: z.unknown().optional(),
});
const eventSummary = z.object({
  data: z.object({
    events: z.number().finite(),
    eventTypes: z.number().finite(),
    sessions: z.number().finite(),
    visitors: z.number().finite(),
    avgEventsPerSession: z.number().finite(),
  }),
  meta: z.unknown().optional(),
});
const eventTrend = z.object({
  data: z.object({
    data: z.array(
      z.object({
        timestampMs: z.number().finite(),
        totalEvents: z.number().finite(),
      }),
    ),
  }),
  meta: z.unknown().optional(),
});
const funnelResult = z.object({
  data: z.object({
    funnel: z.unknown().optional(),
    analysis: z.object({
      progressionScope: z.string(),
      steps: z.array(
        z.object({
          stepId: z.string(),
          index: z.number(),
          progression: z.object({
            count: z.number(),
            conversionRate: z.number(),
            stepConversionRate: z.number(),
            dropOffCount: z.number(),
            dropOffRate: z.number(),
          }),
        }),
      ),
      summary: z.object({
        totalProgressions: z.number(),
        convertedProgressions: z.number(),
        overallConversionRate: z.number(),
        largestDropOffStepIndex: z.number().nullable(),
      }),
    }),
  }),
  meta: z.unknown().optional(),
});
const eventFields = {
  "event.count": "events",
  "event.types": "eventTypes",
  "event.sessions": "sessions",
  "event.visitors": "visitors",
  "event.avg-per-session": "avgEventsPerSession",
} as const;
function goalValue(id: string, m: z.infer<typeof goalMetric>) {
  return id === "goal.total"
    ? m.total
    : id === "goal.converted"
      ? m.converted
      : m.total
        ? m.conversionRate
        : null;
}
const perfSample = z.object({
  avg: z.number().finite().nullable(),
  p50: z.number().finite().nullable(),
  p75: z.number().finite().nullable(),
  p95: z.number().finite().nullable(),
  samples: z.number().nonnegative(),
});
const perfSummary = z.object({
  data: z.object({ metrics: z.record(z.string(), perfSample) }),
  meta: z.unknown().optional(),
});
const perfTrend = z.object({
  data: z.object({
    interval: z.enum(["minute", "hour", "day", "week", "month"]),
    series: z.record(
      z.string(),
      z.array(
        perfSample.extend({ timestamp: z.string().datetime({ offset: true }) }),
      ),
    ),
  }),
  meta: z.unknown().optional(),
});
const categoryRow = z.object({
  key: z.string(),
  label: z.string(),
  views: z.number().finite(),
  sessions: z.number().finite(),
  visitors: z.number().finite(),
});
const categoryResponse = z.object({
  data: z.object({
    items: z.array(categoryRow),
    pagination: z.object({ hasMore: z.boolean() }),
  }),
  meta: z.unknown().optional(),
});
const privateCategoryResponse = z.object({
  data: z.object({
    items: z.array(
      categoryRow.extend({
        key: z.string().optional(),
        value: z.string().optional(),
        kind: z.string().optional(),
      }),
    ),
    pagination: z.object({ hasMore: z.boolean() }),
    totalViews: z.number().finite().optional(),
  }),
  meta: z.unknown().optional(),
});
const eventCategoryResponse = z.object({
  data: z.object({
    items: z.array(
      categoryRow
        .omit({ key: true })
        .extend({ eventKey: z.string(), kind: z.string() }),
    ),
    pagination: z.object({ hasMore: z.boolean() }),
  }),
  meta: z.unknown().optional(),
});
const retentionResponse = z.object({
  data: z.object({
    granularity: z.string(),
    cohorts: z.array(
      z.object({
        bucket: z.number(),
        size: z.number(),
        periods: z.array(
          z.object({
            index: z.number(),
            visitors: z.number(),
            rate: z.number(),
          }),
        ),
      }),
    ),
  }),
  meta: z.unknown().optional(),
});
const realtimeResponse = z.object({
  data: z.object({
    activeNow: z.number().finite(),
    asOf: z.number(),
    realtimeOnlineTrend: realtimeOnlineTrendSchema.optional(),
  }),
  meta: z.unknown().optional(),
});
export const DASHBOARD_CARD_QUERY_LIMIT = CARD_DATA_LIMITS.uniqueQueries;
type BindingRead = {
  slotId: string;
  bindingId: string;
  definitionId: string;
  shape: string;
  status: string;
  [key: string]: unknown;
};
interface CardRead {
  cardId: string;
  visualization: string;
  status: string;
  bindings: BindingRead[];
  queriesExecuted: number;
  queryLimit: number;
  comparison: string;
}
export async function readDashboardCardData(
  config: DashboardConfig,
  card: DashboardCard,
  execute: DashboardQuery,
  timeRange: unknown,
  now: number,
  canvasV2 = false,
  privateDashboard = false,
  requestedInterval?: DashboardInterval,
  readRawFixedViewsSet?: ReadRawFixedViewsSet,
  referenceRead = false,
): Promise<CardRead> {
  // A previous period reads deeper than the current top rows, so a category
  // that ranked lower then is not mistaken for a new one.
  const categoryRows = referenceRead
    ? CARD_DATA_LIMITS.geoRows
    : CARD_DATA_LIMITS.categoryRows;
  const requested =
    timeRange === undefined
      ? undefined
      : AnalyticsTimeRangeInputDtoSchema.parse(timeRange);
  const zone = requested?.timeZone ?? "UTC";
  if (!isReportingTimeZone(zone)) throw Error("invalid_time_zone");
  const resolved = requested
    ? resolveApiV1TimeRange(requested, now)
    : undefined;
  if (
    requested &&
    (!resolved ||
      Date.parse(resolved.to) - Date.parse(resolved.from) > 366 * 86400000)
  )
    throw Error("invalid_range");
  const windowOptions = {
    timeZone: zone,
    interval: privateDashboard ? requestedInterval : undefined,
  };
  const global = resolved
    ? resolveTimeWindow("custom", now, {
        ...windowOptions,
        customRange: {
          from: Date.parse(resolved.from),
          to: Date.parse(resolved.to),
        },
      })
    : resolveTimeWindow(config.defaults.range.preset, now, windowOptions);
  const globalFilter = parseBindingFilter(config.defaults.filterDsl);
  if (!globalFilter) throw Error("invalid_input");
  let remaining = DASHBOARD_CARD_QUERY_LIMIT;
  const results: BindingRead[] = [];
  const cache = new Map<string, Promise<unknown>>();
  async function query(input: Parameters<DashboardQuery>[0]) {
    const key = JSON.stringify(input);
    let pending = cache.get(key);
    if (!pending) {
      if (remaining <= 0) throw Error("query_too_expensive");
      remaining--;
      pending = execute(input);
      cache.set(key, pending);
    }
    return pending;
  }
  // Reuse the existing adapter for a single derived binding, sharing the
  // outer query cache and budget. Only the synthetic card is substituted.
  async function readOne(
    slotId: string,
    type: SlotType,
    binding: Binding,
    comparisonOff = false,
  ) {
    const single = {
      ...card,
      slots: { [slotId]: { type, bindings: [binding] } },
    };
    const derived = comparisonOff
      ? {
          ...config,
          defaults: {
            ...config.defaults,
            comparison: { mode: "off" as const },
          },
        }
      : config;
    const result = await readDashboardCardData(
      derived,
      single,
      query,
      timeRange,
      now,
      canvasV2,
      privateDashboard,
      requestedInterval,
      readRawFixedViewsSet,
      referenceRead || comparisonOff,
    );
    return result.bindings[0];
  }
  const pointSchema = z.array(
    z.object({
      timestampMs: z.number(),
      value: z.number().finite().nullable(),
    }),
  );
  function numeric(value: unknown) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  for (const [slotId, slot] of Object.entries(card.slots)) {
    if (!slot.type) continue;
    const { definitionId, shape } = slot.type;
    const definition = dataDefinition(definitionId);
    for (const binding of slot.bindings) {
      const identity = {
        slotId,
        bindingId: binding.id,
        definitionId,
        shape,
        unit: definition?.unit,
      };
      if (
        !(canvasV2 ? supportsCanvasFixedCardData : supportsCardData)(
          definitionId,
          shape,
          binding.source.type,
          privateDashboard,
        )
      ) {
        results.push({
          ...identity,
          status: "unsupported",
          reason: "card_binding_not_supported",
        });
        continue;
      }
      if (
        config.defaults.comparison.mode === "previous" &&
        !definition?.realtime
      ) {
        if (
          !["scalar", "time-series"].includes(shape) &&
          !(canvasV2 && shape === "category-series")
        ) {
          results.push({
            ...identity,
            status: "unsupported",
            reason: "card_comparison_not_supported",
          });
          continue;
        }
        const current = await readOne(slotId, slot.type, binding, true);
        if (!current || current.status !== "ok") {
          results.push(
            current ?? {
              ...identity,
              status: "error",
              reason: "data_unavailable",
            },
          );
          continue;
        }
        const window = bindingWindow(global, binding.context.range, now);
        const previous = previousWindow(window);
        if (previous.from < 0) {
          results.push({
            ...current,
            status: "error",
            reason: "invalid_reference_range",
          });
          continue;
        }
        const reference = await readOne(
          slotId,
          slot.type,
          {
            ...binding,
            context: {
              ...binding.context,
              range: { preset: "custom", from: previous.from, to: previous.to },
            },
          },
          true,
        );
        if (!reference || reference.status !== "ok") {
          results.push({
            ...current,
            status: "partial",
            referenceStatus: reference?.status ?? "error",
            referenceReason: reference?.reason ?? "data_unavailable",
          });
          continue;
        }
        results.push({
          ...current,
          referenceStatus: "ok",
          referenceRange: reference.range,
          referenceMeta: reference.meta,
          ...(shape === "scalar"
            ? { referenceValue: reference.value }
            : shape === "category-series"
              ? {
                  referenceSeries: reference.series,
                  referenceShareBasis: reference.shareBasis,
                }
              : { referencePoints: reference.points }),
        });
        continue;
      }
      if (definitionId === "calculated") {
        const params = calculatedParamsSchema.safeParse(
          slot.type.semanticParams,
        );
        const formula = params.success
          ? parseFormula(params.data.formula)
          : null;
        if (!params.success || !formula?.ok) {
          results.push({
            ...identity,
            status: "error",
            reason: "invalid_formula",
          });
          continue;
        }
        const values: Partial<Record<OperandKey, number | null>> = {};
        const operands: Record<string, unknown> = {};
        const series = new Map<
          number,
          Partial<Record<OperandKey, number | null>>
        >();
        let failed = false;
        let overloaded = false;
        for (const key of formula.operands) {
          const operand = params.data.operands[key];
          if (
            !operand ||
            operand.definitionId === "calculated" ||
            operand.definitionId === "realtime.active-visitors"
          ) {
            failed = true;
            operands[key] = {
              status: "unsupported",
              reason: "operand_not_supported",
            };
            continue;
          }
          const conditions = [
            binding.context.filterDsl,
            operand.filterDsl,
          ].filter((condition) => condition.trim());
          const derived: Binding = {
            ...binding,
            source:
              operand.source === "inherit" ? binding.source : operand.source,
            sourceParams: operand.goalId ? { goalId: operand.goalId } : {},
            context: {
              ...binding.context,
              filterDsl:
                conditions.length > 1
                  ? conditions
                      .map((condition) => "(" + condition + ")")
                      .join(" AND ")
                  : (conditions[0] ?? ""),
            },
          };
          const result = await readOne(
            slotId,
            {
              definitionId: operand.definitionId,
              shape,
              semanticParams: operand.semanticParams,
            },
            derived,
            true,
          );
          if (!result || result.status !== "ok") {
            failed = true;
            overloaded ||= result?.reason === "temporarily_unavailable";
            operands[key] = {
              status: result?.status ?? "error",
              reason: result?.reason ?? "data_unavailable",
            };
            continue;
          }
          operands[key] = {
            status: "ok",
            definitionId: operand.definitionId,
            range: result.range,
            meta: result.meta,
          };
          if (shape === "scalar") values[key] = numeric(result.value);
          else {
            const points = pointSchema.safeParse(result.points);
            if (!points.success) {
              failed = true;
              continue;
            }
            for (const point of points.data) {
              const row = series.get(point.timestampMs) ?? {};
              row[key] = point.value;
              series.set(point.timestampMs, row);
            }
          }
        }
        const calculatedRange = bindingWindow(
          global,
          binding.context.range,
          now,
        );
        const common = {
          ...identity,
          format: params.data.format,
          formula: params.data.formula,
          operands,
          range: {
            kind: "absolute",
            from: new Date(calculatedRange.from).toISOString(),
            to: new Date(calculatedRange.to).toISOString(),
            timeZone: calculatedRange.timeZone,
          },
        };
        if (failed) {
          results.push({
            ...common,
            status: "error",
            reason: overloaded
              ? "temporarily_unavailable"
              : "operand_unavailable",
          });
          continue;
        }
        results.push({
          ...common,
          status: "ok",
          ...(shape === "scalar"
            ? { value: numeric(evaluateFormula(formula.node, values)) }
            : {
                points: [...series.entries()]
                  .sort((a, b) => a[0] - b[0])
                  .map(([timestampMs, row]) => ({
                    timestampMs,
                    value: numeric(evaluateFormula(formula.node, row)),
                  })),
              }),
        });
        continue;
      }
      if (definitionId === "realtime.active-visitors") {
        try {
          const response = realtimeResponse.parse(
            await query({
              subject: {
                type: "site",
                id: binding.source.type === "site" ? binding.source.siteId : "",
              },
              type: "realtime",
              timeRange: {
                kind: "absolute",
                from: new Date(now - 60000).toISOString(),
                to: new Date(now).toISOString(),
                timeZone: zone,
              },
            }),
          );
          results.push({
            ...identity,
            status: "ok",
            value: response.data.activeNow,
            asOf: response.data.asOf,
            ...(response.data.realtimeOnlineTrend
              ? { realtimeOnlineTrend: response.data.realtimeOnlineTrend }
              : {}),
            meta: response.meta,
            rangeIgnored: true,
            filterIgnored: true,
          });
        } catch (error) {
          results.push({
            ...identity,
            status: "error",
            reason: fixedReadFailure(error),
          });
        }
        continue;
      }
      const filters = effectiveBindingFilters(
        globalFilter,
        config.defaults.scopePreference,
        binding.context,
      );
      if (!filters.ok) {
        results.push({ ...identity, status: "error", reason: filters.reason });
        continue;
      }
      const window = bindingWindow(global, binding.context.range, now);
      if (
        window.to - window.from > 366 * 86400000 ||
        window.from >= window.to
      ) {
        results.push({ ...identity, status: "error", reason: "invalid_range" });
        continue;
      }
      if (
        !privateDashboard &&
        shape === "time-series" &&
        window.interval === "minute"
      ) {
        results.push({
          ...identity,
          status: "unsupported",
          reason: "minute_interval_not_supported",
        });
        continue;
      }
      const source = binding.source;
      const expression = formatFilterDsl(filters.filters);
      const sharedArgs = {
        timeRange: {
          kind: "absolute" as const,
          from: new Date(window.from).toISOString(),
          to: new Date(window.to).toISOString(),
          timeZone: window.timeZone,
        },
        ...(filters.filters.root && expression
          ? { filter: { type: "dsl" as const, expression } }
          : {}),
        scope: filterScopePreferenceFromDocument(filters.filters) ?? "auto",
      };
      if (source.type === "sites") {
        // Every query goes through the caller's target authorization. Never
        // return a partial set as a complete aggregate, even on budget failure.
        const metas: unknown[] = [];
        const scopedIdentity = {
          ...identity,
          range: sharedArgs.timeRange,
          siteCount: source.siteIds.length,
          aggregation: "sum_of_site_counts",
          visitorDeduplication: "within_site_only",
        };
        try {
          if (
            readRawFixedViewsSet &&
            shape === "scalar" &&
            definitionId === "traffic.views"
          ) {
            if (
              !sharedArgs.filter &&
              (sharedArgs.scope === "auto" || sharedArgs.scope === "event")
            ) {
              const grouped = await readRawFixedViewsSet({
                siteIds: source.siteIds,
                timeRange: sharedArgs.timeRange,
                scopePreference: sharedArgs.scope,
              });
              if (grouped) {
                if (!grouped.ok)
                  throw Error(
                    grouped.error.kind === "query-cost-exceeded"
                      ? "query_too_expensive"
                      : exploreFailure(grouped.error),
                  );
                results.push({
                  ...scopedIdentity,
                  status: "ok",
                  value: grouped.data,
                  // Each proven raw member used identical window and scope.
                  // Preserve the existing fixed surface's provenance envelope.
                  meta: {
                    sources: source.siteIds.map(() => grouped.meta),
                    approximateVisitors: true,
                  },
                });
                continue;
              }
            }
            // An unproved set keeps the old bounded mode. A set whose size
            // could never fit it must not partially dispatch legacy fact SQL.
            if (source.siteIds.length > DASHBOARD_CARD_QUERY_LIMIT)
              throw Error("query_too_expensive");
          }
          const responses = [];
          for (const siteId of source.siteIds) {
            const subject = { type: "site" as const, id: siteId };
            const raw =
              shape === "scalar"
                ? overviewSchema.parse(
                    await query({ ...sharedArgs, subject, type: "overview" }),
                  )
                : trendSchema.parse(
                    await query({
                      ...sharedArgs,
                      subject,
                      type: "timeseries",
                      params: { interval: window.interval },
                    }),
                  );
            metas.push(raw.meta);
            const metrics = (m: Metrics) => ({
              ...m,
              avgDurationMs: m.sessions ? m.totalDurationMs / m.sessions : 0,
              bounceRate: m.sessions ? m.bounces / m.sessions : 0,
            });
            if ("current" in raw.data) {
              responses.push({ ok: true, data: metrics(raw.data.current) });
            } else {
              const interval = window.interval;
              responses.push({
                ok: true,
                data: metrics({
                  views: 0,
                  sessions: 0,
                  visitors: 0,
                  bounces: 0,
                  totalDurationMs: 0,
                }),
                detail: {
                  interval,
                  data: raw.data.points.map((point, bucket) => ({
                    ...metrics(point),
                    timestampMs: point.timestampMs,
                    bucket,
                    source: "detail" as const,
                  })),
                },
              });
            }
          }
          const merged = mergeOverviews(responses);
          if (!merged) throw Error("data_unavailable");
          results.push({
            ...scopedIdentity,
            status: "ok",
            // Site counts are summed: visitors are deduplicated within each
            // site only, so a visitor total is an estimate; additive counts
            // such as views and sessions stay exact.
            meta: { sources: metas, approximateVisitors: true },
            ...(shape === "scalar"
              ? { value: trafficMetricValue(definitionId, merged.data) }
              : {
                  points: (merged.detail?.data ?? []).map((point) => ({
                    timestampMs: point.timestampMs,
                    value: trafficMetricValue(definitionId, point),
                  })),
                }),
          });
        } catch (error) {
          results.push({
            ...identity,
            status: "error",
            reason: fixedReadFailure(error),
          });
        }
        continue;
      }
      const args = {
        ...sharedArgs,
        subject:
          source.type === "site"
            ? { type: "site" as const, id: source.siteId }
            : { type: "team" as const, id: source.teamId },
      };
      if (shape === "matrix" || shape === "geo-series") {
        if (
          shape === "matrix" &&
          window.to - window.from > CARD_DATA_LIMITS.heatmapMaxDays * 86400000
        ) {
          results.push({
            ...identity,
            status: "unsupported",
            reason: "heatmap_range_too_long",
          });
          continue;
        }
        try {
          if (shape === "matrix") {
            const response = trendSchema.parse(
              await query({
                ...args,
                type: "timeseries",
                params: { interval: "hour" },
              }),
            );
            const measure =
              definitionId === "traffic.views" ? "views" : "sessions";
            results.push({
              ...identity,
              status: "ok",
              range: args.timeRange,
              measure,
              interval: "hour",
              timeZone: window.timeZone,
              dayIndex: "monday=0",
              aggregation: "sum_of_hourly_buckets",
              cells: hourlyMatrix(
                response.data.points,
                measure,
                window.timeZone,
              ),
              meta: response.meta,
            });
          } else {
            const response = categoryResponse.parse(
              await query({
                ...args,
                type: "breakdown",
                params: {
                  dimension: "geo.country",
                  limit: CARD_DATA_LIMITS.geoRows,
                },
              }),
            );
            const measure = categoryMeasure(definitionId);
            if (!measure) throw Error("invalid_input");
            results.push({
              ...identity,
              status: "ok",
              range: args.timeRange,
              measure,
              granularity: "country",
              countries: response.data.items.map((row) => ({
                key: row.key,
                label: row.label,
                value: row[measure],
              })),
              truncated: response.data.pagination.hasMore,
              meta: response.meta,
            });
          }
        } catch (error) {
          results.push({
            ...identity,
            status: "error",
            reason: fixedReadFailure(error),
          });
        }
        continue;
      }
      if (shape === "category-series") {
        const dimension = slot.type.semanticParams.dimension;
        if (canvasV2 && source.type === "team" && dimension === "site") {
          try {
            const measure = categoryMeasure(definitionId);
            if (!measure) throw Error("invalid_input");
            const team = z
              .object({
                data: z.object({
                  items: z.array(
                    z.object({
                      siteId: z.string(),
                      name: z.string(),
                      metrics: metricsSchema,
                    }),
                  ),
                  pagination: z.object({ hasMore: z.boolean() }),
                }),
                meta: z.unknown().optional(),
              })
              .parse(
                await query({
                  ...args,
                  type: "team_sites",
                  params: { limit: categoryRows },
                }),
              );
            const items = team.data.items
              .map((site) => ({
                key: site.siteId,
                label: site.name,
                value: site.metrics[measure],
                counts: {
                  views: site.metrics.views,
                  visitors: site.metrics.visitors,
                  sessions: site.metrics.sessions,
                },
              }))
              .sort((a, b) => b.value - a.value || a.key.localeCompare(b.key));
            results.push({
              ...identity,
              status: "ok",
              range: args.timeRange,
              meta: team.meta,
              series: {
                dimension: "site",
                items,
                truncated: team.data.pagination.hasMore,
              },
              shareBasis: team.data.pagination.hasMore
                ? "returned-counts"
                : "site-total",
            });
          } catch (error) {
            results.push({
              ...identity,
              status: "error",
              reason: fixedReadFailure(error),
            });
          }
          continue;
        }
        if (
          typeof dimension !== "string" ||
          !(
            privateDashboard ? privateCanvasDataDimensions : cardDataDimensions
          )(definitionId, binding.source.type).includes(dimension)
        ) {
          results.push({
            ...identity,
            status: "unsupported",
            reason: "card_dimension_not_supported",
          });
          continue;
        }
        try {
          if (dimension === "event.name" && !privateDashboard) {
            const response = eventCategoryResponse.parse(
              await query({
                ...args,
                type: "event_types",
                params: { limit: categoryRows },
              }),
            );
            const series = projectCategory(
              "event.name",
              definitionId,
              response.data.items.map((row) => ({ ...row, key: row.eventKey })),
              response.data.pagination.hasMore,
            );
            results.push({
              ...identity,
              status: "ok",
              range: args.timeRange,
              series,
              shareBasis: "returned-counts",
              meta: response.meta,
            });
          } else if (privateDashboard && isCategoryDimension(dimension)) {
            const measure = categoryMeasure(definitionId);
            if (!measure) throw Error("invalid_input");
            const response = privateCategoryResponse.parse(
              await query({
                ...args,
                type: "breakdown",
                params: {
                  dimension,
                  limit: categoryRows,
                  dashboardCategory: true,
                  sort: measure,
                  includeTotalViews:
                    measure === "views" &&
                    supportsFullViewDistribution(dimension),
                },
              }),
            );
            const series = projectCategory(
              dimension,
              definitionId,
              response.data.items,
              response.data.pagination.hasMore,
              response.data.totalViews,
            );
            results.push({
              ...identity,
              status: "ok",
              range: args.timeRange,
              series: series && {
                ...series,
                items: series.items.map((item, index) => {
                  const { views, visitors, sessions } =
                    response.data.items[index]!;
                  return { ...item, counts: { views, visitors, sessions } };
                }),
              },
              shareBasis: categoryShareBasis(series),
              meta: response.meta,
            });
          } else {
            const response = categoryResponse.parse(
              await query({
                ...args,
                type: "breakdown",
                params: { dimension, limit: categoryRows },
              }),
            );
            const measure = categoryMeasure(definitionId);
            if (!measure) throw Error("invalid_input");
            results.push({
              ...identity,
              status: "ok",
              range: args.timeRange,
              series: {
                dimension,
                items: response.data.items.map((row) => ({
                  key: row.key,
                  label: row.label,
                  value: row[measure],
                  counts: {
                    views: row.views,
                    visitors: row.visitors,
                    sessions: row.sessions,
                  },
                })),
                truncated: response.data.pagination.hasMore,
              },
              shareBasis: "returned-counts",
              meta: response.meta,
            });
          }
        } catch (error) {
          results.push({
            ...identity,
            status: "error",
            reason: fixedReadFailure(error),
          });
        }
        continue;
      }
      const performance = performanceMetric(definitionId);
      if (
        !privateDashboard &&
        performance &&
        shape === "time-series" &&
        window.interval !== CARD_DATA_LIMITS.performanceTrendInterval
      ) {
        results.push({
          ...identity,
          status: "unsupported",
          reason: "performance_interval_not_supported",
        });
        continue;
      }
      if (
        definitionId === "retention.cohorts" &&
        window.to - window.from > CARD_DATA_LIMITS.retentionMaxDays * 86400000
      ) {
        results.push({
          ...identity,
          status: "error",
          reason: "retention_range_too_long",
        });
        continue;
      }
      try {
        if (performance) {
          const statistic = performanceStatistic(
            slot.type.semanticParams.statistic,
          );
          if (shape === "scalar") {
            const response = perfSummary.parse(
              await query({
                ...args,
                type: "performance",
                params: { mode: "summary" },
              }),
            );
            const sample = response.data.metrics[performance];
            results.push({
              ...identity,
              status: "ok",
              range: args.timeRange,
              statistic,
              value: sample && sample.samples > 0 ? sample[statistic] : null,
              samples: sample?.samples ?? 0,
              meta: response.meta,
            });
          } else {
            const response = perfTrend.parse(
              await query({
                ...args,
                type: "performance",
                params: {
                  mode: "timeseries",
                  ...(privateDashboard ? { interval: window.interval } : {}),
                },
              }),
            );
            if (response.data.interval !== window.interval)
              throw Error("invalid_performance_interval");
            results.push({
              ...identity,
              status: "ok",
              range: args.timeRange,
              statistic,
              points: (response.data.series[performance] ?? []).map(
                (sample) => ({
                  timestampMs: Date.parse(sample.timestamp),
                  value: sample.samples > 0 ? sample[statistic] : null,
                  samples: sample.samples,
                }),
              ),
              meta: response.meta,
            });
          }
        } else if (definitionId === "retention.cohorts") {
          const granularity =
            slot.type.semanticParams.granularity === "day" ? "day" : "week";
          const { startEvent, returnEvent } = slot.type.semanticParams;
          const response = retentionResponse.parse(
            await query({
              ...args,
              type: "retention",
              params: {
                granularity,
                ...(typeof startEvent === "string" && parseEventKey(startEvent)
                  ? { startEvent }
                  : {}),
                ...(typeof returnEvent === "string" &&
                parseEventKey(returnEvent)
                  ? { returnEvent }
                  : {}),
              },
            }),
          );
          results.push({
            ...identity,
            status: "ok",
            range: args.timeRange,
            granularity: response.data.granularity,
            cohorts: response.data.cohorts,
            meta: response.meta,
          });
        } else if (isGoalDefinition(definitionId)) {
          const goalId = binding.sourceParams.goalId;
          if (typeof goalId !== "string" || !goalId)
            throw Error("invalid_input");
          const basis = goalBasis(slot.type.semanticParams.basis);
          if (shape === "scalar") {
            const response = goalSummary.parse(
              await query({
                ...args,
                type: "goal_summary",
                params: { goalId },
              }),
            );
            results.push({
              ...identity,
              status: "ok",
              range: args.timeRange,
              value: goalValue(definitionId, response.data.summary[basis]),
              ...(canvasV2 && privateDashboard
                ? labelResource("goal", response.data.goal)
                : {}),
              meta: response.meta,
            });
          } else {
            const response = goalTrend.parse(
              await query({
                ...args,
                type: "goal_timeseries",
                params: { goalId, interval: window.interval },
              }),
            );
            results.push({
              ...identity,
              status: "ok",
              range: args.timeRange,
              points: response.data.timeseries.map((point) => ({
                timestampMs: point.timestampMs,
                value: goalValue(definitionId, point[basis]),
              })),
              ...(canvasV2 && privateDashboard
                ? labelResource("goal", response.data.goal)
                : {}),
              meta: response.meta,
            });
          }
        } else if (isEventDefinition(definitionId)) {
          if (shape === "scalar") {
            const response = eventSummary.parse(
              await query({ ...args, type: "events" }),
            );
            results.push({
              ...identity,
              status: "ok",
              range: args.timeRange,
              value:
                response.data[
                  eventFields[definitionId as keyof typeof eventFields]
                ],
              meta: response.meta,
            });
          } else {
            const response = eventTrend.parse(
              await query({
                ...args,
                type: "event_trend",
                params: { interval: window.interval },
              }),
            );
            results.push({
              ...identity,
              status: "ok",
              range: args.timeRange,
              points: response.data.data.map((point) => ({
                timestampMs: point.timestampMs,
                value: point.totalEvents,
              })),
              meta: response.meta,
            });
          }
        } else if (definitionId === "funnel.steps") {
          const funnelId = binding.sourceParams.funnelId;
          if (typeof funnelId !== "string" || !funnelId)
            throw Error("invalid_input");
          const response = funnelResult.parse(
            await query({ ...args, type: "funnel", params: { funnelId } }),
          );
          results.push({
            ...identity,
            status: "ok",
            range: args.timeRange,
            steps: canvasV2
              ? canvasFunnelSteps(
                  response.data.analysis.steps,
                  response.data.funnel,
                )
              : response.data.analysis.steps,
            progressionScope: response.data.analysis.progressionScope,
            summary: response.data.analysis.summary,
            ...(canvasV2 && privateDashboard
              ? labelResource("funnel", response.data.funnel)
              : {}),
            meta: response.meta,
          });
        } else if (shape === "scalar") {
          const response = overviewSchema.parse(
            await query({ ...args, type: "overview" }),
          );
          results.push({
            ...identity,
            status: "ok",
            range: args.timeRange,
            value: trafficValue(definitionId, response.data.current),
            meta: response.meta,
          });
        } else {
          const response = trendSchema.parse(
            await query({
              ...args,
              type: "timeseries",
              params: { interval: window.interval },
            }),
          );
          results.push({
            ...identity,
            status: "ok",
            range: args.timeRange,
            points: response.data.points.map((point) => ({
              timestampMs: point.timestampMs,
              value: trafficValue(definitionId, point),
            })),
            meta: response.meta,
          });
        }
      } catch (error) {
        results.push({
          ...identity,
          status: "error",
          reason: fixedReadFailure(error),
        });
      }
    }
  }
  return {
    cardId: card.id,
    visualization: card.visualization.type,
    status:
      results.length === 0
        ? card.visualization.type === "text"
          ? "not_applicable"
          : "unavailable"
        : results.every((item) => item.status === "ok")
          ? "ok"
          : results.some(
                (item) => item.status === "ok" || item.status === "partial",
              )
            ? "partial"
            : "unavailable",
    bindings: results,
    queriesExecuted: DASHBOARD_CARD_QUERY_LIMIT - remaining,
    queryLimit: DASHBOARD_CARD_QUERY_LIMIT,
    comparison:
      config.defaults.comparison.mode === "off" ? "not_executed" : "previous",
  };
}

/**
 * P3 reads execute the same authorized fixed definitions as #258 and the
 * existing bounded P2 Explore adapter. Authority is supplied by the host
 * after authenticating the viewer; config never contributes identity.
 */
export type CanvasQueryIntent =
  | { readonly kind: "fixed"; readonly input: DashboardQueryInput }
  | {
      readonly kind: "explore";
      readonly siteId: string;
      readonly input: CanvasExploreQueryDto;
      readonly pageSeriesLimit?: number;
      readonly filters: FilterDocument;
      readonly factBrush?: ExploreFactBrush;
    };

export interface CanvasHeaderReference {
  readonly mode: "same" | "previous";
  readonly filters?: FilterDocument;
}

export interface CanvasCardReadOptions {
  /** Set while reading the header's previous period. */
  readonly referenceRead?: boolean;
  readonly nowMs: number;
  readonly timeRange?: unknown;
  readonly signal?: AbortSignal;
  readonly scheduler?: CanvasRequestScheduler;
  /** Trusted host mode; never configurable from a dashboard or API input. */
  readonly privateDashboard?: boolean;
  /** Set only after the existing validated portable private owner draft path. */
  readonly ownerDraftNativeReads?: boolean;
  /** A view only shows the card, so it reads and computes nothing that the
   * visualization does not use. Editors and data exports leave this off. */
  readonly visibleOnly?: boolean;
  /** Private Web granularity, bounded by the existing binding-window rules. */
  readonly interval?: DashboardInterval;
  /** Private Web header choice, parsed by the host, never from stored query. */
  readonly reference?: CanvasHeaderReference;
  readonly factBrush?: ExploreFactBrush;
  readonly authorize: (
    intent: CanvasQueryIntent,
  ) => Promise<readonly unknown[] | null>;
  /** Private host preflight: prove the whole explicit set before the legacy
   * fixed provider fans out, not one member after another has read facts. */
  readonly authorizeSiteSet?: (
    siteIds: readonly string[],
  ) => Promise<readonly unknown[] | null>;
  /** Private team dashboard only: an exact raw plan, or no additional capability. */
  readonly resolveRawFixedViews?: (
    input: RawFixedViewsSetInput,
    signal?: AbortSignal,
  ) => Promise<
    ((signal: AbortSignal) => Promise<AnalyticsResult<number>>) | null
  >;
  readonly executeFixed: (
    input: DashboardQueryInput,
    signal: AbortSignal,
  ) => Promise<unknown>;
  /** How fixed reads that can share a scan of the data run together. */
  readonly mergeFixed?: (
    input: DashboardQueryInput,
  ) => CanvasReadMerge | undefined;
  /** Only the authenticated private host supplies the verified scoped resolver. */
  readonly resolveScopedExplore?: (
    source: CanvasScopedExploreSource,
  ) => Promise<ResolvedCanvasScopedExplore | null>;
  readonly executeExplore?: (
    siteId: string,
    input: CanvasExploreQueryDto,
    filters: FilterDocument,
    signal: AbortSignal,
    factBrush?: ExploreFactBrush,
    pageSeriesLimit?: number,
  ) => Promise<CanvasExploreResult>;
}

// The scheduler shares the page across cards, including its sampling provenance.
export type CanvasExploreResult = AnalyticsResult<ExploreResult> & {
  readonly demoSampled?: true;
};

export type CanvasQueryRead =
  | {
      readonly status: "ok" | "partial";
      readonly demoSampled?: true;
      readonly queryId: string;
      readonly current: TypedDataset;
      readonly reference?: TypedDataset;
      readonly referenceReason?: string;
      readonly continuationReason?: string;
    }
  | {
      readonly status: "error";
      readonly queryId: string;
      readonly code: string;
      readonly path?: string;
    };

export interface CanvasCardRead {
  /** Demo Explore used a sample of visit or event facts for this result. */
  readonly demoSampled?: boolean;
  readonly cardId: string;
  readonly status: "ok" | "partial" | "unavailable" | "not_applicable";
  readonly queriesExecuted: number;
  readonly queryLimit: number;
  readonly queries: readonly CanvasQueryRead[];
  readonly datasets: readonly TypedDataset[];
  readonly referenceDatasets: readonly TypedDataset[];
  readonly transformIssues: readonly {
    readonly side: "current" | "reference";
    readonly issue: CanvasTransformIssue;
  }[];
}

type CanvasExecute = <T>(
  intent: CanvasQueryIntent,
  execute: (signal: AbortSignal) => Promise<T>,
  sourceAuthority?: readonly unknown[],
) => Promise<T>;

// The normalized storage version is optional for generic executors.
export type CanvasReadableConfig = Pick<
  DashboardConfigV2,
  "defaults" | "layout"
> & { readonly version?: DashboardConfigV2["version"] };
type CanvasReadableQuery = DashboardCardV2["queries"][number];
type ResolvedCanvasRead = <T>(
  authority: readonly unknown[],
  operation: readonly unknown[],
  execute: (signal: AbortSignal) => Promise<T>,
  merge?: CanvasReadMerge,
) => Promise<T>;

function comparisonMode(
  config: CanvasReadableConfig,
  query: Pick<DashboardQueryV2, "context">,
) {
  const { comparison } = query.context;
  return comparison === "previous" || comparison === "off"
    ? comparison
    : comparison === "never"
      ? "off"
      : config.defaults.comparison.mode;
}

/** The header Compare button wins over a card that only switched its own
 * comparison off; a card that authors its own previous-period comparison
 * keeps it, and one set to never compare ignores the header too. */
function headerReference(
  query: Pick<DashboardQueryV2, "context">,
  options: CanvasCardReadOptions,
): CanvasHeaderReference | undefined {
  const { comparison } = query.context;
  return options.privateDashboard &&
    query.context.filterMode === "inherit" &&
    comparison !== "previous" &&
    comparison !== "never"
    ? options.reference
    : undefined;
}

function referenceConfig(
  config: CanvasReadableConfig,
  header: CanvasHeaderReference,
): CanvasReadableConfig {
  return header.filters
    ? {
        ...config,
        defaults: {
          ...config.defaults,
          filterDsl: formatFilterDsl(header.filters),
        },
      }
    : config;
}

function requestedReferenceWindow(
  header: CanvasHeaderReference,
  current: TimeWindow,
) {
  return header.mode === "same" ? current : previousComparisonWindow(current);
}

export class CanvasRequestWindowError extends Error {
  constructor(readonly code: "invalid_range" | "invalid_time_zone") {
    super(code);
  }
}

export function canvasGlobalWindow(
  config: CanvasReadableConfig,
  options: Pick<
    CanvasCardReadOptions,
    "nowMs" | "timeRange" | "interval" | "privateDashboard"
  >,
) {
  if (options.timeRange === undefined)
    return resolveTimeWindow(config.defaults.range.preset, options.nowMs, {
      timeZone: "UTC",
      interval: options.privateDashboard ? options.interval : undefined,
    });
  const requested = AnalyticsTimeRangeInputDtoSchema.safeParse(
    options.timeRange,
  );
  if (!requested.success) throw new CanvasRequestWindowError("invalid_range");
  const zone = requested.data.timeZone ?? "UTC";
  if (!isReportingTimeZone(zone))
    throw new CanvasRequestWindowError("invalid_time_zone");
  const resolved = resolveApiV1TimeRange(requested.data, options.nowMs);
  if (!resolved) throw new CanvasRequestWindowError("invalid_range");
  const from = Date.parse(resolved.from);
  const to = Date.parse(resolved.to);
  if (to <= from || to - from > 366 * 86400000)
    throw new CanvasRequestWindowError("invalid_range");
  return resolveTimeWindow("custom", options.nowMs, {
    timeZone: zone,
    interval: options.privateDashboard ? options.interval : undefined,
    customRange: { from, to },
  });
}

function absoluteCanvasRange(window: TimeWindow) {
  return {
    from: new Date(window.from).toISOString(),
    to: new Date(window.to).toISOString(),
    timeZone: window.timeZone,
  };
}

/**
 * A card keeps the first rows of a category query, so without an authored
 * sort the largest categories come first; time buckets keep their own order.
 */
function rankedDefinition(
  definition: Extract<CanvasReadableQuery, { kind: "explore" }>["definition"],
) {
  const measure = definition.measures?.[0];
  if (definition.sort || !measure || !definition.dimensions?.length)
    return definition;
  const timed = definition.dimensions.some(
    ({ field }) =>
      "field" in field &&
      (field.field === "visitedAt" ||
        field.field === "occurredAt" ||
        isEntityTimeField(field.field)),
  );
  return timed
    ? definition
    : { ...definition, sort: { id: measure.id, direction: "desc" as const } };
}

function prepareCanvasExplorePage(
  config: CanvasReadableConfig,
  query: Extract<CanvasReadableQuery, { kind: "explore" }>,
  global: TimeWindow,
  options: CanvasCardReadOptions,
  globalFilter: FilterDocument,
):
  | Extract<CanvasQueryRead, { status: "error" }>
  | (CanvasExplorePage & {
      readonly status: "ready";
      readonly compare: boolean;
    }) {
  const effective = effectiveBindingFilters(
    globalFilter,
    config.defaults.scopePreference,
    query.context,
  );
  if (!effective.ok)
    return { queryId: query.id, status: "error", code: effective.reason };
  const window = bindingWindow(global, query.context.range, options.nowMs);
  const compare = comparisonMode(config, query) === "previous";
  const reference = compare ? previousWindow(window) : undefined;
  if (reference && reference.from < 0)
    return {
      queryId: query.id,
      status: "error",
      code: "invalid_reference_range",
    };
  const parsed = CanvasExploreQueryDtoSchema.safeParse({
    ...rankedDefinition(query.definition),
    timeRange: { kind: "absolute", ...absoluteCanvasRange(window) },
    scope: filterScopePreferenceFromDocument(effective.filters) ?? "auto",
    ...(effective.filters.root
      ? {
          filter: {
            type: "dsl",
            expression: formatFilterDsl(effective.filters),
          },
        }
      : {}),
    page: { limit: 100 },
    ...(reference
      ? { comparison: { referenceTimeRange: absoluteCanvasRange(reference) } }
      : {}),
  });
  if (!parsed.success)
    return {
      queryId: query.id,
      status: "error",
      code: "invalid_explore_query",
      path:
        "queries." + query.id + "." + parsed.error.issues[0]?.path.join("."),
    };
  const input = parsed.data;
  assertCanvasExploreGrain(input);
  const factBrush =
    options.privateDashboard &&
    query.context.filterMode === "inherit" &&
    options.factBrush?.source === input.source
      ? options.factBrush
      : undefined;
  return {
    status: "ready",
    input,
    compare,
    filters: effective.filters,
    ...(factBrush ? { factBrush } : {}),
  };
}

function exploreFailure(error: AnalyticsDomainError): string {
  return error.kind === "internal" && error.overloaded
    ? "temporarily_unavailable"
    : error.kind;
}

/** The reference is binned on the current period's edges. */
function pinnedDefinition<T extends object>(
  definition: T,
  current: TypedDataset,
): T {
  if (!("statistics" in definition) || !definition.statistics)
    return definition;
  type Pin = Parameters<typeof pinExploreStatisticEdges>;
  const provider = current.metadata.provider as
    { readonly statistics?: Pin[1] } | undefined;
  return {
    ...definition,
    statistics: pinExploreStatisticEdges(
      definition.statistics as Pin[0],
      provider?.statistics ?? [],
    ),
  };
}

async function exploreCanvasQuery(
  config: CanvasReadableConfig,
  query: Extract<CanvasReadableQuery, { kind: "explore" }>,
  global: TimeWindow,
  options: CanvasCardReadOptions,
  run: CanvasExecute,
  runResolved: ResolvedCanvasRead,
  hasContinuationBudget: (reserve?: number) => boolean | Promise<boolean>,
  resolvedScope?: ResolvedCanvasScopedExplore,
  admittedFirstPage?: CanvasExploreResult,
  /** A condition that may stand in for reading every further page. */
  pushedFilter?: (window: TimeWindow, pageSize: number) => string | undefined,
  /** A step needs a reference period read as completely as the current one,
   * which a native comparison does not declare. */
  separateReference = false,
  pageSeriesLimit?: number,
): Promise<CanvasQueryRead> {
  const source = query.source;
  const siteId = source.type === "site" ? source.siteId : undefined;
  const siteExecute = options.executeExplore;
  const resolver = options.resolveScopedExplore;
  if (siteId === undefined ? !resolver : !siteExecute)
    return {
      queryId: query.id,
      status: "error",
      code: "explore_not_available",
    };
  const scoped =
    source.type === "site"
      ? undefined
      : (resolvedScope ?? (await resolver!(source)));
  if (siteId === undefined && !scoped)
    return {
      queryId: query.id,
      status: "error",
      code: "capability-denied",
    };
  const globalFilter = parseBindingFilter(config.defaults.filterDsl);
  if (!globalFilter)
    return { queryId: query.id, status: "error", code: "invalid_filter" };
  const header =
    headerReference(query, options) ??
    (separateReference && comparisonMode(config, query) === "previous"
      ? { mode: "previous" as const }
      : undefined);
  if (header) {
    const currentWindow = bindingWindow(
      global,
      query.context.range,
      options.nowMs,
    );
    const refWindow = requestedReferenceWindow(header, currentWindow);
    const noHeader = { ...options, reference: undefined };
    const queryWithoutReference = {
      ...query,
      context: {
        ...query.context,
        comparison: "off" as const,
        range: undefined,
      },
    };
    const refConfig = referenceConfig(config, header);
    const refOptions = { ...noHeader, factBrush: undefined };
    // Both sides page under the card's own query budget, so comparing never
    // cuts the current period short. Each page of the current period leaves
    // one for the reference.
    let pages = 1;
    const currentBudget = async () => {
      const more = await hasContinuationBudget(pages + 1);
      if (more) pages += 1;
      return more;
    };
    const current = await exploreCanvasQuery(
      config,
      queryWithoutReference,
      currentWindow,
      noHeader,
      run,
      runResolved,
      currentBudget,
      scoped ?? undefined,
    );
    if (current.status === "error") return current;
    if (!refWindow)
      return {
        ...current,
        status: "partial",
        referenceReason: "invalid_reference_range",
      };
    let ref: CanvasQueryRead;
    try {
      ref = await exploreCanvasQuery(
        refConfig,
        {
          ...queryWithoutReference,
          definition: pinnedDefinition(query.definition, current.current),
        },
        refWindow,
        refOptions,
        run,
        runResolved,
        hasContinuationBudget,
        scoped ?? undefined,
      );
    } catch (error) {
      // Running out of reads for the reference keeps the current period.
      if (!(error instanceof Error && error.message === "query_too_expensive"))
        throw error;
      return {
        ...current,
        status: "partial",
        referenceReason: "query_budget_exceeded",
      };
    }
    return ref.status === "error"
      ? { ...current, status: "partial", referenceReason: ref.code }
      : {
          ...current,
          ...(ref.status === "partial" ? { status: "partial" as const } : {}),
          reference: ref.current,
          ...(ref.demoSampled ? { demoSampled: true } : {}),
          ...(!current.continuationReason && ref.continuationReason
            ? { continuationReason: ref.continuationReason }
            : {}),
        };
  }
  const plan = prepareCanvasExplorePage(
    config,
    query,
    global,
    options,
    globalFilter,
  );
  if (plan.status === "error") return plan;
  const { input, compare, filters, factBrush } = plan;
  const readPage = (
    pageInput: CanvasExploreQueryDto,
    pageFilters = filters,
  ): Promise<CanvasExploreResult> => {
    if (scoped)
      return runResolved(
        scoped.identity,
        [
          "private-scoped-explore",
          pageInput,
          filters,
          options.nowMs,
          ...(factBrush ? [factBrush] : []),
        ],
        (signal) => scoped.execute(pageInput, filters, signal, factBrush),
      );
    if (siteId === undefined || !siteExecute)
      throw new Error("capability-denied");
    return run(
      {
        kind: "explore",
        siteId,
        input: pageInput,
        ...(pageSeriesLimit ? { pageSeriesLimit } : {}),
        filters: pageFilters,
        factBrush,
      },
      (signal) =>
        siteExecute(
          siteId,
          pageInput,
          pageFilters,
          signal,
          factBrush,
          pageSeriesLimit,
        ),
    );
  };
  const result = admittedFirstPage ?? (await readPage(input));
  options.signal?.throwIfAborted();
  const encoder = new TextEncoder();
  const pageBytes = (data: ExploreResult) =>
    encoder.encode(JSON.stringify([data.rows, data.comparison?.rows]))
      .byteLength;
  let bytes = result.ok ? pageBytes(result.data) : 0;
  // Retry periods independently when their combined page exceeds the
  // provider's group limit or the card's byte budget.
  if (
    compare &&
    (result.ok
      ? bytes > 2 * 1024 * 1024
      : result.error.kind === "query-cost-exceeded")
  )
    return exploreCanvasQuery(
      config,
      query,
      global,
      options,
      run,
      runResolved,
      hasContinuationBudget,
      scoped ?? undefined,
      undefined,
      undefined,
      true,
    );
  if (!result.ok)
    return {
      queryId: query.id,
      status: "error",
      code:
        (scoped || isEntityExplore(input)) &&
        result.error.kind === "invalid-input"
          ? (result.error.issues[0]?.code ?? result.error.kind)
          : exploreFailure(result.error),
      ...(result.error.kind === "invalid-input" && result.error.issues[0]
        ? { path: result.error.issues[0].path }
        : {}),
    };
  let rows = [...result.data.rows];
  let nextCursor = result.data.pagination.nextCursor;
  let hasMore = result.data.pagination.hasMore;
  const cursorKeys = new Set<string>();
  let continuationReason: string | undefined;
  const columnsKey = canonicalCanvasQueryKey(result.data.columns);
  const timeKey = canonicalCanvasQueryKey(result.meta.time);
  const provenance = new Set([result.meta.source]);
  let approximateVisitors = result.meta.approximateVisitors;
  if (bytes > 2 * 1024 * 1024)
    return {
      queryId: query.id,
      status: "error",
      code: "dataset_byte_budget_exceeded",
    };
  // The first page stays the plain query, which other cards may share.
  let narrowed = false;
  const condition =
    !compare &&
    !scoped &&
    !filters.root &&
    !factBrush &&
    input.scope === "auto" &&
    hasMore &&
    nextCursor
      ? pushedFilter?.(
          bindingWindow(global, query.context.range, options.nowMs),
          100,
        )
      : undefined;
  if (condition && (await hasContinuationBudget())) {
    const selected = prepareCanvasExplorePage(
      config,
      {
        ...query,
        context: {
          ...query.context,
          filterDsl: condition,
          scopePreference: "event",
        },
      },
      global,
      options,
      globalFilter,
    );
    const page =
      selected.status === "ready"
        ? await readPage(selected.input, selected.filters)
        : undefined;
    if (
      page?.ok &&
      !page.data.pagination.hasMore &&
      page.data.source === input.source &&
      canonicalCanvasQueryKey(page.data.columns) === columnsKey &&
      canonicalCanvasQueryKey(page.meta.time) === timeKey
    ) {
      narrowed = true;
      rows = [...page.data.rows];
      approximateVisitors ||= page.meta.approximateVisitors;
      provenance.add(page.meta.source);
      nextCursor = null;
      hasMore = false;
    }
  }
  while (!compare && hasMore && nextCursor && (await hasContinuationBudget())) {
    options.signal?.throwIfAborted();
    if (cursorKeys.has(nextCursor)) {
      continuationReason = "invalid-cursor";
      break;
    }
    cursorKeys.add(nextCursor);
    const continuation = { ...input, page: { limit: 100, cursor: nextCursor } };
    const page = await readPage(continuation);
    if (!page.ok) {
      if (
        page.error.kind === "capability-denied" ||
        page.error.kind === "not-found" ||
        page.error.kind === "request-cancelled"
      )
        return { queryId: query.id, status: "error", code: page.error.kind };
      continuationReason = exploreFailure(page.error);
      break;
    }
    if (
      page.data.source !== input.source ||
      canonicalCanvasQueryKey(page.data.columns) !== columnsKey ||
      canonicalCanvasQueryKey(page.meta.time) !== timeKey
    ) {
      continuationReason = "invalid-explore-result";
      break;
    }
    bytes += pageBytes(page.data);
    if (bytes > 2 * 1024 * 1024 || rows.length + page.data.rows.length > 1000) {
      continuationReason = "dataset_budget_exceeded";
      break;
    }
    rows.push(...page.data.rows);
    approximateVisitors ||= page.meta.approximateVisitors;
    provenance.add(page.meta.source);
    nextCursor = page.data.pagination.nextCursor;
    hasMore = page.data.pagination.hasMore;
  }
  if (hasMore && !continuationReason)
    continuationReason = nextCursor
      ? "query_budget_exceeded"
      : "invalid-cursor";
  const datasets = adaptExploreDatasets(
    query.id,
    input,
    {
      ...result.data,
      rows,
      pagination: {
        ...result.data.pagination,
        nextCursor,
        hasMore,
        returned: rows.length,
      },
    },
    {
      ...result.meta,
      approximateVisitors,
      source: provenance.size > 1 ? "mixed" : result.meta.source,
    },
    scoped != null,
  );
  if (narrowed || result.data.canvasPageSeries) {
    // Its sums cover the selected groups only, never the whole population.
    const { totals: _totals, ...current } = datasets.current;
    const metadata = { ...current.metadata };
    delete metadata.totalBasis;
    delete metadata.additivePartitionFields;
    delete metadata.observedPeriods;
    datasets.current = { ...current, metadata };
  }
  return {
    status:
      datasets.current.metadata.completeness === "partial" ? "partial" : "ok",
    queryId: query.id,
    ...datasets,
    ...(result.demoSampled ? { demoSampled: true } : {}),
    ...(continuationReason ? { continuationReason } : {}),
  };
}

/** Fixed reads whose provider answers the previous period beside the current. */
const NATIVE_COMPARISON_SHAPES: readonly string[] = [
  "scalar",
  "time-series",
  "category-series",
];
/** Reports compared by reading them again over the reference window. */
const REREAD_COMPARISON_SHAPES: readonly string[] = [
  "ordered-steps",
  "cohort-matrix",
];

async function fixedCanvasQuery(
  config: CanvasReadableConfig,
  query: Exclude<DashboardQueryV2, { kind: "explore" }>,
  sourceCard: Pick<DashboardCardV2, "id" | "visualization">,
  options: CanvasCardReadOptions,
  run: CanvasExecute,
  runResolved: ResolvedCanvasRead,
): Promise<CanvasQueryRead> {
  const { id: cardId, visualization } = sourceCard;
  // A calendar cell is one local date, even when a sibling chart groups by week.
  // Pin the fixed provider and its dataset grain together, including comparisons.
  if (
    query.shape === "time-series" &&
    calendarDateSources(visualization)?.includes(query.id)
  )
    options = { ...options, interval: "day" };
  const { context } = query;
  const header = headerReference(query, options);
  const domainReport = query.kind === "fixed" && query.domain !== undefined;
  const comparability =
    NATIVE_COMPARISON_SHAPES.includes(query.shape) &&
    query.kind !== "realtime" &&
    !domainReport;
  const reread =
    header ??
    ((domainReport || REREAD_COMPARISON_SHAPES.includes(query.shape)) &&
    comparisonMode(config, query) === "previous"
      ? { mode: "previous" as const }
      : undefined);
  // The header reference is a second read of the same query in the reference
  // window, so every non-realtime shape can take it.
  if (reread && query.kind !== "realtime") {
    const currentWindow = bindingWindow(
      canvasGlobalWindow(config, options),
      context.range,
      options.nowMs,
    );
    const refWindow = requestedReferenceWindow(reread, currentWindow);
    const queryWithoutReference = {
      ...query,
      context: { ...context, comparison: "off" as const },
    };
    const noHeader = { ...options, reference: undefined };
    const current = await fixedCanvasQuery(
      config,
      queryWithoutReference,
      sourceCard,
      noHeader,
      run,
      runResolved,
    );
    if (current.status === "error") return current;
    if (!refWindow)
      return {
        ...current,
        status: "partial",
        referenceReason: "invalid_reference_range",
      };
    const referenceContext = {
      ...queryWithoutReference.context,
      range: undefined,
    };
    const ref = await fixedCanvasQuery(
      referenceConfig(config, reread),
      { ...queryWithoutReference, context: referenceContext },
      sourceCard,
      {
        ...noHeader,
        timeRange: { kind: "absolute", ...absoluteCanvasRange(refWindow) },
        interval: refWindow.interval,
        referenceRead: true,
      },
      run,
      runResolved,
    );
    return ref.status === "error"
      ? { ...current, status: "partial", referenceReason: ref.code }
      : {
          ...current,
          ...(ref.status === "partial" ? { status: "partial" as const } : {}),
          reference: ref.current,
        };
  }
  const requestedCompare = comparisonMode(config, query);
  const canCompare = comparability;
  const expression = [context.filterDsl, context.operandFilterDsl].filter(
    (item) => item?.trim(),
  );
  if (query.kind === "fixed" && domainReport) {
    const global = parseBindingFilter(config.defaults.filterDsl);
    if (!global)
      return { queryId: query.id, status: "error", code: "invalid_filter" };
    const effective = effectiveBindingFilters(
      global,
      config.defaults.scopePreference,
      {
        ...context,
        filterDsl:
          expression.length > 1
            ? expression.map((value) => "(" + value + ")").join(" AND ")
            : (expression[0] ?? ""),
      },
    );
    if (!effective.ok)
      return { queryId: query.id, status: "error", code: effective.reason };
    const window = bindingWindow(
      canvasGlobalWindow(config, options),
      context.range,
      options.nowMs,
    );
    if (window.from >= window.to || window.to - window.from > 366 * 86_400_000)
      return { queryId: query.id, status: "error", code: "invalid_range" };
    const request = canvasDomainRequest(
      query,
      { kind: "absolute", ...absoluteCanvasRange(window) },
      window.interval,
      effective.filters,
    );
    if (!request)
      return { queryId: query.id, status: "error", code: "capability-denied" };
    try {
      const { dataset, demoSampled } = (await run(
        { kind: "fixed", input: request },
        (signal) => options.executeFixed(request, signal),
      )) as CanvasDomainRead;
      options.signal?.throwIfAborted();
      return {
        queryId: query.id,
        status: dataset.metadata.completeness === "partial" ? "partial" : "ok",
        current: { ...dataset, id: query.id },
        ...(demoSampled ? { demoSampled: true } : {}),
      };
    } catch (error) {
      options.signal?.throwIfAborted();
      return {
        queryId: query.id,
        status: "error",
        code: fixedReadFailure(error),
      };
    }
  }
  const provider: DashboardConfig = {
    defaults: {
      ...config.defaults,
      comparison: { mode: canCompare ? requestedCompare : "off" },
    },
    layout: config.layout,
    cards: [],
  };
  const card: DashboardCard = {
    id: cardId,
    title: "",
    description: "",
    visualization: { type: "metric", options: {} },
    slots: {
      query: {
        type: {
          definitionId: query.definitionId,
          shape: query.shape,
          semanticParams: query.semanticParams,
        },
        bindings: [
          {
            id: query.id,
            label: query.label,
            source: query.source,
            sourceParams: query.sourceParams,
            context: {
              ...context,
              filterDsl:
                expression.length > 1
                  ? expression.map((value) => "(" + value + ")").join(" AND ")
                  : (expression[0] ?? ""),
            },
          },
        ],
      },
    },
  };
  const sourceAuthority =
    query.source.type === "sites" && options.authorizeSiteSet
      ? await options.authorizeSiteSet(query.source.siteIds)
      : undefined;
  options.signal?.throwIfAborted();
  if (sourceAuthority === null)
    return {
      status: "error",
      queryId: query.id,
      code: "capability-denied",
    };
  const resolveRawFixedViews = options.resolveRawFixedViews;
  const readRawFixedViewsSet: ReadRawFixedViewsSet | undefined =
    options.privateDashboard && sourceAuthority && resolveRawFixedViews
      ? async (input) => {
          const admitted = await resolveRawFixedViews(input, options.signal);
          if (!admitted) return null;
          return runResolved(
            sourceAuthority,
            [
              "private-raw-fixed-views",
              { ...input, siteIds: [...input.siteIds].sort() },
              options.nowMs,
            ],
            admitted,
          );
        }
      : undefined;
  const read = await readDashboardCardData(
    provider,
    card,
    (input) => {
      const request =
        query.kind === "realtime"
          ? { ...input, params: { ...input.params, includeOnlineTrend: true } }
          : input;
      return run(
        { kind: "fixed", input: request },
        (signal) => options.executeFixed(request, signal),
        sourceAuthority,
      );
    },
    options.timeRange,
    options.nowMs,
    true,
    options.privateDashboard,
    options.interval,
    readRawFixedViewsSet,
    options.referenceRead,
  );
  options.signal?.throwIfAborted();
  const binding = read.bindings[0];
  if (binding?.status !== "ok" && binding?.status !== "partial")
    return {
      queryId: query.id,
      status: "error",
      code:
        typeof binding?.reason === "string"
          ? binding.reason
          : "data_unavailable",
    };
  // Production QueryResultMeta supplies range/source, not granularity.
  const grain =
    options.privateDashboard && query.shape === "time-series"
      ? bindingWindow(
          canvasGlobalWindow(config, options),
          context.range,
          options.nowMs,
        ).interval
      : undefined;
  const current = adaptFixedDataset(query.id, binding, false, grain);
  return {
    queryId: query.id,
    ...(!canCompare &&
    query.kind !== "realtime" &&
    (header || requestedCompare === "previous")
      ? { referenceReason: "card_comparison_not_supported" }
      : {}),
    current,
    status:
      binding.status === "partial" ||
      current.metadata.completeness === "partial"
        ? "partial"
        : "ok",
    ...(binding.referenceStatus === "ok"
      ? { reference: adaptFixedDataset(query.id, binding, true, grain) }
      : {}),
    ...(typeof binding.referenceReason === "string"
      ? { referenceReason: binding.referenceReason }
      : {}),
  };
}

/** The queries behind what comes out of a `group` step, those joined to it
 * later included. */
function groupedQueries(
  steps: DashboardCardV2["transforms"],
): ReadonlySet<string> {
  const grouped = new Set<string>();
  for (const { id, kind, inputs } of steps)
    if (kind === "group" || inputs.some((input) => grouped.has(input)))
      grouped.add(id);
  // What a grouped result reads, back to the queries.
  for (const { id, inputs } of [...steps].reverse())
    if (grouped.has(id)) for (const input of inputs) grouped.add(input);
  return grouped;
}

/** Each subscriber passes trusted authority independently. A request-owned
 * scheduler may share provider results, but not transformed datasets or caps. */
async function readCanvasCardQueries(
  config: CanvasReadableConfig,
  card: DashboardCardV2,
  options: CanvasCardReadOptions,
  demand?: {
    readonly plan: CanvasDemandPlan;
    readonly native?: NonNullable<
      ReturnType<typeof prepareDemandNativeScalars>
    >;
    /** Keep the complete existing query/transform output for the editor. */
    readonly editorParity?: true;
  },
  live?: ReadonlySet<string>,
) {
  const timeLimit = AbortSignal.timeout(EVENT_EXPLORE_DEADLINE_MS);
  options = {
    ...options,
    signal: options.signal
      ? AbortSignal.any([options.signal, timeLimit])
      : timeLimit,
  };
  const global = demand?.native?.global ?? canvasGlobalWindow(config, options);
  const scheduler = options.scheduler ?? createCanvasRequestScheduler();

  const cache = new Map<string, Promise<unknown>>();
  let readsUsed = 0;
  const runResolved: ResolvedCanvasRead = async <T>(
    authority: readonly unknown[],
    operation: readonly unknown[],
    execute: (signal: AbortSignal) => Promise<T>,
    merge?: CanvasReadMerge,
  ) => {
    options.signal?.throwIfAborted();
    if (!authority.length) throw new Error("capability-denied");
    const key = canonicalCanvasQueryKey([authority, operation]);
    const existing = cache.get(key);
    if (existing) return existing as Promise<T>;
    if (readsUsed >= DASHBOARD_CARD_QUERY_LIMIT)
      throw new Error("query_too_expensive");
    readsUsed += 1;
    const pending = scheduler.request(
      authority,
      operation,
      execute,
      options.signal,
      merge,
    );
    cache.set(key, pending);
    return pending;
  };
  const authorizedIntent = async (
    intent: CanvasQueryIntent,
    sourceAuthority?: readonly unknown[],
  ) => {
    options.signal?.throwIfAborted();
    const intentAuthority = await options.authorize(intent);
    options.signal?.throwIfAborted();
    if (!intentAuthority?.length) throw new Error("capability-denied");
    const authority = sourceAuthority
      ? [sourceAuthority, intentAuthority]
      : intentAuthority;
    const operation =
      intent.kind === "fixed"
        ? ["fixed", intent.input, options.nowMs]
        : [
            "explore",
            intent.siteId,
            intent.input,
            intent.filters,
            options.nowMs,
            ...(intent.factBrush ? [intent.factBrush] : []),
            ...(intent.pageSeriesLimit
              ? [{ pageSeriesLimit: intent.pageSeriesLimit }]
              : []),
          ];
    return { authority, operation };
  };
  const run: CanvasExecute = async <T>(
    intent: CanvasQueryIntent,
    execute: (signal: AbortSignal) => Promise<T>,
    sourceAuthority?: readonly unknown[],
  ) => {
    const { authority, operation } = await authorizedIntent(
      intent,
      sourceAuthority,
    );
    return runResolved(
      authority,
      operation,
      execute,
      intent.kind === "fixed" ? options.mergeFixed?.(intent.input) : undefined,
    );
  };
  type FixedQuery = Exclude<DashboardQueryV2, { kind: "explore" }>;
  const delayedReferences: { index: number; query: FixedQuery }[] = [];
  // Classic private Dashboard cards contain only fixed providers. All
  // distinct current reads take precedence over separate reference reads.
  // Explore comparisons can arrive in one already-bounded provider result.
  const currentFirst =
    options.privateDashboard &&
    card.queries.every((query) => query.kind !== "explore");
  const currentOptions = { ...options, reference: undefined };
  const errorCode = (error: unknown) =>
    error instanceof CanvasDatasetError
      ? error.code
      : options.signal?.aborted
        ? timeLimit.aborted
          ? "deadline-exceeded"
          : "request-cancelled"
        : fixedReadFailure(error);
  if (demand?.native) {
    const native = demand.native;
    const ready = demand.editorParity
      ? undefined
      : createInternalReadyCanvasDemand(demand.plan.transforms, options.signal);
    const execute = options.executeExplore;
    type Admitted = {
      readonly item: (typeof native.items)[number];
      readonly key: Awaited<ReturnType<typeof authorizedIntent>>;
    };
    const admitted: Admitted[] = [];
    const settled = new Map<string, CanvasQueryRead>();
    function settle(result: CanvasQueryRead) {
      settled.set(result.queryId, result);
      ready?.accept(result.queryId, demandLeafOutcome(result));
    }
    // Validate all authorized identities in stored order without touching
    // facts. The next synchronous reservation loop invokes the existing
    // scheduler; its providers first run in a subsequent microtask.
    for (const item of native.items) {
      try {
        if (execute)
          admitted.push({ item, key: await authorizedIntent(item.intent) });
        else
          settle({
            queryId: item.query.id,
            status: "error",
            code: "explore_not_available",
          });
      } catch (error) {
        settle({
          queryId: item.query.id,
          status: "error",
          code: errorCode(error),
        });
      }
    }
    const pending = admitted.map(({ item, key }) => {
      const { query, intent } = item;
      return runResolved(key.authority, key.operation, (signal) =>
        execute!(intent.siteId, intent.input, intent.filters, signal),
      )
        .then(async (page) => {
          if (
            !demand.editorParity &&
            page.ok &&
            (page.data.pagination.hasMore ||
              page.data.pagination.nextCursor ||
              page.data.comparison ||
              page.data.rows.length !== 1 ||
              page.meta.source !== "raw")
          )
            return {
              queryId: query.id,
              status: "error" as const,
              code: "demand_scalar_incomplete",
            };
          return exploreCanvasQuery(
            config,
            query,
            global,
            options,
            run,
            runResolved,
            () => false,
            undefined,
            page,
          );
        })
        .catch((error: unknown): CanvasQueryRead => ({
          queryId: query.id,
          status: "error",
          code: errorCode(error),
          ...(error instanceof CanvasDatasetError ? { path: error.path } : {}),
        }))
        .then(settle);
    });
    await Promise.all(pending);
    return {
      queries: native.items.map(({ query }) => settled.get(query.id)!),
      readsUsed,
      signal: options.signal,
      computed: ready?.outcomes,
    };
  }

  // Stable ordering makes the <=8-unique budget deterministic. Cross-card
  // scheduling still permits four genuine simultaneous provider reads.
  const requested = demand
    ? card.queries.filter(({ id }) => demand.plan.queryIds.has(id))
    : live
      ? card.queries.filter(({ id }) => live.has(id))
      : card.queries;
  const queries: CanvasQueryRead[] = Array(requested.length);
  // Steps that only accept a period known to be complete.
  const steps = card.transforms.filter(({ id }) => !live || live.has(id));
  const everyReference = steps.some(
    (step) =>
      step.kind === "window" ||
      step.kind === "gapFill" ||
      (step.kind === "group" && step.params.time),
  );
  /** Reads each query may add for its reference period. A comparison one read
   * answers may turn out too large, and is then read as two periods. */
  const referenceReads = (separate: ReadonlySet<string>) =>
    requested.map((query) => {
      if (query.kind === "realtime") return { sure: 0, most: 0 };
      if (headerReference(query, options)) return { sure: 1, most: 1 };
      if (comparisonMode(config, query) !== "previous")
        return { sure: 0, most: 0 };
      return query.kind === "explore" &&
        !everyReference &&
        !separate.has(query.id)
        ? { sure: 0, most: 2 }
        : { sure: 1, most: 1 };
    });
  const mostReads = (reads: ReturnType<typeof referenceReads>) =>
    requested.length + reads.reduce((sum, { most }) => sum + most, 0);
  // Groups added up again need the same, but never at the cost of a query that
  // the card's budget would no longer reach. A report over several sites may
  // take a read for each of them.
  let separate = groupedQueries(steps);
  if (
    mostReads(referenceReads(separate)) > DASHBOARD_CARD_QUERY_LIMIT ||
    requested.some(
      ({ kind, source }) => kind !== "explore" && source.type !== "site",
    )
  )
    separate = new Set();
  const references = referenceReads(separate);
  // Every query reads at most itself and one reference before continuing to
  // further pages. When those certainly fit, the queries cannot compete for
  // the card's budget and are read together; otherwise stored order decides.
  const firstReads = mostReads(references);
  const together =
    requested.length > 1 &&
    requested.length * 2 <= DASHBOARD_CARD_QUERY_LIMIT &&
    firstReads <= DASHBOARD_CARD_QUERY_LIMIT &&
    requested.every(({ source }) => source.type === "site");
  /** Further pages granted while queries are read together. */
  let continued = 0;
  /** Resolves once a query needs no more pages. */
  const finished: Promise<unknown>[] = [];
  /** Resolves once a query has issued its first page. */
  const started = requested.map(() => {
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  });
  const readQuery = async (
    query: (typeof requested)[number],
    queryIndex: number,
  ): Promise<CanvasQueryRead> => {
    try {
      options.signal?.throwIfAborted();
      if (query.kind === "explore")
        return await exploreCanvasQuery(
          config,
          query,
          global,
          options,
          run,
          runResolved,
          async (reserve = 0) => {
            if (!together)
              return (
                readsUsed +
                  references
                    .slice(queryIndex + 1)
                    .reduce((sum, { sure }) => sum + 1 + sure, 0) +
                  reserve <
                DASHBOARD_CARD_QUERY_LIMIT
              );
            // Later pages are shared out in stored order, after every first
            // page, so concurrency never changes which rows a card gets.
            started[queryIndex]!.resolve();
            await Promise.all(started.map(({ promise }) => promise));
            await Promise.all(finished.slice(0, queryIndex));
            if (firstReads === requested.length)
              return readsUsed < DASHBOARD_CARD_QUERY_LIMIT;
            // Whether another query has read its reference yet depends on
            // timing, so every one is counted from the start.
            if (
              firstReads + continued + Math.max(reserve, 1) >
              DASHBOARD_CARD_QUERY_LIMIT
            )
              return false;
            continued += 1;
            return true;
          },
          undefined,
          undefined,
          (window, pageSize) =>
            pushedCanvasFilter(card, query, live, window, pageSize),
          everyReference || separate.has(query.id),
          options.privateDashboard
            ? pushedPageSeriesLimit(card, query)
            : undefined,
        );
      const defer =
        currentFirst &&
        query.kind === "fixed" &&
        [...NATIVE_COMPARISON_SHAPES, ...REREAD_COMPARISON_SHAPES].includes(
          query.shape,
        ) &&
        (options.reference || comparisonMode(config, query) === "previous");
      const current = await fixedCanvasQuery(
        config,
        defer
          ? { ...query, context: { ...query.context, comparison: "off" } }
          : query,
        card,
        defer ? currentOptions : options,
        run,
        runResolved,
      );
      if (defer && current.status !== "error")
        delayedReferences.push({ index: queryIndex, query });
      return current;
    } catch (error) {
      return {
        queryId: query.id,
        status: "error",
        code: errorCode(error),
        ...(error instanceof CanvasDatasetError ? { path: error.path } : {}),
      };
    } finally {
      started[queryIndex]!.resolve();
    }
  };
  for (const [index, query] of requested.entries()) {
    const read = readQuery(query, index).then((result) => {
      queries[index] = result;
    });
    finished.push(read);
    if (!together) await read;
  }
  await Promise.all(finished);
  delayedReferences.sort((left, right) => left.index - right.index);
  for (const { index, query } of delayedReferences) {
    const current = queries[index];
    if (!current || current.status === "error") continue;
    try {
      // Reuse the authorized current intent from request-local cache. The
      // same authority checks and hard 8-unique cap still cover each side.
      const complete = await fixedCanvasQuery(
        config,
        query,
        card,
        options,
        run,
        runResolved,
      );
      if (complete.status === "error") {
        queries[index] = {
          ...current,
          status: "partial",
          referenceReason: complete.code,
        };
      } else {
        queries[index] = {
          ...complete,
          current: current.current,
          status:
            current.status === "partial" || complete.status === "partial"
              ? "partial"
              : "ok",
        };
      }
    } catch (error) {
      queries[index] = {
        ...current,
        status: "partial",
        referenceReason: errorCode(error),
      };
    }
  }
  return { queries, readsUsed, signal: options.signal };
}

/** Admission is derived from both the validated native query definition and
 * the actual prepared effective filter/scope/window. No precomputed display
 * bounds or presumed default timezone qualify a fact read. */
function prepareDemandNativeScalars(
  config: CanvasReadableConfig,
  card: DashboardCardV2,
  queryIds: ReadonlySet<string>,
  options: CanvasCardReadOptions,
) {
  const global = canvasGlobalWindow(config, options);
  const filter = parseBindingFilter(config.defaults.filterDsl);
  if (!filter) return null;
  type Item = {
    readonly query: Extract<DashboardQueryV2, { kind: "explore" }>;
    readonly intent: Extract<CanvasQueryIntent, { kind: "explore" }>;
  };
  const items: Item[] = [];
  let window: string | undefined;
  for (const query of card.queries) {
    if (!queryIds.has(query.id)) continue;
    if (
      query.kind !== "explore" ||
      query.source.type !== "site" ||
      !isNativeDemandVisitViews(query)
    )
      return null;
    const page = prepareCanvasExplorePage(
      config,
      query,
      global,
      options,
      filter,
    );
    if (
      page.status !== "ready" ||
      page.compare ||
      page.factBrush ||
      page.filters.root ||
      page.input.scope !== "auto"
    )
      return null;
    const candidate = canonicalCanvasQueryKey(page.input.timeRange);
    if (window !== undefined && candidate !== window) return null;
    window = candidate;
    items.push({
      query,
      intent: {
        kind: "explore",
        siteId: query.source.siteId,
        input: page.input,
        filters: page.filters,
      },
    });
  }
  return { global, items };
}

function demandLeafOutcome(query: CanvasQueryRead): InternalCanvasNodeOutcome {
  return query.status === "error"
    ? { status: "failed", code: query.code }
    : {
        status: query.status === "ok" ? "success" : "partial",
        dataset: query.current,
      };
}

export type InternalCanvasDemandRead =
  | { readonly ok: false; readonly issue: CanvasTransformIssue }
  | {
      readonly ok: true;
      readonly queriesExecuted: number;
      readonly nodes: ReadonlyMap<string, InternalCanvasNodeOutcome>;
      /** Internal proof diagnostic only. Public results keep authored order. */
      readonly settlementOrder?: readonly string[];
      readonly roots: readonly {
        readonly ref: ColumnRef;
        readonly availability: CanvasDemandPlan["roots"][number]["availability"];
        readonly status: InternalCanvasNodeOutcome["status"];
        readonly code?: string;
      }[];
    };

/** Internal current-only graph proof. Scope and every read continue to use the
 * normal original card and host's existing gates; no stored selector calls it. */
export async function readInternalDemandedCanvasCard(
  config: CanvasReadableConfig,
  plan: CanvasDemandPlan,
  options: CanvasCardReadOptions,
): Promise<InternalCanvasDemandRead> {
  if (
    !options.privateDashboard ||
    config.version !== 2 ||
    options.reference ||
    options.factBrush ||
    plan.card.queries.some(
      (query) =>
        plan.queryIds.has(query.id) && comparisonMode(config, query) !== "off",
    )
  )
    return {
      ok: false,
      issue: {
        code: "invalid_transform",
        path: ["queries"],
        message:
          "Internal demand requires current-only private V2 without a fact brush",
      },
    };
  const { card } = plan;
  const native = plan.nativeScalar
    ? prepareDemandNativeScalars(config, card, plan.queryIds, options)
    : undefined;
  if (plan.nativeScalar && !native)
    return {
      ok: false,
      issue: {
        code: "incompatible_keys",
        path: ["queries"],
        message:
          "Demanded Align needs the same unfiltered current reporting window on all inputs",
      },
    };
  const {
    queries,
    readsUsed,
    signal,
    computed: scheduled,
  } = await readCanvasCardQueries(config, card, options, {
    plan,
    ...(native ? { native } : {}),
  });
  const computed =
    scheduled ??
    executeInternalDemandedTransforms(
      new Map(
        queries.map((query) => [query.queryId, demandLeafOutcome(query)]),
      ),
      plan.transforms,
      signal,
    );
  const nodes = new Map<string, InternalCanvasNodeOutcome>();
  for (const { id } of [...card.queries, ...card.transforms])
    nodes.set(id, computed.get(id) ?? { status: "skipped" });
  return {
    ok: true,
    queriesExecuted: readsUsed,
    nodes,
    ...(scheduled ? { settlementOrder: [...scheduled.keys()] } : {}),
    roots: plan.roots.map(({ ref, availability }) => {
      const result = nodes.get(ref.datasetId);
      const base = { ref, availability };
      if (!result)
        return { ...base, status: "failed", code: "unknown_dataset" };
      if (result.status === "failed")
        return { ...base, status: result.status, code: result.code };
      if (
        (result.status === "success" || result.status === "partial") &&
        !result.dataset.columns.some(({ id }) => id === ref.fieldId)
      )
        return { ...base, status: "failed", code: "unknown_field" };
      return { ...base, status: result.status };
    }),
  };
}

/** One closed existing graphical preview. It must have no dead or unknown
 * node because the editor still consumes the full materialized graph. The
 * scalar Visit provider has no dimensions, grouping, statistics or sort:
 * its raw aggregate has at most one row, so no continuation is lost here. */
function nativeOwnerMetricDraft(
  config: CanvasReadableConfig,
  candidate: DashboardCardV2,
  options: CanvasCardReadOptions,
) {
  if (
    !options.ownerDraftNativeReads ||
    !options.privateDashboard ||
    config.version !== 2 ||
    options.reference ||
    options.factBrush
  )
    return undefined;
  const parsed = dashboardCardV2Schema.safeParse(candidate);
  if (!parsed.success) return undefined;
  const card = parsed.data;
  const visual = card.visualization;
  if (
    visual.mode !== "preset" ||
    visual.presetId !== "metric-list" ||
    visual.overrides.length ||
    Object.keys(visual.bindings).length !== 1 ||
    visual.bindings.values?.length !== 2
  )
    return undefined;
  const [root] = visual.bindings.values;
  if (
    !root ||
    visual.bindings.values[1]?.datasetId !== root.datasetId ||
    visual.bindings.values[1]?.fieldId === root.fieldId ||
    card.transforms.filter((node) => node.kind === "align").length !== 1 ||
    !card.transforms.some(
      (node) => node.id === root.datasetId && node.kind === "align",
    ) ||
    card.queries.length > DASHBOARD_CARD_QUERY_LIMIT ||
    card.queries.some((query) => comparisonMode(config, query) !== "off")
  )
    return undefined;
  const compiled = compileInternalCanvasDemand(card, visual.bindings.values);
  if (
    !compiled.ok ||
    !compiled.plan.nativeScalar ||
    compiled.plan.queryIds.size !== card.queries.length ||
    compiled.plan.transforms.length !== card.transforms.length ||
    compiled.plan.roots.some(({ availability }) => availability !== "known")
  )
    return undefined;
  const native = prepareDemandNativeScalars(
    config,
    card,
    compiled.plan.queryIds,
    options,
  );
  return native
    ? { plan: compiled.plan, native, editorParity: true as const }
    : undefined;
}

export async function readCanvasCardData(
  config: CanvasReadableConfig,
  card: DashboardCardV2,
  options: CanvasCardReadOptions,
): Promise<CanvasCardRead> {
  const demand = nativeOwnerMetricDraft(config, card, options);
  const live = options.visibleOnly ? visibleCanvasDatasets(card) : undefined;
  const { queries, readsUsed, signal } = await readCanvasCardQueries(
    config,
    card,
    options,
    demand,
    live,
  );
  const inputs = queries.flatMap((query) =>
    query.status === "error" ? [] : [query.current],
  );
  const reference = queries.flatMap((query) =>
    query.status !== "error" && query.reference ? [query.reference] : [],
  );
  const transforms = executeCanvasCardTransforms(
    inputs,
    reference,
    card.transforms,
    signal,
    live,
  );
  const datasets = transforms.current.datasets;
  const referenceDatasets = transforms.reference?.datasets ?? reference;
  const transformIssues: CanvasCardRead["transformIssues"] = [
    ...transforms.current.issues.map((issue) => ({
      side: "current" as const,
      issue,
    })),
    ...(transforms.reference?.issues ?? []).map((issue) => ({
      side: "reference" as const,
      issue,
    })),
  ];
  const text =
    card.visualization.mode === "preset" &&
    card.visualization.presetId === "text";
  return {
    cardId: card.id,
    queries,
    datasets,
    referenceDatasets,
    transformIssues,
    queriesExecuted: readsUsed,
    queryLimit: DASHBOARD_CARD_QUERY_LIMIT,
    status: !queries.length
      ? text
        ? "not_applicable"
        : "unavailable"
      : queries.every((query) => query.status === "ok") &&
          transforms.current.complete &&
          (!transforms.reference || transforms.reference.complete)
        ? "ok"
        : queries.some((query) => query.status !== "error")
          ? "partial"
          : "unavailable",
  };
}
