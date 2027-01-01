import { currencyExponent } from "@insightflare/sdk-core/currencies";
import { z } from "zod";

import {
  type DatasetMetadata,
  type DatasetRow,
  type DatasetTable,
  datasetValue,
} from "@/lib/analytics/dataset";
import { type AttributionReport } from "@/lib/attribution/report";
import { projectAttributionReport } from "@/lib/attribution/results";
import { DATA_SHAPES } from "@/lib/custom-dashboards/contract/config";
import type { DashboardQueryV2 } from "@/lib/custom-dashboards/contract/config-v2";
import { definitionsForShape } from "@/lib/custom-dashboards/contract/definitions";
import {
  ATTRIBUTION_FIELDS,
  canvasDomainKind,
  canvasDomainOperation,
  canvasDomainReportSchema,
  PATH_FIELDS,
  REVENUE_FIELDS,
} from "@/lib/custom-dashboards/contract/domain-reports";
import { fixedDatasetColumns } from "@/lib/custom-dashboards/query/canvas-fixed-dataset";
import type {
  QueryContext,
  QueryResultMeta,
} from "@/lib/edge/analytics/contract";
import {
  GOAL_FILTER_DSL_VERSION,
  parseGoalFilter,
} from "@/lib/edge/analytics/contract/goal-config";
import {
  analyticsFilterRegistry,
  type FilterDocument,
  filterScopePreferenceFromDocument,
  formatFilterDsl,
} from "@/lib/filter-contract";
import { assertFilterAudience } from "@/lib/filter-contract/filters";
import type {
  RevenueCurrencyBreakdown,
  RevenueReport,
} from "@/lib/revenue/report";
import {
  projectRevenueBreakdown,
  projectRevenueSummary,
  projectRevenueTimeseries,
} from "@/lib/revenue/results";
import {
  type SessionPathReport,
  sessionPathTarget,
} from "@/lib/session-paths/report";
import {
  projectSessionPaths,
  sessionPathOptions,
} from "@/lib/session-paths/results";

import type { DashboardQueryInput } from "./card-data";

const domainReadSchema = z
  .strictObject({
    definitionId: z.string(),
    shape: z.enum(DATA_SHAPES),
    domain: canvasDomainReportSchema,
    interval: z.enum(["minute", "hour", "day", "week", "month"]),
  })
  .refine(
    ({ definitionId, domain, shape }) =>
      canvasDomainKind(definitionId) === domain.kind &&
      definitionsForShape(shape, "site").some(
        ({ id }) => id === definitionId,
      ) &&
      (definitionId !== "attribution.revenue" ||
        (domain.kind === "attribution" &&
          domain.conversion.kind === "purchase")),
  );

export type DomainRead = z.output<typeof domainReadSchema>;
type FixedQuery = Extract<DashboardQueryV2, { kind: "fixed" }>;
type ReportWindow = DashboardQueryInput["timeRange"];

export function canvasDomainRequest(
  query: FixedQuery,
  timeRange: ReportWindow,
  interval: DomainRead["interval"],
  filters: FilterDocument,
): DashboardQueryInput | null {
  if (!query.domain || query.source.type !== "site") return null;
  return {
    type: canvasDomainOperation(query.domain.kind, query.shape),
    subject: { type: "site", id: query.source.siteId },
    timeRange,
    filter: filters.root
      ? { type: "dsl", expression: formatFilterDsl(filters) }
      : undefined,
    scope: filterScopePreferenceFromDocument(filters) ?? "auto",
    params: {
      definitionId: query.definitionId,
      shape: query.shape,
      domain: query.domain,
      interval,
    },
  };
}

export function isCanvasDomainOperation(type: DashboardQueryInput["type"]) {
  return (
    type === "revenue_report" ||
    type === "revenue_currency_breakdown" ||
    type === "attribution_report" ||
    type === "session_paths"
  );
}

export function parseDomainRequest(query: DashboardQueryInput) {
  const params = domainReadSchema.safeParse(query.params);
  return params.success &&
    canvasDomainOperation(params.data.domain.kind, params.data.shape) ===
      query.type
    ? params.data
    : null;
}

/** A temporary conversion has the same condition grammar as a goal. The
 * host's allowed fields apply to it independently of the dashboard filter. */
export function canvasDomainRequestAllowed(
  query: DashboardQueryInput,
  context: QueryContext,
) {
  const read = parseDomainRequest(query);
  if (
    !read ||
    context.policy.audience === "public-share" ||
    context.subject.kind !== "site" ||
    query.subject.type !== "site" ||
    query.subject.id !== context.subject.siteId
  )
    return false;
  if (
    read.domain.kind !== "attribution" ||
    read.domain.conversion.kind !== "filter"
  )
    return true;
  try {
    assertFilterAudience(
      parseGoalFilter({
        filterDslVersion: GOAL_FILTER_DSL_VERSION,
        filterDsl: read.domain.conversion.expression,
      }),
      analyticsFilterRegistry,
      context.policy.audience,
      context.policy.allowedFilters,
    );
    return true;
  } catch {
    return false;
  }
}

type Scalar = string | number | null;
type DatasetWithoutId = Omit<DatasetTable, "id">;
export interface CanvasDomainRead {
  readonly dataset: DatasetWithoutId;
  readonly demoSampled?: true;
}

const scalarRow = (value: Scalar): DatasetRow => ({
  key: [],
  values: { value: datasetValue(value) },
});

const categoryRow = (
  key: string,
  label: string,
  value: Scalar,
): DatasetRow => ({
  key: [datasetValue(key)],
  values: {
    category: datasetValue(key),
    label: datasetValue(label),
    value: datasetValue(value),
  },
});

const namedCategory = (value: string, amount: Scalar) =>
  categoryRow(JSON.stringify(["value", value]), value || "Unknown", amount);

function selectedCurrency(domain: DomainRead["domain"]) {
  return domain.kind === "path"
    ? undefined
    : (domain.convertTo ?? domain.currency);
}

function dataset(
  read: DomainRead,
  meta: QueryResultMeta,
  rows: readonly DatasetRow[],
  provider: object,
  {
    truncated = false,
    incomplete = false,
  }: { truncated?: boolean; incomplete?: boolean } = {},
): CanvasDomainRead {
  const { domain } = read;
  const currency = selectedCurrency(domain);
  const { startMs, endExclusiveMs } = meta.time.range;
  const metadata: DatasetMetadata = {
    factSource: "fixed",
    provenance: meta.source,
    precision: "exact",
    completeness: truncated || incomplete ? "partial" : "complete",
    truncated,
    window: {
      fromMs: startMs,
      toMs: endExclusiveMs,
      timeZone: meta.time.reportingTimeZone,
    },
    ...(read.shape === "time-series" ? { grain: read.interval } : {}),
    ...(read.shape === "scalar" ? { totalBasis: "scalar" } : {}),
    provider: {
      ...meta,
      ...provider,
      ...(currency ? { currency, exponent: currencyExponent(currency) } : {}),
      report: domain.kind,
    },
  };
  return {
    dataset: {
      kind: "table",
      columns: fixedDatasetColumns(read.definitionId, read.shape, { domain }),
      rows,
      metadata,
      ...(read.shape === "scalar" ? { totals: rows[0]?.values } : {}),
    },
  };
}

export function projectCanvasRevenue(
  report: RevenueReport,
  read: DomainRead,
  meta: QueryResultMeta,
) {
  if (read.domain.kind !== "revenue") throw Error("invalid_config");
  if (report.reporting.unavailable) throw Error("revenue_rates_unavailable");
  const currency = selectedCurrency(read.domain);
  const field =
    REVENUE_FIELDS[read.definitionId as keyof typeof REVENUE_FIELDS];
  const unconvertedCurrencies = read.domain.convertTo
    ? report.currencies
        .filter((group) => group.currency !== currency)
        .map((group) => group.currency)
    : [];
  const unavailable =
    unconvertedCurrencies.length > 0 &&
    !report.currencies.some((group) => group.currency === currency);
  const fallback =
    unavailable || field === "averageOrderValueMinor"
      ? null
      : field === "orders"
        ? 0
        : "0";
  const flags = {
    incomplete:
      unconvertedCurrencies.length > 0 || report.reporting.provisional,
  };
  if (read.shape === "time-series") {
    const projected = projectRevenueTimeseries(report, read.interval);
    const group = projected.data.currencies.find(
      (item) => item.currency === currency,
    );
    const rows = report.timestamps.map((time, index) => ({
      key: [datasetValue(time)],
      values: {
        time: datasetValue(time),
        value: datasetValue(
          field === "averageOrderValueMinor"
            ? null
            : (group?.points[index]?.[field] ?? fallback),
        ),
      },
    }));
    return dataset(
      read,
      meta,
      rows,
      { ...projected.currencyConversion, unconvertedCurrencies },
      flags,
    );
  }
  const projected = projectRevenueSummary(report);
  const group = projected.data.currencies.find(
    (item) => item.currency === currency,
  );
  const value = group ? group[field] : fallback;
  return dataset(
    read,
    meta,
    [scalarRow(value)],
    {
      ...projected.currencyConversion,
      unconvertedCurrencies,
      visitors: projected.data.visitors,
    },
    flags,
  );
}

export function projectCanvasRevenueBreakdown(
  report: RevenueCurrencyBreakdown,
  read: DomainRead,
  meta: QueryResultMeta,
) {
  if (read.domain.kind !== "revenue") throw Error("invalid_config");
  const { dimension, convertTo } = read.domain;
  const currency = selectedCurrency(read.domain);
  const field =
    REVENUE_FIELDS[read.definitionId as keyof typeof REVENUE_FIELDS];
  if (field === "averageOrderValueMinor") throw Error("invalid_config");
  const projected = projectRevenueBreakdown(report, dimension, convertTo);
  const group = projected.data.currencies.find(
    (item) => item.currency === currency,
  );
  const unconvertedCurrencies = convertTo
    ? projected.data.currencies
        .filter((item) => item.currency !== currency)
        .map((item) => item.currency)
    : [];
  const rows =
    group?.items.map((item) => namedCategory(item.value, item[field])) ?? [];
  if (group?.unknown)
    rows.push(categoryRow("unknown", "Unknown", group.unknown[field]));
  if (group?.other)
    rows.push(categoryRow("other", "Other", group.other[field]));
  return dataset(
    read,
    meta,
    rows,
    {
      ...projected.currencyConversion,
      dimension,
      unconvertedCurrencies,
      omittedValues: group?.other?.values ?? 0,
    },
    {
      truncated: Boolean(group?.other),
      incomplete:
        unconvertedCurrencies.length > 0 ||
        projected.currencyConversion.provisionalRates,
    },
  );
}

export function projectCanvasAttribution(
  report: AttributionReport,
  read: DomainRead,
  meta: QueryResultMeta,
) {
  if (read.domain.kind !== "attribution") throw Error("invalid_config");
  if (report.reporting?.unavailable) throw Error("revenue_rates_unavailable");
  const { domain } = read;
  const { dimension, model, counting, conversion, lookbackDays } = domain;
  const currency = selectedCurrency(domain);
  const projected = projectAttributionReport(report, [model]);
  const group = projected.data.groups.find(
    (item) => ("currency" in item ? item.currency : undefined) === currency,
  );
  const unconvertedCurrencies = domain.convertTo
    ? report.groups.flatMap((item) =>
        item.currency && item.currency !== currency ? [item.currency] : [],
      )
    : [];
  const incomplete =
    unconvertedCurrencies.length > 0 ||
    projected.currencyConversion?.provisionalRates;
  const conversionRate =
    group?.conversionRate ??
    (!group && projected.data.visitors && !incomplete ? 0 : null);
  const facts = {
    ...projected.currencyConversion,
    unconvertedCurrencies,
    dimension,
    model,
    counting,
    conversion: conversion.kind,
    lookbackDays,
    visitors: projected.data.visitors,
    attributed: group?.attributed ?? 0,
    convertedVisitors: group?.convertedVisitors ?? 0,
    conversionRate,
  };
  const field =
    ATTRIBUTION_FIELDS[read.definitionId as keyof typeof ATTRIBUTION_FIELDS];
  const money = field === "netMinor";
  if (read.shape === "time-series") {
    const trend = report.trend;
    if (!trend) throw Error("data_unavailable");
    const rawGroup = report.groups.find(
      (item) => (item.currency ?? undefined) === currency,
    );
    const credits = new Map<number, number>();
    if (rawGroup) {
      const all = rawGroup.other
        ? [...rawGroup.items, rawGroup.other]
        : rawGroup.items;
      for (const { points = [] } of all)
        for (const { bucket, models } of points)
          credits.set(
            bucket,
            (credits.get(bucket) ?? 0) + (models[model]?.conversions ?? 0),
          );
    }
    const rows = trend.timestamps.map((timestamp, bucket) => {
      const time = datasetValue(timestamp);
      return {
        key: [time],
        values: {
          time,
          value: datasetValue(
            credits.get(bucket) ?? (incomplete && !rawGroup ? null : 0),
          ),
        },
      };
    });
    return dataset(
      read,
      meta,
      rows,
      { ...facts, creditedValue: domain.creditedValue },
      { incomplete },
    );
  }
  if (read.shape === "scalar") {
    const value =
      field === "conversionRate"
        ? conversionRate
        : money
          ? (group?.netMinor ?? (incomplete ? null : "0"))
          : (group?.conversions ?? (incomplete ? null : 0));
    return dataset(read, meta, [scalarRow(value)], facts, { incomplete });
  }
  const credit = (
    entry: NonNullable<typeof group>["items"][number]["credits"],
  ): Scalar =>
    money ? (entry[model]?.netMinor ?? "0") : (entry[model]?.conversions ?? 0);
  const rows =
    group?.items.map((item) =>
      namedCategory(item.value, credit(item.credits)),
    ) ?? [];
  if (group?.unattributed)
    rows.push(
      categoryRow(
        "unattributed",
        "Unattributed",
        credit(group.unattributed.credits),
      ),
    );
  if (group?.other)
    rows.push(categoryRow("other", "Other", credit(group.other.credits)));
  return dataset(
    read,
    meta,
    rows,
    { ...facts, omittedValues: group?.other?.values ?? 0 },
    { incomplete, truncated: Boolean(group?.other) },
  );
}

export function projectCanvasSessionPaths(
  report: SessionPathReport,
  read: DomainRead,
  meta: QueryResultMeta,
) {
  if (read.domain.kind !== "path") throw Error("invalid_config");
  const { domain } = read;
  const {
    totalSessions,
    startedSessions,
    sessions,
    averageSteps,
    singleStepSessions,
    twoStepSessions,
    paths,
    flows,
    other,
  } = projectSessionPaths(report, domain);
  const provider = {
    direction: domain.direction,
    nodes: domain.nodes,
    totalSessions,
    startedSessions,
    sessions,
    averageSteps,
    singleStepSessions,
    twoStepSessions,
    omittedPaths: other?.paths ?? 0,
  };
  if (read.shape === "scalar") {
    const field = PATH_FIELDS[read.definitionId as keyof typeof PATH_FIELDS];
    return dataset(read, meta, [scalarRow(provider[field])], provider);
  }
  if (read.definitionId === "path.edges") {
    const rows = flows.map(({ step, node, next, sessions }) => {
      const key = JSON.stringify([step, node, next]);
      const { values, ...row } = categoryRow(
        key,
        step + ": " + node + " → " + (next ?? "End"),
        sessions,
      );
      return {
        ...row,
        values: {
          ...values,
          step: datasetValue(step),
          source: datasetValue(node),
          target: datasetValue(next),
        },
      };
    });
    return dataset(read, meta, rows, provider, {
      truncated: flows.some(
        ({ node, next }) =>
          node === "other" || next === "other" || next === "more",
      ),
    });
  }
  const anchoredTarget = sessionPathTarget(sessionPathOptions(domain)) !== null;
  const rows = paths.map(({ steps, more, sessions }) => {
    const labels = [...steps];
    if (more) {
      const after =
        domain.direction === "forward"
          ? labels.length - Number(anchoredTarget)
          : Number(anchoredTarget);
      labels.splice(after, 0, "…");
    }
    const { values, ...row } = categoryRow(
      JSON.stringify([steps, more]),
      labels.join(" → "),
      sessions,
    );
    return { ...row, values: { ...values, more: datasetValue(more) } };
  });
  if (other) {
    const { values, ...row } = categoryRow("other", "Other", other.sessions);
    rows.push({ ...row, values: { ...values, more: datasetValue(null) } });
  }
  return dataset(read, meta, rows, provider, {
    truncated: Boolean(other) || paths.some(({ more }) => more),
  });
}
