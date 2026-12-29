import { ATTRIBUTION_DIMENSIONS } from "@/lib/attribution/report";
import {
  type ExploreSource,
  isEntityTimeField,
} from "@/lib/edge/analytics/contract/operations/explore";
import { SitePerformanceBreakdownDimensionSchema } from "@/lib/edge/analytics/contract/performance-dimensions";
import { analyticsFilterRegistry } from "@/lib/filter-contract/filter-registry";
import { REVENUE_DIMENSIONS } from "@/lib/revenue/report";

import {
  comparisonBreakdownMetric,
  comparisonMetric,
  fields,
  performanceMetric,
  type QueryType,
  registry,
  type ScopePrincipal,
} from "./contract";
import { describeExplore } from "./explore-help";

type CatalogUse = {
  queryType: QueryType;
  role: "input" | "result";
  source?: ExploreSource;
  fieldKind?: ExploreSource;
  path?: string;
  meaning?: string;
  grains?: readonly ExploreSource[];
  nullable?: boolean;
};
type CatalogEntry = {
  id: string;
  category: string;
  valueType: string;
  unit?: string;
  aggregation?: string;
  additive?: boolean;
  nullable?: boolean;
  uses: CatalogUse[];
  help: { topic: string; item: string };
};

const trafficCounts = ["views", "sessions", "visitors"] as const;
const rawTraffic = [
  ...trafficCounts,
  "bounces",
  "totalDurationMs",
  "durationViews",
];
const conversionMetrics = ["total", "converted", "conversionRate"] as const;

function metricMetadata(id: string) {
  const ratio = [
    "bounceRate",
    "conversionRate",
    "stepConversionRate",
    "overallConversionRate",
    "dropOffRate",
    "shareOfAllEvents",
    "refundRate",
    "rate",
  ].includes(id);
  const amount = id.endsWith("Minor");
  const average = [
    "averageSessions",
    "averageDelayMs",
    "avgDurationMs",
    "viewsPerSession",
    "avgEventsPerSession",
    "averageOrderValueMinor",
  ].includes(id);
  const performance = (performanceMetric.options as readonly string[]).includes(
    id,
  );
  const distinct = [
    "visitors",
    "sessions",
    "bounces",
    "eventTypes",
    "total",
    "converted",
    "totalProgressions",
    "convertedProgressions",
    "convertedVisitors",
    "buyers",
    "conversions",
    "attributed",
    "dropOffCount",
    "count",
    "activeNow",
    "occurrences",
    "samples",
  ].includes(id);
  const unit = ratio
    ? "ratio"
    : amount
      ? "currency-minor"
      : id === "cls" ||
          id === "averageSessions" ||
          id === "viewsPerSession" ||
          id === "avgEventsPerSession"
        ? "decimal"
        : performance || id.endsWith("Ms")
          ? "ms"
          : "count";
  const category = performance
    ? "performance"
    : amount || ["orders", "refunds", "refundRate", "buyers"].includes(id)
      ? "revenue"
      : id === "activeNow"
        ? "realtime"
        : [
              "events",
              "eventTypes",
              "avgEventsPerSession",
              "shareOfAllEvents",
              "totalEvents",
              "occurrences",
            ].includes(id)
          ? "event"
          : [
                ...conversionMetrics,
                "stepConversionRate",
                "overallConversionRate",
                "dropOffRate",
                "dropOffCount",
                "totalProgressions",
                "convertedProgressions",
                "conversions",
                "attributed",
                "convertedVisitors",
                "averageSessions",
                "averageDelayMs",
              ].some((metric) => metric === id)
            ? "conversion"
            : "traffic";
  return {
    category,
    unit,
    valueType: amount
      ? "string"
      : ratio || average || performance
        ? "decimal"
        : "integer",
    aggregation: ratio
      ? "ratio"
      : average
        ? "average"
        : performance
          ? "distribution"
          : distinct
            ? "distinct_or_scope_dependent"
            : "sum",
    // Only assert additive for known observation counts, and only over disjoint observations.
    additive: !ratio && !average && !performance && !distinct,
  };
}

function dimensionMetadata(id: string) {
  const field = analyticsFilterRegistry.get(
    id as Parameters<typeof analyticsFilterRegistry.get>[0],
  );
  const category =
    field?.group ??
    (id === "eventKey" || id === "key" || id === "source" || id === "occurredAt"
      ? "event"
      : "visit");
  return {
    category,
    valueType:
      id === "visitedAt" || id === "occurredAt" || isEntityTimeField(id)
        ? "integer"
        : id === "value"
          ? "scalar"
          : (field?.valueKind ?? "string"),
    ...(id === "visitedAt" || id === "occurredAt" || isEntityTimeField(id)
      ? { unit: "epoch-ms", nullable: false }
      : field
        ? { nullable: field.nullable }
        : {}),
  };
}

const COMPARED = "With compareTo.";

export function analyticCatalog(
  type: "metric" | "dimension",
  principal: ScopePrincipal,
  eligible: readonly QueryType[],
  source?: ExploreSource,
): (CatalogEntry & { supportedSubjects: string[] })[] {
  const entries = new Map<string, CatalogEntry>();
  const add = (ids: readonly string[], use: CatalogUse) => {
    if (!eligible.includes(use.queryType) || (source && use.source !== source))
      return;
    for (const id of ids) {
      const entry = entries.get(id);
      const contextualUse =
        type === "dimension" && use.queryType === "explore"
          ? {
              ...use,
              nullable:
                use.fieldKind !== "event" &&
                id !== "visitedAt" &&
                !isEntityTimeField(id) &&
                (id !== "site" || use.fieldKind === "visit"),
            }
          : use;
      if (entry) entry.uses.push(contextualUse);
      else
        entries.set(id, {
          id,
          ...(type === "metric" ? metricMetadata(id) : dimensionMetadata(id)),
          uses: [contextualUse],
          help: { topic: "query", item: use.queryType },
        });
    }
  };
  const input = (
    ids: readonly string[],
    queryType: QueryType,
    path?: string,
    meaning?: string,
  ) =>
    add(ids, {
      queryType,
      role: "input",
      ...(path ? { path } : {}),
      ...(meaning ? { meaning } : {}),
    });
  const result = (
    ids: readonly string[],
    queryType: QueryType,
    path?: string,
    meaning?: string,
  ) =>
    add(ids, {
      queryType,
      role: "result",
      ...(path ? { path } : {}),
      ...(meaning ? { meaning } : {}),
    });
  if (type === "metric") {
    for (const query of ["traffic.summary", "traffic.timeseries"] as const) {
      input(comparisonMetric.options, query, "params.metrics[]", COMPARED);
      result(
        comparisonMetric.options,
        query,
        "data.current / data.reference",
        COMPARED,
      );
    }
    for (const query of [
      "traffic.breakdown",
      "traffic.pages",
      "traffic.referrers",
      "traffic.channels",
    ] as const) {
      input(
        comparisonBreakdownMetric.options,
        query,
        "params.metrics[]",
        COMPARED,
      );
      result(
        comparisonBreakdownMetric.options,
        query,
        "data.items[].current / reference",
        COMPARED,
      );
    }
    input(performanceMetric.options, "performance.breakdown", "params.metric");
    for (const [query, path] of [
      ["performance.summary", "data.metrics"],
      ["performance.timeseries", "data.series"],
    ] as const) {
      result(
        performanceMetric.options,
        query,
        path,
        "Selected vital has avg, p50, p75, p95 and samples; statistic can be null.",
      );
      result(["samples"], query, path, "Web vital sample count, per metric.");
    }
    result(["views", "samples"], "performance.breakdown", "data.items[]");
    result(rawTraffic, "traffic.summary", "data.current");
    result(rawTraffic, "traffic.timeseries", "data.points[]");
    result(rawTraffic, "traffic.sites", "data.items[].metrics");
    for (const query of [
      "traffic.breakdown",
      "traffic.cross_breakdown",
      "traffic.channels",
      "traffic.referrers",
    ] as const)
      result(trafficCounts, query);
    result(["views", "sessions"], "traffic.pages", "data.items[]");
    result(
      ["views", "sessions"],
      "traffic.patterns",
      "data.cells[]",
      "Each local-hour tuple contains hour, views and sessions, in that order.",
    );
    result(
      ["occurrences"],
      "filter_values",
      "data.data.items[]",
      "Occurrences of a candidate value, not unique visitors.",
    );
    result(
      ["views"],
      "events.types",
      "data.items[]",
      "Event occurrences, not page views.",
    );
    result(
      ["sessions", "visitors"],
      "events.types",
      "data.items[]",
      "Sessions and visitors containing the event.",
    );
    result(
      ["events", "sessions", "visitors"],
      "events.timeseries",
      "data.series[]",
    );
    result(["totalEvents"], "events.timeseries", "data.data[]");
    for (const query of ["events.fields", "events.field_values"] as const) {
      result(
        ["events"],
        query,
        "data.items[]",
        "Events containing this field or value; one event may contain multiple fields.",
      );
      result(
        ["occurrences"],
        query,
        "data.items[]",
        "Field or value occurrences, not necessarily distinct events.",
      );
    }
    result(
      ["activeNow"],
      "realtime",
      "data.activeNow",
      "Current active visitor estimate; not a historical or additive count.",
    );
    result(
      ["events", "eventTypes", "sessions", "visitors", "avgEventsPerSession"],
      "events.summary",
    );
    result(
      [
        "events",
        "eventTypes",
        "sessions",
        "visitors",
        "avgEventsPerSession",
        "shareOfAllEvents",
      ],
      "events.detail",
      "data.summary",
    );
    for (const query of ["goal.summary", "goal.timeseries"] as const) {
      for (const basis of ["sessions", "visitors"])
        result(
          conversionMetrics,
          query,
          query === "goal.summary"
            ? "data.summary." + basis
            : "data.timeseries[]." + basis,
        );
    }
    result(
      [
        "count",
        "conversionRate",
        "stepConversionRate",
        "dropOffCount",
        "dropOffRate",
      ],
      "funnel",
      "data.analysis.steps[].progression",
    );
    result(
      ["totalProgressions", "convertedProgressions", "overallConversionRate"],
      "funnel",
      "data.analysis.summary",
    );
    for (const [query, path] of [
      ["revenue.summary", "data.currencies[]"],
      ["revenue.timeseries", "data.currencies[] and its points[]"],
      ["revenue.breakdown", "data.currencies[].items[]"],
    ] as const)
      result(
        ["grossMinor", "refundsMinor", "netMinor", "orders"],
        query,
        path,
        "Per currency; amounts are text in minor units.",
      );
    result(
      [
        "averageOrderValueMinor",
        "refunds",
        "refundRate",
        "buyers",
        "conversionRate",
      ],
      "revenue.summary",
      "data.currencies[]",
    );
    result(["visitors"], "revenue.summary", "data.visitors");
    result(["visitors"], "revenue.breakdown", "data.currencies[].items[]");
    for (const query of ["attribution.report", "attribution.paths"] as const)
      result(
        ["conversions", "attributed"],
        query,
        "data.groups[]",
        "Conversions as params.counting counts them. Attributed ones have a known session.",
      );
    result(
      ["conversions"],
      "attribution.report",
      "data.groups[].items[].credits",
      "What a model credits to the value. The linear model gives fractions.",
    );
    result(
      [
        "convertedVisitors",
        "conversionRate",
        "averageSessions",
        "averageDelayMs",
      ],
      "attribution.report",
      "data.groups[]",
    );
    result(["visitors"], "attribution.report", "data.visitors");
    result(["averageDelayMs"], "attribution.paths", "data.groups[].paths[]");
    result(["visitors", "rate"], "retention", "data.cohorts[].periods[]");
    result(
      ["sessions"],
      "session_paths",
      "data and data.paths[]",
      "Sessions with a path from the start to the end, and those with each path.",
    );
  } else {
    for (const query of [
      "traffic.breakdown",
      "traffic.cross_breakdown",
    ] as const)
      input(
        fields,
        query,
        query === "traffic.cross_breakdown"
          ? "params.primaryDimension / secondaryDimension"
          : "params.dimension",
      );
    input(fields, "filter_values", "params.field");
    input(REVENUE_DIMENSIONS, "revenue.breakdown", "params.dimension");
    for (const query of ["attribution.report", "attribution.paths"] as const)
      input(ATTRIBUTION_DIMENSIONS, query, "params.dimension");
    input(
      SitePerformanceBreakdownDimensionSchema.options,
      "performance.breakdown",
      "params.dimension",
    );
    result(["siteId"], "traffic.sites", "data.items[]");
    result(["pathname"], "traffic.pages", "data.items[]");
    result(["channel"], "traffic.channels", "data.items[]");
    result(["eventKey", "kind"], "events.types", "data.items[]");
    result(["path", "valueType"], "events.fields", "data.items[]");
    result(
      ["value"],
      "events.field_values",
      "data.items[]",
      "Typed scalar value or null; actual type is selected by fieldValueType.",
    );
  }
  if (eligible.includes("explore")) {
    const { visit, event, session, visitor } =
      describeExplore(principal).sources;
    if (type === "metric")
      for (const [source, { metrics }] of [
        ["visit", visit],
        ["session", session],
        ["visitor", visitor],
      ] as const)
        add(metrics, {
          queryType: "explore",
          role: "input",
          source,
          path: "params.measures[].metric",
        });
    else {
      for (const [source, { dimensions }] of [
        ["session", session],
        ["visitor", visitor],
      ] as const)
        add(dimensions, {
          queryType: "explore",
          role: "input",
          source,
          fieldKind: source,
          grains: [source],
          path: "params.dimensions[].field.field",
        });
      add(visit.dimensions, {
        queryType: "explore",
        role: "input",
        source: "visit",
        fieldKind: "visit",
        grains: ["visit"],
        path: "params.dimensions[].field.field",
      });
      add(event.dimensions.event, {
        queryType: "explore",
        role: "input",
        source: "event",
        fieldKind: "event",
        grains: ["event"],
        path: "params.dimensions[].field.field",
      });
      add(event.dimensions.linkedVisit, {
        queryType: "explore",
        role: "input",
        source: "event",
        fieldKind: "visit",
        grains: ["event", "visit"],
        path: "params.dimensions[].field.field",
      });
    }
  }
  return [...entries.values()].map((entry) => ({
    ...entry,
    supportedSubjects: [
      ...new Set(
        entry.uses.flatMap(({ queryType }) =>
          registry[queryType].subject === "both"
            ? ["site", "team"]
            : [registry[queryType].subject],
        ),
      ),
    ],
  }));
}
