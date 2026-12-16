import { z } from "zod";

import { resolveApiV1TimeRange } from "@/lib/api-v1/analytics/time-range";
import { AnalyticsTimeRangeInputDtoSchema } from "@/lib/api-v1/contract/dto/analytics";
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
import { dataDefinition } from "@/lib/custom-dashboards/contract/definitions";
import {
  categoryMeasure,
  projectCategory,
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
  supportsCardData,
} from "@/lib/custom-dashboards/server/card-data-capabilities";
import { resolveTimeWindow } from "@/lib/dashboard/query-state";
import { isReportingTimeZone } from "@/lib/edge/analytics/contract/helpers";
import {
  filterScopePreferenceFromDocument,
  formatFilterDsl,
} from "@/lib/filter-contract";

export type DashboardQuery = (input: {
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
    | "event_types";
  timeRange: { kind: "absolute"; from: string; to: string; timeZone: string };
  filter?: { type: "dsl"; expression: string };
  scope?: "auto" | "event" | "session" | "visitor";
  params?: Record<string, unknown>;
}) => Promise<unknown>;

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
const goalSummary = z.object({
  data: z.object({ summary: goalMetrics }),
  meta: z.unknown().optional(),
});
const goalTrend = z.object({
  data: z.object({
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
    interval: z.literal("day"),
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
  const global = resolved
    ? resolveTimeWindow("custom", now, {
        timeZone: zone,
        customRange: {
          from: Date.parse(resolved.from),
          to: Date.parse(resolved.to),
        },
      })
    : resolveTimeWindow(config.defaults.range.preset, now, { timeZone: zone });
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
      if (!supportsCardData(definitionId, shape, binding.source.type)) {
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
        if (!["scalar", "time-series"].includes(shape)) {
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
      if (shape === "time-series" && window.interval === "minute") {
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
        if (
          typeof dimension !== "string" ||
          !cardDataDimensions(definitionId, binding.source.type).includes(
            dimension,
          )
        ) {
          results.push({
            ...identity,
            status: "unsupported",
            reason: "card_dimension_not_supported",
          });
          continue;
        }
        try {
          if (dimension === "event.name") {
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
                params: { mode: "timeseries" },
              }),
            );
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
          const response = retentionResponse.parse(
            await query({
              ...args,
              type: "retention",
              params: { granularity },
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
            steps: response.data.analysis.steps,
            progressionScope: response.data.analysis.progressionScope,
            summary: response.data.analysis.summary,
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
