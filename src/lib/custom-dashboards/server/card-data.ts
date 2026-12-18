import { z } from "zod";

import {
  type CanvasTransformIssue,
  executeCanvasComparisonTransforms,
  executeCanvasTransforms,
} from "@/lib/analytics/canvas-transforms";
import {
  fixedDatasetResourceLabelSchema,
  legacyGeoPointsSchema,
  type TypedDataset,
} from "@/lib/analytics/dataset";
import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import { AnalyticsTimeRangeInputDtoSchema } from "@/lib/api-v1/contract/dto/analytics";
import {
  type SiteExploreQueryDto,
  SiteExploreQueryDtoSchema,
} from "@/lib/api-v1/contract/dto/explore";
import {
  calculatedParamsSchema,
  evaluateFormula,
  type OperandKey,
  parseFormula,
} from "@/lib/custom-dashboards/calc/formula";
import type {
  Binding,
  DashboardCard,
  DashboardConfig,
  SlotType,
} from "@/lib/custom-dashboards/contract/config";
import {
  type DashboardCardV2,
  type DashboardConfigV2,
  type DashboardQueryV2,
  projectLegacyDashboardCard,
} from "@/lib/custom-dashboards/contract/config-v2";
import { dataDefinition } from "@/lib/custom-dashboards/contract/definitions";
import {
  adaptExploreDatasets,
  assertCanvasExploreGrain,
  CanvasDatasetError,
} from "@/lib/custom-dashboards/query/canvas-explore-dataset";
import { adaptFixedDataset } from "@/lib/custom-dashboards/query/canvas-fixed-dataset";
import {
  canonicalCanvasQueryKey,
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
import { EVENT_EXPLORE_DEADLINE_MS } from "@/lib/edge/analytics/application/event-explore-policy";
import type { AnalyticsResult } from "@/lib/edge/analytics/contract";
import { parseEventKey } from "@/lib/edge/analytics/contract/event-identity";
import { isReportingTimeZone } from "@/lib/edge/analytics/contract/helpers";
import type { ExploreResult } from "@/lib/edge/analytics/contract/operations/explore";
import type { ExploreFactBrush } from "@/lib/edge/analytics/contract/operations/explore-fact-brush";
import type { FilterDocument } from "@/lib/filter-contract";
import {
  filterScopePreferenceFromDocument,
  formatFilterDsl,
} from "@/lib/filter-contract";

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
    | "breakdown"
    | "event_types"
    | "team_sites";
  timeRange: { kind: "absolute"; from: string; to: string; timeZone: string };
  filter?: { type: "dsl"; expression: string };
  scope?: "auto" | "event" | "session" | "visitor";
  params?: Record<string, unknown>;
};
export type DashboardQuery = (input: DashboardQueryInput) => Promise<unknown>;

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
  data: z.object({ activeNow: z.number().finite(), asOf: z.number() }),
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
  legacyGeo = false,
  legacyTable = false,
  requestedInterval?: DashboardInterval,
): Promise<CardRead> {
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
      legacyGeo,
      legacyTable,
      requestedInterval,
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
            reason: "operand_unavailable",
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
            meta: response.meta,
            rangeIgnored: true,
            filterIgnored: true,
          });
        } catch {
          results.push({
            ...identity,
            status: "error",
            reason: "data_unavailable",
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
        try {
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
            ...identity,
            status: "ok",
            range: sharedArgs.timeRange,
            siteCount: source.siteIds.length,
            aggregation: "sum_of_site_counts",
            visitorDeduplication: "within_site_only",
            meta: { sources: metas },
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
            reason:
              error instanceof Error && error.message === "query_too_expensive"
                ? "query_budget_exceeded"
                : "data_unavailable",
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
          } else if (privateDashboard && legacyGeo) {
            const measure = categoryMeasure(definitionId);
            if (!measure) throw Error("invalid_input");
            const response = z
              .object({
                data: legacyGeoPointsSchema,
                meta: z.unknown().optional(),
              })
              .parse(
                await query({
                  ...args,
                  type: "breakdown",
                  params: {
                    dimension: "geo.country",
                    dashboardGeoPoints: true,
                  },
                }),
              );
            results.push({
              ...identity,
              status: "ok",
              range: args.timeRange,
              measure,
              granularity: "country",
              countries: response.data.countryCounts.map((row) => ({
                key: row.country,
                label: row.country,
                value: row[measure],
              })),
              legacyGeoPoints: response.data,
              truncated: false,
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
            reason:
              error instanceof Error && error.message === "query_too_expensive"
                ? "query_budget_exceeded"
                : "data_unavailable",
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
                  params: { limit: CARD_DATA_LIMITS.categoryRows },
                }),
              );
            const items = team.data.items
              .map((site) => ({
                key: site.siteId,
                label: site.name,
                value: site.metrics[measure],
                ...(privateDashboard && legacyTable
                  ? {
                      legacyTableCounts: {
                        views: site.metrics.views,
                        visitors: site.metrics.visitors,
                        sessions: site.metrics.sessions,
                      },
                    }
                  : {}),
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
                ...(privateDashboard && legacyTable
                  ? { legacyTable: true }
                  : {}),
              },
              shareBasis: team.data.pagination.hasMore
                ? "returned-counts"
                : "site-total",
            });
          } catch (error) {
            results.push({
              ...identity,
              status: "error",
              reason:
                error instanceof Error &&
                error.message === "query_too_expensive"
                  ? "query_budget_exceeded"
                  : "data_unavailable",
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
                params: { limit: CARD_DATA_LIMITS.categoryRows },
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
                  limit: CARD_DATA_LIMITS.categoryRows,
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
              series:
                legacyTable && series
                  ? {
                      ...series,
                      items: series.items.map((item, index) => {
                        const { views, visitors, sessions } =
                          response.data.items[index]!;
                        return {
                          ...item,
                          legacyTableCounts: { views, visitors, sessions },
                        };
                      }),
                      legacyTable: true,
                    }
                  : series,
              shareBasis: categoryShareBasis(series),
              meta: response.meta,
            });
          } else {
            const response = categoryResponse.parse(
              await query({
                ...args,
                type: "breakdown",
                params: { dimension, limit: CARD_DATA_LIMITS.categoryRows },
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
            reason:
              error instanceof Error && error.message === "query_too_expensive"
                ? "query_budget_exceeded"
                : "data_unavailable",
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
          reason:
            error instanceof Error && error.message === "query_too_expensive"
              ? "query_budget_exceeded"
              : "data_unavailable",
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
      readonly input: SiteExploreQueryDto;
      readonly filters: FilterDocument;
      readonly factBrush?: ExploreFactBrush;
    };

export interface CanvasHeaderReference {
  readonly mode: "same" | "previous";
  readonly filters?: FilterDocument;
}

export interface CanvasCardReadOptions {
  readonly nowMs: number;
  readonly timeRange?: unknown;
  readonly signal?: AbortSignal;
  readonly scheduler?: CanvasRequestScheduler;
  /** Trusted host mode; never configurable from a dashboard or API input. */
  readonly privateDashboard?: boolean;
  /** Private Web granularity, bounded by the existing binding-window rules. */
  readonly interval?: DashboardInterval;
  /** Private Web header choice, parsed by the host, never from stored query. */
  readonly reference?: CanvasHeaderReference;
  readonly factBrush?: ExploreFactBrush;
  readonly authorize: (
    intent: CanvasQueryIntent,
  ) => Promise<readonly unknown[] | null>;
  readonly executeFixed: (
    input: DashboardQueryInput,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly executeExplore?: (
    siteId: string,
    input: SiteExploreQueryDto,
    filters: FilterDocument,
    signal: AbortSignal,
    factBrush?: ExploreFactBrush,
  ) => Promise<AnalyticsResult<ExploreResult>>;
}

export type CanvasQueryRead =
  | {
      readonly status: "ok" | "partial";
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
  readonly cardId: string;
  readonly status: "ok" | "partial" | "unavailable" | "not_applicable";
  readonly queriesExecuted: number;
  readonly queryLimit: number;
  readonly queries: readonly CanvasQueryRead[];
  readonly datasets: readonly TypedDataset[];
  readonly referenceDatasets: readonly TypedDataset[];
  /** Supplemental real time-series reads for migrated private KPI visuals.
   * They do not replace the scalar or its independently authorized total. */
  readonly legacyTrendDatasets?: readonly TypedDataset[];
  readonly legacyReferenceTrendDatasets?: readonly TypedDataset[];
  readonly transformIssues: readonly {
    readonly side: "current" | "reference";
    readonly issue: CanvasTransformIssue;
  }[];
}

type CanvasExecute = <T>(
  intent: CanvasQueryIntent,
  execute: (signal: AbortSignal) => Promise<T>,
) => Promise<T>;

function comparisonMode(config: DashboardConfigV2, query: DashboardQueryV2) {
  return query.context.comparison === "previous" ||
    query.context.comparison === "off"
    ? query.context.comparison
    : config.defaults.comparison.mode;
}

/** The header Compare button wins over a card that only switched its own
 * comparison off; a card that authors its own previous-period comparison keeps
 * it. Classic projections keep their exact V1 semantics. */
function headerReference(
  query: DashboardQueryV2,
  options: CanvasCardReadOptions,
  exactLegacy = false,
): CanvasHeaderReference | undefined {
  const { comparison } = query.context;
  return options.privateDashboard &&
    (query.context.filterMode === "inherit" || exactLegacy) &&
    (comparison === undefined ||
      comparison === "inherit" ||
      (comparison === "off" && !exactLegacy))
    ? options.reference
    : undefined;
}

function referenceConfig(
  config: DashboardConfigV2,
  header: CanvasHeaderReference,
): DashboardConfigV2 {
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

function canvasGlobalWindow(
  config: DashboardConfigV2,
  options: CanvasCardReadOptions,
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

async function exploreCanvasQuery(
  config: DashboardConfigV2,
  query: Extract<DashboardQueryV2, { kind: "explore" }>,
  global: TimeWindow,
  options: CanvasCardReadOptions,
  run: CanvasExecute,
  hasContinuationBudget: () => boolean,
): Promise<CanvasQueryRead> {
  if (!options.executeExplore)
    return {
      queryId: query.id,
      status: "error",
      code: "explore_not_available",
    };
  const globalFilter = parseBindingFilter(config.defaults.filterDsl);
  if (!globalFilter)
    return { queryId: query.id, status: "error", code: "invalid_filter" };
  const header = headerReference(query, options);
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
    // As with native Explore comparison, both sides are bounded first-page
    // reads. Alternate filters remain separate provider inputs and ACL checks.
    const firstPage = () => false;
    const current = await exploreCanvasQuery(
      config,
      queryWithoutReference,
      currentWindow,
      noHeader,
      run,
      firstPage,
    );
    if (current.status === "error") return current;
    if (!refWindow)
      return {
        ...current,
        status: "partial",
        referenceReason: "invalid_reference_range",
      };
    const ref = await exploreCanvasQuery(
      referenceConfig(config, header),
      queryWithoutReference,
      refWindow,
      { ...noHeader, factBrush: undefined },
      run,
      firstPage,
    );
    return ref.status === "error"
      ? { ...current, status: "partial", referenceReason: ref.code }
      : {
          ...current,
          ...(ref.status === "partial" ? { status: "partial" as const } : {}),
          reference: ref.current,
          ...(current.continuationReason || ref.continuationReason
            ? { continuationReason: "comparison_first_page" }
            : {}),
        };
  }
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
  const parsed = SiteExploreQueryDtoSchema.safeParse({
    ...query.definition,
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
  const siteId = query.source.siteId;
  const execute = options.executeExplore;
  const factBrush =
    options.privateDashboard &&
    query.context.filterMode === "inherit" &&
    options.factBrush?.source === input.source
      ? options.factBrush
      : undefined;
  const result = await run(
    { kind: "explore", siteId, input, filters: effective.filters, factBrush },
    (signal) => execute(siteId, input, effective.filters, signal, factBrush),
  );
  options.signal?.throwIfAborted();
  if (!result.ok)
    return {
      queryId: query.id,
      status: "error",
      code: result.error.kind,
      ...(result.error.kind === "invalid-input" && result.error.issues[0]
        ? { path: result.error.issues[0].path }
        : {}),
    };
  const rows = [...result.data.rows];
  let nextCursor = result.data.pagination.nextCursor;
  let hasMore = result.data.pagination.hasMore;
  const cursorKeys = new Set<string>();
  const encoder = new TextEncoder();
  const pageBytes = (data: ExploreResult) =>
    encoder.encode(JSON.stringify([data.rows, data.comparison?.rows]))
      .byteLength;
  let bytes = pageBytes(result.data);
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
  while (!compare && hasMore && nextCursor && hasContinuationBudget()) {
    options.signal?.throwIfAborted();
    if (cursorKeys.has(nextCursor)) {
      continuationReason = "invalid-cursor";
      break;
    }
    cursorKeys.add(nextCursor);
    const continuation = { ...input, page: { limit: 100, cursor: nextCursor } };
    const page = await run(
      {
        kind: "explore",
        siteId,
        input: continuation,
        filters: effective.filters,
        factBrush,
      },
      (signal) =>
        execute(siteId, continuation, effective.filters, signal, factBrush),
    );
    if (!page.ok) {
      if (
        page.error.kind === "capability-denied" ||
        page.error.kind === "not-found" ||
        page.error.kind === "request-cancelled"
      )
        return { queryId: query.id, status: "error", code: page.error.kind };
      continuationReason = page.error.kind;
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
  );
  return {
    status:
      datasets.current.metadata.completeness === "partial" ? "partial" : "ok",
    queryId: query.id,
    ...datasets,
    ...(continuationReason ? { continuationReason } : {}),
  };
}

async function fixedCanvasQuery(
  config: DashboardConfigV2,
  query: Exclude<DashboardQueryV2, { kind: "explore" }>,
  sourceCard: DashboardCardV2,
  options: CanvasCardReadOptions,
  run: CanvasExecute,
): Promise<CanvasQueryRead> {
  const cardId = sourceCard.id;
  const { context } = query;
  // The presence of an archive alone is not a compatibility marker. Native
  // Canvas queries keep their authored per-binding comparison semantics.
  const exactLegacy = Boolean(
    options.privateDashboard &&
    options.reference &&
    projectLegacyDashboardCard(sourceCard),
  );
  const header = headerReference(query, options, exactLegacy);
  const comparability =
    ["scalar", "time-series", "category-series"].includes(query.shape) &&
    query.kind !== "realtime";
  // The header reference is a second read of the same query in the reference
  // window, so every non-realtime Canvas shape can take it. Classic
  // projections keep the V1 comparable shapes.
  const headerComparable =
    comparability || (!exactLegacy && query.kind !== "realtime");
  if (header && headerComparable) {
    const currentWindow = bindingWindow(
      canvasGlobalWindow(config, options),
      context.range,
      options.nowMs,
    );
    const refWindow = requestedReferenceWindow(header, currentWindow);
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
    if (exactLegacy && header.filters) {
      // Classic replaces the whole effective reference predicate, not just
      // the inherited global portion. Preserve the current binding's scope.
      // Current already succeeded, so conflicting inherited scopes are out.
      referenceContext.filterMode = "independent";
      referenceContext.scopePreference =
        context.filterMode === "independent" ||
        context.scopePreference !== "auto"
          ? context.scopePreference
          : config.defaults.scopePreference;
      referenceContext.filterDsl = formatFilterDsl(header.filters);
      referenceContext.operandFilterDsl = undefined;
    }
    const ref = await fixedCanvasQuery(
      exactLegacy ? config : referenceConfig(config, header),
      { ...queryWithoutReference, context: referenceContext },
      sourceCard,
      {
        ...noHeader,
        timeRange: { kind: "absolute", ...absoluteCanvasRange(refWindow) },
        interval: refWindow.interval,
      },
      run,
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
  const legacy: DashboardConfig = {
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
  const read = await readDashboardCardData(
    legacy,
    card,
    (input) =>
      run({ kind: "fixed", input }, (signal) =>
        options.executeFixed(input, signal),
      ),
    options.timeRange,
    options.nowMs,
    true,
    options.privateDashboard,
    sourceCard.legacy?.type === "geo-map",
    sourceCard.legacy?.type === "table",
    options.interval,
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

async function legacyMetricTrends(
  config: DashboardConfigV2,
  card: DashboardCardV2,
  options: CanvasCardReadOptions,
  run: CanvasExecute,
  hasBudget: (reads: number) => boolean,
  eligibleIds: ReadonlySet<string>,
): Promise<
  Pick<CanvasCardRead, "legacyTrendDatasets" | "legacyReferenceTrendDatasets">
> {
  if (
    !options.privateDashboard ||
    card.legacy?.type !== "metric" ||
    card.visualization.mode !== "preset" ||
    card.visualization.presetId !== "metric" ||
    card.visualization.options.trend === "off" ||
    !card.transforms.every(
      (transform) =>
        transform.kind === "formula" &&
        transform.params.dialect === "legacy-af",
    )
  )
    return {};

  const current: TypedDataset[] = [];
  const reference: TypedDataset[] = [];
  let remainingRows = 1000;
  for (const query of card.queries) {
    if (options.signal?.aborted) break;
    if (
      query.kind !== "fixed" ||
      query.shape !== "scalar" ||
      !eligibleIds.has(query.id) ||
      // A site set reads every site; never start a history the hard
      // per-card budget cannot finish (it would only be discarded).
      !hasBudget(
        query.source.type === "sites" ? query.source.siteIds.length : 1,
      ) ||
      !supportsCanvasFixedCardData(
        query.definitionId,
        "time-series",
        query.source.type,
        true,
      )
    )
      continue;
    try {
      const observed = await fixedCanvasQuery(
        config,
        { ...query, shape: "time-series" },
        card,
        options,
        run,
      );
      if (observed.status !== "error") {
        const count =
          observed.current.rows.length + (observed.reference?.rows.length ?? 0);
        if (count > remainingRows) break;
        remainingRows -= count;
        current.push(observed.current);
        if (observed.reference) reference.push(observed.reference);
      }
    } catch {
      // Supplemental history cannot fail or replace an already-read number.
    }
  }
  const formulas = card.transforms.filter((formula) =>
    formula.inputs.every((id) => current.some((table) => table.id === id)),
  );
  const referenceFormulas = formulas.filter((formula) =>
    formula.inputs.every((id) => reference.some((table) => table.id === id)),
  );
  // No general transform may enter this additional, private-only, bounded
  // history path. The existing legacy formula evaluator aligns real buckets.
  function supplement(datasets: TypedDataset[], enabled: typeof formulas) {
    if (!enabled.length) return datasets;
    const result = executeCanvasTransforms(datasets, enabled, options.signal);
    return result.ok ? [...result.datasets.values()] : datasets;
  }
  return {
    ...(current.length
      ? { legacyTrendDatasets: supplement(current, formulas) }
      : {}),
    ...(reference.length
      ? {
          legacyReferenceTrendDatasets: supplement(
            reference,
            referenceFormulas,
          ),
        }
      : {}),
  };
}

/**
 * Read-time budgets are scoped to this card. An explicitly request-owned
 * scheduler can reuse provider results with sibling cards without sharing
 * transformed results. Each subscriber passes trusted authority independently.
 */
export async function readCanvasCardData(
  config: DashboardConfigV2,
  card: DashboardCardV2,
  options: CanvasCardReadOptions,
): Promise<CanvasCardRead> {
  const timeLimit = AbortSignal.timeout(EVENT_EXPLORE_DEADLINE_MS);
  options = {
    ...options,
    signal: options.signal
      ? AbortSignal.any([options.signal, timeLimit])
      : timeLimit,
  };
  const global = canvasGlobalWindow(config, options);
  const scheduler = options.scheduler ?? createCanvasRequestScheduler();
  const cache = new Map<string, Promise<unknown>>();
  const run: CanvasExecute = async <T>(
    intent: CanvasQueryIntent,
    execute: (signal: AbortSignal) => Promise<T>,
  ) => {
    options.signal?.throwIfAborted();
    const authority = await options.authorize(intent);
    options.signal?.throwIfAborted();
    if (!authority?.length) throw new Error("capability-denied");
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
          ];
    const key = canonicalCanvasQueryKey([authority, operation]);
    const existing = cache.get(key);
    if (existing) return existing as Promise<T>;
    if (cache.size >= DASHBOARD_CARD_QUERY_LIMIT)
      throw new Error("query_too_expensive");
    const pending = scheduler.request(
      authority,
      operation,
      execute,
      options.signal,
    );
    cache.set(key, pending);
    return pending;
  };
  const queries: CanvasQueryRead[] = [];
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
        : error instanceof Error && error.message === "query_too_expensive"
          ? "query_budget_exceeded"
          : error instanceof Error && error.message === "capability-denied"
            ? "capability-denied"
            : "data_unavailable";
  // Stable ordering makes the <=8-unique budget deterministic. Cross-card
  // scheduling still permits four genuine simultaneous provider reads.
  for (const [queryIndex, query] of card.queries.entries()) {
    try {
      options.signal?.throwIfAborted();
      if (query.kind === "explore") {
        queries.push(
          await exploreCanvasQuery(
            config,
            query,
            global,
            options,
            run,
            () =>
              cache.size + (card.queries.length - queryIndex - 1) <
              DASHBOARD_CARD_QUERY_LIMIT,
          ),
        );
        continue;
      }
      const defer =
        currentFirst &&
        query.kind === "fixed" &&
        ["scalar", "time-series", "category-series"].includes(query.shape) &&
        (options.reference || comparisonMode(config, query) === "previous");
      const current = await fixedCanvasQuery(
        config,
        defer
          ? { ...query, context: { ...query.context, comparison: "off" } }
          : query,
        card,
        defer ? currentOptions : options,
        run,
      );
      queries.push(current);
      if (defer && current.status !== "error")
        delayedReferences.push({ index: queryIndex, query });
    } catch (error) {
      queries.push({
        queryId: query.id,
        status: "error",
        code: errorCode(error),
        ...(error instanceof CanvasDatasetError ? { path: error.path } : {}),
      });
    }
  }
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
  const inputs = queries.flatMap((query) =>
    query.status === "error" ? [] : [query.current],
  );
  const reference = queries.flatMap((query) =>
    query.status !== "error" && query.reference ? [query.reference] : [],
  );
  const transforms = reference.length
    ? executeCanvasComparisonTransforms(
        inputs,
        reference,
        card.transforms,
        options.signal,
      )
    : {
        current: executeCanvasTransforms(
          inputs,
          card.transforms,
          options.signal,
        ),
        reference: undefined,
      };
  const datasets = transforms.current.ok
    ? [...transforms.current.datasets.values()]
    : inputs;
  const referenceDatasets = transforms.reference?.ok
    ? [...transforms.reference.datasets.values()]
    : reference;
  const transformIssues: CanvasCardRead["transformIssues"] = [
    ...(transforms.current.ok
      ? transforms.current.issues
      : [transforms.current.issue]
    ).map((issue) => ({ side: "current" as const, issue })),
    ...(transforms.reference
      ? (transforms.reference.ok
          ? transforms.reference.issues
          : [transforms.reference.issue]
        ).map((issue) => ({ side: "reference" as const, issue }))
      : []),
  ];
  const legacyTrend = await legacyMetricTrends(
    config,
    card,
    options,
    run,
    (reads) => cache.size + reads <= DASHBOARD_CARD_QUERY_LIMIT,
    new Set(inputs.map((dataset) => dataset.id)),
  );
  const text =
    card.visualization.mode === "preset" &&
    card.visualization.presetId === "text";
  return {
    cardId: card.id,
    queries,
    datasets,
    referenceDatasets,
    ...legacyTrend,
    transformIssues,
    queriesExecuted: cache.size,
    queryLimit: DASHBOARD_CARD_QUERY_LIMIT,
    status: !queries.length
      ? text
        ? "not_applicable"
        : "unavailable"
      : queries.every((query) => query.status === "ok") &&
          transforms.current.ok &&
          (!transforms.reference || transforms.reference.ok)
        ? "ok"
        : queries.some((query) => query.status !== "error")
          ? "partial"
          : "unavailable",
  };
}
